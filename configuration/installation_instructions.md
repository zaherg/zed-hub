# Hub Setup

Hub coordinates multiple Zed Agent Panel threads (official `agy acp` threads, Zed Native Agent, and any other ACP agent configured in Zed) using a shared local SQLite-backed MCP server.

## Quick Start

1. Build the local Bun CLI binary (if not already built):
   ```bash
   bun install --cwd server
   bun run --cwd server build
   ```
2. (Optional) Install the `/orch` and `/exec` skills for `agy acp` and `.agents/skills`-compatible ACP agents:
   ```bash
   ./server/dist/hub install-skills
   ```
3. In Zed's Threads Sidebar:
   - Start your executor thread(s) first and run `$exec` (use `$exec` instead of `/exec` in `antigravity-acp` and external ACP threads, since Zed reserves leading `/` for ACP-declared commands).
   - Start your orchestrator thread and run `$orch <goal>`.

All settings below are optional; by default the extension launches the compiled `server/dist/hub` binary directly.
