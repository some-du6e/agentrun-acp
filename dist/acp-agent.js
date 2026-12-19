import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AgentApp, PROTOCOL_VERSION, RequestError, } from "@agentclientprotocol/sdk";
import { AgentRunApiError, AgentRunClient, TERMINAL_RUN_STATUSES, WAITING_RUN_STATUSES, } from "./agentrun-client.js";
import { LocalWorkspaceMcpServer } from "./mcp-server.js";
import { startTunnel } from "./tunnel.js";
// Exactly the OpenAI partner credit's model_ids, in the console's order
// (from AgentRun's sponsored-offers list; all run on codex, pi and claude-agent).
const DEFAULT_MODEL_CHOICES = [
    "agent-model/gpt-6.1-terra",
    "agent-model/gpt-6.1-sol",
    "agent-model/gpt-6-astra",
    "agent-model/gpt-6-sol",
    "agent-model/gpt-6-luna",
    "agent-model/gpt-5.6-sol",
    "agent-model/gpt-5.6-terra",
    "agent-model/gpt-5.6-luna",
];
function inferToolKind(toolName) {
    const n = (toolName ?? "").toLowerCase();
    if (n.includes("read") || n.includes("list"))
        return "read";
    if (n.includes("grep") || n.includes("search"))
        return "search";
    if (n.includes("write") || n.includes("edit"))
        return "edit";
    if (n.includes("shell") || n.includes("bash"))
        return "execute";
    return "other";
}
function stripMcpPrefix(toolName) {
    if (!toolName)
        return "tool";
    const match = /^mcp_+[^_]+__+(.+)$/.exec(toolName);
    return match?.[1] ?? toolName;
}
function promptBlocksToText(blocks) {
    const parts = [];
    for (const block of blocks) {
        switch (block.type) {
            case "text":
                parts.push(block.text);
                break;
            case "resource": {
                const r = block.resource;
                if ("text" in r && typeof r.text === "string") {
                    parts.push(`--- ${r.uri} ---\n${r.text}`);
                }
                else {
                    parts.push(`[resource: ${r.uri}]`);
                }
                break;
            }
            case "resource_link":
                parts.push(`[file: ${block.uri}${block.name ? ` (${block.name})` : ""}]`);
                break;
            case "image":
                parts.push(`[image attached: ${block.mimeType}]`);
                break;
            case "audio":
                parts.push(`[audio attached: ${block.mimeType}]`);
                break;
        }
    }
    return parts.join("\n\n").trim();
}
const execFileP = promisify(execFile);
const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
/** Folders never worth uploading from a non-git directory. */
const NON_GIT_EXCLUDES = ["node_modules", ".git", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next", ".cache"];
/** Whether cwd is the top of a git repo (a parent repo doesn't count: we'd snapshot the wrong tree). */
async function isGitRoot(cwd) {
    try {
        const { stdout } = await execFileP("git", ["rev-parse", "--show-toplevel"], { cwd });
        return realpathSync(stdout.trim()) === realpathSync(cwd);
    }
    catch {
        return false;
    }
}
class SnapshotTooLargeError extends Error {
    constructor() {
        super(`Repo snapshot is over ${MAX_SNAPSHOT_BYTES / 1024 / 1024} MB; use --mode fetch for this repo.`);
    }
}
function tarFiles(cwd, files, excludes = []) {
    return new Promise((resolveP, reject) => {
        const tar = spawn("tar", ["-czf", "-", "--ignore-failed-read", ...excludes, "--null", "-T", "-"], { cwd });
        const chunks = [];
        let size = 0;
        tar.stdout.on("data", (c) => {
            size += c.length;
            if (size > MAX_SNAPSHOT_BYTES) {
                tar.kill("SIGKILL");
                reject(new SnapshotTooLargeError());
                return;
            }
            chunks.push(c);
        });
        tar.on("error", reject);
        tar.on("close", (code) => {
            if (size > MAX_SNAPSHOT_BYTES)
                return;
            if (code !== 0 && code !== 1)
                reject(new Error(`tar exited ${code}`));
            else
                resolveP(Buffer.concat(chunks));
        });
        tar.stdin.end(files.join("\0"));
    });
}
/**
 * Materialize a self-contained shallow `.git` (HEAD + base branches) plus any uncommitted
 * tracked diff and untracked files, without duplicating tracked files in the tarball.
 * Works for both git worktrees (where `.git` is a host-path file) and repos with huge `.git/objects`.
 */
export async function snapshotShallowGit(cwd) {
    const stage = mkdtempSync(join(tmpdir(), "agentrun-snap-"));
    try {
        await execFileP("git", ["init", "-q"], { cwd: stage });
        let branch = "current";
        try {
            const { stdout } = await execFileP("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
            const b = stdout.trim();
            if (b && b !== "HEAD")
                branch = b;
        }
        catch { }
        // Only the empty staging repo may fetch into its current (unborn) branch.
        const repoUrl = `file://${realpathSync(cwd)}`;
        await execFileP("git", ["fetch", "-q", "--update-head-ok", "--depth", "20", repoUrl, `HEAD:refs/heads/${branch}`], { cwd: stage });
        await execFileP("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: stage });
        for (const base of ["main", "master"]) {
            if (base === branch)
                continue;
            await execFileP("git", ["fetch", "-q", "--depth", "20", repoUrl, `refs/heads/${base}:refs/heads/${base}`], { cwd: stage }).catch(() => { });
            await execFileP("git", ["fetch", "-q", "--depth", "20", repoUrl, `refs/remotes/origin/${base}:refs/remotes/origin/${base}`], { cwd: stage }).catch(() => { });
        }
        let hasPatch = false;
        try {
            const { stdout: diff } = await execFileP("git", ["diff", "HEAD"], {
                cwd,
                maxBuffer: 32 * 1024 * 1024,
            });
            if (diff.length > 0) {
                writeFileSync(join(stage, ".agentrun-worktree.patch"), diff, "utf8");
                hasPatch = true;
            }
        }
        catch { }
        let untracked = [];
        try {
            const { stdout } = await execFileP("git", ["ls-files", "-z", "--others", "--exclude-standard"], {
                cwd,
                maxBuffer: 32 * 1024 * 1024,
            });
            untracked = stdout.split("\0").filter(Boolean);
        }
        catch { }
        const stageItems = [".git", ...(hasPatch ? [".agentrun-worktree.patch"] : [])];
        const buffer = await new Promise((resolveP, reject) => {
            const args = ["-czf", "-", "--ignore-failed-read", "-C", stage, ...stageItems];
            if (untracked.length > 0) {
                args.push("-C", cwd, "--null", "-T", "-");
            }
            const tar = spawn("tar", args);
            const chunks = [];
            let size = 0;
            tar.stdout.on("data", (c) => {
                size += c.length;
                if (size > MAX_SNAPSHOT_BYTES) {
                    tar.kill("SIGKILL");
                    reject(new SnapshotTooLargeError());
                    return;
                }
                chunks.push(c);
            });
            tar.on("error", reject);
            tar.on("close", (code) => {
                if (size > MAX_SNAPSHOT_BYTES)
                    return;
                if (code !== 0 && code !== 1)
                    reject(new Error(`tar exited ${code}`));
                else
                    resolveP(Buffer.concat(chunks));
            });
            if (untracked.length > 0) {
                tar.stdin.end(untracked.join("\0"));
            }
            else {
                tar.stdin.end();
            }
        });
        return { buffer, needsCheckout: true, hasPatch };
    }
    finally {
        rmSync(stage, { recursive: true, force: true });
    }
}
/**
 * tar.gz of the workspace. In a git repo:
 * - Worktrees (where `.git` is a file pointing to a host path) always use a self-contained shallow `.git`.
 * - Normal repos try the fast full snapshot first, and automatically fall back to a shallow `.git`
 *   snapshot if the full repo exceeds MAX_SNAPSHOT_BYTES.
 * Elsewhere: the whole folder minus NON_GIT_EXCLUDES at any depth.
 */
async function snapshotRepo(cwd, isGit) {
    if (!isGit) {
        const buffer = await tarFiles(cwd, ["."], NON_GIT_EXCLUDES.map((d) => `--exclude=${d}`));
        return { buffer, needsCheckout: false, hasPatch: false };
    }
    let isWorktree = false;
    try {
        isWorktree = statSync(join(cwd, ".git")).isFile();
    }
    catch { }
    if (isWorktree) {
        return await snapshotShallowGit(cwd);
    }
    try {
        const { stdout } = await execFileP("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
            cwd,
            maxBuffer: 64 * 1024 * 1024,
        });
        const files = stdout.split("\0").filter(Boolean);
        files.push(".git");
        const buffer = await tarFiles(cwd, files);
        return { buffer, needsCheckout: false, hasPatch: false };
    }
    catch (err) {
        if (err instanceof SnapshotTooLargeError) {
            return await snapshotShallowGit(cwd);
        }
        throw err;
    }
}
function buildSandboxInstructions(cwd, readOnly, isGit, opts = {}) {
    const unpackCmd = opts.needsCheckout
        ? `mkdir -p /workspace/repo && tar -xzf /workspace/inputs/workspace.tgz -C /workspace/repo && cd /workspace/repo && git checkout -f${opts.hasPatch ? " && git apply .agentrun-worktree.patch && rm -f .agentrun-worktree.patch" : ""}`
        : "mkdir -p /workspace/repo && tar -xzf /workspace/inputs/workspace.tgz -C /workspace/repo && cd /workspace/repo";
    return [
        "You are a coding and code-review agent. Answer what the user actually says; a greeting or a question about you needs no tools.",
        `The user's ${isGit ? "git repository" : "folder (not a git repository, so there is no git history or diff)"} at ${cwd} on their machine was uploaded as /workspace/inputs/workspace.tgz.`,
        `When the task needs those files, unpack them once with bash: \`${unpackCmd}\`.` +
            (isGit ? " Then `git status` and `git diff` show the working state." : " node_modules, build output and .git folders were left out."),
        "Work inside /workspace/repo with bash: rg, run tests or linters, install deps.",
        "Network: only github.com, codeload.github.com, npm and PyPI are reachable. api.github.com is blocked and there is no `gh` and no GitHub login, so you can clone public repos but cannot push, open PRs or read CI. Say so plainly when a task needs that.",
        "This is a copy: changes here do NOT reach the user's machine.",
        readOnly
            ? "Do not modify files; review and explain. When you suggest a fix, show the exact patch."
            : "If you change files, finish by printing `git diff` of your changes as a unified diff so the user can apply it.",
        "Always read the real diff and files before making claims. Be concise and cite file paths and line numbers.",
    ].join("\n");
}
function buildSystemInstructions(cwd, base, readOnly) {
    return [
        `You are a coding and code-review agent for the user's local repository (${cwd}).`,
        "You reach that repository ONLY through your web_fetch tool, via this private read-only HTTP API (plain-text responses):",
        `- ${base}/git?a=status , ${base}/git?a=diff&a=main...HEAD , ${base}/git?a=log&a=--oneline&a=-20 , ${base}/git?a=show&a=<rev> (each a= is one git argument; allowed: diff, log, show, status, blame, branch, rev-parse, ls-files, merge-base, shortlog)`,
        `- ${base}/ls?path=<dir>&depth=3   list files`,
        `- ${base}/read?path=<file>&offset=<line>&limit=<lines>   read a file with line numbers`,
        `- ${base}/grep?pattern=<regex>&path=<dir>   ripgrep search`,
        "URL-encode query values. web_fetch reads each URL once per run, so vary the query if you need a fresh read.",
        readOnly
            ? "You cannot change files. Review and explain; when you suggest a fix, show the exact patch."
            : "You cannot change files directly. When a change is needed, give the exact patch (unified diff) so the user can apply it.",
        "Always read the real diff and files before making claims. Be concise and cite file paths and line numbers.",
    ].join("\n");
}
export class AgentRunAcpBridge {
    config;
    client;
    mcpServer;
    startTunnelFn;
    sessions = new Map();
    mcpServerName;
    tunnel;
    capabilities;
    infraPromise;
    closed = false;
    constructor(deps) {
        this.config = deps.config;
        this.client =
            deps.client ??
                new AgentRunClient({
                    baseUrl: deps.config.baseUrl,
                    apiKey: deps.config.apiKey,
                    debug: deps.config.debug,
                });
        this.mcpServer =
            deps.mcpServer ??
                new LocalWorkspaceMcpServer({
                    readOnly: deps.config.readOnly,
                    debug: deps.config.debug,
                });
        this.startTunnelFn = deps.startTunnelFn ?? startTunnel;
        this.mcpServerName =
            deps.config.mcpServerName ||
                `acp-${randomBytes(4).toString("hex")}`;
    }
    createApp() {
        const app = new AgentApp({ name: "agentrun-acp" });
        app.onRequest("initialize", async () => {
            // Best-effort prefetch of public capabilities without blocking handshake
            void this.fetchCapabilitiesSafe();
            return {
                protocolVersion: PROTOCOL_VERSION,
                agentInfo: {
                    name: "agentrun-acp",
                    title: "AgentRun Cloud",
                    version: "0.1.0",
                },
                agentCapabilities: {
                    loadSession: false,
                    promptCapabilities: {
                        embeddedContext: true,
                        image: false,
                        audio: false,
                    },
                },
            };
        });
        app.onRequest("session/new", async ({ params }) => {
            if (!this.client.hasApiKey()) {
                throw RequestError.authRequired(undefined, "Missing AgentRun credentials. Run `agentrun-acp login` once (or set AGENTRUN_API_KEY).");
            }
            if (this.config.mode === "fetch") {
                await this.ensureInfrastructure();
            }
            else {
                await this.fetchCapabilitiesSafe();
            }
            const sessionId = randomUUID();
            const cwd = params.cwd || process.cwd();
            const readOnly = this.config.readOnly;
            const mcpToken = this.mcpServer.registerSession({ sessionId, cwd, readOnly });
            const harness = this.config.harness;
            const model = this.config.model ?? this.defaultModelFor(harness);
            const session = {
                sessionId,
                cwd,
                mcpToken,
                harness,
                model,
                thinking: this.config.thinking,
                readOnly,
                mode: this.config.mode,
                fileIds: [],
                runId: undefined,
                agentId: undefined,
                nextAfter: 0,
                seenRowIds: new Set(),
                activeAbort: undefined,
            };
            this.sessions.set(sessionId, session);
            return {
                sessionId,
                configOptions: this.buildConfigOptions(session),
            };
        });
        app.onRequest("session/set_config_option", async ({ params }) => {
            const session = this.sessions.get(params.sessionId);
            if (!session) {
                throw RequestError.resourceNotFound(params.sessionId);
            }
            const value = "value" in params ? params.value : undefined;
            switch (params.configId) {
                case "model":
                    if (typeof value === "string" && value) {
                        session.model = value;
                    }
                    break;
                case "harness":
                    if (value === "codex" || value === "pi") {
                        session.harness = value;
                    }
                    break;
                case "thought_level":
                    if (value === "default") {
                        session.thinking = undefined;
                    }
                    else if (value === "low" || value === "medium" || value === "high" || value === "xhigh") {
                        session.thinking = value;
                    }
                    break;
                case "mode":
                    if ((value === "sandbox" || value === "fetch") && !session.runId) {
                        session.mode = value;
                    }
                    break;
                case "read_only":
                    if (typeof value === "boolean") {
                        session.readOnly = value;
                        this.mcpServer.setSessionReadOnly(session.mcpToken, session.readOnly);
                    }
                    break;
            }
            return {
                configOptions: this.buildConfigOptions(session),
            };
        });
        app.onRequest("session/prompt", async ({ params, client, signal }) => {
            const session = this.sessions.get(params.sessionId);
            if (!session) {
                throw RequestError.resourceNotFound(params.sessionId);
            }
            return await this.handlePrompt(session, params.prompt, client, signal);
        });
        app.onNotification("session/cancel", async ({ params }) => {
            const session = this.sessions.get(params.sessionId);
            if (!session)
                return;
            session.activeAbort?.abort();
            if (session.runId) {
                await this.client.stopRun(session.runId);
            }
        });
        app.onRequest("session/close", async ({ params }) => {
            await this.closeSession(params.sessionId);
            return {};
        });
        return app;
    }
    async shutdown() {
        if (this.closed)
            return;
        this.closed = true;
        for (const id of [...this.sessions.keys()]) {
            await this.closeSession(id);
        }
        if (this.tunnel) {
            await this.tunnel.close();
            this.tunnel = undefined;
        }
        await this.mcpServer.close();
    }
    async closeSession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session)
            return;
        this.sessions.delete(sessionId);
        session.activeAbort?.abort();
        this.mcpServer.unregisterSession(session.mcpToken);
        if (session.runId && this.config.purgeOnClose) {
            await this.client.deleteRun(session.runId);
        }
        if (session.agentId) {
            await this.client.deleteAgent(session.agentId);
        }
        for (const fileId of session.fileIds) {
            await this.client.deleteFile(fileId);
        }
    }
    async fetchCapabilitiesSafe() {
        if (this.capabilities)
            return;
        try {
            this.capabilities = await this.client.getCapabilities();
        }
        catch (err) {
            if (this.config.debug) {
                console.error("[agentrun-acp] capabilities fetch failed:", err);
            }
        }
    }
    defaultModelFor(harness) {
        const cap = this.capabilities?.harnesses?.find((h) => h.id === harness);
        return DEFAULT_MODEL_CHOICES[0];
    }
    availableModelsFor(_harness) {
        const set = new Set();
        if (this.config.model)
            set.add(this.config.model);
        for (const m of DEFAULT_MODEL_CHOICES)
            set.add(m);
        return [...set];
    }
    buildConfigOptions(session) {
        const models = this.availableModelsFor(session.harness);
        const currentModel = session.model ?? models[0] ?? DEFAULT_MODEL_CHOICES[0];
        return [
            {
                id: "model",
                name: "Model",
                description: "AgentRun Cloud model to run",
                category: "model",
                type: "select",
                currentValue: currentModel,
                options: models.map((m) => ({ value: m, name: m })),
            },
            {
                id: "harness",
                name: "Harness",
                description: "AgentRun harness (codex for OpenAI Responses API, pi for lightweight runner)",
                category: "mode",
                type: "select",
                currentValue: session.harness,
                options: [
                    { value: "codex", name: "Codex (native OpenAI)" },
                    { value: "pi", name: "Pi (lightweight)" },
                ],
            },
            {
                id: "thought_level",
                name: "Reasoning Effort",
                description: "Model thinking level",
                category: "thought_level",
                type: "select",
                currentValue: session.thinking ?? "default",
                options: [
                    { value: "default", name: "Default" },
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                    { value: "xhigh", name: "Extra High" },
                ],
            },
            {
                id: "mode",
                name: "Workspace",
                description: "Sandbox: repo snapshot + bash on Groundbox. Fetch: read-only over a tunnel, no bash.",
                category: "mode",
                type: "select",
                currentValue: session.mode,
                options: [
                    { value: "sandbox", name: "Sandbox (bash)" },
                    { value: "fetch", name: "Fetch (read-only, no bash)" },
                ],
            },
            {
                id: "read_only",
                name: "Read-only workspace",
                description: "Tell the agent not to modify files (review only)",
                type: "boolean",
                currentValue: session.readOnly,
            },
        ];
    }
    /** Send a follow-up; if the run is still wrapping up its last turn, wait and retry. */
    async sendFollowUp(runId, text, signal) {
        const deadline = Date.now() + 8 * 60_000;
        for (;;) {
            try {
                await this.client.sendMessage(runId, text, signal);
                return;
            }
            catch (err) {
                const status = err instanceof AgentRunApiError ? err.status : 0;
                let body = {};
                try {
                    body = JSON.parse(err instanceof AgentRunApiError ? err.bodyText : "{}");
                }
                catch { }
                const retryable = body.error?.retryable === true || status === 409 || status === 423 || status === 425 || status === 503;
                if (!retryable || Date.now() > deadline || signal.aborted) {
                    throw err;
                }
                const waitMs = Math.min(Math.max(body.error?.retry_after_ms ?? 3000, 1000), 15_000);
                if (this.config.debug)
                    console.error(`[agentrun-acp] run busy (${status}); retrying follow-up in ${waitMs}ms`);
                await new Promise((r) => setTimeout(r, waitMs));
            }
        }
    }
    async ensureInfrastructure() {
        if (!this.infraPromise) {
            this.infraPromise = (async () => {
                await this.fetchCapabilitiesSafe();
                const { url: localBaseUrl } = await this.mcpServer.start(this.config.mcpPort);
                this.tunnel = await this.startTunnelFn({
                    localBaseUrl,
                    mcpPath: this.mcpServer.mcpPath,
                    overrideMcpUrl: this.config.mcpUrl,
                    provider: this.config.tunnel,
                    debug: this.config.debug,
                });
                if (this.config.debug) {
                    console.error(`[agentrun-acp] ready: tunnel=${this.tunnel.mcpUrl}`);
                }
            })().catch((err) => {
                this.infraPromise = undefined;
                throw err;
            });
        }
        await this.infraPromise;
    }
    async handlePrompt(session, blocks, client, requestSignal) {
        const promptText = promptBlocksToText(blocks);
        if (!promptText) {
            return { stopReason: "end_turn" };
        }
        const turnAbort = new AbortController();
        session.activeAbort = turnAbort;
        const onReqAbort = () => turnAbort.abort();
        requestSignal.addEventListener("abort", onReqAbort, { once: true });
        try {
            if (session.mode === "fetch")
                await this.ensureInfrastructure();
            const repoBase = session.mode === "fetch" ? `${this.tunnel.mcpUrl}/s/${session.mcpToken}` : "";
            if (!session.runId) {
                const isGit = session.mode === "sandbox" ? await isGitRoot(session.cwd) : true;
                let snapOpts = {};
                if (session.mode === "sandbox" && session.fileIds.length === 0) {
                    const snapshot = await snapshotRepo(session.cwd, isGit);
                    snapOpts = { needsCheckout: snapshot.needsCheckout, hasPatch: snapshot.hasPatch };
                    if (this.config.debug) {
                        console.error(`[agentrun-acp] uploading repo snapshot: ${(snapshot.buffer.length / 1024).toFixed(0)} KiB (needsCheckout=${snapshot.needsCheckout}, hasPatch=${snapshot.hasPatch})`);
                    }
                    session.fileIds.push(await this.client.uploadFile("workspace.tgz", snapshot.buffer, "application/gzip", turnAbort.signal));
                }
                if (!session.agentId) {
                    session.agentId = await this.client.createAgent({
                        name: `acp-${session.sessionId.slice(0, 8)}`,
                        description: `T3 Code ACP session for ${session.cwd}`,
                        instructions: session.mode === "sandbox"
                            ? buildSandboxInstructions(session.cwd, session.readOnly, isGit, snapOpts)
                            : buildSystemInstructions(session.cwd, repoBase, session.readOnly),
                        harness: session.harness,
                        ...(session.model ? { model: session.model } : {}),
                        ...(session.thinking ? { thinking: session.thinking } : {}),
                        ...(session.mode === "sandbox"
                            ? {
                                // Real bash on a sandbox box, paid from the provider's partner credit.
                                tools: ["read", "write", "edit", "bash"],
                                computer: { kind: "sandbox", provider: this.config.sandboxProvider },
                            }
                            : {
                                // Built-in web_fetch reads the repo over the tunnel. No custom MCP server,
                                // which AgentRun Cloud locks behind a cash deposit.
                                tools: ["web_fetch"],
                                tool_settings: { web_fetch: { permission: "allow" } },
                                computer: { kind: "none" },
                            }),
                        approvals: "never",
                        learning: false,
                        checkout: "none",
                        ...(this.config.maxCostUsd ? { max_cost_usd: this.config.maxCostUsd } : {}),
                    }, turnAbort.signal);
                }
                const run = await this.client.startRun(session.agentId, {
                    input: { content: promptText },
                    ...(session.mode === "sandbox" ? { file_ids: session.fileIds } : {}),
                    labels: { source: "agentrun-acp" },
                    ...(this.config.maxCostUsd ? { max_cost_usd: this.config.maxCostUsd } : {}),
                }, turnAbort.signal);
                session.runId = run.id;
                session.nextAfter = 0;
                session.seenRowIds.clear();
            }
            else {
                await this.sendFollowUp(session.runId, promptText, turnAbort.signal);
            }
            const runId = session.runId;
            let lastTextEmitted = "";
            let firstPoll = true;
            while (true) {
                if (turnAbort.signal.aborted) {
                    return { stopReason: "cancelled" };
                }
                const page = await this.client.getTimelinePage(runId, {
                    after: session.nextAfter,
                    waitMs: firstPoll ? 0 : 20_000,
                    callsWhole: true,
                    signal: turnAbort.signal,
                });
                firstPoll = false;
                session.nextAfter = page.next_after;
                let answered = false;
                for (const row of page.rows) {
                    if (session.seenRowIds.has(row.id))
                        continue;
                    session.seenRowIds.add(row.id);
                    if (row.kind === "final_answer")
                        answered = true;
                    lastTextEmitted = await this.emitTimelineRow(session.sessionId, row, client, lastTextEmitted);
                }
                // The final_answer row arrives about a minute before AgentRun finishes its
                // wrap-up (billing, sandbox teardown), so end the turn on the answer itself.
                const isDone = answered ||
                    (TERMINAL_RUN_STATUSES.has(page.status) && page.final) ||
                    WAITING_RUN_STATUSES.has(page.status);
                if (isDone) {
                    if (page.status === "cancelled") {
                        session.runId = undefined;
                        return { stopReason: "cancelled" };
                    }
                    if (page.status === "failed") {
                        session.runId = undefined;
                    }
                    return { stopReason: "end_turn" };
                }
                if (page.unchanged && !page.has_more && page.poll_after_ms) {
                    await new Promise((res) => {
                        const t = setTimeout(res, Math.min(page.poll_after_ms, 2000));
                        turnAbort.signal.addEventListener("abort", () => {
                            clearTimeout(t);
                            res();
                        }, { once: true });
                    });
                }
            }
        }
        catch (err) {
            if (turnAbort.signal.aborted) {
                return { stopReason: "cancelled" };
            }
            if (err instanceof RequestError)
                throw err;
            const detail = err instanceof AgentRunApiError
                ? `API HTTP ${err.status} on ${err.path}`
                : err instanceof Error ? err.message.slice(0, 500) : "Prompt failed";
            throw new RequestError(-32000, `AgentRun: ${detail}`);
        }
        finally {
            requestSignal.removeEventListener("abort", onReqAbort);
            if (session.activeAbort === turnAbort) {
                session.activeAbort = undefined;
            }
        }
    }
    async emitTimelineRow(sessionId, row, client, lastTextEmitted) {
        const send = async (update) => {
            await client.notify("session/update", { sessionId, update });
        };
        switch (row.kind) {
            case "thinking": {
                const text = row.text || row.summary;
                if (text) {
                    await send({
                        sessionUpdate: "agent_thought_chunk",
                        content: { type: "text", text },
                    });
                }
                return lastTextEmitted;
            }
            case "tool_use": {
                const toolCallId = row.tool_use_id || row.id;
                const shortName = stripMcpPrefix(row.tool_name);
                await send({
                    sessionUpdate: "tool_call",
                    toolCallId,
                    title: row.summary || shortName,
                    name: shortName,
                    kind: inferToolKind(shortName),
                    status: "in_progress",
                    rawInput: row.tool_input ?? row.tool_input_preview ?? undefined,
                });
                return lastTextEmitted;
            }
            case "tool_result": {
                const toolCallId = row.tool_use_id || row.id;
                const outputText = row.tool_result_text ?? row.tool_result_preview ?? row.text ?? "";
                await send({
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    status: row.tool_status === "failed" ? "failed" : "completed",
                    content: outputText
                        ? [{ type: "content", content: { type: "text", text: outputText } }]
                        : undefined,
                    rawOutput: outputText || undefined,
                });
                return lastTextEmitted;
            }
            case "text_block": {
                const text = row.text || "";
                if (text.trim()) {
                    await send({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text },
                    });
                    return text.trim();
                }
                return lastTextEmitted;
            }
            case "final_answer": {
                const text = row.text || "";
                if (text.trim() && text.trim() !== lastTextEmitted) {
                    await send({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text },
                    });
                    return text.trim();
                }
                return lastTextEmitted;
            }
            case "error": {
                const text = row.text || row.summary || "AgentRun error";
                await send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `\n\n**AgentRun Error:** ${text}\n` },
                });
                return lastTextEmitted;
            }
            default:
                return lastTextEmitted;
        }
    }
}
//# sourceMappingURL=acp-agent.js.map