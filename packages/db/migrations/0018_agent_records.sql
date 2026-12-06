-- SC-35: hash-only request/completion records, separate from payment authority.
-- Deployments provision PUBLIC identity pins only; no key is stored here.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aetherx_record_worker') THEN
    CREATE ROLE aetherx_record_worker NOLOGIN;
  END IF;
END $$;
GRANT USAGE ON SCHEMA aetherx TO aetherx_record_worker;

CREATE TABLE aetherx.record_identities (
  agent_id aetherx.entity_id PRIMARY KEY,
  address aetherx.solana_address NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('coordinator', 'provider')),
  max_fee_lamports aetherx.u64 NOT NULL CHECK (max_fee_lamports > 0),
  fee_allowance_lamports aetherx.u64 NOT NULL,
  reserved_fee_lamports aetherx.u64 NOT NULL DEFAULT 0,
  spent_fee_lamports aetherx.u64 NOT NULL DEFAULT 0,
  CHECK (reserved_fee_lamports + spent_fee_lamports <= fee_allowance_lamports)
);
CREATE TABLE aetherx.agent_records (
  job_id aetherx.entity_id NOT NULL REFERENCES aetherx.jobs(id),
  kind text NOT NULL CHECK (kind IN ('request', 'response')),
  agent_id aetherx.entity_id NOT NULL REFERENCES aetherx.record_identities(agent_id),
  signer aetherx.solana_address NOT NULL,
  provider_id aetherx.entity_id NOT NULL,
  agreement_hash aetherx.sha256_hex NOT NULL,
  input_hash aetherx.sha256_hex NOT NULL,
  result_hash aetherx.sha256_hex,
  request_signature aetherx.solana_signature,
  state text NOT NULL DEFAULT 'QUEUED'
    CHECK (state IN ('QUEUED', 'SIGNED', 'UNKNOWN', 'CONFIRMED', 'FINALIZED', 'FAILED')),
  signature aetherx.solana_signature UNIQUE,
  slot aetherx.u64,
  fee_lamports aetherx.u64,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, kind),
  CHECK ((kind = 'response') = (result_hash IS NOT NULL)),
  CHECK ((kind = 'response') = (request_signature IS NOT NULL)),
  CHECK ((state = 'QUEUED') = (signature IS NULL)),
  CHECK ((state IN ('CONFIRMED', 'FINALIZED', 'FAILED')) = (verified_at IS NOT NULL)),
  CHECK ((verified_at IS NULL) = (slot IS NULL)),
  CHECK ((verified_at IS NULL) = (fee_lamports IS NULL))
);
CREATE TABLE aetherx.agent_record_attempts (
  job_id aetherx.entity_id NOT NULL,
  kind text NOT NULL,
  signature aetherx.solana_signature NOT NULL UNIQUE,
  wire_transaction text NOT NULL CHECK (length(wire_transaction) BETWEEN 1 AND 4096),
  blockhash aetherx.solana_address NOT NULL,
  last_valid_block_height aetherx.u64 NOT NULL,
  broadcasts integer NOT NULL DEFAULT 0 CHECK (broadcasts BETWEEN 0 AND 3),
  fee_reserved aetherx.u64 NOT NULL,
  PRIMARY KEY (job_id, kind),
  FOREIGN KEY (job_id, kind) REFERENCES aetherx.agent_records(job_id, kind)
);

CREATE FUNCTION aetherx.queue_agent_request(caller text, target_job text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE j record; a jsonb; pin record;
BEGIN
  SELECT * INTO j FROM aetherx.jobs WHERE id = target_job AND owner_id = caller FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'record job not found' USING ERRCODE = 'check_violation'; END IF;
  -- Exact repeats do not create another record or reserve another fee.
  IF EXISTS (SELECT 1 FROM aetherx.agent_records WHERE job_id = target_job AND kind = 'request') THEN RETURN; END IF;
  IF j.state NOT IN ('OFFER_ACCEPTED', 'WORKING') OR j.agreement_bytes IS NULL THEN
    RAISE EXCEPTION 'request needs an accepted job' USING ERRCODE = 'check_violation';
  END IF;
  a := convert_from(j.agreement_bytes, 'UTF8')::jsonb;
  SELECT * INTO pin FROM aetherx.record_identities WHERE agent_id = a ->> 'buyerId' AND kind = 'coordinator';
  IF NOT FOUND OR pin.address = a -> 'payment' ->> 'payer' THEN
    RAISE EXCEPTION 'dedicated coordinator record identity required' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM aetherx.record_identities WHERE agent_id = j.provider_id AND kind = 'provider'
                 AND address <> a -> 'payment' ->> 'payer') THEN
    RAISE EXCEPTION 'dedicated provider record identity required' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO aetherx.agent_records(job_id, kind, agent_id, signer, provider_id, agreement_hash, input_hash)
    VALUES (j.id, 'request', pin.agent_id, pin.address, j.provider_id, j.agreement_hash, a ->> 'inputHash')
    ON CONFLICT DO NOTHING;
