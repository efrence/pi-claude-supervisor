import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { RuntimeRegistry } from "../domain/runtime/types.js";
import {
  activeWorkerStatuses,
  type PendingWorkerRequest,
  type SpawnWorkerInput,
  type WorkerCapabilities,
  type WorkerEvent,
  type WorkerLaunchMetadata,
  type WorkerLaunchOptions,
  type WorkerRecord,
  type WorkerStatus,
  type WorkerWorkspace,
} from "../domain/worker/types.js";
import { AcpWorkerClient, type AcpClientTarget } from "../infrastructure/acp/index.js";
import { WorkerStore } from "../infrastructure/persistence/index.js";
import { createDefaultRuntimeRegistry } from "../infrastructure/runtimes/index.js";
import { GitWorktreeManager } from "../infrastructure/workspace/index.js";
import { errorInfo, isoNow, jsonClone, newId } from "../shared/json.js";

export type WorkerClientFactory = (
  target: AcpClientTarget,
  handlers: Parameters<typeof AcpWorkerClient.connect>[0]["handlers"],
) => AcpWorkerClient;

export interface WorkerManagerOptions {
  store: WorkerStore;
  worktreeManager?: GitWorktreeManager;
  runtimeRegistry?: RuntimeRegistry;
  clientFactory?: WorkerClientFactory;
  maxConcurrentWorkers?: number;
}

interface ActiveRuntime {
  workerId: string;
  runtimeId: string;
  client?: AcpWorkerClient;
  acpSessionId?: string;
  configOptions?: acp.SessionConfigOption[];
  modes?: acp.SessionModeState;
  cancelRequested: boolean;
  completing: boolean;
  outputText: string;
  steerPromises: Set<Promise<acp.PromptResponse>>;
}

interface PendingResolver {
  workerId: string;
  runtimeId: string;
  kind: PendingWorkerRequest["kind"];
  resolve: (response: acp.RequestPermissionResponse | acp.CreateElicitationResponse) => void;
}

type EventListener = (event: WorkerEvent) => void;

const terminalStatuses: ReadonlySet<WorkerStatus> = new Set(["completed", "failed", "cancelled"]);

export class WorkerManager {
  readonly store: WorkerStore;
  private readonly worktreeManager: GitWorktreeManager;
  private readonly runtimeRegistry: RuntimeRegistry;
  private readonly clientFactory: WorkerClientFactory;
  private readonly maxConcurrentWorkers: number;
  private readonly runtimes = new Map<string, ActiveRuntime>();
  private readonly queuedWorkerIds: string[] = [];
  private readonly pendingResolvers = new Map<string, PendingResolver>();
  private readonly launchOptions = new Map<string, WorkerLaunchOptions>();
  private readonly listeners = new Set<EventListener>();
  private readonly startPromises = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private readonly unsubscribeStore: () => void;

