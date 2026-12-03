import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerEvent, WorkerEventType } from "../../domain/worker/types.js";
import { errorInfo, isoNow } from "../../shared/json.js";
import type { WorkerStore } from "../persistence/worker-store.js";
import { redactPayload } from "./redaction.js";
import {
  defaultLangfuseExporterConfig,
  type FetchLike,
  type LangfuseExporterConfig,
  type LangfuseExporterStats,
  type OtelAttribute,
  type OtelSpan,
  type PendingSpan,
} from "./types.js";

const EXPORTED: ReadonlySet<WorkerEventType> = new Set([
  "worker_registered",
  "worker_started",
  "acp_session_started",
  "acp_config_applied",
  "worker_steered",
  "worker_completed",
  "worker_failed",
  "worker_cancelled",
  "worker_disconnected",
  "acp_update",
  "acp_request_opened",
  "acp_request_closed",
]);

function hex(input: string, length: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, length);
}

function nanos(iso: string): string {
  return (BigInt(Date.parse(iso)) * 1_000_000n).toString();
}

function str(value: string): { stringValue: string } {
  return { stringValue: value };
}

function int(value: number): { intValue: number } {
  return { intValue: Math.trunc(value) };
}

function dbl(value: number): { doubleValue: number } {
  return { doubleValue: value };
}

function truncate(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value;
}

interface OpenTool {
  startNanos: string;
  title?: string;
  input?: unknown;
  parentToolCallId?: string;
}

interface WorkerTraceState {
  traceId: string;
  rootSpanId: string;
  rootStartNanos?: string;
  rootClosed: boolean;
  title?: string;
  taskId?: string;
  prompt?: unknown;
  result?: unknown;
  usage?: { used?: number; size?: number; costAmount?: number; costCurrency?: string };
  openTools: Map<string, OpenTool>;
}

/** Best-effort, deterministic exporter from the local worker journal to
 * Langfuse through OTLP/HTTP. Spans are emitted only when complete; checkpoints
 * make replay after restart mostly idempotent (at-least-once in the narrow
 * crash window between a successful POST and the checkpoint write). */
export class LangfuseExporter {
  private readonly config: LangfuseExporterConfig;
  private readonly store: WorkerStore;
  private readonly fetchImpl: FetchLike;
  private readonly checkpointPath: string;
  private queue: PendingSpan[] = [];
  private checkpoints: Record<string, number> = {};
  private trackers = new Map<string, WorkerTraceState>();
  private timer?: ReturnType<typeof setInterval>;
  private flushing = false;
  private backoffMs = 0;
  private unsubscribe?: () => void;
  private counters = { sent: 0, dropped: 0, failed: 0, retries: 0 };
  private lastError?: string;
  private lastSuccessAt?: string;

