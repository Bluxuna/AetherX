import { MAX_MESSAGE_BYTES } from "./schemas.js";

/**
 * JSON.parse alone silently accepts duplicate keys. Validate syntax first,
 * then scan decoded keys (including escaped spellings) before returning data.
 */
export function parseStrictJson(raw: string): unknown {
  if (Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) throw new Error("Message exceeds byte limit");
  const parsed: unknown = JSON.parse(raw);
  let cursor = 0;
  const whitespace = () => {
    while (/\s/u.test(raw[cursor] ?? "") && cursor < raw.length) cursor++;
  };
  const stringToken = (): string => {
    const start = cursor++;
    while (cursor < raw.length) {
      if (raw[cursor] === "\\") cursor += 2;
      else if (raw[cursor++] === '"') return JSON.parse(raw.slice(start, cursor)) as string;
    }
    throw new Error("Unterminated JSON string");
  };
  const scan = (depth: number): void => {
    if (depth > 32) throw new Error("JSON exceeds depth limit");
    whitespace();
    if (raw[cursor] === "{") {
      cursor++;
      whitespace();
      const keys = new Set<string>();
      while (raw[cursor] !== "}") {
        const key = stringToken();
        if (keys.has(key)) throw new Error("Duplicate JSON property");
        keys.add(key);
        whitespace();
        cursor++; // Colon; JSON.parse already checked syntax.
        scan(depth + 1);
        whitespace();
        if (raw[cursor] !== ",") break;
        cursor++;
        whitespace();
      }
      cursor++;
    } else if (raw[cursor] === "[") {
      cursor++;
      whitespace();
      while (raw[cursor] !== "]") {
        scan(depth + 1);
        whitespace();
        if (raw[cursor] !== ",") break;
        cursor++;
      }
      cursor++;
    } else if (raw[cursor] === '"') {
      stringToken();
    } else {
      while (cursor < raw.length && !/[\s,\]}]/u.test(raw[cursor] ?? "")) cursor++;
    }
  };
  scan(0);
  return parsed;
}
