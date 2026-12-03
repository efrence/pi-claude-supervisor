import type { WorkerCapabilities, WorkerStatus } from "./capabilities.js";
import type { WorkerLaunchMetadata } from "./launch.js";
import type {
  WorkerArtifactRef,
  WorkerErrorInfo,
  WorkerResultInfo,
  WorkerUsageSummary,
} from "./outcome.js";
import type { PendingWorkerRequest } from "./requests.js";
import type { WorkerWorkspace } from "./workspace.js";

export interface WorkerRecord {
  workerId: string;
  runtimeId?: string;
  taskId: string;
  parentTaskId?: string;
  piSessionId?: string;
  acpSessionId?: string;
  traceId?: string;
  workerObservationId?: string;
  title?: string;
  prompt: string;
  workspace: WorkerWorkspace;
  status: WorkerStatus;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  eventSequence: number;
  pendingRequests: PendingWorkerRequest[];
  capabilities: WorkerCapabilities;
  launch: WorkerLaunchMetadata;
  result?: WorkerResultInfo;
  error?: WorkerErrorInfo;
  artifacts: WorkerArtifactRef[];
  usage?: WorkerUsageSummary;
  metadata?: Record<string, unknown>;
}
