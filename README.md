# Hub for Zed ACP agents

Hub coordinates multiple official Zed Agent Panel and ACP threads through one local SQLite MCP server. Zed remains the sole ACP client for every thread, so each thread uses the provider, subscription, and model selected in the Zed UI.

```text
                       Zed IDE (the sole ACP client)
        +----------------------------+----------------------------+
        | Official ACP               | Official ACP               | Native or ACP
        v                            v                            v
 Thread 1: antigravity-acp    Thread 2: antigravity-acp    Thread 3: Any Zed Agent
 Model: Gemini 4 Neon         Model: Gemini 4 Hydrogen     Model: DeepSeek-Flash
 Role:  $orch (main repo)     Role:  $exec (Git worktree)  Role:  $exec (Git worktree)
        |                            |                            |
        +----------------------------+----------------------------+
                                     | Local MCP and CLI waiters
                                     v
                    hub (single compiled Bun binary)
                  Shared SQLite WAL database (no daemon)
```

## Requirements

- [Zed](https://zed.dev/)
- [Bun](https://bun.sh/) (tested with Bun 1.4.5)
- Rust with the `wasm32-wasip1` target, only if you build the optional Zed Dev Extension

## Install

1. Clone this repository and compile the standalone `hub` binary at `server/dist/hub`.

```bash
git clone https://github.com/zaherg/zed-hub.git
cd zed-hub
bun install --cwd server
bun run --cwd server build
```

2. Install the `$orch` and `$exec` skill files for `antigravity-acp` and other agents that read `.agents/skills`. This command writes `orch/SKILL.md` and `exec/SKILL.md` into `~/.gemini/config/skills` and `~/.agents/skills`.

```bash
./server/dist/hub install-skills
```

To install skills inside one repository instead of globally, pass `--workspace`:

```bash
./server/dist/hub install-skills --workspace /path/to/repo
```

3. Register `hub` in `~/.config/zed/settings.json`. Zed forwards `context_servers` entries declared in `settings.json` to external ACP threads, whereas extension-only MCP servers appear only in Zed's native agent. Replace `/path/to/zed-hub` with your clone path.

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

4. Open a new ACP thread in Zed after editing `settings.json`. Existing ACP threads keep the MCP server list from when their session started.

If you use Zed's built-in agent, make sure the active profile enables `hub` (the default **Write** profile sets `"enable_all_context_servers": true`, while **Plan** sets it to `false`).

If you also want `/orch` and `/exec` slash commands in Zed's built-in agent, open **Command Palette**, run `zed: extensions`, click **Install Dev Extension**, and select your `zed-hub` folder. Do not expect the extension's MCP settings UI to take effect while the manual `"hub"` entry exists in `settings.json`, because the `settings.json` entry overrides the extension ID.

## Run a session

Either start order works because both roles wait with zero-timeout CLI commands that wake on `fs.watch` file events (with a 2 second fallback timer).

- Start `$exec` first if you want `$orch` to see every executor's name, specialty, and Git branch right away.
- Start `$orch` first if you want `$orch` to plan and queue tasks by specialty or `"*"` before opening executor threads.

In external ACP threads such as `antigravity-acp`, Zed intercepts messages that start with `/` and rejects commands the agent did not declare. Use `$exec` and `$orch` in external ACP threads. Use either `$exec` or `/exec` in Zed's built-in agent.

To run a three-thread session in Zed:

1. Open an executor thread in a Zed Git worktree, pick a model such as Gemini 4 Hydrogen or DeepSeek-Flash, and send `$exec` (or `$exec ui` to add a specialty tag). The thread calls `become_executor` and runs `hub await`, which blocks without burning LLM turns until a task arrives or the session ends.
2. Repeat step 1 for any additional parallel executors. Each executor receives a unique auto-generated name.
3. Open your orchestrator thread on the main checkout, pick a top-tier model such as Gemini 4 Neon, and send `$orch` followed by your goal:

```text
$orch Refactor auth middleware for JWT refresh tokens and add unit tests
```

4. Watch the loop run. The `$orch` skill instructs the orchestrator to dispatch tasks with `assign_task`, wait with `hub await-reports`, answer executor questions through `answer_question`, review each executor's diff and tests, send fixes back with `request_changes`, mark verified tasks with `approve_task`, and end with `finish_session`.

Zero-timeout waiting requires a terminal tool on the thread. Threads without terminal access fall back to the MCP `wait_for_task`, `wait_for_reports`, and `wait_for_answer` tools, which cap waits at 45 seconds (25 seconds by default) to stay under Zed's 60 second MCP tool timeout.

To monitor live agents, tasks, open questions, and file locks in Zed's terminal pane, run:

```bash
/path/to/zed-hub/server/dist/hub watch
```

## MCP tools and prompts

Hub exposes 16 MCP tools and 2 MCP prompts (`orch` and `exec`).

| Tool | Role | Action |
| :--- | :--- | :--- |
| `become_orchestrator` | `$orch` | Starts a session, registers the orchestrator, and returns online executors |
| `become_executor` | `$exec` | Registers an executor with a unique name and returns `awaitCommand` |
| `list_agents` | Both | Lists active agents, the current session, and active file locks |
| `assign_task` | `$orch` | Queues a task for an executor name, specialty tag, or `"*"` and returns `awaitReportsCommand` |
| `report_result` | `$exec` | Marks an `in_progress` task `completed` or `failed`, releases locks, and returns `awaitCommand` |
| `request_changes` | `$orch` | Sends a `completed` or `failed` task back to `queued` as revision N+1 with `feedback` and clears the old report |
| `approve_task` | `$orch` | Marks a `completed` task `approved` |
| `requeue_task` | `$orch` | Moves a stuck `in_progress` or `failed` task back to `queued` and releases the old executor's locks |
| `ask_orchestrator` | `$exec` | Creates an open question for `$orch` and returns `awaitAnswerCommand` |
| `answer_question` | `$orch` | Records an answer and wakes the waiting executor |
| `finish_session` | `$orch` | Marks the active session `done` so waiting executors exit |
| `claim_files` | `$exec` | Claims advisory file locks and reaps expired or stale locks first |
| `release_files` | `$exec` | Releases advisory file locks held by the executor |
| `wait_for_task` | `$exec` | MCP fallback waiter when terminal commands are unavailable (1 to 45 seconds) |
| `wait_for_reports` | `$orch` | MCP fallback waiter for task completion or questions (1 to 45 seconds, supports `anyMode`) |
| `wait_for_answer` | `$exec` | MCP fallback waiter for an answer (1 to 45 seconds) |

## CLI reference

All commands accept `--cwd <dir>` and `--db <path>` (default `~/.local/share/hub/hub.db`), using either `--flag value` or `--flag=value`. Pass `--cwd` whenever you invoke a waiter outside the repository root.

```bash
hub mcp [--cwd <dir>] [--db <path>]
hub await --name <id> [--specialty <tag>] [--session <id>] [--cwd <dir>] [--db <path>] [--timeout <seconds>]
hub await-reports --tasks <id1,id2> [--any] [--cwd <dir>] [--db <path>] [--timeout <seconds>]
hub await-answer --question <q-id> [--session <id>] [--cwd <dir>] [--db <path>] [--timeout <seconds>]
hub status [--all] [--cwd <dir>] [--db <path>]
hub watch [--all] [--cwd <dir>] [--db <path>]
hub reset [--all] [--cwd <dir>] [--db <path>]
hub install-skills [--workspace <dir>] [--out <dir>]
```

## Troubleshoot

- **Tools do not appear in an external ACP thread.** Confirm `"hub"` is declared directly under `"context_servers"` in `~/.config/zed/settings.json` with `"enabled": true`, then open a new ACP thread.
- **Executor does not pick up a queued task.** Run `./server/dist/hub status --all` to check that both threads resolved to the same workspace path. After rebuilding `server/dist/hub`, restart `hub` in **Settings** > **AI** > **MCP Servers**.
- **An executor crashed mid-task.** `hub await-reports` checks the executor's `hub mcp` process PID and wakes `$orch` with `status: "stalled"` when the process dies. Call `requeue_task` from `$orch` to free its locks and reassign the work, or run `./server/dist/hub reset` to clear workspace state.

## Development

Run typecheck, integration tests, binary compilation, and optional WASM extension build:

```bash
bun run --cwd server typecheck
bun run --cwd server test
bun run --cwd server build
cargo build --target wasm32-wasip1 --release
```

## License

[MIT](LICENSE) 2026 Zaher Ghaibeh
