# pi-claude-supervisor — Architecture Design & Implementation Plan

**Goal:** Keep everything that `pi-agy-supervisor` does today — Pi as the supervisor, ACP as the only worker protocol, the journal as the source of truth, supervisor-arbitrated permissions, event-driven wakeups, the TUI roster, Langfuse export — and swap the worker runtime from Antigravity (`agy acp`) to **Claude Code**, reached through the ACP adapter **`claude-agent-acp`** (built on the Claude Agent SDK).

**Non-goals:** changing Pi, changing the supervisor tool surface (beyond one optional parameter), or teaching Pi any Claude-specific protocol. Pi keeps speaking ACP and nothing else.

**Status:** design draft. Statements marked **[verify]** are assumptions about `claude-agent-acp` that Phase 0 must confirm against the real adapter before any code depends on them.

---

## 1. Context: what exists today

`pi-agy-supervisor` is a pnpm monorepo with three packages:

| Package | Role |
|---|---|
| `@pi-agy-fusion/core` | Domain (`WorkerRecord`, statuses, capabilities), application (`WorkerManager`), infrastructure (`AcpWorkerClient`, `AcpProcess`, `WorkerStore` journal, `GitWorktreeManager`, Langfuse exporter, ACP simulator) |
| `@efrence/pi-agy-supervisor` (`pi-extension`) | Pi extension: `worker_*` tools, notifications/heartbeat, `/agy-workers` roster, `/agy-worker` viewer, `supervise-agy-worker` skill |
| `@pi-agy-fusion/capability-probe` | Live probe and scenario suite against the real harness |

The key observation from reading the code: **almost all of it is already runtime-agnostic.** `AcpWorkerClient` speaks plain ACP v1 over stdio through `@agentclientprotocol/sdk`. `WorkerStore`, the pending-request flow (`handlePermission` / `handleElicitation` → `worker_respond`), cancellation, steering, the queue and the worktrees never mention Antigravity.

The Antigravity coupling sits in a small number of places:

| Location | agy-specific behaviour |
|---|---|
| `domain/worker/types.ts` → `AgyLaunchOptions`, `defaultAgyEnvPassthrough`, `WorkerLaunchMetadata` | `geminiDir`, `geminiBaseUrl`, `GEMINI_API_KEY`, `hasGeminiApiKey` |
| `application/worker-manager.ts` → `normalizeLaunch` (default command `agy`), `prepareLaunch` (writes `antigravity-cli/settings.json`, injects `--gemini-dir`), `GOOGLE_GEMINI_BASE_URL` mapping | Process construction and per-worker settings isolation |
| `pi-extension/src/index.ts` → `worker_spawn` schema and defaults (`modelProvider: "gemini"`, `geminiDir`, `geminiBaseUrl`), tool descriptions, command names | Supervisor-facing surface |
| `skills/supervise-agy-worker/SKILL.md` | Hard-coded agy model IDs, agy semantics |
| `capability-probe` | agy-specific launch |

So the change is a **runtime port** extracted from those places, plus a Claude implementation of it.

---

## 2. Target architecture

```mermaid
flowchart TD
    User["User"] <-->|"Pi TUI"| Pi["Pi supervisor (any provider)"]
    Pi <-->|"worker_* tools"| Ext["pi-extension"]
    Ext <-->|"use cases"| App["WorkerManager"]
    App <-->|"state + events"| Store["WorkerStore<br/>journal + snapshot"]
    App <-->|"workspace"| Git["GitWorktreeManager"]
    App -->|"resolve runtime"| Reg["RuntimeRegistry"]
    Reg --> RtC["ClaudeCodeRuntime"]
    Reg -.optional.-> RtA["AgyRuntime (legacy)"]
    App <-->|"ACP v1"| Acp["AcpWorkerClient (unchanged)"]
    Acp <-->|"stdio ndjson"| Adapter["claude-agent-acp<br/>(one process per worker)"]
    Adapter <-->|"Agent SDK control protocol"| CC["Claude Code runtime<br/>(bundled by the Agent SDK)"]
    CC -->|"Messages API"| Endpoint["Anthropic API / Bedrock / Vertex / gateway"]
```

