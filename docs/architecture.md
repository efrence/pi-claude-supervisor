# Architecture

## Overview

```mermaid
flowchart TD
    User["User"] <-->|"Pi TUI"| Pi["Pi supervisor"]
    Pi <-->|"worker_* tools / slash commands"| Ext["pi-extension\nsupervisor interface"]
    Ext <-->|"use cases"| App["WorkerManager\napplication service"]
    App <-->|"state and events"| Store["WorkerStore\njournal + snapshot"]
    App <-->|"workspace"| Git["GitWorktreeManager"]
    App <-->|"runtime port"| Claude["ClaudeCodeRuntime"]
    App <-->|"ACP stable v1"| Acp["AcpWorkerClient"]
    Acp <-->|"stdio ndjson"| Adapter["claude-agent-acp"]
    Adapter -->|"Anthropic-compatible API"| Endpoint["Claude / CLIProxyAPI / compatible endpoint"]
```

Pi never connects directly to worker stdio. Connection ownership is unique: `WorkerManager` through `AcpWorkerClient`.

## Spawn flow

1. `worker_spawn` validates interface arguments in Pi.
2. `WorkerManager.spawnWorker` registers the Worker in the journal as `queued` before doing external work.
3. The queue assigns a slot according to `maxConcurrentWorkers`.
4. The workspace is prepared (`existing` or deterministic `git-worktree`).
5. Claude settings/environment are prepared without writing secret values to metadata.
6. `claude-agent-acp` starts as a separate process.
7. `initialize` validates ACP v1 and records capabilities.
8. `session/new` receives cwd, additional directories, and `_meta.claudeCode.options`.
9. Requested mode/model are applied through the ACP control plane before the first prompt. Model is opaque pass-through; mode is validated against the advertised mode catalog.
10. `session/prompt` sends the initial task.
11. ACP updates become bounded journal events.
12. Terminal stop reasons become completed/cancelled/failed worker states.

## Permission/elicitation flow

```mermaid
sequenceDiagram
    participant Claude as claude-agent-acp
    participant Acp as AcpWorkerClient
    participant Mgr as WorkerManager
    participant Store as WorkerStore
    participant Pi as Pi supervisor

    Claude->>Acp: session/request_permission or elicitation/create
    Acp->>Mgr: handler
    Mgr->>Store: acp_request_opened
    Store-->>Pi: local event / compact notification
    Mgr-->>Claude: request remains open
    Pi->>Mgr: worker_respond(workerId,requestId,...)
    Mgr->>Store: acp_request_closed
    Mgr-->>Claude: ACP response
```

If the runtime dies first, the request is invalidated. Stale requests cannot be answered after restart.

## Supervisor interface layering

```text
index.ts
  └─ composition root
supervisor/runtime.ts
  └─ singleton WorkerStore/WorkerManager/LangfuseExporter lifecycle
supervisor/notification-center.ts
  └─ actionable-event policy, throttling, heartbeat, dedupe
supervisor/tools.ts
  └─ worker_* tools as use-case adapters
supervisor/commands.ts + viewer-launcher.ts + ui/
  └─ human interface
```

The extension does not own worker state. It asks core for state and renders or forwards compact results.

## State ownership

| Data                                | Authoritative source                     |
| ----------------------------------- | ---------------------------------------- |
| current operational state           | journal materialization in `WorkerStore` |
| actual execution in this Pi process | in-memory runtime in `WorkerManager`     |
| recoverable local history           | `events.jsonl`                           |
| quick lookup after restart          | `snapshot.json` plus journal replay      |
| Langfuse history                    | external telemetry, never live control   |

After restarting Pi, persisted active workers become `disconnected` because the supervisor cannot know whether external processes continued.

## Context isolation

ACP events go to the local journal/UI without entering model context automatically. The supervisor receives only compact notifications or explicit bounded `worker_activity` results. This is a deliberate context-cost boundary.

## Model and endpoint separation

There are three separate concerns:

1. Pi's own provider/model;
2. Claude Code worker authentication and endpoint, supplied through process environment;
3. CLIProxyAPI upstream routing/protocol conversion.

`worker_spawn.model` is not a supervisor-owned catalog and not an Antigravity-style intermediate alias. It is an opaque identifier passed to Claude Code. When Claude uses CLIProxyAPI's Anthropic-compatible surface, that identifier should be the public CLIProxy model/alias visible to both Pi and Claude.

## Failure expectations

| Failure              | Behavior                                                         |
| -------------------- | ---------------------------------------------------------------- |
| adapter missing      | worker `failed` with startup/initialize error                    |
| incorrect auth       | session creation/prompt fails and worker `failed`                |
| ACP process dies     | active worker `disconnected`, open requests invalidated          |
| stale response       | explicit error                                                   |
| worktree collision   | failure without deleting or reusing                              |
| corrupt journal line | invalid lines counted/omitted, valid history remains recoverable |
| telemetry failure    | queued/retried/dropped telemetry only; worker control unaffected |
