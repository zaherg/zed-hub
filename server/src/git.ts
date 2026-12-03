import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export interface GitContext {
  workspaceKey: string;
  repoName: string;
  branch: string | null;
  worktreePath: string;
  isWorktree: boolean;
  headCommit: string | null;
}

function runGit(cwd: string, args: string[]): string | null {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return null;
  const out = new TextDecoder().decode(proc.stdout).trim();
  return out.length > 0 ? out : null;
}

/**
 * Resolves a stable workspace key shared between a main Git repo and all of its
 * Git worktrees (including Zed's per-thread worktrees).
 */
export function resolveWorkspaceKey(cwd: string): string {
  const commonDir = runGit(cwd, ["rev-parse", "--git-common-dir"]);
  if (commonDir) {
    return canonicalPath(resolve(cwd, commonDir));
  }
  return canonicalPath(cwd);
}

export function getGitContext(cwd: string): GitContext {
  const absCwd = canonicalPath(cwd);
  const commonDirRaw = runGit(absCwd, ["rev-parse", "--git-common-dir"]);
  const gitDirRaw = runGit(absCwd, ["rev-parse", "--git-dir"]);
  const topLevel = canonicalPath(runGit(absCwd, ["rev-parse", "--show-toplevel"]) ?? absCwd);
  const branch = runGit(absCwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headCommit = runGit(absCwd, ["rev-parse", "--short", "HEAD"]);

  const workspaceKey = commonDirRaw ? canonicalPath(resolve(absCwd, commonDirRaw)) : absCwd;
  const gitDir = gitDirRaw ? canonicalPath(resolve(absCwd, gitDirRaw)) : null;
  const isWorktree = Boolean(gitDir && commonDirRaw && gitDir !== workspaceKey);

  // If workspaceKey ends with "/.git", use its parent folder name as repoName.
  const repoName =
    basename(workspaceKey) === ".git"
      ? basename(dirname(workspaceKey))
      : basename(topLevel);

  return {
    workspaceKey,
    repoName,
    branch,
    worktreePath: topLevel,
    isWorktree,
    headCommit,
  };
}
