import type {
  WorkerCapabilities,
  WorkerLaunchMetadata,
  WorkerLaunchOptions,
  WorkerRecord,
  RuntimeId,
} from "../worker/types.js";

/** Protocol-neutral initialize facts needed by the runtime port. Infrastructure
 * may pass an ACP InitializeResponse because it structurally satisfies this
 * interface; the domain itself does not depend on the ACP SDK. */
export interface RuntimeInitializeInfo {
  agentCapabilities?: {
    loadSession?: boolean;
    sessionCapabilities?: {
      resume?: unknown;
      close?: unknown;
      list?: unknown;
    };
  } | null;
}

export interface RuntimeLaunchInput {
  worker: WorkerRecord;
  storeDirectory: string;
  workspacePath: string;
  options: WorkerLaunchOptions;
  /** Explicit per-worker environment. Values may be secret and must never be
   *  written to the journal or launch metadata. */
  env: Record<string, string | undefined>;
}

export interface PreparedLaunch {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  metadata: WorkerLaunchMetadata;
  /** Runtime-specific `_meta` passed to ACP session/new. Must not contain
   *  secret values. */
  sessionMeta?: Record<string, unknown>;
}

export interface WorkerRuntime {
  readonly id: RuntimeId;
  readonly displayName: string;
  readonly envPassthrough: readonly string[];
  normalizeOptions(input: unknown): WorkerLaunchOptions;
  prepareLaunch(input: RuntimeLaunchInput): Promise<PreparedLaunch>;
  readonly configOptionAliases: { model: string[]; mode: string[] };
  inferCapabilities?(init: RuntimeInitializeInfo): Partial<WorkerCapabilities>;
}

export class RuntimeRegistry {
  private readonly runtimes = new Map<RuntimeId, WorkerRuntime>();

  constructor(runtimes: WorkerRuntime[] = []) {
    for (const runtime of runtimes) this.register(runtime);
  }

  register(runtime: WorkerRuntime): void {
    this.runtimes.set(runtime.id, runtime);
  }

  resolve(id: RuntimeId | undefined): WorkerRuntime {
    const runtime = this.runtimes.get(id ?? "claude-code");
    if (!runtime) throw new Error(`unknown worker runtime: ${id ?? "claude-code"}`);
    return runtime;
  }

  ids(): RuntimeId[] {
    return [...this.runtimes.keys()];
  }
}
