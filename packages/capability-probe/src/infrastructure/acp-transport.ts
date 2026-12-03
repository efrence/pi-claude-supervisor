import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpWorkerClient,
  ClaudeCodeRuntime,
  type WorkerRecord,
  unverifiedCapabilities,
} from "@pi-claude-supervisor/core";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProbeOptions } from "../domain/types.js";

function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(filePath, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

function envFileDefaults(storeDir: string): Record<string, string> {
  const merged = {
    ...parseEnvFile(path.join(os.homedir(), ".pi-supervisor", "env")),
    ...parseEnvFile(path.join(storeDir, "env")),
  };
  for (const key of Object.keys(merged)) if (process.env[key] !== undefined) delete merged[key];
  return merged;
}

function probeWorker(cwd: string): WorkerRecord {
  const now = new Date().toISOString();
  return {
    workerId: `probe_${Date.now().toString(36)}`,
    taskId: `task_probe_${Date.now().toString(36)}`,
    prompt: "capability probe",
    workspace: { type: "existing", path: cwd },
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
      isolateConfig: true,
    },
    artifacts: [],
  };
}

export interface ProbeHooks {
  onUpdate?: (notification: unknown) => void;
  onPermissionRequest?: (params: unknown) => void;
  onElicitationRequest?: (params: unknown) => void;
}

export interface LiveProbeRuntime {
  client: AcpWorkerClient;
  initialize: acp.InitializeResponse;
  createSession(cwd: string): Promise<acp.NewSessionResponse>;
  close(): Promise<void>;
}

export async function createLiveRuntime(
  options: ProbeOptions,
  hooks: ProbeHooks = {},
): Promise<LiveProbeRuntime> {
  const runtime = new ClaudeCodeRuntime();
  const prepared = await runtime.prepareLaunch({
    worker: probeWorker(options.cwd),
    storeDirectory: options.storeDir,
    workspacePath: options.cwd,
    options: {
      runtime: "claude-code",
      command: options.command,
      isolateConfig: true,
      settings: { permissions: { defaultMode: "default" } },
      env: envFileDefaults(options.storeDir),
    },
    env: process.env,
  });
  const client = AcpWorkerClient.connect({
    target: {
      kind: "process",
      command: prepared.command,
      args: prepared.args,
      cwd: options.cwd,
      env: prepared.env,
    },
    handlers: {
      onUpdate: (notification) => hooks.onUpdate?.(notification),
      onPermission: async (params) => {
        hooks.onPermissionRequest?.(params);
        const choices = params.options ?? [];
        const selected = choices.find((option) => /allow/i.test(option.optionId)) ?? choices[0];
        return { outcome: { outcome: "selected", optionId: selected?.optionId ?? "allow" } };
      },
      onElicitation: async (params) => {
        hooks.onElicitationRequest?.(params);
        return { action: "decline" };
      },
    },
    clientName: "pi-claude-capability-probe",
  });
  const initialize = await client.initialize();
  return {
    client,
    initialize,
    createSession: async (cwd: string) =>
      client.newSession({
        cwd,
        mcpServers: [],
        _meta: prepared.sessionMeta,
      } as acp.NewSessionRequest),
    close: () => client.dispose(),
  };
}
