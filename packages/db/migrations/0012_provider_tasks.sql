-- S2-07: independent provider tasks and the buyer's dispatch record.
--
-- Provider side (`aetherx.provider_tasks`, provider role only): one task per
-- provider and job (UNIQUE from 0001), with its A2A task id and the digest of
-- the accepted request it was created for. A task is never deleted, its
-- identity never changes, and its state only moves forward:
--   SUBMITTED -> WORKING | COMPLETED | FAILED | CANCELED
--   WORKING   -> COMPLETED | FAILED | CANCELED
-- COMPLETED, FAILED, and CANCELED are final. A COMPLETED task carries its
-- result (bounded JSON object), so a retry after a restart replays it instead
-- of doing the work again; no other state carries one.
--
-- Buyer side (`aetherx.dispatches`, API role only): one dispatch per job, to
-- the job's accepted provider and agreement, only while the job is WORKING
-- with its reservation held. It is never deleted or redirected, so a repeated
-- dispatch or a restart cannot send the job to another provider (another
-- chargeable job). The provider's task id is recorded once and never changes.
-- A provider's task state is never buyer evidence (architecture §3 A, §4).
--
-- The triggers hold for every role, the owner included. Lock order, as in
-- 0005/0006/0008: (intent,) reservation, job, policy; dispatch takes only
-- the reservation and the job.

-- Provider tasks ---------------------------------------------------------

ALTER TABLE aetherx.provider_tasks
  ADD CONSTRAINT provider_tasks_task_id_format CHECK (task_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  ADD CONSTRAINT provider_tasks_result_only_completed CHECK ((result IS NOT NULL) = (state = 'COMPLETED')),
  ADD CONSTRAINT provider_tasks_result_object CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  ADD CONSTRAINT provider_tasks_result_size CHECK (result IS NULL OR octet_length(result::text) <= 131072);

CREATE FUNCTION aetherx.guard_provider_task() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'provider tasks are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'SUBMITTED' THEN
      RAISE EXCEPTION 'a new provider task is submitted' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.request_digest IS DISTINCT FROM OLD.request_digest
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'provider task identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  -- Final states have no next state; only a COMPLETED task has a result to keep.
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
       (OLD.state = 'SUBMITTED' AND NEW.state IN ('WORKING', 'COMPLETED', 'FAILED', 'CANCELED'))
    OR (OLD.state = 'WORKING' AND NEW.state IN ('COMPLETED', 'FAILED', 'CANCELED'))) THEN
    RAISE EXCEPTION 'provider task cannot move from % to %', OLD.state, NEW.state USING ERRCODE = 'AXT01';
  END IF;
  IF OLD.state = 'COMPLETED' AND NEW.result IS DISTINCT FROM OLD.result THEN
    RAISE EXCEPTION 'a completed provider task keeps its result' USING ERRCODE = 'AXT01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER provider_tasks_guard BEFORE INSERT OR UPDATE OR DELETE ON aetherx.provider_tasks
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_provider_task();

-- Buyer dispatches -------------------------------------------------------