### 2.1 Layering principles (unchanged from pi-agy)

1. **Pi is the supervisor and only speaks ACP** through `AcpWorkerClient`. It never touches the Agent SDK.
2. **The journal is the source of truth.** Claude Code keeps its own transcripts too, but those are a runtime detail, not the authority.
3. **Detailed activity stays out of supervisor context** unless it is requested with `worker_activity`.
4. **Worker config never mutates the user's environment.** Isolation goes through per-worker env and, optionally, a per-worker config dir.
5. **Three configuration layers stay separate:** the Pi supervisor provider, the worker runtime (Claude Code auth/endpoint/settings), and non-operational upstream metadata.

### 2.2 New concept: `WorkerRuntime` port

A runtime describes **how to launch an ACP agent process for a worker and how to interpret its runtime-specific knobs**. It holds no state and does no I/O beyond preparing launch files.

```ts
// core/src/domain/runtime/types.ts
export type RuntimeId = "claude-code" | "agy";

export interface RuntimeLaunchInput {
  worker: WorkerRecord;
  storeDirectory: string;               // .pi-agy-fusion (or renamed)
  workspacePath: string;
  options: RuntimeLaunchOptions;        // validated, non-secret
  env: Record<string, string | undefined>; // secret-bearing, never journaled
}

export interface PreparedLaunch {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  metadata: WorkerLaunchMetadata;       // journal-safe summary
}

export interface WorkerRuntime {
  readonly id: RuntimeId;
  readonly displayName: string;
  /** Keys copied from process.env into the child even if not explicitly set. */
  readonly envPassthrough: readonly string[];
  /** Validate and normalise per-runtime options; reject secret-looking keys. */
  normalizeOptions(input: unknown): RuntimeLaunchOptions;
  /** Build command/args/env; may write isolated settings files (mode 0600). */
  prepareLaunch(input: RuntimeLaunchInput): Promise<PreparedLaunch>;
  /** Map the runtime's advertised config options to the canonical categories. */
  configOptionAliases: { model: string[]; mode: string[] };
  /** Optional post-initialize hook, e.g. extra capability inference. */
  inferCapabilities?(init: acp.InitializeResponse): Partial<WorkerCapabilities>;
}
```

`WorkerManager` takes a `RuntimeRegistry` in its constructor and resolves `worker.launch.runtime` at spawn time. Everything after `client.initialize()` stays as it is today.

### 2.3 `ClaudeCodeRuntime`

**Process.** One `claude-agent-acp` process per worker. The design is process-per-worker, the same as today, so crash isolation and the `runtimeId` invariants still hold.

- **Command resolution order:**
  1. explicit `command` in the spawn options;
  2. the `bin` of the `@agentclientprotocol/claude-agent-acp` package installed as a dependency of the extension, resolved via `require.resolve` → absolute path, run with the current `node`;
  3. `claude-agent-acp` on `PATH`.

  Never use `npx` at runtime, because of latency, network access and an unpinned version.
- **Protocol pinning:** set `CLAUDE_AGENT_ACP_PROTOCOL=v1` in the child env so the adapter only negotiates stable ACP v1, which is what `AcpWorkerClient.initialize()` requires. **[verify]** the variable name and its semantics in the pinned adapter version.

**Environment passthrough** (copied only when present, never journaled):

```
ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL,
ANTHROPIC_MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL,
ANTHROPIC_DEFAULT_HAIKU_MODEL, CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX,
AWS_REGION, AWS_PROFILE, CLOUD_ML_REGION, ANTHROPIC_VERTEX_PROJECT_ID,
HTTPS_PROXY, NO_PROXY, CLAUDE_CONFIG_DIR
```

The existing env-file mechanism (`~/.pi-agy-fusion/env`, project `.pi-agy-fusion/env`) keeps working unchanged. Only the list of keys it is expected to carry changes.

**Settings isolation** (the equivalent of `--gemini-dir`):

