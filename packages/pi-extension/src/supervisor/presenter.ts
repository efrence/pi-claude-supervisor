import type { WorkerRecord } from "../../vendor/core.mjs";

export function text(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

export function compactWorker(worker: WorkerRecord) {
  return {
    workerId: worker.workerId,
    taskId: worker.taskId,
    title: worker.title,
    status: worker.status,
    runtime: worker.launch.runtime,
    workspace: worker.workspace.path,
    branch: worker.workspace.branch,
    acpSessionId: worker.acpSessionId,
    lastActivityAt: worker.lastActivityAt,
    eventSequence: worker.eventSequence,
    usage: worker.usage,
    pendingRequests: worker.pendingRequests
      .filter((request) => request.state === "open")
      .map((request) => ({
        requestId: request.requestId,
        kind: request.kind,
        summary: request.summary,
        nested: request.nested,
        options: request.options,
      })),
    capabilities: worker.capabilities,
    error: worker.error?.message,
    result: worker.result
      ? {
          stopReason: worker.result.stopReason,
          text: worker.result.text,
          completedAt: worker.result.completedAt,
        }
      : undefined,
  };
}

export function formatWorker(worker: WorkerRecord): string {
  const pending = worker.pendingRequests.filter((request) => request.state === "open");
  return [
    `workerId: ${worker.workerId}`,
    `status: ${worker.status}`,
    `runtime: ${worker.launch.runtime}`,
    worker.title ? `title: ${worker.title}` : undefined,
    `workspace: ${worker.workspace.path}`,
    worker.workspace.branch ? `branch: ${worker.workspace.branch}` : undefined,
    worker.acpSessionId ? `acpSessionId: ${worker.acpSessionId}` : undefined,
    `lastActivityAt: ${worker.lastActivityAt}`,
    pending.length
      ? `pending: ${pending.map((request) => `${request.kind}:${request.requestId}:${request.summary}`).join("; ")}`
      : undefined,
    worker.error ? `error: ${worker.error.message}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
