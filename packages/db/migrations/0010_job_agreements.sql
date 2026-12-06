-- S2-05: jobs and immutable agreements.
--
-- A job is created only through `aetherx.create_job` (API role): it starts
-- REQUESTED, belongs to the policy's owner, and records the policy revision of
-- a policy that is neither revoked nor outside its validity. The API loses its
-- direct INSERT on jobs, so it cannot create a job that already carries an
-- agreement or a later state.
--
-- The rules below hold for every role, the schema owner included:
-- - a job's id, owner, policy, request, and creation time never change, and its
--   revision never decreases;
-- - the agreement (bytes, hash, amount) and its provider are set once, only in
--   the update that moves the job from QUOTING to OFFER_ACCEPTED (the only
--   domain transition into OFFER_ACCEPTED), and only when the hash is the
--   SHA-256 of the bytes, the bytes are a JSON object naming this job, the
--   provider, and the amount (the fields S2-09 rechecks), and the policy is
--   not revoked;
-- - `policy_revision` changes only in that same update, to the policy's
--   current revision: the revision the agreement was accepted under, which
--   S2-08 and S2-09 compare with the policy;
-- - after acceptance the binding never changes (`jobs_binding_immutable`, 0001);
-- - offers are append-only.
-- Canonical form and the full agreement schema are checked by `acceptAgreement`
-- (`packages/db/src/jobs.ts`), the API's only acceptance path; SQL cannot
-- recompute JCS. Lock order, as in 0005/0006/0008: job, then policy.

CREATE FUNCTION aetherx.guard_job_acceptance() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  terms jsonb;
  pol record;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.policy_id IS DISTINCT FROM OLD.policy_id OR NEW.request IS DISTINCT FROM OLD.request
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'job identity, owner, policy, and request are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.revision < OLD.revision THEN
    RAISE EXCEPTION 'job revision never decreases' USING ERRCODE = 'check_violation';
  END IF;

  -- Not the acceptance: the revision the job runs under, and (before an
  -- agreement exists) its provider, stay as they are. Changes after the
  -- acceptance are refused by jobs_binding_immutable.
  IF OLD.agreement_hash IS NOT NULL OR NEW.agreement_hash IS NULL THEN
    IF NEW.policy_revision IS DISTINCT FROM OLD.policy_revision
       OR (OLD.agreement_hash IS NULL AND NEW.provider_id IS DISTINCT FROM OLD.provider_id) THEN
      RAISE EXCEPTION 'policy revision and provider change only with the acceptance' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- The acceptance.
  IF OLD.state IS DISTINCT FROM 'QUOTING' OR NEW.state IS DISTINCT FROM 'OFFER_ACCEPTED' THEN
    RAISE EXCEPTION 'an agreement is accepted only from QUOTING to OFFER_ACCEPTED' USING ERRCODE = 'check_violation';
  END IF;
  IF encode(sha256(NEW.agreement_bytes), 'hex') IS DISTINCT FROM NEW.agreement_hash THEN
    RAISE EXCEPTION 'agreement hash is not the SHA-256 of its bytes' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    terms := convert_from(NEW.agreement_bytes, 'UTF8')::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'agreement bytes are not UTF-8 JSON' USING ERRCODE = 'check_violation';
  END;
  -- A non-object has no such members, so it fails these checks too.
  IF (terms ->> 'jobId') IS DISTINCT FROM NEW.id
     OR (terms ->> 'providerId') IS DISTINCT FROM NEW.provider_id
     OR (terms #>> '{payment,amount}') IS DISTINCT FROM NEW.amount::text THEN
    RAISE EXCEPTION 'agreement does not name this job, provider, and amount' USING ERRCODE = 'check_violation';
  END IF;
  SELECT revision, revoked_at INTO pol FROM aetherx.policies WHERE id = NEW.policy_id;
  IF pol.revoked_at IS NOT NULL OR NEW.policy_revision IS DISTINCT FROM pol.revision THEN
    RAISE EXCEPTION 'an agreement is accepted under the current revision of an unrevoked policy' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER jobs_acceptance_guard BEFORE UPDATE ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_job_acceptance();

CREATE FUNCTION aetherx.forbid_offer_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'offers are append-only' USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER offers_append_only BEFORE UPDATE OR DELETE ON aetherx.offers
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_offer_change();

-- Creates a REQUESTED job for `caller` under `target_policy`, recording the
-- policy's current revision. Returns the recorded revision with no refusal;
-- for an exact retry, refusal 'already-created' with the job's revision; or a
-- refusal with nothing written.
CREATE FUNCTION aetherx.create_job(caller text, target_job text, target_policy text, job_request jsonb,
  OUT policy_revision integer, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  existing record;
  pol record;
  checked_at timestamptz;
BEGIN
  IF jsonb_typeof(job_request) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'a job request is a JSON object' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT j.owner_id, j.policy_id, j.policy_revision, j.request INTO existing FROM aetherx.jobs j WHERE j.id = target_job;
  IF NOT FOUND THEN
    -- Shares the policy row lock with revocation (0006): a revocation that
    -- commits first is seen here.
    SELECT p.owner_id, p.revision, p.revoked_at, p.valid_from, p.valid_until INTO pol
      FROM aetherx.policies p WHERE p.id = target_policy FOR SHARE;
    checked_at := clock_timestamp();
    IF NOT FOUND OR pol.owner_id IS DISTINCT FROM caller THEN
      refusal := 'policy-not-found';
    ELSIF pol.revoked_at IS NOT NULL THEN
      refusal := 'policy-revoked';
    ELSIF checked_at < pol.valid_from OR checked_at >= pol.valid_until THEN
      refusal := 'policy-not-valid';
    END IF;
    IF refusal IS NOT NULL THEN
      RETURN;
    END IF;
    INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request)
      VALUES (target_job, caller, target_policy, pol.revision, 'REQUESTED', job_request)
      ON CONFLICT (id) DO NOTHING;
    IF FOUND THEN
      policy_revision := pol.revision;
      RETURN;
    END IF;
    -- A concurrent call created it first.
    SELECT j.owner_id, j.policy_id, j.policy_revision, j.request INTO existing FROM aetherx.jobs j WHERE j.id = target_job;
  END IF;
  IF existing.owner_id = caller AND existing.policy_id = target_policy AND existing.request = job_request THEN
    policy_revision := existing.policy_revision;
    refusal := 'already-created';
  ELSE
    refusal := 'job-exists';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION aetherx.guard_job_acceptance() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.forbid_offer_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.create_job(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.create_job(text, text, text, jsonb) TO aetherx_api;
REVOKE INSERT ON aetherx.jobs FROM aetherx_api;
