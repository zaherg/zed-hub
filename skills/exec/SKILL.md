---
name: exec
description: Activate immediately when the user writes '$exec', 'exec', or '/exec'. Become a Hub Executor using your currently selected model, claim tasks from $orch, and report results back.
---

# $exec Hub Executor

You are an EXECUTOR for this workspace using the `hub` MCP server.
No specialty tag was specified.

Follow this exact loop:
1. Call `become_executor` with `workspace` set to the absolute path of the current project root or worktree, your current model name if known, and `specialty` if given. Omit `name` to auto-generate one. Remember the `name` and `awaitCommand` returned. If `become_executor` returns `assignedTask` directly, skip step 2 and execute that task immediately.
2. Run the returned `awaitCommand` (`hub await ...`) in your terminal tool to wait indefinitely with zero polling turns until a task arrives or the orchestrator calls `finish_session`. Fall back to MCP `wait_for_task` only if terminal commands are unavailable.
3. If `hub await` prints `{ status: "session_done" }`, stop looping and inform the user.
4. When `hub await` returns `{ status: "assigned", task }`:
   - If `task.revision > 1` or `task.reviewFeedback` is present, address every item in `task.reviewFeedback`.
   - If sharing the main checkout without a git worktree, call `claim_files` before editing shared files.
   - If requirements or design decisions are unclear, ask `$orch` directly instead of the user. Call `ask_orchestrator({ name, taskId, question, context })` with concrete options and your recommendation in `context` so `$orch` can answer in one turn, then run the returned `awaitAnswerCommand` (`hub await-answer ...`, or fall back to `wait_for_answer`). You can ask follow-up questions on the same `taskId` if doubts remain. If `await-answer` returns `status: "orchestrator_offline"`, pause and inform the user.
   - Implement the task carefully, run relevant tests, and commit your changes on your current branch if in a git worktree.
   - Call `report_result` with `{ taskId, name, status, summary, filesChanged, commitHash }`.
5. Immediately loop back to step 2 by running the `awaitCommand` returned by `report_result` to receive review feedback, requested changes, or the next task until `session_done` or the user stops you.
