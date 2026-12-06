-- S3-09 / S3-10: verified receipts and final budget accounting.
--
-- The payment worker verifies a receipt from the landed transaction itself
-- (`checkSettlementReceipt`, `packages/solana`) and records it here. A receipt
-- names one attempt and the commitment it was verified at, and must match that
-- attempt, its intent, and the job's accepted agreement exactly. Receipts are
-- append-only.
--
-- The rules below hold for every role, the schema owner included:
-- - a job enters PAYMENT_CONFIRMED only with a verified receipt of one of its
--   attempts, and PAYMENT_FINALIZED only with a finalized receipt; an intent
--   enters CONFIRMED and FINALIZED the same way;
-- - a reservation becomes SPENT only with a finalized receipt (0008 already
--   requires a FINALIZED attempt). The SPENT update itself moves the policy
--   counters (reserved down, spent up, by the reservation amount), so the
--   conversion happens exactly once, together with the state change;
-- - an attempt's network fee (lamports) is recorded once, only for an attempt
--   that executed (FINALIZED or FAILED; an EXPIRED attempt never executed), and
--   equal to its finalized receipt's fee when it has one. Recording it adds it
--   to the policy's SOL fee allowance counter (`fee_spent_lamports`), never to
--   the token budget (TB-6).
--
-- The worker loses its direct UPDATE of the policy counters: they now move
-- only through these triggers and the S2-08/S2-11 functions.
-- Lock order, as everywhere: intent, (attempt,) reservation, job, policy.

CREATE TABLE aetherx.payment_receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempt_id bigint NOT NULL REFERENCES aetherx.payment_attempts (id),
  commitment text NOT NULL CHECK (commitment IN ('confirmed', 'finalized')),
  signature aetherx.solana_signature NOT NULL,
  slot aetherx.u64 NOT NULL,
  block_time timestamptz NOT NULL,
  agreement_hash aetherx.sha256_hex NOT NULL,
  amount aetherx.u64 NOT NULL CHECK (amount > 0),
  mint aetherx.solana_address NOT NULL,
  source_token_account aetherx.solana_address NOT NULL,
  recipient_token_account aetherx.solana_address NOT NULL,
  fee_lamports aetherx.u64 NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, commitment)
);

ALTER TABLE aetherx.payment_attempts ADD COLUMN fee_lamports aetherx.u64;

