-- S2-01 / S3-03: separate least-privilege roles per process. These are NOLOGIN
-- group roles; each deployment creates its own LOGIN user as a member, with a
-- private password, so no credential lives in this repository.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aetherx_api') THEN
    CREATE ROLE aetherx_api NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aetherx_payment_worker') THEN
    CREATE ROLE aetherx_payment_worker NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aetherx_provider') THEN
    CREATE ROLE aetherx_provider NOLOGIN;
  END IF;
END;
$$;

REVOKE ALL ON SCHEMA aetherx FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA aetherx FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA aetherx FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA aetherx FROM PUBLIC;
GRANT USAGE ON SCHEMA aetherx TO aetherx_api, aetherx_payment_worker, aetherx_provider;

-- Control API: users, sessions, policies, jobs, offers, results, reservations,
-- events, and work. It creates payment intents at signing authorization but
-- can only read payment attempts; it never writes signed bytes.
GRANT SELECT, INSERT, UPDATE ON aetherx.users TO aetherx_api;
GRANT SELECT, INSERT, DELETE ON aetherx.sessions TO aetherx_api;
GRANT SELECT ON aetherx.agents TO aetherx_api;
GRANT SELECT, INSERT, UPDATE ON aetherx.policies TO aetherx_api;
GRANT SELECT, INSERT, UPDATE ON aetherx.jobs TO aetherx_api;
GRANT SELECT, INSERT ON aetherx.offers TO aetherx_api;
GRANT SELECT, INSERT, UPDATE ON aetherx.messages TO aetherx_api;
GRANT SELECT, INSERT ON aetherx.results TO aetherx_api;
GRANT SELECT, INSERT, UPDATE ON aetherx.budget_reservations TO aetherx_api;
GRANT SELECT, INSERT ON aetherx.payment_intents TO aetherx_api;
GRANT SELECT ON aetherx.payment_attempts TO aetherx_api;
GRANT SELECT, INSERT ON aetherx.job_events TO aetherx_api;
GRANT SELECT, INSERT, UPDATE ON aetherx.work_items TO aetherx_api;
GRANT USAGE ON SEQUENCE aetherx.payment_intents_id_seq, aetherx.job_events_id_seq,
  aetherx.work_items_id_seq TO aetherx_api;

-- Payment worker: reads what it must recheck before signing, writes only
-- settlement progress. No users, sessions, messages, offers, results, or
-- provider tasks; it cannot create intents or change policy terms.
GRANT SELECT ON aetherx.agents TO aetherx_payment_worker;
GRANT SELECT ON aetherx.policies TO aetherx_payment_worker;
GRANT UPDATE (reserved_amount, spent_amount, fee_spent_lamports, updated_at) ON aetherx.policies TO aetherx_payment_worker;
GRANT SELECT ON aetherx.jobs TO aetherx_payment_worker;
GRANT UPDATE (state, revision, updated_at) ON aetherx.jobs TO aetherx_payment_worker;
GRANT SELECT ON aetherx.budget_reservations TO aetherx_payment_worker;
GRANT UPDATE (state, updated_at) ON aetherx.budget_reservations TO aetherx_payment_worker;
GRANT SELECT ON aetherx.payment_intents TO aetherx_payment_worker;
GRANT UPDATE (state, updated_at) ON aetherx.payment_intents TO aetherx_payment_worker;
GRANT SELECT, INSERT, UPDATE ON aetherx.payment_attempts TO aetherx_payment_worker;
GRANT INSERT ON aetherx.job_events TO aetherx_payment_worker;
GRANT SELECT, UPDATE ON aetherx.work_items TO aetherx_payment_worker;
GRANT USAGE ON SEQUENCE aetherx.payment_attempts_id_seq, aetherx.job_events_id_seq TO aetherx_payment_worker;

-- Providers: their own A2A task store only.
GRANT SELECT, INSERT, UPDATE ON aetherx.provider_tasks TO aetherx_provider;
