import { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AgentRole = "orchestrator" | "executor";
export type AgentStatus = "idle" | "busy";
export type TaskStatus = "queued" | "in_progress" | "completed" | "failed" | "approved";

export interface AgentRow {
  workspace: string;
  name: string;
  role: AgentRole;
  provider: string;
  model: string;
  specialty: string | null;
  branch: string | null;
  worktree_path: string | null;
  status: AgentStatus;
  pid: number | null;
  last_seen: number;
}

export interface TaskRow {
  id: string;
  workspace: string;
  session_id: string | null;
  assignee: string;
  assigned_by: string | null;
  title: string;
  instructions: string;
  files_json: string | null;
  status: TaskStatus;
  report_json: string | null;
  revision: number;
  review_feedback: string | null;
  created_at: number;
  updated_at: number;
}

export interface FileLockRow {
  workspace: string;
  file_path: string;
  owner: string;
  locked_at: number;
}

export interface SessionRow {
  workspace: string;
  session_id: string;
  status: "active" | "done";
  summary: string | null;
  updated_at: number;
}

export interface QuestionRow {
  id: string;
  workspace: string;
  session_id: string | null;
  task_id: string | null;
  asked_by: string;
  question: string;
  context: string | null;
  status: "open" | "answered";
  answer: string | null;
  answered_by: string | null;
  created_at: number;
  answered_at: number | null;
}

export type TransitionResult<T> = { ok: true; value: T } | { ok: false; error: string };

export const DEFAULT_DB_PATH = join(homedir(), ".local", "share", "hub", "hub.db");
export const DEFAULT_AGENT_STALE_MS = 10 * 60 * 1000;
export const DEFAULT_LOCK_TTL_MS = 15 * 60 * 1000;

const SCHEMA_VERSION = 3;
const dbPathByHandle = new WeakMap<Database, string>();

export function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as { code?: string })?.code === "EPERM";
  }
}

export function isAgentAlive(
  agent: Pick<AgentRow, "pid" | "last_seen">,
  now = Date.now(),
  staleAfterMs = DEFAULT_AGENT_STALE_MS,
): boolean {
  if (agent.pid === 0) return false;
  if (typeof agent.pid === "number" && agent.pid > 0) return isPidAlive(agent.pid);
  return agent.last_seen >= now - staleAfterMs;
}

export function getNotifyPath(dbPath: string): string {
  return `${dbPath}.notify`;
}

export function getDbPath(db: Database): string | undefined {
  return dbPathByHandle.get(db);
}

/** Wakes any process watching this hub DB via fs.watch in <1ms without a daemon. */
export function notifyHubChange(db: Database): void {
  const dbPath = dbPathByHandle.get(db);
  if (!dbPath || dbPath === ":memory:") return;
  try {
    writeFileSync(getNotifyPath(dbPath), "");
  } catch {
    // Non-fatal: waiters still have a fallback poll timer.
  }
}

export function ensureNotifyFile(dbPath: string): string | null {
  if (dbPath === ":memory:") return null;
  const p = getNotifyPath(dbPath);
  if (!existsSync(p)) {
    try {
      closeSync(openSync(p, "a"));
    } catch {
      return null;
    }
  }
  return p;
}

