import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type * as acp from "@agentclientprotocol/sdk";
import type {
  WorkerRuntime,
  RuntimeLaunchInput,
  PreparedLaunch,
} from "../../domain/runtime/types.js";
import type {
  CredentialKind,
  WorkerCapabilities,
  WorkerLaunchMetadata,
  WorkerLaunchOptions,
} from "../../domain/worker/types.js";
import { jsonClone, safeUrlHost } from "../../shared/json.js";

const require = createRequire(import.meta.url);

export const defaultClaudeEnvPassthrough = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_EXECUTABLE",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_MODEL_CONFIG",
  "MAX_THINKING_TOKENS",
  "CLAUDE_CODE_THINKING_DISPLAY",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLOUD_ML_REGION",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
] as const;

const baseEnvKeys = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
  "COLORTERM",
  "LANG",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
] as const;

const launchOptionsSchema = z.strictObject({
  runtime: z.literal("claude-code").optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  model: z.string().min(1).optional(),
  mode: z.string().min(1).optional(),
  envPassthrough: z.array(z.string().min(1)).optional(),
  env: z.record(z.string(), z.union([z.string(), z.undefined()])).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  isolateConfig: z.boolean().optional(),
  allowedTools: z.array(z.string().min(1)).optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  maxTurns: z.number().int().positive().optional(),
  additionalDirectories: z.array(z.string().min(1)).optional(),
  allowDangerouslySkipPermissions: z.boolean().optional(),
});

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function truthy(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "yes";
}

function commandFromPath(value: string): { command: string; args: string[]; resolution: "path" } {
  return { command: value, args: [], resolution: "path" };
}

function resolveAdapterCommand(explicit?: string): {
  command: string;
  args: string[];
  resolution: WorkerLaunchMetadata["commandResolution"];
} {
  if (explicit) return { command: explicit, args: [], resolution: "explicit" };
  try {
    const packageJson = require.resolve("@agentclientprotocol/claude-agent-acp/package.json");
    const bin = path.join(path.dirname(packageJson), "dist", "index.js");
    if (existsSync(bin)) {
      return { command: process.execPath, args: [bin], resolution: "package" };
    }
  } catch {
    // Fall through to PATH. The probe reports the resulting spawn error with
    // the command name, which is more actionable than hiding it here.
  }
  return { ...commandFromPath("claude-agent-acp"), resolution: "path" };
}

function copyEnvironment(
  explicitEnv: Record<string, string | undefined>,
  extraPassthrough: readonly string[] = [],
): { env: Record<string, string | undefined>; passthrough: string[] } {
  const env: Record<string, string | undefined> = {};
  for (const key of baseEnvKeys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(process.env)) {
    if ((key.startsWith("LC_") || key.startsWith("XDG_")) && value !== undefined) env[key] = value;
  }
  const passthrough = unique([...defaultClaudeEnvPassthrough, ...extraPassthrough]);
  for (const key of passthrough) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(explicitEnv)) env[key] = value;
  env.CLAUDE_AGENT_ACP_PROTOCOL = "v1";
  return { env, passthrough };
}

function endpointHost(env: Record<string, string | undefined>): string | undefined {
  return safeUrlHost(
    env.ANTHROPIC_BASE_URL ?? env.ANTHROPIC_BEDROCK_BASE_URL ?? env.ANTHROPIC_VERTEX_BASE_URL,
  );
}

function credentialKinds(
  env: Record<string, string | undefined>,
  isolateConfig: boolean,
): CredentialKind[] {
  const kinds = new Set<CredentialKind>();
  if (env.ANTHROPIC_API_KEY) kinds.add("api_key");
  if (env.ANTHROPIC_AUTH_TOKEN) kinds.add("auth_token");
  if (truthy(env.CLAUDE_CODE_USE_BEDROCK)) kinds.add("bedrock");
  if (truthy(env.CLAUDE_CODE_USE_VERTEX)) kinds.add("vertex");
  const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  if (
    kinds.size === 0 &&
    !isolateConfig &&
    (existsSync(configDir) || existsSync(path.join(os.homedir(), ".claude")))
  ) {
    kinds.add("oauth_cached");
  }
  return [...kinds];
}

export function assertNonSecretSettings(settings: Record<string, unknown> | undefined): void {
  if (!settings) return;
  const forbidden = /api[-_]?key|secret|token|password|credential|authorization/i;
  const visit = (value: unknown, pathParts: string[]): string | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    for (const [key, child] of Object.entries(value)) {
      const keyPath = [...pathParts, key].join(".");
      if (forbidden.test(key)) return keyPath;
      const nested = visit(child, [...pathParts, key]);
      if (nested) return nested;
    }
    return undefined;
  };
  const key = visit(settings, []);
  if (key)
    throw new Error(
      `setting ${key} looks secret-bearing; provide credentials through the worker environment instead`,
    );
}

