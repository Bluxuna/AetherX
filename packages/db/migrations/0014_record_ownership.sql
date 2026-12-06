-- S2-03: record ownership for the API's money-moving functions.
--
-- The API role calls these only through owner-checked entry points that take
-- the authenticated user (`caller`). Another owner's job or intent is reported
-- exactly as a missing one, so its existence is not revealed. A job's owner is
-- immutable (0010), so checking it before the inner function locks anything
-- cannot go stale. The unchecked functions stay for the schema owner and keep
-- their own locking; the API loses EXECUTE on them. Reads and the other
-- writes check the owner in `packages/db/src` (each takes `ownerId`).

CREATE FUNCTION aetherx.authorize_signing_for(caller text, target_job text, OUT intent_id bigint, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM aetherx.jobs WHERE id = target_job AND owner_id = caller) THEN
    refusal := 'job-missing';
    RETURN;
  END IF;
  SELECT a.intent_id, a.refusal INTO intent_id, refusal FROM aetherx.authorize_signing(target_job) a;
END;
$$;

CREATE FUNCTION aetherx.release_reservation_for(caller text, target_job text, target_state text,
  OUT released aetherx.u64, OUT refusal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM aetherx.jobs WHERE id = target_job AND owner_id = caller) THEN
    -- The state is still validated, so a bad argument fails the same way for every job.
    IF target_state IS NULL OR target_state NOT IN ('CANCELED', 'EXPIRED', 'REJECTED', 'RESULT_REJECTED', 'PAYMENT_FAILED') THEN
      RAISE EXCEPTION 'not a releasing end state: %', target_state USING ERRCODE = 'invalid_parameter_value';
    END IF;
    refusal := 'job-missing';
    RETURN;
  END IF;
  SELECT r.released, r.refusal INTO released, refusal FROM aetherx.release_reservation(target_job, target_state) r;
END;
$$;

CREATE FUNCTION aetherx.authorize_new_attempt_for(caller text, target bigint) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id
                  WHERE i.id = target AND j.owner_id = caller) THEN
    RAISE EXCEPTION 'payment intent does not exist' USING ERRCODE = 'AXA03';
  END IF;
  RETURN aetherx.authorize_new_attempt(target);
END;
$$;

REVOKE EXECUTE ON FUNCTION aetherx.authorize_signing(text) FROM aetherx_api;
REVOKE EXECUTE ON FUNCTION aetherx.release_reservation(text, text) FROM aetherx_api;
REVOKE EXECUTE ON FUNCTION aetherx.authorize_new_attempt(bigint) FROM aetherx_api;
REVOKE ALL ON FUNCTION aetherx.authorize_signing_for(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.release_reservation_for(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.authorize_new_attempt_for(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aetherx.authorize_signing_for(text, text) TO aetherx_api;
GRANT EXECUTE ON FUNCTION aetherx.release_reservation_for(text, text, text) TO aetherx_api;
GRANT EXECUTE ON FUNCTION aetherx.authorize_new_attempt_for(text, bigint) TO aetherx_api;
