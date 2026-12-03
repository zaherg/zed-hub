import type { Database } from "bun:sqlite";
import { watch, type FSWatcher } from "node:fs";
import {
  claimNextTask,
  ensureNotifyFile,
  getAgent,
  getDbPath,
  getQuestionById,
  getSessionStatus,
  getTasksByIds,
  isAgentAlive,
  listAgents,
  listOpenQuestions,
  touchAgent,
  type QuestionRow,
  type TaskRow,
} from "./db";

function parseJsonOrNull<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function formatAssignedTask(task: TaskRow) {
  return {
    id: task.id,
    sessionId: task.session_id,
    title: task.title,
    instructions: task.instructions,
    revision: task.revision,
    reviewFeedback: task.review_feedback,
    files: parseJsonOrNull<string[]>(task.files_json) ?? [],
    assignedBy: task.assigned_by,
  };
}

export function formatTaskReport(row: TaskRow) {
  return {
    taskId: row.id,
    sessionId: row.session_id,
    assignee: row.assignee,
    title: row.title,
    status: row.status,
    revision: row.revision,
    report: parseJsonOrNull<Record<string, unknown>>(row.report_json),
  };
}

export function formatOpenQuestion(q: QuestionRow) {
  return {
    questionId: q.id,
    sessionId: q.session_id,
    taskId: q.task_id,
    askedBy: q.asked_by,
    question: q.question,
    context: q.context,
  };
}

function isSessionFinishedForWaiter(
  sess: ReturnType<typeof getSessionStatus>,
  watchedSessionId: string | null,
  startedAt: number,
): boolean {
  if (!sess || sess.status !== "done") return false;
  if (watchedSessionId && sess.session_id === watchedSessionId) {
    return true;
  }
  return sess.updated_at >= startedAt;
}

/**
 * Event-driven DB signal watcher using stdlib `fs.watch` on `${dbPath}.notify`.
 * Wakes waiters on cross-process writes in ~1ms, with a fallback timer if an OS event is coalesced.
 */
class DbWakeWatcher {
  private watcher: FSWatcher | null = null;
  private pendingWake = false;
  private waiter: (() => void) | null = null;

  constructor(db: Database) {
    const dbPath = getDbPath(db);
    const notifyPath = dbPath ? ensureNotifyFile(dbPath) : null;
    if (!notifyPath) return;

    try {
      this.watcher = watch(notifyPath, () => {
        if (this.waiter) {
          const resolve = this.waiter;
          this.waiter = null;
          resolve();
        } else {
          this.pendingWake = true;
        }
      });
    } catch {
      this.watcher = null;
    }
  }

  async wait(fallbackMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    if (this.pendingWake) {
      this.pendingWake = false;
      return;
    }
    const ms = Math.max(1, fallbackMs);
    if (!this.watcher) {
      await Bun.sleep(Math.min(ms, 100));
      return;
    }

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        if (this.waiter === done) this.waiter = null;
        resolve();
      };
      this.waiter = done;
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
  }
}

export async function awaitTask(
  db: Database,
  opts: {
    workspace: string;
    name: string;
    specialty?: string | null;
    sessionId?: string | null;
    timeoutMs: number;
    heartbeatMs?: number;
    fallbackPollMs?: number;
    signal?: AbortSignal;
  },
) {
  const startedAt = Date.now();
  const deadline = opts.timeoutMs > 0 ? startedAt + opts.timeoutMs : Infinity;
  const heartbeatMs = opts.heartbeatMs ?? 20_000;
  const fallbackPollMs = opts.fallbackPollMs ?? 2_000;
  let lastHeartbeat = 0;
  const wake = new DbWakeWatcher(db);

  try {
    while (Date.now() < deadline && !opts.signal?.aborted) {
      const now = Date.now();
      if (now - lastHeartbeat >= heartbeatMs) {
        touchAgent(db, opts.workspace, opts.name);
        lastHeartbeat = now;
      }

      const task = claimNextTask(db, opts.workspace, opts.name, opts.specialty);
      if (task) {
        return { status: "assigned" as const, task: formatAssignedTask(task) };
      }

      const sess = getSessionStatus(db, opts.workspace);
      if (isSessionFinishedForWaiter(sess, opts.sessionId ?? null, startedAt)) {
        return {
          status: "session_done" as const,
          sessionId: sess?.session_id ?? null,
          summary: sess?.summary ?? null,
          message: "Orchestrator finished the session. Stop looping.",
        };
      }

      const remaining = deadline === Infinity ? fallbackPollMs : deadline - Date.now();
      if (remaining <= 0) break;
      await wake.wait(Math.min(fallbackPollMs, heartbeatMs, remaining), opts.signal);
    }
  } finally {
    wake.close();
  }

  return {
    status: "idle" as const,
    message: "No queued tasks arrived before timeout.",
  };
}

