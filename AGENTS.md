# agentrun-acp

ACP agent (stdio) that runs reviews on AgentRun Cloud. Install steps for a user's machine: [INSTALL.md](INSTALL.md).

- Build and test: `npm test` (runs `tsc`, then the mock-API end-to-end tests).
- `src/acp-agent.ts` is the bridge. `src/agentrun-client.ts` wraps the AgentRun v2 API. `src/mcp-server.ts` is the read-only repo server fetch mode exposes over the tunnel.
- AgentRun Cloud quirks the code depends on, verified live: custom MCP servers need a cash deposit, runs need a cap of at least $1, follow-ups return 503 `retryable` while the last turn settles, and the free plan allows 5 runs per 10 minutes. Re-check against the live API before changing any of these paths.
- `dist/` is committed so installing the GitHub tarball (`npm install -g https://github.com/some-du6e/agentrun-acp/archive/refs/heads/main.tar.gz`) works with no build step. After changing `src/`, run `npm run build` and commit `dist/`; CI fails when they differ.
