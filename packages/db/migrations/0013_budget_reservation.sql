-- S2-08: atomic budget reservation.
--
-- `aetherx.reserve_budget(caller, job)` (API role only) reserves an accepted
-- job's amount under its policy and moves the job to WORKING, in one
-- transaction under the job and policy row locks, so concurrent reservations
-- cannot spend the same remaining budget: the policy row is updated under its
-- lock and the 0001 constraint `spent_amount + reserved_amount <= total_budget`
-- backs the check. Paid work is dispatched only from WORKING (S2-07 requires
-- the held reservation too).
--
-- The rules below hold for every role, the schema owner included:
-- - a job enters OFFER_ACCEPTED only with its agreement (S2-05 sets both in
--   one update);
-- - a job enters WORKING only with a held reservation for its amount and
--   policy.
-- The API loses its direct INSERT/UPDATE on reservations and its UPDATE of
-- policy counters, revision, and owner: budgets move only through
-- `reserve_budget` and `release_reservation` (S2-11); the payment worker keeps
-- its counter grants for S3-10. Lock order, as everywhere: (intent,)
-- reservation, job, policy; a reservation does not exist before this call,
-- so it locks the job, then the policy.

CREATE FUNCTION aetherx.require_state_evidence() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
    RETURN NEW;
  END IF;
  IF NEW.state = 'OFFER_ACCEPTED' AND NEW.agreement_hash IS NULL THEN
    RAISE EXCEPTION 'a job is accepted only with its agreement' USING ERRCODE = 'AXB01';
  END IF;
  IF NEW.state = 'WORKING' AND NOT EXISTS (
       SELECT 1 FROM aetherx.budget_reservations
        WHERE job_id = NEW.id AND state = 'RESERVED' AND amount = NEW.amount AND policy_id = NEW.policy_id) THEN
    RAISE EXCEPTION 'paid work needs a held reservation for the job amount' USING ERRCODE = 'AXB01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER jobs_state_evidence BEFORE UPDATE OF state ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_state_evidence();

-- Returns the reserved amount, or the existing amount with refusal
-- 'already-reserved', or a refusal with nothing written.
CREATE FUNCTION aetherx.reserve_budget(caller text, target_job text, OUT reserved aetherx.u64, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held record;
  job record;
  pol record;
  terms jsonb;
  checked_at timestamptz;
BEGIN
  SELECT id, owner_id, policy_id, policy_revision, state, provider_id, agreement_bytes, amount INTO job
    FROM aetherx.jobs WHERE id = target_job FOR UPDATE;
  -- Another owner's job is reported as missing, so its existence is not revealed.
  IF NOT FOUND OR job.owner_id IS DISTINCT FROM caller THEN
    refusal := 'job-missing';
    RETURN;
  END IF;
  -- Read after the job lock: a reservation committed while this call waited
  -- for it is seen here. Not locked: an existing one is only reported.
  SELECT state, amount INTO held FROM aetherx.budget_reservations WHERE job_id = target_job;
  IF held.state IS NOT NULL THEN
    refusal := 'already-reserved';
    reserved := held.amount;
    RETURN;
  END IF;
  IF job.state <> 'OFFER_ACCEPTED' THEN
    refusal := 'job-not-accepted';
    RETURN;
  END IF;

  SELECT owner_id, revision, mint, allowed_provider_ids, allowed_service_ids, per_job_cap, total_budget,
         reserved_amount, spent_amount, valid_from, valid_until, revoked_at
    INTO pol FROM aetherx.policies WHERE id = job.policy_id FOR UPDATE;
  checked_at := clock_timestamp();
  -- S2-05 stores only canonical agreement JSON, so this cast cannot fail.
  terms := convert_from(job.agreement_bytes, 'UTF8')::jsonb;
  IF pol.revoked_at IS NOT NULL THEN
    refusal := 'policy-revoked';
  ELSIF checked_at < pol.valid_from OR checked_at >= pol.valid_until THEN
    refusal := 'policy-not-valid';
  ELSIF pol.revision <> job.policy_revision OR pol.owner_id <> job.owner_id THEN
    refusal := 'policy-changed';
  ELSIF job.amount > pol.per_job_cap THEN
    refusal := 'over-cap';
  ELSIF NOT (job.provider_id = ANY (pol.allowed_provider_ids))
     OR NOT ((terms ->> 'serviceId') = ANY (pol.allowed_service_ids))
     OR (terms #>> '{payment,mint}') IS DISTINCT FROM pol.mint THEN
    refusal := 'not-allowed';
  ELSIF pol.spent_amount + pol.reserved_amount + job.amount > pol.total_budget THEN
    refusal := 'insufficient-budget';
  END IF;
  IF refusal IS NOT NULL THEN
    RETURN;
  END IF;

  INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES (job.id, job.policy_id, job.amount, 'RESERVED');
  UPDATE aetherx.policies SET reserved_amount = reserved_amount + job.amount, updated_at = now() WHERE id = job.policy_id;
  UPDATE aetherx.jobs SET state = 'WORKING', revision = revision + 1, updated_at = now() WHERE id = job.id;
  INSERT INTO aetherx.job_events (job_id, seq, type, payload)
    VALUES (job.id, 1, 'BUDGET_RESERVED', jsonb_build_object('amount', job.amount::text, 'policyId', job.policy_id));
  reserved := job.amount;
END;
$$;

REVOKE INSERT, UPDATE ON aetherx.budget_reservations FROM aetherx_api;
REVOKE UPDATE ON aetherx.policies FROM aetherx_api;
GRANT UPDATE (mint, allowed_provider_ids, allowed_service_ids, per_job_cap, total_budget, fee_allowance_lamports,
  valid_from, valid_until, revoked_at, updated_at) ON aetherx.policies TO aetherx_api;

REVOKE ALL ON FUNCTION aetherx.require_state_evidence() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.reserve_budget(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.reserve_budget(text, text) TO aetherx_api;
