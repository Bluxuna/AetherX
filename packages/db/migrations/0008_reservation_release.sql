-- S2-11: reservation release rules.
--
-- A reservation is released only when no payment for it can still execute:
-- - before the signing authorization (no payment intent exists), when the job
--   is canceled, expires, or is rejected; or
-- - after conclusive non-execution: every attempt the intent authorized ended
--   FAILED (finalized failure) or EXPIRED (conclusive expiry), at least one
--   exists, and the user did not authorize another. The job becomes
--   PAYMENT_FAILED.
-- An authorized intent with no attempt yet, and any pending, unknown,
-- confirmed, or finalized attempt, keeps the reservation. The triggers below
-- hold for every role, the owner included. Releasing moves only the token
-- amount (`reserved_amount`); network fees stay on the separate SOL allowance
-- (`fee_spent_lamports`, TB-6). Converting a reservation to spent at a
-- finalized payment is S3-10; this migration only refuses it earlier.
-- Lock order, as in 0005/0006: intent, reservation, job, policy.

-- True when no payment for the job can still execute. Volatile, so inside a
-- trigger it sees what committed while the caller waited for a row lock.
CREATE FUNCTION aetherx.payment_cannot_execute(target_job text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  intent record;
  total integer;
  open_attempts integer;
BEGIN
  SELECT id, authorized_attempts INTO intent FROM aetherx.payment_intents WHERE job_id = target_job;
  IF NOT FOUND THEN
    RETURN true;
  END IF;
  SELECT count(*), count(*) FILTER (WHERE state NOT IN ('FAILED', 'EXPIRED'))
    INTO total, open_attempts FROM aetherx.payment_attempts WHERE intent_id = intent.id;
  -- authorized_attempts >= 1, so this also requires at least one attempt.
  RETURN open_attempts = 0 AND total = intent.authorized_attempts;
END;
$$;

CREATE FUNCTION aetherx.guard_reservation() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'RESERVED' THEN
      RAISE EXCEPTION 'a new reservation is held' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.policy_id IS DISTINCT FROM OLD.policy_id
     OR NEW.amount IS DISTINCT FROM OLD.amount THEN
    RAISE EXCEPTION 'reservation terms are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
    RETURN NEW;
  END IF;
  IF OLD.state <> 'RESERVED' THEN
    RAISE EXCEPTION 'a released or spent reservation does not change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'RELEASED' AND NOT aetherx.payment_cannot_execute(NEW.job_id) THEN
    RAISE EXCEPTION 'a payment for this reservation may still execute' USING ERRCODE = 'AXR01';
  END IF;
  IF NEW.state = 'SPENT' AND NOT EXISTS (
       SELECT 1 FROM aetherx.payment_attempts a JOIN aetherx.payment_intents i ON i.id = a.intent_id
        WHERE i.job_id = NEW.job_id AND a.state = 'FINALIZED') THEN
    RAISE EXCEPTION 'a reservation is spent only by a finalized payment' USING ERRCODE = 'AXR01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER budget_reservations_guard BEFORE INSERT OR UPDATE ON aetherx.budget_reservations
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_reservation();

-- A job does not end (cancel, expire, reject, fail) while its reservation is held.
CREATE FUNCTION aetherx.require_release_before_end() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.state IN ('CANCELED', 'EXPIRED', 'REJECTED', 'RESULT_REJECTED', 'PAYMENT_FAILED')
     AND NEW.state IS DISTINCT FROM OLD.state
     AND EXISTS (SELECT 1 FROM aetherx.budget_reservations WHERE job_id = NEW.id AND state = 'RESERVED') THEN
    RAISE EXCEPTION 'release the reservation before the job ends' USING ERRCODE = 'AXR01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER jobs_end_after_release BEFORE UPDATE OF state ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_release_before_end();

-- Ends the job in `target_state` and releases its reservation, for the API
-- only. Returns the released amount, or a refusal with nothing written.
CREATE FUNCTION aetherx.release_reservation(target_job text, target_state text, OUT released aetherx.u64, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  intent record;
  intent_found boolean;
  held record;
  held_found boolean;
  job record;
  total integer;
  open_attempts integer;
BEGIN
  IF target_state IS NULL OR target_state NOT IN ('CANCELED', 'EXPIRED', 'REJECTED', 'RESULT_REJECTED', 'PAYMENT_FAILED') THEN
    RAISE EXCEPTION 'not a releasing end state: %', target_state USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT id, state, authorized_attempts INTO intent FROM aetherx.payment_intents WHERE job_id = target_job FOR UPDATE;
  intent_found := FOUND;
  SELECT policy_id, state, amount INTO held FROM aetherx.budget_reservations WHERE job_id = target_job FOR UPDATE;
  held_found := FOUND;
  SELECT id, state INTO job FROM aetherx.jobs WHERE id = target_job FOR UPDATE;
  IF NOT FOUND THEN
    refusal := 'job-missing';
    RETURN;
  END IF;
  -- authorize_signing locks the reservation first: an intent it committed
  -- while this call waited for that lock is visible now.
  IF NOT intent_found AND EXISTS (SELECT 1 FROM aetherx.payment_intents WHERE job_id = target_job) THEN
    refusal := 'payment-may-execute';
    RETURN;
  END IF;
  IF NOT held_found THEN
    refusal := 'no-reservation';
    RETURN;
  ELSIF held.state = 'RELEASED' THEN
    refusal := 'already-released';
    released := held.amount;
    RETURN;
  ELSIF held.state = 'SPENT' THEN
    refusal := 'reservation-spent';
    RETURN;
  END IF;

  IF target_state = 'PAYMENT_FAILED' THEN
    IF NOT intent_found THEN
      refusal := 'not-authorized';
      RETURN;
    END IF;
    SELECT count(*), count(*) FILTER (WHERE state NOT IN ('FAILED', 'EXPIRED'))
      INTO total, open_attempts FROM aetherx.payment_attempts WHERE intent_id = intent.id;
    IF open_attempts > 0 OR total <> intent.authorized_attempts
       OR intent.state NOT IN ('AUTHORIZED', 'PENDING', 'UNKNOWN') THEN
      refusal := 'payment-may-execute';
    ELSIF job.state NOT IN ('PAYMENT_PENDING', 'PAYMENT_UNKNOWN') THEN
      refusal := 'invalid-transition';
    END IF;
  ELSIF intent_found THEN
    -- Past the signing authorization: only a conclusive end can release it.
    refusal := 'payment-may-execute';
  ELSIF NOT (
       (target_state IN ('CANCELED', 'EXPIRED') AND job.state IN
          ('REQUESTED', 'QUOTING', 'NEEDS_APPROVAL', 'OFFER_ACCEPTED', 'WORKING', 'DELIVERED', 'RESULT_VALIDATED'))
    OR (target_state = 'REJECTED' AND job.state IN ('REQUESTED', 'QUOTING', 'NEEDS_APPROVAL'))
    OR (target_state = 'RESULT_REJECTED' AND job.state IN ('WORKING', 'DELIVERED'))) THEN
    refusal := 'invalid-transition';
  END IF;
  IF refusal IS NOT NULL THEN
    RETURN;
  END IF;

  PERFORM 1 FROM aetherx.policies WHERE id = held.policy_id FOR UPDATE;
  UPDATE aetherx.budget_reservations SET state = 'RELEASED', updated_at = now() WHERE job_id = target_job;
  UPDATE aetherx.policies SET reserved_amount = reserved_amount - held.amount, updated_at = now() WHERE id = held.policy_id;
  IF intent_found THEN
    UPDATE aetherx.payment_intents SET state = 'FAILED', lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
     WHERE id = intent.id;
  END IF;
  UPDATE aetherx.jobs SET state = target_state, revision = revision + 1, updated_at = now() WHERE id = target_job;
  INSERT INTO aetherx.job_events (job_id, seq, type, payload)
    VALUES (target_job, 1, 'RESERVATION_RELEASED', jsonb_build_object('amount', held.amount::text, 'policyId', held.policy_id));
  released := held.amount;
END;
$$;

REVOKE ALL ON FUNCTION aetherx.payment_cannot_execute(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.guard_reservation() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.require_release_before_end() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.release_reservation(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.release_reservation(text, text) TO aetherx_api;
