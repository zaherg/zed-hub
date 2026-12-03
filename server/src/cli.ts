#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  claimNextTask,
  DEFAULT_DB_PATH,
  getQuestionById,
  getSessionStatus,
  getTasksByIds,
  listAgents,
  listFileLocks,
  listOpenQuestions,
  listTasks,
  openHubDb,
  resetWorkspace,
  touchAgent,
} from "./db";
import { getGitContext } from "./git";
import { runMcpStdioServer } from "./mcp";
import { buildExecutorPrompt, buildOrchestratorPrompt } from "./prompts";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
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
        `  ${a.name.padEnd(24)} ${a.role.padEnd(13)} ${a.model.padEnd(18)} ${(a.branch ?? "-").padEnd(16)} ${state}${spec}${ws}`,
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
        `  ${t.id.padEnd(14)} ${t.assignee.padEnd(24)} ${t.status.padEnd(12)} ${t.title}${rev}`,
      );
    }
  }

  if (questions.length > 0) {
    lines.push("");
    lines.push("OPEN QUESTIONS");
    for (const q of questions) {
      lines.push(`  ${q.id.padEnd(12)} ${q.asked_by.padEnd(24)} ${q.question}`);
    }
  }

  if (locks.length > 0) {
    lines.push("");
    lines.push("FILE LOCKS");
    for (const l of locks) {
      lines.push(`  ${l.owner.padEnd(24)} ${l.file_path}`);
    }
  }

  return lines.join("\n");
}

function installSkills(args: string[]) {
  const workspaceDir = parseFlag(args, "--workspace");
  const targets = workspaceDir
    ? [join(resolve(workspaceDir), ".agents", "skills")]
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
    "# $orch — Hub Orchestrator",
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
    "# $exec — Hub Executor",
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
    console.log(`Installed /orch and /exec skills -> ${base}`);
  }
}

