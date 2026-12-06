/**
 * S5 browser-safe HTTP contracts. This subpath imports no Node crypto, database,
 * credentials or signing code. Financial state is supplied by the backend.
 */
import { z } from "zod";
import { agentRecordSchema } from "./agent-records.js";
import { addressSchema, agreementSchema, deliverySchema, offerSchema, resultSchema, transactionSignatureSchema, U64_MAX } from "./schemas.js";

export const entityIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
export const revisionSchema = z.number().int().min(1).max(2_147_483_647);
export const baseUnitsSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).refine(
  (value) => /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= U64_MAX, "Amount must be within u64"
);
const instant = z.iso.datetime().refine((value) => {
  const date = new Date(value);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}, "Invalid UTC date");
const ids = z.array(entityIdSchema).min(1).max(50).refine((value) => new Set(value).size === value.length, "Duplicate identifier");
export const policyTermsSchema = z.strictObject({
  mint: addressSchema, allowedProviderIds: ids, allowedServiceIds: ids,
  perJobCap: baseUnitsSchema, totalBudget: baseUnitsSchema, feeAllowanceLamports: baseUnitsSchema,
  validFrom: instant, validUntil: instant
}).superRefine((terms, context) => {
  if (baseUnitsSchema.safeParse(terms.perJobCap).success && baseUnitsSchema.safeParse(terms.totalBudget).success &&
    (BigInt(terms.perJobCap) === 0n || BigInt(terms.perJobCap) > BigInt(terms.totalBudget))) {
    context.addIssue({ code: "custom", path: ["perJobCap"], message: "Per-job cap must be positive and within total budget" });
  }
  if (Date.parse(terms.validUntil) <= Date.parse(terms.validFrom)) {
    context.addIssue({ code: "custom", path: ["validUntil"], message: "Expiry must follow valid-from time" });
  }
});
export const policySchema = z.strictObject({
  policyId: entityIdSchema, ownerId: entityIdSchema, revision: revisionSchema, terms: policyTermsSchema,
  reservedAmount: baseUnitsSchema, spentAmount: baseUnitsSchema, feeSpentLamports: baseUnitsSchema,
  revokedAt: instant.nullable(), updatedAt: instant
});
export const goalSchema = z.strictObject({
  jobId: entityIdSchema, policyId: entityIdSchema, productId: entityIdSchema,
  brief: z.string().min(1).max(8000).refine((value) => value.trim().length > 0, "Brief cannot be blank")
});
export const approvalSchema = z.strictObject({
  expectedRevision: revisionSchema, policyId: entityIdSchema, newJobId: entityIdSchema,
  offerHash: z.string().regex(/^[a-f0-9]{64}$/)
});
export const eventSchema = z.strictObject({
  seq: revisionSchema, type: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  payload: z.record(z.string(), z.unknown()), createdAt: instant
});
export const jobStateSchema = z.enum([
  "REQUESTED", "QUOTING", "OFFER_ACCEPTED", "WORKING", "DELIVERED", "RESULT_VALIDATED",
  "PAYMENT_PENDING", "PAYMENT_CONFIRMED", "PAYMENT_FINALIZED", "NEEDS_APPROVAL", "REJECTED",
  "EXPIRED", "CANCELED", "RESULT_REJECTED", "PAYMENT_UNKNOWN", "PAYMENT_FAILED"
]);
export const jobSummarySchema = z.strictObject({
  id: entityIdSchema, policyId: entityIdSchema, policyRevision: revisionSchema, revision: revisionSchema,
  state: jobStateSchema, providerId: entityIdSchema.nullable(), agreementHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  amount: baseUnitsSchema.nullable(), createdAt: instant, updatedAt: instant
});
export const receiptViewSchema = z.strictObject({
  network: z.literal("devnet"), commitment: z.enum(["confirmed", "finalized"]),
  signature: transactionSignatureSchema, agreementHash: z.string().regex(/^[a-f0-9]{64}$/),
  amount: baseUnitsSchema, mint: addressSchema, sourceTokenAccount: addressSchema,
  recipientTokenAccount: addressSchema, slot: baseUnitsSchema, feeLamports: baseUnitsSchema,
  verifiedAt: instant
});
export const agentRecordViewSchema = z.strictObject({
  record: agentRecordSchema,
  state: z.enum(["QUEUED", "SIGNED", "UNKNOWN", "CONFIRMED", "FINALIZED", "FAILED"]),
  signature: transactionSignatureSchema.nullable(),
  slot: baseUnitsSchema.nullable(), feeLamports: baseUnitsSchema.nullable(),
  verifiedAt: instant.nullable()
}).superRefine((view, context) => {
  if ((view.state === "QUEUED") !== (view.signature === null) ||
    (["CONFIRMED", "FINALIZED", "FAILED"].includes(view.state)) !== (view.verifiedAt !== null) ||
    (view.verifiedAt === null) !== (view.slot === null) || (view.verifiedAt === null) !== (view.feeLamports === null)) {
    context.addIssue({ code: "custom", message: "Record status and verified evidence must agree" });
  }
});
export const jobViewSchema = jobSummarySchema.safeExtend({
  brief: z.string().max(8000), productId: entityIdSchema,
  agreement: agreementSchema.nullable(),
  offers: z.array(z.strictObject({ offer: offerSchema, hash: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string(), eligible: z.boolean() })).max(100),
  result: z.strictObject({ content: resultSchema.nullable(), accepted: z.boolean(), checks: z.array(z.string()) }).nullable(),
  receipts: z.array(receiptViewSchema),
  agentRecords: z.array(agentRecordViewSchema).max(2).default([]),
  reservation: z.strictObject({ amount: baseUnitsSchema, state: z.enum(["RESERVED", "RELEASED", "SPENT"]) }).nullable(),
  signingAuthorized: z.boolean(), retryAllowed: z.boolean(), approvalAllowed: z.boolean(),
  proposal: z.strictObject({ offer: offerSchema, hash: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string() }).nullable(),
  blockReason: z.string().nullable()
});
export const metadataSchema = z.strictObject({
  network: z.literal("devnet"), executionMode: z.enum(["offline", "live"]), coordinatorAvailable: z.boolean(),
  providers: z.array(z.strictObject({
    providerId: entityIdSchema, identityFingerprint: z.string(), mint: addressSchema,
    recipientOwner: addressSchema, recipientTokenAccount: addressSchema
  })).max(50)
});

export type PolicyTerms = z.infer<typeof policyTermsSchema>;
export type PolicyView = z.infer<typeof policySchema>;
export type GoalInput = z.infer<typeof goalSchema>;
export type ApprovalInput = z.infer<typeof approvalSchema>;
export type ProgressEvent = z.infer<typeof eventSchema>;
export type JobSummaryView = z.infer<typeof jobSummarySchema>;
export type JobView = z.infer<typeof jobViewSchema>;
export type DashboardMetadata = z.infer<typeof metadataSchema>;
export { deliverySchema, offerSchema, resultSchema };

/** Exact decimal rendering, never a conversion through Number or parseFloat. */
export function formatBaseUnits(value: string, decimals: number): string {
  baseUnitsSchema.parse(value);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) throw new RangeError("Invalid decimals");
  if (decimals === 0) return value;
  const padded = value.padStart(decimals + 1, "0");
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  return `${padded.slice(0, -decimals)}${fraction ? `.${fraction}` : ""}`;
}

export function explorerLink(signature: string): string {
  transactionSignatureSchema.parse(signature);
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}
