-- S4-06/S4-07: a job becomes payable only through a recorded, validated result.
--
-- `aetherx.results` (from 0001, unused until now) holds the one delivery the
-- buyer accepted or rejected for each job, bound to the job's accepted
-- provider and agreement. The binding fields are copied from the stored
-- agreement bytes, not trusted from the caller: provider, agreement hash,
-- input hash, output-schema version, offer version, and (for an accepted
-- result) the product id. The result hash is computed here.
--
-- Rules, for every role (the owner included):
-- - a result is recorded once, only while the job is WORKING, and is never
--   changed or deleted;
-- - an ACCEPTED result is a bounded JSON object with the agreement's product
--   id; a REJECTED one carries a short reason;
-- - the job enters DELIVERED or RESULT_VALIDATED only with an ACCEPTED result
--   bound to its provider and agreement. So refusal, invalid output, timeout,
--   or failed validation cannot advance the job toward signing (S2-09 signs
--   only RESULT_VALIDATED jobs).
-- Provider task completion is never this evidence (architecture §3 A).

ALTER TABLE aetherx.results
  ADD COLUMN provider_id aetherx.entity_id NOT NULL REFERENCES aetherx.agents (provider_id),
  ADD COLUMN agreement_hash aetherx.sha256_hex NOT NULL,
  ADD COLUMN input_hash aetherx.sha256_hex NOT NULL,
  ADD COLUMN output_schema_version text NOT NULL CHECK (output_schema_version ~ '^[a-z0-9-]{1,32}:v[1-9][0-9]{0,3}$'),
  ADD COLUMN offer_version integer NOT NULL CHECK (offer_version >= 1),
  -- SHA-256 of the canonical signed DELIVER envelope bytes, as in aetherx.messages.
  ADD COLUMN delivery_digest aetherx.sha256_hex NOT NULL,
  ADD COLUMN rejection text CHECK (rejection ~ '^[a-z][a-z0-9-]{0,63}$'),
  ADD CONSTRAINT results_object CHECK (jsonb_typeof(result) = 'object'),
  ADD CONSTRAINT results_size CHECK (octet_length(result::text) <= 65536),
  ADD CONSTRAINT results_rejection_reason CHECK ((verifier_outcome = 'REJECTED') = (rejection IS NOT NULL));

CREATE FUNCTION aetherx.guard_result() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job record;
  agreement jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'a recorded result is never changed or deleted' USING ERRCODE = 'check_violation';
  END IF;
  SELECT state, provider_id, agreement_hash, agreement_bytes INTO job FROM aetherx.jobs WHERE id = NEW.job_id FOR SHARE;
  IF NOT FOUND OR job.state IS DISTINCT FROM 'WORKING' THEN
    RAISE EXCEPTION 'a result is recorded only for a working job' USING ERRCODE = 'AXR02';
  END IF;
  agreement := convert_from(job.agreement_bytes, 'UTF8')::jsonb;
  IF NEW.provider_id IS DISTINCT FROM job.provider_id OR NEW.agreement_hash IS DISTINCT FROM job.agreement_hash
     OR NEW.input_hash IS DISTINCT FROM agreement ->> 'inputHash'
     OR NEW.output_schema_version IS DISTINCT FROM agreement ->> 'outputSchemaVersion'
     OR NEW.offer_version IS DISTINCT FROM (agreement ->> 'offerVersion')::integer THEN
    RAISE EXCEPTION 'a result binds the accepted provider and agreement' USING ERRCODE = 'AXR02';
  END IF;
  IF NEW.verifier_outcome = 'ACCEPTED' AND NEW.result ->> 'productId' IS DISTINCT FROM agreement ->> 'productId' THEN
    RAISE EXCEPTION 'an accepted result keeps the agreed product id' USING ERRCODE = 'AXR02';
  END IF;
  NEW.result_hash := encode(sha256(convert_to(NEW.result::text, 'UTF8')), 'hex');
  NEW.validated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER results_guard BEFORE INSERT OR UPDATE OR DELETE ON aetherx.results
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_result();

CREATE FUNCTION aetherx.require_validated_result() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.state IN ('DELIVERED', 'RESULT_VALIDATED') AND NEW.state IS DISTINCT FROM OLD.state
     AND NOT EXISTS (SELECT 1 FROM aetherx.results r
                      WHERE r.job_id = NEW.id AND r.verifier_outcome = 'ACCEPTED'
                        AND r.provider_id = NEW.provider_id AND r.agreement_hash = NEW.agreement_hash) THEN
    RAISE EXCEPTION 'a job is delivered or validated only with an accepted result' USING ERRCODE = 'AXR02';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER jobs_require_validated_result BEFORE UPDATE OF state ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.require_validated_result();

REVOKE ALL ON FUNCTION aetherx.guard_result() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.require_validated_result() FROM PUBLIC;
