# Configuration

## Worker credentials and endpoints

The extension passes through official Claude/Anthropic environment variables; it does not implement a custom auth path. Files are dotenv-style `KEY=value` lines:

1. `~/.pi-supervisor/env`
2. `<project>/.pi-supervisor/env`
3. shell environment (highest precedence)

Values are never printed in notifications, tool details, journal metadata, or probe reports. Common keys include `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, Bedrock/Vertex variables, and standard proxy variables.

`CLAUDE_AGENT_ACP_PROTOCOL` is pinned to `v1` because steering currently depends on the v1 adapter path. `CLAUDE_CONFIG_DIR` is managed per worker when `isolateConfig` or per-worker settings are used.

## Spawn-time options

`worker_spawn` supports `cwd`, `repoRoot`, `workspacePolicy`, `baseRef`, `model`, `mode`, non-secret `settings`, and `runtimeOptions.allowedTools/disallowedTools/maxTurns/isolateConfig`.

`model` is opaque pass-through, not a supervisor-owned catalog. When `ANTHROPIC_BASE_URL` points at CLIProxyAPI's Anthropic-compatible surface, use the public model/alias exposed by CLIProxyAPI—the same identifier language visible to Pi. CLIProxyAPI owns protocol conversion and upstream routing; unlike Antigravity, no Gemini-only intermediate alias or `upstreamModel` layer is needed.

Never use `settings` for keys such as `apiKey`, `token`, `secret`, or `password`; the runtime rejects secret-shaped keys.

## Supervisor controls

- `PI_CLAUDE_MAX_CONCURRENT_WORKERS` (default `2`)
- `PI_CLAUDE_PROGRESS_THROTTLE_MS` (default `90000`)
- `PI_CLAUDE_HEARTBEAT_MS` (default `240000`, `0` disables)

## Langfuse

Optional and disabled by default:

- `PI_CLAUDE_LANGFUSE_ENABLED=true`
- `LANGFUSE_PUBLIC_KEY`
- `LANGFUSE_SECRET_KEY`
- `LANGFUSE_BASE_URL` / `LANGFUSE_HOST`
- `PI_CLAUDE_LANGFUSE_EXPORT_PAYLOADS=false` by default

Export uses OTLP/HTTP `/api/public/otel/v1/traces`, bounded queues, retry backoff, and disk checkpoints under `.pi-supervisor/langfuse-checkpoints.json`.
