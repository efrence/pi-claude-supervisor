# @efrence/pi-claude-supervisor

Pi extension for supervising independent Claude Code workers over `claude-agent-acp`/ACP.

Features: worker delegation tools, permission/input arbitration, live roster and worker viewer, steering and cancellation, git worktree isolation, journal-first recovery, and optional Langfuse export.

Install from npm:

```bash
pi install npm:@efrence/pi-claude-supervisor
```

From a source checkout, build first so `vendor/core.mjs` exists:

```bash
pnpm install
pnpm build
pi install ./packages/pi-extension
```

Inside Pi use `/workers` and `/worker <workerId>`. The bundled skill `supervise-claude-worker` teaches Pi the operating discipline. Credentials belong in `.pi-supervisor/env` or `~/.pi-supervisor/env`, never in prompts or settings.

This package is part of the `pi-claude-supervisor` monorepo; see the repository README and docs for validation status and security constraints.
