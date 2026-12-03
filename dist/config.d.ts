export type HarnessId = "codex" | "pi";
export type ThinkingLevel = "low" | "medium" | "high" | "xhigh";
export interface CliConfig {
    baseUrl: string;
    apiKey: string | undefined;
    harness: HarnessId;
    model: string | undefined;
    thinking: ThinkingLevel | undefined;
    mcpUrl: string | undefined;
    mcpServerName: string | undefined;
    mcpPort: number;
    tunnel: "auto" | "tailscale" | "cloudflared";
    mode: "sandbox" | "fetch";
    sandboxProvider: string;
    readOnly: boolean;
    purgeOnClose: boolean;
    maxCostUsd: number | undefined;
    debug: boolean;
}
export declare const DEFAULT_BASE_URL = "https://api.agentrun.ai/v2";
export declare function normalizeBaseUrl(raw: string): string;
/**
 * Attempts to read a saved token from AgentRun's CLI credential files if no
 * AGENTRUN_API_KEY / AGENTRUN_TOKEN env var is set.
 */
export declare function discoverSavedApiKey(baseUrl: string): string | undefined;
export declare function parseCliArgs(argv: string[]): {
    config: CliConfig;
    help: boolean;
    version: boolean;
};
export declare const HELP_TEXT = "agentrun-acp: ACP agent for AgentRun Cloud (sandbox with bash, or read-only fetch over a tunnel)\n\nUsage:\n  agentrun-acp login [--key <key>]  Save your AgentRun API key (also reads AGENTRUN_API_KEY or stdin)\n  agentrun-acp doctor        Check the saved key works\n  agentrun-acp [options]     Run the ACP agent over stdio\n\nOptions:\n  --harness <codex|pi>       AgentRun harness to use (default: pi)\n  --model <provider/model>   Explicit AgentRun model id (default: harness default on Cloud)\n  --thinking <level>         Reasoning effort: low | medium | high | xhigh\n  --read-only                Disable write_file/edit_file tools (great for PR review)\n  --mode <sandbox|fetch>     sandbox (default): repo snapshot + bash on an AgentRun sandbox (Groundbox credit)\n                             fetch: no sandbox; model reads the repo read-only over a tunnel with web_fetch\n  --sandbox <provider>       Sandbox provider for --mode sandbox (default: groundbox)\n  --tunnel <mode>            auto (Tailscale Funnel, else cloudflared) | tailscale | cloudflared\n  --mcp-url <https://...>    Use an existing public HTTPS URL instead of spawning cloudflared\n  --mcp-name <name>          MCP server name in AgentRun (default: auto-generated acp-<id>)\n  --port <port>              Local MCP bind port (default: 0 / random; set fixed port for named CF Tunnel)\n  --base-url <url>           AgentRun API base URL (default: https://api.agentrun.ai/v2)\n  --api-key <key>            AgentRun API key (or set AGENTRUN_API_KEY / run agentrun login)\n  --max-cost-usd <num>       Per-run USD cap (default 3; AgentRun minimum is 1)\n  --purge                    Delete AgentRun run contents when an ACP session closes\n  --debug                    Log diagnostics to stderr\n  -h, --help                 Show this help\n  -v, --version              Show version\n";
