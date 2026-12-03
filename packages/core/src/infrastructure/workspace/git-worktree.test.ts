import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { GitWorktreeManager } from "./git-worktree.js";

const exec = promisify(execFile);
let directories: string[] = [];
afterEach(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories = [];
});

async function git(cwd: string, args: string[]) {
  await exec("git", ["-C", cwd, ...args]);
}

describe("GitWorktreeManager", () => {
  it("creates deterministic isolated worktrees without reusing collisions", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "claude-worktree-repo-"));
    const root = await mkdtemp(path.join(os.tmpdir(), "claude-worktree-root-"));
    directories.push(repo, root);
    await git(repo, ["init"]);
    await git(repo, ["config", "user.email", "test@example.com"]);
    await git(repo, ["config", "user.name", "Test"]);
    await writeFile(path.join(repo, "README.md"), "test\n");
    await git(repo, ["add", "README.md"]);
    await git(repo, ["commit", "-m", "initial"]);

    const manager = new GitWorktreeManager({ worktreeRoot: root });
    const workspace = await manager.prepare({ workerId: "wrk_test", repoRoot: repo });
    expect(workspace.branch).toBe("pi-claude/wrk_test");
    expect(await readFile(path.join(workspace.path, "README.md"), "utf8")).toBe("test\n");
    await expect(manager.prepare({ workerId: "wrk_test", repoRoot: repo })).rejects.toThrow(
      /already exists|already used/,
    );
  });
});
