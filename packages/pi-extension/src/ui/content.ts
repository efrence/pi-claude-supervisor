import type { WorkerEvent } from "../../vendor/core.mjs";
import { capPayload } from "./format.js";

export type ContentRole =
  | "agent"
  | "user"
  | "thought"
  | "tool"
  | "toolDone"
  | "toolFailed"
  | "system"
  | "error"
  | "request"
  | "usage"
  | "dim";

export interface ContentLine {
  text: string;
  role: ContentRole;
  sequence: number;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}
function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function push(lines: ContentLine[], text: string, role: ContentRole, sequence: number, max = 8000) {
  const capped = capPayload(text, max);
  for (const line of capped.text.split("\n")) lines.push({ text: line, role, sequence });
  if (capped.elided)
    lines.push({ text: `… (${capped.elided} more characters)`, role: "dim", sequence });
}

/** Convert bounded journal events to width-independent logical lines. Nested
 * subagent updates are marked so the viewer can distinguish them without
 * flooding the supervisor-facing activity stream. */
export function buildContentLines(events: WorkerEvent[]): ContentLine[] {
  const lines: ContentLine[] = [];
  let message = "";
  let messageRole: ContentRole | undefined;
  let messageSeq = 0;
  const flush = () => {
    if (!messageRole) return;
    push(lines, message.replace(/\n+$/, ""), messageRole, messageSeq);
    message = "";
    messageRole = undefined;
  };

  for (const event of events) {
    if (event.type === "acp_update") {
      const update = obj(obj(event.data)?.update);
      const kind = str(update?.sessionUpdate);
      const nested = obj(obj(update?._meta)?.claudeCode)?.parentToolUseId ? "nested " : "";
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const content = obj(update?.content);
        const text = str(content?.text) ?? "";
        const role = kind === "agent_thought_chunk" ? "thought" : "agent";
        if (messageRole !== role) flush();
        messageRole = role;
        messageSeq = event.sequence;
        message += text;
        continue;
      }
      flush();
      if (kind === "user_message_chunk") {
        const content = obj(update?.content);
        push(lines, str(content?.text) ?? "", "user", event.sequence);
      } else if (kind === "tool_call") {
        const title = str(update?.title) ?? str(update?.toolCallId) ?? "tool call";
        lines.push({ text: `▸ ${nested}${title}`, role: "tool", sequence: event.sequence });
        const locations = Array.isArray(update?.locations) ? update.locations : [];
        for (const location of locations.slice(0, 4)) {
          const path = str(obj(location)?.path);
          if (path) lines.push({ text: `  ${path}`, role: "dim", sequence: event.sequence });
        }
      } else if (kind === "tool_call_update") {
        const status = str(update?.status);
        if (status && ["completed", "failed", "cancelled"].includes(status)) {
          const role = status === "completed" ? "toolDone" : "toolFailed";
          lines.push({
            text: `  ${status}: ${str(update?.title) ?? str(update?.toolCallId) ?? "tool"}`,
            role,
            sequence: event.sequence,
          });
        }
      } else if (kind === "plan") {
        lines.push({ text: "plan:", role: "system", sequence: event.sequence });
        const entries = Array.isArray(update?.entries) ? update.entries : [];
        for (const entry of entries.slice(0, 12)) {
          const item = obj(entry);
          lines.push({
            text: `  [${str(item?.status) ?? "?"}] ${str(item?.content) ?? ""}`,
            role: "dim",
            sequence: event.sequence,
          });
        }
      } else if (kind === "usage_update") {
        const used = typeof update?.used === "number" ? update.used : undefined;
        const size = typeof update?.size === "number" ? update.size : undefined;
        const cost = obj(update?.cost);
        const parts = [
          used !== undefined && size !== undefined ? `context ${used}/${size}` : undefined,
          typeof cost?.amount === "number"
            ? `cost ${cost.amount} ${str(cost.currency) ?? ""}`.trim()
            : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
        if (parts) lines.push({ text: `usage: ${parts}`, role: "usage", sequence: event.sequence });
      } else if (kind === "notice") {
        const notice = str(update?.message) ?? str(update?.title);
        if (notice)
          lines.push({ text: `notice: ${notice}`, role: "system", sequence: event.sequence });
      }
      continue;
    }

    flush();
    if (event.type === "acp_request_opened") {
      const request = obj(obj(event.data)?.request);
      lines.push({
        text: `request: ${str(request?.kind) ?? "request"} — ${str(request?.summary) ?? ""}`,
        role: "request",
        sequence: event.sequence,
      });
    } else if (event.type === "worker_failed") {
      const error = obj(obj(event.data)?.error);
      lines.push({
        text: `error: ${str(error?.message) ?? "worker failed"}`,
        role: "error",
        sequence: event.sequence,
      });
    } else if (
      ["worker_completed", "worker_cancelled", "worker_disconnected", "worker_started"].includes(
        event.type,
      )
    ) {
      lines.push({
        text: event.type.replaceAll("_", " "),
        role: event.type === "worker_disconnected" ? "error" : "system",
        sequence: event.sequence,
      });
    }
  }
  flush();
  return lines;
}
