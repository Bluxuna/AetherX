-- S2-09: the durable signing authorization and policy revocation share one
-- serialization path: the policy row lock.
--
-- `aetherx.authorize_signing(job)` (API role only) creates the payment intent,
-- which is the signing authorization and the revocation cutoff (TB-3). It
-- rechecks everything under locks and reads the policy `FOR SHARE`. A
-- revocation is an UPDATE of that row, so the two wait for each other:
-- whichever commits first decides. A revocation that commits first blocks the
-- authorization. An authorization that commits first stands: revocation stops
-- new authorizations (including `authorize_new_attempt`, migration 0005) but
-- never recalls an intent that crossed the cutoff, and the worker does not
-- recheck the policy. Revocation is permanent.
-- Lock order, as in 0005: (intent,) reservation, job, policy.

CREATE FUNCTION aetherx.forbid_unrevoke() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'policy revocation is permanent' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER policies_revocation_permanent BEFORE UPDATE ON aetherx.policies
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_unrevoke();

-- Returns the new intent, or the existing intent with refusal
-- 'already-authorized', or a refusal with nothing written.
CREATE FUNCTION aetherx.authorize_signing(target_job text, OUT intent_id bigint, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held record;
  held_found boolean;
  job record;
  pol record;
  agent record;
  terms jsonb;
  expires timestamptz;
  checked_at timestamptz;
BEGIN
  SELECT policy_id, state, amount INTO held FROM aetherx.budget_reservations WHERE job_id = target_job FOR UPDATE;
  held_found := FOUND;
  SELECT id, owner_id, policy_id, policy_revision, state, provider_id, agreement_bytes, agreement_hash, amount INTO job
    FROM aetherx.jobs WHERE id = target_job FOR UPDATE;
  IF NOT FOUND THEN
    refusal := 'job-missing';
    RETURN;
  END IF;
  SELECT id INTO intent_id FROM aetherx.payment_intents WHERE job_id = target_job;
  IF FOUND THEN
    refusal := 'already-authorized';
    RETURN;
  END IF;
  IF job.state <> 'RESULT_VALIDATED' THEN
    refusal := 'job-not-validated';
    RETURN;
  END IF;

  -- The serialization point shared with revocation.
  SELECT owner_id, revision, mint, allowed_provider_ids, allowed_service_ids, per_job_cap, valid_from, valid_until, revoked_at
    INTO pol FROM aetherx.policies WHERE id = job.policy_id FOR SHARE;
  checked_at := clock_timestamp();
  IF pol.revoked_at IS NOT NULL THEN
    refusal := 'policy-revoked';
  ELSIF checked_at < pol.valid_from OR checked_at >= pol.valid_until THEN
    refusal := 'policy-not-valid';
  ELSIF pol.revision <> job.policy_revision OR pol.owner_id <> job.owner_id THEN
    refusal := 'policy-changed';
  ELSIF NOT held_found OR held.state <> 'RESERVED' OR held.amount <> job.amount OR held.policy_id <> job.policy_id THEN
    refusal := 'reservation-not-held';
  ELSIF job.agreement_bytes IS NULL OR encode(sha256(job.agreement_bytes), 'hex') <> job.agreement_hash THEN
    refusal := 'agreement-invalid';
  END IF;
  IF refusal IS NOT NULL THEN
    RETURN;
  END IF;

  BEGIN
    terms := convert_from(job.agreement_bytes, 'UTF8')::jsonb;
    expires := (terms #>> '{payment,paymentExpiry}')::timestamptz;
  EXCEPTION WHEN others THEN
    refusal := 'agreement-invalid';
    RETURN;
  END;
  SELECT mint, recipient_owner, recipient_token_account, enabled INTO agent
    FROM aetherx.agents WHERE provider_id = job.provider_id;

  IF jsonb_typeof(terms) IS DISTINCT FROM 'object' OR expires IS NULL
     OR (terms ->> 'jobId') IS DISTINCT FROM job.id OR (terms ->> 'providerId') IS DISTINCT FROM job.provider_id
     OR (terms #>> '{payment,network}') IS DISTINCT FROM 'devnet'
     OR (terms #>> '{payment,amount}') IS DISTINCT FROM job.amount::text THEN
    refusal := 'agreement-invalid';
  ELSIF expires <= checked_at THEN
    refusal := 'agreement-expired';
  ELSIF job.amount > pol.per_job_cap THEN
    refusal := 'over-cap';
  ELSIF NOT (job.provider_id = ANY (pol.allowed_provider_ids)) OR NOT ((terms ->> 'serviceId') = ANY (pol.allowed_service_ids)) THEN
    refusal := 'not-allowed';
  ELSIF agent IS NULL OR NOT agent.enabled OR agent.mint <> pol.mint
     OR (terms #>> '{payment,mint}') IS DISTINCT FROM pol.mint
     OR (terms #>> '{payment,recipientOwner}') IS DISTINCT FROM agent.recipient_owner
     OR (terms #>> '{payment,recipientTokenAccount}') IS DISTINCT FROM agent.recipient_token_account THEN
    refusal := 'destination-not-allowed';
  END IF;
  IF refusal IS NOT NULL THEN
    RETURN;
  END IF;

  INSERT INTO aetherx.payment_intents (job_id, agreement_hash, amount, mint, recipient_token_account, authorized_at, state)
    VALUES (job.id, job.agreement_hash, job.amount, pol.mint, agent.recipient_token_account, checked_at, 'AUTHORIZED')
    RETURNING id INTO intent_id;
  UPDATE aetherx.jobs SET state = 'PAYMENT_PENDING', revision = revision + 1, updated_at = now() WHERE id = job.id;
END;
$$;

REVOKE ALL ON FUNCTION aetherx.forbid_unrevoke() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.authorize_signing(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.authorize_signing(text) TO aetherx_api;
