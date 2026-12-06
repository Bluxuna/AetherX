-- S2-04: durable policies with database-owned revisions.
--
-- A policy's terms are the fields the user controls: mint, provider and
-- service allowlists, per-job cap, total budget, network-fee allowance, and
-- validity window. They are written only from the authenticated user's own
-- input (`packages/db/src/policies.ts`), never from model output.
-- The rules below hold for every role, the schema owner included:
-- - the database owns `revision`: a new policy starts at 1, and every change of
--   terms raises it by exactly one (any value the caller wrote is replaced).
--   An update that changes no term cannot change the revision. S2-09
--   (`authorize_signing`, migration 0006) refuses a job accepted under an older
--   revision with `policy-changed`, so a job never pays under terms the user
--   has since changed;
-- - the counters (`reserved_amount`, `spent_amount`, `fee_spent_lamports`),
--   which reservations, releases, and settlement move, are not terms and never
--   change the revision;
-- - a policy's id and owner never change;
-- - a revoked policy's terms never change. Revocation itself is migration 0006
--   (permanent; not a term change);
-- - each allowlist holds 1..50 distinct entity ids.
-- Lock order: a change of terms locks only the policy row.

-- True for a one-dimensional array of 1..50 distinct entity ids without NULLs.
-- An empty array has no dimensions (array_ndims is NULL, so the result is
-- false). COUNT(DISTINCT) skips NULLs, so a NULL element fails like a duplicate.
CREATE FUNCTION aetherx.is_entity_id_set(ids text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(array_ndims(ids) = 1 AND cardinality(ids) <= 50
    AND (SELECT bool_and(id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$') AND count(DISTINCT id) = count(*) FROM unnest(ids) AS id),
    false)
$$;

ALTER TABLE aetherx.policies
  ADD CONSTRAINT policies_allowed_provider_ids_set CHECK (aetherx.is_entity_id_set(allowed_provider_ids)),
  ADD CONSTRAINT policies_allowed_service_ids_set CHECK (aetherx.is_entity_id_set(allowed_service_ids));

-- Runs after `policies_revocation_permanent` (triggers fire in name order),
-- which already refuses un-revoking, so `NEW.revoked_at` covers a policy
-- revoked before or by this update.
CREATE FUNCTION aetherx.guard_policy_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := 1;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'policy id and owner are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.mint, NEW.allowed_provider_ids, NEW.allowed_service_ids, NEW.per_job_cap, NEW.total_budget,
      NEW.fee_allowance_lamports, NEW.valid_from, NEW.valid_until)
     IS NOT DISTINCT FROM
     (OLD.mint, OLD.allowed_provider_ids, OLD.allowed_service_ids, OLD.per_job_cap, OLD.total_budget,
      OLD.fee_allowance_lamports, OLD.valid_from, OLD.valid_until) THEN
    IF NEW.revision IS DISTINCT FROM OLD.revision THEN
      RAISE EXCEPTION 'the policy revision changes only with its terms' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked policy''s terms do not change' USING ERRCODE = 'check_violation';
  END IF;
  NEW.revision := OLD.revision + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER policies_terms_guard BEFORE INSERT OR UPDATE ON aetherx.policies
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_policy_terms();

REVOKE ALL ON FUNCTION aetherx.guard_policy_terms() FROM PUBLIC;
-- The CHECK constraints call it for every insert and update of a policy row,
-- including the payment worker's counter updates.
REVOKE ALL ON FUNCTION aetherx.is_entity_id_set(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.is_entity_id_set(text[]) TO aetherx_api, aetherx_payment_worker;
