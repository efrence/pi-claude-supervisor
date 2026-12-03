export type RuntimeId = "claude-code";
export type CredentialKind = "api_key" | "auth_token" | "bedrock" | "vertex" | "oauth_cached";

/** User-facing launch options for a Claude Code worker. `env` may carry
 * secrets and is therefore deliberately absent from WorkerLaunchMetadata and
 * the journal. */
export interface WorkerLaunchOptions {
  runtime?: RuntimeId;
  command?: string;
  args?: string[];
  model?: string;
  mode?: string;
  envPassthrough?: string[];
  env?: Record<string, string | undefined>;
  settings?: Record<string, unknown>;
  isolateConfig?: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  additionalDirectories?: string[];
  /** Explicitly opt into Claude's bypassPermissions mode. `mode:
   *  "bypassPermissions"` also counts as an explicit opt-in. */
  allowDangerouslySkipPermissions?: boolean;
}

export interface WorkerLaunchMetadata {
  runtime: RuntimeId;
  command: string;
  args: string[];
  commandResolution: "explicit" | "package" | "path";
  model?: string;
  mode?: string;
  envPassthrough: string[];
  envKeys: string[];
  settingsKeys: string[];
  configDir?: string;
  settingsPath?: string;
  endpointHost?: string;
  credentialKinds: CredentialKind[];
  isolateConfig: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  additionalDirectories?: string[];
}