export function openHubDb(dbPath = process.env.HUB_DB_PATH || DEFAULT_DB_PATH): Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });
  dbPathByHandle.set(db, dbPath);

  // Set busy_timeout and NORMAL sync (safe in WAL mode, avoids per-write fsync stall).
  db.exec(`PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;`);

  const versionRow = db.query<{ user_version: number }, []>(`PRAGMA user_version;`).get();
  if (versionRow?.user_version === SCHEMA_VERSION) {
    return db;
  }

  const modeRow = db.query<{ journal_mode: string }, []>(`PRAGMA journal_mode;`).get();
  if (modeRow?.journal_mode?.toLowerCase() !== "wal") {
    db.exec(`PRAGMA journal_mode = WAL;`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      workspace TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'unknown',
      model TEXT NOT NULL DEFAULT 'selected',
      specialty TEXT,
      branch TEXT,
      worktree_path TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      pid INTEGER,
      last_seen INTEGER NOT NULL,
      PRIMARY KEY (workspace, name)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      session_id TEXT,
      assignee TEXT NOT NULL,
      assigned_by TEXT,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL,
      files_json TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      report_json TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      review_feedback TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_lookup
      ON tasks (workspace, assignee, status, created_at);

    CREATE TABLE IF NOT EXISTS file_locks (
      workspace TEXT NOT NULL,
      file_path TEXT NOT NULL,
      owner TEXT NOT NULL,
      locked_at INTEGER NOT NULL,
      PRIMARY KEY (workspace, file_path)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      workspace TEXT PRIMARY KEY,
      session_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      summary TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      session_id TEXT,
      task_id TEXT,
      asked_by TEXT NOT NULL,
      question TEXT NOT NULL,
      context TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      answer TEXT,
      answered_by TEXT,
      created_at INTEGER NOT NULL,
      answered_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_questions_open
      ON questions (workspace, status, created_at);
  `);

  for (const sql of [
    `ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE tasks ADD COLUMN review_feedback TEXT`,
    `ALTER TABLE tasks ADD COLUMN session_id TEXT`,
    `ALTER TABLE sessions ADD COLUMN session_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE questions ADD COLUMN session_id TEXT`,
    `ALTER TABLE agents ADD COLUMN pid INTEGER`,
  ]) {
    try {
      db.exec(sql);
    } catch {
      // Column already exists
    }
  }

  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  ensureNotifyFile(dbPath);
  return db;
}

export function startSession(db: Database, workspace: string): SessionRow {
  const run = db.transaction((): SessionRow => {
    const sessionId = `sess-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.query(
      `INSERT INTO sessions (workspace, session_id, status, summary, updated_at)
       VALUES (?, ?, 'active', NULL, ?)
       ON CONFLICT(workspace) DO UPDATE SET
         session_id = excluded.session_id,
         status = 'active',
         summary = NULL,
         updated_at = excluded.updated_at`,
    ).run(workspace, sessionId, now);
    return { workspace, session_id: sessionId, status: "active", summary: null, updated_at: now };
  });
  return run.immediate();
}

export function getOrCreateActiveSession(db: Database, workspace: string): SessionRow {
  const current = getSessionStatus(db, workspace);
  if (current && current.status === "active" && current.session_id) {
    return current;
  }
  return startSession(db, workspace);
}

export function finishSession(
  db: Database,
  workspace: string,
  summary?: string | null,
): SessionRow {
  const run = db.transaction((): SessionRow => {
    const existing = getSessionStatus(db, workspace);
    const sessionId = existing?.session_id || `sess-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.query(
      `INSERT INTO sessions (workspace, session_id, status, summary, updated_at)
       VALUES (?, ?, 'done', ?, ?)
       ON CONFLICT(workspace) DO UPDATE SET
         session_id = excluded.session_id,
         status = 'done',
         summary = excluded.summary,
         updated_at = excluded.updated_at`,
    ).run(workspace, sessionId, summary ?? null, now);
    db.query(
      `UPDATE agents SET status = 'idle', last_seen = ? WHERE workspace = ? AND role = 'orchestrator'`,
    ).run(now, workspace);
    return { workspace, session_id: sessionId, status: "done", summary: summary ?? null, updated_at: now };
  });
  const row = run.immediate();
  notifyHubChange(db);
  return row;
}

export function getSessionStatus(db: Database, workspace: string): SessionRow | null {
  return (
    db
      .query<SessionRow, [string]>(`SELECT * FROM sessions WHERE workspace = ?`)
      .get(workspace) ?? null
  );
}

export function createQuestion(
  db: Database,
  input: {
    workspace: string;
    sessionId?: string | null;
    taskId?: string | null;
    askedBy: string;
    question: string;
    context?: string | null;
  },
): QuestionRow {
  const run = db.transaction((): QuestionRow => {
    let resolvedSessionId = input.sessionId ?? null;
    if (!resolvedSessionId && input.taskId) {
      const taskRow = db
        .query<{ session_id: string | null }, [string, string]>(
          `SELECT session_id FROM tasks WHERE id = ? AND workspace = ?`,
        )
        .get(input.taskId, input.workspace);
      resolvedSessionId = taskRow?.session_id ?? null;
    }
    if (!resolvedSessionId) {
      const sess = getSessionStatus(db, input.workspace);
      if (sess?.status === "active") {
        resolvedSessionId = sess.session_id || null;
      }
    }

    const id = `q-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.query(
      `INSERT INTO questions (
         id, workspace, session_id, task_id, asked_by, question, context, status, answer, answered_by, created_at, answered_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)`,
    ).run(
      id,
      input.workspace,
      resolvedSessionId,
      input.taskId ?? null,
      input.askedBy,
      input.question,
      input.context ?? null,
      now,
    );
    return {
      id,
      workspace: input.workspace,
      session_id: resolvedSessionId,
      task_id: input.taskId ?? null,
      asked_by: input.askedBy,
      question: input.question,
      context: input.context ?? null,
      status: "open",
      answer: null,
      answered_by: null,
      created_at: now,
      answered_at: null,
    };
  });
  const row = run.immediate();
  notifyHubChange(db);
  return row;
}

