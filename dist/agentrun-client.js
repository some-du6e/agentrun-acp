export class AgentRunApiError extends Error {
    status;
    path;
    bodyText;
    constructor(status, path, bodyText) {
        super(`AgentRun API ${status} on ${path}: ${bodyText.slice(0, 500)}`);
        this.status = status;
        this.path = path;
        this.bodyText = bodyText;
    }
}
export class AgentRunClient {
    baseUrl;
    apiKey;
    debug;
    constructor(opts) {
        this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
        this.apiKey = opts.apiKey;
        this.debug = Boolean(opts.debug);
    }
    hasApiKey() {
        return Boolean(this.apiKey);
    }
    headers(extra) {
        const out = {
            accept: "application/json",
            ...extra,
        };
        if (this.apiKey) {
            out.authorization = `Bearer ${this.apiKey}`;
        }
        return out;
    }
    async request(method, path, opts = {}) {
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
        if (!text.trim())
            return undefined;
        return JSON.parse(text);
    }
    async getCapabilities(signal) {
        return await this.request("GET", "/capabilities", { signal });
    }
    async getCaller(signal) {
        return await this.request("GET", "/caller", { signal });
    }
    async savePerRunMcpServer(name, url, _discoveryToken, signal) {
        await this.request("PUT", `/settings/mcp-servers/${encodeURIComponent(name)}`, {
            body: {
                url,
                // AgentRun Cloud only accepts bare per_run; it probes tools/list without credentials.
                auth: { type: "per_run" },
            },
            signal,
        });
    }
    async deleteMcpServer(name) {
        try {
            await this.request("DELETE", `/settings/mcp-servers/${encodeURIComponent(name)}`);
        }
        catch (err) {
            if (this.debug) {
                console.error(`[agentrun-acp:client] deleteMcpServer(${name}) ignored error:`, err);
            }
        }
    }
    /** Reserve + upload one input file; returns its file_id. */
    async uploadFile(path, bytes, contentType, signal) {
        const reserved = await this.request("POST", "/files", { body: { path, size_bytes: bytes.length, content_type: contentType }, signal });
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
    async deleteFile(fileId) {
        await this.request("DELETE", `/files/${encodeURIComponent(fileId)}`).catch(() => { });
    }
    async createAgent(definition, signal) {
        const res = await this.request("POST", "/agents", {
            body: { definition },
            signal,
        });
        return res.agent_id;
    }
    async deleteAgent(agentId) {
        // Cloud refuses to delete an agent that isn't archived first.
        await this.request("POST", `/agents/${encodeURIComponent(agentId)}/archive`, { body: {} }).catch(() => { });
        await this.request("DELETE", `/agents/${encodeURIComponent(agentId)}`).catch(() => { });
    }
    async startRun(agentId, body, signal) {
        const res = await this.request("POST", `/agents/${encodeURIComponent(agentId)}/runs`, { body, signal });
        return { ...res, id: res.run_id ?? res.id };
    }
    async sendMessage(runId, content, signal) {
        return await this.request("POST", `/runs/${encodeURIComponent(runId)}/messages`, { body: { content }, signal });
    }
    async getRun(runId, signal) {
        return await this.request("GET", `/runs/${encodeURIComponent(runId)}`, { signal });
    }
    async stopRun(runId) {
        await this.request("POST", `/runs/${encodeURIComponent(runId)}/stop`, { body: {} }).catch(() => { });
    }
    async cancelRun(runId) {
        await this.request("POST", `/runs/${encodeURIComponent(runId)}/cancel`, { body: {} }).catch(() => { });
    }
    async deleteRun(runId) {
        await this.request("DELETE", `/runs/${encodeURIComponent(runId)}`).catch(() => { });
    }
    async getTimelinePage(runId, opts) {
        const qs = new URLSearchParams({
            after: String(opts.after),
            wait_ms: String(opts.waitMs),
        });
        if (opts.callsWhole !== false) {
            qs.set("calls", "whole");
        }
        return await this.request("GET", `/runs/${encodeURIComponent(runId)}/timeline?${qs.toString()}`, { signal: opts.signal });
    }
}
export const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
export const WAITING_RUN_STATUSES = new Set(["input_required", "paused"]);
//# sourceMappingURL=agentrun-client.js.map