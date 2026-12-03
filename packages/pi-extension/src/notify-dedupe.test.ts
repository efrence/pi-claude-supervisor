import { describe, expect, it } from "vite-plus/test";
import { notificationDedupeKey } from "./notify-dedupe.js";

describe("notificationDedupeKey", () => {
  it("keeps distinct permission request ids distinct", () => {
    const a = notificationDedupeKey("w", "acp_request_opened", { request: { requestId: "a" } });
    const b = notificationDedupeKey("w", "acp_request_opened", { request: { requestId: "b" } });
    expect(a).not.toBe(b);
  });

  it("dedupes repeated terminal notifications", () => {
    const data = { status: "completed" };
    expect(notificationDedupeKey("w", "worker_completed", data)).toBe(
      notificationDedupeKey("w", "worker_completed", data),
    );
  });
});
