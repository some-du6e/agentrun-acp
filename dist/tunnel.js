import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
const execFileP = promisify(execFile);
/**
 * Exposes the local MCP server through this machine's Tailscale Funnel under a
 * random secret path. Returns undefined if tailscale/funnel isn't usable.
 * Funnel strips the mount path, so the local server still sees /mcp.
 */
async function tryTailscaleFunnel(localBaseUrl, mcpPath, debug) {
    try {
        const { stdout } = await execFileP("tailscale", ["status", "--json"], { timeout: 5000 });
        const self = JSON.parse(stdout).Self;
        const host = self?.DNSName?.replace(/\.$/, "");
        if (!host)
            return undefined;
        const mount = `/agentrun-acp-${randomBytes(12).toString("hex")}`;
        const target = localBaseUrl.replace(/\/+$/, "");
        await execFileP("tailscale", ["funnel", "--bg", "--yes", "--set-path", mount, target], { timeout: 15000 });
        const publicBaseUrl = `https://${host}${mount}`;
        if (debug)
            process.stderr.write(`[agentrun-acp] tailscale funnel: ${publicBaseUrl} -> ${target}\n`);
        return {
            publicBaseUrl,
            mcpUrl: `${publicBaseUrl}${mcpPath}`,
            async close() {
                await execFileP("tailscale", ["funnel", "--bg", "--yes", "--set-path", mount, target, "off"], { timeout: 10000 }).catch(() => { });
            },
        };
    }
    catch (err) {
        if (debug)
            process.stderr.write(`[agentrun-acp] tailscale funnel unavailable: ${String(err)}\n`);
        return undefined;
    }
}
const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
async function waitForHealth(healthUrl, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    let lastErr;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(healthUrl, { signal: AbortSignal.timeout(4000) });
            if (res.ok)
                return;
            lastErr = new Error(`HTTP ${res.status}`);
        }
        catch (err) {
            lastErr = err;
        }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`Tunnel health check failed at ${healthUrl}: ${String(lastErr)}`);
}
/**
 * Starts a Cloudflare Quick Tunnel to `localBaseUrl` unless an explicit `overrideMcpUrl`
 * is provided (for users running their own named Cloudflare Tunnel).
 */
export async function startTunnel(opts) {
    if (opts.overrideMcpUrl) {
        const clean = opts.overrideMcpUrl.replace(/\/+$/, "");
        const mcpUrl = clean.endsWith("/mcp") ? clean : `${clean}${opts.mcpPath}`;
        return {
            publicBaseUrl: clean,
            mcpUrl,
            async close() { },
        };
    }
    if (opts.provider !== "cloudflared") {
        const funnel = await tryTailscaleFunnel(opts.localBaseUrl, opts.mcpPath, opts.debug);
        if (funnel)
            return funnel;
        if (opts.provider === "tailscale")
            throw new Error("Tailscale Funnel is not available on this machine.");
    }
    const child = spawn("cloudflared", ["tunnel", "--url", opts.localBaseUrl, "--no-autoupdate"], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    const publicBaseUrl = await new Promise((resolvePromise, reject) => {
        let settled = false;
        let logs = "";
        const timeout = setTimeout(() => {
            if (!settled) {
                settled = true;
                child.kill("SIGTERM");
                reject(new Error(`Timed out waiting for cloudflared tunnel URL. Logs:\n${logs.slice(-1000)}`));
            }
        }, 30_000);
        const onChunk = (chunk) => {
            const text = chunk.toString("utf8");
            logs += text;
            if (opts.debug) {
                process.stderr.write(`[cloudflared] ${text}`);
            }
            const match = TRY_CLOUDFLARE_RE.exec(text);
            if (match && !settled) {
                settled = true;
                clearTimeout(timeout);
                resolvePromise(match[0]);
            }
        };
        child.stdout?.on("data", onChunk);
        child.stderr?.on("data", onChunk);
        child.once("error", (err) => {
            if (!settled) {
                settled = true;
                clearTimeout(timeout);
                reject(new Error(`Failed to start cloudflared (${err.message}). Install cloudflared or pass --mcp-url.`));
            }
        });
        child.once("exit", (code) => {
            if (!settled) {
                settled = true;
                clearTimeout(timeout);
                const hint = logs.includes("429")
                    ? "\nHint: trycloudflare.com rate-limited this IP (HTTP 429). Use a named Cloudflare Tunnel or Tailscale Funnel and pass --mcp-url https://... --port <port>."
                    : "";
                reject(new Error(`cloudflared exited early (code ${code}).${hint}\nLogs:\n${logs.slice(-1000)}`));
            }
        });
    });
    // Wait for Cloudflare edge DNS + routing to propagate before AgentRun probes tools/list
    await waitForHealth(`${publicBaseUrl}/health`, 25_000);
    return {
        publicBaseUrl,
        mcpUrl: `${publicBaseUrl}${opts.mcpPath}`,
        async close() {
            if (child.killed || child.exitCode !== null)
                return;
            child.kill("SIGTERM");
            await new Promise((res) => {
                const t = setTimeout(() => {
                    child.kill("SIGKILL");
                    res();
                }, 3000);
                child.once("exit", () => {
                    clearTimeout(t);
                    res();
                });
            });
        },
    };
}
//# sourceMappingURL=tunnel.js.map