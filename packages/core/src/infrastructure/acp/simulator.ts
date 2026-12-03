import * as acp from "@agentclientprotocol/sdk";

export interface SimulatedAcpScenario {
  promptDelayMs?: number;
  chunks?: string[];
  requestPermission?: boolean;
  requestElicitation?: boolean;
  nestedPermission?: boolean;
  emitUsage?: boolean;
  neverFinish?: boolean;
  failMessage?: string;
}

export interface SimulatedAcpState {
  prompts: Array<{ sessionId: string; text: string }>;
  cancellations: string[];
  permissionRequests: acp.RequestPermissionRequest[];
  elicitationRequests: acp.CreateElicitationRequest[];
  sessions: Map<string, { cwd: string; closed: boolean; resumed: number }>;
  configValues: Array<{ sessionId: string; configId: string; value: unknown }>;
  modeValues: Array<{ sessionId: string; modeId: string }>;
}

export interface SimulatedAcpAgent {
  app: acp.AgentApp;
  state: SimulatedAcpState;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    const aborted = () => {
      clearTimeout(timer);
      reject(new Error("cancelled"));
    };
    if (signal?.aborted) aborted();
    else signal?.addEventListener("abort", aborted, { once: true });
  });
}

const modes = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "acceptEdits", name: "Accept edits" },
    { id: "plan", name: "Plan" },
  ],
};

const configOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-sonnet-4-5",
    options: [
      { value: "default", name: "Default" },
      { value: "claude-sonnet-4-5", name: "Sonnet" },
      { value: "claude-opus-4-5", name: "Opus" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "acceptEdits", name: "Accept edits" },
      { value: "plan", name: "Plan" },
    ],
  },
] satisfies acp.SessionConfigOption[];

export function createSimulatedAcpAgent(scenario: SimulatedAcpScenario = {}): SimulatedAcpAgent {
  const state: SimulatedAcpState = {
    prompts: [],
    cancellations: [],
    permissionRequests: [],
    elicitationRequests: [],
    sessions: new Map(),
    configValues: [],
    modeValues: [],
  };
  const pending = new Map<string, Set<AbortController>>();

  const notify = async (client: acp.AgentContext, sessionId: string, update: acp.SessionUpdate) => {
    await client.notify(acp.methods.client.session.update, { sessionId, update });
  };

  const app = acp
    .agent({ name: "simulated-claude-acp" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: "Simulated Claude ACP", version: "0.1.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        sessionCapabilities: {
          resume: {},
          close: {},
          load: {},
          list: {},
          additionalDirectories: {},
        },
      },
      authMethods: [],
    }))
    .onRequest(acp.methods.agent.session.new, (ctx) => {
      const sessionId = `sim-claude-session-${state.sessions.size + 1}`;
      state.sessions.set(sessionId, { cwd: ctx.params.cwd, closed: false, resumed: 0 });
      return { sessionId, modes, configOptions };
    })
    .onRequest(acp.methods.agent.session.resume, (ctx) => {
      const session = state.sessions.get(ctx.params.sessionId);
      if (!session) throw new Error(`unknown session ${ctx.params.sessionId}`);
      session.resumed += 1;
      return {};
    })
    .onRequest(acp.methods.agent.session.close, (ctx) => {
      const session = state.sessions.get(ctx.params.sessionId);
      if (session) session.closed = true;
      for (const controller of pending.get(ctx.params.sessionId) ?? []) controller.abort();
      return {};
    })
    .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
      state.configValues.push({
        sessionId: ctx.params.sessionId,
        configId: ctx.params.configId,
        value: ctx.params.value,
      });
      return { configOptions };
    })
    .onRequest(acp.methods.agent.session.setMode, (ctx) => {
      state.modeValues.push({ sessionId: ctx.params.sessionId, modeId: ctx.params.modeId });
      return {};
    })
    .onRequest(acp.methods.agent.session.list, () => ({
      sessions: [...state.sessions.entries()].map(([sessionId, session]) => ({
        sessionId,
        cwd: session.cwd,
        title: "Simulated Claude session",
      })),
    }))
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n")
        .trim();
      state.prompts.push({ sessionId: ctx.params.sessionId, text });
      if (scenario.failMessage) throw new Error(scenario.failMessage);

      const controller = new AbortController();
      const controllers = pending.get(ctx.params.sessionId) ?? new Set<AbortController>();
      controllers.add(controller);
      pending.set(ctx.params.sessionId, controllers);
      try {
        const chunks = scenario.chunks ?? ["simulated claude response"];
        for (const chunk of chunks) {
          await sleep(scenario.promptDelayMs ?? 1, controller.signal);
          await notify(ctx.client, ctx.params.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunk },
          });
        }

        if (scenario.emitUsage) {
          await notify(ctx.client, ctx.params.sessionId, {
            sessionUpdate: "usage_update",
            used: 12_000,
            size: 200_000,
            cost: { amount: 0.0123, currency: "USD" },
          } as acp.SessionUpdate);
        }

        if (scenario.requestPermission) {
          const nested = scenario.nestedPermission === true;
          const request: acp.RequestPermissionRequest = {
            sessionId: ctx.params.sessionId,
            toolCall: {
              toolCallId: "sim-tool-1",
              title: nested ? "Nested Write simulated file" : "Write simulated file",
              kind: "edit",
              status: "pending",
              locations: [
                { path: `${state.sessions.get(ctx.params.sessionId)?.cwd ?? ""}/simulated.txt` },
              ],
              _meta: nested ? { claudeCode: { parentToolUseId: "sim-parent-agent" } } : undefined,
            } as acp.RequestPermissionRequest["toolCall"],
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          };
          state.permissionRequests.push(request);
          await notify(ctx.client, ctx.params.sessionId, {
            toolCallId: request.toolCall.toolCallId,
            title: request.toolCall.title,
            kind: "edit",
            status: "pending",
            locations: request.toolCall.locations,
            _meta: nested ? { claudeCode: { parentToolUseId: "sim-parent-agent" } } : undefined,
            sessionUpdate: "tool_call",
          } as acp.SessionUpdate);
          const response = await ctx.client.request(
            acp.methods.client.session.requestPermission,
            request,
          );
          const selected =
            response.outcome.outcome === "selected" ? response.outcome.optionId : "cancelled";
          await notify(ctx.client, ctx.params.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: request.toolCall.toolCallId,
            status: selected === "allow" ? "completed" : "failed",
          });
        }

        if (scenario.requestElicitation) {
          const request: acp.CreateElicitationRequest = {
            mode: "form",
            sessionId: ctx.params.sessionId,
            message: "Provide simulated input",
            schema: {
              type: "object",
              properties: { answer: { type: "string", title: "Answer" } },
            },
          };
          state.elicitationRequests.push(request);
          await ctx.client.request(acp.methods.client.elicitation.create, request);
        }

        if (scenario.neverFinish) await sleep(60_000, controller.signal);
        return { stopReason: controller.signal.aborted ? "cancelled" : "end_turn" };
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.message === "cancelled"))
          return { stopReason: "cancelled" };
        throw error;
      } finally {
        controllers.delete(controller);
      }
    })
    .onNotification(acp.methods.agent.session.cancel, (ctx) => {
      state.cancellations.push(ctx.params.sessionId);
      for (const controller of pending.get(ctx.params.sessionId) ?? []) controller.abort();
    });

  return { app, state };
}
