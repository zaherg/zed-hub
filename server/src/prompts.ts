export function buildOrchestratorPrompt(goal?: string): string {
  const goalBlock = goal?.trim()
    ? `\nGoal from the user:\n${goal.trim()}\n`
    : `\nAsk the user for the goal if none was provided, or start with their current request.\n`;

  return [
    "You are the ORCHESTRATOR for this workspace using the `hub` MCP server.",
    goalBlock,
    "Follow this exact protocol:",
    "1. Call `become_orchestrator` with `workspace` set to the absolute path of the current project root and your current model name if known. Omit `name` to auto-generate one. It returns `onlineExecutors` immediately (do not call `list_agents` again unless you need a later refresh).",
    "2. Plan the work and split independent subtasks with disjoint file boundaries so executors do not collide. Keep every `assign_task` brief compact, concrete, and self-contained using this structure (never paste raw chat history):",
    "   - **Goal:** 1 to 2 sentences on what changes and why.",
    "   - **Files and symbols:** Exact file paths (also pass them in `files`), key functions/types, and any existing pattern to follow so the executor skips search turns.",
    "   - **Requirements:** Bulleted behavior and edge cases. State design decisions upfront so the executor does not have to guess.",
    "   - **Non-goals:** What not to touch or refactor.",
    "   - **Verify:** Exact commands to run and what counts as passing.",
    "3. Dispatch all independent subtasks together in one turn with `assign_task`, targeting an executor name, a specialty tag such as `\"ui\"`, or `\"*\"`.",
    "4. Run the `awaitReportsCommand` returned by `assign_task` in your terminal tool to wait with zero polling turns. Pass comma-separated IDs to `--tasks` to wait on multiple tasks, or add `--any` to wake on the first completion. Fall back to MCP `wait_for_reports` only if terminal commands are unavailable.",
    "5. Handle `hub await-reports` events immediately. If it returns `status: \"question\"`, answer each item in `openQuestions` with `answer_question` and resume waiting using its returned `awaitReportsCommand` (passing all active task IDs). If it returns `status: \"stalled\"`, call `requeue_task` for each stalled task and resume waiting. Escalate to the user only when you genuinely need user input.",
    "6. When executors report back, review their actual diff, modified files, and test output against requirements before merging:",
    "   - If anything is wrong, incomplete, untested, or off-spec, call `request_changes({ taskId, feedback })` with exact file paths, concrete fixes, and the verification command to re-run, then run the returned `awaitReportsCommand`. Repeat until the submission passes review.",
    "   - If an executor crashes or stalls mid-task, call `requeue_task({ taskId })` to release its locks and reassign the work.",
    "   - Once a task passes review, call `approve_task({ taskId })`.",
    "7. After all tasks are `approved`, merge verified work, run final checks, call `finish_session` so waiting executors exit cleanly, and summarize the result for the user.",
  ].join("\n");
}

export function buildExecutorPrompt(specialty?: string): string {
  const specLine = specialty?.trim()
    ? `Specialty tag: "${specialty.trim()}" (pass this as \`specialty\` to \`become_executor\`).`
    : "No specialty tag was specified.";

  return [
    "You are an EXECUTOR for this workspace using the `hub` MCP server.",
    specLine,
    "",
    "Follow this exact loop:",
    "1. Call `become_executor` with `workspace` set to the absolute path of the current project root or worktree, your current model name if known, and `specialty` if given. Omit `name` to auto-generate one. Remember the `name` and `awaitCommand` returned. If `become_executor` returns `assignedTask` directly, skip step 2 and execute that task immediately.",
    "2. Run the returned `awaitCommand` (`hub await ...`) in your terminal tool to wait indefinitely with zero polling turns until a task arrives or the orchestrator calls `finish_session`. Fall back to MCP `wait_for_task` only if terminal commands are unavailable.",
    "3. If `hub await` prints `{ status: \"session_done\" }`, stop looping and inform the user.",
    "4. When `hub await` returns `{ status: \"assigned\", task }`:",
    "   - If `task.revision > 1` or `task.reviewFeedback` is present, address every item in `task.reviewFeedback`.",
    "   - If sharing the main checkout without a git worktree, call `claim_files` before editing shared files.",
    "   - If requirements or design decisions are unclear, ask `$orch` directly instead of the user. Call `ask_orchestrator({ name, taskId, question, context })` with concrete options and your recommendation in `context` so `$orch` can answer in one turn, then run the returned `awaitAnswerCommand` (`hub await-answer ...`, or fall back to `wait_for_answer`). You can ask follow-up questions on the same `taskId` if doubts remain. If `await-answer` returns `status: \"orchestrator_offline\"`, pause and inform the user.",
    "   - Implement the task carefully, run relevant tests, and commit your changes on your current branch if in a git worktree.",
    "   - Call `report_result` with `{ taskId, name, status, summary, filesChanged, commitHash }`.",
    "5. Immediately loop back to step 2 by running the `awaitCommand` returned by `report_result` to receive review feedback, requested changes, or the next task until `session_done` or the user stops you.",
  ].join("\n");
}
