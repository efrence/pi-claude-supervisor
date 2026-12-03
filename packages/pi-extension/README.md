# @efrence/pi-claude-supervisor

**Supervise independent Claude Code workers from inside Pi.** This package turns a Pi session into an event-driven supervisor for `claude-agent-acp` workers: spawn, watch, steer, answer permissions, cancel, and inspect bounded worker activity without flooding the supervisor context.

## Install

```bash
pi install npm:@efrence/pi-claude-supervisor
```

Inside Pi:

| Command                     | Purpose                     |
| --------------------------- | --------------------------- |
| `/claude-workers`           | interactive worker roster   |
| `/claude-worker <workerId>` | live worker activity viewer |

`/workers` and `/worker` are short aliases. The bundled skill `supervise-claude-worker` teaches Pi the delegation discipline: self-contained prompts, no sleep-polling, explicit bounded inspection, and event-driven follow-up.

## Configuration

Worker credentials belong in `~/.pi-supervisor/env` or `<project>/.pi-supervisor/env` with mode `0600`, never in prompts, tool arguments, worker settings, git, or logs. `worker_spawn.model` is opaque pass-through to Claude Code; with CLIProxyAPI use the public CLIProxy model/alias.

From a source checkout, build first so `vendor/core.mjs` exists:

```bash
pnpm install
pnpm build
pi install ./packages/pi-extension
```

This package is part of the `pi-claude-supervisor` monorepo. See the repository documentation for architecture, validation status, capability evidence, and security constraints.