| Option | Effect |
|---|---|
| `settings` (object) | Written to `<store>/claude/<workerId>/settings.json` (0600). Applied with the runtime's mechanism for extra settings. **[verify]** whether the adapter accepts a settings path, or whether it must be expressed as `CLAUDE_CONFIG_DIR=<store>/claude/<workerId>` holding `settings.json`. |
| `isolateConfig: true` | Sets `CLAUDE_CONFIG_DIR` to the per-worker directory, so the worker does not read or write the user's `~/.claude`. Auth then has to come from env (API key or token), because the cached login lives in the user's config dir. |
| default | Worker uses the user's normal Claude Code config and the project's `.claude/settings.json` inside the worktree. |

The existing `assertNonSecretSettings` guard is reused as-is.

**Config options.** Claude permission modes are expected to be advertised as an ACP mode / config option, with values such as `default`, `acceptEdits`, `plan` and `bypassPermissions`. Models are expected to be advertised as a `model` config option. **[verify]** the exact option ids and values. `configOptionAliases` maps them to the canonical `model` / `mode` categories so that `applySessionConfigOption`, `worker_set_mode` and validation keep working unchanged. If the adapter exposes modes through `session/set_mode` rather than `session/set_config_option`, add a `setMode` branch in `WorkerManager.setSessionMode` behind a capability check.

**Client capabilities.** Today the client declares `fs: false` and `terminal: false`. The worker must then use Claude Code's own built-in file and Bash tools inside its worktree, which is what we want: the supervisor should not proxy file I/O. **[verify]** that `claude-agent-acp` works fully with no client fs/terminal capabilities. If it insists on client terminals, implement a minimal `terminal/*` handler in `AcpWorkerClient` that spawns inside the worker's workspace. That handler is a contained addition.

**Capability inference.** `capabilitiesFromInitialize` already reads `resume` / `close` / `list` / `loadSession`. The Claude adapter advertises more of these than agy did, including resume with replay and fork. Mark them `supported` only after the Phase 0 probe proves context continuity, keeping the existing rule that the capability matrix records evidence, not promises.

### 2.4 Data model changes

```ts
// replaces AgyLaunchOptions
export interface WorkerLaunchOptions {
  runtime: RuntimeId;                  // default "claude-code"
  command?: string;
  args?: string[];
  model?: string;
  mode?: string;
  envPassthrough?: string[];
  env?: Record<string, string | undefined>;   // never journaled
  settings?: Record<string, unknown>;         // non-secret only
  upstream?: UpstreamModelMetadata;
  runtimeOptions?: ClaudeRuntimeOptions | AgyRuntimeOptions;
}

export interface ClaudeRuntimeOptions {
  isolateConfig?: boolean;
  allowedTools?: string[];       // [verify] adapter support
  disallowedTools?: string[];    // e.g. ["Agent"] to forbid nested subagents
  maxTurns?: number;             // [verify]
}
```

`WorkerLaunchMetadata` replaces `geminiDir`, `geminiBaseUrlHost` and `hasGeminiApiKey` with runtime-neutral fields: `runtime`, `configDir?`, `endpointHost?` and `credentialKinds: ("api_key" | "auth_token" | "bedrock" | "vertex" | "oauth_cached")[]`. These are booleans and kinds only, never values.

**Journal compatibility.** Existing `events.jsonl` entries without `runtime` are materialised as `runtime: "agy"`. No migration rewrite is needed, because the reducer defaults on read.

### 2.5 Flows that change and flows that don't

