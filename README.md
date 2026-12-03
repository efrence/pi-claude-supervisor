# pi-claude-supervisor

**Run a fleet of independent Claude Code workers from inside [Pi](https://github.com/earendil-works/pi).** `@efrence/pi-claude-supervisor` turns your Pi session into a supervisor that delegates implementation work to Claude Code workers (`claude-agent-acp`) over the Agent Client Protocol — then watches them live, answers their permission requests, steers them mid-flight, and wakes itself up the moment any of them needs attention.

You keep talking to Pi. The workers do the long-running work in isolated processes and workspaces. Nothing they do ever floods your supervisor's context — you see exactly what you ask for, when you ask for it.

## What you get

- **Delegate in natural language** — tell Pi what you want built; it spawns workers with self-contained prompts and the right workspace, mode, and model passthrough for each job.
- **A live mission-control TUI** — a persistent roster under your editor, plus an interactive viewer per worker: activity stream, steering composer, cancellation, and one-key permission answers.
- **Real permission control** — workers ask before they act. Approve or decline from the viewer (`p`), or let the supervisor handle it; switch a worker's permission mode mid-flight over the ACP control plane.
- **Event-driven supervision** — the supervisor is woken by infrastructure, not polling: terminal events and permission requests wake it immediately, meaningful progress wakes it throttled, and a heartbeat covers silence. It never sleep-waits on your workers.
- **Crash-resistant operations** — every event lands in a local JSONL journal before anything else. Restart Pi and unknown live execution is conservatively reconciled instead of cluttering your roster.
- **Optional Langfuse tracing** — OTLP export with bounded queues, backoff, disk checkpoints, and redaction. Strictly telemetry: never in the control path.

## Live UI inside Pi

| Command                     | What it does                             |
| --------------------------- | ---------------------------------------- |
| `/claude-workers`           | interactive overlay with the live roster |
| `/claude-worker <workerId>` | opens a worker's activity viewer         |
| `/workers`                  | short alias for `/claude-workers`        |
| `/worker <workerId>`        | short alias for `/claude-worker`         |

`/agy-workers` and `/agy-worker` remain as deprecated compatibility aliases.

A persistent widget under the editor summarizes the roster. In the viewer: steering composer (`s` or `Enter`), cancellation (`x` twice), permission and question actions (`p`), scroll with freeze (`j`/`k`, `g`/`G`), and close (`q`).

## How it works

Five ideas carry the architecture:

1. **Pi is the supervisor.** The primary model lives in Pi and receives only compact notifications or details it explicitly requests.
2. **Claude Code remains the worker runtime.** We do not reimplement its agent loop, tools, permissions, authentication, or model routing.
3. **The local journal is the operational source of truth.** Append-only JSONL per project; Langfuse is history and telemetry, never the live control path.
4. **Detailed activity never enters the supervisor context automatically.** `worker_activity` is explicit, paginated, and bounded.
5. **No hidden mutation of the user environment.** Worker settings are materialized per worker; worktrees are created deterministically and never auto-deleted.

The monorepo is organized with explicit domain-driven design — bounded contexts, aggregates, and layered adapters are documented in [`docs/domain-driven-design.md`](docs/domain-driven-design.md) and [`docs/architecture.md`](docs/architecture.md).

Langfuse export is OTLP/HTTP (`/api/public/otel/v1/traces`), disabled by default, and outside the worker control path. Activation and operational details are in [`docs/configuration.md`](docs/configuration.md).

## Basic supervisor usage

You rarely call anything directly — you talk to Pi, and Pi uses these tools:

| Tool                     | Purpose                                                  |
| ------------------------ | -------------------------------------------------------- |
| `worker_spawn`           | create or enqueue a worker and return `workerId` quickly |
| `worker_list`            | compact roster without transcripts                       |
| `worker_status`          | state, capabilities, and open requests                   |
| `worker_result`          | final result, or state if still active                   |
| `worker_activity`        | bounded local events; enters context only when requested |
| `worker_steer`           | send an additional instruction to the ACP session        |
| `worker_cancel`          | cancel the current turn                                  |
| `worker_respond`         | answer an open permission or elicitation                 |
| `worker_set_mode`        | switch a live worker's permission mode (control plane)   |
| `worker_trace`           | bounded summary of the worker Langfuse trace             |
| `langfuse_export_status` | exporter health: queue, drops, failures, checkpoints     |

A bundled Pi skill (`supervise-claude-worker`) teaches the supervisor the operational discipline out of the box: self-contained prompts, model pass-through, no sleep-polling, steering semantics, and when to use each tool.

## Requirements

- Pi 1.7.x with a configured provider for the supervisor model
- Claude Code authentication available to `claude-agent-acp`
- git (for isolated worktree workspaces)

For development from source: Node.js `>=22.19.0` and pnpm 10.x.

## Load the extension in Pi

```bash
pi install npm:@efrence/pi-claude-supervisor    # from npm — all projects
```

From a source checkout instead:

```bash
pi install ./packages/pi-extension -l    # project-local (this repo, requires trust approval)
pi install ./packages/pi-extension       # global (all projects)
```

The repo `.pi/settings.json` is already wired — open Pi inside the repo, approve trust, and the extension loads on its own. Use `/reload` after code edits. Quick check inside Pi: `> what worker_* tools do you have available?`

Pi also needs its own provider configured for the supervisor model, independent of worker auth — see [`docs/configuration.md`](docs/configuration.md) for endpoint examples.

For local development:

```bash
pnpm install
pnpm ready          # check + tests + build + vendor sync
pnpm probe:mock     # safe simulated probe; no credentials or model quota
```

## Authentication and endpoints

Workers authenticate through official Claude/Anthropic mechanisms — nothing custom:

- Claude Code's existing authenticated configuration;
- `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`;
- supported Bedrock/Vertex environment configuration;
- or an Anthropic-compatible endpoint through `ANTHROPIC_BASE_URL`, including CLIProxyAPI.

For endpoint setups, the extension reads dotenv files so you never export keys per shell:

```bash
# ~/.pi-supervisor/env  (chmod 600, never commit)
ANTHROPIC_API_KEY=<your-api-key>
ANTHROPIC_BASE_URL=<your-anthropic-compatible-endpoint>
```

`<project>/.pi-supervisor/env` overrides per project; shell exports win over files; values are never journaled. Never put tokens in prompts, tool arguments, worker settings, git, or logs. The extension passes values only to worker child processes.

The adapter is exact-pinned to `@agentclientprotocol/claude-agent-acp` `0.113.0`, and the runtime pins `CLAUDE_AGENT_ACP_PROTOCOL=v1` because steering currently depends on the v1 adapter path. Details in [`docs/configuration.md`](docs/configuration.md) and [`docs/security.md`](docs/security.md).

## Worker models: pass-through ids

`worker_spawn.model` is an opaque identifier passed through to Claude Code. It is not a supervisor-owned catalog and there is no Antigravity-style fixed harness label or `upstreamModel` translation layer.

When Claude Code points at CLIProxyAPI's Anthropic-compatible surface, use the public model/alias exposed by CLIProxyAPI — the same identifier language visible to Pi. CLIProxyAPI owns protocol conversion and upstream routing. Omit `model` unless you intentionally want to override the session default.

Behavior for unknown or aliased model names depends on Claude Code and the configured endpoint. Validate your exact CLIProxyAPI alias with the live capability probe before relying on it.

## Known limitations

Verified locally:

- unit/integration coverage for lifecycle, permissions, cancellation, steering, modes, journal replay, worktrees, runtime redaction, notification dedupe, roster filtering, and content rendering;
- a manual Pi smoke session validated the basic spawn/roster/notification flow;
- an unauthenticated initialize probe reached the real adapter and observed ACP protocol `1`, `loadSession`, config options `[model,effort,fast,ultracode,mode]`, and modes `[default,acceptEdits,plan,auto]`.

Still requiring live evidence before relying on it (see [`docs/capability-matrix.md`](docs/capability-matrix.md) and [`docs/validation.md`](docs/validation.md)):

- whether steering interrupts or queues behind generation in progress;
- cancellation reliably terminating nested shell subprocesses in real sessions;
- cross-process resume context continuity;
- nested subagent behavior, terminal support, and usage/cost accuracy;
- CLIProxyAPI model pass-through with your concrete aliases and upstreams.

## Documentation

| Document                                                       | Topic                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------- |
| [`docs/configuration.md`](docs/configuration.md)               | supported configuration, credentials, and endpoint examples   |
| [`docs/architecture.md`](docs/architecture.md)                 | overall architecture and control/data flow                    |
| [`docs/domain-driven-design.md`](docs/domain-driven-design.md) | bounded contexts, aggregates, layers, and ubiquitous language |
| [`docs/security.md`](docs/security.md)                         | secrets, redaction, permissions, workspaces, and risks        |
| [`docs/capability-matrix.md`](docs/capability-matrix.md)       | supported and unverified capabilities, with evidence          |
| [`docs/validation.md`](docs/validation.md)                     | commands, test strategy, and probes                           |

## License

[MIT](LICENSE)
