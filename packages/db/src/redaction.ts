/**
 * Keys a stored event payload or message response must never carry, because
 * they could hold secrets, signed bytes, or a user's brief or prompt. Compared
 * without case, `_`, or `-`. Callers must still store only public-safe values;
 * this list is the backstop, not the redaction itself.
 */
const SECRET_BEARING_KEYS = new Set([
  "secret", "password", "privatekey", "apikey", "credential", "credentials", "authorization", "cookie",
  "wiretransaction", "signedbytes", "brief", "prompt", "keyfile"
]);

export function isSecretBearingKey(key: string): boolean {
  return SECRET_BEARING_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""));
}
