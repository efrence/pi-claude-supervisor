import {
  type Component,
  type Focusable,
  Input,
  type KeyId,
  type TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { PendingWorkerRequest, WorkerEvent, WorkerRecord } from "../../vendor/core.mjs";
import { buildContentLines, type ContentLine, type ContentRole } from "./content.js";
import { elapsedLabel, statusGlyph } from "./format.js";

export interface ViewerKeybindings {
  matches(data: string, keybinding: string): boolean;
}
export interface ViewerTheme {
  fg(token: string, text: string): string;
  bold(text: string): string;
}
export interface WorkerViewerActions {
  getWorker(): WorkerRecord | undefined;
  getEvents(limit?: number): WorkerEvent[];
  subscribe(listener: (event: WorkerEvent) => void): () => void;
  steer(text: string): Promise<void>;
  cancel(): Promise<void>;
  respondPermission(requestId: string, optionId: string): Promise<void>;
  cancelPermission(requestId: string): Promise<void>;
  respondElicitation(requestId: string, response: unknown): Promise<void>;
}

type ViewerMode =
  | { kind: "normal" }
  | { kind: "compose"; input: Input }
  | { kind: "respond"; request: PendingWorkerRequest; input?: Input };

function roleColor(role: ContentRole): string {
  switch (role) {
    case "agent":
      return "text";
    case "user":
      return "accent";
    case "tool":
      return "accent";
    case "toolDone":
      return "success";
    case "toolFailed":
      return "error";
    case "error":
      return "error";
    case "request":
      return "warning";
    case "usage":
      return "dim";
    case "thought":
      return "dim";
    default:
      return "dim";
  }
}

function fieldSchema(request: PendingWorkerRequest) {
  const details = request.details as {
    requestedSchema?: { properties?: Record<string, unknown>; required?: string[] };
    schema?: { properties?: Record<string, unknown>; required?: string[] };
  };
  return details?.requestedSchema ?? details?.schema;
}

export class WorkerViewer implements Component, Focusable {
  focused = false;
  private scrollOffset = 0;
  private autoScroll = true;
  private mode: ViewerMode = { kind: "normal" };
  private stopArmed = false;
  private closed = false;
  private readonly unsubscribe: () => void;
  private lastRedraw = 0;
  private redrawPending = false;
  private cachedWidth: number | undefined;
  private cachedSequence = -1;
  private cachedLines: string[] | undefined;
  private lastError: string | undefined;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ViewerTheme,
    private readonly keybindings: ViewerKeybindings | undefined,
    private readonly actions: WorkerViewerActions,
    private readonly done: (result: undefined) => void,
  ) {
    this.unsubscribe = actions.subscribe(() => this.scheduleRedraw());
  }

  private scheduleRedraw(): void {
    this.cachedSequence = -1;
    const now = Date.now();
    if (now - this.lastRedraw >= 150) {
      this.lastRedraw = now;
      if (!this.closed) this.tui.requestRender();
      return;
    }
    if (this.redrawPending) return;
    this.redrawPending = true;
    setTimeout(() => {
      this.redrawPending = false;
      this.lastRedraw = Date.now();
      if (!this.closed) this.tui.requestRender();
    }, 150);
  }

  private key(data: string, id: string, fallback: KeyId): boolean {
    return this.keybindings ? this.keybindings.matches(data, id) : matchesKey(data, fallback);
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.cachedSequence = -1;
  }

  private latestSequence(): number {
    return this.actions.getWorker()?.eventSequence ?? 0;
  }

  private logicalLines(): ContentLine[] {
    return buildContentLines(this.actions.getEvents(500));
  }

  private wrappedLines(width: number): string[] {
    const sequence = this.latestSequence();
    if (this.cachedLines && this.cachedWidth === width && this.cachedSequence === sequence)
      return this.cachedLines;
    const output: string[] = [];
    for (const line of this.logicalLines()) {
      const colored = line.text ? this.theme.fg(roleColor(line.role), line.text) : "";
      for (const wrapped of wrapTextWithAnsi(colored, width)) output.push(wrapped);
    }
    this.cachedWidth = width;
    this.cachedSequence = sequence;
    this.cachedLines = output;
    return output;
  }

  private viewportHeight(): number {
    return Math.max(3, Math.floor((this.tui.terminal.rows * 70) / 100) - 9);
  }

  private canSteer(worker: WorkerRecord | undefined): boolean {
    return !!worker && ["running", "waiting_permission", "waiting_input"].includes(worker.status);
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (this.mode.kind === "compose") {
      this.mode.input.handleInput(data);
      this.tui.requestRender();
      return;
    }
    if (this.mode.kind === "respond") {
      this.handleRespondInput(data);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.close();
      return;
    }
    const worker = this.actions.getWorker();
    if ((matchesKey(data, "enter") || matchesKey(data, "s")) && this.canSteer(worker)) {
      const input = new Input({ prompt: "steer> " });
      input.onSubmit = (value) => {
        const text = value.trim();
        this.mode = { kind: "normal" };
        if (text)
          this.actions.steer(text).catch((error) => {
            this.lastError = error instanceof Error ? error.message : String(error);
          });
        this.tui.requestRender();
      };
      input.onEscape = () => {
        this.mode = { kind: "normal" };
        this.tui.requestRender();
      };
      this.mode = { kind: "compose", input };
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "p")) {
      const open = worker?.pendingRequests.find((request) => request.state === "open");
      if (open) {
        this.mode = { kind: "respond", request: open };
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, "x") && worker && this.canSteer(worker)) {
      if (this.stopArmed) {
        this.stopArmed = false;
        this.actions.cancel().catch((error) => {
          this.lastError = error instanceof Error ? error.message : String(error);
        });
      } else this.stopArmed = true;
      this.tui.requestRender();
      return;
    }
    if (this.stopArmed) this.stopArmed = false;

    const width = this.cachedWidth ?? 80;
    const total = this.wrappedLines(width).length;
    const viewport = this.viewportHeight();
    const maxScroll = Math.max(0, total - viewport);
    if (this.key(data, "tui.select.up", "up") || matchesKey(data, "k")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.key(data, "tui.select.down", "down") || matchesKey(data, "j")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewport);
      this.autoScroll = false;
    } else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewport);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "home") || matchesKey(data, "g")) {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (matchesKey(data, "end") || matchesKey(data, "shift+g")) {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    } else return;
    this.tui.requestRender();
  }

  private handleRespondInput(data: string): void {
    if (this.mode.kind !== "respond") return;
    const mode = this.mode;
    if (mode.input) {
      mode.input.handleInput(data);
      return;
    }
    if (matchesKey(data, "escape")) {
      this.mode = { kind: "normal" };
      return;
    }
    const fail = (error: unknown) => {
      this.lastError = error instanceof Error ? error.message : String(error);
    };
    if (mode.request.kind === "permission") {
      const options = mode.request.options ?? [];
      if (matchesKey(data, "c") || matchesKey(data, "d")) {
        this.actions.cancelPermission(mode.request.requestId).catch(fail);
        this.mode = { kind: "normal" };
        return;
      }
      const digit = data.length === 1 ? Number.parseInt(data, 10) : Number.NaN;
      const selected = Number.isNaN(digit)
        ? matchesKey(data, "enter") && options.length === 1
          ? options[0]
          : undefined
        : options[digit - 1];
      if (selected) {
        this.actions.respondPermission(mode.request.requestId, selected.optionId).catch(fail);
        this.mode = { kind: "normal" };
      }
      return;
    }

    if (matchesKey(data, "d")) {
      this.actions.respondElicitation(mode.request.requestId, { action: "decline" }).catch(fail);
      this.mode = { kind: "normal" };
      return;
    }
    if (matchesKey(data, "c")) {
      this.actions.respondElicitation(mode.request.requestId, { action: "cancel" }).catch(fail);
      this.mode = { kind: "normal" };
      return;
    }
    if (matchesKey(data, "enter")) {
      const input = new Input({ prompt: "answer> " });
      input.onSubmit = (value) => {
        this.actions
          .respondElicitation(mode.request.requestId, {
            action: "accept",
            content: { answer: value },
          })
          .catch(fail);
        this.mode = { kind: "normal" };
        this.tui.requestRender();
      };
      input.onEscape = () => {
        this.mode = { kind: "normal" };
        this.tui.requestRender();
      };
      mode.input = input;
    }
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.done(undefined);
  }

  render(width: number): string[] {
    if (width < 12) return [];
    const innerW = width - 4;
    const pad = (s: string, len: number) => s + " ".repeat(Math.max(0, len - visibleWidth(s)));
    const row = (content: string) =>
      `${this.theme.fg("border", "│")} ${truncateToWidth(pad(content, innerW), innerW, "…", true)} ${this.theme.fg("border", "│")}`;
    const worker = this.actions.getWorker();
    const title = worker?.title ?? worker?.prompt.slice(0, 60) ?? "worker";
    const glyph = worker ? statusGlyph(worker.status) : { glyph: "○" };
    const header = `${glyph.glyph} ${title} · ${worker?.status ?? "missing"} · ${worker?.launch.runtime ?? "claude-code"}`;
    const lines = [
      this.theme.fg("border", `╭${"─".repeat(width - 2)}╮`),
      row(this.theme.bold(header)),
      row(
        this.theme.fg(
          "dim",
          `${worker?.workerId ?? ""} ${worker?.workspace.branch ? `· ${worker.workspace.branch}` : ""} · active ${worker ? elapsedLabel(worker.lastActivityAt) : "?"}`,
        ),
      ),
      row(this.theme.fg("dim", "─".repeat(innerW))),
    ];

    const contentWidth = innerW;
    const wrapped = this.wrappedLines(contentWidth);
    const viewport = Math.max(3, this.viewportHeight() - 5);
    const maxScroll = Math.max(0, wrapped.length - viewport);
    if (this.autoScroll) this.scrollOffset = maxScroll;
    const visible = wrapped.slice(this.scrollOffset, this.scrollOffset + viewport);
    for (const line of visible) lines.push(row(line));
    for (let i = visible.length; i < viewport; i += 1) lines.push(row(""));
    lines.push(row(this.theme.fg("dim", "─".repeat(innerW))));

    const open = worker?.pendingRequests.find((request) => request.state === "open");
    if (this.mode.kind === "compose") {
      lines.push(row(this.mode.input.render(innerW)[0] ?? ""));
    } else if (this.mode.kind === "respond" && open) {
      if (open.kind === "permission") {
        const options = (open.options ?? [])
          .map((option, index) => `${index + 1}) ${option.name}`)
          .join("  ");
        lines.push(row(this.theme.fg("warning", `permission: ${open.summary}`)));
        lines.push(row(`${options}  c/d) cancel`));
      } else {
        const schema = fieldSchema(open);
        const fields = Object.keys(schema?.properties ?? {}).join(", ");
        lines.push(row(this.theme.fg("warning", `input: ${open.summary}`)));
        lines.push(
          row(
            `Enter answer${fields ? ` (fields: ${fields}; simple form uses answer)` : ""} · d decline · c cancel`,
          ),
        );
        if (this.mode.input) lines.push(row(this.mode.input.render(innerW - 2)[0] ?? ""));
      }
    } else {
      const help = this.stopArmed
        ? "press x again to cancel"
        : `s/Enter steer · j/k scroll · p respond · x cancel · q close${open ? " · !request" : ""}`;
      lines.push(row(this.theme.fg(this.stopArmed ? "warning" : "dim", help)));
    }
    if (this.lastError) lines.push(row(this.theme.fg("error", this.lastError)));
    lines.push(this.theme.fg("border", `╰${"─".repeat(width - 2)}╯`));
    return lines;
  }
}
