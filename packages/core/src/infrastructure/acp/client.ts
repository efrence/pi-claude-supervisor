import * as acp from "@agentclientprotocol/sdk";
import { AcpProcess, type AcpProcessExit } from "./process.js";

export interface AcpClientHandlers {
  onUpdate?: (notification: acp.SessionNotification) => void;
  onPermission?: (request: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;
  onElicitation?: (request: acp.CreateElicitationRequest) => Promise<acp.CreateElicitationResponse>;
  onClosed?: () => void;
}

export type AcpClientTarget =
  | {
      kind: "process";
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string | undefined>;
    }
  | { kind: "agent"; agent: acp.AgentApp };

export interface AcpWorkerClientOptions {
  target: AcpClientTarget;
  handlers?: AcpClientHandlers;
  clientName?: string;
  clientVersion?: string;
  clientCapabilities?: acp.ClientCapabilities;
  initializeTimeoutMs?: number;
}

export function defaultClientCapabilities(): acp.ClientCapabilities {
  return {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    auth: { terminal: false },
    elicitation: { form: {} },
    plan: {},
    session: { notices: {} },
  };
}

export class AcpWorkerClient {
  readonly agentInfo?: acp.Implementation | null;
  private readonly connection: acp.ClientConnection;
  private readonly process?: AcpProcess;
  private readonly cx: acp.ClientContext;
  private initializeResponseValue?: acp.InitializeResponse;

  private constructor(connection: acp.ClientConnection, process?: AcpProcess) {
    this.connection = connection;
    this.process = process;
    this.cx = connection.agent;
  }

  static connect(options: AcpWorkerClientOptions): AcpWorkerClient {
    const handlers = options.handlers ?? {};
    const app = acp
      .client({ name: options.clientName ?? "pi-claude-supervisor" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        if (handlers.onPermission) return handlers.onPermission(ctx.params);
        return { outcome: { outcome: "cancelled" } };
      })
      .onRequest(acp.methods.client.elicitation.create, async (ctx) => {
        if (handlers.onElicitation) return handlers.onElicitation(ctx.params);
        return { action: "cancel" };
      })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        handlers.onUpdate?.(ctx.params);
      });

    let process: AcpProcess | undefined;
    let connection: acp.ClientConnection;
    if (options.target.kind === "agent") {
      connection = app.connect(options.target.agent);
    } else {
      process = AcpProcess.spawn({
        command: options.target.command,
        args: options.target.args,
        cwd: options.target.cwd,
        env: options.target.env,
      });
      connection = app.connect(process.stream);
    }

    void connection.closed.then(() => handlers.onClosed?.());
    return new AcpWorkerClient(connection, process);
  }

  get initializeResponse(): acp.InitializeResponse | undefined {
    return this.initializeResponseValue;
  }

  get closed(): Promise<void> {
    return this.connection.closed;
  }

  get processExit(): Promise<AcpProcessExit> | undefined {
    return this.process?.exit;
  }

  get stderr(): { text: string; truncated: boolean } | undefined {
    return this.process?.stderr;
  }

  async initialize(
    options: {
      timeoutMs?: number;
      capabilities?: acp.ClientCapabilities;
      clientName?: string;
      clientVersion?: string;
    } = {},
  ): Promise<acp.InitializeResponse> {
    const response = await this.requestWithTimeout(
      acp.methods.agent.initialize,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: {
          name: options.clientName ?? "pi-claude-supervisor",
          version: options.clientVersion ?? "0.1.0",
        },
        clientCapabilities: options.capabilities ?? defaultClientCapabilities(),
      },
      options.timeoutMs ?? 10_000,
    );
    if (response.protocolVersion !== 1) {
      throw new Error(
        `unsupported ACP protocol version ${response.protocolVersion}; expected stable v1`,
      );
    }
    this.initializeResponseValue = response;
    return response;
  }

  async newSession(
    request: acp.NewSessionRequest,
    timeoutMs = 30_000,
  ): Promise<acp.NewSessionResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.new, request, timeoutMs);
  }

  async prompt(sessionId: string, text: string): Promise<acp.PromptResponse> {
    return this.cx.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  }

  async cancel(sessionId: string): Promise<void> {
    await this.cx.notify(acp.methods.agent.session.cancel, { sessionId });
  }

  async setConfigOption(
    request: acp.SetSessionConfigOptionRequest,
    timeoutMs = 10_000,
  ): Promise<acp.SetSessionConfigOptionResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.setConfigOption, request, timeoutMs);
  }

  async setMode(
    request: acp.SetSessionModeRequest,
    timeoutMs = 10_000,
  ): Promise<acp.SetSessionModeResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.setMode, request, timeoutMs);
  }

  async resumeSession(
    request: acp.ResumeSessionRequest,
    timeoutMs = 30_000,
  ): Promise<acp.ResumeSessionResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.resume, request, timeoutMs);
  }

  async loadSession(
    request: acp.LoadSessionRequest,
    timeoutMs = 30_000,
  ): Promise<acp.LoadSessionResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.load, request, timeoutMs);
  }

  async closeSession(sessionId: string, timeoutMs = 10_000): Promise<acp.CloseSessionResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.close, { sessionId }, timeoutMs);
  }

  async listSessions(
    request: acp.ListSessionsRequest = {},
    timeoutMs = 10_000,
  ): Promise<acp.ListSessionsResponse> {
    return this.requestWithTimeout(acp.methods.agent.session.list, request, timeoutMs);
  }

  async dispose(): Promise<void> {
    this.connection.close();
    await this.process?.dispose();
  }

  private async requestWithTimeout<Method extends acp.AgentRequestMethod>(
    method: Method,
    params: acp.AgentRequestParamsByMethod[Method],
    timeoutMs: number,
  ): Promise<acp.AgentRequestResponsesByMethod[Method]> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    try {
      return await this.cx.request(method, params, {
        cancellationSignal: controller.signal,
        stopWaitingOnCancel: true,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
