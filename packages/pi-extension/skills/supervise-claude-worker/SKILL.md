---
name: supervise-claude-worker
description: Coordinate independent Claude Code workers through Pi worker_spawn/worker_status/worker_respond tools. Use when delegating implementation work to Claude while Pi remains the supervising agent.
---

# Supervising Claude Code workers

Pi is the supervisor. Claude Code workers are independent ACP agents; they are not subagents whose transcripts or tool output automatically enter Pi context.

## Delegation pattern

1. Decide whether the work is independent enough to delegate. Good candidates are isolated implementation, migration, test-writing, or investigation tasks with clear acceptance criteria.
2. Spawn with `worker_spawn` using a complete prompt:
   - objective and acceptance criteria;
   - relevant files, commands, and constraints;
   - what not to change;
   - whether tests must be run;
   - whether the worker should stop and ask when requirements are ambiguous.
3. Prefer `workspacePolicy: "git-worktree"` for repository edits. Use `workspacePolicy: "existing"` only when the user explicitly wants edits in the current checkout or the task is read-only.
4. Return control to the user or continue other work. Do not poll in a tight loop. Never run `sleep`, shell loops, or repeated status checks merely to wait for a worker. End the turn after spawning unless there is independent work to do; the extension wakes the supervisor when a terminal event, permission/input request, disconnection, meaningful progress, or heartbeat occurs.

## Status and results

- `worker_list` gives compact state for all workers.
- `worker_status` gives state, runtime capabilities, usage, and open requests for one worker.
- `worker_result` returns the final outcome. If the worker is active, it returns only current state.
- `worker_activity` deliberately imports bounded journal events into supervisor context. Use a small `limit` and increase `since_sequence` incrementally. Nested subagent updates are collapsed by default.
- `/workers` opens the interactive roster; `/worker <workerId>` opens the live viewer in the TUI.

## Permissions and input requests

Permission and elicitation requests are arbitrated by the supervisor. They appear in worker notifications and in `pendingRequests`.

- Use `worker_respond` with the exact `request_id`.
- For permissions, pass one of the advertised `permission_option_id` values or `cancel_permission: true`.
- For elicitations, pass `elicitation_action` and `elicitation_content` when accepting.
- Requests can become stale when the runtime exits or is cancelled. Treat stale/invalidated responses as normal races, not corruption.
- Nested subagent permission requests are marked `nested: true`; do not assume their parent Claude tool-call identity is stable across adapter versions.

## Steering, mode, and cancellation

- `worker_steer` sends an additional ACP `session/prompt` while a worker is active. The adapter currently exposes steering through ACP protocol v1, but interrupt timing is a runtime behavior, not a guarantee.
- `worker_set_mode` changes permission mode over the ACP control plane without waiting behind the current prompt. Prefer the runtime-advertised modes. Start with `default`; use `acceptEdits` only when the user wants edit auto-acceptance and `plan` for read-only planning.
- Use `bypassPermissions` only when the user explicitly asks for bypass behavior. Never select it merely because a worker is slow or permissions are inconvenient.
- `worker_cancel` cancels the current ACP turn. It does not delete the journal or workspace. Process-group shutdown is best-effort protection against orphaned shell commands.

## Models and runtime options

Do not hard-code or invent model identifiers. `model` is an opaque passthrough to Claude Code. When Claude Code uses CLIProxyAPI through an Anthropic-compatible endpoint, use the public model/alias exposed by CLIProxyAPI—the same identifier language Pi sees. Unlike Antigravity, no intermediate harness-specific Gemini alias or upstream-model layer is needed. Omit `model` unless the user asked for one; the live probe should validate pass-through behavior for the installed adapter/CLIProxy combination.

Useful conservative runtime options include:

- `disallowedTools: ["Agent"]` when nested Claude subagents should be prevented;
- `allowedTools` for tightly scoped read-only workers;
- `maxTurns` as a cost/loop guard;
- `isolateConfig: true` when the worker must not mutate or depend on the user's normal Claude config.

Never place API keys or tokens in `settings`, prompts, titles, or tool arguments. Put credentials in `.pi-supervisor/env` or `~/.pi-supervisor/env`; the extension passes them to worker processes without printing or journaling values.

## Operational discipline

- Never sleep-wait on workers. `sleep 30`, `sleep 90`, shell retry loops, and manual polling are supervisory anti-patterns in this system. If no notification has arrived yet, prefer ending the turn quietly over checking repeatedly.

- Treat the local journal as the operational source of truth. Claude transcript files are runtime details.
- If the supervisor restarts, active workers without a live runtime are marked `disconnected`; inspect before retrying or mutating their workspaces.
- Langfuse export is optional and disabled by default. Enable only with explicit user approval because prompts/tool metadata may leave the machine.