export function answerQuestion(
  db: Database,
  input: {
    workspace: string;
    questionId: string;
    answer: string;
    answeredBy?: string | null;
  },
): QuestionRow | null {
  const run = db.transaction((): QuestionRow | null => {
    const existing = db
      .query<QuestionRow, [string, string]>(
        `SELECT * FROM questions WHERE id = ? AND workspace = ?`,
      )
      .get(input.questionId, input.workspace);
    if (!existing) return null;

    const now = Date.now();
    db.query(
      `UPDATE questions SET status = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ?`,
    ).run(input.answer, input.answeredBy ?? null, now, input.questionId);

    return {
      ...existing,
      status: "answered",
      answer: input.answer,
      answered_by: input.answeredBy ?? null,
      answered_at: now,
    };
  });
  const row = run.immediate();
  if (row) notifyHubChange(db);
  return row;
}

export function getQuestionById(
  db: Database,
  workspace: string,
  questionId: string,
): QuestionRow | null {
  return (
    db
      .query<QuestionRow, [string, string]>(
        `SELECT * FROM questions WHERE id = ? AND workspace = ?`,
      )
      .get(questionId, workspace) ?? null
  );
}

export function listOpenQuestions(
  db: Database,
  workspace?: string,
  filter?: { taskIds?: string[]; sessionIds?: string[] },
): QuestionRow[] {
  const all = workspace
    ? db
        .query<QuestionRow, [string]>(
          `SELECT * FROM questions WHERE workspace = ? AND status = 'open' ORDER BY created_at ASC`,
        )
        .all(workspace)
    : db
        .query<QuestionRow, []>(
          `SELECT * FROM questions WHERE status = 'open' ORDER BY created_at ASC`,
        )
        .all();

  if (!filter) return all;
  const taskSet = filter.taskIds ? new Set(filter.taskIds) : null;
  const sessionSet = filter.sessionIds ? new Set(filter.sessionIds.filter(Boolean)) : null;

  return all.filter((q) => {
    if (q.task_id) {
      return taskSet ? taskSet.has(q.task_id) : true;
    }
    if (sessionSet && sessionSet.size > 0) {
      return Boolean(q.session_id && sessionSet.has(q.session_id));
    }
    return false;
  });
}

