-- S2-01: AetherX domain and task tables (architecture §6). Money is stored as
-- exact integer base units; nothing here uses floating point. Later tasks
-- (S2-03–S2-11, S3-05–S3-10) add behaviour through new migrations, never by
-- editing this file.

CREATE SCHEMA aetherx;

-- Exact unsigned 64-bit base units. Unconstrained numeric keeps fractions so
-- the CHECK rejects them instead of silently rounding.
CREATE DOMAIN aetherx.u64 AS numeric
  CHECK (VALUE = trunc(VALUE) AND VALUE >= 0 AND VALUE <= 18446744073709551615);
CREATE DOMAIN aetherx.sha256_hex AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');
CREATE DOMAIN aetherx.entity_id AS text CHECK (VALUE ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$');
CREATE DOMAIN aetherx.solana_address AS text CHECK (VALUE ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$');
CREATE DOMAIN aetherx.solana_signature AS text CHECK (VALUE ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$');

CREATE TABLE aetherx.users (
  id aetherx.entity_id PRIMARY KEY,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Matches the S2-02 SessionStore record: only hashes are stored.
CREATE TABLE aetherx.sessions (
  id_hash aetherx.sha256_hex PRIMARY KEY,
  csrf_hash aetherx.sha256_hex NOT NULL,
  user_id aetherx.entity_id NOT NULL REFERENCES aetherx.users (id),
  origin text NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms >= 0),
  expires_at_ms bigint NOT NULL,
  CHECK (expires_at_ms > issued_at_ms)
);

-- Pinned providers (registry): endpoint, identity key, and payment recipient.
CREATE TABLE aetherx.agents (
  provider_id aetherx.entity_id PRIMARY KEY,
  endpoint text NOT NULL CHECK (length(endpoint) BETWEEN 1 AND 2048),
  public_key_pem text NOT NULL CHECK (length(public_key_pem) BETWEEN 1 AND 4096),
  mint aetherx.solana_address NOT NULL,
  recipient_owner aetherx.solana_address NOT NULL,
  recipient_token_account aetherx.solana_address NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Spending policy. The budget invariant spent + reserved <= total is a row
-- constraint, so concurrent reservations must update this row under a lock.
CREATE TABLE aetherx.policies (
  id aetherx.entity_id PRIMARY KEY,
  owner_id aetherx.entity_id NOT NULL REFERENCES aetherx.users (id),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  mint aetherx.solana_address NOT NULL,
  allowed_provider_ids text[] NOT NULL,
  allowed_service_ids text[] NOT NULL,
  per_job_cap aetherx.u64 NOT NULL CHECK (per_job_cap > 0),
  total_budget aetherx.u64 NOT NULL,
  reserved_amount aetherx.u64 NOT NULL DEFAULT 0,
  spent_amount aetherx.u64 NOT NULL DEFAULT 0,
  -- Network fees are tracked apart from the token budget (TB-6).
  fee_allowance_lamports aetherx.u64 NOT NULL,
  fee_spent_lamports aetherx.u64 NOT NULL DEFAULT 0,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  revoked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (spent_amount + reserved_amount <= total_budget),
  CHECK (per_job_cap <= total_budget),
  CHECK (fee_spent_lamports <= fee_allowance_lamports),
  CHECK (valid_until > valid_from)
);

CREATE TABLE aetherx.jobs (
  id aetherx.entity_id PRIMARY KEY,
  owner_id aetherx.entity_id NOT NULL REFERENCES aetherx.users (id),
  policy_id aetherx.entity_id NOT NULL REFERENCES aetherx.policies (id),
  policy_revision integer NOT NULL CHECK (policy_revision >= 1),
  state text NOT NULL CHECK (state IN (
    'REQUESTED', 'QUOTING', 'OFFER_ACCEPTED', 'WORKING', 'DELIVERED',
    'RESULT_VALIDATED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'PAYMENT_FINALIZED',
    'NEEDS_APPROVAL', 'REJECTED', 'EXPIRED', 'CANCELED', 'RESULT_REJECTED',
    'PAYMENT_UNKNOWN', 'PAYMENT_FAILED')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  request jsonb NOT NULL,
  provider_id aetherx.entity_id REFERENCES aetherx.agents (provider_id),
  -- Immutable once set: canonical accepted agreement bytes and their hash.
  agreement_bytes bytea,
  agreement_hash aetherx.sha256_hex,
  amount aetherx.u64,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((agreement_bytes IS NULL) = (agreement_hash IS NULL)),
  CHECK ((agreement_hash IS NULL) = (amount IS NULL)),
  CHECK ((agreement_hash IS NULL) OR provider_id IS NOT NULL),
  CHECK (amount IS NULL OR amount > 0)
);

CREATE FUNCTION aetherx.forbid_changed_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.agreement_hash IS NOT NULL AND (
       NEW.agreement_hash IS DISTINCT FROM OLD.agreement_hash OR
       NEW.agreement_bytes IS DISTINCT FROM OLD.agreement_bytes OR
       NEW.amount IS DISTINCT FROM OLD.amount OR
       NEW.provider_id IS DISTINCT FROM OLD.provider_id OR
       NEW.policy_id IS DISTINCT FROM OLD.policy_id OR
       NEW.owner_id IS DISTINCT FROM OLD.owner_id) THEN
    RAISE EXCEPTION 'accepted agreement binding is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER jobs_binding_immutable BEFORE UPDATE ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_changed_binding();

-- Provider-authenticated offers; versions are append-only (no UPDATE grant).
CREATE TABLE aetherx.offers (
  job_id aetherx.entity_id NOT NULL REFERENCES aetherx.jobs (id),
  provider_id aetherx.entity_id NOT NULL REFERENCES aetherx.agents (provider_id),
  offer_id aetherx.entity_id NOT NULL,
  offer_version integer NOT NULL CHECK (offer_version >= 1),
  envelope jsonb NOT NULL,
  envelope_hash aetherx.sha256_hex NOT NULL,
  amount aetherx.u64 NOT NULL CHECK (amount > 0),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, provider_id, offer_version)
);

-- Replay protection: one processed outcome per message digest and sender nonce.
CREATE TABLE aetherx.messages (
  digest aetherx.sha256_hex PRIMARY KEY,
  sender_id aetherx.entity_id NOT NULL,
  nonce aetherx.sha256_hex NOT NULL,
  job_id aetherx.entity_id REFERENCES aetherx.jobs (id),
  kind text NOT NULL CHECK (kind IN ('REQUEST', 'OFFER', 'ACCEPT', 'DELIVER')),
  outcome text NOT NULL CHECK (outcome IN ('PROCESSING', 'ACCEPTED', 'REJECTED')),
  processed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sender_id, nonce)
);

CREATE TABLE aetherx.results (
  job_id aetherx.entity_id PRIMARY KEY REFERENCES aetherx.jobs (id),
  result jsonb NOT NULL,
  result_hash aetherx.sha256_hex NOT NULL,
  verifier_outcome text NOT NULL CHECK (verifier_outcome IN ('ACCEPTED', 'REJECTED')),
  validated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE aetherx.budget_reservations (
  job_id aetherx.entity_id PRIMARY KEY REFERENCES aetherx.jobs (id),
  policy_id aetherx.entity_id NOT NULL REFERENCES aetherx.policies (id),
  amount aetherx.u64 NOT NULL CHECK (amount > 0),
  state text NOT NULL CHECK (state IN ('RESERVED', 'RELEASED', 'SPENT')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One settlement intent per job; created at the durable signing authorization (S2-09).
CREATE TABLE aetherx.payment_intents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id aetherx.entity_id NOT NULL UNIQUE REFERENCES aetherx.jobs (id),
  agreement_hash aetherx.sha256_hex NOT NULL,
  amount aetherx.u64 NOT NULL CHECK (amount > 0),
  mint aetherx.solana_address NOT NULL,
  recipient_token_account aetherx.solana_address NOT NULL,
  authorized_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('AUTHORIZED', 'PENDING', 'CONFIRMED', 'FINALIZED', 'UNKNOWN', 'FAILED')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Signed bytes are persisted before broadcast (S3-05) and never rewritten.
CREATE TABLE aetherx.payment_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  intent_id bigint NOT NULL REFERENCES aetherx.payment_intents (id),
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  signature aetherx.solana_signature NOT NULL UNIQUE,
  wire_transaction text NOT NULL CHECK (wire_transaction ~ '^[A-Za-z0-9+/]+=*$' AND length(wire_transaction) <= 1700),
  blockhash aetherx.solana_address NOT NULL,
  last_valid_block_height aetherx.u64 NOT NULL,
  state text NOT NULL CHECK (state IN ('SIGNED', 'BROADCAST', 'CONFIRMED', 'FINALIZED', 'UNKNOWN', 'FAILED', 'EXPIRED')),
  lease_owner text,
  lease_fence bigint NOT NULL DEFAULT 0 CHECK (lease_fence >= 0),
  reconciliation jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (intent_id, attempt_number)
);
-- At most one potentially executable attempt per intent.
CREATE UNIQUE INDEX payment_attempts_one_live ON aetherx.payment_attempts (intent_id)
  WHERE state IN ('SIGNED', 'BROADCAST', 'CONFIRMED', 'UNKNOWN');

CREATE FUNCTION aetherx.forbid_changed_signed_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.intent_id IS DISTINCT FROM OLD.intent_id OR
     NEW.attempt_number IS DISTINCT FROM OLD.attempt_number OR
     NEW.signature IS DISTINCT FROM OLD.signature OR
     NEW.wire_transaction IS DISTINCT FROM OLD.wire_transaction OR
     NEW.blockhash IS DISTINCT FROM OLD.blockhash OR
     NEW.last_valid_block_height IS DISTINCT FROM OLD.last_valid_block_height THEN
    RAISE EXCEPTION 'signed payment attempt bytes are immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_attempts_bytes_immutable BEFORE UPDATE ON aetherx.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_changed_signed_bytes();

-- Ordered UI/audit events; payloads must already be redacted.
CREATE TABLE aetherx.job_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id aetherx.entity_id NOT NULL REFERENCES aetherx.jobs (id),
  seq integer NOT NULL CHECK (seq >= 1),
  type text NOT NULL CHECK (type ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, seq)
);

-- Durable pending actions with fenced leases (S2-10).
CREATE TABLE aetherx.work_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{0,63}$'),
  job_id aetherx.entity_id REFERENCES aetherx.jobs (id),
  state text NOT NULL CHECK (state IN ('PENDING', 'LEASED', 'DONE', 'FAILED')),
  lease_owner text,
  lease_expires_at timestamptz,
  fence bigint NOT NULL DEFAULT 0 CHECK (fence >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  not_before timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'LEASED') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))
);

-- Provider-side A2A task store (S2-07). Providers never read buyer policies or settlement tables.
CREATE TABLE aetherx.provider_tasks (
  provider_id aetherx.entity_id NOT NULL,
  task_id text NOT NULL CHECK (length(task_id) BETWEEN 1 AND 128),
  job_id aetherx.entity_id NOT NULL,
  request_digest aetherx.sha256_hex NOT NULL,
  state text NOT NULL CHECK (state IN ('SUBMITTED', 'WORKING', 'COMPLETED', 'FAILED', 'CANCELED')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_id, task_id),
  UNIQUE (provider_id, job_id)
);
