export interface SessionScope {
    sessionId: string;
    cwd: string;
    readOnly: boolean;
}
interface ToolDef {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}
export declare function buildToolDefs(readOnly: boolean): ToolDef[];
export declare class LocalWorkspaceMcpServer {
    readonly discoveryToken: string;
    private readonly sessions;
    private readonly readOnlyDefault;
    private readonly debug;
    private server;
    private port;
    constructor(opts: {
        readOnly: boolean;
        debug?: boolean;
    });
    get localUrl(): string;
    get mcpPath(): string;
    registerSession(scope: SessionScope): string;
    setSessionReadOnly(token: string, readOnly: boolean): void;
    unregisterSession(token: string): void;
    start(preferredPort?: number): Promise<{
        port: number;
        url: string;
    }>;
    close(): Promise<void>;
    private authenticate;
    private readJsonBody;
    private sendJson;
    private handleHttp;
    private executeTool;
    private readOnlyGit;
    private toolReadFile;
    private toolListFiles;
    private toolGrep;
    private toolShell;
    private toolWriteFile;
    private toolEditFile;
}
export {};
