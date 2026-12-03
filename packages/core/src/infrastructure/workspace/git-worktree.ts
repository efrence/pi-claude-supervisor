import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkerWorkspace } from "../../domain/worker/types.js";

const execFileAsync = promisify(execFile);

export interface GitWorktreeOptions {
  worktreeRoot?: string;
  branchPrefix?: string;
}

export interface PrepareWorktreeInput {
  workerId: string;
  repoRoot: string;
  baseRef?: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return result.stdout.trim();
}

export class GitWorktreeManager {
  private readonly worktreeRoot?: string;
  private readonly branchPrefix: string;

  constructor(options: GitWorktreeOptions = {}) {
    this.worktreeRoot = options.worktreeRoot;
    this.branchPrefix = options.branchPrefix ?? "pi-claude";
  }

  async prepare(input: PrepareWorktreeInput): Promise<WorkerWorkspace> {
    const repoRoot = path.resolve(input.repoRoot);
    const topLevel = await git(repoRoot, ["rev-parse", "--show-toplevel"]).catch((error) => {
      throw new Error(`not a git worktree: ${repoRoot}`, { cause: error });
    });
    const baseRef = input.baseRef ?? "HEAD";
    await git(topLevel, ["rev-parse", "--verify", `${baseRef}^{commit}`]).catch((error) => {
      throw new Error(`git base ref ${baseRef} does not resolve to a commit in ${topLevel}`, {
        cause: error,
      });
    });

    const root =
      this.worktreeRoot ??
      path.join(
        os.homedir(),
        ".pi-supervisor",
        "worktrees",
        createHash("sha256").update(topLevel).digest("hex").slice(0, 16),
      );
    const safeWorkerId = input.workerId.replace(/[^A-Za-z0-9_.-]/g, "-");
    const worktreePath = path.join(root, safeWorkerId);
    const branch = `${this.branchPrefix}/${safeWorkerId}`;

    await mkdir(root, { recursive: true });
    if (
      await stat(worktreePath).then(
        () => true,
        () => false,
      )
    ) {
      throw new Error(
        `worktree path already exists; refusing to remove or reuse it: ${worktreePath}`,
      );
    }
    const branchExists = await git(topLevel, ["show-ref", "--verify", `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    );
    if (branchExists) throw new Error(`git branch already exists; refusing to reuse it: ${branch}`);

    await git(topLevel, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
    return { type: "git-worktree", path: worktreePath, repoRoot: topLevel, branch, baseRef };
  }
}
