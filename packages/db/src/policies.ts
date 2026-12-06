/**
 * S2-04: durable spending policies, for the API role (`aetherx_api`).
 *
 * Budgets, the per-job cap, the provider, service, and mint allowlists, the
 * network-fee allowance, and the validity window are explicit fields the user
 * controls. Model output must never grant them: callers pass only the
 * authenticated user's own form input, never anything a model produced or
 * proposed, and `validatePolicyTerms` accepts exactly the term fields, strictly
 * typed, and rejects any other key.
 *
 * The database (migration 0009) owns the revision: every change of terms
 * raises it by exactly one, for every role, so S2-09 refuses jobs accepted
 * under older terms (`policy-changed`). Counter updates (reservations,
 * releases, settlement) never change it. Revocation is `revokePolicy`
 * (authorization.ts); a revoked policy's terms never change.
 *
 * Every function takes the authenticated `ownerId` and treats another owner's
 * policy as missing.
 */
import type { ClientBase } from "pg";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const U64_DECIMAL = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
/** UTC only, so the stored instant never depends on a server time zone. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MAX_REVISION = 2_147_483_647;

/** Bound on each allowlist; the database enforces the same bound. */
export const MAX_ALLOWLIST_ENTRIES = 50;

/** The user-controlled terms. Amounts are canonical base-unit decimal strings. */
export interface PolicyTerms {
  /** Solana address of the one permitted token mint. */
  mint: string;
  allowedProviderIds: string[];
  allowedServiceIds: string[];
  /** Largest amount one job may pay; positive, at most `totalBudget`. */
  perJobCap: string;
  totalBudget: string;
  /** SOL allowance for network fees, kept apart from the token budget (TB-6). */
  feeAllowanceLamports: string;
  /** ISO 8601 UTC instants; `validUntil` is after `validFrom`. */
  validFrom: string;
  validUntil: string;
}

const TERM_KEYS: readonly (keyof PolicyTerms)[] = [
  "mint", "allowedProviderIds", "allowedServiceIds", "perJobCap", "totalBudget", "feeAllowanceLamports", "validFrom", "validUntil"
];

export type PolicyTermsValidation = { ok: true; terms: PolicyTerms } | { ok: false; issues: string[] };

export interface PolicyRecord {
  policyId: string;
  ownerId: string;
  revision: number;
  terms: PolicyTerms;
  reservedAmount: string;
  spentAmount: string;
  feeSpentLamports: string;
  revokedAt: string | null;
  updatedAt: string;
}

export type PolicyCreation =
  | { status: "created"; revision: number }
  /** Nothing was written. */
  | { status: "refused"; reason: "already-exists" | "owner-not-found" }
  /** The terms failed validation; nothing was written. */
  | { status: "invalid"; issues: string[] };

export const POLICY_UPDATE_REFUSALS = ["not-found", "revoked", "revision-conflict", "below-commitments"] as const;
export type PolicyUpdateRefusal = typeof POLICY_UPDATE_REFUSALS[number];

export type PolicyUpdate =
  /** `changed` is false when the terms equalled the stored ones (revision kept). */
  | { status: "updated"; revision: number; changed: boolean }
  /**
   * Nothing was written. `below-commitments`: the total budget would be below
   * spent + reserved, or the fee allowance below the fees spent.
   */
  | { status: "refused"; reason: PolicyUpdateRefusal }
  | { status: "invalid"; issues: string[] };

function checkId(value: string, name: string): void {
  if (!ENTITY_ID.test(value)) throw new TypeError(`${name} must be an entity identifier`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  // Arrays, class instances, and objects with an inherited prototype fail here.
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function u64(value: unknown, name: string, issues: string[]): bigint | null {
  if (typeof value !== "string" || !U64_DECIMAL.test(value) || BigInt(value) > U64_MAX) {
    issues.push(`${name} must be a canonical base-unit decimal string within u64`);
    return null;
  }
  return BigInt(value);
}

/** A base58 string that decodes to exactly 32 bytes (a Solana public key). */
function isSolanaAddress(value: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  let decoded = 0n;
  for (const character of value) decoded = decoded * 58n + BigInt(BASE58.indexOf(character));
  const leadingZeroBytes = /^1*/.exec(value)?.[0].length ?? 0;
  const bytes = decoded === 0n ? 0 : Math.ceil(decoded.toString(16).length / 2);
  return leadingZeroBytes + bytes === 32;
}

function idSet(value: unknown, name: string, issues: string[]): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ALLOWLIST_ENTRIES
      || !value.every((id) => typeof id === "string" && ENTITY_ID.test(id)) || new Set(value).size !== value.length) {
    issues.push(`${name} must list 1..${MAX_ALLOWLIST_ENTRIES} distinct entity identifiers`);
    return null;
  }
  return [...(value as string[])];
}

