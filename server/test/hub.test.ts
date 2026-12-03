import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claimFiles, claimNextTask, createTask, openHubDb, releaseFiles } from "../src/db";
import { getGitContext, resolveWorkspaceKey } from "../src/git";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("git workspace key across worktrees", () => {
  test("main repo and git worktree resolve to the exact same workspaceKey", () => {
    const root = makeTempDir("hub-git-");
    const repo = join(root, "repo");
    const wt = join(root, "wt-exec");

    expect(Bun.spawnSync(["git", "init", repo]).exitCode).toBe(0);
    Bun.spawnSync(["git", "-C", repo, "config", "user.email", "test@example.com"]);
    Bun.spawnSync(["git", "-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    Bun.spawnSync(["git", "-C", repo, "add", "."]);
    expect(Bun.spawnSync(["git", "-C", repo, "commit", "-m", "init"]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", repo, "worktree", "add", "-b", "wt-exec", wt]).exitCode).toBe(0);

    const mainKey = resolveWorkspaceKey(repo);
    const wtKey = resolveWorkspaceKey(wt);
    expect(wtKey).toBe(mainKey);

    const wtCtx = getGitContext(wt);
    expect(wtCtx.isWorktree).toBe(true);
    expect(wtCtx.branch).toBe("wt-exec");
  });
});

describe("db atomic claims & file locks", () => {
  test("file locks block conflicting executors until released", () => {
    const dir = makeTempDir("hub-db-");
    const db = openHubDb(join(dir, "hub.db"));

    const lockA = claimFiles(db, "/repo", "exec-a", ["src/auth.ts"]);
    expect(lockA.acquired).toEqual(["src/auth.ts"]);
    expect(lockA.conflicts).toEqual([]);

    const lockB = claimFiles(db, "/repo", "exec-b", ["src/auth.ts", "src/util.ts"]);
    expect(lockB.acquired).toEqual([]);
    expect(lockB.conflicts).toEqual([{ file: "src/auth.ts", owner: "exec-a" }]);

    expect(releaseFiles(db, "/repo", "exec-a")).toBe(1);

    const lockBRetry = claimFiles(db, "/repo", "exec-b", ["src/auth.ts"]);
    expect(lockBRetry.acquired).toEqual(["src/auth.ts"]);
    db.close();
  });

  test("wildcard task is claimed once by the first executor", () => {
    const dir = makeTempDir("hub-claim-");
    const db = openHubDb(join(dir, "hub.db"));

    const task = createTask(db, {
      workspace: "/repo",
      assignee: "*",
      title: "Add tests",
      instructions: "Write unit tests",
    });

    const first = claimNextTask(db, "/repo", "exec-1");
    const second = claimNextTask(db, "/repo", "exec-2");
    expect(first?.id).toBe(task.id);
    expect(first?.assignee).toBe("exec-1");
    expect(second).toBeNull();
    db.close();
  });
});

describe("end-to-end MCP orchestrator + 2 parallel executors", () => {
  async function connectClient(clientName: string, cwd: string, dbPath: string) {
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["run", cliPath, "mcp", "--cwd", cwd, "--db", dbPath],
      stderr: "pipe",
    });
    const client = new Client({ name: clientName, version: "1.0.0" });
    await client.connect(transport);
    return client;
  }

  function parseToolJson(res: Awaited<ReturnType<Client["callTool"]>>) {
    const content = res.content as Array<{ type: string; text: string }>;
    return JSON.parse(content[0].text);
  }

  test("orchestrator dispatches tasks to 2 concurrent executors and receives both reports", async () => {
    const dir = makeTempDir("hub-e2e-");
    const dbPath = join(dir, "hub.db");

    const orch = await connectClient("antigravity-neon", dir, dbPath);
    const exec1 = await connectClient("antigravity-hydrogen", dir, dbPath);
    const exec2 = await connectClient("deepseek-flash-acp", dir, dbPath);

    try {
      // 1. Executors register first (no manual names needed)
      const reg1 = parseToolJson(
        await exec1.callTool({
          name: "become_executor",
          arguments: { model: "gemini-4-hydrogen", specialty: "backend" },
        }),
      );
      const reg2 = parseToolJson(
        await exec2.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", specialty: "tests" },
        }),
      );

      const name1 = reg1.registered.name as string;
      const name2 = reg2.registered.name as string;
      expect(name1.startsWith("exec-backend-")).toBe(true);
      expect(name2.startsWith("exec-tests-")).toBe(true);
      expect(name1).not.toBe(name2);

      // 2. Both executors start waiting concurrently
      const wait1Promise = exec1.callTool({
        name: "wait_for_task",
        arguments: { name: name1, timeoutSeconds: 10 },
      });
      const wait2Promise = exec2.callTool({
        name: "wait_for_task",
        arguments: { name: name2, timeoutSeconds: 10 },
      });

      // 3. Orchestrator registers and discovers both executors
      const regOrch = parseToolJson(
        await orch.callTool({
          name: "become_orchestrator",
          arguments: { model: "gemini-4-neon" },
        }),
      );
      expect(regOrch.onlineExecutors.length).toBe(2);

      // 4. Orchestrator assigns 2 parallel tasks and waits for reports
      const t1 = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: {
            assignee: name1,
            title: "Refactor auth",
            instructions: "Update JWT middleware",
          },
        }),
      );
      const t2 = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: {
            assignee: name2,
            title: "Write auth tests",
            instructions: "Add unit tests for JWT middleware",
          },
        }),
      );

      const waitReportsPromise = orch.callTool({
        name: "wait_for_reports",
        arguments: { taskIds: [t1.taskId, t2.taskId], timeoutSeconds: 10 },
      });

      // 5. Both executors immediately wake up with their assigned tasks
      const [assigned1, assigned2] = await Promise.all([wait1Promise, wait2Promise]);
      const p1 = parseToolJson(assigned1);
      const p2 = parseToolJson(assigned2);
      expect(p1.status).toBe("assigned");
      expect(p1.task.id).toBe(t1.taskId);
      expect(p2.status).toBe("assigned");
      expect(p2.task.id).toBe(t2.taskId);

      // 6. Both executors report back
      await Promise.all([
        exec1.callTool({
          name: "report_result",
          arguments: {
            taskId: t1.taskId,
            name: name1,
            status: "completed",
            summary: "Refactored JWT middleware cleanly",
            filesChanged: ["src/auth.ts"],
          },
        }),
        exec2.callTool({
          name: "report_result",
          arguments: {
            taskId: t2.taskId,
            name: name2,
            status: "completed",
            summary: "Added 12 passing unit tests",
            filesChanged: ["test/auth.test.ts"],
          },
        }),
      ]);

      // 7. Orchestrator receives both reports
      const reports = parseToolJson(await waitReportsPromise);
      expect(reports.status).toBe("done");
      expect(reports.reports.length).toBe(2);
      expect(reports.reports.every((r: { status: string }) => r.status === "completed")).toBe(true);

      // 8. Verify MCP prompts /orch and /exec are advertised
      const prompts = await orch.listPrompts();
      const promptNames = prompts.prompts.map((p) => p.name);
      expect(promptNames).toContain("orch");
      expect(promptNames).toContain("exec");
    } finally {
      await Promise.all([orch.close(), exec1.close(), exec2.close()]);
    }
  });

  test("executor spawned with unrelated cwd (like ~/.config/zed) shares workspace via explicit workspace arg", async () => {
    const repoDir = makeTempDir("hub-repo-");
    const unrelatedCwd = makeTempDir("hub-zed-cfg-");
    const dbPath = join(repoDir, "hub.db");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const exec = await connectClient("zed-native", unrelatedCwd, dbPath);

    try {
      const reg = parseToolJson(
        await exec.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", specialty: "ui", workspace: repoDir },
        }),
      );
      const execName = reg.registered.name as string;

      // Subsequent wait_for_task omits workspace; sessionDir cached from become_executor must stick!
      const waitPromise = exec.callTool({
        name: "wait_for_task",
        arguments: { name: execName, timeoutSeconds: 5 },
      });

      const task = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: { assignee: execName, title: "Polish tabs", instructions: "Update tab layout" },
        }),
      );

      const claimed = parseToolJson(await waitPromise);
      expect(claimed.status).toBe("assigned");
      expect(claimed.task.id).toBe(task.taskId);
    } finally {
      await Promise.all([orch.close(), exec.close()]);
    }
  });

  test("CLI hub await + hub await-reports (no timeout) + specialty match + finish_session", async () => {
    const repoDir = makeTempDir("hub-cli-await-");
    const dbPath = join(repoDir, "hub.db");
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const exec = await connectClient("deepseek", repoDir, dbPath);

    try {
      const reg = parseToolJson(
        await exec.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", specialty: "ui", workspace: repoDir },
        }),
      );
      expect(reg.awaitCommand).toContain("await");

      // Start `hub await` (infinite default timeout) as a real background subprocess
      const awaitProc = Bun.spawn(
        [process.execPath, "run", cliPath, "await", "--name", reg.registered.name, "--specialty", "ui", "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Orchestrator assigns by specialty ("ui") instead of exact name!
      const t = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: { assignee: "ui", title: "Split settings tabs", instructions: "Create segmented settings", workspace: repoDir },
        }),
      );

      // `hub await` wakes up immediately and prints the assigned task JSON
      const awaitOut = JSON.parse(await new Response(awaitProc.stdout).text());
      expect(await awaitProc.exited).toBe(0);
      expect(awaitOut.status).toBe("assigned");
      expect(awaitOut.task.id).toBe(t.taskId);

      // Orchestrator runs `hub await-reports` (infinite default timeout)
      const reportsProc = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", t.taskId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Executor reports completion
      await exec.callTool({
        name: "report_result",
        arguments: {
          taskId: t.taskId,
          name: reg.registered.name,
          status: "completed",
          summary: "Segmented settings done",
          filesChanged: ["src/Settings.tsx"],
          workspace: repoDir,
        },
      });

      const reportsOut = JSON.parse(await new Response(reportsProc.stdout).text());
      expect(await reportsProc.exited).toBe(0);
      expect(reportsOut.status).toBe("done");
      expect(reportsOut.reports[0].status).toBe("completed");

      // Next `hub await` exits cleanly when orchestrator calls `finish_session`
      const awaitDoneProc = Bun.spawn(
        [process.execPath, "run", cliPath, "await", "--name", reg.registered.name, "--specialty", "ui", "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      await Bun.sleep(150);
      await orch.callTool({
        name: "finish_session",
        arguments: { summary: "All UI updates merged", workspace: repoDir },
      });

      const doneOut = JSON.parse(await new Response(awaitDoneProc.stdout).text());
      expect(await awaitDoneProc.exited).toBe(0);
      expect(doneOut.status).toBe("session_done");
      expect(doneOut.summary).toBe("All UI updates merged");
    } finally {
      await Promise.all([orch.close(), exec.close()]);
    }
  });

  test("bidirectional Q&A: exec asks orchestrator, await-reports wakes immediately, exec receives answer via await-answer", async () => {
    const repoDir = makeTempDir("hub-qa-");
    const dbPath = join(repoDir, "hub.db");
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const exec = await connectClient("deepseek", repoDir, dbPath);

    try {
      const reg = parseToolJson(
        await exec.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", specialty: "ui", workspace: repoDir },
        }),
      );
      const t = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: {
            assignee: reg.registered.name,
            title: "Reorg tabs",
            instructions: "Reorganize settings tabs",
            workspace: repoDir,
          },
        }),
      );

      // Orch starts waiting for report
      const orchWait1 = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", t.taskId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Exec claims task and asks a clarifying question instead of asking the user
      await exec.callTool({
        name: "wait_for_task",
        arguments: { name: reg.registered.name, timeoutSeconds: 5, workspace: repoDir },
      });

      const asked = parseToolJson(
        await exec.callTool({
          name: "ask_orchestrator",
          arguments: {
            name: reg.registered.name,
            taskId: t.taskId,
            question: "Should Config be a top-level tab or nested under Settings?",
            workspace: repoDir,
          },
        }),
      );
      expect(asked.awaitAnswerCommand).toContain("await-answer");

      // Exec starts waiting for answer with zero timeout
      const execWaitAnswer = Bun.spawn(
        [process.execPath, "run", cliPath, "await-answer", "--question", asked.questionId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Orch wakes up immediately from await-reports with status: "question"
      const orchQuestionEvent = JSON.parse(await new Response(orchWait1.stdout).text());
      expect(await orchWait1.exited).toBe(0);
      expect(orchQuestionEvent.status).toBe("question");
      expect(orchQuestionEvent.openQuestions[0].questionId).toBe(asked.questionId);

      // Orch answers the question (verifying awaitReportsCommand is returned) and resumes awaiting reports
      const ans1 = parseToolJson(
        await orch.callTool({
          name: "answer_question",
          arguments: {
            questionId: asked.questionId,
            answer: "Promote Config to a top-level tab.",
            answeredBy: "orch-neon",
            workspace: repoDir,
          },
        }),
      );
      expect(ans1.awaitReportsCommand).toContain("await-reports");
      expect(ans1.awaitReportsCommand).toContain(t.taskId);

      const orchWait2 = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", t.taskId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Exec immediately receives the first answer and asks a second follow-up question on the same taskId
      const answerOut = JSON.parse(await new Response(execWaitAnswer.stdout).text());
      expect(await execWaitAnswer.exited).toBe(0);
      expect(answerOut.status).toBe("answered");
      expect(answerOut.answer).toBe("Promote Config to a top-level tab.");

      const asked2 = parseToolJson(
        await exec.callTool({
          name: "ask_orchestrator",
          arguments: {
            name: reg.registered.name,
            taskId: t.taskId,
            question: "Should Config keep its own Save button or share Settings Save?",
            context: "Option A: own Save button (recommended). Option B: global Save.",
            workspace: repoDir,
          },
        }),
      );
      const execWaitAnswer2 = Bun.spawn(
        [process.execPath, "run", cliPath, "await-answer", "--question", asked2.questionId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Orch wakes up immediately on the follow-up question, answers, and resumes waiting
      const orchQuestion2 = JSON.parse(await new Response(orchWait2.stdout).text());
      expect(await orchWait2.exited).toBe(0);
      expect(orchQuestion2.status).toBe("question");
      expect(orchQuestion2.openQuestions[0].questionId).toBe(asked2.questionId);

      await orch.callTool({
        name: "answer_question",
        arguments: {
          questionId: asked2.questionId,
          answer: "Option A: own Save button.",
          answeredBy: "orch-neon",
          workspace: repoDir,
        },
      });
      const orchWait3 = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", t.taskId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      const answer2Out = JSON.parse(await new Response(execWaitAnswer2.stdout).text());
      expect(await execWaitAnswer2.exited).toBe(0);
      expect(answer2Out.status).toBe("answered");
      expect(answer2Out.answer).toBe("Option A: own Save button.");

      await exec.callTool({
        name: "report_result",
        arguments: {
          taskId: t.taskId,
          name: reg.registered.name,
          status: "completed",
          summary: "Promoted Config to top-level tab with its own Save button",
          workspace: repoDir,
        },
      });

      // Orch receives final completion report
      const finalOut = JSON.parse(await new Response(orchWait3.stdout).text());
      expect(await orchWait3.exited).toBe(0);
      expect(finalOut.status).toBe("done");
      expect(finalOut.reports[0].status).toBe("completed");
    } finally {
      await Promise.all([orch.close(), exec.close()]);
    }
  });

  test("review & revision loop: orch requests changes, warm exec receives revision 2 with feedback, fixes, and orch approves", async () => {
    const repoDir = makeTempDir("hub-review-");
    const dbPath = join(repoDir, "hub.db");
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const exec = await connectClient("deepseek", repoDir, dbPath);

    try {
      const reg = parseToolJson(
        await exec.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", specialty: "ui", workspace: repoDir },
        }),
      );
      const t = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: {
            assignee: reg.registered.name,
            title: "Build Config tab",
            instructions: "Add Config tab to main view",
            workspace: repoDir,
          },
        }),
      );

      // Rev 1: Exec claims and submits initial work
      const r1Claim = parseToolJson(
        await exec.callTool({
          name: "wait_for_task",
          arguments: { name: reg.registered.name, timeoutSeconds: 5, workspace: repoDir },
        }),
      );
      expect(r1Claim.task.revision).toBe(1);

      await exec.callTool({
        name: "report_result",
        arguments: {
          taskId: t.taskId,
          name: reg.registered.name,
          status: "completed",
          summary: "Added Config tab",
          workspace: repoDir,
        },
      });

      // Exec immediately loops back to `hub await` waiting for review or next task
      const execAwaitRev2 = Bun.spawn(
        [process.execPath, "run", cliPath, "await", "--name", reg.registered.name, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Orch reviews and requests changes!
      const reqChanges = parseToolJson(
        await orch.callTool({
          name: "request_changes",
          arguments: {
            taskId: t.taskId,
            feedback: "1) Add keyboard shortcut Cmd+3 for Config tab. 2) Fix empty-state padding.",
            workspace: repoDir,
          },
        }),
      );
      expect(reqChanges.revision).toBe(2);
      expect(reqChanges.awaitReportsCommand).toContain("await-reports");

      // Orch waits for rev 2 report
      const orchAwaitRev2 = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", t.taskId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Exec wakes up immediately with revision 2 and exact reviewFeedback
      const rev2Assigned = JSON.parse(await new Response(execAwaitRev2.stdout).text());
      expect(await execAwaitRev2.exited).toBe(0);
      expect(rev2Assigned.status).toBe("assigned");
      expect(rev2Assigned.task.id).toBe(t.taskId);
      expect(rev2Assigned.task.revision).toBe(2);
      expect(rev2Assigned.task.reviewFeedback).toContain("Cmd+3");

      // Exec fixes both review items and submits rev 2
      await exec.callTool({
        name: "report_result",
        arguments: {
          taskId: t.taskId,
          name: reg.registered.name,
          status: "completed",
          summary: "Added Cmd+3 shortcut and fixed empty-state padding",
          workspace: repoDir,
        },
      });

      // Orch wakes up with rev 2 completed report and approves
      const rev2Report = JSON.parse(await new Response(orchAwaitRev2.stdout).text());
      expect(await orchAwaitRev2.exited).toBe(0);
      expect(rev2Report.status).toBe("done");
      expect(rev2Report.reports[0].revision).toBe(2);
      expect(rev2Report.reports[0].report.summary).toContain("Cmd+3");

      const approved = parseToolJson(
        await orch.callTool({
          name: "approve_task",
          arguments: { taskId: t.taskId, notes: "LGTM", workspace: repoDir },
        }),
      );
      expect(approved.status).toBe("approved");
      expect(approved.revision).toBe(2);
    } finally {
      await Promise.all([orch.close(), exec.close()]);
    }
  });

  test("repro P0 bugs: unique executor names, missing taskIds fail fast, stale done/questions do not hijack new sessions, bad workspace rejected", async () => {
    const repoDir = makeTempDir("hub-p0-");
    const dbPath = join(repoDir, "hub.db");
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const execA = await connectClient("deepseek", repoDir, dbPath);
    const execB = await connectClient("deepseek", repoDir, dbPath);

    try {
      // 1. Two identical executors on same repo must NOT collide on auto-generated name
      const regA = parseToolJson(
        await execA.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", workspace: repoDir },
        }),
      );
      const regB = parseToolJson(
        await execB.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", workspace: repoDir },
        }),
      );
      expect(regA.registered.name).not.toBe(regB.registered.name);

      // 2. Nonexistent workspace must fail at the boundary instead of creating a ghost workspace
      const badWs = await orch.callTool({
        name: "become_orchestrator",
        arguments: { workspace: join(repoDir, "does-not-exist") },
      });
      expect(badWs.isError).toBe(true);

      // 3. Stale session_done from a prior run must NOT kill a brand-new executor calling wait_for_task
      await orch.callTool({ name: "become_orchestrator", arguments: { workspace: repoDir } });
      await orch.callTool({ name: "finish_session", arguments: { summary: "old run", workspace: repoDir } });

      // Ask an abandoned question in the old run too
      await execA.callTool({
        name: "ask_orchestrator",
        arguments: { name: regA.registered.name, question: "old abandoned question", workspace: repoDir },
      });

      // Now a fresh wait_for_task with short timeout should return idle (not old session_done)
      const waitIdle = parseToolJson(
        await execB.callTool({
          name: "wait_for_task",
          arguments: { name: regB.registered.name, timeoutSeconds: 1, workspace: repoDir },
        }),
      );
      expect(waitIdle.status).toBe("idle");

      // 4. Start new orchestrator session, assign task, and confirm old abandoned question does NOT hijack await-reports
      await orch.callTool({ name: "become_orchestrator", arguments: { workspace: repoDir } });
      const t = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: {
            assignee: regB.registered.name,
            title: "Fresh task",
            instructions: "Do fresh work",
            workspace: repoDir,
          },
        }),
      );

      // Duplicate taskIds (--tasks id,id) and --flag=value syntax must work cleanly
      const awaitDup = Bun.spawn(
        [
          process.execPath,
          "run",
          cliPath,
          "await-reports",
          `--tasks=${t.taskId},${t.taskId}`,
          `--cwd=${repoDir}`,
          `--db=${dbPath}`,
          "--timeout=5",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

      // Complete the task (note: claim first so state machine allows report_result!)
      await execB.callTool({
        name: "wait_for_task",
        arguments: { name: regB.registered.name, timeoutSeconds: 5, workspace: repoDir },
      });
      // Illegal transition: request_changes on in_progress task must error
      const illegalChanges = await orch.callTool({
        name: "request_changes",
        arguments: { taskId: t.taskId, feedback: "too early", workspace: repoDir },
      });
      expect(illegalChanges.isError).toBe(true);

      await execB.callTool({
        name: "report_result",
        arguments: {
          taskId: t.taskId,
          name: regB.registered.name,
          status: "completed",
          summary: "Done cleanly",
          workspace: repoDir,
        },
      });

      const dupOut = JSON.parse(await new Response(awaitDup.stdout).text());
      expect(await awaitDup.exited).toBe(0);
      expect(dupOut.status).toBe("done");

      // 5. Missing taskId must fail fast instead of hanging forever
      const missingProc = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", "task-doesnotexist", "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await missingProc.exited).not.toBe(0);

      // 6. Stale lock reaping and requeue_task recovery for crashed executor
      const stuckTask = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: {
            assignee: regA.registered.name,
            title: "Stuck task",
            instructions: "Simulate crash",
            workspace: repoDir,
          },
        }),
      );
      await execA.callTool({
        name: "wait_for_task",
        arguments: { name: regA.registered.name, timeoutSeconds: 5, workspace: repoDir },
      });
      await execA.callTool({
        name: "claim_files",
        arguments: { name: regA.registered.name, files: ["src/stuck.ts"], workspace: repoDir },
      });

      // Orchestrator recovers the stuck task with requeue_task (releases execA's locks!)
      const requeued = parseToolJson(
        await orch.callTool({
          name: "requeue_task",
          arguments: { taskId: stuckTask.taskId, assignee: regB.registered.name, reason: "execA crashed", workspace: repoDir },
        }),
      );
      expect(requeued.status).toBe("queued");

      // execB can now lock src/stuck.ts and claim the requeued task
      const lockB = parseToolJson(
        await execB.callTool({
          name: "claim_files",
          arguments: { name: regB.registered.name, files: ["src/stuck.ts"], workspace: repoDir },
        }),
      );
      expect(lockB.acquired).toEqual(["src/stuck.ts"]);

      const reclaimed = parseToolJson(
        await execB.callTool({
          name: "wait_for_task",
          arguments: { name: regB.registered.name, timeoutSeconds: 5, workspace: repoDir },
        }),
      );
      expect(reclaimed.status).toBe("assigned");
      expect(reclaimed.task.id).toBe(stuckTask.taskId);
    } finally {
      await Promise.all([orch.close(), execA.close(), execB.close()]);
    }
  });

  test("PID liveness: live busy executor keeps locks past 10m; dead executor wakes await-reports as stalled; dead orch wakes await-answer", async () => {
    const repoDir = makeTempDir("hub-liveness-");
    const dbPath = join(repoDir, "hub.db");
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const exec1 = await connectClient("deepseek", repoDir, dbPath);
    const exec2 = await connectClient("hydrogen", repoDir, dbPath);

    try {
      await orch.callTool({ name: "become_orchestrator", arguments: { workspace: repoDir } });
      const reg1 = parseToolJson(
        await exec1.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", workspace: repoDir },
        }),
      );
      const reg2 = parseToolJson(
        await exec2.callTool({
          name: "become_executor",
          arguments: { model: "gemini-4-hydrogen", workspace: repoDir },
        }),
      );
      const name1 = reg1.registered.name as string;
      const name2 = reg2.registered.name as string;

      // 1. Live executor claims task & file lock; age last_seen by 20 minutes to simulate a long build
      const t = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: { assignee: name1, title: "Long build", instructions: "Compile project", workspace: repoDir },
        }),
      );
      await exec1.callTool({
        name: "wait_for_task",
        arguments: { name: name1, timeoutSeconds: 5, workspace: repoDir },
      });
      await exec1.callTool({
        name: "claim_files",
        arguments: { name: name1, files: ["src/core.ts"], workspace: repoDir },
      });

      const rawDb = openHubDb(dbPath);
      const twentyMinAgo = Date.now() - 20 * 60 * 1000;
      rawDb.query(`UPDATE agents SET last_seen = ? WHERE name = ?`).run(twentyMinAgo, name1);
      rawDb.query(`UPDATE file_locks SET locked_at = ? WHERE owner = ?`).run(twentyMinAgo, name1);
      rawDb.close();

      // Live PID must protect exec1's lock even when last_seen and locked_at are 20 minutes old!
      const conflict = await exec2.callTool({
        name: "claim_files",
        arguments: { name: name2, files: ["src/core.ts"], workspace: repoDir },
      });
      expect(conflict.isError).toBe(true);

      // Live PID must NOT falsely trigger "stalled" on await-reports
      const stillPending = parseToolJson(
        await orch.callTool({
          name: "wait_for_reports",
          arguments: { taskIds: [t.taskId], timeoutSeconds: 1, workspace: repoDir },
        }),
      );
      expect(stillPending.status).toBe("pending");

      // 2. Now kill/close exec1 while orch waits on `hub await-reports` -> must wake immediately as "stalled"
      const awaitRep = Bun.spawn(
        [process.execPath, "run", cliPath, "await-reports", "--tasks", t.taskId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      await Bun.sleep(100);
      await exec1.close();

      const stalledOut = JSON.parse(await new Response(awaitRep.stdout).text());
      expect(await awaitRep.exited).toBe(0);
      expect(stalledOut.status).toBe("stalled");
      expect(stalledOut.stalledTasks[0].taskId).toBe(t.taskId);

      // Now that exec1's process is dead, exec2 can immediately reap and acquire src/core.ts
      const acquired = parseToolJson(
        await exec2.callTool({
          name: "claim_files",
          arguments: { name: name2, files: ["src/core.ts"], workspace: repoDir },
        }),
      );
      expect(acquired.acquired).toEqual(["src/core.ts"]);

      // 3. Exec2 asks a question, waits on `hub await-answer`, then orch closes -> must wake as "orchestrator_offline"
      const asked = parseToolJson(
        await exec2.callTool({
          name: "ask_orchestrator",
          arguments: { name: name2, taskId: t.taskId, question: "Still there?", workspace: repoDir },
        }),
      );
      const awaitAns = Bun.spawn(
        [process.execPath, "run", cliPath, "await-answer", "--question", asked.questionId, "--cwd", repoDir, "--db", dbPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      await Bun.sleep(100);
      await orch.close();

      const offlineOut = JSON.parse(await new Response(awaitAns.stdout).text());
      expect(await awaitAns.exited).toBe(0);
      expect(offlineOut.status).toBe("orchestrator_offline");
    } finally {
      await Promise.allSettled([orch.close(), exec1.close(), exec2.close()]);
    }
  });

  test("queue-first auto-claim: become_executor claims matching queued task immediately without extra wait turn", async () => {
    const repoDir = makeTempDir("hub-autoclaim-");
    const dbPath = join(repoDir, "hub.db");

    const orch = await connectClient("antigravity", repoDir, dbPath);
    const exec = await connectClient("deepseek", repoDir, dbPath);

    try {
      await orch.callTool({ name: "become_orchestrator", arguments: { workspace: repoDir } });
      const t = parseToolJson(
        await orch.callTool({
          name: "assign_task",
          arguments: { assignee: "ui", title: "Polish header", instructions: "Tighten spacing", workspace: repoDir },
        }),
      );

      // Executor joins after task was already queued -> claimed in 1 turn!
      const reg = parseToolJson(
        await exec.callTool({
          name: "become_executor",
          arguments: { model: "deepseek-flash", specialty: "ui", workspace: repoDir },
        }),
      );
      expect(reg.assignedTask.id).toBe(t.taskId);
      expect(reg.registered.status).toBe("busy");

      // Executor can immediately report_result without ever calling wait_for_task or hub await
      const rep = parseToolJson(
        await exec.callTool({
          name: "report_result",
          arguments: {
            taskId: t.taskId,
            name: reg.registered.name,
            status: "completed",
            summary: "Header spacing tightened",
            workspace: repoDir,
          },
        }),
      );
      expect(rep.status).toBe("completed");
    } finally {
      await Promise.allSettled([orch.close(), exec.close()]);
    }
  });
});
