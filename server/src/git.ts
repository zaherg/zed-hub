import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export interface GitContext {
  workspaceKey: string;
  repoName: string;
  branch: string | null;
  worktreePath: string;
  isWorktree: boolean;
  headCommit: string | null;
}

export function assertExistingDirectory(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error("Workspace path cannot be empty");
  }
  const abs = resolve(trimmed);
  if (!existsSync(abs)) {
    throw new Error(`Workspace path does not exist: ${abs}`);
  }
  if (!statSync(abs).isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${abs}`);
  }
  return realpathSync(abs);
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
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

export function resolveWorkspaceKey(cwd: string): string {
  const abs = canonicalPath(cwd);
  const commonDir = runGit(abs, ["rev-parse", "--git-common-dir"]);
  if (commonDir) {
    return canonicalPath(resolve(abs, commonDir));
  }
  return abs;
}

export function getGitContext(cwd: string): GitContext {
  const absCwd = canonicalPath(cwd);
  const repoPaths = runGit(absCwd, [
    "rev-parse",
    "--git-common-dir",
    "--git-dir",
    "--show-toplevel",
  ]);

  let commonDirRaw: string | null = null;
  let gitDirRaw: string | null = null;
  let topLevel = absCwd;

  if (repoPaths) {
    const lines = repoPaths.split("\n");
    commonDirRaw = lines[0]?.trim() || null;
    gitDirRaw = lines[1]?.trim() || null;
    if (lines[2]?.trim()) {
      topLevel = canonicalPath(lines[2].trim());
    }
  }

  let branch: string | null = null;
  let headCommit: string | null = null;
  if (commonDirRaw) {
    const headInfo = runGit(absCwd, ["rev-parse", "--abbrev-ref", "HEAD", "--short", "HEAD"]);
    if (headInfo) {
      const lines = headInfo.split("\n");
      branch = lines[0]?.trim() || null;
      headCommit = lines[1]?.trim() || null;
    } else {
      branch = runGit(absCwd, ["symbolic-ref", "--short", "HEAD"]);
    }
  }

  const workspaceKey = commonDirRaw ? canonicalPath(resolve(absCwd, commonDirRaw)) : absCwd;
  const gitDir = gitDirRaw ? canonicalPath(resolve(absCwd, gitDirRaw)) : null;
  const isWorktree = Boolean(gitDir && commonDirRaw && gitDir !== workspaceKey);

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
