import type { HarnessId, ThinkingLevel } from "./config.js";

export type RunStatus =
  | "queued"
  | "working"
  | "paused"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export type TimelineKind =
  | "thinking"
  | "text_block"
  | "tool_use"
  | "tool_result"
  | "phase"
  | "subagent_started"
  | "subagent_progress"
  | "subagent_completed"
  | "final_answer"
  | "error"
  | "user_message"
  | "waiting"
  | "usage"
  | "decision";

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
  error?: { code?: string; message?: string } | null;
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
  computer: { kind: "none" } | { kind: "sandbox"; provider: string };
  approvals: "never";
  learning: false;
  checkout: "none";
  max_cost_usd?: number;
}

export interface StartRunRequest {
  input: { content: string } & Record<string, unknown>;
  file_ids?: string[];
  effort?: string;
  mcp_auth?: Record<string, { headers: Record<string, string> }>;
  max_cost_usd?: number;
  labels?: Record<string, string>;
}

export class AgentRunApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly bodyText: string,
  ) {
    super(`AgentRun API ${status} on ${path}: ${bodyText.slice(0, 500)}`);
  }
}

export class AgentRunClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly debug: boolean;

  constructor(opts: { baseUrl: string; apiKey?: string; debug?: boolean }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.debug = Boolean(opts.debug);
  }

  hasApiKey(): boolean {
    return Boolean(this.apiKey);
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {
      accept: "application/json",
      ...extra,
    };
    if (this.apiKey) {
      out.authorization = `Bearer ${this.apiKey}`;
    }
    return out;
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; signal?: AbortSignal; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const hasBody = opts.body !== undefined;
    const res = await fetch(url, {
      method,
      headers: this.headers({
        ...(hasBody ? { "content-type": "application/json" } : {}),
        ...opts.headers,
      }),
      body: hasBody ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new AgentRunApiError(res.status, `${method} ${path}`, text);
    }
    if (!text.trim()) return undefined as T;
    return JSON.parse(text) as T;
  }

  async getCapabilities(signal?: AbortSignal): Promise<CapabilitiesResponse> {
    return await this.request<CapabilitiesResponse>("GET", "/capabilities", { signal });
  }

  async getCaller(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return await this.request<Record<string, unknown>>("GET", "/caller", { signal });
  }

  async savePerRunMcpServer(
    name: string,
    url: string,
    _discoveryToken?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request("PUT", `/settings/mcp-servers/${encodeURIComponent(name)}`, {
      body: {
        url,
        // AgentRun Cloud only accepts bare per_run; it probes tools/list without credentials.
        auth: { type: "per_run" },
      },
      signal,
    });
  }

  async deleteMcpServer(name: string): Promise<void> {
    try {
      await this.request("DELETE", `/settings/mcp-servers/${encodeURIComponent(name)}`);
    } catch (err) {
      if (this.debug) {
        console.error(`[agentrun-acp:client] deleteMcpServer(${name}) ignored error:`, err);
      }
    }
  }

  /** Reserve + upload one input file; returns its file_id. */
  async uploadFile(path: string, bytes: Buffer, contentType: string, signal?: AbortSignal): Promise<string> {
    const reserved = await this.request<{ file: { file_id: string }; upload: { method?: string; url: string } }>(
      "POST",
      "/files",
      { body: { path, size_bytes: bytes.length, content_type: contentType }, signal },
    );
    const target = new URL(reserved.upload.url, this.baseUrl);
    const sameOrigin = target.origin === new URL(this.baseUrl).origin;
    const res = await fetch(target, {
      method: reserved.upload.method ?? "PUT",
      headers: {
        "content-type": contentType,
        ...(sameOrigin && this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: bytes,
      signal,
    });
    if (!res.ok) {
      throw new AgentRunApiError(res.status, `PUT ${target.pathname}`, await res.text());
    }
    return reserved.file.file_id;
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.request("DELETE", `/files/${encodeURIComponent(fileId)}`).catch(() => {});
  }

  async createAgent(definition: AgentDefinition, signal?: AbortSignal): Promise<string> {
    const res = await this.request<{ agent_id: string }>("POST", "/agents", {
      body: { definition },
      signal,
    });
    return res.agent_id;
  }

  async deleteAgent(agentId: string): Promise<void> {
    // Cloud refuses to delete an agent that isn't archived first.
    await this.request("POST", `/agents/${encodeURIComponent(agentId)}/archive`, { body: {} }).catch(() => {});
    await this.request("DELETE", `/agents/${encodeURIComponent(agentId)}`).catch(() => {});
  }

  async startRun(agentId: string, body: StartRunRequest, signal?: AbortSignal): Promise<RunObject> {
    const res = await this.request<RunObject & { run_id?: string }>(
      "POST",
      `/agents/${encodeURIComponent(agentId)}/runs`,
      { body, signal },
    );
    return { ...res, id: res.run_id ?? res.id };
  }

  async sendMessage(
    runId: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<{ message_id?: string }> {
    return await this.request<{ message_id?: string }>(
      "POST",
      `/runs/${encodeURIComponent(runId)}/messages`,
      { body: { content }, signal },
    );
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<RunObject> {
    return await this.request<RunObject>("GET", `/runs/${encodeURIComponent(runId)}`, { signal });
  }

  async stopRun(runId: string): Promise<void> {
    await this.request("POST", `/runs/${encodeURIComponent(runId)}/stop`, { body: {} }).catch(() => {});
  }

  async cancelRun(runId: string): Promise<void> {
    await this.request("POST", `/runs/${encodeURIComponent(runId)}/cancel`, { body: {} }).catch(() => {});
  }

  async deleteRun(runId: string): Promise<void> {
    await this.request("DELETE", `/runs/${encodeURIComponent(runId)}`).catch(() => {});
  }

  async getTimelinePage(
    runId: string,
    opts: { after: number; waitMs: number; callsWhole?: boolean; signal?: AbortSignal },
  ): Promise<TimelinePage> {
    const qs = new URLSearchParams({
      after: String(opts.after),
      wait_ms: String(opts.waitMs),
    });
    if (opts.callsWhole !== false) {
      qs.set("calls", "whole");
    }
    return await this.request<TimelinePage>(
      "GET",
      `/runs/${encodeURIComponent(runId)}/timeline?${qs.toString()}`,
      { signal: opts.signal },
    );
  }
}

export const TERMINAL_RUN_STATUSES = new Set<RunStatus>(["completed", "failed", "cancelled"]);
export const WAITING_RUN_STATUSES = new Set<RunStatus>(["input_required", "paused"]);
