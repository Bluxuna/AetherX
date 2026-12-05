import { createHash, randomBytes, randomUUID } from "node:crypto";
import { COMMERCE_EXTENSION, PROTOCOL_VERSION } from "@aetherx/protocol";
import type { Message, Part } from "@a2a-js/sdk";
import { Role } from "@a2a-js/sdk";

/** Media type of a text part that carries one signed AetherX envelope as raw JSON. */
export const ENVELOPE_MEDIA_TYPE = "application/vnd.aetherx.signed-envelope+json";

/** Protocol timestamps have whole-second precision. */
export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

export function envelopeFields(input: {
  senderId: string;
  recipientId: string;
  jobId: string;
  offerVersion: number;
  now: number;
  lifetimeMs: number;
}) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    extension: COMMERCE_EXTENSION,
    messageId: `msg-${randomUUID()}`,
    senderId: input.senderId,
    recipientId: input.recipientId,
    jobId: input.jobId,
    offerVersion: input.offerVersion,
    issuedAt: isoSeconds(input.now),
    expiresAt: isoSeconds(input.now + input.lifetimeMs),
    nonce: randomBytes(32).toString("hex")
  };
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Wraps the exact signed JSON string in a text part. A `data` part would be
 * re-serialized by the transport, so duplicate keys and depth could no longer
 * be checked on the bytes the sender produced.
 */
export function envelopeMessage(
  raw: string, role: Role, contextId: string, metadata?: Record<string, string>
): Message {
  const part: Part = {
    content: { $case: "text", value: raw },
    metadata: undefined,
    filename: "",
    mediaType: ENVELOPE_MEDIA_TYPE
  };
  return {
    messageId: randomUUID(),
    contextId,
    taskId: "",
    role,
    parts: [part],
    metadata,
    extensions: [COMMERCE_EXTENSION],
    referenceTaskIds: []
  };
}

/** Returns the raw envelope string only when the message has exactly one envelope text part. */
export function extractEnvelope(message: Message | undefined): string {
  const parts = message?.parts ?? [];
  if (parts.length !== 1) throw new Error("Expected exactly one part");
  const [part] = parts;
  if (part?.mediaType !== ENVELOPE_MEDIA_TYPE || part.content?.$case !== "text") {
    throw new Error("Expected one signed-envelope text part");
  }
  return part.content.value;
}

export { Role };
