-- S2-06: durable message idempotency and replay checks.
--
-- One record per authenticated commerce message, claimed before the message
-- is applied and finished in the same transaction as the state change it
-- causes (`packages/db/src/messages.ts`). The rules below hold for every role,
-- the schema owner included:
-- - a sender uses each nonce and each message ID once (the nonce is already
--   unique per sender in 0001; this adds the message ID);
-- - a record starts PROCESSING and never commits that way: it commits only
--   with its outcome and recorded response, so the record and the state change
--   commit or roll back together;
-- - a finished outcome (ACCEPTED or REJECTED) and its response are final, and
--   the message's identity never changes;
-- - a record is kept until the message expires. Expired messages are refused
--   by signature verification and by the insert below, so a record removed
--   after expiry can never let the same message apply again.
--
-- Persistence was never enabled before this migration (`persistenceEnabled`
-- is false), so the table is empty and the new columns can be NOT NULL.
-- Lock order: the message record first (its insert waits for an in-flight
-- duplicate), then intent, reservation, job, policy. The job reference is
-- checked at commit, so the insert takes no lock on the job row out of order.

ALTER TABLE aetherx.messages
  ADD COLUMN message_id aetherx.entity_id NOT NULL,
  ADD COLUMN expires_at timestamptz NOT NULL,
  -- The reply sent for the message, returned unchanged to an exact retry. Redacted.
  ADD COLUMN response jsonb,
  ADD CONSTRAINT messages_sender_message_id_key UNIQUE (sender_id, message_id),
  ADD CONSTRAINT messages_response_object CHECK (jsonb_typeof(response) = 'object'),
  ADD CONSTRAINT messages_response_size CHECK (length(response::text) <= 4000),
  ADD CONSTRAINT messages_response_when_finished CHECK ((outcome = 'PROCESSING') = (response IS NULL));

-- A REQUEST may create its job in the same transaction, and checking the
-- reference at commit keeps the job lock after the locks the state change takes.
ALTER TABLE aetherx.messages ALTER CONSTRAINT messages_job_id_fkey DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION aetherx.guard_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.outcome <> 'PROCESSING' THEN
      RAISE EXCEPTION 'a message record starts processing' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'the message has expired' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    -- Until expiry the record is what refuses a replay of the message.
    IF OLD.expires_at > clock_timestamp() THEN
      RAISE EXCEPTION 'a message record is kept until the message expires' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.digest IS DISTINCT FROM OLD.digest OR NEW.sender_id IS DISTINCT FROM OLD.sender_id
     OR NEW.nonce IS DISTINCT FROM OLD.nonce OR NEW.message_id IS DISTINCT FROM OLD.message_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.job_id IS DISTINCT FROM OLD.job_id
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'message identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.outcome <> 'PROCESSING' AND (NEW.outcome IS DISTINCT FROM OLD.outcome
     OR NEW.response IS DISTINCT FROM OLD.response OR NEW.processed_at IS DISTINCT FROM OLD.processed_at) THEN
    RAISE EXCEPTION 'a finished message outcome is final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messages_guard BEFORE INSERT OR UPDATE OR DELETE ON aetherx.messages
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_message();

-- Runs at commit: the record must have left PROCESSING by then.
CREATE FUNCTION aetherx.require_finished_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM aetherx.messages WHERE digest = NEW.digest AND outcome = 'PROCESSING') THEN
    RAISE EXCEPTION 'a message record commits only with its outcome' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER messages_finished_at_commit AFTER INSERT ON aetherx.messages
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION aetherx.require_finished_message();

REVOKE ALL ON FUNCTION aetherx.guard_message() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.require_finished_message() FROM PUBLIC;
