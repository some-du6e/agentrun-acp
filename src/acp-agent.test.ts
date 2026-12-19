import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { client, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentRunAcpBridge, snapshotShallowGit } from "./acp-agent.js";
import { parseCliArgs } from "./config.js";
import { LocalWorkspaceMcpServer } from "./mcp-server.js";

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

describe("LocalWorkspaceMcpServer", () => {
  it("enforces bearer auth and executes read/grep/shell tools in read-only mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentrun-acp-mcp-"));
    writeFileSync(join(dir, "hello.ts"), "export const answer = 42;\n", "utf8");

    const mcp = new LocalWorkspaceMcpServer({ readOnly: true });
    const { url } = await mcp.start();
    const sessionToken = mcp.registerSession({ sessionId: "s1", cwd: dir, readOnly: true });

    try {
      // Unauthenticated tools/list is allowed (AgentRun probes without creds)...
      const unauth = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(unauth.status, 200);
      // ...but unauthenticated tools/call is not.
      const unauthCall = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "shell", arguments: { command: "id" } } }),
      });
      assert.equal(unauthCall.status, 403);

      // Discovery token -> tools/list allowed, tools/call forbidden
      const listRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${mcp.discoveryToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      const names = listJson.result.tools.map((t) => t.name);
      // Full tool list is always advertised (Cloud agents grant tools by name); read-only is enforced per call.
      assert.deepEqual(names, ["read_file", "list_files", "grep", "shell", "write_file", "edit_file"]);

      const discCall = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${mcp.discoveryToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "read_file", arguments: { path: "hello.ts" } },
        }),
      });
      assert.equal(discCall.status, 403);

      // Session token -> read_file succeeds
      const readRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "read_file", arguments: { path: "hello.ts" } },
        }),
      });
      const readJson = (await readRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      assert.equal(readJson.result.isError, undefined);
      assert.match(readJson.result.content[0]!.text, /1: export const answer = 42;/);

      // Session token -> write_file blocked in read-only mode
      const writeRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "write_file", arguments: { path: "x.txt", content: "nope" } },
        }),
      });
      const writeJson = (await writeRes.json()) as { result: { isError?: boolean } };
      assert.equal(writeJson.result.isError, true);
    } finally {
      await mcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AgentRunAcpBridge end-to-end", () => {
  it("creates a web_fetch agent whose instructions point at the repo API, and streams ACP updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentrun-acp-e2e-"));
    writeFileSync(join(dir, "app.ts"), "console.log('hi');\n", "utf8");

    let savedMcpBody: Record<string, unknown> | undefined;
    let createdRunBody: Record<string, unknown> | undefined;
    let createdAgentBody: Record<string, unknown> | undefined;
    let deletedAgent = false;
    let deletedMcp = false;
    let pollCount = 0;

    // Mock AgentRun Cloud v2 API
    const mockApi = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const send = (status: number, body: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };

        if (req.method === "GET" && url.pathname === "/v2/capabilities") {
          send(200, {
            backend: "hosted",
            harnesses: [
              {
                id: "codex",
                label: "Codex",
                available: true,
                default_model: "agent-model/gpt-6-sol",
                ready_models: ["agent-model/gpt-6-sol", "openai/gpt-5.4"],
              },
            ],
          });
          return;
        }

        if (req.method === "PUT" && url.pathname.startsWith("/v2/settings/mcp-servers/")) {
          savedMcpBody = await readBody(req);
          // Simulate AgentRun probing our local MCP server's tools/list using the per_run discovery header!
          const mcpUrl = String(savedMcpBody.url);
          assert.deepEqual(savedMcpBody.auth, { type: "per_run" });
          const probe = await fetch(mcpUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          });
          assert.equal(probe.status, 200);
          send(200, { ok: true });
          return;
        }

        if (req.method === "DELETE" && url.pathname.startsWith("/v2/settings/mcp-servers/")) {
          deletedMcp = true;
          send(200, { deleted: true });
          return;
        }

        if (req.method === "POST" && url.pathname === "/v2/agents") {
          createdAgentBody = await readBody(req);
          send(201, { agent_id: "agent-test-1" });
          return;
        }

        if (req.method === "DELETE" && url.pathname === "/v2/agents/agent-test-1") {
          deletedAgent = true;
          send(200, { deleted: true });
          return;
        }

        if (req.method === "POST" && url.pathname === "/v2/agents/agent-test-1/runs") {
          createdRunBody = await readBody(req);
          send(202, { run_id: "run-test-1", status: "working" });
          return;
        }

        if (req.method === "GET" && url.pathname === "/v2/runs/run-test-1/timeline") {
          pollCount++;
          if (pollCount === 1) {
            send(200, {
              run_id: "run-test-1",
              status: "working",
              state: "running",
              reset: false,
              drop: [],
              next_after: 2,
              unchanged: false,
              has_more: false,
              final: false,
              rows: [
                {
                  id: "r1",
                  timestamp: "2026-12-02T00:00:00Z",
                  created_at: "2026-12-02T00:00:00Z",
                  kind: "tool_use",
                  summary: "Read app.ts",
                  agent_label: null,
                  tool_name: "mcp_acp-test-sess__read_file",
                  tool_use_id: "tc1",
                  tool_status: null,
                  tool_input_preview: '{"path":"app.ts"}',
                  tool_input: { path: "app.ts" },
                  tool_result_preview: null,
                  text: null,
                  seq: 1,
                },
                {
                  id: "r2",
                  timestamp: "2026-12-02T00:00:01Z",
                  created_at: "2026-12-02T00:00:01Z",
                  kind: "tool_result",
                  summary: null,
                  agent_label: null,
                  tool_name: "mcp_acp-test-sess__read_file",
                  tool_use_id: "tc1",
                  tool_status: "success",
                  tool_input_preview: null,
                  tool_result_preview: "1: console.log('hi');",
                  tool_result_text: "1: console.log('hi');",
                  text: null,
                  seq: 2,
                },
              ],
            });
            return;
          }
          send(200, {
            run_id: "run-test-1",
            status: "completed",
            state: "completed",
            reset: false,
            drop: [],
            next_after: 3,
            unchanged: false,
            has_more: false,
            final: true,
            rows: [
              {
                id: "r3",
                timestamp: "2026-12-02T00:00:02Z",
                created_at: "2026-12-02T00:00:02Z",
                kind: "final_answer",
                summary: null,
                agent_label: null,
                tool_name: null,
                tool_use_id: null,
                tool_status: null,
                tool_input_preview: null,
                tool_result_preview: null,
                text: "LGTM! No bugs found in app.ts.",
                seq: 3,
              },
            ],
          });
          return;
        }

        send(404, { error: "not_found" });
      })();
    });

    await new Promise<void>((resolve) => mockApi.listen(0, "127.0.0.1", () => resolve()));
    const apiPort = (mockApi.address() as { port: number }).port;

    const { config } = parseCliArgs([
      "--base-url",
      `http://127.0.0.1:${apiPort}/v2`,
      "--api-key",
      "test-key",
      "--harness",
      "codex",
      "--read-only",
      "--mode",
      "fetch",
      "--mcp-name",
      "acp-test",
    ]);

    const bridge = new AgentRunAcpBridge({
      config,
      // Use direct loopback URL in unit test instead of spawning cloudflared
      startTunnelFn: async ({ localBaseUrl, mcpPath }) => ({
        publicBaseUrl: localBaseUrl,
        mcpUrl: `${localBaseUrl}${mcpPath}`,
        async close() {},
      }),
    });

    const updates: SessionUpdate[] = [];
    const clientApp = client({ name: "test-client" });

    try {
      await clientApp.connectWith(bridge.createApp(), async (agent) => {
        const init = await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        assert.equal(init.agentInfo?.name, "agentrun-acp");

        const session = await agent.buildSession(dir).start();
        const promptPromise = session.prompt("Review app.ts");

        while (true) {
          const msg = await session.nextUpdate();
          if (msg.kind === "session_update") {
            updates.push(msg.update);
          } else {
            assert.equal(msg.stopReason, "end_turn");
            break;
          }
        }
        await promptPromise;
        session.dispose();
      });

      assert.ok(createdAgentBody);
      const instr = String((createdAgentBody.definition as Record<string, unknown>).instructions);
      const base = /(http:\/\/127\.0\.0\.1:\d+\/mcp\/s\/acp_sess_[A-Za-z0-9_-]+)\/git/.exec(instr)?.[1];
      assert.ok(base, "instructions should name the repo API base");
      const readRes = await fetch(`${base}/read?path=app.ts`);
      assert.equal(readRes.status, 200);
      assert.match(await readRes.text(), /console\.log/);
      const badGit = await fetch(`${base}/git?a=push`);
      assert.equal(badGit.status, 400);
      const escape = await fetch(`${base}/read?path=${encodeURIComponent("../../etc/passwd")}`);
      assert.equal(escape.status, 400);

      await bridge.shutdown();

      // No custom MCP server registered (Cloud locks that behind a deposit)
      assert.equal(savedMcpBody, undefined);
      assert.equal(deletedMcp, false);

      assert.ok(createdAgentBody, "Session agent should have been created");
      assert.ok(createdRunBody, "Run should have been started");
      assert.equal(createdRunBody.mcp_auth, undefined, "Cloud rejects mcp_auth; token rides in the MCP URL");

      assert.equal(deletedAgent, true, "Session agent should be deleted on close");
      const def = createdAgentBody.definition as Record<string, unknown>;
      assert.equal(def.harness, "codex");
      assert.deepEqual(def.computer, { kind: "none" });
      assert.deepEqual(def.tools, ["web_fetch"]);

      // Verify ACP updates emitted
      const kinds = updates.map((u) => u.sessionUpdate);
      assert.deepEqual(kinds, ["tool_call", "tool_call_update", "agent_message_chunk"]);
    } finally {
      await bridge.shutdown();
      await new Promise<void>((res) => mockApi.close(() => res()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sandbox mode (default) uploads a repo snapshot and creates a bash agent on groundbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentrun-acp-sbx-"));
    writeFileSync(join(dir, "app.ts"), "console.log('hi');\n", "utf8");
    let createdAgentBody: Record<string, unknown> | undefined;
    let createdRunBody: Record<string, unknown> | undefined;
    let uploaded: Buffer | undefined;
    let deletedFile = false;
    let tunnelStarted = false;

    const mockApi = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const send = (status: number, body: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (req.method === "GET" && url.pathname === "/v2/capabilities") return send(200, { harnesses: [] });
        if (req.method === "POST" && url.pathname === "/v2/files") {
          const b = await readBody(req);
          assert.equal(b.path, "workspace.tgz");
          return send(201, { file: { file_id: "file-1" }, upload: { method: "PUT", url: "/v2/files/file-1" } });
        }
        if (req.method === "PUT" && url.pathname === "/v2/files/file-1") {
          assert.equal(req.headers.authorization, "Bearer test-key");
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          uploaded = Buffer.concat(chunks);
          return send(200, { file_id: "file-1", status: "ready" });
        }
        if (req.method === "DELETE" && url.pathname === "/v2/files/file-1") {
          deletedFile = true;
          return send(204, {});
        }
        if (req.method === "POST" && url.pathname === "/v2/agents") {
          createdAgentBody = await readBody(req);
          return send(201, { agent_id: "agent-sbx" });
        }
        if (url.pathname.startsWith("/v2/agents/agent-sbx") && req.method !== "POST") return send(204, {});
        if (req.method === "POST" && url.pathname === "/v2/agents/agent-sbx/archive") return send(200, {});
        if (req.method === "POST" && url.pathname === "/v2/agents/agent-sbx/runs") {
          createdRunBody = await readBody(req);
          return send(202, { run_id: "run-sbx", status: "working" });
        }
        if (req.method === "GET" && url.pathname === "/v2/runs/run-sbx/timeline") {
          return send(200, {
            run_id: "run-sbx", status: "completed", state: "done", reset: false, drop: [], next_after: 1,
            unchanged: false, has_more: false, final: true,
            rows: [{ id: "f", timestamp: "", created_at: "", kind: "final_answer", summary: null, agent_label: null,
              tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null,
              tool_result_preview: null, text: "ok", seq: 1 }],
          });
        }
        send(404, { error: "not_found" });
      })();
    });
    await new Promise<void>((r) => mockApi.listen(0, "127.0.0.1", () => r()));
    const apiPort = (mockApi.address() as { port: number }).port;
    const { config } = parseCliArgs(["--base-url", `http://127.0.0.1:${apiPort}/v2`, "--api-key", "test-key"]);
    assert.equal(config.mode, "sandbox");
    assert.equal(config.harness, "pi");

    const bridge = new AgentRunAcpBridge({
      config,
      startTunnelFn: async () => {
        tunnelStarted = true;
        throw new Error("sandbox mode must not start a tunnel");
      },
    });
    try {
      await client({ name: "t" }).connectWith(bridge.createApp(), async (agent) => {
        await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const session = await agent.buildSession(dir).start();
        const p = session.prompt("Review");
        while ((await session.nextUpdate()).kind === "session_update") {}
        await p;
        session.dispose();
      });
      await bridge.shutdown();

      assert.equal(tunnelStarted, false);
      assert.ok(uploaded && uploaded.length > 0 && uploaded[0] === 0x1f && uploaded[1] === 0x8b, "gzip snapshot uploaded");
      const def = createdAgentBody!.definition as Record<string, unknown>;
      assert.deepEqual(def.computer, { kind: "sandbox", provider: "groundbox" });
      assert.ok((def.tools as string[]).includes("bash"));
      assert.equal(def.harness, "pi");
      assert.equal(def.model, "agent-model/gpt-6.1-terra");
      assert.match(String(def.instructions), /workspace\.tgz/);
      assert.deepEqual(createdRunBody!.file_ids, ["file-1"]);
      assert.equal(deletedFile, true, "snapshot deleted on close");
    } finally {
      await bridge.shutdown();
      await new Promise<void>((r) => mockApi.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("snapshots the same branch that git init selects by default", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agentrun-default-"));
  const dest = mkdtempSync(join(tmpdir(), "agentrun-extract-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
      "commit", "--allow-empty", "-qm", "initial"], { cwd });
    const snapshot = await snapshotShallowGit(cwd);
    execFileSync("tar", ["-xzf", "-"], { cwd: dest, input: snapshot.buffer });
    const head = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
    assert.equal(head(dest), head(cwd));
  } finally {
    rmSync(dest, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
