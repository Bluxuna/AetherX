-- S3-05: fenced settlement lease on each payment intent. A worker must hold
-- the current lease (owner, fence, unexpired) to persist a signed attempt, and
-- every new claim increments the fence. The database itself refuses an attempt
-- persisted under a stale or expired lease, so a worker that lost its lease can
-- never store (and therefore never broadcast) alternative signed bytes.

ALTER TABLE aetherx.payment_intents
  ADD COLUMN lease_owner text CHECK (lease_owner ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
  ADD COLUMN lease_fence bigint NOT NULL DEFAULT 0 CHECK (lease_fence >= 0),
  ADD COLUMN lease_expires_at timestamptz,
  ADD CONSTRAINT payment_intents_lease_pair CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL));

-- A fence only grows.
CREATE FUNCTION aetherx.forbid_lower_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lease_fence < OLD.lease_fence THEN
    RAISE EXCEPTION 'settlement lease fence cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_intents_fence_monotonic BEFORE UPDATE ON aetherx.payment_intents
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_lower_fence();

-- Every attempt names the lease it was persisted under; it must be the
-- intent's current, unexpired lease. Locks the intent row so a concurrent
-- claim waits until this insert commits or rolls back.
CREATE FUNCTION aetherx.require_current_lease() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_owner text;
  current_fence bigint;
  current_expiry timestamptz;
BEGIN
  SELECT lease_owner, lease_fence, lease_expires_at INTO current_owner, current_fence, current_expiry
    FROM aetherx.payment_intents WHERE id = NEW.intent_id FOR UPDATE;
  IF NEW.lease_owner IS NULL OR NEW.lease_owner IS DISTINCT FROM current_owner
     OR NEW.lease_fence IS DISTINCT FROM current_fence
     OR current_expiry IS NULL OR current_expiry <= clock_timestamp() THEN
    RAISE EXCEPTION 'settlement lease is not current' USING ERRCODE = 'AXL01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_attempts_current_lease BEFORE INSERT ON aetherx.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_current_lease();

REVOKE ALL ON FUNCTION aetherx.forbid_lower_fence(), aetherx.require_current_lease() FROM PUBLIC;
GRANT UPDATE (lease_owner, lease_fence, lease_expires_at) ON aetherx.payment_intents TO aetherx_payment_worker;
