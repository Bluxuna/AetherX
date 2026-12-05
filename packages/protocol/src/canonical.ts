import { createHash, randomBytes } from "node:crypto";
import canonicalize from "canonicalize";
import { MAX_MESSAGE_BYTES, parseAgreement, requestSchema } from "./schemas.js";
import type { Agreement } from "./schemas.js";

function assertUnicode(value: unknown): void {
  if (typeof value === "string" &&
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) {
    throw new Error("Canonical JSON rejects lone Unicode surrogates");
  }
  if (Array.isArray(value)) {
    for (const child of value) assertUnicode(child);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      assertUnicode(key);
      assertUnicode(child);
    }
  }
}

export function canonicalBytes(value: Agreement | Record<string, unknown>): Buffer {
  assertUnicode(value);
  const serialized = canonicalize(value);
  if (serialized === undefined) throw new Error("Value is not canonicalizable JSON");
  const bytes = Buffer.from(serialized, "utf8");
  if (bytes.length > MAX_MESSAGE_BYTES) throw new Error("Canonical payload exceeds byte limit");
  return bytes;
}

export function hashAgreement(input: unknown): { agreement: Agreement; bytes: Buffer; hash: string } {
  const agreement = parseAgreement(input);
  const bytes = canonicalBytes(agreement);
  return { agreement, bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

export function createAgreementNonce(): string {
  return randomBytes(32).toString("hex");
}

/** Content input binding v1. Excludes routing IDs, deadlines, permissions and payment terms. */
export function hashContentInput(input: {
  serviceId: string; productId: string; brief: string; outputSchemaVersion: string;
}): string {
  const fields = requestSchema.pick({
    serviceId: true, productId: true, brief: true, outputSchemaVersion: true
  }).parse(input);
  return createHash("sha256").update(canonicalBytes(fields)).digest("hex");
}
