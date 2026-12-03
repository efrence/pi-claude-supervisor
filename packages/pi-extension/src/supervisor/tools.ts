import { createHash } from "node:crypto";
import path from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { activeWorkerStatuses, type SpawnWorkerInput } from "../../vendor/core.mjs";
import { langfuseConfigFromEnv, workerEnvFileDefaults } from "./environment.js";
import { compactWorker, formatWorker, text } from "./presenter.js";
import type { SupervisorRuntime } from "./runtime.js";

/** Registers Pi tools as thin adapters over core worker use cases. Validation
 * here is interface validation; worker invariants remain in the core. */
export function registerWorkerTools(pi: ExtensionAPI, runtime: SupervisorRuntime): void {
  pi.registerTool(
    defineTool({
      name: "worker_spawn",
      label: "Spawn Claude Worker",
      description:
        "Start or enqueue an independent Claude Code worker through claude-agent-acp. Returns promptly with a stable worker ID; detailed activity never enters supervisor context automatically.",
      promptSnippet: "Delegate implementation work to an independent Claude Code worker",
      promptGuidelines: [
        "Use worker_spawn for independent implementation tasks that benefit from Claude Code.",
        "Write self-contained prompts with acceptance criteria, relevant paths, and constraints.",
        "Prefer workspacePolicy git-worktree when the worker edits a repository.",
        "After a successful spawn, end the turn or do independent work. Never use shell sleep, retry loops, or repeated status checks merely to wait; worker notifications wake the supervisor.",
        "Omit model unless the user asked for one. With CLIProxyAPI, use the public CLIProxy model/alias; model is opaque pass-through, not a supervisor-owned catalog.",
      ],
      parameters: Type.Object({
        prompt: Type.String({ description: "Complete self-contained task prompt for the worker." }),
        title: Type.Optional(Type.String()),
        taskId: Type.Optional(Type.String()),
        parentTaskId: Type.Optional(Type.String()),
        cwd: Type.Optional(Type.String()),
        repoRoot: Type.Optional(Type.String()),
        workspacePolicy: Type.Optional(
          Type.Union([Type.Literal("existing"), Type.Literal("git-worktree")]),
        ),
        baseRef: Type.Optional(Type.String()),
        runtime: Type.Optional(Type.Literal("claude-code")),
        command: Type.Optional(
          Type.String({ description: "Override claude-agent-acp executable. Normally omitted." }),
        ),
        args: Type.Optional(Type.Array(Type.String())),
        model: Type.Optional(
          Type.String({
            description:
              "Opaque model identifier passed through to Claude Code. With CLIProxyAPI this is the public CLIProxy model/alias visible to both Pi and Claude; omit unless requested.",
          }),
        ),
        mode: Type.Optional(
          Type.String({
            description:
              "Permission mode advertised by the session: default, acceptEdits, plan, or bypassPermissions only on explicit user request.",
          }),
        ),
        settings: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description: "Non-secret Claude settings materialized in a per-worker settings file.",
          }),
        ),
        runtimeOptions: Type.Optional(
          Type.Object({
            isolateConfig: Type.Optional(Type.Boolean()),
            allowedTools: Type.Optional(Type.Array(Type.String())),
            disallowedTools: Type.Optional(Type.Array(Type.String())),
            maxTurns: Type.Optional(Type.Number()),
          }),
        ),
      }),
      annotations: { openWorldHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        const runtimeOptions = params.runtimeOptions ?? {};
        const input: SpawnWorkerInput = {
          prompt: params.prompt,
          title: params.title,
          taskId: params.taskId,
          parentTaskId: params.parentTaskId,
          cwd: params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd,
          repoRoot: params.repoRoot ? path.resolve(ctx.cwd, params.repoRoot) : undefined,
          workspacePolicy: params.workspacePolicy,
          baseRef: params.baseRef,
          piSessionId: ctx.sessionManager.getSessionId?.(),
          launch: {
            runtime: params.runtime ?? "claude-code",
            command: params.command,
            args: params.args,
            model: params.model,
            mode: params.mode,
            settings: params.settings as Record<string, unknown> | undefined,
            isolateConfig: runtimeOptions.isolateConfig,
            allowedTools: runtimeOptions.allowedTools,
            disallowedTools: runtimeOptions.disallowedTools,
            maxTurns: runtimeOptions.maxTurns,
            env: workerEnvFileDefaults(ctx),
          },
        };
        const worker = await manager.spawnWorker(input);
        return text(
          `Worker queued or started.\n${formatWorker(worker)}\n\nUse worker_status, worker_result, or bounded worker_activity with this workerId.`,
          compactWorker(worker),
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_set_mode",
      label: "Set Claude Worker Mode",
      description:
        "Change a live worker permission mode over the ACP control plane without queueing behind the current turn. Common Claude values: default, acceptEdits, plan. bypassPermissions must only be used when the user explicitly asks.",
      promptSnippet: "Change a Claude worker permission mode without interrupting it",
      parameters: Type.Object({ worker_id: Type.String(), mode: Type.String() }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        await manager.setSessionMode(params.worker_id, params.mode);
        return text(`Mode change applied to ${params.worker_id}: ${params.mode}.`, {
          workerId: params.worker_id,
          mode: params.mode,
        });
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_list",
      label: "List Claude Workers",
      description:
        "List compact worker states and open pending requests without returning transcripts.",
      promptSnippet: "List compact Claude worker states",
      parameters: Type.Object({ activeOnly: Type.Optional(Type.Boolean()) }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        const workers = manager.listWorkers({ activeOnly: params.activeOnly }).map(compactWorker);
        return text(JSON.stringify(workers, null, 2), { workers });
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_status",
      label: "Claude Worker Status",
      description:
        "Inspect one worker state, capabilities, usage, and pending requests without returning its full transcript.",
      promptSnippet: "Inspect one Claude worker state",
      parameters: Type.Object({ worker_id: Type.String() }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        const worker = manager.getWorker(params.worker_id);
        if (!worker) return text(`Unknown worker: ${params.worker_id}`);
        return text(formatWorker(worker), compactWorker(worker));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_result",
      label: "Claude Worker Result",
      description:
        "Return a worker final outcome and artifact/workspace references. Running workers return state only.",
      promptSnippet: "Retrieve the final outcome of a Claude worker",
      parameters: Type.Object({ worker_id: Type.String() }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        const worker = manager.getWorker(params.worker_id);
        if (!worker) return text(`Unknown worker: ${params.worker_id}`);
        if (activeWorkerStatuses.has(worker.status))
          return text(
            `Worker is still ${worker.status}.\n${formatWorker(worker)}`,
            compactWorker(worker),
          );
        return text(JSON.stringify(compactWorker(worker), null, 2), compactWorker(worker));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_activity",
      label: "Claude Worker Activity",
      description:
        "Retrieve bounded recent local journal events for one worker. This explicitly enters supervisor context; use small limits.",
      promptSnippet: "Read bounded recent activity for a Claude worker",
      parameters: Type.Object({
        worker_id: Type.String(),
        since_sequence: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
        collapse_nested: Type.Optional(
          Type.Boolean({
            description: "Collapse nested subagent transcript updates. Default true.",
          }),
        ),
      }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        const limit = Math.max(1, Math.min(params.limit ?? 20, 100));
        const activity = manager.workerActivity(params.worker_id, {
          sinceSequence: params.since_sequence,
          limit,
          collapseNested: params.collapse_nested ?? true,
        });
        const events = activity.events.slice(-limit);
        return text(
          JSON.stringify(
            {
              workerId: params.worker_id,
              latestSequence: activity.latestSequence,
              collapsedNestedCount: activity.collapsedNestedCount,
              events,
            },
            null,
            2,
          ),
          { workerId: params.worker_id, latestSequence: activity.latestSequence, events },
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_steer",
      label: "Steer Claude Worker",
      description:
        "Send an additional instruction to a running worker using ACP v1 session/prompt steering semantics. It does not guarantee interruption timing.",
      promptSnippet: "Send a steering instruction to a running Claude worker",
      parameters: Type.Object({ worker_id: Type.String(), text: Type.String() }),
      annotations: { openWorldHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        await manager.steerWorker(params.worker_id, params.text);
        return text(`Steering prompt sent to worker ${params.worker_id}.`);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_cancel",
      label: "Cancel Claude Worker",
      description:
        "Cancel the worker current ACP turn. Cancellation does not delete the journal or workspace; background shells are killed best-effort with the adapter process group.",
      promptSnippet: "Cancel a Claude worker turn",
      parameters: Type.Object({ worker_id: Type.String() }),
      annotations: { destructiveHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        await manager.cancelWorker(params.worker_id);
        return text(`Cancellation sent for worker ${params.worker_id}.`);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_respond",
      label: "Respond to Claude Worker Request",
      description:
        "Resolve a specific currently open worker permission or input request. Stale, cancelled, answered, or invalidated requests are rejected.",
      promptSnippet: "Resolve a pending Claude worker permission or input request",
      parameters: Type.Object({
        worker_id: Type.String(),
        request_id: Type.String(),
        permission_option_id: Type.Optional(Type.String()),
        cancel_permission: Type.Optional(Type.Boolean()),
        elicitation_action: Type.Optional(
          Type.Union([Type.Literal("accept"), Type.Literal("decline"), Type.Literal("cancel")]),
        ),
        elicitation_content: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      }),
      annotations: { destructiveHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const manager = await runtime.ensureManager(ctx);
        const worker = manager.getWorker(params.worker_id);
        const request = worker?.pendingRequests.find(
          (item) => item.requestId === params.request_id,
        );
        if (!worker || !request)
          return text(
            `Unknown or stale request ${params.request_id} for worker ${params.worker_id}.`,
          );
        if (request.kind === "permission") {
          if (params.cancel_permission)
            await manager.cancelPermission(params.worker_id, params.request_id);
          else if (params.permission_option_id)
            await manager.respondPermission(
              params.worker_id,
              params.request_id,
              params.permission_option_id,
            );
          else
            return text(
              "permission_option_id or cancel_permission is required for a permission request.",
            );
        } else {
          const action =
            params.elicitation_action ?? (params.elicitation_content ? "accept" : "cancel");
          await manager.respondElicitation(
            params.worker_id,
            params.request_id,
            action === "accept" ? { action, content: params.elicitation_content } : { action },
          );
        }
        return text(`Request ${params.request_id} resolved for worker ${params.worker_id}.`);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "worker_trace",
      label: "Query Claude Worker Trace",
      description:
        "Query Langfuse observations for a worker trace. Returns a bounded summary, never raw payloads. Requires Langfuse export to be enabled.",
      promptSnippet: "Query the Langfuse trace summary for one worker",
      parameters: Type.Object({ workerId: Type.String() }),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        await runtime.ensureManager(ctx);
        const exporter = runtime.exporter;
        const cfg = langfuseConfigFromEnv();
        if (!exporter?.enabled)
          return text(
            "Langfuse export is disabled. Set PI_CLAUDE_LANGFUSE_ENABLED=true plus LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY.",
          );
        try {
          const auth = Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64");
          const traceHex = createHash("sha256")
            .update(`worker:${params.workerId}`)
            .digest("hex")
            .slice(0, 32);
          const end = new Date(Date.now() + 60_000).toISOString();
          const start = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 10_000);
          let response: Response;
          try {
            response = await fetch(
              `${cfg.host}/api/public/v2/observations?fields=core,basic&fromStartTime=${encodeURIComponent(start)}&toStartTime=${encodeURIComponent(end)}&traceId=${traceHex}`,
              {
                headers: { authorization: `Basic ${auth}` },
                signal: controller.signal,
              },
            );
          } finally {
            clearTimeout(timeout);
          }
          if (!response.ok) return text(`Langfuse query failed: HTTP ${response.status}`);
          const payload = (await response.json()) as {
            data?: Array<{
              type?: string;
              name?: string;
              level?: string;
              parentObservationId?: string;
            }>;
          };
          const observations = payload.data ?? [];
          const stats = exporter.stats();
          if (!observations.length)
            return text(
              `No Langfuse observations for ${params.workerId} yet.\nexport queue: ${stats.queued} pending, ${stats.failed} failed.`,
            );
          const errors = observations.filter((o) => o.level === "ERROR").length;
          return text(
            [
              `trace id: ${traceHex}`,
              `observations: ${observations.length} (${errors} errors)`,
              ...observations
                .slice(0, 15)
                .map(
                  (o) =>
                    `  - ${o.type ?? "?"} ${o.name ?? "?"}${o.level === "ERROR" ? " [ERROR]" : ""}`,
                ),
              `export health: ${stats.queued} queued, ${stats.dropped} dropped, ${stats.failed} failed`,
            ].join("\n"),
            { traceId: traceHex, observations: observations.length, errors } as never,
          );
        } catch (error) {
          return text(
            `Langfuse query error: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "langfuse_export_status",
      label: "Langfuse Export Status",
      description: "Report Langfuse exporter health: queue depth, drops, failures, checkpoints.",
      promptSnippet: "Report Langfuse exporter health",
      parameters: Type.Object({}),
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        await runtime.ensureManager(ctx);
        const stats = runtime.exporter?.stats();
        return stats
          ? text(JSON.stringify(stats, null, 2), stats as never)
          : text("Langfuse exporter not initialized.");
      },
    }),
  );
}
