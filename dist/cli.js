#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AgentRunAcpBridge } from "./acp-agent.js";
import { HELP_TEXT, parseCliArgs } from "./config.js";
const VERSION = "0.1.0";
async function readStdin() {
    const chunks = [];
    for await (const c of process.stdin)
        chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
}
/**
 * agentrun-acp login [--key <key>]
 * Key source, first match wins: --key, AGENTRUN_API_KEY, piped stdin, interactive prompt.
 */
async function login(args) {
    const i = args.indexOf("--key");
    let key = i >= 0 ? args[i + 1]?.trim() : undefined;
    key ||= process.env.AGENTRUN_API_KEY?.trim();
    if (!key && !process.stdin.isTTY)
        key = (await readStdin()).trim();
    if (!key) {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        key = (await rl.question("AgentRun API key (console.agentrun.ai > Settings > API keys): ")).trim();
        rl.close();
    }
    if (!key)
        throw new Error("No key given. Use --key <key>, AGENTRUN_API_KEY, or pipe it on stdin.");
    const dir = join(homedir(), ".config", "agentrun-acp");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "credentials.json");
    writeFileSync(file, JSON.stringify({ api_key: key }, null, 2) + "\n", { mode: 0o600 });
    process.stderr.write(`Saved to ${file}\n`);
    await doctor();
}
/** Checks the saved key against AgentRun. Exit code 1 on failure. */
async function doctor() {
    const { config } = parseCliArgs([]);
    const out = (line) => process.stdout.write(line + "\n");
    if (!config.apiKey) {
        out("FAIL no API key. Run: agentrun-acp login --key <key>");
        process.exitCode = 1;
        return;
    }
    let status = 0;
    let body = "";
    try {
        const res = await fetch(`${config.baseUrl}/usage`, {
            headers: { authorization: `Bearer ${config.apiKey}`, accept: "application/json" },
        });
        status = res.status;
        body = await res.text();
    }
    catch (err) {
        body = String(err);
    }
    if (status !== 200) {
        out(`FAIL AgentRun rejected the key (HTTP ${status}). Make a new one at console.agentrun.ai > Settings > API keys.`);
        process.exitCode = 1;
        return;
    }
    const usage = JSON.parse(body);
    out("OK   API key works");
    out(`OK   cash balance $${(usage.account?.balance_usd ?? 0).toFixed(2)} (holds per-run caps; models bill to partner credits)`);
    out(`INFO mode=${config.mode} sandbox=${config.sandboxProvider} harness=${config.harness}`);
    out("INFO an API key can't read partner credits. Check OpenAI and Groundbox say Claimed at");
    out("     https://console.agentrun.ai/settings?section=billing#partner-credits");
}
async function main() {
    if (process.argv[2] === "login") {
        await login(process.argv.slice(3));
        return;
    }
    if (process.argv[2] === "doctor") {
        await doctor();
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
    const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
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
//# sourceMappingURL=cli.js.map