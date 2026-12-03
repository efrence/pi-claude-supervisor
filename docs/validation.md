# Validation

## Fast local validation

```bash
pnpm install
pnpm check
pnpm test
pnpm build
pnpm probe:mock
```

Current local suite covers WorkerManager lifecycle/permissions/cancellation/steering/modes/usage, journal replay and bounded updates, Claude runtime env/settings redaction, git worktrees, notification dedupe, roster filtering, content rendering, and probe argument parsing.

## Live probe matrix

Live probes consume model quota. Run incrementally:

```bash
pnpm probe:initialize
pnpm --filter @pi-claude-supervisor/capability-probe exec vp dlx tsx src/cli.ts --live --scenario permissions --store-dir ../../.pi-supervisor --out-dir ../../.pi-supervisor/probe
```

Replace `permissions` with `elicitation`, `steering`, `cancel`, or `all`. Reports are written under `.pi-supervisor/probe/`. Interpret `unknown` as unverified, not as support or failure.

Manual Phase 0 checks still required:

1. cross-process resume codeword recall;
2. concurrent workers in separate processes;
3. behavior with client capabilities `fs:false,terminal:false`;
4. nested subagent permission routing and transcript collapse;
5. token/cost update accuracy;
6. cancellation terminating shell subprocesses/process groups.

## Loading in Pi

The repo contains `.pi/settings.json` pointing at `packages/pi-extension`. Open Pi in the repo, approve trust, then `/reload`. Ask Pi which `worker_*` tools are available, or open `/workers`.
