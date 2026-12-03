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
