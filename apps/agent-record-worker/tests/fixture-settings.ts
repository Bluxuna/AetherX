/** Offline fixture settings only. Errors never echo credentials or URL values. */
export function validateReplyFixtureEnvironment(env: Record<string, string | undefined>): void {
  if (env["AETHERX_AGENT_REPLY_FIXTURE"] !== "1") {
    throw new Error("Run pnpm agent:reply:fixture to explicitly enable the offline reply fixture.");
  }
  const database = env["AETHERX_TEST_DATABASE_URL"];
  if (!database?.trim()) {
    throw new Error("Missing AETHERX_TEST_DATABASE_URL. Set it in private .env.agent-reply or the shell for a disposable local PostgreSQL server.");
  }
  let url: URL;
  try { url = new URL(database); }
  catch { throw new Error("Invalid AETHERX_TEST_DATABASE_URL. Expected a local postgresql:// connection URL."); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("AETHERX_TEST_DATABASE_URL must use postgres:// or postgresql://.");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("AETHERX_TEST_DATABASE_URL must reference a disposable loopback PostgreSQL server (127.0.0.1, localhost or ::1).");
  }
  if (Object.keys(env).some((key) => /^(OPENAI_|LLM_|PAYMENT_|SOLANA_)|^AETHERX_(MODEL_ENV_FILE|DEVNET_ENV_FILE|LIVE_|DEVNET_SETTLEMENT)/.test(key))) {
    throw new Error("The offline reply fixture must not receive live model/payment configuration.");
  }
}
