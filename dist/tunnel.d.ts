export interface TunnelHandle {
    publicBaseUrl: string;
    mcpUrl: string;
    close(): Promise<void>;
}
/**
 * Starts a Cloudflare Quick Tunnel to `localBaseUrl` unless an explicit `overrideMcpUrl`
 * is provided (for users running their own named Cloudflare Tunnel).
 */
export declare function startTunnel(opts: {
    localBaseUrl: string;
    mcpPath: string;
    overrideMcpUrl?: string;
    provider?: "auto" | "tailscale" | "cloudflared";
    debug?: boolean;
}): Promise<TunnelHandle>;