export async function awaitReports(
  db: Database,
  opts: {
    workspace: string;
    taskIds: string[];
    anyMode?: boolean;
    timeoutMs: number;
    fallbackPollMs?: number;
    signal?: AbortSignal;
  },
) {
  const uniqueIds = [...new Set(opts.taskIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return {
      status: "error" as const,
      error: "At least one task ID is required.",
      missingTaskIds: [] as string[],
    };
  }

  const initialRows = getTasksByIds(db, opts.workspace, uniqueIds);
  const foundIds = new Set(initialRows.map((r) => r.id));
  const missingTaskIds = uniqueIds.filter((id) => !foundIds.has(id));
  if (missingTaskIds.length > 0) {
    return {
      status: "error" as const,
      error: `Task(s) not found in this workspace: ${missingTaskIds.join(", ")}`,
      missingTaskIds,
    };
  }

  const sessionIds = [
    ...new Set(initialRows.map((r) => r.session_id).filter((s): s is string => Boolean(s))),
  ];
  const deadline = opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : Infinity;
  const fallbackPollMs = opts.fallbackPollMs ?? 2_000;
  const isFinished = (r: TaskRow) =>
    r.status === "completed" || r.status === "failed" || r.status === "approved";
  const wake = new DbWakeWatcher(db);

  try {
    while (Date.now() < deadline && !opts.signal?.aborted) {
      const openQuestions = listOpenQuestions(db, opts.workspace, {
        taskIds: uniqueIds,
        sessionIds,
      });
      if (openQuestions.length > 0) {
        const current = getTasksByIds(db, opts.workspace, uniqueIds);
        return {
          status: "question" as const,
          openQuestions: openQuestions.map(formatOpenQuestion),
          reports: current.map(formatTaskReport),
          nextAction:
            "Answer each question via `answer_question`, then continue waiting for task completion.",
        };
      }

      const rows = getTasksByIds(db, opts.workspace, uniqueIds);
      const ready = opts.anyMode
        ? rows.some(isFinished)
        : rows.length === uniqueIds.length && rows.every(isFinished);

      if (ready) {
        return {
          status: "done" as const,
          reports: rows.map(formatTaskReport),
        };
      }

      const now = Date.now();
      const stalledTasks = rows
        .filter((r) => r.status === "in_progress")
        .flatMap((r) => {
          const agent = getAgent(db, opts.workspace, r.assignee);
          if (!agent || isAgentAlive(agent, now)) return [];
          return [
            {
              taskId: r.id,
              assignee: r.assignee,
              title: r.title,
              reason: "Executor process is no longer running",
            },
          ];
        });

      if (stalledTasks.length > 0) {
        return {
          status: "stalled" as const,
          stalledTasks,
          reports: rows.map(formatTaskReport),
          nextAction:
            "Call `requeue_task` for each stalled task to release its locks and reassign it.",
        };
      }

      const remaining = deadline === Infinity ? fallbackPollMs : deadline - Date.now();
      if (remaining <= 0) break;
      await wake.wait(Math.min(fallbackPollMs, remaining), opts.signal);
    }
  } finally {
    wake.close();
  }

  const partial = getTasksByIds(db, opts.workspace, uniqueIds);
  return {
    status: "pending" as const,
    message: "Some tasks are still running.",
    reports: partial.map(formatTaskReport),
  };
}

export async function awaitAnswer(
  db: Database,
  opts: {
    workspace: string;
    questionId: string;
    sessionId?: string | null;
    timeoutMs: number;
    fallbackPollMs?: number;
    signal?: AbortSignal;
  },
) {
  const startedAt = Date.now();
  const deadline = opts.timeoutMs > 0 ? startedAt + opts.timeoutMs : Infinity;
  const fallbackPollMs = opts.fallbackPollMs ?? 2_000;
  const wake = new DbWakeWatcher(db);

  try {
    while (Date.now() < deadline && !opts.signal?.aborted) {
      const q = getQuestionById(db, opts.workspace, opts.questionId);
      if (!q) {
        return {
          status: "error" as const,
          error: `Question not found: ${opts.questionId}`,
        };
      }
      if (q.status === "answered") {
        return {
          status: "answered" as const,
          questionId: q.id,
          answer: q.answer,
          answeredBy: q.answered_by,
        };
      }

      const sess = getSessionStatus(db, opts.workspace);
      const watchedSession = opts.sessionId ?? q.session_id;
      if (isSessionFinishedForWaiter(sess, watchedSession, startedAt)) {
        return {
          status: "session_done" as const,
          sessionId: sess?.session_id ?? null,
          summary: sess?.summary ?? null,
        };
      }

      const allAgents = listAgents(db, opts.workspace, undefined, true);
      const orchestrators = allAgents.filter((a) => a.role === "orchestrator");
      if (orchestrators.length > 0 && orchestrators.every((a) => a.stale)) {
        return {
          status: "orchestrator_offline" as const,
          questionId: q.id,
          message: "Orchestrator process disconnected before answering.",
        };
      }

      const remaining = deadline === Infinity ? fallbackPollMs : deadline - Date.now();
      if (remaining <= 0) break;
      await wake.wait(Math.min(fallbackPollMs, remaining), opts.signal);
    }
  } finally {
    wake.close();
  }

  return {
    status: "pending" as const,
    questionId: opts.questionId,
    message: "Orchestrator has not answered yet.",
  };
}
