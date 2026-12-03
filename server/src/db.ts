import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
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
  last_seen: number;
}

export interface TaskRow {
  id: string;
  workspace: string;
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
  status: "active" | "done";
  summary: string | null;
  updated_at: number;
}

export interface QuestionRow {
  id: string;
  workspace: string;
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

export const DEFAULT_DB_PATH = join(homedir(), ".local", "share", "hub", "hub.db");

export function openHubDb(dbPath = process.env.HUB_DB_PATH || DEFAULT_DB_PATH): Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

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
      last_seen INTEGER NOT NULL,
      PRIMARY KEY (workspace, name)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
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
      status TEXT NOT NULL DEFAULT 'active',
      summary TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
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

  // Non-destructive migration for existing hub.db files created before revision columns existed.
  for (const sql of [
    `ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE tasks ADD COLUMN review_feedback TEXT`,
  ]) {
    try {
      db.exec(sql);
    } catch {
      // Column already exists
    }
  }

  return db;
}

export function createQuestion(
  db: Database,
  input: {
    workspace: string;
    taskId?: string | null;
    askedBy: string;
    question: string;
    context?: string | null;
  },
): QuestionRow {
  const id = `q-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  db.query(
    `INSERT INTO questions (
       id, workspace, task_id, asked_by, question, context, status, answer, answered_by, created_at, answered_at
     )
     VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)`,
  ).run(
    id,
    input.workspace,
    input.taskId ?? null,
    input.askedBy,
    input.question,
    input.context ?? null,
    now,
  );
  return {
    id,
    workspace: input.workspace,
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
  return run.immediate();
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

export function listOpenQuestions(db: Database, workspace?: string): QuestionRow[] {
  if (workspace) {
    return db
      .query<QuestionRow, [string]>(
        `SELECT * FROM questions WHERE workspace = ? AND status = 'open' ORDER BY created_at ASC`,
      )
      .all(workspace);
  }
  return db
    .query<QuestionRow, []>(
      `SELECT * FROM questions WHERE status = 'open' ORDER BY created_at ASC`,
    )
    .all();
}

export function setSessionStatus(
  db: Database,
  workspace: string,
  status: "active" | "done",
  summary?: string | null,
): SessionRow {
  const now = Date.now();
  db.query(
    `INSERT INTO sessions (workspace, status, summary, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace) DO UPDATE SET
       status = excluded.status,
       summary = excluded.summary,
       updated_at = excluded.updated_at`,
  ).run(workspace, status, summary ?? null, now);
  return { workspace, status, summary: summary ?? null, updated_at: now };
}

export function getSessionStatus(db: Database, workspace: string): SessionRow | null {
  return (
    db
      .query<SessionRow, [string]>(`SELECT * FROM sessions WHERE workspace = ?`)
      .get(workspace) ?? null
  );
}

export function upsertAgent(
  db: Database,
  agent: Omit<AgentRow, "last_seen" | "status"> & { status?: AgentStatus },
): AgentRow {
  const now = Date.now();
  const status = agent.status ?? "idle";
  db.query(
    `INSERT INTO agents (
       workspace, name, role, provider, model, specialty, branch, worktree_path, status, last_seen
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace, name) DO UPDATE SET
       role = excluded.role,
       provider = excluded.provider,
       model = excluded.model,
       specialty = excluded.specialty,
       branch = excluded.branch,
       worktree_path = excluded.worktree_path,
       status = excluded.status,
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
    now,
  );

  return { ...agent, status, last_seen: now };
}

export function touchAgent(db: Database, workspace: string, name: string): void {
  db.query(`UPDATE agents SET last_seen = ? WHERE workspace = ? AND name = ?`).run(
    Date.now(),
    workspace,
    name,
  );
}

export function listAgents(
  db: Database,
  workspace?: string,
  staleAfterMs = 10 * 60 * 1000,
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

  const cutoff = Date.now() - staleAfterMs;
  const annotated = rows.map((r) => ({ ...r, stale: r.last_seen < cutoff }));
  return includeStale ? annotated : annotated.filter((r) => !r.stale);
}

