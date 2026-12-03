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
  finishSession,
  getOrCreateActiveSession,
  getSessionStatus,
  listAgents,
  listFileLocks,
  markAgentOffline,
  openHubDb,
  releaseFiles,
  reportTask,
  requestTaskChanges,
  requeueTask,
  startSession,
  upsertAgent,
} from "./db";
import { assertExistingDirectory, getGitContext } from "./git";
import { buildExecutorPrompt, buildOrchestratorPrompt } from "./prompts";
import { awaitAnswer, awaitReports, awaitTask, formatAssignedTask } from "./waiters";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 22);
}

function shellQuote(arg: string): string {
  return /^[a-zA-Z0-9._/:=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function getHubCliPrefix(): string[] {
  const isCompiledBinary =
    !process.execPath.endsWith("/bun") && !process.execPath.endsWith("\\bun.exe");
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
  return Number.isFinite(n) && n >= 1 && n <= 45 ? n : fallback;
}

function jsonText(payload: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

function errorText(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createHubMcpServer(opts: { cwd: string; dbPath?: string }) {
  const db = openHubDb(opts.dbPath);
  const defaultPollTimeout = getDefaultTimeout("HUB_POLL_TIMEOUT_SECONDS", 25);
  const requireWorktree = process.env.HUB_REQUIRE_WORKTREE === "true";

  const server = new McpServer({
    name: "hub",
    version: "0.1.0",
  });

  let sessionDir: string | null = null;
  let sessionSpecialty: string | null = null;
  let sessionAgentName: string | null = null;
  let sessionWorkspaceKey: string | null = null;
  let activeSessionId: string | null = null;
  let cleanedUp = false;

  const markOffline = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (sessionWorkspaceKey && sessionAgentName) {
      try {
        markAgentOffline(db, sessionWorkspaceKey, sessionAgentName, process.pid);
      } catch {
        // Ignore DB close races during shutdown
      }
    }
  };

  const resolveProjectDir = async (explicitWorkspace?: string): Promise<string> => {
    if (explicitWorkspace !== undefined) {
      const verified = assertExistingDirectory(explicitWorkspace);
      sessionDir = verified;
      return verified;
    }
    if (sessionDir) return sessionDir;

    if (server.server.getClientCapabilities()?.roots) {
      try {
        const res = await Promise.race([
          server.server.listRoots(),
          new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        const firstFileRoot = res?.roots?.find((r) => r.uri.startsWith("file://"));
        if (firstFileRoot) {
          const rootPath = assertExistingDirectory(fileURLToPath(firstFileRoot.uri));
          sessionDir = rootPath;
          return rootPath;
        }
      } catch {
        // Fall through to opts.cwd
      }
    }

    return opts.cwd;
  };

  const resolveGit = async (explicitWorkspace?: string, includeHead = false) => {
    const dir = await resolveProjectDir(explicitWorkspace);
    return getGitContext(dir, includeHead);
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
    parts.push(crypto.randomUUID().slice(0, 4));
    return parts.filter(Boolean).join("-");
  };

  const buildAwaitTaskCmd = (
    name: string,
    worktreePath: string,
    specialty: string | null,
    sessionId: string | null,
  ) => {
    const args = ["--name", name, "--cwd", worktreePath];
    if (specialty) args.push("--specialty", specialty);
    if (sessionId) args.push("--session", sessionId);
    return formatHubCommand("await", args, opts.dbPath);
  };

  const withBoundary = <TArgs>(
    fn: (args: TArgs) => Promise<ReturnType<typeof jsonText> | ReturnType<typeof errorText>>,
  ) => {
    return async (args: TArgs) => {
      try {
        return await fn(args);
      } catch (err) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    };
  };

  // --- MCP Prompts ---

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
          content: { type: "text", text: buildOrchestratorPrompt(goal) },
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
        .describe("Optional specialty tag (such as backend, tests, ui)"),
    },
    async ({ specialty }) => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: buildExecutorPrompt(specialty) },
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
      model: z.string().optional().describe("Model name currently running in this thread, if known"),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project/repo root (recommended so all threads share one workspace)"),
    },
    withBoundary(async ({ name, model, workspace }) => {
      const git = await resolveGit(workspace, true);
      const provider = getProviderName();
      const agentName = name?.trim() || buildAutoName(git, "orchestrator", model);
      sessionAgentName = agentName;
      sessionWorkspaceKey = git.workspaceKey;

      const sess = startSession(db, git.workspaceKey);
      activeSessionId = sess.session_id;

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
        pid: process.pid,
      });

      const online = listAgents(db, git.workspaceKey);
      const executors = online.filter((a) => a.role === "executor");

      return jsonText({
        sessionId: sess.session_id,
        registered,
        repo: git.repoName,
        workspaceDir: git.worktreePath,
        onlineExecutors: executors,
        nextAction:
          executors.length === 0
            ? "No executors online yet. Plan and call assign_task by specialty (such as 'ui') or '*' and wait via awaitReportsCommand."
            : `${executors.length} executor(s) online. Plan and dispatch tasks via assign_task now (no need to call list_agents again).`,
      });
    }),
  );

  server.tool(
    "become_executor",
    "Invoke immediately when the user writes '$exec', 'exec', or '/exec'. Registers this thread as a Hub Executor (auto-detecting provider, branch, and worktree) and returns the task loop protocol.",
    {
      name: z.string().optional().describe("Optional custom name; auto-generated if omitted"),
      model: z.string().optional().describe("Model name currently running in this thread, if known"),
      specialty: z.string().optional().describe("Optional specialty hint (such as tests, ui, backend)"),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project/repo root or worktree (recommended so all threads share one workspace)"),
    },
    withBoundary(async ({ name, model, specialty, workspace }) => {
      const git = await resolveGit(workspace, true);
      const provider = getProviderName();
      const agentName = name?.trim() || buildAutoName(git, "executor", model, specialty);
      sessionAgentName = agentName;
      sessionWorkspaceKey = git.workspaceKey;
      sessionSpecialty = specialty?.trim() || null;

      const sess = getSessionStatus(db, git.workspaceKey);
      activeSessionId = sess?.status === "active" ? sess.session_id : null;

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
        pid: process.pid,
      });

      const worktreeWarning =
        requireWorktree && !git.isWorktree
          ? "WARNING: HUB_REQUIRE_WORKTREE is enabled, but this thread is on the main checkout. Use claim_files before editing or open this thread in a Zed Git Worktree."
          : null;

      // Immediately claim any already-queued task to avoid an extra LLM turn in queue-first runs.
      const claimed = claimNextTask(db, git.workspaceKey, agentName, sessionSpecialty);
      if (claimed) {
        activeSessionId = claimed.session_id ?? activeSessionId;
        const awaitCommand = buildAwaitTaskCmd(
          agentName,
          git.worktreePath,
          sessionSpecialty,
          activeSessionId,
        );
        return jsonText({
          registered: { ...registered, status: "busy" },
          repo: git.repoName,
          isWorktree: git.isWorktree,
          worktreeWarning,
          assignedTask: formatAssignedTask(claimed),
          awaitCommand,
          nextAction:
            "A queued task was claimed immediately in `assignedTask`. Implement it now and call report_result when done.",
        });
      }

      const awaitCommand = buildAwaitTaskCmd(
        agentName,
        git.worktreePath,
        sessionSpecialty,
        activeSessionId,
      );

      return jsonText({
        registered,
        repo: git.repoName,
        isWorktree: git.isWorktree,
        worktreeWarning,
        awaitCommand,
        nextAction: `Run \`${awaitCommand}\` in your terminal tool to wait indefinitely until a task arrives or the session finishes. Fall back to wait_for_task if terminal commands are unavailable.`,
      });
    }),
  );

  server.tool(
    "list_agents",
    "List orchestrator and executor threads connected to this workspace",
    {
      includeStale: z.boolean().optional().default(false),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ includeStale, workspace }) => {
      const git = await resolveGit(workspace);
      const agents = listAgents(db, git.workspaceKey, undefined, includeStale);
      const locks = listFileLocks(db, git.workspaceKey);
      const session = getSessionStatus(db, git.workspaceKey);
      return jsonText({
        repo: git.repoName,
        workspaceKey: git.workspaceKey,
        session,
        agents,
        activeFileLocks: locks,
      });
    }),
  );

  server.tool(
    "assign_task",
    "Assign a scoped task to a specific executor name, specialty tag, or '*' for any available executor",
    {
      assignee: z.string().describe("Target executor name, specialty tag, or '*'"),
      title: z.string().describe("Short task summary"),
      instructions: z
        .string()
        .describe(
          "Compact self-contained brief (no chat history): Goal (1-2 sentences), Files and symbols to edit/follow, bulleted Requirements and edge cases, Non-goals, and exact Verify commands",
        ),
      files: z.array(z.string()).optional().describe("Target file paths for this task (recommended so executors skip search turns)"),
      assignedBy: z.string().optional().describe("Optional orchestrator name"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ assignee, title, instructions, files, assignedBy, workspace }) => {
      const git = await resolveGit(workspace);
      const sess = getOrCreateActiveSession(db, git.workspaceKey);
      activeSessionId = sess.session_id;

      const task = createTask(db, {
        workspace: git.workspaceKey,
        sessionId: sess.session_id,
        assignee,
        assignedBy: assignedBy ?? sessionAgentName ?? undefined,
        title,
        instructions,
        files,
      });

      const awaitReportsCommand = formatHubCommand(
        "await-reports",
        ["--tasks", task.id, "--cwd", git.worktreePath],
        opts.dbPath,
      );

      return jsonText({
        taskId: task.id,
        sessionId: task.session_id,
        assignee: task.assignee,
        status: task.status,
        title: task.title,
        awaitReportsCommand,
        tip: "Pass comma-separated IDs to --tasks to wait on multiple tasks, or add --any to wake on the first completion.",
      });
    }),
  );

  server.tool(
    "wait_for_task",
    "Fallback MCP long-poll for an executor waiting on the next queued task (prefer CLI hub await when terminal is available)",
    {
      name: z.string().describe("Your executor name returned by become_executor"),
      timeoutSeconds: z
        .number()
        .min(1)
        .max(45)
        .optional()
        .describe(`Long-poll timeout in seconds (1-45, default ${defaultPollTimeout}; kept under Zed's 60s MCP limit)`),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ name, timeoutSeconds, workspace }) => {
      const git = await resolveGit(workspace);
      const result = await awaitTask(db, {
        workspace: git.workspaceKey,
        name,
        specialty: sessionSpecialty,
        sessionId: activeSessionId,
        timeoutMs: (timeoutSeconds ?? defaultPollTimeout) * 1000,
        heartbeatMs: 10_000,
      });
      if (result.status === "assigned" && result.task.sessionId) {
        activeSessionId = result.task.sessionId;
      }
      return jsonText(result);
    }),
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
    withBoundary(async ({ taskId, name, status, summary, filesChanged, commitHash, blockers, workspace }) => {
      const git = await resolveGit(workspace, true);
      const res = reportTask(db, {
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

      if (!res.ok) return errorText(res.error);

      const taskSessionId = res.value.session_id ?? activeSessionId;
      activeSessionId = taskSessionId;
      const awaitCommand = buildAwaitTaskCmd(
        name,
        git.worktreePath,
        sessionSpecialty,
        taskSessionId,
      );

      return jsonText({
        taskId: res.value.id,
        status: res.value.status,
        revision: res.value.revision,
        branch: git.branch,
        commitHash: commitHash ?? git.headCommit,
        awaitCommand,
        nextAction: `Run \`${awaitCommand}\` in your terminal tool to wait indefinitely for review feedback or the next task.`,
      });
    }),
  );

  server.tool(
    "ask_orchestrator",
    "Executor asks the Orchestrator a question when requirements or design decisions are unclear",
    {
      name: z.string().describe("Your executor name"),
      question: z.string().describe("Clear, concise question for the orchestrator"),
      taskId: z.string().optional().describe("Current task ID, if applicable"),
      context: z
        .string()
        .optional()
        .describe(
          "Relevant file paths, concrete options with your recommendation, or error snippets so the orchestrator can answer without re-reading files",
        ),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ name, question, taskId, context, workspace }) => {
      const git = await resolveGit(workspace);
      const q = createQuestion(db, {
        workspace: git.workspaceKey,
        sessionId: activeSessionId,
        taskId: taskId ?? null,
        askedBy: name,
        question,
        context: context ?? null,
      });

      const args = ["--question", q.id, "--cwd", git.worktreePath];
      if (q.session_id) args.push("--session", q.session_id);
      const awaitAnswerCommand = formatHubCommand("await-answer", args, opts.dbPath);

      return jsonText({
        questionId: q.id,
        status: q.status,
        awaitAnswerCommand,
        nextAction: `Run \`${awaitAnswerCommand}\` in your terminal tool to wait indefinitely until the orchestrator answers (or fall back to wait_for_answer).`,
      });
    }),
  );

  server.tool(
    "wait_for_answer",
    "Fallback MCP long-poll for an executor waiting on an answer to a question (prefer CLI hub await-answer when terminal is available)",
    {
      questionId: z.string(),
      timeoutSeconds: z
        .number()
        .min(1)
        .max(45)
        .optional()
        .describe(`Long-poll timeout in seconds (1-45, default ${defaultPollTimeout})`),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ questionId, timeoutSeconds, workspace }) => {
      const git = await resolveGit(workspace);
      const result = await awaitAnswer(db, {
        workspace: git.workspaceKey,
        questionId,
        sessionId: activeSessionId,
        timeoutMs: (timeoutSeconds ?? defaultPollTimeout) * 1000,
      });
      if (result.status === "error") return errorText(result.error);
      return jsonText(result);
    }),
  );

  server.tool(
    "answer_question",
    "Orchestrator answers an open question from an executor so the executor wakes up and continues",
    {
      questionId: z.string(),
      answer: z.string().describe("Direct, actionable answer for the executor"),
      answeredBy: z.string().optional().describe("Optional orchestrator name"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ questionId, answer, answeredBy, workspace }) => {
      const git = await resolveGit(workspace);
      const updated = answerQuestion(db, {
        workspace: git.workspaceKey,
        questionId,
        answer,
        answeredBy: answeredBy ?? sessionAgentName ?? null,
      });
      if (!updated) return errorText(`Question not found: ${questionId}`);
      const awaitReportsCommand = updated.task_id
        ? formatHubCommand(
            "await-reports",
            ["--tasks", updated.task_id, "--cwd", git.worktreePath],
            opts.dbPath,
          )
        : undefined;
      return jsonText({
        questionId: updated.id,
        taskId: updated.task_id,
        askedBy: updated.asked_by,
        status: updated.status,
        ...(awaitReportsCommand
          ? {
              awaitReportsCommand,
              nextAction: `Run \`${awaitReportsCommand}\` (or pass all active task IDs) to keep waiting for executor completion.`,
            }
          : {}),
      });
    }),
  );

  server.tool(
    "request_changes",
    "Orchestrator sends specific review fixes back to the executor (increments revision, clears stale report, and wakes the executor)",
    {
      taskId: z.string().describe("Task ID to send back for revision"),
      feedback: z.string().describe("Concrete, actionable list of review findings and required fixes"),
      files: z.array(z.string()).optional().describe("Optional updated list of files to modify"),
      assignee: z.string().optional().describe("Optional override to reassign to a different executor"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ taskId, feedback, files, assignee, workspace }) => {
      const git = await resolveGit(workspace);
      const sess = getOrCreateActiveSession(db, git.workspaceKey);
      activeSessionId = sess.session_id;

      const res = requestTaskChanges(db, {
        workspace: git.workspaceKey,
        taskId,
        feedback,
        files,
        assignee,
      });
      if (!res.ok) return errorText(res.error);

      const awaitReportsCommand = formatHubCommand(
        "await-reports",
        ["--tasks", res.value.id, "--cwd", git.worktreePath],
        opts.dbPath,
      );

      return jsonText({
        taskId: res.value.id,
        assignee: res.value.assignee,
        status: res.value.status,
        revision: res.value.revision,
        awaitReportsCommand,
        nextAction: `Run \`${awaitReportsCommand}\` to wait indefinitely until the executor submits revision ${res.value.revision}.`,
      });
    }),
  );

  server.tool(
    "approve_task",
    "Orchestrator approves a completed task after reviewing its diff and tests",
    {
      taskId: z.string(),
      notes: z.string().optional().describe("Optional review approval notes"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ taskId, notes, workspace }) => {
      const git = await resolveGit(workspace);
      const res = approveTask(db, { workspace: git.workspaceKey, taskId, notes });
      if (!res.ok) return errorText(res.error);
      return jsonText({
        taskId: res.value.id,
        assignee: res.value.assignee,
        status: res.value.status,
        revision: res.value.revision,
      });
    }),
  );

  server.tool(
    "requeue_task",
    "Orchestrator re-queues a stuck in_progress or failed task (releases old executor's file locks) so another executor can claim it",
    {
      taskId: z.string(),
      assignee: z.string().optional().describe("New target executor name, specialty, or '*' (default '*')"),
      reason: z.string().optional().describe("Optional reason for requeueing"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ taskId, assignee, reason, workspace }) => {
      const git = await resolveGit(workspace);
      const res = requeueTask(db, { workspace: git.workspaceKey, taskId, assignee, reason });
      if (!res.ok) return errorText(res.error);
      return jsonText({
        taskId: res.value.id,
        assignee: res.value.assignee,
        status: res.value.status,
      });
    }),
  );

  server.tool(
    "finish_session",
    "Orchestrator marks the session done so any waiting executor threads exit cleanly",
    {
      summary: z.string().optional().describe("Optional final summary of completed work"),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ summary, workspace }) => {
      const git = await resolveGit(workspace);
      const row = finishSession(db, git.workspaceKey, summary ?? null);
      return jsonText({ sessionId: row.session_id, status: row.status, summary: row.summary });
    }),
  );

  server.tool(
    "wait_for_reports",
    "Fallback MCP long-poll until specified taskIds finish or an executor asks a question (prefer CLI hub await-reports when terminal is available)",
    {
      taskIds: z.array(z.string()).min(1),
      anyMode: z.boolean().optional().default(false),
      timeoutSeconds: z
        .number()
        .min(1)
        .max(45)
        .optional()
        .describe(`Long-poll timeout in seconds (1-45, default ${defaultPollTimeout}; kept under Zed's 60s MCP limit)`),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ taskIds, anyMode, timeoutSeconds, workspace }) => {
      const git = await resolveGit(workspace);
      const result = await awaitReports(db, {
        workspace: git.workspaceKey,
        taskIds,
        anyMode,
        timeoutMs: (timeoutSeconds ?? defaultPollTimeout) * 1000,
      });
      if (result.status === "error") return errorText(result.error);
      return jsonText(result);
    }),
  );

  server.tool(
    "claim_files",
    "Claim advisory file locks when multiple executors share one checkout (expired and stale locks are reaped automatically)",
    {
      name: z.string(),
      files: z.array(z.string()).min(1),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ name, files, workspace }) => {
      const git = await resolveGit(workspace);
      const result = claimFiles(db, git.workspaceKey, name, files);
      return jsonText(result, result.conflicts.length > 0);
    }),
  );

  server.tool(
    "release_files",
    "Release advisory file locks held by this executor",
    {
      name: z.string(),
      files: z.array(z.string()).optional(),
      workspace: z.string().optional().describe("Optional absolute path to the project/repo root"),
    },
    withBoundary(async ({ name, files, workspace }) => {
      const git = await resolveGit(workspace);
      const released = releaseFiles(db, git.workspaceKey, name, files);
      return jsonText({ released });
    }),
  );

  return { server, db, markOffline };
}

export async function runMcpStdioServer(opts: { cwd: string; dbPath?: string }) {
  const { server, db, markOffline } = createHubMcpServer(opts);
  const transport = new StdioServerTransport();
  const cleanup = () => {
    markOffline();
    try {
      db.close();
    } catch {
      // Already closed
    }
  };
  transport.onclose = cleanup;
  process.stdin.once("end", cleanup);
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.once("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  await server.connect(transport);
}
