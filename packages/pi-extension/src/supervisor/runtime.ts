import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  LangfuseExporter,
  WorkerManager,
  WorkerStore,
  type WorkerEvent,
} from "../../vendor/core.mjs";
import { RosterWidget } from "../ui/roster.js";
import { configuredMaxConcurrentWorkers, langfuseConfigFromEnv } from "./environment.js";

/** Owns the singleton application service for this Pi session. This is interface
 * infrastructure: it creates and disposes core services, but worker invariants
 * remain inside the core WorkerManager/WorkerStore. */
export class SupervisorRuntime {
  manager?: WorkerManager;
  store?: WorkerStore;
  init?: Promise<WorkerManager>;
  unsubscribe?: () => void;
  ctx?: ExtensionContext;
  rosterWidget?: RosterWidget;
  exporter?: LangfuseExporter;
  private workerEventHandler: (event: WorkerEvent) => void = () => undefined;

  setWorkerEventHandler(handler: (event: WorkerEvent) => void): void {
    this.workerEventHandler = handler;
  }

  async ensureManager(ctx: ExtensionContext): Promise<WorkerManager> {
    if (this.manager) return this.manager;
    this.init ??= (async () => {
      const directory = path.join(ctx.cwd, ".pi-supervisor");
      const store = new WorkerStore({ directory });
      await store.init();
      const manager = new WorkerManager({
        store,
        maxConcurrentWorkers: configuredMaxConcurrentWorkers(),
      });
      this.store = store;
      this.manager = manager;
      if (!this.exporter) {
        const exporter = new LangfuseExporter({
          store,
          config: langfuseConfigFromEnv(),
          stateDir: directory,
        });
        if (exporter.enabled) exporter.start();
        this.exporter = exporter;
      }
      await manager.reconcile();
      this.unsubscribe = manager.onEvent((event) => this.workerEventHandler(event));
      return manager;
    })();
    return this.init;
  }

  startRoster(ctx: ExtensionContext, manager: WorkerManager): void {
    this.rosterWidget?.dispose();
    this.rosterWidget = new RosterWidget({
      manager,
      sessionId: () => this.ctx?.sessionManager.getSessionId?.(),
      setWidget: (id, lines) => {
        try {
          ctx.ui.setWidget(id, lines);
        } catch {}
      },
    });
  }

  async shutdown(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.rosterWidget?.dispose();
    this.rosterWidget = undefined;
    await this.exporter?.stop().catch(() => {});
    this.exporter = undefined;
    await this.manager?.shutdown();
    this.manager = undefined;
    this.store = undefined;
    this.init = undefined;
    this.ctx = undefined;
  }
}
