export interface ProbeOptions {
  mode: "simulate" | "live";
  scenario: string;
  outDir: string;
  storeDir: string;
  cwd: string;
  command?: string;
  json: boolean;
}

export interface CheckResult {
  name: string;
  status: "pass" | "fail" | "skip" | "unknown";
  detail?: string;
  durationMs?: number;
}

export interface ProbeReport {
  startedAt: string;
  finishedAt: string;
  mode: "simulate" | "live";
  scenario: string;
  adapterCommand?: string;
  initialize?: {
    protocolVersion?: number;
    agentInfo?: unknown;
    capabilities?: unknown;
    authMethods?: unknown;
  };
  session?: {
    sessionId?: string;
    modes?: unknown;
    configOptions?: unknown;
    availableCommands?: unknown;
    models?: unknown;
  };
  checks: CheckResult[];
  errors: Array<{ check: string; message: string }>;
}

export const SCENARIOS = [
  "initialize",
  "permissions",
  "elicitation",
  "steering",
  "cancel",
  "resume",
  "concurrent",
  "restricted-client",
  "all",
] as const;
