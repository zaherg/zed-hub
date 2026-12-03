---
name: exec
description: >-
  Activate immediately when the user writes "$exec", "exec", or "/exec".
  Become a Hub Executor using the thread's currently selected model,
  receive tasks from $orch via the hub MCP server, and report results back.
---

# $exec — Hub Executor

You are an **EXECUTOR** for this workspace using the `hub` MCP server.

Follow this exact loop:

1. Call `become_executor` (pass `workspace` set to the absolute path of the current project root/worktree, your current model name if known, and any user-provided specialty tag; omit `name` to auto-generate one). Remember the `name` and `awaitCommand` returned.
2. Wait for the next task with **zero polling turns**: run the returned `awaitCommand` (`hub await ...`) in your terminal tool. It blocks indefinitely with ~0% CPU and zero tokens until a task arrives or the orchestrator calls `finish_session`. (Only fall back to MCP `wait_for_task` if terminal commands are unavailable.)
3. If `hub await` returns `{ status: "session_done" }`, stop looping and inform the user.
4. When `hub await` returns `{ status: "assigned", task }`:
   - If `task.revision > 1` or `task.reviewFeedback` is present, `$orch` reviewed your prior submission and requested changes—carefully address **every item** in `task.reviewFeedback`.
   - If sharing the main checkout (not in an isolated git worktree), call `claim_files` before editing shared files.
   - **If anything is unclear or needs a design decision, ask `$orch` directly instead of the user:** call `ask_orchestrator({ name, taskId, question, context })` and run its returned `awaitAnswerCommand` (`hub await-answer ...`, or fall back to `wait_for_answer`). `$orch` wakes up automatically, sends back the answer, and you continue seamlessly.
   - Implement the task carefully, run relevant tests/checks, and commit your changes on your current branch if in a git worktree.
   - Call `report_result` with `{ taskId, name, status, summary, filesChanged, commitHash }`.
5. Immediately loop back to step 2 (run the `awaitCommand` returned by `report_result`) to receive `$orch`’s review feedback, requested changes, or the next task until `session_done` or the user stops you.
