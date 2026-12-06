-- S2-10: durable work and events.
--
-- Every job state change commits together with its event: a trigger on `jobs`
-- writes the event in the same transaction, whichever role or function made
-- the change (including the S2-09 and S3 functions and the payment worker).
-- Events are numbered per job without gaps and are append-only. Work items
-- carry fenced leases; the database refuses a new lease without the next
-- fence, any other fence change, a decreasing attempt count, and any change to a finished
-- item. Writes conditional on the current lease are in `packages/db/src/work.ts`.
-- Lock order: an event locks its job row, which every state change already holds.

ALTER TABLE aetherx.job_events
  ADD CONSTRAINT job_events_payload_object CHECK (jsonb_typeof(payload) = 'object'),
  ADD CONSTRAINT job_events_payload_size CHECK (length(payload::text) <= 4000);

-- Gapless per-job numbering: serialized on the job row; any caller value is replaced.
-- FOR NO KEY UPDATE is the lock a state change already holds, and it does not
-- wait for the key-share locks of rows that reference the job.
CREATE FUNCTION aetherx.assign_event_seq() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM aetherx.jobs WHERE id = NEW.job_id FOR NO KEY UPDATE;
  SELECT coalesce(max(seq), 0) + 1 INTO NEW.seq FROM aetherx.job_events WHERE job_id = NEW.job_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER job_events_seq BEFORE INSERT ON aetherx.job_events
  FOR EACH ROW EXECUTE FUNCTION aetherx.assign_event_seq();

CREATE FUNCTION aetherx.forbid_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'job events are append-only' USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER job_events_append_only BEFORE UPDATE OR DELETE ON aetherx.job_events
  FOR EACH ROW EXECUTE FUNCTION aetherx.forbid_event_change();

CREATE FUNCTION aetherx.record_job_state_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO aetherx.job_events (job_id, seq, type, payload)
      VALUES (NEW.id, 1, 'JOB_CREATED', jsonb_build_object('state', NEW.state, 'revision', NEW.revision));
  ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
    INSERT INTO aetherx.job_events (job_id, seq, type, payload)
      VALUES (NEW.id, 1, 'STATE_CHANGED', jsonb_build_object('from', OLD.state, 'to', NEW.state, 'revision', NEW.revision));
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER jobs_state_events AFTER INSERT OR UPDATE OF state ON aetherx.jobs
  FOR EACH ROW EXECUTE FUNCTION aetherx.record_job_state_event();

CREATE FUNCTION aetherx.guard_work_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'PENDING' OR NEW.fence <> 0 OR NEW.attempts <> 0 OR NEW.lease_owner IS NOT NULL THEN
      RAISE EXCEPTION 'new work items start pending, unleased, at fence 0' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.job_id IS DISTINCT FROM OLD.job_id THEN
    RAISE EXCEPTION 'work item identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'work item attempts never decrease' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state IN ('DONE', 'FAILED') AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.lease_owner IS NOT NULL) THEN
    RAISE EXCEPTION 'finished work items do not change' USING ERRCODE = 'check_violation';
  END IF;
  -- A new lease (or a re-claim) takes exactly the next fence; nothing else changes the fence.
  IF (NEW.state = 'LEASED' AND (OLD.state <> 'LEASED' OR NEW.lease_owner IS DISTINCT FROM OLD.lease_owner)
      AND NEW.fence <> OLD.fence + 1)
     OR (NEW.fence <> OLD.fence AND (NEW.state <> 'LEASED' OR NEW.fence <> OLD.fence + 1)) THEN
    RAISE EXCEPTION 'a new lease needs the next fence' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER work_items_guard BEFORE INSERT OR UPDATE ON aetherx.work_items
  FOR EACH ROW EXECUTE FUNCTION aetherx.guard_work_item();

REVOKE ALL ON FUNCTION aetherx.assign_event_seq() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.forbid_event_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.record_job_state_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION aetherx.guard_work_item() FROM PUBLIC;
