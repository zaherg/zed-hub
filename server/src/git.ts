import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface GitContext {
  workspaceKey: string;
  repoName: string;
  branch: string | null;
  worktreePath: string;
  isWorktree: boolean;
  headCommit: string | null;
}

interface StaticRepoInfo {
  workspaceKey: string;
  repoName: string;
  worktreePath: string;
  isWorktree: boolean;
  gitDir: string | null;
}

const repoCache = new Map<string, StaticRepoInfo>();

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

function findDotGit(startDir: string): { topLevel: string; dotGitPath: string } | null {
  let cur = startDir;
  while (true) {
    const candidate = join(cur, ".git");
    if (existsSync(candidate)) {
      return { topLevel: cur, dotGitPath: candidate };
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function resolveStaticRepo(absCwd: string): StaticRepoInfo {
  const cached = repoCache.get(absCwd);
  if (cached) return cached;

  const found = findDotGit(absCwd);
  let info: StaticRepoInfo;

  if (!found) {
    info = {
      workspaceKey: absCwd,
      repoName: basename(absCwd),
      worktreePath: absCwd,
      isWorktree: false,
      gitDir: null,
    };
  } else {
    const st = statSync(found.dotGitPath);
    if (st.isDirectory()) {
      const gitDir = canonicalPath(found.dotGitPath);
      info = {
        workspaceKey: gitDir,
        repoName: basename(found.topLevel),
        worktreePath: found.topLevel,
        isWorktree: false,
        gitDir,
      };
    } else {
      // Worktree or submodule: `.git` is a file containing `gitdir: <path>`.
      const raw = readFileSync(found.dotGitPath, "utf8");
      const match = raw.match(/^gitdir:\s*(.+)$/m);
      if (match) {
        const gitDir = canonicalPath(resolve(found.topLevel, match[1].trim()));
        const commonFile = join(gitDir, "commondir");
        const workspaceKey = existsSync(commonFile)
          ? canonicalPath(resolve(gitDir, readFileSync(commonFile, "utf8").trim()))
          : gitDir;
        const repoName =
          basename(workspaceKey) === ".git"
            ? basename(dirname(workspaceKey))
            : basename(found.topLevel);
        info = {
          workspaceKey,
          repoName,
          worktreePath: found.topLevel,
          isWorktree: gitDir !== workspaceKey,
          gitDir,
        };
      } else {
        const commonDir = runGit(absCwd, ["rev-parse", "--git-common-dir"]);
        const workspaceKey = commonDir ? canonicalPath(resolve(absCwd, commonDir)) : absCwd;
        info = {
          workspaceKey,
          repoName: basename(found.topLevel),
          worktreePath: found.topLevel,
          isWorktree: false,
          gitDir: workspaceKey,
        };
      }
    }
  }

  repoCache.set(absCwd, info);
  return info;
}

function readHeadFast(info: StaticRepoInfo): { branch: string | null; headCommit: string | null } {
  if (!info.gitDir) return { branch: null, headCommit: null };
  const headPath = join(info.gitDir, "HEAD");
  if (!existsSync(headPath)) return { branch: null, headCommit: null };

  const headRaw = readFileSync(headPath, "utf8").trim();
  if (headRaw.startsWith("ref:")) {
    const ref = headRaw.slice(4).trim();
    const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    const looseRef = join(info.workspaceKey, ref);
    if (existsSync(looseRef)) {
      const sha = readFileSync(looseRef, "utf8").trim();
      return { branch, headCommit: sha ? sha.slice(0, 7) : null };
    }
    // Fallback for packed-refs or unborn branch.
    const headCommit = runGit(info.worktreePath, ["rev-parse", "--short", "HEAD"]);
    return { branch, headCommit };
  }

  // Detached HEAD contains the commit SHA directly.
  return { branch: "HEAD", headCommit: headRaw ? headRaw.slice(0, 7) : null };
}

export function resolveWorkspaceKey(cwd: string): string {
  return resolveStaticRepo(canonicalPath(cwd)).workspaceKey;
}

export function getGitContext(cwd: string, includeHead = true): GitContext {
  const absCwd = canonicalPath(cwd);
  const info = resolveStaticRepo(absCwd);
  const { branch, headCommit } = includeHead
    ? readHeadFast(info)
    : { branch: null, headCommit: null };

  return {
    workspaceKey: info.workspaceKey,
    repoName: info.repoName,
    branch,
    worktreePath: info.worktreePath,
    isWorktree: info.isWorktree,
    headCommit,
  };
}