export function upsertAgent(
  db: Database,
  agent: Omit<AgentRow, "last_seen" | "status" | "pid"> & {
    status?: AgentStatus;
    pid?: number | null;
  },
): AgentRow {
  const run = db.transaction((): AgentRow => {
    const now = Date.now();
    const status = agent.status ?? "idle";
    const pid = agent.pid ?? null;
    db.query(
      `INSERT INTO agents (
         workspace, name, role, provider, model, specialty, branch, worktree_path, status, pid, last_seen
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace, name) DO UPDATE SET
         role = excluded.role,
         provider = excluded.provider,
         model = excluded.model,
         specialty = excluded.specialty,
         branch = excluded.branch,
         worktree_path = excluded.worktree_path,
         status = excluded.status,
         pid = excluded.pid,
         last_seen = excluded.last_seen`,
    ).run(
      agent.workspace,
      agent.name,
      agent.role,
      agent.provider,
      agent.model,
      agent.specialty,
      agent.branch,
      agent.worktree_path,
      status,
      pid,
      now,
    );
    return { ...agent, status, pid, last_seen: now };
  });
  return run.immediate();
}

export function markAgentOffline(
  db: Database,
  workspace: string,
  name: string,
  pid: number,
): boolean {
  const run = db.transaction(() => {
    const res = db
      .query(`UPDATE agents SET pid = 0, status = 'idle' WHERE workspace = ? AND name = ? AND pid = ?`)
      .run(workspace, name, pid);
    return res.changes > 0;
  });
  const changed = run.immediate();
  if (changed) notifyHubChange(db);
  return changed;
}

export function getAgent(db: Database, workspace: string, name: string): AgentRow | null {
  return (
    db
      .query<AgentRow, [string, string]>(
        `SELECT * FROM agents WHERE workspace = ? AND name = ?`,
      )
      .get(workspace, name) ?? null
  );
}

export function touchAgent(db: Database, workspace: string, name: string): void {
  const run = db.transaction(() => {
    db.query(`UPDATE agents SET last_seen = ? WHERE workspace = ? AND name = ?`).run(
      Date.now(),
      workspace,
      name,
    );
  });
  run.immediate();
}

export function listAgents(
  db: Database,
  workspace?: string,
  staleAfterMs = DEFAULT_AGENT_STALE_MS,
  includeStale = false,
): Array<AgentRow & { stale: boolean }> {
  const rows = workspace
    ? db
        .query<AgentRow, [string]>(
          `SELECT * FROM agents WHERE workspace = ? ORDER BY role DESC, name ASC`,
        )
        .all(workspace)
    : db
        .query<AgentRow, []>(`SELECT * FROM agents ORDER BY workspace ASC, role DESC, name ASC`)
        .all();

  const now = Date.now();
  const annotated = rows.map((r) => ({ ...r, stale: !isAgentAlive(r, now, staleAfterMs) }));
  return includeStale ? annotated : annotated.filter((r) => !r.stale);
}