| Flow | Change |
|---|---|
| Spawn (queue → workspace → launch → initialize → session/new → config → prompt) | Only step "launch" delegates to `runtime.prepareLaunch` |
| Permission / elicitation → `worker_respond` | None. Claude's `canUseTool` surfaces through the adapter as ACP `session/request_permission`. **[verify]** whether `AskUserQuestion` maps to `elicitation/create`; if it does not, the request will arrive as a permission or a plain message and the skill must say so |
| `worker_set_mode` | None, except for the possible `set_mode` branch above |
| `worker_steer` | None in code. Semantics to be verified: the adapter documents steering as v1-only. **[verify]** whether a mid-turn `session/prompt` is queued, rejected or interrupts |
| `worker_cancel` | None (`session/cancel`). Note: Claude Code background shell commands may outlive a cancel; `dispose()` already SIGTERM/SIGKILLs the adapter process |
| Crash / restart → `disconnected` | None. Optional Phase 6: real resume using `session/resume`, gated on the probe proving continuity |
| Notifications, heartbeat, roster, viewer | None (rendering of new update kinds, see §2.6) |
| Langfuse export | Map Claude-specific update kinds; add token usage if the adapter emits it **[verify]** |

### 2.6 Claude-specific behaviours to design for

1. **Nested subagents.** A Claude worker can spawn its own subagents with the `Agent`/`Task` tool. The adapter streams nested subagent transcripts as ACP tool calls. Two consequences:
   - permission requests can originate from a nested subagent. They still arrive on the worker's ACP connection, so the flow works, but the summary must show the origin if the adapter exposes it;
   - journal volume can grow quickly. The `WorkerStore` `acp_update` events need a per-worker size cap and summarisation for nested transcripts, and `worker_activity` should collapse them by default.

   Default policy: allow nested subagents, and expose `disallowedTools: ["Agent"]` for strict tasks.
2. **Project config inside the worktree.** The worker loads the repo's `CLAUDE.md`, `.claude/settings.json`, hooks and MCP servers from its worktree. That is desirable, because the worker behaves like the user's Claude Code, but it means **project hooks run inside workers**. Document this in `docs/security.md`.
3. **Two layers of permission policy.** Claude's own allow/deny rules in settings decide first. Only calls that resolve to "ask" reach the supervisor. This is a feature: cheap deterministic rules stay in settings, and judgment calls go to Pi.
4. **Worktrees.** Keep `GitWorktreeManager` as the only owner of worktrees. Do not use Claude Code's own worktree feature inside workers, so that no two systems manage branches.
5. **Cost.** Claude workers are more expensive than the free/cheap agy aliases. Add `PI_CLAUDE_MAX_CONCURRENT_WORKERS` (default 2) and surface per-worker token/cost totals in the roster when they are available.

---

## 3. Dependencies

| Dependency | Where | Why | Pinning |
|---|---|---|---|
| `@agentclientprotocol/claude-agent-acp` | `pi-extension` (runtime dep) | The ACP server for Claude Code | Exact version; bump deliberately after re-running the probe |
| `@anthropic-ai/claude-agent-sdk` | transitive via adapter | Ships the Claude Code runtime the adapter drives | Locked by the adapter; record the resolved version in the capability matrix |
| `@agentclientprotocol/sdk` | `core` (existing, 2.12.0) | Client side of ACP | Verify compatibility with the adapter's protocol version |
| Claude Code CLI (`claude`) | optional, user machine | Only if the user wants workers to reuse an interactive login/config | Not required |

Node requirement stays at ≥ 22.19.

---

## 4. Supervisor surface changes

Tool names, the tool count and the tool semantics are unchanged. Changes are limited to:

- `worker_spawn`
  - **new** optional `runtime: "claude-code" | "agy"` (default from `PI_SUPERVISOR_DEFAULT_RUNTIME`, else `claude-code`);
  - `model`: description becomes runtime-neutral ("must be a value the runtime advertises; see the `acp_session_started` event");
  - `geminiDir` / `geminiBaseUrl` move under `runtimeOptions` for `agy`; `isolateConfig`, `disallowedTools` and `allowedTools` are added for `claude-code`;
  - the `modelProvider: "gemini"` default is applied only by `AgyRuntime`.
- `worker_set_mode`: description lists the Claude mode values once they are verified.
- Commands: add `/workers` and `/worker <id>`. Keep `/agy-workers` and `/agy-worker` as aliases.
- Notifications: unchanged format; add `<runtime>` to the worker line.