/** Returns the instant in canonical ISO form, or null for anything but a real UTC date-time. */
function instant(value: unknown, name: string, issues: string[]): Date | null {
  const date = typeof value === "string" && ISO_UTC.test(value) ? new Date(value) : null;
  // Date accepts some impossible days (2026-02-30 rolls over); require a round trip.
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== (value as string).slice(0, 19)) {
    issues.push(`${name} must be an ISO 8601 UTC date-time`);
    return null;
  }
  return date;
}

/**
 * Strictly validates the user's policy form input: exactly the `PolicyTerms`
 * keys, each with its exact type. Unknown or extra keys, numbers for amounts,
 * negative or fractional amounts, and oversized allowlists are rejected.
 */
export function validatePolicyTerms(input: unknown): PolicyTermsValidation {
  if (!isPlainObject(input)) return { ok: false, issues: ["terms must be a plain object"] };
  const issues: string[] = [];
  const extra = Reflect.ownKeys(input).filter((key) => !(TERM_KEYS as readonly PropertyKey[]).includes(key));
  if (extra.length > 0) issues.push(`unknown fields: ${extra.map(String).join(", ")}`);
  for (const key of TERM_KEYS) if (!Object.hasOwn(input, key)) issues.push(`${key} is required`);
  if (issues.length > 0) return { ok: false, issues };

  const mint = typeof input["mint"] === "string" && isSolanaAddress(input["mint"]) ? input["mint"] : null;
  if (mint === null) issues.push("mint must be a Solana address");
  const allowedProviderIds = idSet(input["allowedProviderIds"], "allowedProviderIds", issues);
  const allowedServiceIds = idSet(input["allowedServiceIds"], "allowedServiceIds", issues);
  const perJobCap = u64(input["perJobCap"], "perJobCap", issues);
  const totalBudget = u64(input["totalBudget"], "totalBudget", issues);
  const feeAllowance = u64(input["feeAllowanceLamports"], "feeAllowanceLamports", issues);
  const validFrom = instant(input["validFrom"], "validFrom", issues);
  const validUntil = instant(input["validUntil"], "validUntil", issues);
  if (perJobCap === 0n) issues.push("perJobCap must be positive");
  if (perJobCap !== null && totalBudget !== null && perJobCap > totalBudget) issues.push("perJobCap must not exceed totalBudget");
  if (validFrom && validUntil && validUntil <= validFrom) issues.push("validUntil must be after validFrom");
  if (issues.length > 0 || mint === null || !allowedProviderIds || !allowedServiceIds || perJobCap === null
      || totalBudget === null || feeAllowance === null || !validFrom || !validUntil) {
    return { ok: false, issues };
  }
  return {
    ok: true,
    terms: {
      mint, allowedProviderIds, allowedServiceIds, perJobCap: perJobCap.toString(), totalBudget: totalBudget.toString(),
      feeAllowanceLamports: feeAllowance.toString(), validFrom: validFrom.toISOString(), validUntil: validUntil.toISOString()
    }
  };
}

/** Bind parameters $3..$10 for the terms, in column order. */
function termParams(terms: PolicyTerms): unknown[] {
  return [terms.mint, terms.allowedProviderIds, terms.allowedServiceIds, terms.perJobCap, terms.totalBudget,
    terms.feeAllowanceLamports, terms.validFrom, terms.validUntil];
}

/** Creates a policy at revision 1 for the authenticated owner, from the user's own input. */
export async function createPolicy(db: Queryable, input: { ownerId: string; policyId: string; terms: unknown }): Promise<PolicyCreation> {
  checkId(input.ownerId, "ownerId");
  checkId(input.policyId, "policyId");
  const validation = validatePolicyTerms(input.terms);
  if (!validation.ok) return { status: "invalid", issues: validation.issues };
  const { rows } = await db.query<{ revision: number }>(
    `INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap, total_budget,
        fee_allowance_lamports, valid_from, valid_until)
     SELECT $1, u.id, $3, $4::text[], $5::text[], $6::numeric, $7::numeric, $8::numeric, $9::timestamptz, $10::timestamptz
       FROM aetherx.users u WHERE u.id = $2
     ON CONFLICT (id) DO NOTHING
     RETURNING revision`,
    [input.policyId, input.ownerId, ...termParams(validation.terms)]);
  if (rows[0]) return { status: "created", revision: rows[0].revision };
  const owner = await db.query("SELECT 1 FROM aetherx.users WHERE id = $1", [input.ownerId]);
  return { status: "refused", reason: owner.rows.length === 0 ? "owner-not-found" : "already-exists" };
}

