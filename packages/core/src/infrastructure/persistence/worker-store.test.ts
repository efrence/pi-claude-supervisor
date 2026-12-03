import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { WorkerLaunchMetadata } from "../../domain/worker/types.js";
import { WorkerStore } from "./worker-store.js";

const launch: WorkerLaunchMetadata = {
  runtime: "claude-code",
  command: "claude-agent-acp",
  args: [],
  commandResolution: "path",
  envPassthrough: [],
  envKeys: [],
  settingsKeys: [],
  credentialKinds: [],
  isolateConfig: false,
};

let directories: string[] = [];
afterEach(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories = [];
});

async function tempStore() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "claude-worker-store-test-"));
  directories.push(directory);
  const store = new WorkerStore({ directory });
  await store.init();
  return { store, directory };
}

describe("WorkerStore", () => {
  it("replays the append-only journal after restart", async () => {
    const { store, directory } = await tempStore();
    const worker = await store.registerWorker({
      prompt: "test",
      workspace: { type: "existing", path: "/tmp" },
      launch,
    });
    await store.setStatus(worker.workerId, "running", "test");
    await store.close();

    const restored = new WorkerStore({ directory });
    const report = await restored.init();
    expect(report.invalidLines).toBe(0);
    expect(restored.getWorker(worker.workerId)?.status).toBe("running");
    expect(restored.getWorker(worker.workerId)?.eventSequence).toBe(2);
    await restored.close();
  });

  it("writes jsonl before snapshot recovery", async () => {
    const { store, directory } = await tempStore();
    const worker = await store.registerWorker({
      prompt: "test",
      workspace: { type: "existing", path: "/tmp" },
      launch,
    });
    await store.close();
    const raw = await readFile(path.join(directory, "events.jsonl"), "utf8");
    expect(raw.trim().split("\n")).toHaveLength(1);
    expect(raw).toContain(worker.workerId);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(directory, "events.jsonl"))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(directory, "snapshot.json"))).mode & 0o777).toBe(0o600);
  });

  it("bounds large acp update strings before journaling", async () => {
    const { store } = await tempStore();
    const worker = await store.registerWorker({
      prompt: "test",
      workspace: { type: "existing", path: "/tmp" },
      launch,
    });
    await store.appendAcpUpdate(worker.workerId, {
      sessionId: "s",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "x".repeat(40_000) },
      },
    });
    const event = store.getEvents(worker.workerId).find((entry) => entry.type === "acp_update");
    expect(event).toBeDefined();
    expect((event!.data as { truncated?: boolean }).truncated).toBe(true);
    expect(JSON.stringify(event).length).toBeLessThan(25_000);
    await store.close();
  });
});
