/** Dedupe supervisor wakeups without collapsing distinct permission requests. */
export function notificationDedupeKey(workerId: string, type: string, data: unknown): string {
  const requestId =
    type === "acp_request_opened" && typeof data === "object" && data !== null && "request" in data
      ? (data as { request?: { requestId?: string } }).request?.requestId
      : undefined;
  return requestId
    ? `${workerId}:${type}:${requestId}`
    : `${workerId}:${type}:${JSON.stringify(data)}`;
}
