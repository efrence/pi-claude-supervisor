import type { WorkerEvent } from "./events.js";
import type { WorkerLaunchMetadata, WorkerLaunchOptions } from "./launch.js";
import type { WorkspaceType, WorkerWorkspace } from "./workspace.js";

export interface WorkerRegistrationInput {
  prompt: string;
  title?: string;
  taskId?: string;
  parentTaskId?: string;
  piSessionId?: string;
  workspace: WorkerWorkspace;
  launch: WorkerLaunchMetadata;
  metadata?: Record<string, unknown>;
}

export interface SpawnWorkerInput {
  prompt: string;
  title?: string;
  taskId?: string;
  parentTaskId?: string;
  piSessionId?: string;
  cwd?: string;
  repoRoot?: string;
  workspacePolicy?: WorkspaceType;
  baseRef?: string;
  launch?: WorkerLaunchOptions;
  metadata?: Record<string, unknown>;
}

export interface WorkerActivityPage {
  workerId: string;
  events: WorkerEvent[];
  latestSequence: number;
  truncated: boolean;
}
