import type { LiveProbeRuntime, ProbeHooks } from "../infrastructure/acp-transport.js";
import type { CheckResult, ProbeReport } from "../domain/types.js";

export interface ProbeCollector {
  updates: unknown[];
  permissions: unknown[];
  elicitations: unknown[];
  hooks: ProbeHooks;
}

export function createProbeCollector(): ProbeCollector {
  const state = {
    updates: [] as unknown[],
    permissions: [] as unknown[],
    elicitations: [] as unknown[],
  } as ProbeCollector;
  state.hooks = {
    onUpdate: (notification) => state.updates.push(notification),
    onPermissionRequest: (params) => state.permissions.push(params),
    onElicitationRequest: (params) => state.elicitations.push(params),
  };
  return state;
}

function check(
  name: string,
  status: CheckResult["status"],
  detail?: string,
  durationMs?: number,
): CheckResult {
  return { name, status, detail, durationMs };
}

async function measure(name: string, fn: () => Promise<CheckResult>): Promise<CheckResult> {
  const started = Date.now();
  try {
    const result = await fn();
    result.durationMs ??= Date.now() - started;
    return result;
  } catch (error) {
    return check(
      name,
      "fail",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
    );
  }
}

function stopReason(result: unknown): string {
  return typeof result === "object" && result !== null && "stopReason" in result
    ? String((result as { stopReason?: unknown }).stopReason)
    : "unknown";
}

