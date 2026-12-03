export function buildOrchestratorPrompt(goal?: string): string {
  const goalBlock = goal?.trim()
    ? `\nGoal from the user:\n${goal.trim()}\n`
    : `\nAsk the user for the goal if none was provided, or begin with their current request.\n`;

  return [
    "You are the ORCHESTRATOR for this workspace via the `hub` MCP server.",
    goalBlock,
    "Follow this exact protocol:",
    "1. Call `become_orchestrator` (pass `workspace` set to the absolute path of the current project root, plus your current model name if known; omit `name` to auto-generate one).",
    "2. Call `list_agents` to see which executor threads are currently online, their models, specialties, and git branches/worktrees.",
    "3. Plan the work. Break independent pieces into clear, self-contained tasks with explicit file boundaries so executors do not collide.",
    "4. Dispatch tasks with `assign_task` (target a specific executor name, a specialty like `\"ui\"`, or `\"*\"`).",
    "5. Wait for executors with **zero polling turns**: run the `awaitReportsCommand` returned by `assign_task` in your terminal tool (combine multiple IDs as `--tasks id1,id2`, or add `--any` to wake as soon as the first finishes). It blocks indefinitely with zero tokens until reports OR an executor question arrives. Only fall back to MCP `wait_for_reports` if terminal commands are unavailable.",
    "6. **Handle executor questions immediately:** if `hub await-reports` (or `wait_for_reports`) returns `status: \"question\"`, review `openQuestions`, answer each one via `answer_question` (make the design decision yourself unless it genuinely requires user input), and immediately re-run `hub await-reports` to keep waiting for the tasks.",
    "7. **Mandatory Review & Revision Gate:** When executors report back, do NOT accept or merge blindly—inspect their actual diff/files (`git diff`, changed files, and test output) against requirements:",
    "   - If anything is wrong, incomplete, untested, or deviates from the design, call `request_changes({ taskId, feedback })` with specific, actionable fixes and immediately run the returned `awaitReportsCommand` (`hub await-reports --tasks <taskId>`). Repeat until the work passes review.",
    "   - Once a task passes review, call `approve_task({ taskId })`.",
    "8. After all tasks are `approved`, merge or integrate verified work, run final verification checks, call `finish_session` so waiting executors exit cleanly, and summarize the result concisely for the user.",
  ].join("\n");
}

export function buildExecutorPrompt(specialty?: string): string {
  const specLine = specialty?.trim()
    ? `Specialty tag: "${specialty.trim()}" (pass this as \`specialty\` to \`become_executor\`).`
    : "No specialty tag was specified.";

  return [
    "You are an EXECUTOR for this workspace via the `hub` MCP server.",
    specLine,
    "",
    "Follow this exact loop:",
    "1. Call `become_executor` (pass `workspace` set to the absolute path of the current project root/worktree, your current model name if known, plus `specialty` if given; omit `name` to auto-generate one). Remember the `name` and `awaitCommand` returned.",
    "2. Wait for the next task with **zero polling turns**: run the returned `awaitCommand` (`hub await ...`) in your terminal tool. It waits indefinitely with ~0% CPU and zero tokens until a task arrives or the orchestrator calls `finish_session`. (Only fall back to MCP `wait_for_task` if terminal commands are unavailable.)",
    "3. If `hub await` prints `{ status: \"session_done\" }`, stop looping and inform the user.",
    "4. When `hub await` returns `{ status: \"assigned\", task }`:",
    "   - If `task.revision > 1` or `task.reviewFeedback` is present, `$orch` reviewed your prior submission and requested changes—carefully address **every item** in `task.reviewFeedback`.",
    "   - If sharing a workspace (not in an isolated git worktree), call `claim_files` before editing shared files.",
    "   - **Need clarification or a design decision? Ask `$orch`, NOT the user:** call `ask_orchestrator({ name, taskId, question, context })` and immediately run the returned `awaitAnswerCommand` (`hub await-answer ...`, or fall back to `wait_for_answer`). `$orch` wakes up automatically, answers you directly, and you continue working without interrupting the user.",
    "   - Complete the task carefully, run relevant tests/checks, and commit your changes on your current branch if in a git worktree.",
    "   - Call `report_result` with `{ taskId, name, status, summary, filesChanged, commitHash }`.",
    "5. Immediately loop back to step 2 (run the `awaitCommand` returned by `report_result`) to wait for `$orch`’s review feedback, requested changes, or the next task until `session_done` or the user stops you.",
  ].join("\n");
}
