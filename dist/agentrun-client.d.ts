import type { HarnessId, ThinkingLevel } from "./config.js";
export type RunStatus = "queued" | "working" | "paused" | "input_required" | "completed" | "failed" | "cancelled";
export type TimelineKind = "thinking" | "text_block" | "tool_use" | "tool_result" | "phase" | "subagent_started" | "subagent_progress" | "subagent_completed" | "final_answer" | "error" | "user_message" | "waiting" | "usage" | "decision";
export interface TimelineRow {
    id: string;
    timestamp: string;
    created_at: string;
    kind: TimelineKind;
    summary: string | null;
    agent_label: string | null;
    tool_name: string | null;
    tool_use_id: string | null;
    tool_status: "success" | "failed" | null;
    tool_input_preview: string | null;
    tool_result_preview: string | null;
    tool_input?: unknown;
    tool_result_text?: string | null;
    text: string | null;
    seq: number;
    usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cost_usd?: number;
    };
}
export interface TimelinePage {
    run_id: string;
    status: RunStatus;
    state: string;
    reset: boolean;
    rows: TimelineRow[];
    drop: string[];
    next_after: number;
    unchanged: boolean;
    has_more: boolean;
    final: boolean;
    poll_after_ms?: number;
}
export interface HarnessCapability {
    id: string;
    label: string;
    available: boolean;
    default_model?: string | null;
    models?: string[];
    ready_models?: string[];
    free_models?: string[];
}
export interface CapabilitiesResponse {
    backend?: string;
    harnesses?: HarnessCapability[];
    models?: {
        default?: string;
        fast?: string;
        strong?: string;
    };
}
export interface RunObject {
    id: string;
    status: RunStatus;
    state?: string;
    output?: unknown;
    error?: {
        code?: string;
        message?: string;
    } | null;
}
export interface AgentDefinition {
    name: string;
    description?: string;
    instructions: string;
    harness: HarnessId;
    model?: string;
    thinking?: ThinkingLevel;
    tools: string[];
    tool_settings?: Record<string, unknown>;
    computer: {
        kind: "none";
    } | {
        kind: "sandbox";
        provider: string;
    };
    approvals: "never";
    learning: false;
    checkout: "none";
    max_cost_usd?: number;
}
export interface StartRunRequest {
    input: {
        content: string;
    } & Record<string, unknown>;
    file_ids?: string[];
    effort?: string;
    mcp_auth?: Record<string, {
        headers: Record<string, string>;
    }>;
    max_cost_usd?: number;
    labels?: Record<string, string>;
}
export declare class AgentRunApiError extends Error {
    readonly status: number;
    readonly path: string;
    readonly bodyText: string;
    constructor(status: number, path: string, bodyText: string);
}
export declare class AgentRunClient {
    private readonly baseUrl;
    private readonly apiKey;
    private readonly debug;
    constructor(opts: {
        baseUrl: string;
        apiKey?: string;
        debug?: boolean;
    });
    hasApiKey(): boolean;
    private headers;
    private request;
    getCapabilities(signal?: AbortSignal): Promise<CapabilitiesResponse>;
    getCaller(signal?: AbortSignal): Promise<Record<string, unknown>>;
    savePerRunMcpServer(name: string, url: string, _discoveryToken?: string, signal?: AbortSignal): Promise<void>;
    deleteMcpServer(name: string): Promise<void>;
    /** Reserve + upload one input file; returns its file_id. */
    uploadFile(path: string, bytes: Buffer, contentType: string, signal?: AbortSignal): Promise<string>;
    deleteFile(fileId: string): Promise<void>;
    createAgent(definition: AgentDefinition, signal?: AbortSignal): Promise<string>;
    deleteAgent(agentId: string): Promise<void>;
    startRun(agentId: string, body: StartRunRequest, signal?: AbortSignal): Promise<RunObject>;
    sendMessage(runId: string, content: string, signal?: AbortSignal): Promise<{
        message_id?: string;
    }>;
    getRun(runId: string, signal?: AbortSignal): Promise<RunObject>;
    stopRun(runId: string): Promise<void>;
    cancelRun(runId: string): Promise<void>;
    deleteRun(runId: string): Promise<void>;
    getTimelinePage(runId: string, opts: {
        after: number;
        waitMs: number;
        callsWhole?: boolean;
        signal?: AbortSignal;
    }): Promise<TimelinePage>;
}
export declare const TERMINAL_RUN_STATUSES: Set<RunStatus>;
export declare const WAITING_RUN_STATUSES: Set<RunStatus>;
