import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkerEvent, WorkerManager } from "../../vendor/core.mjs";
import { WorkerViewer, type ViewerTheme } from "../ui/worker-viewer.js";

export function asViewerTheme(theme: unknown): ViewerTheme {
  const themed = theme as {
    fg?: (token: string, text: string) => string;
    bold?: (text: string) => string;
  };
  return {
    fg: (token, text) => {
      try {
        return themed.fg?.(token as never, text) ?? text;
      } catch {
        return text;
      }
    },
    bold: (text) => themed.bold?.(text) ?? text,
  };
}

export async function openWorkerViewer(
  ctx: ExtensionContext,
  manager: WorkerManager,
  workerId: string,
): Promise<void> {
  await ctx.ui.custom<undefined>(
    (tui, theme, keybindings, done) =>
      new WorkerViewer(
        tui,
        asViewerTheme(theme),
        keybindings,
        {
          getWorker: () => manager.getWorker(workerId),
          getEvents: (limit) => manager.workerActivity(workerId, { limit: limit ?? 500 }).events,
          subscribe: (listener) =>
            manager.onEvent((event: WorkerEvent) => {
              if (event.workerId === workerId) listener(event);
            }),
          steer: (value) => manager.steerWorker(workerId, value),
          cancel: () => manager.cancelWorker(workerId),
          respondPermission: (requestId, optionId) =>
            manager.respondPermission(workerId, requestId, optionId),
          cancelPermission: (requestId) => manager.cancelPermission(workerId, requestId),
          respondElicitation: (requestId, response) =>
            manager.respondElicitation(workerId, requestId, response as never),
        },
        done,
      ),
    { overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "70%" } },
  );
}