export async function runLiveScenario(
  runtime: LiveProbeRuntime,
  report: ProbeReport,
  scenario: string,
  cwd: string,
  state: ProbeCollector,
): Promise<void> {
  const runAll = scenario === "all";
  const include = (name: string) => runAll || scenario === name;

  if (include("initialize")) {
    report.checks.push(
      await measure("initialize-capabilities", async () => {
        const caps = runtime.initialize.agentCapabilities as { loadSession?: boolean } | undefined;
        return check(
          "initialize-capabilities",
          runtime.initialize.protocolVersion ? "pass" : "unknown",
          `protocol=${runtime.initialize.protocolVersion ?? "?"} loadSession=${caps?.loadSession ? "yes" : "no"}`,
        );
      }),
    );
  }

  let session: Awaited<ReturnType<LiveProbeRuntime["createSession"]>> | undefined;
  const ensureSession = async () => {
    session ??= await runtime.createSession(cwd);
    const extra = session as unknown as Record<string, unknown>;
    report.session = {
      sessionId: session.sessionId,
      modes: session.modes,
      configOptions: session.configOptions,
      availableCommands: extra.availableCommands,
      models: extra.models,
    };
    return session;
  };

  if (include("initialize")) {
    report.checks.push(
      await measure("session-new-meta", async () => {
        const created = await ensureSession();
        const configIds = ((created.configOptions ?? []) as Array<{ id?: string }>)
          .map((item) => item.id)
          .filter(Boolean);
        const modeIds = ((created.modes?.availableModes ?? []) as Array<{ id?: string }>)
          .map((item) => item.id)
          .filter(Boolean);
        return check(
          "session-new-meta",
          "pass",
          `configOptions=[${configIds.join(",")}] modes=[${modeIds.join(",")}]`,
        );
      }),
    );
    report.checks.push(
      await measure("simple-prompt", async () => {
        const created = await ensureSession();
        state.updates.length = 0;
        const result = await runtime.client.prompt(
          created.sessionId,
          "Reply with exactly: PROBE_OK",
        );
        const sawText = state.updates.some((update) => JSON.stringify(update).includes("PROBE_OK"));
        return check(
          "simple-prompt",
          stopReason(result) === "end_turn" ? "pass" : "unknown",
          `stopReason=${stopReason(result)} sawExpectedText=${sawText}`,
        );
      }),
    );
  }

  if (include("permissions")) {
    report.checks.push(
      await measure("permission-request-shape", async () => {
        const created = await ensureSession();
        state.permissions.length = 0;
        await runtime.client.prompt(
          created.sessionId,
          `Create a file named probe-permission.txt containing PROBE_PERMISSION in ${cwd}, then stop.`,
        );
        if (!state.permissions.length)
          return check(
            "permission-request-shape",
            "unknown",
            "no client permission request observed",
          );
        const first = state.permissions[0] as { options?: unknown[]; toolCall?: unknown };
        return check(
          "permission-request-shape",
          Array.isArray(first.options) && first.options.length > 0 ? "pass" : "fail",
          `requests=${state.permissions.length} options=${first.options?.length ?? 0} toolCall=${first.toolCall ? "yes" : "no"}`,
        );
      }),
    );
  }

  if (include("elicitation")) {
    report.checks.push(
      await measure("elicitation-forwarding", async () => {
        const created = await ensureSession();
        state.elicitations.length = 0;
        await runtime.client.prompt(
          created.sessionId,
          "If you have a structured user-input/elicitation mechanism, ask one short confirmation question now; otherwise say NO_ELICITATION and stop.",
        );
        return state.elicitations.length
          ? check("elicitation-forwarding", "pass", `requests=${state.elicitations.length}`)
          : check(
              "elicitation-forwarding",
              "unknown",
              "model did not use elicitation; adapter support not disproven",
            );
      }),
    );
  }

  if (include("steering")) {
    report.checks.push(
      await measure("steering-session-prompt", async () => {
        const created = await ensureSession();
        const first = runtime.client.prompt(
          created.sessionId,
          "Start a shell command that sleeps for 20 seconds. Do not do anything else until it finishes.",
        );
        await new Promise((resolve) => setTimeout(resolve, 1500));
        let accepted = false;
        let error: string | undefined;
        try {
          await runtime.client.prompt(
            created.sessionId,
            "Steering probe: stop sleeping as soon as allowed and say STEERED.",
          );
          accepted = true;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        try {
          await runtime.client.cancel(created.sessionId);
        } catch {}
        await Promise.allSettled([first]);
        return check(
          "steering-session-prompt",
          accepted ? "pass" : "unknown",
          accepted
            ? "second session/prompt accepted while first active (interrupt timing not proven)"
            : `rejected: ${error}`,
        );
      }),
    );
    report.checks.push(
      await measure("mode-transport", async () => {
        const created = await ensureSession();
        let setMode: string | undefined;
        let setConfig: string | undefined;
        try {
          await runtime.client.setMode({ sessionId: created.sessionId, modeId: "plan" } as never);
          setMode = "accepted";
        } catch (error) {
          setMode = error instanceof Error ? error.message : String(error);
        }
        try {
          await runtime.client.setConfigOption({
            sessionId: created.sessionId,
            configId: "mode",
            value: "default",
          } as never);
          setConfig = "accepted";
        } catch (error) {
          setConfig = error instanceof Error ? error.message : String(error);
        }
        const pass = setMode === "accepted" || setConfig === "accepted";
        return check(
          "mode-transport",
          pass ? "pass" : "unknown",
          `set_mode=${setMode}; set_config_option(mode)=${setConfig}`,
        );
      }),
    );
  }

  if (include("cancel")) {
    report.checks.push(
      await measure("cancel-during-bash", async () => {
        const created = await ensureSession();
        const promptPromise = runtime.client.prompt(
          created.sessionId,
          "Run a shell sleep for 30 seconds and wait for it.",
        );
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await runtime.client.cancel(created.sessionId);
        const result = await promptPromise;
        return check(
          "cancel-during-bash",
          stopReason(result) === "cancelled" ? "pass" : "fail",
          `stopReason=${stopReason(result)}`,
        );
      }),
    );
  }

  if (include("resume")) {
    report.checks.push(
      await measure("cross-process-resume", async () => {
        const caps = runtime.initialize.agentCapabilities as { loadSession?: boolean } | undefined;
        if (!caps?.loadSession)
          return check("cross-process-resume", "skip", "initialize does not advertise loadSession");
        return check(
          "cross-process-resume",
          "unknown",
          "capability advertised; cross-process codeword validation requires a second adapter process and is not automated yet",
        );
      }),
    );
  }

  if (include("restricted-client")) {
    report.checks.push(
      check(
        "restricted-client",
        "skip",
        "requires a client initialized with fs=false,terminal=false; run manually in the Phase 0 matrix",
      ),
    );
  }
  if (include("concurrent")) {
    report.checks.push(
      check(
        "concurrent",
        "skip",
        "concurrent subprocess matrix is intentionally manual/CI-only because it consumes live model quota",
      ),
    );
  }
}