export function createTask(
  db: Database,
  input: {
    workspace: string;
    assignee: string;
    assignedBy?: string;
    title: string;
    instructions: string;
    files?: string[];
  },
): TaskRow {
  const id = `task-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const filesJson = input.files && input.files.length > 0 ? JSON.stringify(input.files) : null;

  db.query(
    `INSERT INTO tasks (
       id, workspace, assignee, assigned_by, title, instructions, files_json, status, report_json, revision, review_feedback, created_at, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, 1, NULL, ?, ?)`,
  ).run(
    id,
    input.workspace,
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
}

/**
 * Orchestrator requests changes on a completed/failed task, incrementing its
 * revision and re-queuing it for the same executor (or a specified assignee).
 */
export function requestTaskChanges(
  db: Database,
  input: {
    workspace: string;
    taskId: string;
    feedback: string;
    files?: string[];
    assignee?: string;
  },
): TaskRow | null {
  const run = db.transaction((): TaskRow | null => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);
    if (!existing) return null;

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
           revision = ?,
           review_feedback = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextAssignee, nextFilesJson, nextRevision, input.feedback, now, input.taskId);

    return {
      ...existing,
      assignee: nextAssignee,
      files_json: nextFilesJson,
      status: "queued",
      revision: nextRevision,
      review_feedback: input.feedback,
      updated_at: now,
    };
  });

  return run.immediate();
}

export function approveTask(
  db: Database,
  input: {
    workspace: string;
    taskId: string;
    notes?: string;
  },
): TaskRow | null {
  const run = db.transaction((): TaskRow | null => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);
    if (!existing) return null;

    const now = Date.now();
    db.query(
      `UPDATE tasks SET status = 'approved', review_feedback = ?, updated_at = ? WHERE id = ?`,
    ).run(input.notes ?? null, now, input.taskId);

    return {
      ...existing,
      status: "approved",
      review_feedback: input.notes ?? null,
      updated_at: now,
    };
  });

  return run.immediate();
}

/**
 * Atomically claims the oldest queued task assigned directly to `assignee`,
 * matching `specialty` (case-insensitive), or wildcard `"*"` (any executor).
 */
export function claimNextTask(
  db: Database,
  workspace: string,
  assignee: string,
  specialty?: string | null,
): TaskRow | null {
  const specLower = specialty?.trim().toLowerCase() || null;

  // Fast read-only check first to avoid acquiring a write lock when idle.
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

  // BEGIN IMMEDIATE honors busy_timeout and prevents SQLITE_BUSY upgrade deadlocks.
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
): TaskRow | null {
  const update = db.transaction((): TaskRow | null => {
    const existing = db
      .query<TaskRow, [string, string]>(
        `SELECT * FROM tasks WHERE id = ? AND workspace = ?`,
      )
      .get(input.taskId, input.workspace);

    if (!existing) return null;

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
      ...existing,
      status: input.status,
      report_json: reportJson,
      updated_at: now,
    };
  });

  return update.immediate();
}

export function getTasksByIds(db: Database, workspace: string, taskIds: string[]): TaskRow[] {
  if (taskIds.length === 0) return [];
  const placeholders = taskIds.map(() => "?").join(",");
  return db
    .query<TaskRow, string[]>(
      `SELECT * FROM tasks WHERE workspace = ? AND id IN (${placeholders}) ORDER BY created_at ASC`,
    )
    .all(workspace, ...taskIds);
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
): { acquired: string[]; conflicts: Array<{ file: string; owner: string }> } {
  const run = db.transaction(() => {
    const conflicts: Array<{ file: string; owner: string }> = [];
    for (const file of files) {
      const row = db
        .query<FileLockRow, [string, string]>(
          `SELECT * FROM file_locks WHERE workspace = ? AND file_path = ?`,
        )
        .get(workspace, file);
      if (row && row.owner !== owner) {
        conflicts.push({ file, owner: row.owner });
      }
    }
    if (conflicts.length > 0) {
      return { acquired: [], conflicts };
    }

    const now = Date.now();
    for (const file of files) {
      db.query(
        `INSERT INTO file_locks (workspace, file_path, owner, locked_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace, file_path) DO UPDATE SET locked_at = excluded.locked_at`,
      ).run(workspace, file, owner, now);
    }
    return { acquired: files, conflicts: [] };
  });

  return run.immediate();
}

export function releaseFiles(
  db: Database,
  workspace: string,
  owner: string,
  files?: string[],
): number {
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
  if (workspace) {
    db.query(`DELETE FROM tasks WHERE workspace = ?`).run(workspace);
    db.query(`DELETE FROM agents WHERE workspace = ?`).run(workspace);
    db.query(`DELETE FROM file_locks WHERE workspace = ?`).run(workspace);
    db.query(`DELETE FROM sessions WHERE workspace = ?`).run(workspace);
    db.query(`DELETE FROM questions WHERE workspace = ?`).run(workspace);
  } else {
    db.exec(`DELETE FROM tasks; DELETE FROM agents; DELETE FROM file_locks; DELETE FROM sessions; DELETE FROM questions;`);
  }
}