export function createTask(
  db: Database,
  input: {
    workspace: string;
    sessionId?: string | null;
    assignee: string;
    assignedBy?: string;
    title: string;
    instructions: string;
    files?: string[];
  },
): TaskRow {
  const run = db.transaction((): TaskRow => {
    const id = `task-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const filesJson = input.files && input.files.length > 0 ? JSON.stringify(input.files) : null;
    const sessionId = input.sessionId ?? getOrCreateActiveSession(db, input.workspace).session_id;

    db.query(
      `INSERT INTO tasks (
         id, workspace, session_id, assignee, assigned_by, title, instructions, files_json, status, report_json, revision, review_feedback, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, 1, NULL, ?, ?)`,
    ).run(
      id,
      input.workspace,
      sessionId,
      input.assignee,
      input.assignedBy ?? null,
      input.title,
      input.instructions,
      filesJson,
      now,
      now,
    );

    return {
      id,
      workspace: input.workspace,
      session_id: sessionId,
      assignee: input.assignee,
      assigned_by: input.assignedBy ?? null,
      title: input.title,
      instructions: input.instructions,
      files_json: filesJson,
      status: "queued",
      report_json: null,
      revision: 1,
      review_feedback: null,
      created_at: now,
      updated_at: now,
    };
  });
  const row = run.immediate();
  notifyHubChange(db);
  return row;
}

export function requestTaskChanges(
  db: Database,
  input: {
    workspace: string;
    taskId: string;
    feedback: string;
    files?: string[];
    assignee?: string;
  },
): TransitionResult<TaskRow> {
  const run = db.transaction((): TransitionResult<TaskRow> => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);
    if (!existing) {
      return { ok: false, error: `Task not found in this workspace: ${input.taskId}` };
    }
    if (existing.status !== "completed" && existing.status !== "failed") {
      return {
        ok: false,
        error: `Cannot request changes on task ${input.taskId} in status "${existing.status}" (must be "completed" or "failed")`,
      };
    }

    const now = Date.now();
    const nextRevision = (existing.revision ?? 1) + 1;
    const nextAssignee = input.assignee?.trim() || existing.assignee;
    const nextFilesJson =
      input.files && input.files.length > 0 ? JSON.stringify(input.files) : existing.files_json;

    db.query(
      `UPDATE tasks
       SET assignee = ?,
           files_json = ?,
           status = 'queued',
           report_json = NULL,
           revision = ?,
           review_feedback = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextAssignee, nextFilesJson, nextRevision, input.feedback, now, input.taskId);

    return {
      ok: true,
      value: {
        ...existing,
        assignee: nextAssignee,
        files_json: nextFilesJson,
        status: "queued",
        report_json: null,
        revision: nextRevision,
        review_feedback: input.feedback,
        updated_at: now,
      },
    };
  });

  const res = run.immediate();
  if (res.ok) notifyHubChange(db);
  return res;
}

export function approveTask(
  db: Database,
  input: {
    workspace: string;
    taskId: string;
    notes?: string;
  },
): TransitionResult<TaskRow> {
  const run = db.transaction((): TransitionResult<TaskRow> => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);
    if (!existing) {
      return { ok: false, error: `Task not found in this workspace: ${input.taskId}` };
    }
    if (existing.status !== "completed") {
      return {
        ok: false,
        error: `Cannot approve task ${input.taskId} in status "${existing.status}" (must be "completed")`,
      };
    }

    const now = Date.now();
    db.query(
      `UPDATE tasks SET status = 'approved', review_feedback = ?, updated_at = ? WHERE id = ?`,
    ).run(input.notes ?? null, now, input.taskId);

    return {
      ok: true,
      value: {
        ...existing,
        status: "approved",
        review_feedback: input.notes ?? null,
        updated_at: now,
      },
    };
  });

  const res = run.immediate();
  if (res.ok) notifyHubChange(db);
  return res;
}

export function requeueTask(
  db: Database,
  input: {
    workspace: string;
    taskId: string;
    assignee?: string;
    reason?: string;
  },
): TransitionResult<TaskRow> {
  const run = db.transaction((): TransitionResult<TaskRow> => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);
    if (!existing) {
      return { ok: false, error: `Task not found in this workspace: ${input.taskId}` };
    }
    if (existing.status !== "in_progress" && existing.status !== "failed") {
      return {
        ok: false,
        error: `Cannot requeue task ${input.taskId} in status "${existing.status}" (must be "in_progress" or "failed")`,
      };
    }

    const now = Date.now();
    const nextAssignee = input.assignee?.trim() || "*";

    db.query(`DELETE FROM file_locks WHERE workspace = ? AND owner = ?`).run(
      input.workspace,
      existing.assignee,
    );
    db.query(`UPDATE agents SET status = 'idle' WHERE workspace = ? AND name = ?`).run(
      input.workspace,
      existing.assignee,
    );
    db.query(
      `UPDATE tasks
       SET assignee = ?,
           status = 'queued',
           report_json = NULL,
           review_feedback = COALESCE(?, review_feedback),
           updated_at = ?
       WHERE id = ?`,
    ).run(nextAssignee, input.reason ?? null, now, input.taskId);

    return {
      ok: true,
      value: {
        ...existing,
        assignee: nextAssignee,
        status: "queued",
        report_json: null,
        review_feedback: input.reason ?? existing.review_feedback,
        updated_at: now,
      },
    };
  });

  const res = run.immediate();
  if (res.ok) notifyHubChange(db);
  return res;
}

