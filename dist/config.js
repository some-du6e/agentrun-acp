import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export const DEFAULT_BASE_URL = "https://api.agentrun.ai/v2";
export function normalizeBaseUrl(raw) {
    const trimmed = raw.replace(/\/+$/, "");
    try {
        const parsed = new URL(trimmed);
        const segments = parsed.pathname.split("/").filter(Boolean);
        if (segments.includes("v2"))
            return trimmed;
        return `${trimmed}/v2`;
    }
    catch {
        return trimmed;
    }
}
/**
 * Attempts to read a saved token from AgentRun's CLI credential files if no
 * AGENTRUN_API_KEY / AGENTRUN_TOKEN env var is set.
 */
export function discoverSavedApiKey(baseUrl) {
    const fromEnv = process.env.AGENTRUN_API_KEY?.trim() ||
        process.env.AGENTRUN_TOKEN?.trim() ||
        undefined;
    if (fromEnv)
        return fromEnv;
    const home = homedir();
    const candidates = [
        join(home, ".config", "agentrun-acp", "credentials.json"),
        join(home, ".agentrun", "credentials.json"),
        join(home, ".config", "agentrun", "credentials.json"),
        join(home, ".agentrun", "auth.json"),
    ];
    const origin = (() => {
        try {
            return new URL(baseUrl).origin;
        }
        catch {
            return "";
        }
    })();
    for (const file of candidates) {
        if (!existsSync(file))
            continue;
        try {
            const raw = JSON.parse(readFileSync(file, "utf8"));
            if (typeof raw.token === "string" && raw.token)
                return raw.token;
            if (typeof raw.api_key === "string" && raw.api_key)
                return raw.api_key;
            // AgentRun CLI stores per-server entries keyed by base URL or origin
            for (const [k, v] of Object.entries(raw)) {
                if (v &&
                    typeof v === "object" &&
                    (k === baseUrl || (origin && k.startsWith(origin)))) {
                    const entry = v;
                    if (typeof entry.token === "string" && entry.token)
                        return entry.token;
                    if (typeof entry.api_key === "string" && entry.api_key)
                        return entry.api_key;
                }
            }
            if (raw.servers && typeof raw.servers === "object") {
                for (const [k, v] of Object.entries(raw.servers)) {
                    if (v &&
                        typeof v === "object" &&
                        (k === baseUrl || (origin && k.startsWith(origin)))) {
                        const entry = v;
                        if (typeof entry.token === "string" && entry.token)
                            return entry.token;
                    }
                }
            }
        }
        catch {
            // ignore malformed credential files
        }
    }
    return undefined;
}
export function parseCliArgs(argv) {
    let baseUrl = process.env.AGENTRUN_BASE_URL || DEFAULT_BASE_URL;
    let apiKey;
    let harness = process.env.AGENTRUN_ACP_HARNESS === "codex" ? "codex" : "pi";
    let model = process.env.AGENTRUN_ACP_MODEL || undefined;
    let thinking = process.env.AGENTRUN_ACP_THINKING || undefined;
    let mcpUrl = process.env.AGENTRUN_ACP_MCP_URL || undefined;
    let mcpServerName = process.env.AGENTRUN_ACP_MCP_NAME || undefined;
    let mcpPort = process.env.AGENTRUN_ACP_PORT ? Number(process.env.AGENTRUN_ACP_PORT) : 0;
    let tunnel = process.env.AGENTRUN_ACP_TUNNEL || "auto";
    let mode = process.env.AGENTRUN_ACP_MODE === "fetch" ? "fetch" : "sandbox";
    let sandboxProvider = process.env.AGENTRUN_ACP_SANDBOX || "groundbox";
    let readOnly = process.env.AGENTRUN_ACP_READ_ONLY === "1";
    let purgeOnClose = process.env.AGENTRUN_ACP_PURGE === "1";
    // AgentRun holds each turn's cost against the run cap until it settles (~6 min);
    // at its $1 minimum a follow-up can't fit until then. $3 leaves room for the next turn.
    let maxCostUsd = process.env.AGENTRUN_ACP_MAX_COST_USD
        ? Number(process.env.AGENTRUN_ACP_MAX_COST_USD)
        : 3;
    let debug = process.env.AGENTRUN_ACP_DEBUG === "1";
    let help = false;
    let version = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            const val = argv[++i];
            if (val === undefined)
                throw new Error(`Missing value for ${arg}`);
            return val;
        };
        switch (arg) {
            case "-h":
            case "--help":
                help = true;
                break;
            case "-v":
            case "--version":
                version = true;
                break;
            case "--base-url":
                baseUrl = next();
                break;
            case "--api-key":
                apiKey = next();
                break;
            case "--harness": {
                const h = next();
                if (h !== "codex" && h !== "pi") {
                    throw new Error(`Invalid --harness "${h}" (expected "codex" or "pi")`);
                }
                harness = h;
                break;
            }
            case "--model":
                model = next();
                break;
            case "--thinking": {
                const t = next();
                if (t !== "low" && t !== "medium" && t !== "high" && t !== "xhigh") {
                    throw new Error(`Invalid --thinking "${t}" (expected low|medium|high|xhigh)`);
                }
                thinking = t;
                break;
            }
            case "--mcp-url":
                mcpUrl = next();
                break;
            case "--mcp-name":
                mcpServerName = next();
                break;
            case "--port": {
                const p = Number(next());
                if (!Number.isInteger(p) || p < 0 || p > 65535) {
                    throw new Error(`Invalid --port value`);
                }
                mcpPort = p;
                break;
            }
            case "--tunnel": {
                const t = next();
                if (t !== "auto" && t !== "tailscale" && t !== "cloudflared") {
                    throw new Error(`Invalid --tunnel "${t}" (expected auto|tailscale|cloudflared)`);
                }
                tunnel = t;
                break;
            }
            case "--mode": {
                const m = next();
                if (m !== "sandbox" && m !== "fetch")
                    throw new Error(`Invalid --mode "${m}" (expected sandbox|fetch)`);
                mode = m;
                break;
            }
            case "--sandbox":
                sandboxProvider = next();
                break;
            case "--read-only":
                readOnly = true;
                break;
            case "--purge":
                purgeOnClose = true;
                break;
            case "--max-cost-usd": {
                const n = Number(next());
                if (!Number.isFinite(n) || n <= 0) {
                    throw new Error(`Invalid --max-cost-usd value`);
                }
                maxCostUsd = n;
                break;
            }
            case "--debug":
                debug = true;
                break;
            default:
                throw new Error(`Unknown argument: ${arg}`);
        }
    }
    const normalized = normalizeBaseUrl(baseUrl);
    const resolvedKey = apiKey || discoverSavedApiKey(normalized);
    return {
        help,
        version,
        config: {
            baseUrl: normalized,
            apiKey: resolvedKey,
            harness,
            model,
            thinking,
            mcpUrl,
            mcpServerName,
            mcpPort,
            tunnel,
            mode,
            sandboxProvider,
            readOnly,
            purgeOnClose,
            maxCostUsd,
            debug,
        },
    };
}
export const HELP_TEXT = `agentrun-acp: ACP agent for AgentRun Cloud (sandbox with bash, or read-only fetch over a tunnel)

Usage:
  agentrun-acp login [--key <key>]  Save your AgentRun API key (also reads AGENTRUN_API_KEY or stdin)
  agentrun-acp doctor        Check the saved key works
  agentrun-acp [options]     Run the ACP agent over stdio

Options:
  --harness <codex|pi>       AgentRun harness to use (default: pi)
  --model <provider/model>   Explicit AgentRun model id (default: harness default on Cloud)
  --thinking <level>         Reasoning effort: low | medium | high | xhigh
  --read-only                Disable write_file/edit_file tools (great for PR review)
  --mode <sandbox|fetch>     sandbox (default): repo snapshot + bash on an AgentRun sandbox (Groundbox credit)
                             fetch: no sandbox; model reads the repo read-only over a tunnel with web_fetch
  --sandbox <provider>       Sandbox provider for --mode sandbox (default: groundbox)
  --tunnel <mode>            auto (Tailscale Funnel, else cloudflared) | tailscale | cloudflared
  --mcp-url <https://...>    Use an existing public HTTPS URL instead of spawning cloudflared
  --mcp-name <name>          MCP server name in AgentRun (default: auto-generated acp-<id>)
  --port <port>              Local MCP bind port (default: 0 / random; set fixed port for named CF Tunnel)
  --base-url <url>           AgentRun API base URL (default: https://api.agentrun.ai/v2)
  --api-key <key>            AgentRun API key (or set AGENTRUN_API_KEY / run agentrun login)
  --max-cost-usd <num>       Per-run USD cap (default 3; AgentRun minimum is 1)
  --purge                    Delete AgentRun run contents when an ACP session closes
  --debug                    Log diagnostics to stderr
  -h, --help                 Show this help
  -v, --version              Show version
`;
//# sourceMappingURL=config.js.map