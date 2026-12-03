export type PendingRequestKind = "permission" | "elicitation";
export type PendingRequestState = "open" | "answered" | "cancelled" | "invalidated";

export interface PermissionOptionSummary {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PendingWorkerRequest {
  requestId: string;
  workerId: string;
  runtimeId?: string;
  acpSessionId?: string;
  kind: PendingRequestKind;
  state: PendingRequestState;
  summary: string;
  createdAt: string;
  updatedAt: string;
  options?: PermissionOptionSummary[];
  details: unknown;
  response?: unknown;
  invalidationReason?: string;
  nested?: boolean;
}
