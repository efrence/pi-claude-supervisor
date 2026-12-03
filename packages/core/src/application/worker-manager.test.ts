import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AcpWorkerClient,
  createSimulatedAcpAgent,
  type SimulatedAcpScenario,
} from "../infrastructure/acp/index.js";
import { WorkerStore } from "../infrastructure/persistence/index.js";
import { WorkerManager, type WorkerClientFactory } from "./worker-manager.js";

let directories: string[] = [];
let stores: WorkerStore[] = [];

afterEach(async () => {
  for (const store of stores) await store.close().catch(() => undefined);
  stores = [];
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories = [];
});

async function setup(scenario: SimulatedAcpScenario, maxConcurrentWorkers = 1) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "claude-worker-manager-test-"));
  directories.push(directory);
  const store = new WorkerStore({ directory });
  stores.push(store);
  await store.init();
  const simulated = createSimulatedAcpAgent(scenario);
  const clientFactory: WorkerClientFactory = (_target, handlers) =>
    AcpWorkerClient.connect({ target: { kind: "agent", agent: simulated.app }, handlers });
  const manager = new WorkerManager({ store, clientFactory, maxConcurrentWorkers });
  return { manager, simulated, directory };
}

async function waitForStatus(manager: WorkerManager, workerId: string, status: string) {
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const worker = manager.getWorker(workerId);
    if (worker?.status === status) return worker;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`worker did not reach ${status}`);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition timed out");
}

describe("WorkerManager", () => {
  it("runs a worker to completion and journals ACP updates", async () => {
    const { manager } = await setup({ chunks: ["hello", " claude"], promptDelayMs: 1 });
    const worker = await manager.spawnWorker({
      prompt: "say hello",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(final.result?.text).toBe("hello claude");
    expect(final.acpSessionId).toBe("sim-claude-session-1");
    expect(
      manager.workerActivity(worker.workerId).events.some((e) => e.type === "acp_update"),
    ).toBe(true);
    await manager.shutdown();
  });

  it("keeps permission requests pending until answered", async () => {
    const { manager, simulated } = await setup({
      requestPermission: true,
      chunks: ["before"],
      promptDelayMs: 1,
    });
    const worker = await manager.spawnWorker({
      prompt: "write",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const waiting = await waitForStatus(manager, worker.workerId, "waiting_permission");
    const pending = waiting.pendingRequests.find((request) => request.state === "open");
    expect(pending?.kind).toBe("permission");
    expect(simulated.state.permissionRequests).toHaveLength(1);
    await manager.respondPermission(worker.workerId, pending!.requestId, "allow");
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(final.pendingRequests[0]?.state).toBe("answered");
    await manager.shutdown();
  });

  it("marks nested permission requests and collapses nested activity by default", async () => {
    const { manager } = await setup({
      requestPermission: true,
      nestedPermission: true,
      chunks: ["nested"],
      promptDelayMs: 1,
    });
    const worker = await manager.spawnWorker({
      prompt: "write",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const waiting = await waitForStatus(manager, worker.workerId, "waiting_permission");
    const pending = waiting.pendingRequests.find((request) => request.state === "open");
    expect(pending?.nested).toBe(true);
    expect(pending?.summary).toContain("nested subagent");
    await manager.respondPermission(worker.workerId, pending!.requestId, "allow");
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.capabilities.nestedSubagents).toBe("supported");
    const activity = manager.workerActivity(worker.workerId);
    expect(activity.collapsedNestedCount).toBeGreaterThan(0);
    const expanded = manager.workerActivity(worker.workerId, { collapseNested: false });
    expect(expanded.events.length).toBeGreaterThan(activity.events.length);
    await manager.shutdown();
  });

  it("cancels a running prompt through session/cancel", async () => {
    const { manager, simulated } = await setup({ neverFinish: true, chunks: [] });
    const worker = await manager.spawnWorker({
      prompt: "long",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    await waitForStatus(manager, worker.workerId, "running");
    await manager.cancelWorker(worker.workerId);
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("cancelled");
    expect(simulated.state.cancellations).toContain("sim-claude-session-1");
    await manager.shutdown();
  });

  it("steers with an additional session/prompt", async () => {
    const { manager, simulated } = await setup({ neverFinish: true, chunks: [] });
    const worker = await manager.spawnWorker({
      prompt: "initial",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    await waitForStatus(manager, worker.workerId, "running");
    await manager.steerWorker(worker.workerId, "adjust course");
    await waitForCondition(() => simulated.state.prompts.length === 2);
    expect(simulated.state.prompts[1]?.text).toBe("adjust course");
    await manager.cancelWorker(worker.workerId);
    await manager.waitForWorker(worker.workerId, 3000);
    await manager.shutdown();
  });

  it("applies mode over session/set_mode and model over config options", async () => {
    const { manager, simulated } = await setup({ chunks: ["done"], promptDelayMs: 1 });
    const worker = await manager.spawnWorker({
      prompt: "configure",
      cwd: "/tmp",
      workspacePolicy: "existing",
      launch: { mode: "acceptEdits", model: "particle-ai/particle-1" },
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.status).toBe("completed");
    expect(simulated.state.modeValues[0]?.modeId).toBe("acceptEdits");
    expect(
      simulated.state.configValues.some(
        (entry) => entry.configId === "model" && entry.value === "particle-ai/particle-1",
      ),
    ).toBe(true);
    await manager.shutdown();
  });

  it("records usage updates in the worker summary", async () => {
    const { manager } = await setup({ chunks: ["done"], emitUsage: true, promptDelayMs: 1 });
    const worker = await manager.spawnWorker({
      prompt: "usage",
      cwd: "/tmp",
      workspacePolicy: "existing",
    });
    const final = await manager.waitForWorker(worker.workerId, 3000);
    expect(final.usage?.contextTokens).toBe(12_000);
    expect(final.usage?.costAmount).toBe(0.0123);
    expect(final.capabilities.usageReporting).toBe("supported");
    await manager.shutdown();
  });
});