export class ClaudeCodeRuntime implements WorkerRuntime {
  readonly id = "claude-code" as const;
  readonly displayName = "Claude Code";
  readonly envPassthrough = defaultClaudeEnvPassthrough;
  readonly configOptionAliases = { model: ["model"], mode: ["mode"] };

  normalizeOptions(input: unknown): WorkerLaunchOptions {
    if (input === undefined || input === null) return { runtime: "claude-code" };
    const parsed = launchOptionsSchema.safeParse(input);
    if (!parsed.success) {
      throw new Error(`invalid Claude worker launch options: ${parsed.error.issues[0]?.message}`);
    }
    const options = parsed.data as WorkerLaunchOptions;
    assertNonSecretSettings(options.settings);
    if (options.allowedTools?.length && options.disallowedTools?.length) {
      const overlap = options.allowedTools.filter((tool) =>
        options.disallowedTools?.includes(tool),
      );
      if (overlap.length) {
        throw new Error(`tools cannot be both allowed and disallowed: ${overlap.join(", ")}`);
      }
    }
    return { ...jsonClone(options), runtime: "claude-code" };
  }

  async prepareLaunch(input: RuntimeLaunchInput): Promise<PreparedLaunch> {
    const options = this.normalizeOptions(input.options);
    const explicitEnv = { ...input.env, ...options.env };
    const { env, passthrough } = copyEnvironment(explicitEnv, options.envPassthrough);
    const resolved = resolveAdapterCommand(options.command);
    const runtimeDir = path.join(input.storeDirectory, "claude", input.worker.workerId);
    const shouldWriteSettings = Boolean(options.settings && Object.keys(options.settings).length);
    let settingsPath: string | undefined;
    let configDir: string | undefined;

    if (options.isolateConfig || shouldWriteSettings) {
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      await chmod(runtimeDir, 0o700).catch(() => undefined);
    }
    if (options.isolateConfig) {
      configDir = runtimeDir;
      env.CLAUDE_CONFIG_DIR = configDir;
    }
    if (shouldWriteSettings) {
      settingsPath = path.join(runtimeDir, "settings.json");
      await writeFile(settingsPath, `${JSON.stringify(jsonClone(options.settings), null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(settingsPath, 0o600).catch(() => undefined);
    }

    const metadata: WorkerLaunchMetadata = {
      runtime: "claude-code",
      command: resolved.command,
      args: [...resolved.args, ...(options.args ?? [])],
      commandResolution: resolved.resolution,
      model: options.model,
      mode: options.mode,
      envPassthrough: passthrough,
      envKeys: Object.keys(explicitEnv).sort(),
      settingsKeys: Object.keys(options.settings ?? {}).sort(),
      configDir,
      settingsPath,
      endpointHost: endpointHost(env),
      credentialKinds: credentialKinds(env, options.isolateConfig === true),
      isolateConfig: options.isolateConfig === true,
      allowedTools: options.allowedTools ? [...options.allowedTools] : undefined,
      disallowedTools: options.disallowedTools ? [...options.disallowedTools] : undefined,
      maxTurns: options.maxTurns,
      additionalDirectories: options.additionalDirectories?.map((directory) =>
        path.resolve(input.workspacePath, directory),
      ),
    };

    const bypassRequested =
      options.allowDangerouslySkipPermissions === true || options.mode === "bypassPermissions";
    const sdkOptions: Record<string, unknown> = {
      ...(settingsPath ? { settings: settingsPath } : {}),
      ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
      ...(options.disallowedTools ? { disallowedTools: options.disallowedTools } : {}),
      ...(options.maxTurns ? { maxTurns: options.maxTurns } : {}),
      // Bypass is removed unless it was explicitly requested. This keeps the
      // dangerous mode out of the mode catalog instead of relying on the model
      // or the supervisor never selecting it.
      allowDangerouslySkipPermissions: bypassRequested,
    };
    if (metadata.additionalDirectories?.length) {
      sdkOptions.additionalDirectories = metadata.additionalDirectories;
    }

    return {
      command: metadata.command,
      args: metadata.args,
      env,
      metadata,
      sessionMeta: {
        claudeCode: {
          options: sdkOptions,
        },
      },
    };
  }

  inferCapabilities(init: acp.InitializeResponse): Partial<WorkerCapabilities> {
    const session = init.agentCapabilities?.sessionCapabilities;
    return {
      resume: session?.resume ? "supported" : "unsupported",
      close: session?.close ? "supported" : "unsupported",
      load: init.agentCapabilities?.loadSession ? "supported" : "unsupported",
      list: session?.list ? "supported" : "unsupported",
      cancellation: "supported",
      nestedSubagents: "unverified",
      usageReporting: "unverified",
    };
  }
}
