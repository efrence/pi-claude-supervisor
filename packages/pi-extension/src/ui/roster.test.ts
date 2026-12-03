import { describe, expect, it } from "vite-plus/test";
import type { WorkerRecord } from "../../vendor/core.mjs";
import { rosterVisibleWorkers } from "./roster.js";

function worker(
  workerId: string,
  status: WorkerRecord["status"],
  piSessionId?: string,
): WorkerRecord {
  const now = new Date().toISOString();
  return {
    workerId,
    taskId: workerId,
    prompt: "prompt",
    workspace: { type: "existing", path: "/tmp" },
    status,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    eventSequence: 0,
    pendingRequests: [],
    capabilities: {} as never,
    launch: { runtime: "claude-code" } as never,
    artifacts: [],
    piSessionId,
  };
}

describe("rosterVisibleWorkers", () => {
  it("keeps active workers but hides terminal workers from other sessions", () => {
    const workers = rosterVisibleWorkers(
      [
        worker("active", "running", "other"),
        worker("mine", "completed", "session"),
        worker("old", "completed", "other"),
      ],
      "session",
    );
    expect(workers.map((item) => item.workerId)).toEqual(["active", "mine"]);
  });
});
