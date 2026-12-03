import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkerManager } from "../../vendor/core.mjs";
import { notificationDedupeKey } from "../notify-dedupe.js";
import { escapeXml } from "./presenter.js";

/** Translates core worker events into compact supervisor wakeups. This module
 * deliberately owns throttling/deduping so tools and the journal stay simple. */
export class NotificationCenter {
  private readonly notified = new Set<string>();
  private readonly progressWakeAt = new Map<string, number>();
  private inactivityTimer?: ReturnType<typeof setInterval>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly getManager: () => WorkerManager | undefined,
    private readonly getCtx: () => ExtensionContext | undefined,
  ) {}

  async notifyImportant(workerId: string, type: string, data: unknown): Promise<void> {
    const ctx = this.getCtx();
    const immediate = [
      "worker_completed",
      "worker_failed",
      "worker_cancelled",
      "acp_request_opened",
      "worker_disconnected",
      "worker_started",
    ];
    if (!ctx || (!immediate.includes(type) && type !== "acp_update")) return;
    if (type === "acp_update") {
      const sessionUpdate =
        typeof data === "object" && data !== null && "update" in data
          ? (data as { update?: { sessionUpdate?: string } }).update?.sessionUpdate
          : undefined;
      if (sessionUpdate !== "plan" && sessionUpdate !== "tool_call") return;
      const throttleMs =
        Number.parseInt(process.env.PI_CLAUDE_PROGRESS_THROTTLE_MS ?? "", 10) || 90_000;
      const lastWake = this.progressWakeAt.get(workerId) ?? 0;
      if (Date.now() - lastWake < throttleMs) return;
      this.progressWakeAt.set(workerId, Date.now());
    }
    const key = notificationDedupeKey(workerId, type, data);
    if (this.notified.has(key)) return;
    this.notified.add(key);
    const worker = this.getManager()?.getWorker(workerId);
    const label = worker?.title ?? worker?.prompt.slice(0, 80) ?? workerId;
    let message: string;
    if (type === "acp_request_opened") {
      const eventRequestId =
        typeof data === "object" && data !== null && "request" in data
          ? (data as { request?: { requestId?: string } }).request?.requestId
          : undefined;
      const request = worker?.pendingRequests.find(
        (item) => item.state === "open" && (!eventRequestId || item.requestId === eventRequestId),
      );
      message = `<worker-notification>\n<type>${request?.kind === "elicitation" ? "input_requested" : "permission_requested"}</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<request_id>${request?.requestId ?? "unknown"}</request_id>\n<next_action>Use worker_status or worker_respond for this specific request.</next_action>\n</worker-notification>`;
      ctx.ui.notify(
        `Claude worker ${label} is waiting: ${request?.summary ?? "request"}`,
        "warning",
      );
    } else if (type === "acp_update") {
      message = `<worker-notification>\n<type>progress</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<next_action>The worker is producing plans or tool calls. Inspect only if useful; otherwise end your turn quietly.</next_action>\n</worker-notification>`;
    } else {
      const status = type.replace("worker_", "");
      message = `<worker-notification>\n<type>${status}</type>\n<worker_id>${workerId}</worker_id>\n<label>${escapeXml(label)}</label>\n<next_action>Use worker_result for the final outcome or worker_activity for bounded details.</next_action>\n</worker-notification>`;
      ctx.ui.notify(
        `Claude worker ${label}: ${status}`,
        type === "worker_failed" || type === "worker_disconnected" ? "error" : "info",
      );
    }
    this.send(message);
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    const raw = Number.parseInt(process.env.PI_CLAUDE_HEARTBEAT_MS ?? "", 10);
    const intervalMs = Number.isFinite(raw) ? raw : 4 * 60 * 1000;
    if (intervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      const manager = this.getManager();
      if (!manager) return;
      const active = manager.listWorkers({ activeOnly: true });
      if (!active.length) return;
      const lines = active
        .map((worker) => {
          const ageMs = Date.now() - Date.parse(worker.lastActivityAt);
          const minutes = Number.isFinite(ageMs) ? Math.max(0, Math.round(ageMs / 60000)) : 0;
          return `<worker id="${worker.workerId}" status="${worker.status}" runtime="${worker.launch.runtime}" minutes_active="${minutes}">${escapeXml((worker.title ?? worker.prompt.slice(0, 80)).trim())}</worker>`;
        })
        .join("\n");
      this.send(
        `<worker-notification>\n<type>heartbeat</type>\n<active_workers>${active.length}</active_workers>\n${lines}\n<next_action>Active workers still running. Act on problems or meaningful progress; otherwise end your turn quietly.</next_action>\n</worker-notification>`,
      );
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  startInactivityMonitor(ctx: ExtensionContext): void {
    if (this.inactivityTimer) return;
    const thresholdMs = 5 * 60 * 1000;
    this.inactivityTimer = setInterval(() => {
      const manager = this.getManager();
      if (!manager) return;
      for (const worker of manager.listWorkers({ activeOnly: true })) {
        const ageMs = Date.now() - Date.parse(worker.lastActivityAt);
        if (!Number.isFinite(ageMs) || ageMs < thresholdMs) continue;
        const key = `inactivity:${worker.workerId}:${worker.lastActivityAt}`;
        if (this.notified.has(key)) continue;
        this.notified.add(key);
        ctx.ui.notify(
          `Claude worker ${worker.title ?? worker.workerId} has been quiet for ${Math.round(ageMs / 60000)}m`,
          "warning",
        );
        this.send(
          `<worker-notification>\n<type>inactivity_suspected</type>\n<worker_id>${worker.workerId}</worker_id>\n<quiet_ms>${ageMs}</quiet_ms>\n<next_action>Use worker_status; quietness is not proof of failure.</next_action>\n</worker-notification>`,
        );
      }
    }, 30_000);
    this.inactivityTimer.unref?.();
  }

  stop(): void {
    if (this.inactivityTimer) clearInterval(this.inactivityTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.inactivityTimer = undefined;
    this.heartbeatTimer = undefined;
  }

  private send(message: string): void {
    try {
      this.pi.sendMessage(
        { customType: "pi-claude-worker-notification", content: message, display: false },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // UI notification remains available in hosts without scheduled custom messages.
    }
  }
}
