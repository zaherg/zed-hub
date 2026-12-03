# Hub (`$orch` & `$exec`) for Zed ACP Agents

Coordinate multiple **official Zed Agent Panel & ACP threads**—for example **`antigravity-acp` (Gemini 4 Neon)** as the orchestrator with **`antigravity-acp` (Gemini 4 Hydrogen)** and **DeepSeek-Flash** (or any other ACP/native agent configured in Zed) as parallel executors—through a shared local SQLite-backed MCP hub.

```text
                       Zed IDE (the sole ACP client)
        ┌────────────────────────────┼────────────────────────────┐
        │ Official ACP               │ Official ACP               │ Native / ACP
        ▼                            ▼                            ▼
 Thread 1: antigravity-acp    Thread 2: antigravity-acp    Thread 3: Any Zed Agent
 Model: Gemini 4 Neon         Model: Gemini 4 Hydrogen     Model: DeepSeek-Flash
 Role:  $orch (main repo)     Role:  $exec (Git worktree)  Role:  $exec (Git worktree)
        │                            │                            │
        └────────────────────────────┴────────────────────────────┘
                                     │ Local MCP + Zero-Timeout CLI Waiters
                                     ▼
                    hub (Single compiled Bun + TS binary)
                  Shared `bun:sqlite` WAL DB (no daemon needed)
       [Agents • Tasks • Bidirectional Q&A • File Locks • Session Lifecycle]
```

## Key Features

- **100% Zed-native & subscription-friendly:** Zed stays the sole ACP client for every thread (`antigravity-acp`, Zed Native Agent, OpenCode, Claude Code, Codex, etc.). No API-key duplication and no wrapping/proxying of external ACP agents.
- **Two expressive commands (`$orch` & `$exec`):** Each thread automatically uses whichever ACP client and model you selected in Zed’s UI—no model names to pass manually.
- **Zero-timeout, zero-token waiting:** `hub await`, `hub await-reports`, and `hub await-answer` run as lightweight background shell commands (`--timeout 0` by default, ~0% CPU, zero wasted LLM turns) instead of hitting Zed’s 60-second MCP `tools/call` timeout.
- **Bidirectional Q&A (`$exec` ⇄ `$orch`):** When an executor hits an ambiguity, it calls `ask_orchestrator` + `hub await-answer`. The orchestrator’s `hub await-reports` wakes up immediately with `status: "question"`, answers via `answer_question`, and resumes waiting—removing you as a manual middleman.
- **Mandatory review & revision loop:** `$orch` inspects every executor’s diff/tests, sends specific fixes back via `request_changes` (re-queuing the task as revision N+1 and waking the same warm `$exec` thread immediately), and marks verified tasks `approved` via `approve_task` before merging and calling `finish_session`.
- **Git worktree & MCP roots aware:** Resolves `git rev-parse --git-common-dir` + MCP `roots/list` + explicit `workspace` paths so your main checkout and Zed’s per-thread Git worktrees always share one coordination board.

---

## Requirements

