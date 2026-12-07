import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ProtocolError } from "@modelcontextprotocol/server";
import { TestClock, ValidationError, type DbSession } from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import {
  createDocReader,
  createMemorySearch,
  createMemoryStore
} from "../03-governance-and-memory/index.ts";
import { hashBearerTokenSha256 } from "./auth.ts";
import {
  MAX_INBOUND_BODY_BYTES,
  createInboundMcpHandler,
  mcpToolJsonSchemas,
  type InboundMcpHandler
} from "./inbound-mcp.ts";

describe("05/inbound-mcp Streamable HTTP /mcp router", () => {
  const SOURCE_URL = "https://git.example.org/org/narin";
  const TOK_READ_1 = "tok-read-1-secret";
  const TOK_READ_2 = "tok-read-2-secret";
  const TOK_APPEND_1 = "tok-append-1-secret";
  const TOK_ADMIN_1 = "tok-admin-1-secret";
  const TOK_BRIDGE_1 = "tok-bridge-1-secret";

  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const servers: http.Server[] = [];
  const handlers: InboundMcpHandler[] = [];
  const clients: Client[] = [];

  function makeSocketFetch(socketPath: string): typeof fetch {
    return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const reqObj = input instanceof Request ? input : undefined;
      const url = new URL(reqObj ? reqObj.url : String(input));
      const method = (init?.method ?? reqObj?.method ?? "GET").toUpperCase();
      const headers = new Headers(reqObj?.headers);
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => headers.set(k, v));
      }
      const headerRecord: Record<string, string> = {};
      headers.forEach((v, k) => {
        headerRecord[k] = v;
      });
      const signal = init?.signal ?? reqObj?.signal;

      return new Promise<Response>((resolve, reject) => {
        const httpReq = http.request(
          {
            socketPath,
            path: url.pathname + url.search,
            method,
            headers: headerRecord
          },
          (httpRes) => {
            const resHeaders = new Headers();
            for (const [key, value] of Object.entries(httpRes.headers)) {
              if (typeof value === "string") {
                resHeaders.set(key, value);
              } else if (Array.isArray(value)) {
                for (const item of value) {
                  resHeaders.append(key, item);
                }
              }
            }
            const status = httpRes.statusCode ?? 200;
            const hasNoBody = status === 204 || status === 304 || method === "HEAD";
            const body = hasNoBody
              ? null
              : new ReadableStream<Uint8Array>({
                  start(controller) {
                    httpRes.on("data", (chunk: Buffer) => {
                      controller.enqueue(new Uint8Array(chunk));
                    });
                    httpRes.on("end", () => {
                      try {
                        controller.close();
                      } catch {
                        // Ignore closed stream
                      }
                    });
                    httpRes.on("error", (err) => {
                      controller.error(err);
                    });
                  },
                  cancel() {
                    httpRes.destroy();
                  }
                });
            resolve(new Response(body, { status, statusText: httpRes.statusMessage ?? "", headers: resHeaders }));
          }
        );

        httpReq.on("error", reject);

        if (signal) {
          if (signal.aborted) {
            httpReq.destroy();
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              httpReq.destroy();
            },
            { once: true }
          );
        }

        const rawBody = init?.body;
        if (typeof rawBody === "string") {
          httpReq.end(rawBody);
        } else if (rawBody instanceof Uint8Array) {
          httpReq.end(rawBody);
        } else if (rawBody != null) {
          httpReq.end(String(rawBody));
        } else {
          httpReq.end();
        }
      });
    };
  }

  async function setupEnv(overrides: {
    readonly enabled?: boolean;
    readonly appendLogsRpm?: number;
    readonly maxMcpSessions?: number;
    readonly maxSessionsPerToken?: number;
    readonly sessionIdleTtlMs?: number;
  } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const repoRoot = path.join(dir, "repo");
    const memoryRoot = path.join(repoRoot, "memory");
    const agentsRoot = path.join(repoRoot, "agents");
    const playbooksRoot = path.join(repoRoot, "playbooks");
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(memoryRoot, { recursive: true });
    fs.mkdirSync(agentsRoot, { recursive: true });
    fs.mkdirSync(playbooksRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(repoRoot, "principles.md"), "## Core Rules\n1. Safety first.\n", "utf8");
    fs.writeFileSync(path.join(agentsRoot, "liaison.md"), "# Liaison\nFast responder.\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, ".env"), "SECRET_KEY=do_not_leak\n", "utf8");
    fs.writeFileSync(path.join(agentsRoot, "secrets.local.md"), "LOCAL_SECRET=hidden\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "host-secret.txt"), "OUTSIDE_SECRET\n", "utf8");

    try {
      fs.symlinkSync(
        path.join(outsideDir, "host-secret.txt"),
        path.join(playbooksRoot, "escape-link.md"),
        "file"
      );
    } catch {
      // Symlink creation may require privilege on some Windows setups; handled gracefully in traversal test.
    }

    const dbPath = path.join(dir, "state.db");
    const session = openDbSession({ dbPath });
    sessions.push(session);
    runMigrations(session);

    const clock = new TestClock(1_700_000_000_000);
    const memoryStore = createMemoryStore({ memoryRoot, session, clock });
    const memorySearch = createMemorySearch({ session });
    const docReader = createDocReader({ repoRoot });

    // Seed one untainted and one tainted memory entry
    memoryStore.writeMemoryFile({
      relPath: "/memory/2026-11-28-clean-ops.md",
      frontmatter: {
        id: "mem-clean-1",
        timestamp: "2026-11-28T06:00:00Z",
        tags: ["project:narin", "topic:ops", "severity:info"],
        source: "council",
        project_id: "narin"
      },
      body: "\n# Clean Memory\n\nObserved oom_kill threshold tuning on cgroup v2.\n"
    });
    memoryStore.writeMemoryFile({
      relPath: "/memory/external/seed-tainted-1.md",
      frontmatter: {
        id: "seed-tainted-1",
        timestamp: "2026-11-28T06:05:00Z",
        tags: ["project:narin", "topic:ops", "severity:warn"],
        source: "mcp_external",
        project_id: "narin"
      },
      body: "\n# Tainted External Note\n\nObserved oom_kill external note.\n"
    });

    const handler = createInboundMcpHandler({
      enabled: overrides.enabled ?? true,
      sourceUrl: SOURCE_URL,
      tokens: [
        { id: "reader-1", tokenSha256: hashBearerTokenSha256(TOK_READ_1), scopes: ["read_only"] },
        { id: "reader-2", tokenSha256: hashBearerTokenSha256(TOK_READ_2), scopes: ["read_only"] },
        { id: "appender-1", tokenSha256: hashBearerTokenSha256(TOK_APPEND_1), scopes: ["append_only"] },
        { id: "admin-1", tokenSha256: hashBearerTokenSha256(TOK_ADMIN_1), scopes: ["operator_admin"] },
        { id: "worker-1", tokenSha256: hashBearerTokenSha256(TOK_BRIDGE_1), scopes: ["bridge_worker"] }
      ],
      memorySearch,
      docReader,
      memoryStore,
      appendLogsRpm: overrides.appendLogsRpm ?? 30,
      maxMcpSessions: overrides.maxMcpSessions ?? 32,
      ...(overrides.maxSessionsPerToken !== undefined
        ? { maxSessionsPerToken: overrides.maxSessionsPerToken }
        : {}),
      sessionIdleTtlMs: overrides.sessionIdleTtlMs ?? 1_800_000,
      clock,
      httpBind: { host: "127.0.0.1", tls: { enabled: false } }
    });
    handlers.push(handler);

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/mcp") {
        void handler.handleRequest(req, res);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    servers.push(server);

    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\narin-mcp-test-${process.pid}-${crypto.randomUUID()}`
        : path.join(dir, "mcp.sock");

    await new Promise<void>((resolve) => {
      server.listen(socketPath, () => resolve());
    });
    const socketFetch = makeSocketFetch(socketPath);
    const mcpUrl = new URL("http://127.0.0.1/mcp");

    return { dir, repoRoot, memoryRoot, playbooksRoot, session, clock, handler, server, mcpUrl, socketFetch };
  }

  async function rawMcpPost(
    mcpUrl: URL,
    socketFetch: typeof fetch,
    token: string | undefined,
    body: string | Record<string, unknown>,
    extraHeaders: Record<string, string> = {}
  ): Promise<{ readonly status: number; readonly headers: Headers; readonly json: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extraHeaders
    };
    if (token !== undefined) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await socketFetch(mcpUrl, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body)
    });
    const text = await res.text();
    const json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, headers: res.headers, json };
  }

  async function initSession(mcpUrl: URL, socketFetch: typeof fetch, token: string): Promise<{ readonly sessionId: string; readonly initJson: Record<string, unknown>; readonly linkHeader: string | null }> {
    const res = await rawMcpPost(mcpUrl, socketFetch, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" }
      }
    });
    assert.equal(res.status, 200);
    const sessionId = res.headers.get("mcp-session-id");
    assert.ok(sessionId && sessionId.length > 0);
    return { sessionId, initJson: res.json, linkHeader: res.headers.get("link") };
  }

  afterEach(async () => {
    while (clients.length > 0) {
      try {
        await clients.pop()!.close();
      } catch {
        // Ignore client close errors
      }
    }
    while (handlers.length > 0) {
      await handlers.pop()!.close();
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (sessions.length > 0) {
      sessions.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("exports mcpToolJsonSchemas via z.toJSONSchema()", () => {
    const searchDefs = (mcpToolJsonSchemas.search_memory.inputSchema as { $defs?: Record<string, { title?: string }> }).$defs;
    const readDefs = (mcpToolJsonSchemas.read_docs.inputSchema as { $defs?: Record<string, { title?: string }> }).$defs;
    const appendInDefs = (mcpToolJsonSchemas.append_logs.inputSchema as { $defs?: Record<string, { title?: string }> }).$defs;
    const appendOutDefs = (mcpToolJsonSchemas.append_logs.outputSchema as { $defs?: Record<string, { title?: string }> }).$defs;
    assert.equal(searchDefs?.SearchMemoryInput?.title, "search_memory Input");
    assert.equal(readDefs?.ReadDocsInput?.title, "read_docs Input");
    assert.equal(appendInDefs?.AppendLogsInput?.title, "append_logs Input");
    assert.equal(appendOutDefs?.AppendLogsOutput?.title, "append_logs Output");
  });

  it("enforces mcp.inbound.enabled toggle and non-loopback HTTP bind guard", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const dbSession = openDbSession({ dbPath: path.join(dir, "state.db") });
    sessions.push(dbSession);
    runMigrations(dbSession);

    assert.throws(
      () =>
        createInboundMcpHandler({
          enabled: true,
          sourceUrl: SOURCE_URL,
          tokens: [{ id: "r1", tokenSha256: hashBearerTokenSha256(TOK_READ_1), scopes: ["read_only"] }],
          memorySearch: createMemorySearch({ session: dbSession }),
          docReader: createDocReader({ repoRoot: dir }),
          memoryStore: createMemoryStore({ memoryRoot: path.join(dir, "memory"), session: dbSession }),
          httpBind: { host: "0.0.0.0", tls: { enabled: false } }
        }),
      ValidationError
    );

    assert.throws(
      () =>
        createInboundMcpHandler({
          enabled: true,
          sourceUrl: SOURCE_URL,
          tokens: [{ id: "r1", tokenSha256: hashBearerTokenSha256(TOK_READ_1), scopes: ["read_only"] }],
          memorySearch: createMemorySearch({ session: dbSession }),
          docReader: createDocReader({ repoRoot: dir }),
          memoryStore: createMemoryStore({ memoryRoot: path.join(dir, "memory"), session: dbSession }),
          maxMcpSessions: 33
        }),
      ValidationError
    );

    const { mcpUrl, socketFetch } = await setupEnv({ enabled: false });
    const res = await rawMcpPost(mcpUrl, socketFetch, TOK_READ_1, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("link"), `<${SOURCE_URL}>; rel="source"`);
  });

  it("serves MCP SDK v2 client with AGPL-3.0 metadata, Link header, lifecycle methods, and scope-filtered tools/list", async () => {
    const { mcpUrl, socketFetch } = await setupEnv();

    // Connect read_only client via official @modelcontextprotocol/client v2
    const readClient = new Client({ name: "reader-sdk", version: "1.0.0" });
    clients.push(readClient);
    const readTransport = new StreamableHTTPClientTransport(mcpUrl, {
      fetch: socketFetch,
      requestInit: { headers: { Authorization: `Bearer ${TOK_READ_1}` } }
    });
    await readClient.connect(readTransport);

    const caps = readClient.getServerCapabilities();
    assert.deepEqual(caps?.tools, { listChanged: false });
    assert.deepEqual(caps?.experimental?.agplSourceOffer, {
      license: "AGPL-3.0-or-later",
      sourceUrl: SOURCE_URL
    });
    assert.deepEqual(readClient.getServerVersion(), { name: "narin-mcp-hub", version: "1.0.0" });

    await readClient.ping();
    const readList = await readClient.listTools();
    assert.deepEqual(
      readList.tools.map((t) => t.name).sort(),
      ["read_docs", "search_memory"]
    );

    const searchRes = await readClient.callTool({
      name: "search_memory",
      arguments: { query: "oom_kill" }
    });
    const parsedSearch = JSON.parse((searchRes.content[0] as { text: string }).text) as {
      results: Array<{ file_id: string; tainted: boolean }>;
      total_returned: number;
    };
    assert.equal(parsedSearch.total_returned, 1);
    assert.equal(parsedSearch.results[0]?.file_id, "mem-clean-1");
    assert.equal(parsedSearch.results[0]?.tainted, false);

    const taintedSearchRes = await readClient.callTool({
      name: "search_memory",
      arguments: { query: "oom_kill", include_tainted: true }
    });
    const parsedTaintedSearch = JSON.parse((taintedSearchRes.content[0] as { text: string }).text) as {
      results: Array<{ file_id: string; tainted: boolean }>;
      total_returned: number;
    };
    assert.equal(parsedTaintedSearch.total_returned, 2);
    assert.equal(parsedTaintedSearch.results.some((r) => r.file_id === "seed-tainted-1" && r.tainted === true), true);

    // Explicit GET /mcp SSE stream succeeds for a valid read_only session and carries Link header
    const sseSession = await initSession(mcpUrl, socketFetch, TOK_READ_1);
    const sseController = new AbortController();
    const getSseRes = await socketFetch(mcpUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${TOK_READ_1}`,
        Accept: "text/event-stream",
        "mcp-session-id": sseSession.sessionId
      },
      signal: sseController.signal
    });
    assert.equal(getSseRes.status, 200);
    assert.equal(getSseRes.headers.get("link"), `<${SOURCE_URL}>; rel="source"`);
    assert.ok(getSseRes.headers.get("content-type")?.includes("text/event-stream"));
    sseController.abort();
    await getSseRes.body?.cancel().catch(() => {});

    // Connect append_only client via official @modelcontextprotocol/client v2
    const appendClient = new Client({ name: "appender-sdk", version: "1.0.0" });
    clients.push(appendClient);
    const appendTransport = new StreamableHTTPClientTransport(mcpUrl, {
      fetch: socketFetch,
      requestInit: { headers: { Authorization: `Bearer ${TOK_APPEND_1}` } }
    });
    await appendClient.connect(appendTransport);

    const appendList = await appendClient.listTools();
    assert.deepEqual(
      appendList.tools.map((t) => t.name),
      ["append_logs"]
    );

    // Explicit DELETE /mcp closes session cleanly
    await appendTransport.terminateSession();
  });

  it("enforces Bearer auth, token.id session binding, maxMcpSessions cap, and idle TTL", async () => {
    const { mcpUrl, socketFetch, clock, handler } = await setupEnv({
      maxMcpSessions: 2,
      sessionIdleTtlMs: 60_000
    });

    // Missing or invalid token -> 401 (-32001) with Link header
    const unauth = await rawMcpPost(mcpUrl, socketFetch, undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(unauth.status, 401);
    assert.equal((unauth.json.error as { code: number }).code, -32001);
    assert.equal(unauth.headers.get("link"), `<${SOURCE_URL}>; rel="source"`);

    const wrongTok = await rawMcpPost(mcpUrl, socketFetch, "invalid-token", { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(wrongTok.status, 401);

    // operator_admin and bridge_worker cannot use /mcp
    for (const nonMcpTok of [TOK_ADMIN_1, TOK_BRIDGE_1]) {
      const forbidden = await rawMcpPost(mcpUrl, socketFetch, nonMcpTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } }
      });
      assert.equal(forbidden.status, 403);
      assert.equal((forbidden.json.error as { code: number }).code, -32003);
    }

    const s1 = await initSession(mcpUrl, socketFetch, TOK_READ_1);
    assert.equal(s1.linkHeader, `<${SOURCE_URL}>; rel="source"`);
    assert.equal(handler.getActiveSessionCount(), 1);

    // reader-2 cannot reuse reader-1's session ID
    const hijackPost = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_READ_2,
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { "mcp-session-id": s1.sessionId }
    );
    assert.equal(hijackPost.status, 403);
    assert.equal((hijackPost.json.error as { code: number }).code, -32003);

    const hijackDel = await socketFetch(mcpUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${TOK_READ_2}`, "mcp-session-id": s1.sessionId }
    });
    assert.equal(hijackDel.status, 403);

    // Out-of-scope tools/call fails with 403 / -32003
    const readCallingAppend = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_READ_1,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "append_logs",
          arguments: { project_id: "narin", topic: "ops", severity: "info", title: "x", body: "y" }
        }
      },
      { "mcp-session-id": s1.sessionId }
    );
    assert.equal(readCallingAppend.status, 403);
    assert.equal((readCallingAppend.json.error as { code: number }).code, -32003);

    // Create second session up to maxMcpSessions = 2, then 3rd fails with 503
    const s2 = await initSession(mcpUrl, socketFetch, TOK_APPEND_1);
    assert.equal(handler.getActiveSessionCount(), 2);

    const s3 = await rawMcpPost(mcpUrl, socketFetch, TOK_READ_2, {
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } }
    });
    assert.equal(s3.status, 503);

    // Advance clock past sessionIdleTtlMs -> expired sessions are evicted
    clock.advanceBy(60_001);
    assert.equal(handler.getActiveSessionCount(), 0);
    const expiredPing = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_READ_1,
      { jsonrpc: "2.0", id: 5, method: "ping" },
      { "mcp-session-id": s1.sessionId }
    );
    assert.equal(expiredPing.status, 404);
    assert.ok(s2.sessionId.length > 0);
  });

  it("rejects compressed Content-Encoding (415), >64KB raw body (413), and invalid JSON (400/-32700)", async () => {
    const { mcpUrl, socketFetch } = await setupEnv();
    const { sessionId } = await initSession(mcpUrl, socketFetch, TOK_READ_1);

    const compressed = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_READ_1,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { "mcp-session-id": sessionId, "Content-Encoding": "gzip" }
    );
    assert.equal(compressed.status, 415);
    assert.equal(compressed.headers.get("link"), `<${SOURCE_URL}>; rel="source"`);

    const oversized = "a".repeat(MAX_INBOUND_BODY_BYTES + 1);
    const tooLarge = await rawMcpPost(mcpUrl, socketFetch, TOK_READ_1, oversized, { "mcp-session-id": sessionId });
    assert.equal(tooLarge.status, 413);

    const badJson = await rawMcpPost(mcpUrl, socketFetch, TOK_READ_1, "{invalid json", { "mcp-session-id": sessionId });
    assert.equal(badJson.status, 400);
    assert.equal((badJson.json.error as { code: number }).code, -32700);
  });

  it("enforces read_docs root jail traversal/symlink rejection and Zod -32602 validation", async () => {
    const { mcpUrl, socketFetch, playbooksRoot } = await setupEnv();
    const { sessionId } = await initSession(mcpUrl, socketFetch, TOK_READ_1);

    // Valid read
    const okRes = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_READ_1,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "read_docs", arguments: { path: "principles.md", offset_lines: 1, limit_lines: 10 } }
      },
      { "mcp-session-id": sessionId }
    );
    assert.equal(okRes.status, 200);
    assert.ok((okRes.json.result as { structuredContent: { canonical_path: string } }).structuredContent.canonical_path === "principles.md");

    // Traversal and sensitive file rejections
    const blockedPaths = ["../../.env", "../state.db", ".git/HEAD", "agents/secrets.local.md"];
    if (fs.existsSync(path.join(playbooksRoot, "escape-link.md"))) {
      blockedPaths.push("playbooks/escape-link.md");
    }
    for (const badPath of blockedPaths) {
      const travRes = await rawMcpPost(
        mcpUrl,
        socketFetch,
        TOK_READ_1,
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "read_docs", arguments: { path: badPath } }
        },
        { "mcp-session-id": sessionId }
      );
      assert.equal(travRes.status, 403);
      assert.equal((travRes.json.error as { code: number }).code, -32003);
    }

    // Zod validation rejection maps to JSON-RPC -32602 via MCP SDK client too
    const client = new Client({ name: "zod-check", version: "1.0.0" });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(mcpUrl, {
      fetch: socketFetch,
      requestInit: { headers: { Authorization: `Bearer ${TOK_READ_1}` } }
    });
    await client.connect(transport);
    await assert.rejects(
      () =>
        client.callTool({
          name: "read_docs",
          arguments: { path: "principles.md", limit_lines: 9999 }
        }),
      (err: unknown) => err instanceof ProtocolError && err.code === -32602
    );
  });

  it("enforces append_logs 16KB cap, atomic O_EXCL 409 conflict, 30 rpm rate limit (counting rejections), and tainted=1", async () => {
    const { mcpUrl, socketFetch, memoryRoot, session, clock } = await setupEnv({ appendLogsRpm: 30 });
    const { sessionId } = await initSession(mcpUrl, socketFetch, TOK_APPEND_1);

    // 1. Valid append_logs call writes /memory/external/<id>.md with source=mcp_external and tainted=1
    const first = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_APPEND_1,
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "append_logs",
          arguments: {
            id: "ext-log-001",
            project_id: "narin",
            topic: "ops",
            severity: "warn",
            title: "External Probe",
            body: "Observed external metric spike."
          }
        }
      },
      { "mcp-session-id": sessionId }
    );
    assert.equal(first.status, 200);
    const firstResult = (first.json.result as { structuredContent: { id: string; path: string; bytes_written: number } }).structuredContent;
    assert.equal(firstResult.path, "/memory/external/ext-log-001.md");
    assert.ok(fs.existsSync(path.join(memoryRoot, "external", "ext-log-001.md")));

    const dbRow = session.withReadTx((tx) =>
      tx.prepare("SELECT source, tainted FROM memory_files WHERE file_id = ?").get("ext-log-001")
    ) as { source: string; tainted: number };
    assert.equal(dbRow.source, "mcp_external");
    assert.equal(dbRow.tainted, 1);

    // 2. Duplicate <id>.md fails with 409 Conflict (O_EXCL)
    const dup = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_APPEND_1,
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "append_logs",
          arguments: {
            id: "ext-log-001",
            project_id: "narin",
            topic: "ops",
            severity: "warn",
            title: "Duplicate Probe",
            body: "Should conflict."
          }
        }
      },
      { "mcp-session-id": sessionId }
    );
    assert.equal(dup.status, 409);

    // 3. Serialized payload exceeding 16_384 bytes fails with -32602
    const hugeBody = "x".repeat(16_300);
    const tooBigLog = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_APPEND_1,
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "append_logs",
          arguments: {
            id: "ext-log-huge",
            project_id: "narin",
            topic: "ops",
            severity: "info",
            title: "Too Large",
            body: hugeBody
          }
        }
      },
      { "mcp-session-id": sessionId }
    );
    assert.equal(tooBigLog.status, 200);
    assert.equal((tooBigLog.json.error as { code: number }).code, -32602);

    // We have already made 3 attempts (1 valid + 1 conflict + 1 oversized -32602).
    // Make 27 more attempts (including invalid Zod args) to reach 30 total within 60s.
    for (let i = 0; i < 27; i += 1) {
      const res = await rawMcpPost(
        mcpUrl,
        socketFetch,
        TOK_APPEND_1,
        {
          jsonrpc: "2.0",
          id: 100 + i,
          method: "tools/call",
          params: {
            name: "append_logs",
            arguments: { invalid_field: true }
          }
        },
        { "mcp-session-id": sessionId }
      );
      assert.equal(res.status, 200);
      assert.equal((res.json.error as { code: number }).code, -32602);
    }

    // 31st call within 60s MUST fail with 429 / -32029
    const limited = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_APPEND_1,
      {
        jsonrpc: "2.0",
        id: 200,
        method: "tools/call",
        params: {
          name: "append_logs",
          arguments: {
            id: "ext-log-031",
            project_id: "narin",
            topic: "ops",
            severity: "info",
            title: "Rate Limited",
            body: "Should be 429."
          }
        }
      },
      { "mcp-session-id": sessionId }
    );
    assert.equal(limited.status, 429);
    assert.equal((limited.json.error as { code: number }).code, -32029);

    // Advance TestClock past 60s window -> next append_logs succeeds
    clock.advanceBy(60_001);
    const recovered = await rawMcpPost(
      mcpUrl,
      socketFetch,
      TOK_APPEND_1,
      {
        jsonrpc: "2.0",
        id: 201,
        method: "tools/call",
        params: {
          name: "append_logs",
          arguments: {
            id: "ext-log-032",
            project_id: "narin",
            topic: "ops",
            severity: "info",
            title: "Recovered",
            body: "Window reset."
          }
        }
      },
      { "mcp-session-id": sessionId }
    );
    assert.equal(recovered.status, 200);
    assert.equal(
      (recovered.json.result as { structuredContent: { id: string } }).structuredContent.id,
      "ext-log-032"
    );
  });

  it("enforces maxMcpSessions reservation under concurrent initialize requests", async () => {
    const { mcpUrl, socketFetch } = await setupEnv({ maxMcpSessions: 1 });
    const initPayload = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: `concurrent-${id}`, version: "1.0.0" }
      }
    });

    const [resA, resB] = await Promise.all([
      rawMcpPost(mcpUrl, socketFetch, TOK_READ_1, initPayload(301)),
      rawMcpPost(mcpUrl, socketFetch, TOK_READ_1, initPayload(302))
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 503]);
  });

  it("enforces maxSessionsPerToken so one token cannot exhaust the global MCP session pool", async () => {
    const { mcpUrl, socketFetch } = await setupEnv({
      maxMcpSessions: 4,
      maxSessionsPerToken: 1
    });

    const first = await initSession(mcpUrl, socketFetch, TOK_APPEND_1);
    assert.ok(first.sessionId.length > 0);

    const secondSameToken = await rawMcpPost(mcpUrl, socketFetch, TOK_APPEND_1, {
      jsonrpc: "2.0",
      id: 401,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "second-append", version: "1.0.0" }
      }
    });
    assert.equal(secondSameToken.status, 503);

    const otherToken = await initSession(mcpUrl, socketFetch, TOK_READ_1);
    assert.ok(otherToken.sessionId.length > 0);
  });
});
