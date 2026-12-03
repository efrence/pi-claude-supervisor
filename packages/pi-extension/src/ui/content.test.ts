import { describe, expect, it } from "vite-plus/test";
import type { WorkerEvent } from "../../vendor/core.mjs";
import { buildContentLines } from "./content.js";

function event(type: string, data: unknown, sequence: number): WorkerEvent {
  return {
    eventId: `evt_${sequence}`,
    sequence,
    workerId: "w",
    type: type as never,
    timestamp: new Date(sequence).toISOString(),
    data,
  } as WorkerEvent;
}

describe("buildContentLines", () => {
  it("combines agent chunks and renders tool completion", () => {
    const lines = buildContentLines([
      event(
        "acp_update",
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "hello" },
          },
        },
        1,
      ),
      event(
        "acp_update",
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " world" },
          },
        },
        2,
      ),
      event(
        "acp_update",
        { update: { sessionUpdate: "tool_call", toolCallId: "t", title: "Write file" } },
        3,
      ),
      event(
        "acp_update",
        {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "t",
            status: "completed",
            title: "Write file",
          },
        },
        4,
      ),
    ]);
    expect(lines.some((line) => line.text === "hello world" && line.role === "agent")).toBe(true);
    expect(lines.some((line) => line.text.includes("Write file") && line.role === "tool")).toBe(
      true,
    );
    expect(lines.some((line) => line.text.includes("completed") && line.role === "toolDone")).toBe(
      true,
    );
  });
});
