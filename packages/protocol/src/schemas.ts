import { z } from "zod";

export const PROTOCOL_VERSION = "1" as const;
export const COMMERCE_EXTENSION = "urn:aetherx:commerce:v1" as const;
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1" as const;
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as const;
export const MAX_MESSAGE_BYTES = 65_536;
/** Bounds how long a signed envelope stays usable before durable replay checks exist (S2-06). */
export const MAX_ENVELOPE_LIFETIME_MS = 10 * 60_000;
export const U64_MAX = 18_446_744_073_709_551_615n;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const nonce = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ precision: 0 });
const version = z.number().int().min(1).max(2_147_483_647);
const text = (max: number) => z.string().min(1).max(max).refine(
  (value) => value.trim().length > 0 && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value),
  "Text must be nonblank Unicode without lone surrogates"
);

export const amountSchema = z.string()
  .regex(/^[1-9][0-9]{0,19}$/, "Amount must be a positive canonical base-unit string")
  .refine((value) => /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= U64_MAX,
    "Amount exceeds SPL Token u64 or is not canonical");

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function hasBase58ByteLength(value: string, expected: number, maxCharacters: number): boolean {
  if (value.length < expected || value.length > maxCharacters) return false;
  let decoded = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) return false;
    decoded = decoded * 58n + BigInt(digit);
  }
  const leadingZeroBytes = value.match(/^1*/)?.[0].length ?? 0;
  const bytes = decoded === 0n ? 0 : Math.ceil(decoded.toString(16).length / 2);
  return leadingZeroBytes + bytes === expected;
}

export const addressSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  .refine((value) => hasBase58ByteLength(value, 32, 44), "Address must decode to 32 bytes");

export const transactionSignatureSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/)
  .refine((value) => hasBase58ByteLength(value, 64, 88), "Transaction signature must decode to 64 bytes");

export const resultSchema = z.strictObject({
  productId: id,
  ka: text(4000),
  en: text(4000)
});

export const paymentTermsSchema = z.strictObject({
  network: z.literal("devnet"),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  tokenProgram: z.literal(TOKEN_PROGRAM),
  mint: addressSchema,
  decimals: z.number().int().min(0).max(9),
  payer: addressSchema,
  sourceTokenAccount: addressSchema,
  recipientOwner: addressSchema,
  recipientTokenAccount: addressSchema,
  amount: amountSchema,
  paymentExpiry: timestamp
});

export const requestSchema = z.strictObject({
  jobId: id,
  buyerId: id,
  serviceId: z.literal("product-content"),
  productId: id,
  brief: text(8000),
  inputHash: hash,
  outputSchemaVersion: z.literal("product-content:v1"),
  deliveryDeadline: timestamp
});

/** Model intent only. IDs, source facts and all financial permissions stay outside model output. */
export const contentIntentSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), serviceId: z.literal("product-content") }),
  z.strictObject({ status: z.literal("clarification"), question: text(400) }),
  z.strictObject({ status: z.literal("unsupported"), reason: text(400) })
]);

export const offerSchema = z.strictObject({
  jobId: id,
  buyerId: id,
  providerId: id,
  offerId: id,
  offerVersion: version,
  serviceId: z.literal("product-content"),
  productId: id,
  inputHash: hash,
  outputSchemaVersion: z.literal("product-content:v1"),
  acceptanceRules: z.literal("bounded-bilingual-content:v1"),
  deliveryDeadline: timestamp,
  payment: paymentTermsSchema
}).refine(
  (offer) => Date.parse(offer.deliveryDeadline) <= Date.parse(offer.payment.paymentExpiry),
  "Payment expiry must not precede delivery deadline"
);

export const agreementSchema = offerSchema.safeExtend({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  agreementNonce: nonce
});

export const acceptanceSchema = z.strictObject({
  agreement: agreementSchema,
  agreementHash: hash
});

export const deliverySchema = z.strictObject({
  jobId: id,
  providerId: id,
  offerVersion: version,
  agreementHash: hash,
  inputHash: hash,
  outputSchemaVersion: z.literal("product-content:v1"),
  result: resultSchema
});

export const receiptSchema = z.strictObject({
  jobId: id,
  agreementHash: hash,
  network: z.literal("devnet"),
  signature: transactionSignatureSchema,
  payment: paymentTermsSchema,
  slot: z.string().regex(/^(0|[1-9][0-9]{0,19})$/)
    .refine((value) => /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= U64_MAX, "Slot exceeds u64"),
  commitment: z.enum(["confirmed", "finalized"]),
  verifiedAt: timestamp
});

