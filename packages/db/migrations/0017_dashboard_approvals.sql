-- S5-06: one durable human approval per source job. Approval never rewrites
-- an accepted agreement; the replacement is a distinct job and authorization.
CREATE TABLE aetherx.human_approvals (
  source_job_id aetherx.entity_id PRIMARY KEY REFERENCES aetherx.jobs(id),
  new_job_id aetherx.entity_id NOT NULL UNIQUE REFERENCES aetherx.jobs(id),
  owner_id aetherx.entity_id NOT NULL REFERENCES aetherx.users(id),
  offer_hash aetherx.sha256_hex NOT NULL,
  policy_revision integer NOT NULL CHECK (policy_revision >= 1),
  approved_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_job_id <> new_job_id)
);

CREATE FUNCTION aetherx.guard_human_approval() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  source record;
  replacement record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'human approvals are append-only' USING ERRCODE = 'check_violation';
  END IF;
  SELECT owner_id, state INTO source FROM aetherx.jobs WHERE id = NEW.source_job_id;
  SELECT owner_id, policy_revision, request INTO replacement FROM aetherx.jobs WHERE id = NEW.new_job_id;
  IF source.owner_id IS DISTINCT FROM NEW.owner_id OR replacement.owner_id IS DISTINCT FROM NEW.owner_id
     OR source.state IS DISTINCT FROM 'CANCELED'
     OR replacement.policy_revision IS DISTINCT FROM NEW.policy_revision
     OR replacement.request -> 'approval' ->> 'sourceJobId' IS DISTINCT FROM NEW.source_job_id::text
     OR replacement.request -> 'approval' ->> 'offerHash' IS DISTINCT FROM NEW.offer_hash::text THEN
    RAISE EXCEPTION 'approval must bind the owner, canceled source and replacement request' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM aetherx.payment_intents WHERE job_id = NEW.source_job_id) THEN
    RAISE EXCEPTION 'authorized payment cannot be replaced by changed-terms approval' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER human_approvals_guard BEFORE INSERT OR UPDATE OR DELETE ON aetherx.human_approvals
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_human_approval();
REVOKE ALL ON aetherx.human_approvals FROM PUBLIC, aetherx_payment_worker, aetherx_provider;
GRANT SELECT, INSERT ON aetherx.human_approvals TO aetherx_api;
REVOKE ALL ON FUNCTION aetherx.guard_human_approval() FROM PUBLIC;

-- Row locks require UPDATE privilege. The API must not gain direct UPDATE on
-- payment intents merely to coordinate a UI action. This owner-checked helper
-- locks intent, reservation, job in the established order, without changing
-- anything or returning financial/secret data from another owner's records.
CREATE FUNCTION aetherx.lock_dashboard_job(caller text, target_job text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM i.id FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id
    WHERE j.id = target_job AND j.owner_id = caller FOR UPDATE OF i;
  PERFORM r.job_id FROM aetherx.budget_reservations r JOIN aetherx.jobs j ON j.id = r.job_id
    WHERE j.id = target_job AND j.owner_id = caller FOR UPDATE OF r;
  PERFORM j.id FROM aetherx.jobs j WHERE j.id = target_job AND j.owner_id = caller FOR UPDATE;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION aetherx.lock_dashboard_job(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.lock_dashboard_job(text, text) TO aetherx_api;