END $$;

CREATE FUNCTION aetherx.queue_agent_response(provider text, target_job text) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE request record; task record; pin record; content jsonb; content_hash text; agreement jsonb;
BEGIN
  SELECT * INTO request FROM aetherx.agent_records WHERE job_id = target_job AND kind = 'request' FOR SHARE;
  IF NOT FOUND OR request.provider_id <> provider OR request.state <> 'FINALIZED' THEN
    RAISE EXCEPTION 'finalized request for this provider required' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO task FROM aetherx.provider_tasks WHERE job_id = target_job AND provider_id = provider AND state = 'COMPLETED';
  SELECT convert_from(agreement_bytes, 'UTF8')::jsonb INTO agreement FROM aetherx.jobs WHERE id = target_job;
  IF task.task_id IS NULL OR task.request_digest <> request.agreement_hash
     OR task.result ->> 'jobId' IS DISTINCT FROM target_job
     OR task.result ->> 'agreementHash' IS DISTINCT FROM request.agreement_hash::text
     OR task.result ->> 'inputHash' IS DISTINCT FROM request.input_hash::text
     OR task.result ->> 'outputSchemaVersion' IS DISTINCT FROM agreement ->> 'outputSchemaVersion'
     OR task.result ->> 'offerVersion' IS DISTINCT FROM agreement ->> 'offerVersion'
     OR task.result -> 'result' ->> 'productId' IS DISTINCT FROM agreement ->> 'productId'
     OR task.result ->> 'providerId' IS DISTINCT FROM provider THEN
    RAISE EXCEPTION 'completed bound provider task required' USING ERRCODE = 'check_violation';
  END IF;
  content := task.result -> 'result';
  IF jsonb_typeof(content) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'completion content required' USING ERRCODE = 'check_violation';
  END IF;
  -- Same representation as migration 0016; never hash a provider-supplied hash.
  content_hash := encode(sha256(convert_to(content::text, 'UTF8')), 'hex');
  SELECT * INTO pin FROM aetherx.record_identities WHERE agent_id = provider AND kind = 'provider';
  IF NOT FOUND OR pin.address = agreement -> 'payment' ->> 'payer' THEN
    RAISE EXCEPTION 'dedicated provider identity missing' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO aetherx.agent_records(job_id, kind, agent_id, signer, provider_id, agreement_hash, input_hash, result_hash, request_signature)
    VALUES (target_job, 'response', provider, pin.address, provider, request.agreement_hash, request.input_hash, content_hash, request.signature)
    ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM aetherx.agent_records WHERE job_id = target_job AND kind = 'response' AND result_hash = content_hash) THEN
    RAISE EXCEPTION 'conflicting completion' USING ERRCODE = 'check_violation';
  END IF;
  RETURN content_hash;
END $$;

-- Provider-side receipt of the hash-only request, without access to buyer tables.
CREATE FUNCTION aetherx.has_agent_request(provider text, target_job text, agreement text) RETURNS boolean
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM aetherx.agent_records WHERE kind = 'request' AND job_id = target_job
    AND provider_id = provider AND agreement_hash = agreement AND state = 'FINALIZED');
$$;