const envelopeFields = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  extension: z.literal(COMMERCE_EXTENSION),
  messageId: id,
  senderId: id,
  recipientId: id,
  jobId: id,
  offerVersion: version,
  issuedAt: timestamp,
  expiresAt: timestamp,
  nonce
};

export const envelopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...envelopeFields, kind: z.literal("REQUEST"), payload: requestSchema }),
  z.strictObject({ ...envelopeFields, kind: z.literal("OFFER"), payload: offerSchema }),
  z.strictObject({ ...envelopeFields, kind: z.literal("ACCEPT"), payload: acceptanceSchema }),
  z.strictObject({ ...envelopeFields, kind: z.literal("DELIVER"), payload: deliverySchema }),
  z.strictObject({ ...envelopeFields, kind: z.literal("RECEIPT"), payload: receiptSchema })
]).superRefine((envelope, context) => {
  const payload = envelope.kind === "ACCEPT" ? envelope.payload.agreement : envelope.payload;
  if (payload.jobId !== envelope.jobId) {
    context.addIssue({ code: "custom", message: "Envelope and payload job IDs differ" });
  }
  if ("offerVersion" in payload && payload.offerVersion !== envelope.offerVersion) {
    context.addIssue({ code: "custom", message: "Envelope and payload offer versions differ" });
  }
  if (envelope.senderId === envelope.recipientId) {
    context.addIssue({ code: "custom", message: "Sender and recipient must differ" });
  }
  if (Date.parse(envelope.expiresAt) <= Date.parse(envelope.issuedAt)) {
    context.addIssue({ code: "custom", message: "Envelope expiry must follow issue time" });
  }
  if (Date.parse(envelope.expiresAt) - Date.parse(envelope.issuedAt) > MAX_ENVELOPE_LIFETIME_MS) {
    context.addIssue({ code: "custom", message: "Envelope lifetime exceeds the 10-minute maximum" });
  }
  if (envelope.kind === "REQUEST" && envelope.senderId !== envelope.payload.buyerId) {
    context.addIssue({ code: "custom", message: "Request sender must be buyer" });
  }
  if (envelope.kind === "OFFER" || envelope.kind === "DELIVER") {
    if (envelope.senderId !== envelope.payload.providerId) {
      context.addIssue({ code: "custom", message: "Offer/delivery sender must be provider" });
    }
  }
  if (envelope.kind === "OFFER" || envelope.kind === "ACCEPT") {
    const agreement = envelope.kind === "ACCEPT" ? envelope.payload.agreement : envelope.payload;
    const sender = envelope.kind === "ACCEPT" ? agreement.buyerId : agreement.providerId;
    const recipient = envelope.kind === "ACCEPT" ? agreement.providerId : agreement.buyerId;
    if (envelope.senderId !== sender || envelope.recipientId !== recipient) {
      context.addIssue({ code: "custom", message: "Agreement participants differ from envelope" });
    }
  }
});

export type Agreement = z.infer<typeof agreementSchema>;
export type CommerceEnvelope = z.infer<typeof envelopeSchema>;
export type Offer = z.infer<typeof offerSchema>;

export class UnsupportedVersionError extends Error {
  constructor() {
    super("Unsupported AetherX protocol version or commerce extension");
    this.name = "UnsupportedVersionError";
  }
}

export function parseEnvelope(input: unknown): CommerceEnvelope {
  if (typeof input === "object" && input !== null) {
    const fields = input as Record<string, unknown>;
    if (fields["protocolVersion"] !== PROTOCOL_VERSION || fields["extension"] !== COMMERCE_EXTENSION) {
      throw new UnsupportedVersionError();
    }
    if (fields["kind"] === "ACCEPT" && typeof fields["payload"] === "object" && fields["payload"] !== null) {
      const payload = fields["payload"] as Record<string, unknown>;
      if (typeof payload["agreement"] === "object" && payload["agreement"] !== null) {
        parseAgreement(payload["agreement"]);
      }
    }
  }
  return envelopeSchema.parse(input);
}

export function parseAgreement(input: unknown): Agreement {
  if (typeof input === "object" && input !== null &&
    (input as Record<string, unknown>)["protocolVersion"] !== PROTOCOL_VERSION) {
    throw new UnsupportedVersionError();
  }
  return agreementSchema.parse(input);
}

export const commerceJsonSchemas = {
  request: z.toJSONSchema(requestSchema),
  offer: z.toJSONSchema(offerSchema),
  agreement: z.toJSONSchema(agreementSchema),
  acceptance: z.toJSONSchema(acceptanceSchema),
  delivery: z.toJSONSchema(deliverySchema),
  receipt: z.toJSONSchema(receiptSchema),
  envelope: z.toJSONSchema(envelopeSchema)
};
