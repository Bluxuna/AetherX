/**
 * S2-06: message idempotency and replay checks, for the API role (`aetherx_api`).
 *
 * Call after `verifyEnvelope` has authenticated a commerce message. The record
 * is claimed first, the message is applied in the same transaction, and the
 * outcome and reply are recorded before commit, so the record and the state
 * change commit or roll back together (migration 0011 refuses a record that
 * would commit unfinished):
 * - an exact retry (same digest) gets the recorded outcome and reply, and the
 *   message is not applied again;
 * - another message reusing the sender's nonce or message ID is refused, and
 *   nothing is applied;
 * - a duplicate that arrives while the first is in flight waits for it, then
 *   replays its outcome (or applies, if the first rolled back);
 * - if applying fails, nothing of the attempt remains and a retry can apply.
 *
 * The digest is the SHA-256 (lowercase hex) of the canonical envelope bytes
 * that the signature covers (`canonicalBytes(envelope)` in
 * `@aetherx/protocol`). A message's authenticated principal is its signed
 * sender: a record is replayed only to a message with the same digest, sender,
 * nonce, message ID, kind, job, and expiry.
 */
import type { ClientBase, Pool } from "pg";
import { isSecretBearingKey } from "./redaction.js";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_RESPONSE = 4000;

/** Message kinds the API records (migration 0001). */
export const MESSAGE_KINDS = ["REQUEST", "OFFER", "ACCEPT", "DELIVER"] as const;
export type MessageKind = typeof MESSAGE_KINDS[number];

export const MESSAGE_CONFLICTS = ["nonce-reused", "message-id-reused", "digest-reused"] as const;
export type MessageConflict = typeof MESSAGE_CONFLICTS[number];

/** The authenticated envelope's identity, as `verifyEnvelope` returned it. */
export interface InboundMessage {
  /** SHA-256 hex of the signed canonical envelope bytes. */
  digest: string;
  senderId: string;
  nonce: string;
  messageId: string;
  kind: MessageKind;
  jobId?: string;
  /** The envelope's `expiresAt`; the record is kept until then. */
  expiresAt: Date;
}

/** What applying the message decided, and the reply to send (and to replay). */
export interface MessageDecision {
  outcome: "ACCEPTED" | "REJECTED";
  /** A redacted JSON object of at most 4000 characters. */
  response: Record<string, unknown>;
}

export type MessageProcessing =
  /** Applied now; the record commits with the caller's transaction. */
  | { status: "applied"; outcome: MessageDecision["outcome"]; response: Record<string, unknown> }
  /** An exact retry: the recorded outcome and reply; nothing was applied. */
  | { status: "replayed"; outcome: MessageDecision["outcome"]; response: Record<string, unknown> }
  /** Another message holds this nonce, message ID, or digest; nothing was applied or written. */
  | { status: "conflict"; reason: MessageConflict }
  /** The message expired before it could be recorded (see `existingOutcome`); nothing was applied or written. */
  | { status: "expired" };

interface MessageRow {
  digest: string; sender_id: string; nonce: string; message_id: string; kind: string; job_id: string | null;
  expires_at: Date; outcome: string; response: Record<string, unknown> | null;
}

function checkMessage(message: InboundMessage): void {
  if (!SHA256_HEX.test(message.digest)) throw new TypeError("digest must be a SHA-256 hex digest");
  if (!SHA256_HEX.test(message.nonce)) throw new TypeError("nonce must be 64 lowercase hex characters");
  if (!ENTITY_ID.test(message.senderId)) throw new TypeError("senderId must be an entity identifier");
  if (!ENTITY_ID.test(message.messageId)) throw new TypeError("messageId must be an entity identifier");
  if (message.jobId !== undefined && !ENTITY_ID.test(message.jobId)) throw new TypeError("jobId must be an entity identifier");
  if (!(MESSAGE_KINDS as readonly string[]).includes(message.kind)) throw new TypeError("kind is not a recorded message kind");
  if (!(message.expiresAt instanceof Date) || Number.isNaN(message.expiresAt.getTime())) throw new TypeError("expiresAt must be a valid date");
}