/**
 * Replaces all terms of the owner's policy if it is still at `expectedRevision`
 * and not revoked. The database raises the revision by one when any term
 * changed. The conditions sit in the UPDATE itself, so a concurrent change of
 * terms or counters is rechecked against the latest row.
 */
export async function updatePolicyTerms(db: Queryable, input: {
  ownerId: string; policyId: string; expectedRevision: number; terms: unknown;
}): Promise<PolicyUpdate> {
  checkId(input.ownerId, "ownerId");
  checkId(input.policyId, "policyId");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 || input.expectedRevision > MAX_REVISION) {
    throw new RangeError("expectedRevision must be a positive 32-bit integer");
  }
  const validation = validatePolicyTerms(input.terms);
  if (!validation.ok) return { status: "invalid", issues: validation.issues };
  const { rows } = await db.query<{ revision: number }>(
    `UPDATE aetherx.policies
        SET mint = $3, allowed_provider_ids = $4::text[], allowed_service_ids = $5::text[], per_job_cap = $6::numeric,
            total_budget = $7::numeric, fee_allowance_lamports = $8::numeric, valid_from = $9::timestamptz,
            valid_until = $10::timestamptz, updated_at = now()
      WHERE id = $1 AND owner_id = $2 AND revision = $11 AND revoked_at IS NULL
        AND spent_amount + reserved_amount <= $7::numeric AND fee_spent_lamports <= $8::numeric
      RETURNING revision`,
    [input.policyId, input.ownerId, ...termParams(validation.terms), input.expectedRevision]);
  if (rows[0]) return { status: "updated", revision: rows[0].revision, changed: rows[0].revision !== input.expectedRevision };
  return { status: "refused", reason: await whyNotUpdated(db, input.ownerId, input.policyId, input.expectedRevision) };
}

/**
 * Explains a refused update. Revocation is permanent and the revision only
 * rises, so those refusals still hold when re-read; the one condition that
 * can stop holding is the commitments check (a reservation may have been
 * released since), which is therefore the remaining reason.
 */
async function whyNotUpdated(db: Queryable, ownerId: string, policyId: string, expectedRevision: number): Promise<PolicyUpdateRefusal> {
  const { rows } = await db.query<{ revision: number; revoked: boolean }>(
    "SELECT revision, revoked_at IS NOT NULL AS revoked FROM aetherx.policies WHERE id = $1 AND owner_id = $2", [policyId, ownerId]);
  const row = rows[0];
  if (!row) return "not-found";
  if (row.revoked) return "revoked";
  if (row.revision !== expectedRevision) return "revision-conflict";
  return "below-commitments";
}

const SELECT_POLICY = `SELECT id, owner_id, revision, mint, allowed_provider_ids, allowed_service_ids, per_job_cap::text,
    total_budget::text, fee_allowance_lamports::text, valid_from, valid_until, reserved_amount::text, spent_amount::text,
    fee_spent_lamports::text, revoked_at, updated_at
  FROM aetherx.policies`;

interface PolicyRow {
  id: string; owner_id: string; revision: number; mint: string; allowed_provider_ids: string[]; allowed_service_ids: string[];
  per_job_cap: string; total_budget: string; fee_allowance_lamports: string; valid_from: Date; valid_until: Date;
  reserved_amount: string; spent_amount: string; fee_spent_lamports: string; revoked_at: Date | null; updated_at: Date;
}

function toRecord(row: PolicyRow): PolicyRecord {
  return {
    policyId: row.id,
    ownerId: row.owner_id,
    revision: row.revision,
    terms: {
      mint: row.mint, allowedProviderIds: row.allowed_provider_ids, allowedServiceIds: row.allowed_service_ids,
      perJobCap: row.per_job_cap, totalBudget: row.total_budget, feeAllowanceLamports: row.fee_allowance_lamports,
      validFrom: row.valid_from.toISOString(), validUntil: row.valid_until.toISOString()
    },
    reservedAmount: row.reserved_amount,
    spentAmount: row.spent_amount,
    feeSpentLamports: row.fee_spent_lamports,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString()
  };
}

/** The owner's policy, or null when it does not exist or belongs to someone else. */
export async function getPolicy(db: Queryable, ownerId: string, policyId: string): Promise<PolicyRecord | null> {
  checkId(ownerId, "ownerId");
  checkId(policyId, "policyId");
  const { rows } = await db.query<PolicyRow>(`${SELECT_POLICY} WHERE id = $1 AND owner_id = $2`, [policyId, ownerId]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** All of the owner's policies, ordered by id. */
export async function listPolicies(db: Queryable, ownerId: string): Promise<PolicyRecord[]> {
  checkId(ownerId, "ownerId");
  const { rows } = await db.query<PolicyRow>(`${SELECT_POLICY} WHERE owner_id = $1 ORDER BY id`, [ownerId]);
  return rows.map(toRecord);
}
