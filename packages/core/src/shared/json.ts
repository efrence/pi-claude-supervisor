export function jsonClone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function errorInfo(error: unknown): {
  message: string;
  code?: string | number;
  details?: unknown;
} {
  if (error instanceof Error) {
    const coded = error as Error & { code?: string | number };
    return { message: error.message, code: coded.code };
  }
  if (typeof error === "object" && error !== null) {
    const obj = error as { message?: unknown; code?: unknown };
    return {
      message: typeof obj.message === "string" ? obj.message : JSON.stringify(error),
      code: typeof obj.code === "string" || typeof obj.code === "number" ? obj.code : undefined,
      details: error,
    };
  }
  return { message: String(error) };
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

export function safeUrlHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).host;
  } catch {
    return undefined;
  }
}

export function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Bound JSON-like values before they enter the journal. The journal is local,
 * but unbounded model/tool payloads still make replay and memory use degrade
 * quickly when nested Claude subagents stream verbose transcripts. */
export function capJsonValue(value: unknown, maxStringBytes = 16 * 1024, depth = 0): unknown {
  if (typeof value === "string") {
    if (byteLength(value) <= maxStringBytes) return value;
    let end = Math.max(0, value.length - 1);
    while (end > 0 && byteLength(value.slice(0, end)) > maxStringBytes) {
      end = Math.floor(end * 0.8);
    }
    const sliced = value.slice(0, end);
    return `${sliced}…[truncated ${byteLength(value) - byteLength(sliced)} bytes]`;
  }
  if (Array.isArray(value)) {
    const capped = value
      .slice(0, 200)
      .map((entry) => capJsonValue(entry, maxStringBytes, depth + 1));
    if (value.length > 200) capped.push(`[truncated ${value.length - 200} array entries]`);
    return capped;
  }
  if (value && typeof value === "object") {
    if (depth >= 12) return "[max-depth]";
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
      out[key] = capJsonValue(entry, maxStringBytes, depth + 1);
    }
    return out;
  }
  return value;
}