export function claimNextTask(
  db: Database,
  workspace: string,
  assignee: string,
  specialty?: string | null,
): TaskRow | null {
  const specLower = specialty?.trim().toLowerCase() || null;

  const pending = db
    .query<{ id: string }, [string, string, string | null, string | null]>(
      `SELECT id FROM tasks
       WHERE workspace = ?
         AND status = 'queued'
         AND (assignee = ? OR assignee = '*' OR (? IS NOT NULL AND LOWER(assignee) = ?))
       LIMIT 1`,
    )
    .get(workspace, assignee, specLower, specLower);
  if (!pending) return null;

  const claim = db.transaction((): TaskRow | null => {
    const task = db
      .query<TaskRow, [string, string, string | null, string | null, string]>(
        `SELECT * FROM tasks
         WHERE workspace = ?
           AND status = 'queued'
           AND (assignee = ? OR assignee = '*' OR (? IS NOT NULL AND LOWER(assignee) = ?))
         ORDER BY
           CASE
             WHEN assignee = ? THEN 0
             WHEN assignee = '*' THEN 2
             ELSE 1
           END,
           created_at ASC
         LIMIT 1`,
      )
      .get(workspace, assignee, specLower, specLower, assignee);

    if (!task) return null;

    const now = Date.now();
    db.query(
      `UPDATE tasks SET assignee = ?, status = 'in_progress', updated_at = ? WHERE id = ?`,
    ).run(assignee, now, task.id);

    db.query(`UPDATE agents SET status = 'busy', last_seen = ? WHERE workspace = ? AND name = ?`).run(
      now,
      workspace,
      assignee,
    );

    return { ...task, assignee, status: "in_progress", updated_at: now };
  });

  return claim.immediate();
}

export function reportTask(
  db: Database,
  input: {
    workspace: string;
    taskId: string;
    name: string;
    status: "completed" | "failed";
    summary: string;
    branch?: string | null;
    commitHash?: string | null;
    filesChanged?: string[];
    blockers?: string;
  },
): TransitionResult<TaskRow> {
  const update = db.transaction((): TransitionResult<TaskRow> => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);

    if (!existing) {
      return { ok: false, error: `Task not found in this workspace: ${input.taskId}` };
    }
    if (existing.status !== "in_progress") {
      return {
        ok: false,
        error: `Cannot report result on task ${input.taskId} in status "${existing.status}" (must be "in_progress")`,
      };
    }

    const now = Date.now();
    const reportJson = JSON.stringify({
      reportedBy: input.name,
      summary: input.summary,
      branch: input.branch ?? null,
      commitHash: input.commitHash ?? null,
      filesChanged: input.filesChanged ?? [],
      blockers: input.blockers ?? null,
      reportedAt: now,
    });

    db.query(
      `UPDATE tasks SET status = ?, report_json = ?, updated_at = ? WHERE id = ?`,
    ).run(input.status, reportJson, now, input.taskId);

    db.query(`UPDATE agents SET status = 'idle', last_seen = ? WHERE workspace = ? AND name = ?`).run(
      now,
      input.workspace,
      input.name,
    );

    db.query(`DELETE FROM file_locks WHERE workspace = ? AND owner = ?`).run(
      input.workspace,
      input.name,
    );

    return {
      ok: true,
      value: {
        ...existing,
        status: input.status,
        report_json: reportJson,
        updated_at: now,
      },
    };
  });

  const res = update.immediate();
  if (res.ok) notifyHubChange(db);
  return res;
}

export function getTasksByIds(db: Database, workspace: string, taskIds: string[]): TaskRow[] {
  const uniqueIds = [...new Set(taskIds)];
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(",");
  return db
    .query<TaskRow, string[]>(
      `SELECT * FROM tasks WHERE workspace = ? AND id IN (${placeholders}) ORDER BY created_at ASC`,
    )
    .all(workspace, ...uniqueIds);
}