CREATE FUNCTION aetherx.guard_agent_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'records cannot be deleted' USING ERRCODE = 'check_violation'; END IF;
  IF ROW(NEW.job_id, NEW.kind, NEW.agent_id, NEW.signer, NEW.provider_id, NEW.agreement_hash, NEW.input_hash, NEW.result_hash, NEW.request_signature, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.job_id, OLD.kind, OLD.agent_id, OLD.signer, OLD.provider_id, OLD.agreement_hash, OLD.input_hash, OLD.result_hash, OLD.request_signature, OLD.created_at)
     OR (OLD.signature IS NOT NULL AND NEW.signature IS DISTINCT FROM OLD.signature) THEN
    RAISE EXCEPTION 'record binding and signature are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'QUEUED' AND NEW.state = 'SIGNED') OR
    (OLD.state IN ('SIGNED', 'UNKNOWN') AND NEW.state IN ('UNKNOWN', 'CONFIRMED', 'FINALIZED', 'FAILED')) OR
    (OLD.state = 'CONFIRMED' AND NEW.state = 'FINALIZED')
  ) THEN RAISE EXCEPTION 'record state cannot reset or regress' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.signature IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM aetherx.agent_record_attempts WHERE job_id = NEW.job_id AND kind = NEW.kind AND signature = NEW.signature
  ) THEN RAISE EXCEPTION 'persist bytes before record signature' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_record_guard BEFORE UPDATE OR DELETE ON aetherx.agent_records
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_agent_record();
CREATE FUNCTION aetherx.guard_agent_record_attempt() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'signed bytes cannot be deleted' USING ERRCODE = 'check_violation'; END IF;
  IF ROW(NEW.job_id, NEW.kind, NEW.signature, NEW.wire_transaction, NEW.blockhash, NEW.last_valid_block_height, NEW.fee_reserved)
     IS DISTINCT FROM ROW(OLD.job_id, OLD.kind, OLD.signature, OLD.wire_transaction, OLD.blockhash, OLD.last_valid_block_height, OLD.fee_reserved)
     OR NEW.broadcasts < OLD.broadcasts OR NEW.broadcasts > OLD.broadcasts + 1 THEN
    RAISE EXCEPTION 'signed bytes are immutable and sends are bounded' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_record_attempt_guard BEFORE UPDATE OR DELETE ON aetherx.agent_record_attempts
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_agent_record_attempt();

-- Wake the existing SSE projection without granting this worker arbitrary
-- event or job-write privileges. Summaries contain no signed bytes or content.
CREATE FUNCTION aetherx.record_agent_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.state IS DISTINCT FROM OLD.state THEN
    INSERT INTO aetherx.job_events(job_id, seq, type, payload)
      VALUES (NEW.job_id, 1, 'AGENT_RECORD_STATE',
        jsonb_build_object('recordKind', NEW.kind, 'agentId', NEW.agent_id, 'state', NEW.state,
                           'signature', NEW.signature));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER agent_record_event AFTER INSERT OR UPDATE OF state ON aetherx.agent_records
  FOR EACH ROW EXECUTE FUNCTION aetherx.record_agent_event();

-- Opt-in jobs cannot bypass completion via a direct signing-authorization call.
-- Legacy jobs without a request record keep the existing S2/S3 contract.
CREATE FUNCTION aetherx.require_agent_completion() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM aetherx.agent_records WHERE job_id = NEW.job_id AND kind = 'request')
     AND NOT EXISTS (
       SELECT 1 FROM aetherx.agent_records request
       JOIN aetherx.agent_records response ON response.job_id = request.job_id AND response.kind = 'response'
       JOIN aetherx.results result ON result.job_id = response.job_id
       WHERE request.job_id = NEW.job_id AND request.kind = 'request'
         AND request.state = 'FINALIZED' AND response.state = 'FINALIZED'
         AND response.request_signature = request.signature
         AND response.agreement_hash = NEW.agreement_hash AND response.result_hash = result.result_hash
         AND response.provider_id = result.provider_id AND result.verifier_outcome = 'ACCEPTED'
     ) THEN RAISE EXCEPTION 'finalized bound completion and accepted result required' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_requires_agent_completion BEFORE INSERT ON aetherx.payment_intents
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_agent_completion();

REVOKE ALL ON aetherx.record_identities, aetherx.agent_records, aetherx.agent_record_attempts FROM PUBLIC, aetherx_api, aetherx_provider, aetherx_payment_worker;
GRANT SELECT ON aetherx.agent_records TO aetherx_api;
GRANT SELECT ON aetherx.record_identities, aetherx.agent_records TO aetherx_record_worker;
GRANT UPDATE (reserved_fee_lamports, spent_fee_lamports) ON aetherx.record_identities TO aetherx_record_worker;
GRANT UPDATE (state, signature, slot, fee_lamports, verified_at) ON aetherx.agent_records TO aetherx_record_worker;
GRANT SELECT, INSERT, UPDATE ON aetherx.agent_record_attempts TO aetherx_record_worker;
REVOKE ALL ON FUNCTION aetherx.queue_agent_request(text, text), aetherx.queue_agent_response(text, text),
  aetherx.guard_agent_record(), aetherx.guard_agent_record_attempt(), aetherx.has_agent_request(text, text, text),
  aetherx.require_agent_completion(), aetherx.record_agent_event() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.queue_agent_request(text, text) TO aetherx_api;
GRANT EXECUTE ON FUNCTION aetherx.queue_agent_response(text, text) TO aetherx_provider;
GRANT EXECUTE ON FUNCTION aetherx.has_agent_request(text, text, text) TO aetherx_provider;
