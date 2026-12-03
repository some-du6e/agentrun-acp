import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 48_000;
const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
const MAX_SHELL_TIMEOUT_MS = 120_000;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const IGNORED_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    "target",
    ".next",
    ".turbo",
    "__pycache__",
    ".venv",
]);
function safeEqual(a, b) {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length)
        return false;
    return timingSafeEqual(ab, bb);
}
function truncateText(text, limit = MAX_OUTPUT_CHARS) {
    if (text.length <= limit)
        return text;
    return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
}
function resolvePath(cwd, targetPath) {
    const root = resolve(cwd);
    const full = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
    if (full !== root && !full.startsWith(root + sep)) {
        throw new Error(`path escapes the workspace: ${targetPath}`);
    }
    // Follow symlinks too, so a link inside the repo can't point outside it.
    try {
        const real = realpathSync(full);
        const realRoot = realpathSync(root);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) {
            throw new Error(`path escapes the workspace: ${targetPath}`);
        }
    }
    catch (err) {
        if (err instanceof Error && err.message.startsWith("path escapes"))
            throw err;
    }
    return full;
}
export function buildToolDefs(readOnly) {
    const tools = [
        {
            name: "read_file",
            description: "Read a text file from the local workspace with 1-based line numbers. Optionally specify start_line and end_line.",
            inputSchema: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File path relative to workspace root or absolute." },
                    start_line: { type: "integer", description: "1-based first line to read (optional)." },
                    end_line: { type: "integer", description: "1-based last line to read, inclusive (optional)." },
                },
                required: ["path"],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        {
            name: "list_files",
            description: "List files and directories under a workspace path (skips .git and node_modules).",
            inputSchema: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Directory path (defaults to workspace root)." },
                    max_depth: { type: "integer", description: "Max recursion depth (default 3, max 6)." },
                    max_entries: { type: "integer", description: "Max entries to return (default 200)." },
                },
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        {
            name: "grep",
            description: "Search for a regex pattern across files in the workspace using ripgrep (rg). Returns file:line:text matches.",
            inputSchema: {
                type: "object",
                properties: {
                    pattern: { type: "string", description: "Regex pattern to search for." },
                    path: { type: "string", description: "Subdirectory or file to search (defaults to workspace root)." },
                    glob: { type: "string", description: "Optional glob filter (e.g. '*.ts')." },
                    max_matches: { type: "integer", description: "Maximum matching lines (default 100)." },
                },
                required: ["pattern"],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        {
            name: "shell",
            description: "Run a bash command in the workspace directory (great for git diff, git log, gh pr view, running single tests, etc.).",
            inputSchema: {
                type: "object",
                properties: {
                    command: { type: "string", description: "Shell command to execute via bash -lc." },
                    timeout_ms: { type: "integer", description: "Timeout in milliseconds (default 30000, max 120000)." },
                },
                required: ["command"],
                additionalProperties: false,
            },
            annotations: {
                readOnlyHint: readOnly,
                destructiveHint: !readOnly,
                openWorldHint: true,
            },
        },
    ];
    if (!readOnly) {
        tools.push({
            name: "write_file",
            description: "Create or overwrite a file in the workspace (creates parent directories as needed).",
            inputSchema: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File path relative to workspace root or absolute." },
                    content: { type: "string", description: "Full UTF-8 file contents." },
                },
                required: ["path", "content"],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        }, {
            name: "edit_file",
            description: "Replace an exact text snippet in an existing file.",
            inputSchema: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File path relative to workspace root or absolute." },
                    old_text: { type: "string", description: "Exact existing text to replace." },
                    new_text: { type: "string", description: "Replacement text." },
                    replace_all: { type: "boolean", description: "Replace all occurrences (default false)." },
                },
                required: ["path", "old_text", "new_text"],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        });
    }
    return tools;
}
export class LocalWorkspaceMcpServer {
    discoveryToken;
    sessions = new Map();
    readOnlyDefault;
    debug;
    server;
    port = 0;
    constructor(opts) {
        this.readOnlyDefault = opts.readOnly;
        this.debug = Boolean(opts.debug);
        this.discoveryToken = `acp_disc_${randomBytes(24).toString("base64url")}`;
    }
    get localUrl() {
        return `http://127.0.0.1:${this.port}`;
    }
    get mcpPath() {
        return "/mcp";
    }
    registerSession(scope) {
        const token = `acp_sess_${randomBytes(24).toString("base64url")}`;
        this.sessions.set(token, scope);
        return token;
    }
    setSessionReadOnly(token, readOnly) {
        const scope = this.sessions.get(token);
        if (scope)
            scope.readOnly = readOnly;
    }
    unregisterSession(token) {
        this.sessions.delete(token);
    }
    async start(preferredPort = 0) {
        if (this.server)
            return { port: this.port, url: this.localUrl };
        const srv = createServer((req, res) => {
            void this.handleHttp(req, res).catch((err) => {
                if (this.debug) {
                    console.error("[agentrun-acp:mcp] unhandled error:", err);
                }
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "internal_error" }));
                }
            });
        });
        await new Promise((resolvePromise, reject) => {
            srv.once("error", reject);
            srv.listen(preferredPort, "127.0.0.1", () => {
                srv.off("error", reject);
                resolvePromise();
            });
        });
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
            throw new Error("Failed to bind local MCP server port");
        }
        this.port = addr.port;
        this.server = srv;
        return { port: this.port, url: this.localUrl };
    }
    async close() {
        if (!this.server)
            return;
        const srv = this.server;
        this.server = undefined;
        await new Promise((res) => srv.close(() => res()));
    }
    authenticate(req) {
        const auth = req.headers.authorization;
        if (!auth || !auth.startsWith("Bearer "))
            return null;
        const token = auth.slice("Bearer ".length).trim();
        if (!token)
            return null;
        if (safeEqual(token, this.discoveryToken)) {
            return { kind: "discovery" };
        }
        for (const [sessToken, scope] of this.sessions.entries()) {
            if (safeEqual(token, sessToken)) {
                return { kind: "session", scope };
            }
        }
        return null;
    }
    async readJsonBody(req) {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > MAX_BODY_BYTES) {
                throw new Error("Request body too large");
            }
            chunks.push(buf);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        return JSON.parse(raw);
    }
    sendJson(res, status, body) {
        const payload = JSON.stringify(body);
        res.writeHead(status, {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
        });
        res.end(payload);
    }
    async handleHttp(req, res) {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/health") {
            this.sendJson(res, 200, { ok: true });
            return;
        }
        // Read-only GET API for the cloud model's built-in web_fetch: /mcp/s/<token>/<op>?...
        const getMatch = /^\/mcp\/s\/([A-Za-z0-9_-]+)\/(read|ls|grep|git)$/.exec(url.pathname);
        if (req.method === "GET" && getMatch) {
            const scope = this.sessions.get(getMatch[1]);
            if (!scope) {
                this.sendJson(res, 404, { error: "not_found" });
                return;
            }
            const q = Object.fromEntries(url.searchParams.entries());
            try {
                let text;
                switch (getMatch[2]) {
                    case "read":
                        text = await this.toolReadFile(scope.cwd, { path: q.path, offset: q.offset ? Number(q.offset) : undefined, limit: q.limit ? Number(q.limit) : undefined });
                        break;
                    case "ls":
                        text = await this.toolListFiles(scope.cwd, { path: q.path, max_depth: q.depth ? Number(q.depth) : undefined, max_entries: 1000 });
                        break;
                    case "grep":
                        text = await this.toolGrep(scope.cwd, { pattern: q.pattern, path: q.path, max_matches: 300 });
                        break;
                    default:
                        text = await this.readOnlyGit(scope.cwd, url.searchParams.getAll("a"));
                }
                res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" });
                res.end(text);
            }
            catch (err) {
                res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
                res.end(`error: ${err instanceof Error ? err.message : String(err)}`);
            }
            return;
        }
        // Session token can ride in the path (/mcp/s/<token>) because AgentRun Cloud won't send per-run headers.
        const pathToken = /^\/mcp\/s\/([A-Za-z0-9_-]+)$/.exec(url.pathname)?.[1];
        if (url.pathname !== "/mcp" && url.pathname !== "/" && !pathToken) {
            this.sendJson(res, 404, { error: "not_found" });
            return;
        }
        if (req.method === "GET" || req.method === "DELETE") {
            res.writeHead(405, { allow: "POST" });
            res.end();
            return;
        }
        if (req.method !== "POST") {
            res.writeHead(405, { allow: "POST" });
            res.end();
            return;
        }
        // AgentRun probes initialize/tools/list without credentials; only tools/call needs a session token.
        const pathScope = pathToken ? this.sessions.get(pathToken) : undefined;
        if (pathToken && !pathScope) {
            this.sendJson(res, 404, { error: "not_found" });
            return;
        }
        const auth = (pathScope ? { kind: "session", scope: pathScope } : null) ??
            this.authenticate(req) ??
            { kind: "discovery" };
        if (!auth) {
            this.sendJson(res, 401, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32001, message: "Unauthorized" },
            });
            return;
        }
        let body;
        try {
            body = await this.readJsonBody(req);
        }
        catch {
            this.sendJson(res, 400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "Parse error" },
            });
            return;
        }
        const { id, method, params } = body;
        // Notifications (no id) get 202 Accepted
        if (id === undefined) {
            res.writeHead(202);
            res.end();
            return;
        }
        if (this.debug) {
            console.error(`[agentrun-acp:mcp] ${auth.kind} -> ${method}`);
        }
        switch (method) {
            case "initialize": {
                const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
                const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
                this.sendJson(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    result: {
                        protocolVersion,
                        capabilities: { tools: { listChanged: false } },
                        serverInfo: { name: "agentrun-acp-workspace", version: "0.1.0" },
                    },
                });
                return;
            }
            case "ping": {
                this.sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
                return;
            }
            case "tools/list": {
                this.sendJson(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    result: { tools: buildToolDefs(false) },
                });
                return;
            }
            case "tools/call": {
                if (auth.kind !== "session") {
                    this.sendJson(res, 403, {
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32001, message: "Session token required for tools/call" },
                    });
                    return;
                }
                const toolName = typeof params?.name === "string" ? params.name : "";
                const args = (params?.arguments && typeof params.arguments === "object"
                    ? params.arguments
                    : {});
                const result = await this.executeTool(auth.scope, toolName, args);
                this.sendJson(res, 200, { jsonrpc: "2.0", id, result });
                return;
            }
            default: {
                this.sendJson(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32601, message: `Method not found: ${String(method)}` },
                });
                return;
            }
        }
    }
    async executeTool(scope, name, args) {
        try {
            switch (name) {
                case "read_file":
                    return { content: [{ type: "text", text: await this.toolReadFile(scope.cwd, args) }] };
                case "list_files":
                    return { content: [{ type: "text", text: await this.toolListFiles(scope.cwd, args) }] };
                case "grep":
                    return { content: [{ type: "text", text: await this.toolGrep(scope.cwd, args) }] };
                case "shell":
                    return { content: [{ type: "text", text: await this.toolShell(scope.cwd, args) }] };
                case "write_file":
                    if (scope.readOnly) {
                        return { content: [{ type: "text", text: "write_file is disabled in --read-only mode." }], isError: true };
                    }
                    return { content: [{ type: "text", text: await this.toolWriteFile(scope.cwd, args) }] };
                case "edit_file":
                    if (scope.readOnly) {
                        return { content: [{ type: "text", text: "edit_file is disabled in --read-only mode." }], isError: true };
                    }
                    return { content: [{ type: "text", text: await this.toolEditFile(scope.cwd, args) }] };
                default:
                    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
            }
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
        }
    }
    async readOnlyGit(cwd, args) {
        const allowed = new Set(["diff", "log", "show", "status", "blame", "branch", "rev-parse", "ls-files", "merge-base", "shortlog"]);
        const sub = args[0] ?? "status";
        if (!allowed.has(sub))
            throw new Error(`git ${sub} is not allowed (read-only: ${[...allowed].join(", ")})`);
        if (args.some((a) => /^--(output|exec|upload-pack|ext-diff|textconv)/.test(a) || a === "-o")) {
            throw new Error("that git option is not allowed");
        }
        const { execFile } = await import("node:child_process");
        return await new Promise((resolveP) => {
            execFile("git", ["--no-pager", "-c", "core.fsmonitor=false", sub, ...(sub === "diff" || sub === "show" || sub === "log" ? ["--no-ext-diff", "--no-textconv"] : []), ...args.slice(1)], { cwd, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
                const out = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`;
                resolveP(err && !stdout ? `error: ${err.message}\n${out}` : out.slice(0, 400_000));
            });
        });
    }
    async toolReadFile(cwd, args) {
        const rawPath = String(args.path ?? "");
        if (!rawPath)
            throw new Error("path is required");
        const fullPath = resolvePath(cwd, rawPath);
        const content = await readFile(fullPath, "utf8");
        const lines = content.split("\n");
        const startLine = Math.max(1, typeof args.start_line === "number" ? Math.floor(args.start_line) : 1);
        const endLine = Math.min(lines.length, typeof args.end_line === "number" ? Math.floor(args.end_line) : lines.length);
        const slice = lines.slice(startLine - 1, endLine);
        const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`).join("\n");
        const header = `File: ${relative(cwd, fullPath) || fullPath} (lines ${startLine}-${endLine} of ${lines.length})\n`;
        return truncateText(header + numbered);
    }
    async toolListFiles(cwd, args) {
        const rawPath = typeof args.path === "string" && args.path ? args.path : ".";
        const root = resolvePath(cwd, rawPath);
        const maxDepth = Math.min(6, Math.max(1, typeof args.max_depth === "number" ? Math.floor(args.max_depth) : 3));
        const maxEntries = Math.min(1000, Math.max(1, typeof args.max_entries === "number" ? Math.floor(args.max_entries) : 200));
        const results = [];
        const walk = async (dir, depth) => {
            if (depth > maxDepth || results.length >= maxEntries)
                return;
            const entries = await readdir(dir, { withFileTypes: true });
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (results.length >= maxEntries)
                    break;
                if (IGNORED_DIRS.has(entry.name))
                    continue;
                const full = resolve(dir, entry.name);
                const rel = relative(cwd, full) || entry.name;
                if (entry.isDirectory()) {
                    results.push(`${rel}/`);
                    await walk(full, depth + 1);
                }
                else {
                    results.push(rel);
                }
            }
        };
        const st = await stat(root);
        if (!st.isDirectory()) {
            return `${relative(cwd, root) || root}`;
        }
        await walk(root, 1);
        if (results.length === 0)
            return "(empty directory)";
        return truncateText(results.join("\n"));
    }
    async toolGrep(cwd, args) {
        const pattern = String(args.pattern ?? "");
        if (!pattern)
            throw new Error("pattern is required");
        const target = typeof args.path === "string" && args.path ? resolvePath(cwd, args.path) : cwd;
        const maxMatches = Math.min(500, Math.max(1, typeof args.max_matches === "number" ? Math.floor(args.max_matches) : 100));
        const rgArgs = [
            "--line-number",
            "--no-heading",
            "--color",
            "never",
            "--max-count",
            String(maxMatches),
        ];
        if (typeof args.glob === "string" && args.glob) {
            rgArgs.push("--glob", args.glob);
        }
        rgArgs.push("--", pattern, target);
        try {
            const { stdout } = await execFileAsync("rg", rgArgs, {
                cwd,
                maxBuffer: 4 * 1024 * 1024,
                timeout: 20_000,
            });
            const lines = stdout.trim().split("\n").slice(0, maxMatches);
            return truncateText(lines.join("\n") || "(no matches)");
        }
        catch (err) {
            const e = err;
            if (e.code === 1)
                return "(no matches)";
            throw new Error(e.stderr?.trim() || (err instanceof Error ? err.message : String(err)));
        }
    }
    async toolShell(cwd, args) {
        const command = String(args.command ?? "");
        if (!command)
            throw new Error("command is required");
        const timeoutMs = Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(1000, typeof args.timeout_ms === "number" ? Math.floor(args.timeout_ms) : DEFAULT_SHELL_TIMEOUT_MS));
        return await new Promise((resolvePromise) => {
            const child = spawn("bash", ["-lc", command], {
                cwd,
                env: process.env,
                stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                child.kill("SIGTERM");
                setTimeout(() => child.kill("SIGKILL"), 2000).unref();
            }, timeoutMs);
            child.stdout.on("data", (d) => {
                if (stdout.length < MAX_OUTPUT_CHARS * 2)
                    stdout += d.toString("utf8");
            });
            child.stderr.on("data", (d) => {
                if (stderr.length < MAX_OUTPUT_CHARS * 2)
                    stderr += d.toString("utf8");
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                const parts = [];
                if (timedOut)
                    parts.push(`[command timed out after ${timeoutMs}ms]`);
                parts.push(`exit_code: ${code ?? -1}`);
                if (stdout.trim())
                    parts.push(`stdout:\n${stdout.trimEnd()}`);
                if (stderr.trim())
                    parts.push(`stderr:\n${stderr.trimEnd()}`);
                resolvePromise(truncateText(parts.join("\n\n")));
            });
            child.on("error", (err) => {
                clearTimeout(timer);
                resolvePromise(`Failed to spawn bash: ${err.message}`);
            });
        });
    }
    async toolWriteFile(cwd, args) {
        const rawPath = String(args.path ?? "");
        const content = String(args.content ?? "");
        if (!rawPath)
            throw new Error("path is required");
        const fullPath = resolvePath(cwd, rawPath);
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, content, "utf8");
        return `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${relative(cwd, fullPath) || fullPath}`;
    }
    async toolEditFile(cwd, args) {
        const rawPath = String(args.path ?? "");
        const oldText = String(args.old_text ?? "");
        const newText = String(args.new_text ?? "");
        const replaceAll = Boolean(args.replace_all);
        if (!rawPath)
            throw new Error("path is required");
        if (!oldText)
            throw new Error("old_text is required");
        const fullPath = resolvePath(cwd, rawPath);
        if (!existsSync(fullPath))
            throw new Error(`File not found: ${rawPath}`);
        const current = await readFile(fullPath, "utf8");
        if (!current.includes(oldText)) {
            throw new Error(`old_text not found in ${rawPath}`);
        }
        const updated = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, newText);
        await writeFile(fullPath, updated, "utf8");
        return `Updated ${relative(cwd, fullPath) || fullPath}`;
    }
}
//# sourceMappingURL=mcp-server.js.map