  constructor(options: WorkerManagerOptions) {
    this.store = options.store;
    this.worktreeManager = options.worktreeManager ?? new GitWorktreeManager();
    this.runtimeRegistry = options.runtimeRegistry ?? createDefaultRuntimeRegistry();
    this.maxConcurrentWorkers = options.maxConcurrentWorkers ?? 2;
    this.clientFactory =
      options.clientFactory ??
      ((target, handlers) => AcpWorkerClient.connect({ target, handlers }));
    this.unsubscribeStore = this.store.onEvent((event) => {
      for (const listener of this.listeners) listener(event);
    });
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async spawnWorker(input: SpawnWorkerInput): Promise<WorkerRecord> {
    if (!input.prompt.trim()) throw new Error("worker prompt must not be empty");
    const runtime = this.runtimeRegistry.resolve(input.launch?.runtime);
    const launchOptions = runtime.normalizeOptions(input.launch ?? {});
    const workspace: WorkerWorkspace = {
      type: input.workspacePolicy ?? "git-worktree",
      path: path.resolve(input.cwd ?? input.repoRoot ?? process.cwd()),
      repoRoot: input.repoRoot ? path.resolve(input.repoRoot) : undefined,
      baseRef: input.baseRef,
    };
    const record = await this.store.registerWorker({
      prompt: input.prompt,
      title: input.title,
      taskId: input.taskId,
      parentTaskId: input.parentTaskId,
      piSessionId: input.piSessionId,
      workspace,
      launch: provisionalLaunchMetadata(launchOptions),
      metadata: input.metadata,
    });
    this.launchOptions.set(record.workerId, launchOptions);
    this.queuedWorkerIds.push(record.workerId);
    await this.store.recordEvent(record.workerId, "worker_queued", {
      concurrencyLimit: this.maxConcurrentWorkers,
    });
    void this.pumpQueue();
    return record;
  }

  listWorkers(
    filter: { status?: WorkerStatus | WorkerStatus[]; activeOnly?: boolean } = {},
  ): WorkerRecord[] {
    return this.store.listWorkers(filter);
  }

  getWorker(workerId: string): WorkerRecord | undefined {
    return this.store.getWorker(workerId);
  }

  workerActivity(
    workerId: string,
    options: { sinceSequence?: number; limit?: number; collapseNested?: boolean } = {},
  ) {
    const allEvents = this.store.getEvents(workerId, options);
    const events =
      options.collapseNested === false ? allEvents : collapseNestedAcpEvents(allEvents);
    const worker = this.store.getWorker(workerId);
    return {
      workerId,
      events,
      latestSequence: worker?.eventSequence ?? 0,
      truncated: events.length === (options.limit ?? 100),
      collapsedNestedCount: allEvents.length - events.length,
    };
  }

  async steerWorker(workerId: string, text: string): Promise<void> {
    if (!text.trim()) throw new Error("steering text must not be empty");
    const runtime = this.requireRuntime(workerId);
    if (!runtime.client || !runtime.acpSessionId)
      throw new Error(`worker ${workerId} has no live ACP session`);
    const worker = this.requireWorker(workerId);
    if (
      !activeWorkerStatuses.has(worker.status) ||
      worker.status === "queued" ||
      worker.status === "starting"
    ) {
      throw new Error(`worker ${workerId} cannot be steered while ${worker.status}`);
    }
    const promise = runtime.client.prompt(runtime.acpSessionId, text);
    runtime.steerPromises.add(promise);
    await this.store.recordEvent(workerId, "worker_steered", { text });
    promise.then(
      async () => {
        runtime.steerPromises.delete(promise);
        await this.patchCapabilities(workerId, { steering: "supported" });
      },
      async (error) => {
        runtime.steerPromises.delete(promise);
        await this.store.recordEvent(workerId, "worker_steer_failed", { error: errorInfo(error) });
      },
    );
  }

  async cancelWorker(workerId: string): Promise<void> {
    this.requireWorker(workerId);
    const queueIndex = this.queuedWorkerIds.indexOf(workerId);
    if (queueIndex >= 0) {
      this.queuedWorkerIds.splice(queueIndex, 1);
      this.launchOptions.delete(workerId);
      await this.store.recordEvent(workerId, "worker_cancelled", {
        reason: "cancelled while queued",
      });
      return;
    }
    const runtime = this.runtimes.get(workerId);
    if (!runtime?.client || !runtime.acpSessionId)
      throw new Error(`worker ${workerId} has no live ACP session to cancel`);
    runtime.cancelRequested = true;
    await runtime.client.cancel(runtime.acpSessionId);
    await this.store.recordEvent(workerId, "worker_cancel_sent", {});
    await this.patchCapabilities(workerId, { cancellation: "supported" });
  }

  async respondPermission(workerId: string, requestId: string, optionId: string): Promise<void> {
    const worker = this.requireWorker(workerId);
    const pending = worker.pendingRequests.find(
      (request) => request.requestId === requestId && request.kind === "permission",
    );
    if (!pending || pending.state !== "open")
      throw new Error(`permission request ${requestId} is not open for worker ${workerId}`);
    if (
      pending.options?.length &&
      !pending.options.some((option) => option.optionId === optionId)
    ) {
      throw new Error(`permission option ${optionId} was not offered for request ${requestId}`);
    }
    const response: acp.RequestPermissionResponse = { outcome: { outcome: "selected", optionId } };
    await this.resolvePending(workerId, requestId, response, "answered");
  }

  async cancelPermission(workerId: string, requestId: string): Promise<void> {
    const response: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    await this.resolvePending(workerId, requestId, response, "cancelled");
  }

  async respondElicitation(
    workerId: string,
    requestId: string,
    response: acp.CreateElicitationResponse,
  ): Promise<void> {
    const worker = this.requireWorker(workerId);
    const pending = worker.pendingRequests.find(
      (request) => request.requestId === requestId && request.kind === "elicitation",
    );
    if (!pending || pending.state !== "open")
      throw new Error(`elicitation request ${requestId} is not open for worker ${workerId}`);
    await this.resolvePending(workerId, requestId, response, "answered");
  }

  async reconcile(): Promise<void> {
    for (const worker of this.store.listWorkers({ activeOnly: true })) {
      const runtime = this.runtimes.get(worker.workerId);
      if (runtime?.client && !runtime.completing) continue;
      if (worker.status === "queued" && this.queuedWorkerIds.includes(worker.workerId)) continue;
      await this.invalidateOpenRequests(worker.workerId, "supervisor restarted or runtime lost");
      await this.store.markDisconnected(
        worker.workerId,
        "supervisor restarted or runtime lost; live execution state is unknown",
      );
      await this.store.recordEvent(worker.workerId, "worker_reconciled", {});
    }
  }

  async waitForWorker(workerId: string, timeoutMs = 10_000): Promise<WorkerRecord> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const worker = this.requireWorker(workerId);
      if (terminalStatuses.has(worker.status) || worker.status === "disconnected") return worker;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for worker ${workerId}`);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const runtime of this.runtimes.values()) {
      runtime.completing = true;
      await runtime.client?.dispose();
    }
    await Promise.allSettled(this.startPromises.values());
    this.unsubscribeStore();
  }

  private async pumpQueue(): Promise<void> {
    if (this.shuttingDown) return;
    const activeCount = [...this.runtimes.values()].filter((runtime) => !runtime.completing).length;
    let slots = this.maxConcurrentWorkers - activeCount;
    while (slots > 0 && this.queuedWorkerIds.length > 0) {
      const workerId = this.queuedWorkerIds.shift();
      if (!workerId) break;
      slots -= 1;
      const startPromise = (async () => {
        try {
          await this.startWorker(workerId);
        } catch (error) {
          await this.failWorker(workerId, error);
        } finally {
          this.startPromises.delete(workerId);
        }
      })();
      this.startPromises.set(workerId, startPromise);
    }
  }

  private async startWorker(workerId: string): Promise<void> {
    let worker = this.requireWorker(workerId);
    const runtime: ActiveRuntime = {
      workerId,
      runtimeId: newId("run"),
      cancelRequested: false,
      completing: false,
      outputText: "",
      steerPromises: new Set(),
    };
    this.runtimes.set(workerId, runtime);
    await this.store.patchWorker(workerId, { runtimeId: runtime.runtimeId });
    await this.store.setStatus(workerId, "starting", "worker selected from queue");
    await this.store.recordEvent(workerId, "worker_started", { runtimeId: runtime.runtimeId });

    try {
      const workspace = await this.prepareWorkspace(worker);
      await this.store.patchWorker(workerId, { workspace });
      worker = this.requireWorker(workerId);
      const runtimePort = this.runtimeRegistry.resolve(worker.launch.runtime);
      const options = this.launchOptions.get(workerId) ?? { runtime: "claude-code" };
      const prepared = await runtimePort.prepareLaunch({
        worker,
        storeDirectory: this.store.directory,
        workspacePath: workspace.path,
        options,
        env: options.env ?? {},
      });
      await this.store.patchWorker(workerId, { launch: prepared.metadata });

      const target: AcpClientTarget = {
        kind: "process",
        command: prepared.command,
        args: prepared.args,
        cwd: workspace.path,
        env: prepared.env,
      };
      const client = this.clientFactory(target, {
        onUpdate: (notification) => void this.handleUpdate(runtime, notification),
        onPermission: (request) => this.handlePermission(runtime, request),
        onElicitation: (request) => this.handleElicitation(runtime, request),
        onClosed: () => void this.handleConnectionClosed(runtime),
      });
      runtime.client = client;
      const initialize = await client.initialize();
      await this.store.recordEvent(workerId, "acp_initialized", { response: initialize });
      await this.patchCapabilities(workerId, runtimePort.inferCapabilities?.(initialize) ?? {});

      const session = await client.newSession({
        cwd: workspace.path,
        mcpServers: [],
        additionalDirectories: prepared.metadata.additionalDirectories,
        _meta: prepared.sessionMeta,
      });
      runtime.acpSessionId = session.sessionId;
      runtime.configOptions = session.configOptions ?? undefined;
      runtime.modes = session.modes ?? undefined;
      await this.store.recordEvent(workerId, "acp_session_started", {
        acpSessionId: session.sessionId,
        modes: session.modes,
        configOptions: session.configOptions,
        response: session,
      });

      if (prepared.metadata.model) {
        await this.applySessionConfigOption(
          workerId,
          client,
          session.sessionId,
          runtime.configOptions,
          "model",
          prepared.metadata.model,
          runtimePort.configOptionAliases.model,
        );
      }
      if (prepared.metadata.mode) {
        await this.applySessionMode(
          workerId,
          client,
          session.sessionId,
          runtime,
          prepared.metadata.mode,
          runtimePort.configOptionAliases.mode,
        );
      }

      const response = await client.prompt(session.sessionId, worker.prompt);
      runtime.completing = true;
      await this.store.recordEvent(workerId, "acp_prompt_finished", { response });
      if (response.stopReason === "cancelled" || runtime.cancelRequested) {
        await this.store.recordEvent(workerId, "worker_cancelled", {
          stopReason: response.stopReason,
        });
      } else if (response.stopReason === "end_turn") {
        await this.store.recordEvent(workerId, "worker_completed", {
          result: {
            stopReason: response.stopReason,
            text: runtime.outputText,
            completedAt: isoNow(),
          },
        });
      } else {
        await this.store.recordEvent(workerId, "worker_failed", {
          error: {
            message: `worker stopped with ${response.stopReason}`,
            code: response.stopReason,
            at: isoNow(),
          },
        });
      }
    } catch (error) {
      if (runtime.cancelRequested) {
        await this.store.recordEvent(workerId, "worker_cancelled", { reason: "cancelled" });
      } else {
        await this.failWorker(workerId, error);
      }
    } finally {
      runtime.completing = true;
      await this.invalidateOpenRequests(workerId, "worker runtime finished");
      await runtime.client?.dispose();
      await this.store.recordEvent(workerId, "worker_runtime_closed", {}).catch(() => undefined);
      this.runtimes.delete(workerId);
      this.launchOptions.delete(workerId);
      void this.pumpQueue();
    }
  }

  private async prepareWorkspace(worker: WorkerRecord): Promise<WorkerWorkspace> {
    if (worker.workspace.type !== "git-worktree") return worker.workspace;
    return this.worktreeManager.prepare({
      workerId: worker.workerId,
      repoRoot: worker.workspace.repoRoot ?? worker.workspace.path,
      baseRef: worker.workspace.baseRef,
    });
  }

  private async handleUpdate(
    runtime: ActiveRuntime,
    notification: acp.SessionNotification,
  ): Promise<void> {
    const update = notification.update;
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      runtime.outputText = `${runtime.outputText}${update.content.text}`.slice(-128 * 1024);
    }
    await this.store
      .appendAcpUpdate(runtime.workerId, jsonClone(notification))
      .catch(() => undefined);
  }

  private handlePermission(
    runtime: ActiveRuntime,
    request: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const requestId = newId("req");
    const nested = Boolean(
      (request.toolCall as { _meta?: { claudeCode?: { parentToolUseId?: string } } })._meta
        ?.claudeCode?.parentToolUseId,
    );
    const baseSummary = request.toolCall.title ?? request.toolCall.toolCallId;
    const summary = nested ? `[nested subagent] ${baseSummary}` : baseSummary;
    const promise = new Promise<acp.RequestPermissionResponse>((resolve) => {
      this.pendingResolvers.set(pendingKey(runtime.workerId, requestId), {
        workerId: runtime.workerId,
        runtimeId: runtime.runtimeId,
        kind: "permission",
        resolve: resolve as PendingResolver["resolve"],
      });
    });
    void this.store.openRequest(runtime.workerId, {
      requestId,
      workerId: runtime.workerId,
      runtimeId: runtime.runtimeId,
      acpSessionId: runtime.acpSessionId,
      kind: "permission",
      summary,
      nested,
      options: request.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      details: jsonClone(request),
    });
    return promise;
  }

  private handleElicitation(
    runtime: ActiveRuntime,
    request: acp.CreateElicitationRequest,
  ): Promise<acp.CreateElicitationResponse> {
    const requestId = newId("req");
    const promise = new Promise<acp.CreateElicitationResponse>((resolve) => {
      this.pendingResolvers.set(pendingKey(runtime.workerId, requestId), {
        workerId: runtime.workerId,
        runtimeId: runtime.runtimeId,
        kind: "elicitation",
        resolve: resolve as PendingResolver["resolve"],
      });
    });
    void this.store.openRequest(runtime.workerId, {
      requestId,
      workerId: runtime.workerId,
      runtimeId: runtime.runtimeId,
      acpSessionId: runtime.acpSessionId,
      kind: "elicitation",
      summary: request.message,
      details: jsonClone(request),
    });
    return promise;
  }

  private async resolvePending(
    workerId: string,
    requestId: string,
    response: acp.RequestPermissionResponse | acp.CreateElicitationResponse,
    state: "answered" | "cancelled",
  ): Promise<void> {
    const key = pendingKey(workerId, requestId);
    const resolver = this.pendingResolvers.get(key);
    const runtime = this.runtimes.get(workerId);
    if (!resolver || !runtime || resolver.runtimeId !== runtime.runtimeId) {
      throw new Error(`request ${requestId} is stale and must not be answered`);
    }
    await this.store.closeRequest(workerId, requestId, state, jsonClone(response));
    this.pendingResolvers.delete(key);
    resolver.resolve(response);
    await this.patchCapabilities(
      workerId,
      resolver.kind === "permission"
        ? { permissionRequests: "supported" }
        : { questions: "supported" },
    );
  }

  private async invalidateOpenRequests(workerId: string, reason: string): Promise<void> {
    const worker = this.store.getWorker(workerId);
    if (!worker) return;
    for (const pending of worker.pendingRequests.filter((request) => request.state === "open")) {
      const key = pendingKey(workerId, pending.requestId);
      const resolver = this.pendingResolvers.get(key);
      const response: acp.RequestPermissionResponse | acp.CreateElicitationResponse =
        pending.kind === "permission"
          ? ({ outcome: { outcome: "cancelled" } } as acp.RequestPermissionResponse)
          : ({ action: "cancel" } as acp.CreateElicitationResponse);
      await this.store
        .closeRequest(workerId, pending.requestId, "invalidated", response, reason)
        .catch(() => undefined);
      this.pendingResolvers.delete(key);
      resolver?.resolve(response);
    }
  }

  private async handleConnectionClosed(runtime: ActiveRuntime): Promise<void> {
    if (runtime.completing) return;
    const worker = this.store.getWorker(runtime.workerId);
    if (!worker || !activeWorkerStatuses.has(worker.status)) return;
    await this.invalidateOpenRequests(runtime.workerId, "ACP connection closed");
    await this.store.markDisconnected(runtime.workerId, "ACP connection closed unexpectedly");
  }

  private async applySessionConfigOption(
    workerId: string,
    client: AcpWorkerClient,
    acpSessionId: string,
    configOptions: acp.SessionConfigOption[] | undefined,
    category: "model" | "mode",
    value: string,
    aliases: readonly string[],
  ): Promise<void> {
    const names = new Set([category, ...aliases]);
    const option = configOptions?.find(
      (item) => (item.category && names.has(item.category)) || names.has(item.id),
    );
    if (!option) {
      throw new Error(
        `requested ${category} ${value}, but the ACP agent did not advertise a ${category} config option`,
      );
    }
    const values = option.type === "select" ? flattenConfigValues(option.options) : [];
    if (category !== "model" && values.length > 0 && !values.includes(value)) {
      throw new Error(
        `requested ${category} ${value} is not one of the advertised ACP values: ${values.join(", ")}`,
      );
    }
    if (option.type === "boolean") return;
    const configured = await client.setConfigOption({
      sessionId: acpSessionId,
      configId: option.id,
      value,
    });
    await this.store.recordEvent(workerId, "acp_config_applied", {
      configId: option.id,
      category,
      value,
      transport: "session/set_config_option",
      response: configured,
    });
  }

  private async applySessionMode(
    workerId: string,
    client: AcpWorkerClient,
    acpSessionId: string,
    runtime: ActiveRuntime,
    mode: string,
    aliases: readonly string[],
  ): Promise<void> {
    if (runtime.modes?.availableModes?.length) {
      const valid = runtime.modes.availableModes.some((entry) => entry.id === mode);
      if (!valid) {
        throw new Error(
          `requested mode ${mode} is not one of the advertised ACP modes: ${runtime.modes.availableModes.map((entry) => entry.id).join(", ")}`,
        );
      }
      const response = await client.setMode({ sessionId: acpSessionId, modeId: mode });
      await this.store.recordEvent(workerId, "acp_config_applied", {
        configId: "mode",
        category: "mode",
        value: mode,
        transport: "session/set_mode",
        response,
      });
      return;
    }
    await this.applySessionConfigOption(
      workerId,
      client,
      acpSessionId,
      runtime.configOptions,
      "mode",
      mode,
      aliases,
    );
  }

  /** Change the permission mode on a live worker over the ACP control plane,
   *  without queueing behind the current prompt. */
  async setSessionMode(workerId: string, mode: string): Promise<void> {
    const runtime = this.runtimes.get(workerId);
    if (!runtime?.client || !runtime.acpSessionId)
      throw new Error(`worker ${workerId} has no live ACP session in this supervisor process`);
    const port = this.runtimeRegistry.resolve(this.requireWorker(workerId).launch.runtime);
    await this.applySessionMode(
      workerId,
      runtime.client,
      runtime.acpSessionId,
      runtime,
      mode,
      port.configOptionAliases.mode,
    );
  }

  private async failWorker(workerId: string, error: unknown): Promise<void> {
    const info = errorInfo(error);
    await this.store
      .recordEvent(workerId, "worker_failed", { error: { ...info, at: isoNow() } })
      .catch(() => undefined);
  }

  private async patchCapabilities(
    workerId: string,
    patch: Partial<WorkerCapabilities>,
  ): Promise<void> {
    const worker = this.store.getWorker(workerId);
    if (!worker) return;
    await this.store
      .patchWorker(workerId, { capabilities: { ...worker.capabilities, ...patch } })
      .catch(() => undefined);
  }

  private requireRuntime(workerId: string): ActiveRuntime {
    const runtime = this.runtimes.get(workerId);
    if (!runtime) throw new Error(`worker ${workerId} has no live runtime`);
    return runtime;
  }

  private requireWorker(workerId: string): WorkerRecord {
    const worker = this.store.getWorker(workerId);
    if (!worker) throw new Error(`unknown worker: ${workerId}`);
    return worker;
  }
}

function provisionalLaunchMetadata(options: WorkerLaunchOptions): WorkerLaunchMetadata {
  return {
    runtime: "claude-code",
    command: options.command ?? "claude-agent-acp",
    args: [...(options.args ?? [])],
    commandResolution: options.command ? "explicit" : "path",
    model: options.model,
    mode: options.mode,
    envPassthrough: [...(options.envPassthrough ?? [])],
    envKeys: Object.keys(options.env ?? {}).sort(),
    settingsKeys: Object.keys(options.settings ?? {}).sort(),
    credentialKinds: [],
    isolateConfig: options.isolateConfig === true,
    allowedTools: options.allowedTools ? [...options.allowedTools] : undefined,
    disallowedTools: options.disallowedTools ? [...options.disallowedTools] : undefined,
    maxTurns: options.maxTurns,
    additionalDirectories: options.additionalDirectories,
  };
}

function pendingKey(workerId: string, requestId: string): string {
  return `${workerId}:${requestId}`;
}

function flattenConfigValues(options: acp.SessionConfigSelectOptions | undefined): string[] {
  if (!options) return [];
  return options.flatMap((option) =>
    "options" in option ? option.options.map((item) => item.value) : [option.value],
  );
}

export function isNestedAcpUpdate(event: WorkerEvent): boolean {
  if (event.type !== "acp_update") return false;
  const update = (
    event.data as { update?: { _meta?: { claudeCode?: { parentToolUseId?: string } } } }
  ).update;
  return Boolean(update?._meta?.claudeCode?.parentToolUseId);
}

export function collapseNestedAcpEvents(events: WorkerEvent[]): WorkerEvent[] {
  return events.filter((event) => !isNestedAcpUpdate(event));
}
