import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  answerQuestion,
  approveTask,
  claimFiles,
  claimNextTask,
  createQuestion,
  createTask,
  getQuestionById,
  getSessionStatus,
  getTasksByIds,
  listAgents,
  listFileLocks,
  listOpenQuestions,
  openHubDb,
  releaseFiles,
  reportTask,
  requestTaskChanges,
  setSessionStatus,
  touchAgent,
  upsertAgent,
} from "./db";
import { getGitContext } from "./git";
import { buildExecutorPrompt, buildOrchestratorPrompt } from "./prompts";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
}

function shellQuote(arg: string): string {
  return /^[a-zA-Z0-9._/:=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function getHubCliPrefix(): string[] {
  const isCompiledBinary = !process.execPath.endsWith("/bun") && !process.execPath.endsWith("\\bun.exe");
  return isCompiledBinary
    ? [process.execPath]
    : [process.execPath, "run", Bun.argv[1] || "src/cli.ts"];
}

function formatHubCommand(subcmd: string, args: string[], dbPath?: string): string {
  const fullArgs = dbPath ? [...args, "--db", dbPath] : args;
  return [...getHubCliPrefix(), subcmd, ...fullArgs].map(shellQuote).join(" ");
}

function getDefaultTimeout(envKey: string, fallback: number): number {
  const raw = process.env[envKey];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 5 && n <= 45 ? n : fallback;
}

export function createHubMcpServer(opts: { cwd: string; dbPath?: string }) {
  const db = openHubDb(opts.dbPath);
  // Keep well under Zed's 60s context_server tools/call timeout.
  const defaultPollTimeout = getDefaultTimeout("HUB_POLL_TIMEOUT_SECONDS", 25);
  const requireWorktree = process.env.HUB_REQUIRE_WORKTREE === "true";

  const server = new McpServer({
    name: "hub",
    version: "0.1.0",
  });

  // Remember the resolved project directory and specialty for this MCP process
  let sessionDir: string | null = null;
  let sessionSpecialty: string | null = null;
  let rootsChecked = false;

  const resolveProjectDir = async (explicitWorkspace?: string): Promise<string> => {
    if (explicitWorkspace?.trim()) {
      sessionDir = explicitWorkspace.trim();
      return sessionDir;
    }
    if (sessionDir) return sessionDir;

    // 1. Try MCP roots/list from the host (Zed advertises open workspace roots)
    if (!rootsChecked && server.server.getClientCapabilities()?.roots) {
      rootsChecked = true;
      try {
        const res = await Promise.race([
          server.server.listRoots(),
          new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        const firstFileRoot = res?.roots?.find((r) => r.uri.startsWith("file://"));
        if (firstFileRoot) {
          sessionDir = fileURLToPath(firstFileRoot.uri);
          return sessionDir;
        }
      } catch {
        // Fall through to opts.cwd
      }
    }

    return opts.cwd;
  };

  const getProviderName = (): string => {
    const info = server.server.getClientVersion();
    return info?.name ? slugify(info.name) : "acp-agent";
  };

  const buildAutoName = (
    git: ReturnType<typeof getGitContext>,
    role: "orchestrator" | "executor",
    model?: string,
    specialty?: string,
  ): string => {
    const provider = getProviderName();
    const parts = [
      role === "orchestrator" ? "orch" : "exec",
      specialty ? slugify(specialty) : model ? slugify(model) : provider,
    ];
    if (git.isWorktree && git.branch && git.branch !== "HEAD") {
      parts.push(slugify(git.branch));
    }
    return parts.filter(Boolean).join("-");
  };

  // --- MCP Prompts (/orch and /exec across MCP-prompt-capable Zed & ACP agents) ---

  server.prompt(
    "orch",
    "Become the Orchestrator for this workspace using the currently selected model",
    {
      goal: z.string().optional().describe("Optional goal or task to orchestrate"),
    },
    async ({ goal }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: buildOrchestratorPrompt(goal),
          },
        },
      ],
    }),
  );

  server.prompt(
    "exec",
    "Become an Executor for this workspace using the currently selected model",
    {
      specialty: z
        .string()
        .optional()
        .describe("Optional specialty tag (e.g. backend, tests, ui)"),
    },
    async ({ specialty }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: buildExecutorPrompt(specialty),
          },
        },
      ],
    }),
  );

  // --- MCP Tools ---

  server.tool(
    "become_orchestrator",
    "Invoke immediately when the user writes '$orch', 'orch', or '/orch'. Registers this thread as the Hub Orchestrator and returns online executors plus protocol instructions.",
    {
      name: z.string().optional().describe("Optional custom name; auto-generated if omitted"),
      model: z
        .string()
        .optional()
        .describe("Model name currently running in this thread, if known"),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project/repo root (recommended so all threads share the exact same workspace)"),
    },
    async ({ name, model, workspace }) => {
      const projectDir = await resolveProjectDir(workspace);
      const git = getGitContext(projectDir);
      const provider = getProviderName();
      const agentName = name?.trim() || buildAutoName(git, "orchestrator", model);

      setSessionStatus(db, git.workspaceKey, "active", null);

      const registered = upsertAgent(db, {
        workspace: git.workspaceKey,
        name: agentName,
        role: "orchestrator",
        provider,
        model: model?.trim() || "selected",
        specialty: null,
        branch: git.branch,
        worktree_path: git.worktreePath,
        status: "busy",
      });

      const online = listAgents(db, git.workspaceKey);
      const executors = online.filter((a) => a.role === "executor");

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                registered,
                repo: git.repoName,
                workspaceDir: git.worktreePath,
                onlineExecutors: executors,
                note:
                  executors.length === 0
                    ? "No executors are registered yet. You can still queue tasks by specialty (e.g. 'ui') or '*' and start $exec afterward."
                    : `${executors.length} executor(s) online and ready.`,
                protocol: buildOrchestratorPrompt(),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "become_executor",
    "Invoke immediately when the user writes '$exec', 'exec', or '/exec'. Registers this thread as a Hub Executor (auto-detecting provider, branch, and worktree) and returns the task loop protocol.",
    {
      name: z.string().optional().describe("Optional custom name; auto-generated if omitted"),
      model: z
        .string()
        .optional()
        .describe("Model name currently running in this thread, if known"),
      specialty: z
        .string()
        .optional()
        .describe("Optional specialty hint (e.g. tests, frontend, fast)"),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project/repo root or worktree (recommended so all threads share the exact same workspace)"),
    },
    async ({ name, model, specialty, workspace }) => {
      const projectDir = await resolveProjectDir(workspace);
      const git = getGitContext(projectDir);
      const provider = getProviderName();
      const agentName = name?.trim() || buildAutoName(git, "executor", model, specialty);
      sessionSpecialty = specialty?.trim() || null;

      const registered = upsertAgent(db, {
        workspace: git.workspaceKey,
        name: agentName,
        role: "executor",
        provider,
        model: model?.trim() || "selected",
        specialty: sessionSpecialty,
        branch: git.branch,
        worktree_path: git.worktreePath,
        status: "idle",
      });

      const worktreeWarning =
        requireWorktree && !git.isWorktree
          ? "WARNING: HUB_REQUIRE_WORKTREE is enabled, but this thread is on the main checkout. Use claim_files before editing or open this thread in a Zed Git Worktree."
          : null;

      const awaitArgs = ["--name", agentName, "--cwd", git.worktreePath];
      if (sessionSpecialty) {
        awaitArgs.push("--specialty", sessionSpecialty);
      }
      const awaitCommand = formatHubCommand("await", awaitArgs, opts.dbPath);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                registered,
                repo: git.repoName,
                isWorktree: git.isWorktree,
                worktreeWarning,
                awaitCommand,
                nextAction: `Run \`${awaitCommand}\` in your terminal tool (waits indefinitely with zero tokens until a task arrives or the session finishes). If terminal commands are unavailable, fall back to wait_for_task.`,
                protocol: buildExecutorPrompt(specialty),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "list_agents",
    "List orchestrator and executor threads connected to this workspace",
    {
      includeStale: z.boolean().optional().default(false),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ includeStale, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const agents = listAgents(db, git.workspaceKey, undefined, includeStale);
      const locks = listFileLocks(db, git.workspaceKey);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                repo: git.repoName,
                workspaceKey: git.workspaceKey,
                agents,
                activeFileLocks: locks,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "assign_task",
    "Assign a scoped task to a specific executor name or '*' for any available executor",
    {
      assignee: z
        .string()
        .describe("Target executor name from list_agents, or '*' for any available executor"),
      title: z.string().describe("Short task summary"),
      instructions: z.string().describe("Detailed, self-contained instructions for the executor"),
      files: z
        .array(z.string())
        .optional()
        .describe("Optional list of target file paths for this task"),
      assignedBy: z.string().optional().describe("Optional orchestrator name"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ assignee, title, instructions, files, assignedBy, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      setSessionStatus(db, git.workspaceKey, "active", null);
      const task = createTask(db, {
        workspace: git.workspaceKey,
        assignee,
        assignedBy,
        title,
        instructions,
        files,
      });

      const awaitReportsCommand = formatHubCommand(
        "await-reports",
        ["--tasks", task.id, "--cwd", git.worktreePath],
        opts.dbPath,
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId: task.id,
                assignee: task.assignee,
                status: task.status,
                title: task.title,
                awaitReportsCommand,
                tip: "When waiting for multiple tasks, pass comma-separated IDs to --tasks (add --any to wake on the first completed task).",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "wait_for_task",
    "Executor long-polls for the next queued task assigned to it (or '*') and atomically claims it",
    {
      name: z.string().describe("Your executor name returned by become_executor"),
      timeoutSeconds: z
        .number()
        .min(5)
        .max(45)
        .optional()
        .describe(`Long-poll timeout in seconds (5-45, default ${defaultPollTimeout}; kept under Zed's 60s MCP limit)`),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ name, timeoutSeconds, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const timeout = timeoutSeconds ?? defaultPollTimeout;
      const deadline = Date.now() + timeout * 1000;
      let lastHeartbeat = 0;

      while (Date.now() < deadline) {
        const now = Date.now();
        if (now - lastHeartbeat >= 10_000) {
          touchAgent(db, git.workspaceKey, name);
          lastHeartbeat = now;
        }
        const task = claimNextTask(db, git.workspaceKey, name, sessionSpecialty);
        if (task) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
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
              },
            ],
          };
        }
        const sess = getSessionStatus(db, git.workspaceKey);
        if (sess?.status === "done") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "session_done",
                  summary: sess.summary,
                  message: "Orchestrator finished the session. Stop looping.",
                }),
              },
            ],
          };
        }
        await Bun.sleep(250);
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "idle",
              message: "No queued tasks arrived before timeout. Call wait_for_task again or pause.",
            }),
          },
        ],
      };
    },
  );

  server.tool(
    "report_result",
    "Executor reports task completion or failure back to the orchestrator and releases its file locks",
    {
      taskId: z.string(),
      name: z.string().describe("Your executor name"),
      status: z.enum(["completed", "failed"]),
      summary: z.string().describe("Concise summary of what was implemented, tested, or failed"),
      filesChanged: z.array(z.string()).optional().default([]),
      commitHash: z.string().optional().describe("Optional git commit hash; auto-detected if omitted"),
      blockers: z.string().optional().describe("Optional blocker details if failed"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ taskId, name, status, summary, filesChanged, commitHash, blockers, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const updated = reportTask(db, {
        workspace: git.workspaceKey,
        taskId,
        name,
        status,
        summary,
        branch: git.branch,
        commitHash: commitHash ?? git.headCommit,
        filesChanged,
        blockers,
      });

      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Task not found in this workspace: ${taskId}` }],
        };
      }

      const awaitArgs = ["--name", name, "--cwd", git.worktreePath];
      if (sessionSpecialty) {
        awaitArgs.push("--specialty", sessionSpecialty);
      }
      const awaitCommand = formatHubCommand("await", awaitArgs, opts.dbPath);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId: updated.id,
                status: updated.status,
                branch: git.branch,
                commitHash: commitHash ?? git.headCommit,
                awaitCommand,
                nextAction: `Run \`${awaitCommand}\` in your terminal tool to wait indefinitely for the next task (or fall back to wait_for_task).`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "ask_orchestrator",
    "Executor asks the Orchestrator a question when requirements or design decisions are unclear (instead of blocking on the human user)",
    {
      name: z.string().describe("Your executor name"),
      question: z.string().describe("Clear, concise question for the orchestrator"),
      taskId: z.string().optional().describe("Current task ID, if applicable"),
      context: z
        .string()
        .optional()
        .describe("Optional file paths, options considered, or error snippets"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ name, question, taskId, context, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const q = createQuestion(db, {
        workspace: git.workspaceKey,
        taskId: taskId ?? null,
        askedBy: name,
        question,
        context: context ?? null,
      });

      const awaitAnswerCommand = formatHubCommand(
        "await-answer",
        ["--question", q.id, "--cwd", git.worktreePath],
        opts.dbPath,
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                questionId: q.id,
                status: q.status,
                awaitAnswerCommand,
                nextAction: `Run \`${awaitAnswerCommand}\` in your terminal tool to wait indefinitely with zero tokens until the orchestrator answers (or fall back to wait_for_answer).`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "wait_for_answer",
    "Fallback MCP long-poll for an executor waiting on an answer to a question (prefer CLI hub await-answer when terminal is available)",
    {
      questionId: z.string(),
      timeoutSeconds: z
        .number()
        .min(5)
        .max(45)
        .optional()
        .describe(`Long-poll timeout in seconds (5-45, default ${defaultPollTimeout})`),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ questionId, timeoutSeconds, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const timeout = timeoutSeconds ?? defaultPollTimeout;
      const deadline = Date.now() + timeout * 1000;

      while (Date.now() < deadline) {
        const q = getQuestionById(db, git.workspaceKey, questionId);
        if (!q) {
          return {
            isError: true,
            content: [{ type: "text", text: `Question not found: ${questionId}` }],
          };
        }
        if (q.status === "answered") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "answered",
                    questionId: q.id,
                    answer: q.answer,
                    answeredBy: q.answered_by,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        await Bun.sleep(250);
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "pending",
              questionId,
              message: "Orchestrator has not answered yet. Wait again.",
            }),
          },
        ],
      };
    },
  );

  server.tool(
    "answer_question",
    "Orchestrator answers an open question from an executor so the executor wakes up and continues immediately",
    {
      questionId: z.string(),
      answer: z.string().describe("Direct, actionable answer for the executor"),
      answeredBy: z.string().optional().describe("Optional orchestrator name"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ questionId, answer, answeredBy, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const updated = answerQuestion(db, {
        workspace: git.workspaceKey,
        questionId,
        answer,
        answeredBy: answeredBy ?? null,
      });

      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Question not found: ${questionId}` }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                questionId: updated.id,
                askedBy: updated.asked_by,
                status: updated.status,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "request_changes",
    "Orchestrator rejects/reviews a completed task and sends specific requested changes back to the executor to fix (increments revision and wakes the executor immediately)",
    {
      taskId: z.string().describe("Task ID to send back for revision"),
      feedback: z
        .string()
        .describe("Concrete, actionable list of review findings and required fixes"),
      files: z
        .array(z.string())
        .optional()
        .describe("Optional updated list of files to modify"),
      assignee: z
        .string()
        .optional()
        .describe("Optional override if reassigning to a different executor; defaults to original executor"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ taskId, feedback, files, assignee, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      setSessionStatus(db, git.workspaceKey, "active", null);
      const updated = requestTaskChanges(db, {
        workspace: git.workspaceKey,
        taskId,
        feedback,
        files,
        assignee,
      });

      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Task not found in this workspace: ${taskId}` }],
        };
      }

      const awaitReportsCommand = formatHubCommand(
        "await-reports",
        ["--tasks", updated.id, "--cwd", git.worktreePath],
        opts.dbPath,
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId: updated.id,
                assignee: updated.assignee,
                status: updated.status,
                revision: updated.revision,
                awaitReportsCommand,
                nextAction: `Run \`${awaitReportsCommand}\` to wait indefinitely with zero tokens until the executor submits revision ${updated.revision}.`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "approve_task",
    "Orchestrator approves a task after reviewing its diff, code quality, and test results",
    {
      taskId: z.string(),
      notes: z.string().optional().describe("Optional review approval notes"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ taskId, notes, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const updated = approveTask(db, {
        workspace: git.workspaceKey,
        taskId,
        notes,
      });

      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Task not found in this workspace: ${taskId}` }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId: updated.id,
                assignee: updated.assignee,
                status: updated.status,
                revision: updated.revision,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "finish_session",
    "Orchestrator signals that all work is complete so any waiting executor threads exit cleanly",
    {
      summary: z.string().optional().describe("Optional final summary of completed work"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ summary, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const row = setSessionStatus(db, git.workspaceKey, "done", summary ?? null);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: row.status, summary: row.summary }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "wait_for_reports",
    "Orchestrator long-polls until all specified taskIds finish (completed or failed)",
    {
      taskIds: z.array(z.string()).min(1),
      timeoutSeconds: z
        .number()
        .min(5)
        .max(45)
        .optional()
        .describe(`Long-poll timeout in seconds (5-45, default ${defaultPollTimeout}; kept under Zed's 60s MCP limit)`),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ taskIds, timeoutSeconds, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const timeout = timeoutSeconds ?? defaultPollTimeout;
      const deadline = Date.now() + timeout * 1000;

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
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "question",
                    openQuestions,
                    reports: formatRows(current),
                    nextAction:
                      "Answer each open question with `answer_question`, then continue waiting for task completion.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const rows = getTasksByIds(db, git.workspaceKey, taskIds);
        const allDone =
          rows.length === taskIds.length &&
          rows.every((r) => r.status === "completed" || r.status === "failed" || r.status === "approved");

        if (allDone) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { status: "done", reports: formatRows(rows) },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        await Bun.sleep(300);
      }

      const partial = getTasksByIds(db, git.workspaceKey, taskIds);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "pending",
                message: "Some tasks are still running. Call wait_for_reports again to keep waiting.",
                reports: formatRows(partial),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "claim_files",
    "Claim advisory file locks when multiple executors share one checkout",
    {
      name: z.string(),
      files: z.array(z.string()).min(1),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ name, files, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const result = claimFiles(db, git.workspaceKey, name, files);
      return {
        isError: result.conflicts.length > 0,
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "release_files",
    "Release advisory file locks held by this executor",
    {
      name: z.string(),
      files: z.array(z.string()).optional(),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    async ({ name, files, workspace }) => {
      const git = getGitContext(await resolveProjectDir(workspace));
      const released = releaseFiles(db, git.workspaceKey, name, files);
      return {
        content: [{ type: "text", text: JSON.stringify({ released }) }],
      };
    },
  );

  return { server, db };
}

export async function runMcpStdioServer(opts: { cwd: string; dbPath?: string }) {
  const { server } = createHubMcpServer(opts);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