**Skill:** a new `supervise-claude-worker/SKILL.md` that replaces the agy-specific parts:
- no hard-coded model list ("omit `model` unless the user asked; valid values are advertised per session");
- mode guidance: `acceptEdits` for trusted autonomous tasks, `plan` for read-only investigation, and never `bypassPermissions` unless the user explicitly asks;
- nested subagents and `disallowedTools`;
- steering semantics as verified in Phase 0;
- the unchanged rules: self-contained prompts, never sleep-poll, answer permissions promptly and conservatively.

---

## 5. Implementation plan

Each phase ends green (`pnpm test`, `pnpm check`) and is independently mergeable.

### Phase 0 — Spike & capability matrix (1–2 days)
**Goal:** replace every **[verify]** in this document with evidence.

- Add `@agentclientprotocol/claude-agent-acp` to `capability-probe` and add a `--runtime claude-code` launch path. This is a launch override only; no core changes yet.
- Run the existing scenario suite against it:
  initialize (protocol version, agent capabilities); `session/new` (advertised `configOptions` / `modes`, exact ids and values); simple prompt; permission request on `Write`/`Edit`/`Bash`; elicitation (`AskUserQuestion`); mid-turn steer (queued, rejected or interrupting); `session/cancel` (including a running Bash); cross-process `session/resume` with the codeword test; two concurrent workers; behaviour with `fs:false, terminal:false`; nested subagent permission routing; usage/cost updates.
- Output: `docs/capability-matrix-claude.md`, in the same format as the agy matrix, with live evidence only.

**Exit criteria:** permissions and elicitation proven end to end; a decision recorded for steering, client terminal support and mode transport.

### Phase 1 — Extract the runtime port, no behaviour change (2 days)
- Add `domain/runtime/types.ts` and `infrastructure/runtimes/agy-runtime.ts`. Move `normalizeLaunch` / `prepareLaunch` / the agy env passthrough / the gemini settings writing into `AgyRuntime`.
- Add `RuntimeRegistry` and inject it into `WorkerManager`.
- Rename `AgyLaunchOptions` → `WorkerLaunchOptions` with `runtime` (default `"agy"` for now). Default the journal reducer to `runtime: "agy"`.
- Tests: all existing tests pass unmodified, apart from type renames. Add registry and normalisation unit tests.

### Phase 2 — `ClaudeCodeRuntime` (2–3 days)
- `infrastructure/runtimes/claude-code-runtime.ts`: command resolution, env passthrough, protocol pinning, settings and `CLAUDE_CONFIG_DIR` isolation, `configOptionAliases`, secret guard, journal-safe metadata (`credentialKinds`, `endpointHost`).
- Mode transport branch (`set_config_option` vs `set_mode`) behind a capability check, if Phase 0 requires it.
- Minimal client `terminal/*` handler, only if Phase 0 shows it is needed.
- Extend `simulator.ts` with a "claude-like" profile that advertises the verified config options, emits nested tool-call updates and raises permission requests from a nested context.
- Tests: unit tests for launch preparation (no secrets in metadata, 0600 files, isolation paths); `WorkerManager` integration tests against the simulator profile.

### Phase 3 — Extension surface (1–2 days)
- `worker_spawn` schema: `runtime`, `runtimeOptions`, runtime-neutral descriptions, default runtime switch (now `claude-code`).
- Env-file loader: document the Claude keys. Rename the store directory to `.pi-supervisor/`, with a read-fallback to `.pi-agy-fusion/`.
- `/workers`, `/worker` commands plus the aliases; `<runtime>` in notifications and roster rows; collapse nested-subagent activity in the viewer.
- New skill `supervise-claude-worker`; keep the agy skill and load it only when the agy runtime is used.

### Phase 4 — Journal & observability hardening (1–2 days)
- Per-worker cap on `acp_update` volume, with summarisation of nested transcripts; `worker_activity` gets a `collapseNested` default of `true`.
- Langfuse exporter: map Claude update kinds (nested tool calls as child spans) and token usage if emitted; extend redaction rules for Anthropic credential shapes (`sk-ant-…`).
- Roster: per-worker token/cost totals when available.