- [Bun](https://bun.sh/) (`>= 1.2`)
- [Zed](https://zed.dev/)
- *(Optional, only for the Zed Dev Extension wrapper)* Rust + `wasm32-wasip1` target (`rustup target add wasm32-wasip1`)

---

## Setup (Once)

### 1. Clone & Build the Bun CLI Binary
```bash
git clone https://github.com/zaherg/zed-hub.git
cd zed-hub
bun install --cwd server
bun run --cwd server build
```
This compiles a standalone binary at `server/dist/hub`.

### 2. Install `$orch` and `$exec` Skills (for `antigravity-acp` & `.agents/skills` ACP Agents)
```bash
./server/dist/hub install-skills
```
*(Or scope skills to a single repository: `./server/dist/hub install-skills --workspace /path/to/repo`.)*

### 3. Register `hub` in Zed (`~/.config/zed/settings.json`)

> **Important for external ACP agents (`antigravity-acp`, Claude, Codex, OpenCode):**
> Zed forwards `context_servers` declared directly in `~/.config/zed/settings.json` to external ACP threads, whereas extension-only MCP servers are only exposed to Zed’s built-in Agent. Add this block to `~/.config/zed/settings.json` (replacing `/path/to/zed-hub` with your actual clone path):

```json
{
  "context_servers": {
    "hub": {
      "command": "/path/to/zed-hub/server/dist/hub",
      "args": ["mcp"],
      "enabled": true,
      "remote": false
    }
  }
}
```

After updating `settings.json`, **open a new ACP thread** (existing ACP sessions only receive the `mcpServers` list active when `session/new` ran).

- **Zed Native Agent profiles:** Make sure your active profile has `"enable_all_context_servers": true` (default in **Write** mode) or explicitly enables `"hub"` under that profile’s `context_servers` (for example in **Plan** mode).
- **Optional Zed Dev Extension:** Open Command Palette (`Cmd+Shift+P`) → **`zed: extensions`** → **Install Dev Extension** → select your `zed-hub` directory to also get `/orch` and `/exec` slash commands in Zed’s built-in Agent Panel.

---

## Which One to Run First?

**Either order works**—both sides use zero-timeout, zero-token background waiters (`hub await` and `hub await-reports`):
- **Start `$orch` first (queue-first):** Let `$orch` take as long as it needs to plan, queue tasks (by specialty like `"ui"` / `"tests"` or `"*"`), and wait quietly on `hub await-reports`. Whenever you open `$exec` thread(s) afterward, they immediately claim matching queued tasks.
- **Start `$exec` first (roster-first):** Your `$exec` threads register their models, specialties, and worktree branches right away and sleep quietly on `hub await` (~0% CPU, zero tokens) while `$orch` plans, so `$orch` can see the exact live roster via `list_agents()` from step 1.

> **Why `$exec` / `$orch` instead of `/exec` / `/orch`?**
> Zed intercepts messages starting with `/` in external ACP threads (for example `antigravity-acp` only accepts `/plan`, `/logout`, `/usage`). Using `$exec` and `$orch` bypasses Zed’s leading-`/` filter and triggers the `hub` skills and MCP tools cleanly in every ACP provider. *(In Zed’s built-in Agent Panel, `/exec` and `/orch` also work.)*

---

## Example Walkthrough (3 Threads in Zed)

### Step 1 — Open Executor Threads *(Zed Threads Sidebar — before or after `$orch`)*
- **Thread 1:** Pick **`antigravity-acp` → Gemini 4 Hydrogen** (open in a **Zed Git Worktree**, e.g. `wt-backend`) and send:
  ```text
  $exec
  ```
  *(Optional specialty hint: `$exec backend`)*
- **Thread 2:** Pick **DeepSeek-Flash** (Zed Native or any ACP agent, open in a **Zed Git Worktree**, e.g. `wt-tests`) and send:
  ```text
  $exec
  ```
  *(Optional specialty hint: `$exec tests`)*

Each thread calls `become_executor` and runs `hub await` (waits indefinitely with ~0% CPU and zero tokens).

### Step 2 — Run the Orchestrator *(Main Repo Thread)*
- **Thread 3:** Pick **`antigravity-acp` → Gemini 4 Neon** in your main workspace and send:
  ```text
  $orch Refactor the auth middleware for JWT refresh tokens and add full unit tests
  ```

### Step 3 — Automatic Coordination & Bidirectional Q&A
1. `$orch` calls `become_orchestrator` and `list_agents()` to discover connected `$exec` threads.
2. `$orch` dispatches scoped tasks via `assign_task` and runs `hub await-reports` (blocks indefinitely with zero tokens until tasks finish **or an executor asks a question**).
3. Both `$exec` threads wake up immediately, implement & commit on their own worktree branches (with Zed’s native diffs and permissions), and call `report_result`.
   - If an `$exec` thread encounters an ambiguity, it calls `ask_orchestrator` + `hub await-answer` instead of interrupting you. `$orch` wakes up automatically with `status: "question"`, answers via `answer_question`, and resumes `hub await-reports`.
4. `$orch` wakes up with all reports and **reviews the actual diffs & tests** (`git diff main..wt-backend`):
   - If fixes are needed, `$orch` calls `request_changes({ taskId, feedback })` and runs `hub await-reports` again—the warm `$exec` thread immediately receives revision 2 with `reviewFeedback`, fixes every item, and re-reports.
   - Once verified, `$orch` calls `approve_task({ taskId })`, merges, calls `finish_session` (which cleanly exits waiting `$exec` threads), and summarizes the result.

### Step 4 — Optional Live Terminal Dashboard
Open Zed’s bottom terminal inside your repo and run:
```bash
/path/to/zed-hub/server/dist/hub watch
```

---

## MCP Tools & Prompts

| MCP Tool | Role | Purpose |
| :--- | :--- | :--- |
| `become_orchestrator` | `$orch` | Registers orchestrator, activates session, returns online executors |
| `become_executor` | `$exec` | Registers executor (auto-detecting provider, branch, worktree) and returns `awaitCommand` |
| `list_agents` | Both | Lists active threads, models, specialties, branches, and file locks |
| `assign_task` | `$orch` | Queues a task for a specific executor name, specialty, or `"*"` and returns `awaitReportsCommand` |
| `report_result` | `$exec` | Reports `completed` / `failed`, auto-attaches branch & commit, releases locks |
| `request_changes` | `$orch` | Sends concrete review feedback back to the executor (`revision + 1`), immediately waking its `hub await` |
| `approve_task` | `$orch` | Marks a reviewed task `approved` after verifying its diff and tests |
| `ask_orchestrator` | `$exec` | Posts a question to `$orch` and returns `awaitAnswerCommand` |
| `answer_question` | `$orch` | Answers an open question, immediately waking the waiting `$exec` thread |
| `finish_session` | `$orch` | Marks the session done so awaiting `$exec` threads exit cleanly |
| `claim_files` / `release_files` | `$exec` | Advisory file locks when sharing one checkout without worktrees |
| `wait_for_task` / `wait_for_reports` / `wait_for_answer` | Fallback | Bounded MCP long-poll fallbacks (`25s` default, `45s` max) when terminal access is unavailable |

---

## CLI Commands

```bash
hub mcp [--cwd <dir>] [--db <path>]                         # Run MCP stdio server (called by Zed)
hub await --name <id> [--specialty <tag>] [--timeout <s>]   # Wait indefinitely (default) for next task
hub await-reports --tasks <id1,id2> [--any] [--timeout <s>] # Wait indefinitely for task reports or questions
hub await-answer --question <q-id> [--timeout <s>]          # Wait indefinitely for orchestrator's answer
hub status [--all]                                          # Print current agents, tasks, questions, and locks
hub watch [--all]                                           # Live 1s refreshing terminal dashboard
hub reset [--all]                                           # Clear state for current repo (or --all)
hub install-skills [--workspace <dir>]                      # Install $orch and $exec skills
```

---

## Troubleshooting

- **`hub` tools missing in `antigravity-acp` (or another external ACP agent):**
  - Ensure `"hub"` is explicitly declared under `"context_servers"` in `~/.config/zed/settings.json` with `"enabled": true`.
  - Start a **new** ACP thread after editing `settings.json`.
- **Executor didn’t pick up a task:**
  - Run `./server/dist/hub status --all` to confirm both threads resolved to the same workspace path (and restart `hub` in **Settings → AI → MCP Servers** after rebuilding the binary).
- **Clear stale state:**
  ```bash
  ./server/dist/hub reset
  ```

---

## Development & Tests

```bash
bun run --cwd server typecheck
bun run --cwd server test
bun run --cwd server build
cargo build --target wasm32-wasip1 --release
```

## License

[MIT](LICENSE) © 2026 Zaher Ghaibeh
