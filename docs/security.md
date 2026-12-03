# Security notes

- Pi remains the permission authority. Workers ask through ACP; the supervisor or user answers specific pending requests.
- Secrets are never journaled. Journal metadata contains only env key names, settings key names, endpoint host, and credential kind.
- `.pi-supervisor/env` files must be mode `0600` and must not be committed.
- `.pi-supervisor` is local operational state and may contain prompts and detailed worker activity. The store creates it as mode `0700`; journals, snapshots, probe reports, and telemetry checkpoints are mode `0600`.
- Per-worker Claude settings are materialized under `.pi-supervisor/claude/<workerId>/` with restrictive permissions.
- `bypassPermissions` is dangerous. Use it only when the user explicitly asks for bypass behavior; never as a convenience workaround.
- Cancellation uses `session/cancel` and then process-group termination during disposal. This reduces but cannot eliminate every orphaned grandchild process on every platform.
- Git worktrees are never auto-deleted. Review and remove them explicitly.
- Langfuse export is opt-in telemetry, outside the control path. Payload export is off by default; even when enabled, values are redacted and truncated before export.
- Detailed worker output enters Pi context only when the model explicitly calls bounded `worker_activity` or a user opens the viewer.
