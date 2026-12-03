import { appendFile, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { capJsonValue, errorInfo, isoNow, jsonClone, newId } from "../../shared/json.js";
import {
  activeWorkerStatuses,
  unverifiedCapabilities,
  type PendingWorkerRequest,
  type WorkerEvent,
  type WorkerEventType,
  type WorkerRecord,
  type WorkerRegistrationInput,
  type WorkerSnapshot,
  type WorkerStatus,
} from "../../domain/worker/types.js";

const eventEnvelopeSchema = z.looseObject({
  eventId: z.string().min(1),
  workerId: z.string().min(1),
  sequence: z.number().int().positive(),
  timestamp: z.string().min(1),
  type: z.string().min(1),
  data: z.unknown(),
});

const snapshotEnvelopeSchema = z.looseObject({
  version: z.literal(1),
  generatedAt: z.string(),
  workers: z.array(z.unknown()),
});

export interface WorkerStoreOptions {
  directory: string;
  maxEventsInMemoryPerWorker?: number;
  maxAcpUpdateStringBytes?: number;
}

export interface WorkerStoreLoadReport {
  directory: string;
  eventsRead: number;
  invalidLines: number;
  workers: number;
}

type EventListener = (event: WorkerEvent) => void;

export class WorkerStore {
  readonly directory: string;
  readonly eventsPath: string;
  readonly snapshotPath: string;
  private readonly maxEventsInMemoryPerWorker: number;
  private readonly maxAcpUpdateStringBytes: number;
  private workers = new Map<string, WorkerRecord>();
  private events = new Map<string, WorkerEvent[]>();
  private listeners = new Set<EventListener>();
  private queue: Promise<void> = Promise.resolve();
  private initialized = false;
  private lastSnapshotError?: string;

  constructor(options: WorkerStoreOptions) {
    this.directory = path.resolve(options.directory);
    this.eventsPath = path.join(this.directory, "events.jsonl");
    this.snapshotPath = path.join(this.directory, "snapshot.json");
    this.maxEventsInMemoryPerWorker = options.maxEventsInMemoryPerWorker ?? 500;
    this.maxAcpUpdateStringBytes = options.maxAcpUpdateStringBytes ?? 8 * 1024;
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get snapshotError(): string | undefined {
    return this.lastSnapshotError;
  }

  async init(): Promise<WorkerStoreLoadReport> {
    return this.enqueue(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await chmod(this.directory, 0o700).catch(() => {});
      await chmod(this.eventsPath, 0o600).catch(() => {});
      await chmod(this.snapshotPath, 0o600).catch(() => {});
      this.workers.clear();
      this.events.clear();
      this.lastSnapshotError = undefined;

      let snapshotWorkers = 0;
      try {
        const raw = await readFile(this.snapshotPath, "utf8");
        const parsed = snapshotEnvelopeSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          for (const value of parsed.data.workers) {
            if (this.isWorkerRecord(value)) {
              const record = jsonClone(value);
              record.pendingRequests = Array.isArray(record.pendingRequests)
                ? record.pendingRequests
                : [];
              record.artifacts = Array.isArray(record.artifacts) ? record.artifacts : [];
              record.launch.runtime ??= "claude-code";
              this.workers.set(record.workerId, record);
              snapshotWorkers += 1;
            }
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.lastSnapshotError = errorInfo(error).message;
        }
      }

      let eventsRead = 0;
      let invalidLines = 0;
      try {
        const raw = await readFile(this.eventsPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = eventEnvelopeSchema.safeParse(JSON.parse(line));
            if (!parsed.success) {
              invalidLines += 1;
              continue;
            }
            const event = parsed.data as WorkerEvent;
            eventsRead += 1;
            this.rememberEvent(event);
            this.applyEvent(event);
          } catch {
            invalidLines += 1;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      for (const [workerId, workerEvents] of this.events) {
        const worker = this.workers.get(workerId);
        if (!worker) continue;
        worker.eventSequence = workerEvents.reduce(
          (max, event) => Math.max(max, event.sequence),
          worker.eventSequence,
        );
      }

      this.initialized = true;
      await this.writeSnapshot().catch((error) => {
        this.lastSnapshotError = errorInfo(error).message;
      });
      return {
        directory: this.directory,
        eventsRead,
        invalidLines,
        workers: Math.max(snapshotWorkers, this.workers.size),
      };
    });
  }

  async close(): Promise<void> {
    return this.enqueue(async () => {
      await this.writeSnapshot().catch((error) => {
        this.lastSnapshotError = errorInfo(error).message;
      });
    });
  }

  async registerWorker(input: WorkerRegistrationInput): Promise<WorkerRecord> {
    return this.enqueue(async () => {
      const now = isoNow();
      const workerId = newId("wrk");
      const taskId = input.taskId ?? newId("task");
      const record: WorkerRecord = {
        workerId,
        taskId,
        parentTaskId: input.parentTaskId,
        piSessionId: input.piSessionId,
        title: input.title,
        prompt: input.prompt,
        workspace: jsonClone(input.workspace),
        status: "queued",
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        eventSequence: 0,
        pendingRequests: [],
        capabilities: unverifiedCapabilities(),
        launch: jsonClone(input.launch),
        artifacts: [],
        metadata: input.metadata ? jsonClone(input.metadata) : undefined,
      };
      await this.appendEventLocked(workerId, "worker_registered", { record });
      const stored = this.workers.get(workerId);
      if (!stored) throw new Error(`worker ${workerId} was not materialized`);
      return jsonClone(stored);
    });
  }

  getWorker(workerId: string): WorkerRecord | undefined {
    const worker = this.workers.get(workerId);
    return worker ? jsonClone(worker) : undefined;
  }

  listWorkers(
    filter: { status?: WorkerStatus | WorkerStatus[]; activeOnly?: boolean } = {},
  ): WorkerRecord[] {
    const statuses =
      filter.status === undefined
        ? undefined
        : Array.isArray(filter.status)
          ? new Set(filter.status)
          : new Set([filter.status]);
    return [...this.workers.values()]
      .filter((worker) => {
        if (statuses && !statuses.has(worker.status)) return false;
        if (filter.activeOnly && !activeWorkerStatuses.has(worker.status)) return false;
        return true;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((worker) => jsonClone(worker));
  }

  getEvents(
    workerId: string,
    options: { sinceSequence?: number; limit?: number } = {},
  ): WorkerEvent[] {
    const since = options.sinceSequence ?? 0;
    const limit = options.limit ?? 100;
    return (this.events.get(workerId) ?? [])
      .filter((event) => event.sequence > since)
      .slice(-limit)
      .map((event) => jsonClone(event));
  }

  async patchWorker(
    workerId: string,
    patch: Partial<WorkerRecord>,
    data: Record<string, unknown> = {},
  ): Promise<WorkerRecord> {
    return this.enqueue(async () => {
      this.requireWorker(workerId);
      await this.appendEventLocked(workerId, "worker_patch", { patch: jsonClone(patch), ...data });
      return jsonClone(this.requireWorker(workerId));
    });
  }

  async setStatus(workerId: string, to: WorkerStatus, reason?: string): Promise<WorkerRecord> {
    return this.enqueue(async () => {
      const worker = this.requireWorker(workerId);
      if (worker.status === to) return jsonClone(worker);
      await this.appendEventLocked(workerId, "worker_status_changed", {
        from: worker.status,
        to,
        reason,
      });
      return this.requireWorker(workerId);
    });
  }

  async openRequest(
    workerId: string,
    request: Omit<PendingWorkerRequest, "state" | "createdAt" | "updatedAt">,
  ): Promise<PendingWorkerRequest> {
    return this.enqueue(async () => {
      this.requireWorker(workerId);
      const now = isoNow();
      const pending: PendingWorkerRequest = {
        ...jsonClone(request),
        state: "open",
        createdAt: now,
        updatedAt: now,
      };
      await this.appendEventLocked(workerId, "acp_request_opened", { request: pending });
      return jsonClone(pending);
    });
  }

  async closeRequest(
    workerId: string,
    requestId: string,
    state: Exclude<PendingWorkerRequest["state"], "open">,
    response?: unknown,
    invalidationReason?: string,
  ): Promise<void> {
    return this.enqueue(async () => {
      this.requireWorker(workerId);
      await this.appendEventLocked(workerId, "acp_request_closed", {
        requestId,
        state,
        response,
        invalidationReason,
      });
    });
  }

  async recordEvent(workerId: string, type: WorkerEventType, data: unknown): Promise<void> {
    return this.enqueue(async () => {
      this.requireWorker(workerId);
      await this.appendEventLocked(workerId, type, data);
    });
  }

  async appendAcpUpdate(workerId: string, notification: unknown): Promise<void> {
    return this.enqueue(async () => {
      this.requireWorker(workerId);
      const before = JSON.stringify(notification);
      const capped = capJsonValue(notification, this.maxAcpUpdateStringBytes);
      const truncated = before.length > JSON.stringify(capped).length;
      await this.appendEventLocked(workerId, "acp_update", {
        notification: capped,
        update: (capped as { update?: unknown }).update,
        truncated,
      });
    });
  }

  async markDisconnected(workerId: string, reason: string): Promise<WorkerRecord> {
    return this.enqueue(async () => {
      this.requireWorker(workerId);
      await this.appendEventLocked(workerId, "worker_disconnected", { reason });
      return jsonClone(this.requireWorker(workerId));
    });
  }

  private async appendEventLocked(
    workerId: string,
    type: WorkerEventType,
    data: unknown,
  ): Promise<WorkerEvent> {
    const existing = this.workers.get(workerId);
    const nextSequence = (existing?.eventSequence ?? 0) + 1;
    const event: WorkerEvent = {
      eventId: newId("evt"),
      workerId,
      sequence: nextSequence,
      timestamp: isoNow(),
      type,
      data: jsonClone(data),
    };
    await appendFile(this.eventsPath, `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.rememberEvent(event);
    this.applyEvent(event);
    for (const listener of this.listeners) listener(jsonClone(event));
    await this.writeSnapshot().catch((error) => {
      this.lastSnapshotError = errorInfo(error).message;
    });
    return jsonClone(event);
  }

  private rememberEvent(event: WorkerEvent): void {
    const list = this.events.get(event.workerId) ?? [];
    list.push(event);
    if (list.length > this.maxEventsInMemoryPerWorker) {
      list.splice(0, list.length - this.maxEventsInMemoryPerWorker);
    }
    list.sort((a, b) => a.sequence - b.sequence);
    this.events.set(event.workerId, list);
  }

  private applyEvent(event: WorkerEvent): void {
    const now = event.timestamp;
    if (event.type === "worker_registered") {
      const record = (event.data as { record?: WorkerRecord }).record;
      if (record && this.isWorkerRecord(record)) {
        const materialized = jsonClone(record);
        materialized.eventSequence = Math.max(materialized.eventSequence, event.sequence);
        materialized.updatedAt = event.timestamp;
        materialized.launch.runtime ??= "claude-code";
        this.workers.set(event.workerId, materialized);
      }
      return;
    }

    const worker = this.workers.get(event.workerId);
    if (!worker) return;
    worker.eventSequence = Math.max(worker.eventSequence, event.sequence);
    worker.updatedAt = now;

    switch (event.type) {
      case "worker_status_changed": {
        const data = event.data as { to?: WorkerStatus };
        if (data.to) worker.status = data.to;
        worker.lastActivityAt = now;
        break;
      }
      case "worker_patch": {
        const patch = (event.data as { patch?: Partial<WorkerRecord> }).patch;
        if (patch) Object.assign(worker, jsonClone(patch));
        break;
      }
      case "worker_queued":
      case "worker_started":
      case "acp_initialized":
      case "worker_steered":
      case "worker_steer_failed":
      case "worker_cancel_sent":
      case "worker_runtime_closed":
        worker.lastActivityAt = now;
        break;
      case "acp_config_applied":
        worker.lastActivityAt = now;
        break;
      case "acp_session_started": {
        const data = event.data as { acpSessionId?: string };
        if (data.acpSessionId) worker.acpSessionId = data.acpSessionId;
        worker.status = "running";
        worker.lastActivityAt = now;
        break;
      }
      case "acp_update": {
        worker.lastActivityAt = now;
        const data = event.data as {
          update?: {
            sessionUpdate?: string;
            locations?: Array<{ path?: string }>;
            title?: string;
            used?: number;
            size?: number;
            cost?: { amount?: number; currency?: string };
            _meta?: { claudeCode?: { parentToolUseId?: string } };
          };
        };
        const update = data.update;
        if (update?.locations) {
          for (const location of update.locations) {
            if (!location.path) continue;
            if (!worker.artifacts.some((artifact) => artifact.path === location.path)) {
              worker.artifacts.push({ type: "file", path: location.path, label: update.title });
            }
          }
        }
        if (update?.sessionUpdate === "usage_update") {
          worker.usage = {
            contextTokens: update.used,
            contextWindow: update.size,
            costAmount: update.cost?.amount,
            costCurrency: update.cost?.currency,
            updatedAt: now,
          };
          worker.capabilities.usageReporting = "supported";
        }
        if (update?._meta?.claudeCode?.parentToolUseId) {
          worker.capabilities.nestedSubagents = "supported";
        }
        break;
      }
      case "acp_prompt_finished":
        worker.lastActivityAt = now;
        break;
      case "acp_request_opened": {
        const request = (event.data as { request?: PendingWorkerRequest }).request;
        if (request) {
          worker.pendingRequests = worker.pendingRequests.filter(
            (pending) => pending.requestId !== request.requestId,
          );
          worker.pendingRequests.push(jsonClone(request));
          worker.status = request.kind === "permission" ? "waiting_permission" : "waiting_input";
          worker.capabilities[request.kind === "permission" ? "permissionRequests" : "questions"] =
            "supported";
        }
        worker.lastActivityAt = now;
        break;
      }
      case "acp_request_closed": {
        const data = event.data as {
          requestId?: string;
          state?: PendingWorkerRequest["state"];
          response?: unknown;
          invalidationReason?: string;
        };
        const pending = worker.pendingRequests.find(
          (request) => request.requestId === data.requestId,
        );
        if (pending && data.state) {
          pending.state = data.state;
          pending.updatedAt = now;
          pending.response = data.response;
          pending.invalidationReason = data.invalidationReason;
        }
        const hasOpen = worker.pendingRequests.some((request) => request.state === "open");
        if (
          !hasOpen &&
          (worker.status === "waiting_permission" || worker.status === "waiting_input")
        ) {
          worker.status = "running";
        }
        worker.lastActivityAt = now;
        break;
      }
      case "worker_completed": {
        const data = event.data as { result?: WorkerRecord["result"] };
        worker.status = "completed";
        worker.result = data.result;
        worker.error = undefined;
        worker.lastActivityAt = now;
        break;
      }
      case "worker_failed": {
        const data = event.data as { error?: WorkerRecord["error"] };
        worker.status = "failed";
        worker.error = data.error;
        worker.lastActivityAt = now;
        break;
      }
      case "worker_cancelled":
        worker.status = "cancelled";
        worker.lastActivityAt = now;
        break;
      case "worker_disconnected": {
        const data = event.data as { reason?: string };
        if (activeWorkerStatuses.has(worker.status)) worker.status = "disconnected";
        worker.error = { message: data.reason ?? "worker disconnected", at: now };
        for (const pending of worker.pendingRequests) {
          if (pending.state === "open") {
            pending.state = "invalidated";
            pending.updatedAt = now;
            pending.invalidationReason = data.reason ?? "worker disconnected";
          }
        }
        worker.lastActivityAt = now;
        break;
      }
      case "worker_reconciled":
        worker.lastActivityAt = now;
        break;
    }
  }

  private requireWorker(workerId: string): WorkerRecord {
    const worker = this.workers.get(workerId);
    if (!worker) throw new Error(`unknown worker: ${workerId}`);
    return worker;
  }

  private isWorkerRecord(value: unknown): value is WorkerRecord {
    if (typeof value !== "object" || value === null) return false;
    const record = value as Partial<WorkerRecord>;
    return (
      typeof record.workerId === "string" &&
      typeof record.taskId === "string" &&
      typeof record.prompt === "string" &&
      typeof record.status === "string" &&
      typeof record.launch === "object"
    );
  }

  private async writeSnapshot(): Promise<void> {
    if (!this.initialized) return;
    const snapshot: WorkerSnapshot = {
      version: 1,
      generatedAt: isoNow(),
      workers: [...this.workers.values()].map((worker) => jsonClone(worker)),
    };
    const temporary = `${this.snapshotPath}.tmp`;
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, this.snapshotPath);
    await chmod(this.snapshotPath, 0o600).catch(() => {});
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