-- A receipt matches its attempt, intent, and accepted agreement; append-only.
CREATE FUNCTION aetherx.guard_receipt() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  a record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'payment receipts are append-only' USING ERRCODE = 'check_violation';
  END IF;
  SELECT pa.signature, pa.state, i.agreement_hash AS intent_hash, i.amount, i.mint, i.recipient_token_account,
         j.agreement_hash AS job_hash, j.agreement_bytes
    INTO a
    FROM aetherx.payment_attempts pa
    JOIN aetherx.payment_intents i ON i.id = pa.intent_id
    JOIN aetherx.jobs j ON j.id = i.job_id
   WHERE pa.id = NEW.attempt_id;
  IF NOT FOUND
     OR NEW.signature IS DISTINCT FROM a.signature
     OR NEW.agreement_hash IS DISTINCT FROM a.intent_hash OR NEW.agreement_hash IS DISTINCT FROM a.job_hash
     OR NEW.amount IS DISTINCT FROM a.amount OR NEW.mint IS DISTINCT FROM a.mint
     OR NEW.recipient_token_account IS DISTINCT FROM a.recipient_token_account
     OR NEW.source_token_account IS DISTINCT FROM
        (convert_from(a.agreement_bytes, 'UTF8')::jsonb #>> '{payment,sourceTokenAccount}') THEN
    RAISE EXCEPTION 'receipt does not match its attempt and agreement' USING ERRCODE = 'AXV01';
  END IF;
  IF (NEW.commitment = 'finalized' AND a.state <> 'FINALIZED')
     OR (NEW.commitment = 'confirmed' AND a.state NOT IN ('CONFIRMED', 'FINALIZED')) THEN
    RAISE EXCEPTION 'attempt is % and cannot have a % receipt', a.state, NEW.commitment USING ERRCODE = 'AXV01';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payment_receipts_guard BEFORE INSERT OR UPDATE OR DELETE ON aetherx.payment_receipts
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_receipt();

-- True when one of the job's attempts has a receipt at `needed` commitment or stronger.
CREATE FUNCTION aetherx.job_has_receipt(target_job text, needed text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM aetherx.payment_receipts r
      JOIN aetherx.payment_attempts a ON a.id = r.attempt_id
      JOIN aetherx.payment_intents i ON i.id = a.intent_id
     WHERE i.job_id = target_job AND (needed = 'confirmed' OR r.commitment = 'finalized'));
$$;

CREATE FUNCTION aetherx.require_payment_receipt() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target_job text;
  needed text;
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'jobs' THEN
    target_job := NEW.id;
    needed := CASE NEW.state WHEN 'PAYMENT_CONFIRMED' THEN 'confirmed' WHEN 'PAYMENT_FINALIZED' THEN 'finalized' END;
  ELSIF TG_TABLE_NAME = 'payment_intents' THEN
    target_job := NEW.job_id;
    needed := CASE NEW.state WHEN 'CONFIRMED' THEN 'confirmed' WHEN 'FINALIZED' THEN 'finalized' END;
  ELSE
    target_job := NEW.job_id;
    needed := CASE NEW.state WHEN 'SPENT' THEN 'finalized' END;
  END IF;
  IF needed IS NOT NULL AND NOT aetherx.job_has_receipt(target_job, needed) THEN
    RAISE EXCEPTION '% needs a verified % receipt', NEW.state, needed USING ERRCODE = 'AXV01';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER jobs_payment_receipt BEFORE UPDATE OF state ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_payment_receipt();
CREATE TRIGGER payment_intents_receipt BEFORE UPDATE OF state ON aetherx.payment_intents
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_payment_receipt();
CREATE TRIGGER budget_reservations_spend_receipt BEFORE UPDATE OF state ON aetherx.budget_reservations
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_payment_receipt();

-- RESERVED -> SPENT moves the policy counters in the same statement, exactly once.
CREATE FUNCTION aetherx.account_spent_reservation() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE aetherx.policies
     SET reserved_amount = reserved_amount - NEW.amount, spent_amount = spent_amount + NEW.amount, updated_at = now()
   WHERE id = NEW.policy_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER budget_reservations_spend_accounting AFTER UPDATE OF state ON aetherx.budget_reservations
  FOR EACH ROW WHEN (OLD.state = 'RESERVED' AND NEW.state = 'SPENT')
  EXECUTE FUNCTION aetherx.account_spent_reservation();

-- A network fee is recorded once, for an executed attempt, matching its finalized receipt.
CREATE FUNCTION aetherx.guard_attempt_fee() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  receipt_fee aetherx.u64;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.fee_lamports IS NOT NULL THEN
      RAISE EXCEPTION 'a new attempt has no fee yet' USING ERRCODE = 'AXV02';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.fee_lamports IS NOT DISTINCT FROM OLD.fee_lamports THEN
    RETURN NEW;
  END IF;
  IF OLD.fee_lamports IS NOT NULL OR NEW.state NOT IN ('FINALIZED', 'FAILED') THEN
    RAISE EXCEPTION 'a fee is recorded once, for an executed attempt' USING ERRCODE = 'AXV02';
  END IF;
  SELECT fee_lamports INTO receipt_fee FROM aetherx.payment_receipts WHERE attempt_id = NEW.id AND commitment = 'finalized';
  IF NEW.state = 'FINALIZED' AND receipt_fee IS DISTINCT FROM NEW.fee_lamports THEN
    RAISE EXCEPTION 'a finalized attempt''s fee must equal its finalized receipt' USING ERRCODE = 'AXV02';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payment_attempts_fee_guard BEFORE INSERT OR UPDATE ON aetherx.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_attempt_fee();

CREATE FUNCTION aetherx.account_attempt_fee() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE aetherx.policies p
     SET fee_spent_lamports = p.fee_spent_lamports + NEW.fee_lamports, updated_at = now()
    FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id
   WHERE i.id = NEW.intent_id AND p.id = j.policy_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER payment_attempts_fee_accounting AFTER UPDATE OF fee_lamports ON aetherx.payment_attempts
  FOR EACH ROW WHEN (OLD.fee_lamports IS NULL AND NEW.fee_lamports IS NOT NULL)
  EXECUTE FUNCTION aetherx.account_attempt_fee();

REVOKE ALL ON FUNCTION aetherx.guard_receipt() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.job_has_receipt(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.require_payment_receipt() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.account_spent_reservation() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.guard_attempt_fee() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.account_attempt_fee() FROM PUBLIC;
REVOKE ALL ON aetherx.payment_receipts FROM PUBLIC;
GRANT SELECT, INSERT ON aetherx.payment_receipts TO aetherx_payment_worker;
GRANT USAGE ON SEQUENCE aetherx.payment_receipts_id_seq TO aetherx_payment_worker;
GRANT SELECT ON aetherx.payment_receipts TO aetherx_api;
REVOKE UPDATE (reserved_amount, spent_amount, fee_spent_lamports) ON aetherx.policies FROM aetherx_payment_worker;
