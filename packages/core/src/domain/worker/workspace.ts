export type WorkspaceType = "existing" | "git-worktree";

export interface WorkerWorkspace {
  type: WorkspaceType;
  path: string;
  repoRoot?: string;
  branch?: string;
  baseRef?: string;
}