CREATE TABLE aetherx.dispatches (
  job_id aetherx.entity_id PRIMARY KEY REFERENCES aetherx.jobs (id),
  provider_id aetherx.entity_id NOT NULL REFERENCES aetherx.agents (provider_id),
  -- The accepted agreement hash: the same digest the provider stores for its task.
  request_digest aetherx.sha256_hex NOT NULL,
  task_id text CHECK (task_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  task_recorded_at timestamptz,
  CHECK ((task_id IS NULL) = (task_recorded_at IS NULL))
);

-- A dispatch binds the job's accepted provider and agreement while the job is
-- WORKING with its reservation held; afterwards only the provider's task id
-- may be added, once.
CREATE FUNCTION aetherx.guard_dispatch() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held record;
  job record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'dispatches are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.provider_id IS DISTINCT FROM OLD.provider_id
       OR NEW.request_digest IS DISTINCT FROM OLD.request_digest OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR (OLD.task_id IS NOT NULL AND (NEW.task_id IS DISTINCT FROM OLD.task_id
                                        OR NEW.task_recorded_at IS DISTINCT FROM OLD.task_recorded_at)) THEN
      RAISE EXCEPTION 'a dispatch is immutable; its task id is recorded once' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.task_id IS NOT NULL THEN
    RAISE EXCEPTION 'the provider task id is recorded after dispatch' USING ERRCODE = 'check_violation';
  END IF;
  SELECT policy_id, state, amount INTO held FROM aetherx.budget_reservations WHERE job_id = NEW.job_id FOR SHARE;
  SELECT policy_id, state, provider_id, agreement_hash, amount INTO job FROM aetherx.jobs WHERE id = NEW.job_id FOR SHARE;
  IF job.state IS DISTINCT FROM 'WORKING' THEN
    RAISE EXCEPTION 'only a working job is dispatched' USING ERRCODE = 'AXD01';
  END IF;
  IF held.state IS DISTINCT FROM 'RESERVED' OR held.amount IS DISTINCT FROM job.amount
     OR held.policy_id IS DISTINCT FROM job.policy_id THEN
    RAISE EXCEPTION 'dispatch needs the reservation held for the job amount' USING ERRCODE = 'AXD01';
  END IF;
  IF NEW.provider_id IS DISTINCT FROM job.provider_id OR NEW.request_digest IS DISTINCT FROM job.agreement_hash THEN
    RAISE EXCEPTION 'a dispatch goes to the accepted provider and agreement' USING ERRCODE = 'AXD01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispatches_guard BEFORE INSERT OR UPDATE OR DELETE ON aetherx.dispatches
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_dispatch();

-- Records the dispatch of the owner's job, for the API only. Returns the new
-- dispatch (created = true), the existing one (created = false, whatever the
-- job's state is now), or a refusal with nothing written. A job of another
-- owner is reported as missing.
CREATE FUNCTION aetherx.record_dispatch(target_job text, target_owner text,
    OUT provider text, OUT digest text, OUT task text, OUT created boolean, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held record;
  job record;
BEGIN
  -- Locked first and in this order (reservation, job), like release_reservation,
  -- so a concurrent release or transition decides before the checks below.
  SELECT policy_id, state, amount INTO held FROM aetherx.budget_reservations WHERE job_id = target_job FOR SHARE;
  SELECT owner_id, policy_id, state, provider_id, agreement_hash, amount INTO job
    FROM aetherx.jobs WHERE id = target_job FOR SHARE;
  IF NOT FOUND OR job.owner_id IS DISTINCT FROM target_owner THEN
    refusal := 'job-missing';
    RETURN;
  END IF;
  SELECT d.provider_id, d.request_digest, d.task_id INTO provider, digest, task
    FROM aetherx.dispatches d WHERE d.job_id = target_job;
  IF FOUND THEN
    created := false;
    RETURN;
  END IF;
  IF job.state <> 'WORKING' THEN
    refusal := 'job-not-working';
    RETURN;
  END IF;
  -- A missing reservation reads as NULL and fails each comparison.
  IF held.state IS DISTINCT FROM 'RESERVED' OR held.amount IS DISTINCT FROM job.amount
     OR held.policy_id IS DISTINCT FROM job.policy_id THEN
    refusal := 'reservation-not-held';
    RETURN;
  END IF;
  INSERT INTO aetherx.dispatches (job_id, provider_id, request_digest)
    VALUES (target_job, job.provider_id, job.agreement_hash)
    ON CONFLICT (job_id) DO NOTHING
    RETURNING provider_id, request_digest INTO provider, digest;
  IF FOUND THEN
    created := true;
    RETURN;
  END IF;
  -- A concurrent call inserted it first and committed while this one waited.
  SELECT d.provider_id, d.request_digest, d.task_id INTO provider, digest, task
    FROM aetherx.dispatches d WHERE d.job_id = target_job;
  created := false;
END;
$$;

REVOKE ALL ON FUNCTION aetherx.guard_provider_task() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.guard_dispatch() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.record_dispatch(text, text) FROM PUBLIC;
REVOKE ALL ON aetherx.dispatches FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.record_dispatch(text, text) TO aetherx_api;
-- The API reads dispatches and adds the provider's task id; it inserts only
-- through record_dispatch, which checks owner, state, and reservation.
GRANT SELECT ON aetherx.dispatches TO aetherx_api;
GRANT UPDATE (task_id, task_recorded_at) ON aetherx.dispatches TO aetherx_api;
