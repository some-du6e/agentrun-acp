import { AgentApp } from "@agentclientprotocol/sdk";
import { AgentRunClient } from "./agentrun-client.js";
import type { CliConfig } from "./config.js";
import { LocalWorkspaceMcpServer } from "./mcp-server.js";
import { startTunnel } from "./tunnel.js";
export interface AcpBridgeDeps {
    config: CliConfig;
    client?: AgentRunClient;
    mcpServer?: LocalWorkspaceMcpServer;
    startTunnelFn?: typeof startTunnel;
}
interface SnapshotResult {
    buffer: Buffer;
    needsCheckout: boolean;
    hasPatch: boolean;
}
/**
 * Materialize a self-contained shallow `.git` (HEAD + base branches) plus any uncommitted
 * tracked diff and untracked files, without duplicating tracked files in the tarball.
 * Works for both git worktrees (where `.git` is a host-path file) and repos with huge `.git/objects`.
 */
export declare function snapshotShallowGit(cwd: string): Promise<SnapshotResult>;
export declare class AgentRunAcpBridge {
    private readonly config;
    private readonly client;
    private readonly mcpServer;
    private readonly startTunnelFn;
    private readonly sessions;
    private readonly mcpServerName;
    private tunnel;
    private capabilities;
    private infraPromise;
    private closed;
    constructor(deps: AcpBridgeDeps);
    createApp(): AgentApp;
    shutdown(): Promise<void>;
    private closeSession;
    private fetchCapabilitiesSafe;
    private defaultModelFor;
    private availableModelsFor;
    private buildConfigOptions;
    /** Send a follow-up; if the run is still wrapping up its last turn, wait and retry. */
    private sendFollowUp;
    private ensureInfrastructure;
    private handlePrompt;
    private emitTimelineRow;
}
export {};