### Phase 5 — Live validation & docs (1–2 days)
- Re-run the Phase 0 suite through the full extension path (Pi → tools → WorkerManager → adapter).
- End-to-end scenarios: (a) two parallel workers on separate worktrees fixing independent tests; (b) a worker blocked on a permission that the supervisor approves; (c) `worker_set_mode` to `acceptEdits` mid-task; (d) cancel during a long Bash; (e) Pi restart → `disconnected` reconciliation.
- Update `README.md`, `architecture.md`, `configuration.md`, `security.md` (project hooks run in workers, `bypassPermissions` policy, config isolation), `troubleshooting.md`.
- Publish as `@efrence/pi-claude-supervisor`, or as a new major of the existing package with the runtime switch.

### Phase 6 — Optional: real resume (2 days, gated)
Only if Phase 0 proves context continuity across processes:
- persist the Claude session id per worker (it is already in the journal as `acpSessionId`);
- add `worker_resume(workerId)`: start a new adapter process, call `session/resume`, mark the worker `running` under a new `runtimeId`; old pending requests stay invalidated (the existing invariant);
- extend the skill.

**Total estimate:** about 9–13 working days for Phases 0–5.

---

## 6. Testing strategy

| Layer | What | How |
|---|---|---|
| Unit | Runtime launch preparation, option normalisation, secret guard, config-option alias mapping | Vitest, no processes |
| Integration | `WorkerManager` lifecycle, pending requests, steering, cancel, queue, crash → `disconnected` | ACP simulator with the claude-like profile |
| Contract | The adapter's advertised capabilities still match the matrix | `capability-probe` run in CI behind an env flag (needs credentials); fails on drift |
| Live E2E | The five Phase 5 scenarios | Manual / nightly, with an API key and a cheap model |

Pin the adapter version and treat every bump as "re-run contract plus live E2E before merge".

---

## 7. Risks & mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Adapter behaviour differs from assumptions (modes, steering, elicitation, client caps) | Design rework in Phase 2 | Phase 0 is mandatory and blocking; every assumption is marked **[verify]** |
| Adapter or SDK version drift | Silent behaviour changes | Exact pins, a contract probe in CI, capability matrix per version |
| Journal bloat from nested subagents | Disk, slow replay, noisy activity | Caps, summarisation, collapsed activity by default |
| Supervisor rubber-stamping permissions | Unsafe actions in the user's repo | Claude settings deny-rules as the first layer; the skill's conservative policy; `bypassPermissions` only on explicit user request; all decisions journaled |
| Prompt injection from repo content reaching the supervisor via permission summaries | Supervisor manipulated into approving | Treat worker-provided text as data in notifications (already wrapped in `<worker-notification>`); show tool name and arguments, not free text, in summaries |
| Project hooks/MCP servers executing inside workers | Unexpected side effects | Document it; offer `isolateConfig` plus explicit settings for untrusted repos |
| Cost of parallel Claude workers | Budget overrun | A lower default concurrency, per-worker usage in the roster, optional `maxTurns` |
| Background shell processes surviving cancel | Orphaned processes | Kill the process group on `dispose()`; spawn the adapter with `detached: true` and kill `-pid` |

---

## 8. Open decisions

1. **Package strategy:** a fork as `pi-claude-supervisor`, or one package with pluggable runtimes? *Recommendation:* one codebase with the runtime port (this design) and a default of `claude-code`. The agy runtime stays available at near-zero maintenance cost, and mixed fleets (Claude for hard tasks, agy for cheap ones) come for free.
2. **Default permission mode for new workers:** `default` (every non-allowed call asks the supervisor) or `acceptEdits`? *Recommendation:* `default`, with the skill steering the supervisor to `acceptEdits` for trusted, well-scoped tasks.
3. **Nested subagents:** allowed by default or disabled? *Recommendation:* allowed, with collapsed activity; disable per spawn via `disallowedTools`.
4. **Store directory rename** (`.pi-agy-fusion` → `.pi-supervisor`): do it in Phase 3 with a read-fallback, or defer.
