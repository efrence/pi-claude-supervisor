export interface WorkerErrorInfo {
  message: string;
  code?: string | number;
  retryable?: boolean;
  details?: unknown;
  at: string;
}

export interface WorkerResultInfo {
  stopReason?: string;
  text?: string;
  completedAt: string;
}

export interface WorkerArtifactRef {
  type: "file" | "diff" | "artifact" | "terminal" | "other";
  path?: string;
  label?: string;
  metadata?: unknown;
}

export interface WorkerUsageSummary {
  contextTokens?: number;
  contextWindow?: number;
  costAmount?: number;
  costCurrency?: string;
  updatedAt: string;
}
