import { sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalBytes, hashAgreement } from "./canonical.js";
import { parseStrictJson } from "./json.js";
import { MAX_MESSAGE_BYTES, parseEnvelope } from "./schemas.js";
import type { CommerceEnvelope } from "./schemas.js";

const signatureSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/)
  .refine((value) => Buffer.from(value, "base64url").toString("base64url") === value,
    "Signature must use canonical base64url");

const signedSchema = z.strictObject({
  envelope: z.unknown(),
  signature: signatureSchema
});

export interface SignedEnvelope {
  envelope: CommerceEnvelope;
  signature: string;
}

function validateAcceptance(envelope: CommerceEnvelope): void {
  if (envelope.kind === "ACCEPT" &&
    hashAgreement(envelope.payload.agreement).hash !== envelope.payload.agreementHash) {
    throw new Error("Acceptance agreement hash differs from accepted bytes");
  }
}

export function signEnvelope(input: unknown, privateKey: KeyObject): SignedEnvelope {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Commerce signing requires a separate Ed25519 private identity key");
  }
  const envelope = parseEnvelope(input);
  validateAcceptance(envelope);
  return {
    envelope,
    signature: sign(null, canonicalBytes(envelope), privateKey).toString("base64url")
  };
}

export interface VerificationContext {
  expectedSenderId: string;
  expectedRecipientId: string;
  expectedJobId: string;
  expectedOfferVersion: number;
  publicKey: KeyObject;
  now: Date;
}

/**
 * Cryptographic/context validation only. Callers must atomically persist
 * message-ID/nonce replay checks and the resulting state change in PostgreSQL.
 */
export function verifyEnvelope(raw: string, context: VerificationContext): CommerceEnvelope {
  if (Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) throw new Error("Message exceeds byte limit");
  const signed = signedSchema.parse(parseStrictJson(raw));
  const envelope = parseEnvelope(signed.envelope);
  if (context.publicKey.type !== "public" || context.publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Commerce verification requires a pinned Ed25519 public identity key");
  }
  if (envelope.senderId !== context.expectedSenderId ||
    envelope.recipientId !== context.expectedRecipientId ||
    envelope.jobId !== context.expectedJobId ||
    envelope.offerVersion !== context.expectedOfferVersion) {
    throw new Error("Envelope does not match expected sender, recipient, job, or version");
  }
  const now = context.now.getTime();
  if (!Number.isFinite(now)) throw new Error("Verification requires a valid clock");
  if (Date.parse(envelope.expiresAt) <= now || Date.parse(envelope.issuedAt) > now + 30_000) {
    throw new Error("Envelope expired or issued too far in the future");
  }
  const bytes = canonicalBytes(envelope);
  if (!verify(null, bytes, context.publicKey, Buffer.from(signed.signature, "base64url"))) {
    throw new Error("Invalid commerce signature");
  }
  validateAcceptance(envelope);
  return envelope;
}
