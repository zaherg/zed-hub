# Hub setup

Hub coordinates multiple Zed Agent Panel and ACP threads through one local SQLite MCP server.

## Quick start

1. Build the local Bun binary if it is not built yet:

```bash
bun install --cwd server
bun run --cwd server build
```

2. Install the `$orch` and `$exec` skills into `~/.gemini/config/skills` and `~/.agents/skills`:

```bash
./server/dist/hub install-skills
```

3. For external ACP agents such as `antigravity-acp`, add `"hub"` directly under `"context_servers"` in `~/.config/zed/settings.json` and open a new ACP thread.

4. Start `$exec` in executor threads and `$orch <goal>` in your orchestrator thread in either order.
