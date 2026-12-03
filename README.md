# agentrun-acp

An [ACP](https://agentclientprotocol.com) agent that runs on [AgentRun Cloud](https://agentrun.ai). Plug it into T3 Code, Zed or any ACP client and you get a PR reviewer with real bash, paid for by AgentRun's partner credits.

I built it to spend the $500 OpenAI credit AgentRun hands out. A review costs about $0.04 of that credit, so it lasts a while.

## How it works

Each ACP session gets its own throwaway AgentRun agent.

**Sandbox mode (default).** The bridge tars up your repo (tracked and untracked files minus `.gitignore`, plus `.git`, 50 MB max) and uploads it. AgentRun starts a Groundbox sandbox, the model unpacks the repo and works on it with bash. It can run `git diff`, your tests, `npm install` and so on. Model usage comes out of the OpenAI credit and sandbox time out of the Groundbox credit. When the session closes the bridge deletes the agent and the upload.

**Fetch mode (`--mode fetch`).** No sandbox. The bridge serves your repo read-only over a Tailscale Funnel (or cloudflared) URL with a random per-session path, and the model reads it with AgentRun's built-in `web_fetch`. It gets `git diff/log/show/blame/...`, file listing, file reads and ripgrep. No bash. Use it for repos over 50 MB.

Neither mode can write to your machine. The sandbox works on a copy, so when the agent changes something it prints a patch for you to apply.

## Why not MCP?

The obvious design is to register a local MCP server with AgentRun. It doesn't work on the free tier. AgentRun Cloud only takes `per_run` MCP servers, refuses per-run auth headers ("does not take per-run MCP headers here yet"), and gates custom MCP servers in the console behind a cash deposit. Partner credits don't count as a deposit. Sandbox and fetch mode avoid all of that.

## Install

Easiest: tell your coding agent

> Install https://github.com/some-du6e/agentrun-acp by following its INSTALL.md

[INSTALL.md](INSTALL.md) walks an agent through install, login, adding it to T3 Code or Zed, and a smoke test, with a check at each step.

By hand, with Node 20+:

```bash
npm install -g https://github.com/some-du6e/agentrun-acp/archive/refs/heads/main.tar.gz
agentrun-acp login   # paste an API key from console.agentrun.ai > Settings > API keys
agentrun-acp doctor  # checks the key works
```

Claim the partner credits first, under Settings > Billing > Partner credits in the AgentRun console. You want OpenAI and Groundbox.

Fetch mode also needs `tailscale` with Funnel enabled, or `cloudflared`.

## Add it to T3 Code

Add an ACP provider with source "Local command", command `agentrun-acp`. To pin a model, add arguments:

```
agentrun-acp --model agent-model/gpt-6.1-sol
```

In any other ACP client, point it at the `agentrun-acp` binary. It speaks ACP over stdio.

## Models

The model picker lists exactly the models the OpenAI partner credit covers:

`gpt-6.1-terra` (default), `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`

Pass them with the `agent-model/` prefix, like `--model agent-model/gpt-6.1-sol`. The default harness is `pi`, and `codex` also works.

## Options

```
agentrun-acp login              save your API key to ~/.config/agentrun-acp/credentials.json
--mode sandbox|fetch            default sandbox
--sandbox <provider>            sandbox provider, default groundbox
--model <id>                    default agent-model/gpt-6.1-terra
--harness pi|codex              default pi
--thinking low|medium|high|xhigh
--read-only                     tell the agent not to modify files
--max-cost-usd <n>              per-session cap, default 3
--tunnel auto|tailscale|cloudflared   fetch mode only
--mcp-url <https://...>         fetch mode: use your own public URL
--port <n>                      local server port, fetch mode
--debug                         log to stderr
```

`AGENTRUN_API_KEY` works instead of `login`.

## AgentRun limits you will hit

- AgentRun emails you "Your run is ready" after every single run, so each review sends one. There is no setting for it. Hit **Unsubscribe** at the bottom of the first one you get.
- The free plan allows 5 runs per 10 minutes. Each new chat is one run. Follow-ups in the same chat don't count.
- Every run needs a cost cap of at least $1. AgentRun holds the turn's cost against the cap for about 6 minutes while it settles. With a $1 cap a follow-up can't start until then, which is why the default is $3. You still only pay for what you use.
- Right after an answer, AgentRun rejects follow-ups for 10 to 30 seconds while it wraps up. The bridge waits and retries.
- The sandbox can only reach github.com, npm and PyPI.
- The credits expire on 2027-03-02.

## Development

```bash
npm test
```

The tests run the whole ACP flow against a mock AgentRun API, in both modes.

## License

MIT