async function runAwaitTask(args: string[], cwd: string, dbPath?: string) {
  const name = parseFlag(args, "--name");
  if (!name) {
    console.error("Usage: hub await --name <executor-name> [--specialty <tag>] [--cwd <dir>] [--timeout <seconds>]");
    process.exit(1);
  }
  const specialty = parseFlag(args, "--specialty");
  const timeoutRaw = Number(parseFlag(args, "--timeout") ?? "0");
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw * 1000 : 0;

  const db = openHubDb(dbPath);
  const git = getGitContext(cwd);
  const startedAt = Date.now();
  const deadline = timeoutMs > 0 ? startedAt + timeoutMs : Infinity;
  let lastHeartbeat = 0;

  const stop = () => {
    db.close();
    process.exit(130);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (Date.now() < deadline) {
    const now = Date.now();
    if (now - lastHeartbeat >= 20_000) {
      touchAgent(db, git.workspaceKey, name);
      lastHeartbeat = now;
    }

    const task = claimNextTask(db, git.workspaceKey, name, specialty);
    if (task) {
      db.close();
      console.log(
        JSON.stringify(
          {
            status: "assigned",
            task: {
              id: task.id,
              title: task.title,
              instructions: task.instructions,
              revision: task.revision,
              reviewFeedback: task.review_feedback,
              files: task.files_json ? JSON.parse(task.files_json) : [],
              assignedBy: task.assigned_by,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    const sess = getSessionStatus(db, git.workspaceKey);
    if (sess?.status === "done" && sess.updated_at >= startedAt) {
      db.close();
      console.log(
        JSON.stringify(
          {
            status: "session_done",
            summary: sess.summary,
            message: "Orchestrator finished the session. Stop looping.",
          },
          null,
          2,
        ),
      );
      return;
    }

    await Bun.sleep(400);
  }

  db.close();
  console.log(JSON.stringify({ status: "idle" }));
}

async function runAwaitReports(args: string[], cwd: string, dbPath?: string) {
  const tasksRaw = parseFlag(args, "--tasks");
  if (!tasksRaw) {
    console.error("Usage: hub await-reports --tasks <id1,id2,...> [--any] [--cwd <dir>] [--timeout <seconds>]");
    process.exit(1);
  }
  const taskIds = tasksRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (taskIds.length === 0) {
    console.error("Error: --tasks must include at least one task ID");
    process.exit(1);
  }

  const anyMode = args.includes("--any");
  const timeoutRaw = Number(parseFlag(args, "--timeout") ?? "0");
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw * 1000 : 0;

  const db = openHubDb(dbPath);
  const git = getGitContext(cwd);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;

  const stop = () => {
    db.close();
    process.exit(130);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const formatRows = (rows: ReturnType<typeof getTasksByIds>) =>
    rows.map((r) => ({
      taskId: r.id,
      assignee: r.assignee,
      title: r.title,
      status: r.status,
      revision: r.revision,
      report: r.report_json ? JSON.parse(r.report_json) : null,
    }));

  while (Date.now() < deadline) {
    const openQuestions = listOpenQuestions(db, git.workspaceKey);
    if (openQuestions.length > 0) {
      const current = getTasksByIds(db, git.workspaceKey, taskIds);
      db.close();
      console.log(
        JSON.stringify(
          {
            status: "question",
            openQuestions: openQuestions.map((q) => ({
              questionId: q.id,
              taskId: q.task_id,
              askedBy: q.asked_by,
              question: q.question,
              context: q.context,
            })),
            reports: formatRows(current),
            nextAction:
              "Answer each question via `answer_question`, then re-run `hub await-reports` to continue waiting for task completion.",
          },
          null,
          2,
        ),
      );
      return;
    }

    const rows = getTasksByIds(db, git.workspaceKey, taskIds);
    const isFinished = (r: { status: string }) =>
      r.status === "completed" || r.status === "failed" || r.status === "approved";
    const ready = anyMode
      ? rows.some(isFinished)
      : rows.length === taskIds.length && rows.every(isFinished);

    if (ready) {
      db.close();
      console.log(JSON.stringify({ status: "done", reports: formatRows(rows) }, null, 2));
      return;
    }

    await Bun.sleep(400);
  }

  const partial = getTasksByIds(db, git.workspaceKey, taskIds);
  db.close();
  console.log(JSON.stringify({ status: "pending", reports: formatRows(partial) }, null, 2));
}

async function runAwaitAnswer(args: string[], cwd: string, dbPath?: string) {
  const questionId = parseFlag(args, "--question");
  if (!questionId) {
    console.error("Usage: hub await-answer --question <q-id> [--cwd <dir>] [--timeout <seconds>]");
    process.exit(1);
  }
  const timeoutRaw = Number(parseFlag(args, "--timeout") ?? "0");
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw * 1000 : 0;

  const db = openHubDb(dbPath);
  const git = getGitContext(cwd);
  const startedAt = Date.now();
  const deadline = timeoutMs > 0 ? startedAt + timeoutMs : Infinity;

  const stop = () => {
    db.close();
    process.exit(130);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (Date.now() < deadline) {
    const q = getQuestionById(db, git.workspaceKey, questionId);
    if (!q) {
      db.close();
      console.error(`Question not found: ${questionId}`);
      process.exit(1);
    }
    if (q.status === "answered") {
      db.close();
      console.log(
        JSON.stringify(
          {
            status: "answered",
            questionId: q.id,
            answer: q.answer,
            answeredBy: q.answered_by,
          },
          null,
          2,
        ),
      );
      return;
    }

    const sess = getSessionStatus(db, git.workspaceKey);
    if (sess?.status === "done" && sess.updated_at >= startedAt) {
      db.close();
      console.log(
        JSON.stringify({ status: "session_done", summary: sess.summary }, null, 2),
      );
      return;
    }

    await Bun.sleep(400);
  }

  db.close();
  console.log(JSON.stringify({ status: "pending", questionId }));
}

async function main() {
  const [cmd, ...rest] = Bun.argv.slice(2);
  const cwd = parseFlag(rest, "--cwd") ?? process.cwd();
  const dbPath = parseFlag(rest, "--db");
  const all = rest.includes("--all");

  switch (cmd) {
    case "mcp":
      await runMcpStdioServer({ cwd, dbPath });
      break;

    case "await":
      await runAwaitTask(rest, cwd, dbPath);
      break;

    case "await-reports":
      await runAwaitReports(rest, cwd, dbPath);
      break;

    case "await-answer":
      await runAwaitAnswer(rest, cwd, dbPath);
      break;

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
      setInterval(render, 1000);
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
      installSkills(rest);
      break;

    default:
      console.error(
        [
          "Usage: hub <command> [options]",
          "",
          "Commands:",
          "  mcp [--cwd <dir>] [--db <path>]                        Start the MCP stdio coordination server",
          "  await --name <id> [--specialty <tag>] [--timeout <s>]   Block until a task arrives (default: no timeout)",
          "  await-reports --tasks <id1,id2> [--any] [--timeout <s>] Block until tasks finish or a question arrives",
          "  await-answer --question <q-id> [--timeout <s>]          Block until orchestrator answers a question",
          "  status [--all]                                         Show connected agents, tasks, and locks",
          "  watch [--all]                                          Live terminal dashboard (refreshes every 1s)",
          "  reset [--all]                                          Clear tasks, agents, and locks",
          "  install-skills [--workspace <dir>]                     Install $orch and $exec skills for agy & ACP agents",
        ].join("\n"),
      );
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error("[hub] Fatal error:", err);
  process.exit(1);
});
