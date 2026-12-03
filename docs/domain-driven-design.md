# Domain-Driven Design

This project applies DDD pragmatically. The goal is not ceremonial layering; it is to protect three invariants:

1. worker control is a domain/application decision, not an ACP or process detail;
2. ACP, git, stdio, files, and Langfuse are replaceable infrastructure;
3. Pi is a supervisor interface, not the owner of worker state.

## Ubiquitous language

| Term                    | Meaning                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| Supervisor              | The primary agent run by Pi. It delegates and observes but does not run the worker loop.                     |
| Worker                  | An independent unit of work identified by `workerId`, usually bound to one ACP session.                      |
| ACP session             | A protocol session created with `session/new` inside one `claude-agent-acp` process.                         |
| Runtime                 | The live ACP process/client currently controlling a session. It does not automatically survive Pi.           |
| Pending request         | An open permission or elicitation identified by `requestId` and bound to the current runtime.                |
| Steering                | An additional prompt sent to an active session; it is not a guaranteed immediate interrupt.                  |
| Cancellation            | `session/cancel` of the current turn. It does not delete the journal or workspace.                           |
| Journal                 | Append-only operational history and local source of truth.                                                   |
| Reconciliation          | Conservative restart processing that marks unknown execution `disconnected` and invalidates stale requests.  |
| Workspace               | The directory a worker operates in: existing directory or git worktree.                                      |
| Capability              | Runtime behavior marked `supported`, `unsupported`, or `unverified`.                                         |
| CLIProxy model language | The public model/alias names exposed by CLIProxyAPI, shared by Pi and Claude when Claude uses that endpoint. |

## Bounded contexts

### Worker Orchestration

```text
packages/core/src/domain/worker
packages/core/src/application
```

Owns the Worker aggregate, lifecycle states, pending requests, capabilities, outcomes, workspace assignment, spawn/steer/cancel/respond/reconcile use cases, and activity pagination.

It does not spawn processes, serialize ndjson, render Pi UI, or export telemetry.

Important domain files:

- `capabilities.ts` — worker status and capability states;
- `workspace.ts` — workspace policy/value object;
- `launch.ts` — launch options and non-secret launch metadata;
- `requests.ts` — permission/elicitation pending request model;
- `outcome.ts` — result, error, artifact, usage;
- `record.ts` — Worker aggregate root;
- `events.ts` — journal event types and typed event payloads;
- `use-cases.ts` — command/query input shapes;
- `types.ts` — compatibility barrel for the worker domain.

### Runtime Port and Claude Runtime Infrastructure

```text
packages/core/src/domain/runtime
packages/core/src/infrastructure/runtimes
packages/core/src/infrastructure/acp
```

`domain/runtime` is a protocol-neutral port: it defines launch preparation, runtime registration, and capability inference without importing the ACP SDK. `infrastructure/runtimes` implements Claude-specific process/environment/settings preparation. `infrastructure/acp` owns stdio process management, SDK connection construction, request/notification translation, and the deterministic simulator.

The application layer may use ACP request/response types because controlling ACP sessions is its use case, but only `infrastructure/acp` constructs SDK connections or transports.

### Persistence Infrastructure

```text
packages/core/src/infrastructure/persistence
```

Owns append-only JSONL, snapshots, replay, event caps, and the `WorkerStore` repository facade. No other layer writes `events.jsonl` or `snapshot.json`.

### Workspace Infrastructure

```text
packages/core/src/infrastructure/workspace
```

Owns deterministic git worktree creation and collision behavior. It never auto-deletes worktrees.

### Langfuse Telemetry

```text
packages/core/src/infrastructure/langfuse
```

Optional telemetry adapter. It consumes journal events asynchronously and is outside the control path: telemetry failure must never change worker state or block permissions, steering, or cancellation.

### Supervisor Interface

```text
packages/pi-extension/src
```

Composition root and Pi adapters:

- `index.ts` — wiring only;
- `supervisor/runtime.ts` — owns singleton core services for the Pi session;
- `supervisor/notification-center.ts` — event-to-wakeup policy, throttling, dedupe, heartbeat;
- `supervisor/tools.ts` — Pi tool adapters over application use cases;
- `supervisor/commands.ts` — slash-command adapters;
- `supervisor/environment.ts` — local dotenv/config reading;
- `supervisor/presenter.ts` — compact tool-facing representations;
- `supervisor/viewer-launcher.ts` — live viewer adapter;
- `ui/` — rendering components.

The extension never reads the journal directly and never bypasses `WorkerManager` invariants.

### Capability Validation

```text
packages/capability-probe/src
```

- `domain/types.ts` — probe options/report model;
- `application/scenarios.ts` — validation use cases;
- `infrastructure/acp-transport.ts` — live adapter process/session setup;
- `infrastructure/report-writer.ts` — redacted evidence persistence;
- `cli.ts` — interface entrypoint.

## Aggregate and invariants

`WorkerRecord` is the Worker aggregate root. It contains identity, assignment, lifecycle, pending requests, capabilities, outcome, artifacts, usage, and non-secret metadata.

Invariants:

- `workerId` is never reused;
- `eventSequence` is monotonic per worker;
- only open requests belonging to the current live runtime can be resolved;
- terminal workers do not become active again through replay;
- active workers without a live runtime after restart become `disconnected`;
- launch metadata contains no secret values;
- detailed worker activity enters supervisor context only through explicit bounded queries.

## Dependency rules

```text
domain ───────────────┐
                      │
application ──────────┤ uses domain contracts and application use cases
                      │
infrastructure ───────┘ implements technical details coordinated by application

pi-extension ──────── uses the public core API through vendor/core.mjs
capability-probe ──── uses the public core API
```

Rules enforced by organization:

- `domain` does not import `@agentclientprotocol/sdk`, Pi, git, or Langfuse;
- `application` does not construct stdio transports or write journal files directly;
- only `infrastructure/persistence` writes persistence files;
- only `infrastructure/acp` constructs ACP SDK connections;
- Pi UI and notifications stay outside the core;
- telemetry cannot influence worker control flow.

## Anti-overengineering policy

DDD here does not mean dependency-injection frameworks, empty interfaces for every class, distributed event sourcing, sagas, or one file per value object. It means clear ownership of invariants, business language, replaceable infrastructure, and tests that do not require live credentials.