export function listTasks(db: Database, workspace?: string, limit = 30): TaskRow[] {
  if (workspace) {
    return db
      .query<TaskRow, [string, number]>(
        `SELECT * FROM tasks WHERE workspace = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(workspace, limit);
  }
  return db
    .query<TaskRow, [number]>(`SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?`)
    .all(limit);
}

export function claimFiles(
  db: Database,
  workspace: string,
  owner: string,
  files: string[],
  opts?: { lockTtlMs?: number; agentStaleMs?: number },
): { acquired: string[]; conflicts: Array<{ file: string; owner: string }> } {
  const lockTtlMs = opts?.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  const agentStaleMs = opts?.agentStaleMs ?? DEFAULT_AGENT_STALE_MS;

  const run = db.transaction(() => {
    const now = Date.now();
    const uniqueFiles = [...new Set(files)];
    const conflicts: Array<{ file: string; owner: string }> = [];

    for (const file of uniqueFiles) {
      const row = db
        .query<FileLockRow, [string, string]>(
          `SELECT * FROM file_locks WHERE workspace = ? AND file_path = ?`,
        )
        .get(workspace, file);
      if (!row || row.owner === owner) continue;

      const ownerAgent = getAgent(db, workspace, row.owner);
      const ownerDead = ownerAgent
        ? !isAgentAlive(ownerAgent, now, agentStaleMs)
        : row.locked_at < now - lockTtlMs;

      if (ownerDead) {
        db.query(`DELETE FROM file_locks WHERE workspace = ? AND file_path = ?`).run(
          workspace,
          file,
        );
      } else {
        conflicts.push({ file, owner: row.owner });
      }
    }
    if (conflicts.length > 0) {
      return { acquired: [], conflicts };
    }

    for (const file of uniqueFiles) {
      db.query(
        `INSERT INTO file_locks (workspace, file_path, owner, locked_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace, file_path) DO UPDATE SET owner = excluded.owner, locked_at = excluded.locked_at`,
      ).run(workspace, file, owner, now);
    }
    return { acquired: uniqueFiles, conflicts: [] };
  });

  return run.immediate();
}

export function releaseFiles(
  db: Database,
  workspace: string,
  owner: string,
  files?: string[],
): number {
  const run = db.transaction(() => {
    if (!files || files.length === 0) {
      return db
        .query(`DELETE FROM file_locks WHERE workspace = ? AND owner = ?`)
        .run(workspace, owner).changes;
    }
    let removed = 0;
    for (const file of files) {
      removed += db
        .query(`DELETE FROM file_locks WHERE workspace = ? AND owner = ? AND file_path = ?`)
        .run(workspace, owner, file).changes;
    }
    return removed;
  });
  return run.immediate();
}

export function listFileLocks(db: Database, workspace?: string): FileLockRow[] {
  if (workspace) {
    return db
      .query<FileLockRow, [string]>(
        `SELECT * FROM file_locks WHERE workspace = ? ORDER BY file_path ASC`,
      )
      .all(workspace);
  }
  return db
    .query<FileLockRow, []>(`SELECT * FROM file_locks ORDER BY workspace ASC, file_path ASC`)
    .all();
}

export function resetWorkspace(db: Database, workspace?: string): void {
  const run = db.transaction(() => {
    if (workspace) {
      db.query(`DELETE FROM tasks WHERE workspace = ?`).run(workspace);
      db.query(`DELETE FROM agents WHERE workspace = ?`).run(workspace);
      db.query(`DELETE FROM file_locks WHERE workspace = ?`).run(workspace);
      db.query(`DELETE FROM sessions WHERE workspace = ?`).run(workspace);
      db.query(`DELETE FROM questions WHERE workspace = ?`).run(workspace);
    } else {
      db.exec(`DELETE FROM tasks; DELETE FROM agents; DELETE FROM file_locks; DELETE FROM sessions; DELETE FROM questions;`);
    }
  });
  run.immediate();
}
