import { jsonClone } from "../../shared/json.js";

const SENSITIVE_KEYS =
  /^(secret|password|token|apikey|api_key|authorization|auth|credential|cookie)/i;
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted-anthropic-key]"],
  [/sk-[A-Za-z0-9_-]{20,}/g, "[redacted-api-key]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [redacted]"],
  [/x-api-key\s*[:=]\s*[^\s,;]+/gi, "x-api-key: [redacted]"],
];

/** Deep-clone and redact a payload before export. The local journal remains
 * complete; telemetry receives bounded metadata and redacted/truncated text. */
export function redactPayload(value: unknown, maxChars: number): unknown {
  return scrub(jsonClone(value), maxChars, 0);
}

function scrub(value: unknown, maxChars: number, depth: number): unknown {
  if (depth > 8) return "[max-depth]";
  if (typeof value === "string") {
    let text = value;
    for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
    return text.length > maxChars ? `${text.slice(0, maxChars)}…[truncated]` : text;
  }
  if (Array.isArray(value)) {
    const out = value.slice(0, 100).map((item) => scrub(item, maxChars, depth + 1));
    if (value.length > 100) out.push(`[truncated ${value.length - 100} entries]` as never);
    return out;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEYS.test(key) ? "[redacted]" : scrub(entry, maxChars, depth + 1);
    }
    return out;
  }
  return value;
}
