import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWorkerCommands } from "./supervisor/commands.js";
import { NotificationCenter } from "./supervisor/notification-center.js";
import { SupervisorRuntime } from "./supervisor/runtime.js";
import { registerWorkerTools } from "./supervisor/tools.js";

/** Composition root for the Pi supervisor interface. Wiring lives here; worker
 * orchestration invariants live in @pi-claude-supervisor/core. */
export default function piClaudeSupervisor(pi: ExtensionAPI): void {
  const runtime = new SupervisorRuntime();
  const notifications = new NotificationCenter(
    pi,
    () => runtime.manager,
    () => runtime.ctx,
  );
  runtime.setWorkerEventHandler((event) => {
    void notifications.notifyImportant(event.workerId, event.type, event.data);
  });

  pi.on("session_start", async (_event, ctx) => {
    runtime.ctx = ctx;
    const manager = await runtime.ensureManager(ctx);
    notifications.startInactivityMonitor(ctx);
    notifications.startHeartbeat();
    runtime.startRoster(ctx, manager);
  });

  pi.on("session_shutdown", async () => {
    notifications.stop();
    await runtime.shutdown();
  });

  registerWorkerTools(pi, runtime);
  registerWorkerCommands(pi, runtime);
}
