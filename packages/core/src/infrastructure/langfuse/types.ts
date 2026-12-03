/** Configuration for the optional Langfuse exporter. Export is disabled by
 * default and never participates in worker control flow. */
export interface LangfuseExporterConfig {
  enabled: boolean;
  host: string;
  publicKey: string;
  secretKey: string;
  exportPayloads: boolean;
  maxPayloadChars: number;
  flushIntervalMs: number;
  maxBatchSize: number;
  maxQueueSize: number;
  requestTimeoutMs: number;
  maxAttempts: number;
}

export const defaultLangfuseExporterConfig: LangfuseExporterConfig = {
  enabled: false,
  host: "https://cloud.langfuse.com",
  publicKey: "",
  secretKey: "",
  exportPayloads: false,
  maxPayloadChars: 2000,
  flushIntervalMs: 2000,
  maxBatchSize: 50,
  maxQueueSize: 2000,
  requestTimeoutMs: 10000,
  maxAttempts: 8,
};

export interface LangfuseExporterStats {
  enabled: boolean;
  queued: number;
  sent: number;
  dropped: number;
  failed: number;
  retries: number;
  lastError?: string;
  lastSuccessAt?: string;
  checkpoints: Record<string, number>;
}

export type OtelValue =
  | { stringValue: string }
  | { intValue: number }
  | { boolValue: boolean }
  | { doubleValue: number };

export interface OtelAttribute {
  key: string;
  value: OtelValue;
}

export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano?: string;
  attributes: OtelAttribute[];
  status?: { code: number; message?: string };
}

export interface PendingSpan {
  span: OtelSpan;
  workerId: string;
  sequence: number;
  attempts: number;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;
