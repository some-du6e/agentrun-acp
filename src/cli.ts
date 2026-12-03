#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AgentRunAcpBridge } from "./acp-agent.js";
import { HELP_TEXT, parseCliArgs } from "./config.js";

const VERSION = "0.1.0";

async function login(): Promise<void> {
  const { createInterface } = await import("node:readline/promises");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const fromEnv = process.env.AGENTRUN_API_KEY?.trim();
  let key = fromEnv;
  if (!key) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    key = (await rl.question("AgentRun API key (from agentrun.ai → Settings → API keys): ")).trim();
    rl.close();
  }
  if (!key) throw new Error("No key entered.");
  const dir = join(homedir(), ".config", "agentrun-acp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify({ api_key: key }, null, 2) + "\n", { mode: 0o600 });
  process.stderr.write(`Saved to ${file}\n`);
}

async function main(): Promise<void> {
  if (process.argv[2] === "login") {
    await login();
    return;
  }
  const { config, help, version } = parseCliArgs(process.argv.slice(2));

  if (help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const bridge = new AgentRunAcpBridge({ config });
  const app = bridge.createApp();

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );

  const connection = app.connect(stream);

  const cleanup = async () => {
    await bridge.shutdown();
  };

  process.once("SIGINT", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void cleanup().finally(() => process.exit(0));
  });

  await connection.closed;
  await cleanup();
}

main().catch((err) => {
  console.error(`[agentrun-acp] fatal:`, err instanceof Error ? err.message : err);
  process.exit(1);
});
