-- S3-06: bounded broadcasting of persisted bytes. Each send is counted and
-- committed before it happens, so the retry limit also holds across crashes.
-- The count never decreases, and the last error is kept short and contains
-- no transaction bytes.

ALTER TABLE aetherx.payment_attempts
  ADD COLUMN broadcast_count integer NOT NULL DEFAULT 0 CHECK (broadcast_count >= 0),
  ADD COLUMN last_broadcast_at timestamptz,
  ADD COLUMN last_broadcast_error text CHECK (length(last_broadcast_error) <= 300),
  ADD CONSTRAINT payment_attempts_broadcast_time CHECK ((broadcast_count = 0) = (last_broadcast_at IS NULL));

CREATE FUNCTION aetherx.forbid_lower_broadcast_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.broadcast_count < OLD.broadcast_count THEN
    RAISE EXCEPTION 'broadcast count cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_attempts_broadcast_count_monotonic BEFORE UPDATE ON aetherx.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_lower_broadcast_count();

REVOKE ALL ON FUNCTION aetherx.forbid_lower_broadcast_count() FROM PUBLIC;
