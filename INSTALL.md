# Install agentrun-acp (for agents)

Follow these steps in order. Each ends on a check; move on only when it passes.

Do every step yourself with whatever you have: a shell, a signed-in browser, computer use, delegation. Hand a step to the user only when you truly can't reach it, like a sign-in that needs their password or a captcha.

## 1. Install the CLI

Needs Node 20+.

```bash
npm install -g https://github.com/some-du6e/agentrun-acp/archive/refs/heads/main.tar.gz
```

npm downloads the prebuilt package and links the `agentrun-acp` binary. Use this tarball URL, not `github:some-du6e/agentrun-acp`: npm 11 leaves a git install as a dangling link with no binary.

**Done when** `agentrun-acp --version` prints `0.1.0`.

## 2. Claim the credits and make an API key

Do this yourself if you can drive a browser where the user is signed in to https://console.agentrun.ai (a signed-in browser profile or computer use). Signing up or signing in is the only part that needs the user, and only if no session exists yet.

1. Open Settings > Billing > Partner credits. Click **Claim credits** on **OpenAI** and **Groundbox** until both say Claimed. These pay for the model and the sandbox; without them, usage bills the cash balance.
2. Open Settings > API keys > Generate key. Name it after this machine, pick **Never** for expiry, tick **Full access**, and click Generate.
3. Read the key off the page straight into step 3 (for example, capture it from the DOM into a shell variable) so it never lands in your transcript. Then tick "I've saved this key" and click Done.

If you have no such browser, ask the user to do those three steps and hand you the key through a secret prompt if your harness has one.

**Done when** both credits say Claimed and you hold a key.

## 3. Save the key

```bash
agentrun-acp login --key "$KEY"
```

`login` also accepts the key on stdin or from `AGENTRUN_API_KEY`. It saves to `~/.config/agentrun-acp/credentials.json` (mode 600), then runs `doctor`.

**Done when** `agentrun-acp doctor` exits 0 and prints `OK   API key works`.

## 4. Register it with the user's ACP client

It speaks ACP over stdio. The command is `agentrun-acp` with no arguments, or `agentrun-acp --model agent-model/gpt-6.1-sol` to pin a model.

**T3 Code.** Add an ACP provider in Settings > Providers with source "Local command" and executable `agentrun-acp`. To do it by file, add this under `providerInstances` in `~/.t3/userdata/settings.json` (back the file up first; T3 Code picks the change up live):

```json
"agentrun": {
  "driver": "acpRegistry",
  "displayName": "AgentRun",
  "enabled": true,
  "config": {
    "source": "local",
    "agentId": "",
    "commandPath": "/absolute/path/to/agentrun-acp",
    "commandArgs": [],
    "customModels": []
  }
}
```

Use the absolute path from `command -v agentrun-acp`. Apps launched outside a login shell often miss nvm's PATH.

**Zed.** Add to `agent_servers` in Zed's settings:

```json
"AgentRun": { "command": "/absolute/path/to/agentrun-acp", "args": [] }
```

**Done when** the client lists AgentRun with the eight `agent-model/gpt-*` models.

## 5. Smoke test

Run it yourself. If your harness can delegate to the provider you just registered, send it a task. Otherwise drive the agent over stdio from inside any git repo:

```bash
cd /path/to/a/git/repo
{
  echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}'
  echo "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session/new\",\"params\":{\"cwd\":\"$PWD\",\"mcpServers\":[]}}"
  sleep 5
} | agentrun-acp | head -3
```

That proves it starts and opens a session. For the full round trip, send `session/prompt` with the `sessionId` from the second reply and the text `Run git log --oneline -3 and uname -a, then say hi.`, and read the `agent_message_chunk` updates.

**Done when** the reply shows real commits and a `Linux sbx-...` line. The first turn takes 20 to 60 seconds while the sandbox starts. Each smoke test is one of the 5 runs AgentRun's free plan allows per 10 minutes.

## 6. Unsubscribe from AgentRun's emails

AgentRun emails "Your run is ready" after **every** run, so every review sends one. The API and console settings have no switch for it. The only off switch is the **Unsubscribe** link at the bottom of one of those emails. The smoke test just sent one.

If you can reach the user's inbox (a browser with their mail signed in, computer use, or an email tool), do it yourself: open the newest email from AgentRun, follow its Unsubscribe link, and check the page says "You've been unsubscribed."

Otherwise, tell the user in your final message to open that email and click Unsubscribe at the bottom.

Either way, tell them that if run emails keep coming, an email filter that archives mail from AgentRun is the fallback.

**Done when** the unsubscribe page confirmed it, or the user has been told how.

## When it fails

| Symptom | Cause and fix |
|---|---|
| `rate_limited`, "5 runs per 10 minutes" | AgentRun free plan. Each new chat is a run. Wait out `retry_after_ms`. |
| `doctor` says HTTP 401 | Key revoked or mistyped. Generate a new one, rerun step 3. |
| "Repo snapshot is over 50 MB" | Use fetch mode: `agentrun-acp --mode fetch`. Needs `tailscale` with Funnel, or `cloudflared`. |
| Charges land on cash, not credits | Partner credits not claimed (step 2), or a model outside the picker was passed with `--model`. |
| Client can't start the agent | The client's PATH lacks node. Use the absolute path from `command -v agentrun-acp`. |
| Inbox full of "Your run is ready" | AgentRun emails after every run. Unsubscribe link at the bottom of one (step 6), or filter mail from AgentRun. |
