-- S3-08: no automatic rebuild. A payment intent allows as many attempts as it
-- has authorizations (`authorized_attempts`, 1 at the signing authorization).
-- A new attempt is possible only when every earlier attempt ended conclusively
-- (FAILED with a finalized failure, or EXPIRED with conclusive expiry evidence)
-- and a fresh authorization was recorded through
-- `aetherx.authorize_new_attempt`. The triggers below apply to every role,
-- the owner included, so a manual reset by SQL cannot bypass a live or
-- unresolved attempt; only disabling triggers (a schema change) can.
-- Lock order everywhere: intent, reservation, job, policy.

ALTER TABLE aetherx.payment_intents
  ADD COLUMN authorized_attempts integer NOT NULL DEFAULT 1 CHECK (authorized_attempts >= 1);

-- A new attempt: signed, numbered next, within the authorizations, and only
-- after every earlier attempt ended conclusively.
CREATE FUNCTION aetherx.require_authorized_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed integer;
  total integer;
  open_attempts integer;
BEGIN
  SELECT authorized_attempts INTO allowed FROM aetherx.payment_intents WHERE id = NEW.intent_id FOR UPDATE;
  SELECT count(*), count(*) FILTER (WHERE state NOT IN ('FAILED', 'EXPIRED'))
    INTO total, open_attempts FROM aetherx.payment_attempts WHERE intent_id = NEW.intent_id;
  IF NEW.state IS DISTINCT FROM 'SIGNED' OR open_attempts > 0
     OR NEW.attempt_number IS DISTINCT FROM total + 1 OR NEW.attempt_number > allowed THEN
    RAISE EXCEPTION 'new payment attempt is not authorized' USING ERRCODE = 'AXA01';
  END IF;
  RETURN NEW;
END;
$$;
-- Named to fire after payment_attempts_current_lease (triggers fire by name).
CREATE TRIGGER payment_attempts_new_requires_authorization BEFORE INSERT ON aetherx.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_authorized_attempt();

-- Attempt states move only forward. FAILED and EXPIRED need their evidence
-- written in the same update; ended attempts never change state again.
CREATE FUNCTION aetherx.guard_attempt_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
    RETURN NEW;
  END IF;
  IF OLD.state IN ('FINALIZED', 'FAILED', 'EXPIRED') OR NEW.state = 'SIGNED'
     OR (OLD.state = 'CONFIRMED' AND NEW.state <> 'FINALIZED')
     OR (NEW.state = 'FAILED' AND (NEW.reconciliation IS NOT DISTINCT FROM OLD.reconciliation
         OR (NEW.reconciliation ->> 'outcome') IS DISTINCT FROM 'finalized-failure'))
     OR (NEW.state = 'EXPIRED' AND (NEW.reconciliation IS NOT DISTINCT FROM OLD.reconciliation
         OR (NEW.reconciliation ->> 'outcome') IS DISTINCT FROM 'conclusive-expiry')) THEN
    RAISE EXCEPTION 'payment attempt cannot move from % to %', OLD.state, NEW.state USING ERRCODE = 'AXA02';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_attempts_state_forward BEFORE UPDATE ON aetherx.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_attempt_state();

-- An intent returns to AUTHORIZED only together with one more authorization,
-- and only once every attempt it authorized has ended conclusively.
CREATE FUNCTION aetherx.guard_intent_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  total integer;
  open_attempts integer;
