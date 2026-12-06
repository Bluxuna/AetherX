/**
 * S2-02: durable demo sessions for the API role (`aetherx_api`). This is the
 * PostgreSQL `SessionStore` behind the session core in `apps/api`
 * (`createDemoSessions`); it satisfies that interface structurally, because a
 * package must not import an app.
 *
 * Only hashes reach the database: the core passes the SHA-256 of the session
 * cookie and of the CSRF token, never the tokens. The core also owns time: it
 * decides expiry with its own (injectable) clock and deletes an expired session
 * when it is presented, so `get` returns a stored row as is. `deleteExpired`
 * removes sessions that expired without being presented again.
 *
 * The API role may SELECT, INSERT, and DELETE sessions but not UPDATE them
 * (migration 0002): a session is never extended or rebound in place.
 */
import type { ClientBase } from "pg";

type Queryable = Pick<ClientBase, "query">;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** The record the session core stores; times are Unix milliseconds. */
export interface StoredSession {
  readonly idHash: string;
  readonly csrfHash: string;
  readonly userId: string;
  readonly origin: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface PostgresSessionStore {
  /** Stores a new session; `false` if the id hash exists (never overwritten). */
  insert(record: StoredSession): Promise<boolean>;
  /** The stored session for this id hash, or `null`. Expiry is the caller's check. */
  get(idHash: string): Promise<StoredSession | null>;
  /** Removes the session (logout or expiry); unknown id hashes are a no-op. */
  delete(idHash: string): Promise<void>;
  /** Removes every session expired at `nowMs` and returns how many. */
  deleteExpired(nowMs: number): Promise<number>;
}

function checkHash(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) throw new TypeError(`${name} must be a SHA-256 hex digest`);
}

function checkMs(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer of milliseconds`);
  }
}

function checkRecord(record: StoredSession): void {
  checkHash(record.idHash, "idHash");
  checkHash(record.csrfHash, "csrfHash");
  if (typeof record.userId !== "string" || !ENTITY_ID.test(record.userId)) throw new TypeError("userId must be an entity identifier");
  if (typeof record.origin !== "string" || record.origin.length < 1 || record.origin.length > 2048) {
    throw new TypeError("origin must be 1 to 2048 characters");
  }
  checkMs(record.issuedAt, "issuedAt");
  checkMs(record.expiresAt, "expiresAt");
  if (record.expiresAt <= record.issuedAt) throw new TypeError("expiresAt must be after issuedAt");
}

/**
 * bigint columns arrive as decimal strings (non-negative by the table's
 * checks); a value outside the safe range is corrupt, not rounded.
 */
function toMs(value: string): number {
  const ms = Number(value);
  if (!Number.isSafeInteger(ms)) throw new Error("Stored session time is out of range");
  return ms;
}

interface SessionRow {
  id_hash: string;
  csrf_hash: string;
  user_id: string;
  origin: string;
  issued_at_ms: string;
  expires_at_ms: string;
}

export function createPostgresSessionStore(db: Queryable): PostgresSessionStore {
  return Object.freeze({
    async insert(record: StoredSession): Promise<boolean> {
      checkRecord(record);
      // ON CONFLICT DO NOTHING is the atomic "reject an existing id hash" the
      // interface requires: a concurrent duplicate waits, then inserts nothing.
      // A missing user fails the foreign key and throws.
      const { rows } = await db.query<{ id_hash: string }>(
        `INSERT INTO aetherx.sessions (id_hash, csrf_hash, user_id, origin, issued_at_ms, expires_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id_hash) DO NOTHING RETURNING id_hash`,
        [record.idHash, record.csrfHash, record.userId, record.origin, record.issuedAt, record.expiresAt]);
      return rows.length === 1;
    },

    async get(idHash: string): Promise<StoredSession | null> {
      checkHash(idHash, "idHash");
      const { rows } = await db.query<SessionRow>(
        `SELECT id_hash, csrf_hash, user_id, origin, issued_at_ms::text, expires_at_ms::text
           FROM aetherx.sessions WHERE id_hash = $1`, [idHash]);
      const row = rows[0];
      if (!row) return null;
      return Object.freeze({
        idHash: row.id_hash, csrfHash: row.csrf_hash, userId: row.user_id, origin: row.origin,
        issuedAt: toMs(row.issued_at_ms), expiresAt: toMs(row.expires_at_ms)
      });
    },

    async delete(idHash: string): Promise<void> {
      checkHash(idHash, "idHash");
      await db.query("DELETE FROM aetherx.sessions WHERE id_hash = $1", [idHash]);
    },

    async deleteExpired(nowMs: number): Promise<number> {
      checkMs(nowMs, "nowMs");
      // Same boundary as the core: a session is expired at expiresAt itself.
      const result = await db.query("DELETE FROM aetherx.sessions WHERE expires_at_ms <= $1", [nowMs]);
      return result.rowCount ?? 0;
    }
  });
}
