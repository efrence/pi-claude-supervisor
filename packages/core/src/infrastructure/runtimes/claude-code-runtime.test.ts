import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { WorkerRecord } from "../../domain/worker/types.js";
import { unverifiedCapabilities } from "../../domain/worker/types.js";
import { ClaudeCodeRuntime } from "./claude-code-runtime.js";

let directories: string[] = [];
afterEach(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories = [];
});

function worker(): WorkerRecord {
  const now = new Date().toISOString();
  return {
    workerId: "wrk_test",
    taskId: "task_test",
    prompt: "test",
    workspace: { type: "existing", path: "/tmp" },
    status: "queued",
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    eventSequence: 0,
    pendingRequests: [],
    capabilities: unverifiedCapabilities(),
    launch: {
      runtime: "claude-code",
      command: "claude-agent-acp",
      args: [],
      commandResolution: "path",
      envPassthrough: [],
      envKeys: [],
      settingsKeys: [],
      credentialKinds: [],
      isolateConfig: false,
    },
    artifacts: [],
  };
}

describe("ClaudeCodeRuntime", () => {
  it("prepares isolated settings without journaling secret values", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "claude-runtime-test-"));
    directories.push(directory);
    const runtime = new ClaudeCodeRuntime();
    const prepared = await runtime.prepareLaunch({
      worker: worker(),
      storeDirectory: directory,
      workspacePath: "/tmp",
      options: {
        runtime: "claude-code",
        isolateConfig: true,
        settings: { permissions: { defaultMode: "default" } },
        disallowedTools: ["Agent"],
        maxTurns: 4,
        env: { ANTHROPIC_API_KEY: "test-anthropic-key" },
      },
      env: { ANTHROPIC_API_KEY: "test-anthropic-key" },
    });
    expect(prepared.env.CLAUDE_AGENT_ACP_PROTOCOL).toBe("v1");
    expect(prepared.env.CLAUDE_CONFIG_DIR).toBe(prepared.metadata.configDir);
    expect(prepared.env.ANTHROPIC_API_KEY).toBe("test-anthropic-key");
    expect(JSON.stringify(prepared.metadata)).not.toContain("test-anthropic-key");
    expect(prepared.metadata.credentialKinds).toContain("api_key");
    expect(prepared.metadata.disallowedTools).toEqual(["Agent"]);
    expect(prepared.metadata.maxTurns).toBe(4);
    const settings = await readFile(prepared.metadata.settingsPath!, "utf8");
    expect(settings).toContain("defaultMode");
    expect(((await stat(prepared.metadata.settingsPath!)).mode & 0o777).toString(8)).toBe("600");
    expect(JSON.stringify(prepared.sessionMeta)).not.toContain("test-anthropic-key");
  });

  it("rejects secret-looking settings keys", () => {
    const runtime = new ClaudeCodeRuntime();
    expect(() =>
      runtime.normalizeOptions({ settings: { apiKey: "not-allowed" }, runtime: "claude-code" }),
    ).toThrow(/secret-bearing/);
  });
});