  constructor(options: {
    store: WorkerStore;
    config?: Partial<LangfuseExporterConfig>;
    fetchImpl?: FetchLike;
    stateDir?: string;
  }) {
    this.store = options.store;
    this.config = { ...defaultLangfuseExporterConfig, ...options.config };
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
    const dir = options.stateDir ?? this.store.directory;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {}
    this.checkpointPath = join(dir, "langfuse-checkpoints.json");
    if (existsSync(this.checkpointPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.checkpointPath, "utf8")) as {
          checkpoints?: Record<string, number>;
        };
        this.checkpoints = parsed.checkpoints ?? {};
      } catch {
        this.checkpoints = {};
      }
    }
  }

  get enabled(): boolean {
    return this.config.enabled && Boolean(this.config.publicKey) && Boolean(this.config.secretKey);
  }

  start(): void {
    if (!this.enabled || this.unsubscribe) return;
    const journalPath = join(this.store.directory, "events.jsonl");
    if (existsSync(journalPath)) {
      try {
        for (const line of readFileSync(journalPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          this.processEvent(JSON.parse(line) as WorkerEvent);
        }
      } catch (error) {
        this.lastError = `journal replay: ${errorInfo(error).message}`;
      }
    }
    this.unsubscribe = this.store.onEvent((event) => this.processEvent(event));
    this.timer = setInterval(() => void this.flush(), this.config.flushIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  stats(): LangfuseExporterStats {
    return {
      enabled: this.enabled,
      queued: this.queue.length,
      ...this.counters,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      checkpoints: { ...this.checkpoints },
    };
  }

  private trackerFor(workerId: string): WorkerTraceState {
    let tracker = this.trackers.get(workerId);
    if (!tracker) {
      tracker = {
        traceId: hex(`worker:${workerId}`, 32),
        rootSpanId: hex(`worker-root:${workerId}`, 16),
        rootClosed: false,
        openTools: new Map(),
      };
      this.trackers.set(workerId, tracker);
    }
    return tracker;
  }

  private processEvent(event: WorkerEvent): void {
    if (!EXPORTED.has(event.type)) return;
    const checkpointed = event.sequence <= (this.checkpoints[event.workerId] ?? 0);
    const tracker = this.trackerFor(event.workerId);
    const data = event.data as Record<string, unknown>;

    switch (event.type) {
      case "worker_registered": {
        const record = (data.record ?? data) as Record<string, unknown>;
        tracker.title = (record.title as string) ?? (data.title as string);
        tracker.taskId = (record.taskId as string) ?? (data.taskId as string);
        tracker.prompt = record.prompt ?? data.prompt;
        tracker.rootStartNanos ??= nanos(event.timestamp);
        break;
      }
      case "worker_started":
      case "acp_session_started":
        tracker.rootStartNanos ??= nanos(event.timestamp);
        if (event.type === "acp_session_started") {
          this.enqueueEventSpan(event, tracker, "acp-session-started", data, checkpointed);
        }
        break;
      case "acp_config_applied":
      case "worker_steered":
      case "acp_request_opened":
      case "acp_request_closed": {
        const name = event.type.replaceAll("_", "-");
        this.enqueueEventSpan(event, tracker, name, data, checkpointed);
        break;
      }
      case "acp_update":
        this.processAcpUpdate(event, tracker, checkpointed);
        break;
      case "worker_completed":
      case "worker_failed":
      case "worker_cancelled":
      case "worker_disconnected":
        this.closeWorkerSpan(event, tracker, data, checkpointed);
        break;
      default:
        break;
    }
  }

  private processAcpUpdate(event: WorkerEvent, tracker: WorkerTraceState, checkpointed: boolean) {
    const data = event.data as {
      update?: {
        sessionUpdate?: string;
        toolCallId?: string;
        title?: string;
        status?: string;
        used?: number;
        size?: number;
        cost?: { amount?: number; currency?: string };
        _meta?: { claudeCode?: { parentToolUseId?: string } };
      };
      notification?: { update?: WorkerEvent["data"] extends infer _ ? never : never };
    };
    const update = data.update;
    if (!update) return;
    if (update.sessionUpdate === "usage_update") {
      tracker.usage = {
        used: update.used,
        size: update.size,
        costAmount: update.cost?.amount,
        costCurrency: update.cost?.currency,
      };
      return;
    }
    if (update.sessionUpdate === "tool_call" && update.toolCallId) {
      if (!tracker.openTools.has(update.toolCallId)) {
        tracker.openTools.set(update.toolCallId, {
          startNanos: nanos(event.timestamp),
          title: truncate(update.title, 200),
          input: update,
          parentToolCallId: update._meta?.claudeCode?.parentToolUseId,
        });
      }
      return;
    }
    if (update.sessionUpdate === "tool_call_update" && update.toolCallId) {
      const terminal = ["completed", "failed", "cancelled"].includes(update.status ?? "");
      const open = tracker.openTools.get(update.toolCallId);
      if (open && terminal) {
        this.finishToolSpan(event, tracker, update.toolCallId, open, update, checkpointed);
        tracker.openTools.delete(update.toolCallId);
      }
    }
  }

  private closeWorkerSpan(
    event: WorkerEvent,
    tracker: WorkerTraceState,
    data: Record<string, unknown>,
    checkpointed: boolean,
  ) {
    for (const [toolCallId, open] of tracker.openTools) {
      this.finishToolSpan(event, tracker, toolCallId, open, undefined, checkpointed);
    }
    tracker.openTools.clear();
    if (tracker.rootClosed) return;
    tracker.rootClosed = true;
    tracker.result = data.result;
    const failed = event.type === "worker_failed" || event.type === "worker_disconnected";
    const attrs: OtelAttribute[] = [
      { key: "langfuse.trace.name", value: str(tracker.title ?? "claude worker") },
      { key: "worker.id", value: str(event.workerId) },
      { key: "worker.status", value: str(event.type.replace("worker_", "")) },
    ];
    if (tracker.taskId) attrs.push({ key: "task.id", value: str(tracker.taskId) });
    const input = this.exportPayload(tracker.prompt);
    if (input) attrs.push({ key: "langfuse.observation.input", value: str(input) });
    const output = this.exportPayload(tracker.result);
    if (output) attrs.push({ key: "langfuse.observation.output", value: str(output) });
    if (tracker.usage?.used !== undefined) {
      attrs.push({ key: "langfuse.usage.input", value: int(0) });
      attrs.push({ key: "worker.context.tokens", value: int(tracker.usage.used) });
    }
    if (tracker.usage?.size !== undefined) {
      attrs.push({ key: "worker.context.window", value: int(tracker.usage.size) });
    }
    if (tracker.usage?.costAmount !== undefined) {
      attrs.push({ key: "worker.cost.amount", value: dbl(tracker.usage.costAmount) });
      if (tracker.usage.costCurrency) {
        attrs.push({ key: "worker.cost.currency", value: str(tracker.usage.costCurrency) });
      }
    }
    const errorMessage =
      typeof (data.error as { message?: unknown } | undefined)?.message === "string"
        ? ((data.error as { message: string }).message as string)
        : undefined;
    const span: OtelSpan = {
      traceId: tracker.traceId,
      spanId: tracker.rootSpanId,
      name: tracker.title ?? "claude worker",
      kind: 1,
      startTimeUnixNano: tracker.rootStartNanos ?? nanos(event.timestamp),
      endTimeUnixNano: nanos(event.timestamp),
      attributes: attrs,
      status: { code: failed ? 2 : 1, message: truncate(errorMessage, 500) },
    };
    this.enqueue(
      { span, workerId: event.workerId, sequence: event.sequence, attempts: 0 },
      checkpointed,
    );
  }

  private finishToolSpan(
    event: WorkerEvent,
    tracker: WorkerTraceState,
    toolCallId: string,
    open: OpenTool,
    closing: unknown,
    checkpointed: boolean,
  ) {
    const parentTool = open.parentToolCallId
      ? tracker.openTools.get(open.parentToolCallId)
      : undefined;
    const parentSpanId = parentTool
      ? hex(`tool:${event.workerId}:${open.parentToolCallId}`, 16)
      : tracker.rootSpanId;
    const attrs: OtelAttribute[] = [
      { key: "worker.id", value: str(event.workerId) },
      { key: "tool.call.id", value: str(toolCallId) },
    ];
    const input = this.exportPayload(open.input);
    if (input) attrs.push({ key: "langfuse.observation.input", value: str(input) });
    const output = this.exportPayload(closing);
    if (output) attrs.push({ key: "langfuse.observation.output", value: str(output) });
    const status = (closing as { status?: string } | undefined)?.status;
    this.enqueue(
      {
        span: {
          traceId: tracker.traceId,
          spanId: hex(`tool:${event.workerId}:${toolCallId}`, 16),
          parentSpanId,
          name: open.title ?? `tool ${toolCallId}`,
          kind: 1,
          startTimeUnixNano: open.startNanos,
          endTimeUnixNano: nanos(event.timestamp),
          attributes: attrs,
          status: { code: status === "failed" || status === "cancelled" ? 2 : 1 },
        },
        workerId: event.workerId,
        sequence: event.sequence,
        attempts: 0,
      },
      checkpointed,
    );
  }

  private enqueueEventSpan(
    event: WorkerEvent,
    tracker: WorkerTraceState,
    name: string,
    data: unknown,
    checkpointed: boolean,
  ) {
    const attrs: OtelAttribute[] = [{ key: "worker.id", value: str(event.workerId) }];
    const payload = this.exportPayload(data);
    if (payload) attrs.push({ key: "langfuse.observation.metadata", value: str(payload) });
    this.enqueue(
      {
        span: {
          traceId: tracker.traceId,
          spanId: hex(`event:${event.eventId}`, 16),
          parentSpanId: tracker.rootSpanId,
          name,
          kind: 1,
          startTimeUnixNano: nanos(event.timestamp),
          endTimeUnixNano: nanos(event.timestamp),
          attributes: attrs,
          status: { code: 1 },
        },
        workerId: event.workerId,
        sequence: event.sequence,
        attempts: 0,
      },
      checkpointed,
    );
  }

  private exportPayload(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (!this.config.exportPayloads) {
      return JSON.stringify({
        redacted: true,
        type: Array.isArray(value) ? "array" : typeof value,
      });
    }
    return JSON.stringify(redactPayload(value, this.config.maxPayloadChars));
  }

  private enqueue(pending: PendingSpan, checkpointed: boolean) {
    if (checkpointed) return;
    if (this.queue.length >= this.config.maxQueueSize) {
      this.queue.shift();
      this.counters.dropped += 1;
    }
    this.queue.push(pending);
  }

  private async flush(): Promise<void> {
    if (!this.enabled || this.flushing || this.queue.length === 0) return;
    if (this.backoffMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.backoffMs));
    }
    this.flushing = true;
    const batch = this.queue.splice(0, this.config.maxBatchSize);
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
      let response: { ok: boolean; status: number };
      try {
        response = await this.fetchImpl(
          `${this.config.host.replace(/\/$/, "")}/api/public/otel/v1/traces`,
          {
            method: "POST",
            headers: {
              authorization: `Basic ${Buffer.from(`${this.config.publicKey}:${this.config.secretKey}`).toString("base64")}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(toOtelPayload(batch.map((item) => item.span))),
            signal: controller.signal,
          },
        );
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) throw new Error(`Langfuse OTLP export failed: HTTP ${response.status}`);
      this.counters.sent += batch.length;
      this.backoffMs = 0;
      this.lastSuccessAt = isoNow();
      const maxByWorker = new Map<string, number>();
      for (const item of batch) {
        maxByWorker.set(
          item.workerId,
          Math.max(maxByWorker.get(item.workerId) ?? 0, item.sequence),
        );
      }
      for (const [workerId, sequence] of maxByWorker) {
        this.checkpoints[workerId] = Math.max(this.checkpoints[workerId] ?? 0, sequence);
      }
      this.writeCheckpoints();
    } catch (error) {
      this.lastError = errorInfo(error).message;
      this.counters.failed += batch.length;
      this.backoffMs = Math.min(30_000, Math.max(1000, this.backoffMs * 2 || 1000));
      for (const item of batch.reverse()) {
        item.attempts += 1;
        if (item.attempts >= this.config.maxAttempts) this.counters.dropped += 1;
        else {
          this.counters.retries += 1;
          this.queue.unshift(item);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private writeCheckpoints(): void {
    try {
      const temporary = `${this.checkpointPath}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ checkpoints: this.checkpoints }, null, 2)}\n`, {
        mode: 0o600,
      });
      renameSync(temporary, this.checkpointPath);
      chmodSync(this.checkpointPath, 0o600);
    } catch (error) {
      this.lastError = `checkpoint write: ${errorInfo(error).message}`;
    }
  }
}

function toOtelPayload(spans: OtelSpan[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "pi-claude-supervisor" } },
            { key: "service.version", value: { stringValue: "0.1.0" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "pi-claude-supervisor" },
            spans,
          },
        ],
      },
    ],
  };
}
