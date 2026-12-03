import {
  type Component,
  type KeyId,
  type TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { activeWorkerStatuses, type WorkerManager, type WorkerRecord } from "../../vendor/core.mjs";
import { elapsedLabel, statusGlyph, truncatePlain } from "./format.js";
import type { ViewerKeybindings, ViewerTheme } from "./worker-viewer.js";

const WIDGET_ID = "pi-claude-workers";
const MAX_WIDGET_ROWS = 5;
const REFRESH_THROTTLE_MS = 500;
const TICK_MS = 15_000;
const terminalStatuses = new Set(["completed", "failed", "cancelled"]);

export function rosterVisibleWorkers(
  workers: WorkerRecord[],
  currentSessionId?: string,
): WorkerRecord[] {
  if (!currentSessionId) return workers;
  return workers.filter(
    (w) => !terminalStatuses.has(w.status) || w.piSessionId === currentSessionId,
  );
}

export function rosterLines(manager: WorkerManager, width = 72, sessionId?: string): string[] {
  const workers = rosterVisibleWorkers(manager.listWorkers(), sessionId);
  const active = workers.filter((w) => activeWorkerStatuses.has(w.status));
  const open = workers.reduce(
    (n, w) => n + w.pendingRequests.filter((r) => r.state === "open").length,
    0,
  );
  const rows = [
    truncatePlain(
      `claude workers: ${active.length} active · ${workers.length} total${open ? ` · !${open} pending` : ""} · /workers`,
      width,
    ),
  ];
  const shown = workers.slice(-MAX_WIDGET_ROWS);
  const now = Date.now();
  for (const worker of shown) {
    const glyph = statusGlyph(worker.status);
    const label = truncatePlain(worker.title ?? worker.prompt.replaceAll("\n", " "), 34);
    const cost = worker.usage?.costAmount !== undefined ? ` · $${worker.usage.costAmount}` : "";
    rows.push(
      truncatePlain(
        `${glyph.glyph} ${label} · ${worker.status}${cost} ${elapsedLabel(worker.lastActivityAt, now)}`,
        width,
      ),
    );
  }
  if (workers.length > shown.length) rows.push(`… ${workers.length - shown.length} more`);
  return rows;
}

export class RosterWidget {
  private readonly unsubscribe: () => void;
  private readonly tick: ReturnType<typeof setInterval>;
  private lastRefresh = 0;
  private pending = false;
  private visible = false;

  constructor(
    private readonly options: {
      manager: WorkerManager;
      setWidget: (id: string, lines: string[] | undefined) => void;
      mode?: () => "auto" | "always" | "never";
      sessionId?: () => string | undefined;
    },
  ) {
    this.unsubscribe = options.manager.onEvent(() => this.refresh());
    this.tick = setInterval(() => this.refresh(), TICK_MS);
    this.tick.unref?.();
    this.refresh();
  }

  refresh(): void {
    const now = Date.now();
    if (now - this.lastRefresh < REFRESH_THROTTLE_MS) {
      if (!this.pending) {
        this.pending = true;
        setTimeout(() => {
          this.pending = false;
          this.refreshNow();
        }, REFRESH_THROTTLE_MS);
      }
      return;
    }
    this.refreshNow();
  }

  private refreshNow(): void {
    this.lastRefresh = Date.now();
    const mode = this.options.mode?.() ?? "auto";
    const workers = this.options.manager.listWorkers();
    const active = workers.filter((w) => activeWorkerStatuses.has(w.status));
    if (mode === "never" || (mode === "auto" && active.length === 0 && workers.length === 0)) {
      this.hide();
      return;
    }
    this.visible = true;
    this.options.setWidget(
      WIDGET_ID,
      rosterLines(this.options.manager, 72, this.options.sessionId?.()),
    );
  }

  private hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.options.setWidget(WIDGET_ID, undefined);
  }

  dispose(): void {
    clearInterval(this.tick);
    this.unsubscribe();
    this.hide();
  }
}

export type RosterPick = { action: "view"; workerId: string } | { action: "close" };

export class RosterOverlay implements Component {
  private selectedIndex = 0;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ViewerTheme,
    private readonly keybindings: ViewerKeybindings | undefined,
    private readonly manager: WorkerManager,
    private readonly done: (result: RosterPick | undefined) => void,
    private readonly sessionId?: () => string | undefined,
  ) {
    this.unsubscribe = manager.onEvent(() => {
      if (!this.closed) this.tui.requestRender();
    });
  }

  private key(data: string, id: string, fallback: KeyId): boolean {
    return this.keybindings ? this.keybindings.matches(data, id) : matchesKey(data, fallback);
  }
  private workers(): WorkerRecord[] {
    return rosterVisibleWorkers(this.manager.listWorkers(), this.sessionId?.());
  }
  invalidate(): void {}

  handleInput(data: string): void {
    if (this.closed) return;
    const workers = this.workers();
    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.close({ action: "close" });
      return;
    }
    if (!workers.length) return;
    if (this.key(data, "tui.select.up", "up") || matchesKey(data, "k")) {
      this.selectedIndex = (this.selectedIndex - 1 + workers.length) % workers.length;
    } else if (this.key(data, "tui.select.down", "down") || matchesKey(data, "j")) {
      this.selectedIndex = (this.selectedIndex + 1) % workers.length;
    } else if (matchesKey(data, "enter")) {
      const worker = workers[this.selectedIndex];
      if (worker) this.close({ action: "view", workerId: worker.workerId });
      return;
    } else return;
    this.tui.requestRender();
  }

  private close(result: RosterPick): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.done(result);
  }

  render(width: number): string[] {
    if (width < 12) return [];
    const theme = this.theme;
    const innerW = width - 4;
    const pad = (s: string, len: number) => s + " ".repeat(Math.max(0, len - visibleWidth(s)));
    const row = (content: string) =>
      `${theme.fg("border", "│")} ${truncateToWidth(pad(content, innerW), innerW, "…", true)} ${theme.fg("border", "│")}`;
    const lines = [
      theme.fg("border", `╭${"─".repeat(width - 2)}╮`),
      row(theme.bold("Claude workers")),
      row(theme.fg("dim", "─".repeat(innerW))),
    ];
    const workers = this.workers();
    if (!workers.length) lines.push(row(theme.fg("dim", "no workers recorded")));
    const now = Date.now();
    const maxRows = Math.max(3, Math.floor((this.tui.terminal.rows * 60) / 100) - 7);
    const start = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(maxRows / 2), workers.length - maxRows),
    );
    workers.slice(start, start + maxRows).forEach((worker, index) => {
      const selected = start + index === this.selectedIndex;
      const glyph = statusGlyph(worker.status);
      const label = truncatePlain(worker.title ?? worker.prompt.replaceAll("\n", " "), 34);
      const open = worker.pendingRequests.filter((r) => r.state === "open").length;
      const runtime = worker.launch.runtime;
      const text = `${selected ? "›" : " "} ${glyph.glyph} ${label} · ${worker.status}${open ? ` !${open}` : ""} · ${runtime} ${elapsedLabel(worker.lastActivityAt, now)}`;
      lines.push(row(selected ? theme.fg("accent", text) : text));
    });
    lines.push(row(theme.fg("dim", "Enter open · j/k move · q close")));
    lines.push(theme.fg("border", `╰${"─".repeat(width - 2)}╯`));
    return lines;
  }
}