function checkRedacted(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkRedacted(item, `${path}[${index}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (isSecretBearingKey(key)) throw new TypeError(`message response must not contain ${path}.${key}`);
      checkRedacted(item, `${path}.${key}`);
    }
  }
}

/** Returns the serialized response, or throws if the decision cannot be recorded. */
function checkDecision(decision: MessageDecision): string {
  if (decision.outcome !== "ACCEPTED" && decision.outcome !== "REJECTED") throw new TypeError("outcome must be ACCEPTED or REJECTED");
  const response: unknown = decision.response;
  if (response === null || typeof response !== "object" || Array.isArray(response)) throw new TypeError("message response must be an object");
  checkRedacted(response, "response");
  const serialized = JSON.stringify(response);
  if (serialized.length > MAX_RESPONSE) throw new RangeError("message response is too large");
  return serialized;
}

/** Whether a recorded message is the same message the caller authenticated. */
function sameMessage(row: MessageRow, message: InboundMessage): boolean {
  return row.sender_id === message.senderId && row.nonce === message.nonce && row.message_id === message.messageId
    && row.kind === message.kind && row.job_id === (message.jobId ?? null) && row.expires_at.getTime() === message.expiresAt.getTime();
}

async function rollbackQuietly(client: Queryable, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch {
    // The original error matters more; a broken connection ends the transaction anyway.
  }
}

/**
 * Processes `message` once, inside the transaction the caller opened on
 * `client` (READ COMMITTED; call it before taking any other lock). `apply`
 * runs on the same client only for a new message and makes the state change,
 * for example with `transitionJobState` and `appendJobEvent`. If `apply`
 * throws, or its decision cannot be recorded, everything since the claim is
 * rolled back (to a savepoint) and the error is rethrown; the caller's
 * transaction stays usable.
 */
export async function processMessageOnce<C extends Queryable>(
  client: C, message: InboundMessage, apply: (client: C) => Promise<MessageDecision>
): Promise<MessageProcessing> {
  checkMessage(message);
  try {
    await client.query("SAVEPOINT aetherx_message");
  } catch (error) {
    if ((error as { code?: string }).code === "25P01") throw new Error("processMessageOnce must run inside a transaction", { cause: error });
    throw error;
  }

  if (!(await claim(client, message))) {
    const existing = await existingOutcome(client, message);
    await client.query("RELEASE SAVEPOINT aetherx_message");
    return existing ?? { status: "expired" };
  }

  try {
    const decision = await apply(client);
    const serialized = checkDecision(decision);
    const { rows } = await client.query<{ response: Record<string, unknown> }>(
      `UPDATE aetherx.messages SET outcome = $2, response = $3::jsonb, processed_at = now()
        WHERE digest = $1 AND outcome = 'PROCESSING' RETURNING response`,
      [message.digest, decision.outcome, serialized]);
    const recorded = rows[0];
    if (!recorded) throw new Error("the message record changed while it was applied");
    await client.query("RELEASE SAVEPOINT aetherx_message");
    // The stored form, so the first reply and every replay are identical.
    return { status: "applied", outcome: decision.outcome, response: recorded.response };
  } catch (error) {
    await rollbackQuietly(client, "ROLLBACK TO SAVEPOINT aetherx_message");
    await rollbackQuietly(client, "RELEASE SAVEPOINT aetherx_message");
    throw error;
  }
}

/**
 * Inserts the PROCESSING record. Waits for an uncommitted duplicate of this
 * digest, nonce, or message ID, and claims nothing if one committed. An
 * expired message is not claimed (the guard trigger would refuse it too).
 */
async function claim(client: Queryable, message: InboundMessage): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO aetherx.messages (digest, sender_id, nonce, message_id, kind, job_id, expires_at, outcome)
     SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::timestamptz, 'PROCESSING'
      WHERE $7::timestamptz > clock_timestamp()
     ON CONFLICT DO NOTHING`,
    [message.digest, message.senderId, message.nonce, message.messageId, message.kind, message.jobId ?? null, message.expiresAt]);
  return rowCount === 1;
}

/**
 * The record that kept the claim out: an exact retry or a conflict. `null`
 * if there is none: the message expired. (Or, rarely, a conflicting record
 * expired and was removed between the insert and this lookup; refusing is
 * safe, and the sender's retry is then claimed.)
 */
async function existingOutcome(client: Queryable, message: InboundMessage): Promise<MessageProcessing | null> {
  const { rows } = await client.query<MessageRow>(
    `SELECT digest, sender_id, nonce, message_id, kind, job_id, expires_at, outcome, response FROM aetherx.messages
      WHERE digest = $1 OR (sender_id = $2 AND (nonce = $3 OR message_id = $4))`,
    [message.digest, message.senderId, message.nonce, message.messageId]);
  const same = rows.find((row) => row.digest === message.digest);
  if (same && sameMessage(same, message)) {
    if ((same.outcome !== "ACCEPTED" && same.outcome !== "REJECTED") || !same.response) {
      // Only this transaction can see an unfinished record: `apply` re-entered with its own message.
      throw new Error("the message is already being processed in this transaction");
    }
    return { status: "replayed", outcome: same.outcome, response: same.response };
  }
  if (same) return { status: "conflict", reason: "digest-reused" };
  if (rows.some((row) => row.nonce === message.nonce)) return { status: "conflict", reason: "nonce-reused" };
  if (rows.length > 0) return { status: "conflict", reason: "message-id-reused" };
  // Records are removed only after expiry, so a missing record never lets a
  // live message apply twice.
  return null;
}

/** `processMessageOnce` in its own transaction on a pooled connection. */
export async function processMessage(
  pool: Pool, message: InboundMessage, apply: (client: ClientBase) => Promise<MessageDecision>
): Promise<MessageProcessing> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let result: MessageProcessing;
    try {
      result = await processMessageOnce(client, message, apply);
      await client.query("COMMIT");
    } catch (error) {
      await rollbackQuietly(client, "ROLLBACK");
      throw error;
    }
    return result;
  } finally {
    client.release();
  }
}