BEGIN
  IF NEW.authorized_attempts = OLD.authorized_attempts + 1 THEN
    SELECT count(*), count(*) FILTER (WHERE state NOT IN ('FAILED', 'EXPIRED'))
      INTO total, open_attempts FROM aetherx.payment_attempts WHERE intent_id = NEW.id;
    IF NEW.state <> 'AUTHORIZED' OR open_attempts > 0 OR total <> OLD.authorized_attempts THEN
      RAISE EXCEPTION 'a new authorization needs every earlier attempt ended conclusively' USING ERRCODE = 'AXA03';
    END IF;
  ELSIF NEW.authorized_attempts <> OLD.authorized_attempts THEN
    RAISE EXCEPTION 'authorizations only increase one at a time' USING ERRCODE = 'AXA03';
  ELSIF NEW.state = 'AUTHORIZED' AND OLD.state <> 'AUTHORIZED' THEN
    RAISE EXCEPTION 'an intent is authorized again only by a fresh authorization' USING ERRCODE = 'AXA03';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_intents_authorization_guard BEFORE UPDATE ON aetherx.payment_intents
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_intent_authorization();

-- Fresh authorization for one more attempt, for the API only (the worker can
-- never authorize). It rechecks, under locks, that every earlier attempt ended
-- conclusively, the reservation is still held for the amount, the job awaits
-- payment, and the policy is neither revoked nor outside its validity. It
-- clears any settlement lease, so work started before it cannot continue.
CREATE FUNCTION aetherx.authorize_new_attempt(target bigint) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  intent record;
  held record;
  job record;
  pol record;
  total integer;
  open_attempts integer;
BEGIN
  SELECT id, job_id, amount, state, authorized_attempts INTO intent
    FROM aetherx.payment_intents WHERE id = target FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment intent does not exist' USING ERRCODE = 'AXA03';
  END IF;
  SELECT count(*), count(*) FILTER (WHERE state NOT IN ('FAILED', 'EXPIRED'))
    INTO total, open_attempts FROM aetherx.payment_attempts WHERE intent_id = target;
  -- authorized_attempts >= 1, so this also refuses an intent with no attempt yet.
  IF open_attempts > 0 OR total <> intent.authorized_attempts
     OR intent.state NOT IN ('AUTHORIZED', 'PENDING', 'UNKNOWN') THEN
    RAISE EXCEPTION 'no conclusively ended attempt to replace, or an attempt may still execute' USING ERRCODE = 'AXA03';
  END IF;
  SELECT state, amount INTO held FROM aetherx.budget_reservations WHERE job_id = intent.job_id FOR UPDATE;
  IF held.state IS DISTINCT FROM 'RESERVED' OR held.amount IS DISTINCT FROM intent.amount THEN
    RAISE EXCEPTION 'reservation is not held for the intent amount' USING ERRCODE = 'AXA03';
  END IF;
  SELECT state, policy_id INTO job FROM aetherx.jobs WHERE id = intent.job_id FOR UPDATE;
  IF job.state NOT IN ('PAYMENT_PENDING', 'PAYMENT_UNKNOWN') THEN
    RAISE EXCEPTION 'job is not awaiting payment' USING ERRCODE = 'AXA03';
  END IF;
  -- Shares the policy row lock with revocation, which updates this row.
  SELECT revoked_at, valid_from, valid_until INTO pol FROM aetherx.policies WHERE id = job.policy_id FOR SHARE;
  IF pol.revoked_at IS NOT NULL OR now() < pol.valid_from OR now() >= pol.valid_until THEN
    RAISE EXCEPTION 'policy is revoked or not valid now' USING ERRCODE = 'AXA03';
  END IF;
  UPDATE aetherx.jobs SET state = 'PAYMENT_PENDING', revision = revision + 1, updated_at = now()
   WHERE id = intent.job_id AND state = 'PAYMENT_UNKNOWN';
  UPDATE aetherx.payment_intents
     SET authorized_attempts = authorized_attempts + 1, state = 'AUTHORIZED', authorized_at = now(),
         lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
   WHERE id = target;
  RETURN intent.authorized_attempts + 1;
END;
$$;

REVOKE ALL ON FUNCTION aetherx.require_authorized_attempt() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.guard_attempt_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.guard_intent_authorization() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.authorize_new_attempt(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.authorize_new_attempt(bigint) TO aetherx_api;
