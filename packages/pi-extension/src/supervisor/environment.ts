import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function parseEnvFile(filePath: string): Record<string, string> {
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

/** Credential files are read locally and only passed to child processes. Values
 * are never logged, sent to the supervisor model, or written to the journal. */
export function workerEnvFileDefaults(ctx: ExtensionContext): Record<string, string> {
  const globalFile = parseEnvFile(path.join(os.homedir(), ".pi-supervisor", "env"));
  const projectFile = parseEnvFile(path.join(ctx.cwd, ".pi-supervisor", "env"));
  const merged = { ...globalFile, ...projectFile };
  for (const key of Object.keys(merged)) {
    if (process.env[key] !== undefined) delete merged[key];
  }
  return merged;
}

export function truthy(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "yes";
}

export function langfuseConfigFromEnv() {
  return {
    enabled: truthy(process.env.PI_CLAUDE_LANGFUSE_ENABLED),
    host:
      process.env.LANGFUSE_BASE_URL ?? process.env.LANGFUSE_HOST ?? "https://cloud.langfuse.com",
    publicKey: process.env.LANGFUSE_PUBLIC_KEY ?? "",
    secretKey: process.env.LANGFUSE_SECRET_KEY ?? "",
    exportPayloads: truthy(process.env.PI_CLAUDE_LANGFUSE_EXPORT_PAYLOADS),
  };
}

export function configuredMaxConcurrentWorkers(): number {
  const parsed = Number.parseInt(process.env.PI_CLAUDE_MAX_CONCURRENT_WORKERS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
}
