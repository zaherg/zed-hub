#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_DB_PATH,
  listAgents,
  listFileLocks,
  listOpenQuestions,
  listTasks,
  openHubDb,
  resetWorkspace,
} from "./db";
import { assertExistingDirectory, getGitContext } from "./git";
import { runMcpStdioServer } from "./mcp";
import { buildExecutorPrompt, buildOrchestratorPrompt } from "./prompts";
import { awaitAnswer, awaitReports, awaitTask } from "./waiters";

interface ParsedFlags {
  values: Map<string, string>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  "--cwd",
  "--db",
  "--name",
  "--specialty",
  "--session",
  "--timeout",
  "--tasks",
  "--question",
  "--workspace",
  "--out",
]);

function parseFlags(args: string[]): ParsedFlags {
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;

    const eq = arg.indexOf("=");
    if (eq !== -1) {
      const key = arg.slice(0, eq);
      const val = arg.slice(eq + 1);
      if (!val) throw new Error(`Flag ${key} requires a value`);
      values.set(key, val);
      continue;
    }

    if (VALUE_FLAGS.has(arg)) {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error(`Flag ${arg} requires a value`);
      }
      values.set(arg, next);
      i++;
      continue;
    }

    booleans.add(arg);
  }

  return { values, booleans };
}

function parseTimeoutMs(raw?: string): number {
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid --timeout value: ${raw}`);
  }
  return n > 0 ? n * 1000 : 0;
}

function createAbortOnSignal(): AbortController {
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return ac;
}

function renderStatus(cwd: string, all: boolean, dbPath?: string): string {
  const db = openHubDb(dbPath);
  const git = getGitContext(cwd);
  const scope = all ? undefined : git.workspaceKey;
  const agents = listAgents(db, scope, undefined, true);
  const tasks = listTasks(db, scope, 25);
  const locks = listFileLocks(db, scope);
  const questions = listOpenQuestions(db, scope);
  db.close();

  const lines: string[] = [];
  lines.push(
    all
      ? "HUB (all workspaces)"
      : `HUB (repo: ${git.repoName} | branch: ${git.branch ?? "n/a"})`,
  );
  lines.push("");
  lines.push("AGENTS");
  if (agents.length === 0) {
    lines.push("  (none registered)");
  } else {
    for (const a of agents) {
      const state = a.stale ? "stale" : a.status;
      const spec = a.specialty ? ` [${a.specialty}]` : "";
      const ws = all ? ` (${a.workspace})` : "";
      lines.push(
        `  ${a.name.padEnd(28)} ${a.role.padEnd(13)} ${a.model.padEnd(18)} ${(a.branch ?? "-").padEnd(16)} ${state}${spec}${ws}`,
      );
    }
  }

  lines.push("");
  lines.push("TASKS");
  if (tasks.length === 0) {
    lines.push("  (no tasks)");
  } else {
    for (const t of tasks) {
      const rev = t.revision > 1 ? ` [r${t.revision}]` : "";
      lines.push(
        `  ${t.id.padEnd(14)} ${t.assignee.padEnd(28)} ${t.status.padEnd(12)} ${t.title}${rev}`,
      );
    }
  }

  if (questions.length > 0) {
    lines.push("");
    lines.push("OPEN QUESTIONS");
    for (const q of questions) {
      lines.push(`  ${q.id.padEnd(12)} ${q.asked_by.padEnd(28)} ${q.question}`);
    }
  }

  if (locks.length > 0) {
    lines.push("");
    lines.push("FILE LOCKS");
    for (const l of locks) {
      lines.push(`  ${l.owner.padEnd(28)} ${l.file_path}`);
    }
  }

  return lines.join("\n");
}

function installSkills(flags: ParsedFlags) {
  const outDir = flags.values.get("--out");
  const workspaceDir = flags.values.get("--workspace");
  const targets = outDir
    ? [resolve(outDir)]
    : workspaceDir
      ? [join(assertExistingDirectory(workspaceDir), ".agents", "skills")]
      : [
          join(homedir(), ".gemini", "config", "skills"),
          join(homedir(), ".agents", "skills"),
        ];

  const orchSkill = [
    "---",
    "name: orch",
    "description: Activate immediately when the user writes '$orch', 'orch <goal>', or '/orch'. Become the Hub Orchestrator using your currently selected model and delegate work to connected $exec threads.",
    "---",
    "",
    "# $orch Hub Orchestrator",
    "",
    buildOrchestratorPrompt(),
    "",
  ].join("\n");

  const execSkill = [
    "---",
    "name: exec",
    "description: Activate immediately when the user writes '$exec', 'exec', or '/exec'. Become a Hub Executor using your currently selected model, claim tasks from $orch, and report results back.",
    "---",
    "",
    "# $exec Hub Executor",
    "",
    buildExecutorPrompt(),
    "",
  ].join("\n");

  for (const base of targets) {
    const orchDir = join(base, "orch");
    const execDir = join(base, "exec");
    mkdirSync(orchDir, { recursive: true });
    mkdirSync(execDir, { recursive: true });
    writeFileSync(join(orchDir, "SKILL.md"), orchSkill, "utf8");
    writeFileSync(join(execDir, "SKILL.md"), execSkill, "utf8");
    console.log(`Installed $orch and $exec skills -> ${base}`);
  }
}

async function main() {
  const [cmd, ...rest] = Bun.argv.slice(2);
  const flags = parseFlags(rest);
  const rawCwd = flags.values.get("--cwd");
  const cwd = rawCwd ? assertExistingDirectory(rawCwd) : process.cwd();
  const dbPath = flags.values.get("--db");
  const all = flags.booleans.has("--all");

  switch (cmd) {
    case "mcp":
      await runMcpStdioServer({ cwd, dbPath });
      break;

    case "await": {
      const name = flags.values.get("--name");
      if (!name) {
        console.error(
          "Usage: hub await --name <id> [--specialty <tag>] [--session <id>] [--cwd <dir>] [--db <path>] [--timeout <seconds>]",
        );
        process.exit(1);
      }
      const ac = createAbortOnSignal();
      const db = openHubDb(dbPath);
      const git = getGitContext(cwd);
      try {
        const result = await awaitTask(db, {
          workspace: git.workspaceKey,
          name,
          specialty: flags.values.get("--specialty"),
          sessionId: flags.values.get("--session"),
          timeoutMs: parseTimeoutMs(flags.values.get("--timeout")),
          pollMs: 400,
          signal: ac.signal,
        });
        if (ac.signal.aborted) process.exit(130);
        console.log(JSON.stringify(result, null, 2));
      } finally {
        db.close();
      }
      break;
    }

    case "await-reports": {
      const tasksRaw = flags.values.get("--tasks");
      if (!tasksRaw) {
        console.error(
          "Usage: hub await-reports --tasks <id1,id2,...> [--any] [--cwd <dir>] [--db <path>] [--timeout <seconds>]",
        );
        process.exit(1);
      }
      const taskIds = tasksRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const ac = createAbortOnSignal();
      const db = openHubDb(dbPath);
      const git = getGitContext(cwd);
      try {
        const result = await awaitReports(db, {
          workspace: git.workspaceKey,
          taskIds,
          anyMode: flags.booleans.has("--any"),
          timeoutMs: parseTimeoutMs(flags.values.get("--timeout")),
          pollMs: 400,
          signal: ac.signal,
        });
        if (ac.signal.aborted) process.exit(130);
        if (result.status === "error") {
          console.error(result.error);
          process.exit(1);
        }
        console.log(JSON.stringify(result, null, 2));
      } finally {
        db.close();
      }
      break;
    }

    case "await-answer": {
      const questionId = flags.values.get("--question");
      if (!questionId) {
        console.error(
          "Usage: hub await-answer --question <q-id> [--session <id>] [--cwd <dir>] [--db <path>] [--timeout <seconds>]",
        );
        process.exit(1);
      }
      const ac = createAbortOnSignal();
      const db = openHubDb(dbPath);
      const git = getGitContext(cwd);
      try {
        const result = await awaitAnswer(db, {
          workspace: git.workspaceKey,
          questionId,
          sessionId: flags.values.get("--session"),
          timeoutMs: parseTimeoutMs(flags.values.get("--timeout")),
          pollMs: 400,
          signal: ac.signal,
        });
        if (ac.signal.aborted) process.exit(130);
        if (result.status === "error") {
          console.error(result.error);
          process.exit(1);
        }
        console.log(JSON.stringify(result, null, 2));
      } finally {
        db.close();
      }
      break;
    }

    case "status":
      console.log(renderStatus(cwd, all, dbPath));
      break;

    case "watch": {
      const render = () => {
        process.stdout.write("\x1Bc");
        console.log(renderStatus(cwd, all, dbPath));
        console.log(`\nDB: ${dbPath ?? process.env.HUB_DB_PATH ?? DEFAULT_DB_PATH}`);
        console.log("Press Ctrl+C to exit.");
      };
      render();
      const timer = setInterval(render, 1000);
      const stop = () => {
        clearInterval(timer);
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      break;
    }

    case "reset": {
      const db = openHubDb(dbPath);
      const git = getGitContext(cwd);
      resetWorkspace(db, all ? undefined : git.workspaceKey);
      db.close();
      console.log(all ? "Cleared all hub workspaces." : `Cleared hub state for ${git.repoName}.`);
      break;
    }

    case "install-skills":
      installSkills(flags);
      break;

    default:
      console.error(
        [
          "Usage: hub <command> [options]",
          "",
          "Commands:",
          "  mcp [--cwd <dir>] [--db <path>]                                          Start the MCP stdio server",
          "  await --name <id> [--specialty <tag>] [--session <id>] [--cwd <dir>] [--db <path>] [--timeout <s>]",
          "  await-reports --tasks <id1,id2> [--any] [--cwd <dir>] [--db <path>] [--timeout <s>]",
          "  await-answer --question <q-id> [--session <id>] [--cwd <dir>] [--db <path>] [--timeout <s>]",
          "  status [--all] [--cwd <dir>] [--db <path>]                               Show agents, tasks, questions, and locks",
          "  watch [--all] [--cwd <dir>] [--db <path>]                                Live terminal dashboard (refreshes every 1s)",
          "  reset [--all] [--cwd <dir>] [--db <path>]                                Clear workspace state",
          "  install-skills [--workspace <dir>] [--out <dir>]                         Install $orch and $exec skills",
        ].join("\n"),
      );
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error("[hub] Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
