import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import WebSocket from "ws";
import {
  TestClock,
  ValidationError,
  type DashboardUiPort,
  type DbSession,
  type InboundChannelCommand
} from "../../shared/index.ts";
import {
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import { createOutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import {
  createDocReader,
  createMemorySearch,
  createMemoryStore,
  createPrecedentGovernance
} from "../03-governance-and-memory/index.ts";
import { createHybridRouter } from "../04-llm-gateway-and-council/index.ts";
import {
  createBearerTokenVerifier,
  createInboundMcpHandler,
  createOutboundBridge,
  hashBearerTokenSha256,
  type ConfiguredTokenInput
} from "../05-mcp-hub-and-quota-pool/index.ts";
import {
  HttpCommandSchema,
  HttpPrecedentDecisionSchema,
  HttpTasksQuerySchema,
  MAX_HTTP_BODY_BYTES,
  createHttpApiServer,
  type HttpApiServer
} from "./http-api.ts";

describe("06/http-api server, auth, AGPL-3.0 Section 13, /mcp, /bridge/ws, and /dashboard guards", () => {
  const SOURCE_URL = "https://git.example.org/org/narin";
  const TOK_READ = "tok-read-secret";
  const TOK_APPEND = "tok-append-secret";
  const TOK_ADMIN = "tok-admin-secret";
  const TOK_BRIDGE = "tok-bridge-secret";

  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const servers: HttpApiServer[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-http-api-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function makeTestSocketPath(dir: string, label: string): string {
    return process.platform === "win32"
      ? `\\\\.\\pipe\\narin-http-api-${label}-${process.pid}-${crypto.randomUUID()}`
      : path.join(dir, `${label}.sock`);
  }

  function buildTokens(): ConfiguredTokenInput[] {
    return [
      { id: "reader-1", tokenSha256: hashBearerTokenSha256(TOK_READ), scopes: ["read_only"] },
      { id: "logger-1", tokenSha256: hashBearerTokenSha256(TOK_APPEND), scopes: ["append_only"] },
      { id: "admin-1", tokenSha256: hashBearerTokenSha256(TOK_ADMIN), scopes: ["operator_admin", "read_only"] },
      { id: "ws-worker-1", tokenSha256: hashBearerTokenSha256(TOK_BRIDGE), scopes: ["bridge_worker"] }
    ];
  }

  function setupDbFixture(dir: string): {
    readonly session: DbSession;
    readonly repoRoot: string;
    readonly memoryRoot: string;
    readonly principlesPath: string;
    readonly evidenceDir: string;
  } {
    const dbPath = path.join(dir, "state.db");
    const repoRoot = path.join(dir, "repo");
    const memoryRoot = path.join(repoRoot, "memory");
    const evidenceDir = path.join(dir, "evidence");
    fs.mkdirSync(path.join(repoRoot, "agents"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "playbooks"), { recursive: true });
    fs.mkdirSync(path.join(memoryRoot, "external"), { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });

    const principlesPath = path.join(repoRoot, "principles.md");
    fs.writeFileSync(
      principlesPath,
      "# Principles\n\n## Core Rules\n\n- Never leak secrets.\n\n## Rolling Precedents\n\n",
      "utf8"
    );

    const session = openDbSession({ dbPath });
    sessions.push(session);
    runMigrations(session);
    return { session, repoRoot, memoryRoot, principlesPath, evidenceDir };
  }

  function httpRequest(
    socketPath: string,
    method: string,
    reqPath: string,
    options: {
      readonly headers?: Record<string, string>;
      readonly body?: string | Buffer;
    } = {}
  ): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method,
          path: reqPath,
          headers: options.headers
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8")
            });
          });
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      if (options.body !== undefined) {
        req.write(options.body);
      }
      req.end();
    });
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (sessions.length > 0) {
      sessions.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("validates Zod v4 schemas and enforces plain HTTP loopback bind & TLS requirements", () => {
    assert.equal(HttpTasksQuerySchema.safeParse({ status: "QUEUED", limit: "10" }).success, true);
    assert.equal(HttpTasksQuerySchema.safeParse({ status: "INVALID_STATE" }).success, false);
    assert.equal(HttpTasksQuerySchema.safeParse({ limit: 101 }).success, false);

    assert.equal(HttpCommandSchema.safeParse({ command: "status", source_channel_hint: "cli" }).success, true);
    assert.equal(HttpCommandSchema.safeParse({ command: "unknown" }).success, false);
    assert.equal(HttpPrecedentDecisionSchema.safeParse({}).data?.decision, "approve");
    assert.equal(HttpPrecedentDecisionSchema.safeParse({ decision: "other" }).success, false);

    assert.throws(
      () =>
        createHttpApiServer({
          http: { host: "0.0.0.0", port: 0, tls: { enabled: false } },
          tokens: buildTokens(),
          sourceUrl: SOURCE_URL
        }),
      ValidationError
    );

    assert.throws(
      () =>
        createHttpApiServer({
          http: { host: "0.0.0.0", port: 0, tls: { enabled: true } },
          tokens: buildTokens(),
          sourceUrl: SOURCE_URL
        }),
      ValidationError
    );
  });

  it("serves public AGPL-3.0 /source, /license, and Link headers plus guarded /health", async () => {
    const dir = makeTempDir();
    const { session } = setupDbFixture(dir);
    const socketPath = makeTestSocketPath(dir, "health");
    const clock = new TestClock(1_700_000_000_000);
    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: buildTokens(),
      sourceUrl: SOURCE_URL,
      appVersion: "1.0.0",
      gitCommit: "abc1234",
      session,
      clock
    });
    servers.push(server);
    await server.start();

    assert.equal(server.channelId, "http");
    assert.equal(server.getAddress(), "http://127.0.0.1:0");

    const sourceRes = await httpRequest(socketPath, "GET", "/source");
    assert.equal(sourceRes.status, 200);
    assert.equal(sourceRes.headers["link"], `<${SOURCE_URL}>; rel="source"`);
    const sourceJson = JSON.parse(sourceRes.body) as Record<string, unknown>;
    assert.equal(sourceJson["license"], "AGPL-3.0-or-later");
    assert.equal(sourceJson["source_url"], SOURCE_URL);
    assert.equal(sourceJson["version"], "1.0.0");
    assert.equal(sourceJson["commit"], "abc1234");
    assert.match(String(sourceJson["corresponding_source_offer"]), /AGPL-3\.0/);

    const licenseRes = await httpRequest(socketPath, "GET", "/license");
    assert.equal(licenseRes.status, 200);
    assert.equal(licenseRes.headers["link"], `<${SOURCE_URL}>; rel="source"`);
    assert.match(licenseRes.body, /GNU AFFERO GENERAL PUBLIC LICENSE/);

    clock.advanceBy(5_000);
    const healthRes = await httpRequest(socketPath, "GET", "/health", {
      headers: { Host: "127.0.0.1" }
    });
    assert.equal(healthRes.status, 200);
    const healthJson = JSON.parse(healthRes.body) as Record<string, unknown>;
    assert.equal(healthJson["status"], "ok");
    assert.equal(healthJson["uptime_s"], 5);
    assert.equal(healthJson["db_wal_bytes"], 0);
    assert.equal(healthJson["oom_kill_delta"], 0);
    assert.equal(healthJson["worker_connected"], false);

    // Host header and proxy spoofing guards on /health
    const badHostRes = await httpRequest(socketPath, "GET", "/health", {
      headers: { Host: "evil.example.com" }
    });
    assert.equal(badHostRes.status, 403);

    const proxiedRes = await httpRequest(socketPath, "GET", "/health", {
      headers: { Host: "127.0.0.1", "X-Forwarded-For": "203.0.113.9" }
    });
    assert.equal(proxiedRes.status, 403);

    const notice = await server.sendNotice({
      severity: "INFO",
      title: "Test Notice",
      body: "Hello"
    });
    assert.match(notice.remoteRef, /^http:/);
  });

  it("enforces Bearer scopes, 415 Content-Encoding, 64 KB cap, 400 safeParse, and stamps actor from token.id", async () => {
    const dir = makeTempDir();
    const { session, principlesPath } = setupDbFixture(dir);
    const socketPath = makeTestSocketPath(dir, "api");
    const clock = new TestClock(1_700_000_000_000);
    const repos = createStorageRepositories(session);
    repos.projects.create({
      project_id: "proj-1",
      name: "Project One",
      now_ms: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-q-1",
      project_id: "proj-1",
      source_channel: "http",
      dedup_fingerprint: "fp-1",
      status: "QUEUED",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      profile_ref: "prof-1",
      updated_at: clock.nowMs()
    });
    repos.daemonMeta.set("bridge_session_epoch:ws-worker-1", "3", clock.nowMs());

    const precedents = createPrecedentGovernance({ principlesPath, session, clock });
    const pendingProp = precedents.submitPrecedent({
      rule_text: "Always run tsc before commit.",
      rationale: "Catches strict ESM errors.",
      source_task_id: "task-q-1"
    });
    const rejectProp = precedents.submitPrecedent({
      rule_text: "Temporary rule to reject.",
      rationale: "Testing reject path."
    });

    const seenCommands: InboundChannelCommand[] = [];
    const hybridRouter = createHybridRouter({ session, precedents, clock, sourceUrl: SOURCE_URL });

    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: buildTokens(),
      sourceUrl: SOURCE_URL,
      session,
      precedents,
      hybridRouter,
      clock
    });
    servers.push(server);
    await server.start();

    // Missing or invalid token -> 401 with Link header
    const unauthRes = await httpRequest(socketPath, "GET", "/api/status");
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers["link"], `<${SOURCE_URL}>; rel="source"`);

    const badTokRes = await httpRequest(socketPath, "GET", "/api/status", {
      headers: { Authorization: "Bearer wrong-token" }
    });
    assert.equal(badTokRes.status, 401);

    // Compressed Content-Encoding on /api/* -> 415 before body cap
    const gzipRes = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: {
        Authorization: `Bearer ${TOK_ADMIN}`,
        "Content-Type": "application/json",
        "Content-Encoding": "gzip"
      },
      body: JSON.stringify({ command: "status" })
    });
    assert.equal(gzipRes.status, 415);
    assert.equal(gzipRes.headers["link"], `<${SOURCE_URL}>; rel="source"`);

    // 64 KB body cap -> 413
    const oversized = JSON.stringify({ command: "run", args: ["a".repeat(MAX_HTTP_BODY_BYTES + 100)] });
    const tooLargeRes = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: {
        Authorization: `Bearer ${TOK_ADMIN}`,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(oversized))
      },
      body: oversized
    });
    assert.equal(tooLargeRes.status, 413);

    // append_only token -> 403 on all /api/* routes
    const appendStatusRes = await httpRequest(socketPath, "GET", "/api/status", {
      headers: { Authorization: `Bearer ${TOK_APPEND}` }
    });
    assert.equal(appendStatusRes.status, 403);

    const appendCmdRes = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_APPEND}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "status" })
    });
    assert.equal(appendCmdRes.status, 403);

    // read_only token -> 200 on GET /api/status, /api/tasks, read-only commands; 403 on mutating commands & precedents
    const statusRes = await httpRequest(socketPath, "GET", "/api/status", {
      headers: { Authorization: `Bearer ${TOK_READ}` }
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers["link"], `<${SOURCE_URL}>; rel="source"`);
    const statusJson = JSON.parse(statusRes.body) as {
      total_tasks: number;
      tasks_by_status: Record<string, number>;
      accounts: unknown[];
      session_epochs: Record<string, number>;
    };
    assert.equal(statusJson.total_tasks, 1);
    assert.equal(statusJson.tasks_by_status["QUEUED"], 1);
    assert.equal(statusJson.accounts.length, 1);
    assert.equal(statusJson.session_epochs["ws-worker-1"], 3);

    const tasksRes = await httpRequest(socketPath, "GET", "/api/tasks?status=QUEUED&project_id=proj-1&limit=10", {
      headers: { Authorization: `Bearer ${TOK_READ}` }
    });
    assert.equal(tasksRes.status, 200);
    const tasksJson = JSON.parse(tasksRes.body) as { tasks: { task_id: string }[]; count: number };
    assert.equal(tasksJson.count, 1);
    assert.equal(tasksJson.tasks[0]?.task_id, "task-q-1");

    const badTasksQuery = await httpRequest(socketPath, "GET", "/api/tasks?status=BOGUS", {
      headers: { Authorization: `Bearer ${TOK_READ}` }
    });
    assert.equal(badTasksQuery.status, 400);

    const readAboutRes = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_READ}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "about", source_channel_hint: "cli" })
    });
    assert.equal(readAboutRes.status, 200);
    const aboutJson = JSON.parse(readAboutRes.body) as { actor: string; channel: string; summary: string };
    assert.equal(aboutJson.actor, "reader-1");
    assert.equal(aboutJson.channel, "cli");
    assert.match(aboutJson.summary, new RegExp(SOURCE_URL));

    const readMutateRes = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_READ}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "run", args: ["deploy"] })
    });
    assert.equal(readMutateRes.status, 403);

    const readPrecedentRes = await httpRequest(socketPath, "POST", `/api/precedents/${pendingProp.proposal_id}/approve`, {
      headers: { Authorization: `Bearer ${TOK_READ}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" })
    });
    assert.equal(readPrecedentRes.status, 403);

    // operator_admin token -> validates :id & body (400), stamps decided_by from token.id
    const invalidIdRes = await httpRequest(socketPath, "POST", "/api/precedents/bad$id!/approve", {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" })
    });
    assert.equal(invalidIdRes.status, 400);

    const invalidCmdBody = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "not-a-command" })
    });
    assert.equal(invalidCmdBody.status, 400);

    const approvePrecRes = await httpRequest(socketPath, "POST", `/api/precedents/${pendingProp.proposal_id}/approve`, {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" })
    });
    assert.equal(approvePrecRes.status, 200);
    const approveJson = JSON.parse(approvePrecRes.body) as {
      decided_by: string;
      record: { status: string; decided_by: string };
    };
    assert.equal(approveJson.decided_by, "admin-1");
    assert.equal(approveJson.record.status, "APPROVED");
    assert.equal(approveJson.record.decided_by, "admin-1");
    assert.match(fs.readFileSync(principlesPath, "utf8"), /Always run tsc before commit\./);

    const rejectPrecRes = await httpRequest(socketPath, "POST", `/api/precedents/${rejectProp.proposal_id}/approve`, {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "reject" })
    });
    assert.equal(rejectPrecRes.status, 200);
    assert.equal((JSON.parse(rejectPrecRes.body) as { record: { status: string } }).record.status, "REJECTED");

    // Registering onCommand handler intercepts POST /api/commands and stamps actor
    server.onCommand(async (cmd) => {
      seenCommands.push(cmd);
      return `handled:${cmd.command}:${cmd.sender_id}:${cmd.channel}`;
    });
    const adminRunRes = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "run", args: ["check"], project_id: "proj-1", source_channel_hint: "cli" })
    });
    assert.equal(adminRunRes.status, 200);
    assert.equal(seenCommands.length, 1);
    assert.equal(seenCommands[0]?.sender_id, "admin-1");
    assert.equal(seenCommands[0]?.channel, "cli");
    assert.equal(seenCommands[0]?.project_id, "proj-1");
  });

  it("mounts /mcp, /bridge/ws upgrades, and guarded DashboardUiPort routes with clean stop() teardown", async () => {
    const dir = makeTempDir();
    const { session, repoRoot, memoryRoot, evidenceDir } = setupDbFixture(dir);
    const socketPath = makeTestSocketPath(dir, "mounts");
    const clock = new TestClock(1_700_000_000_000);
    const tokens = buildTokens();
    const verifier = createBearerTokenVerifier(tokens);

    const inboundMcp = createInboundMcpHandler({
      enabled: true,
      sourceUrl: SOURCE_URL,
      tokens,
      memorySearch: createMemorySearch({ session }),
      docReader: createDocReader({ repoRoot }),
      memoryStore: createMemoryStore({ memoryRoot, session, clock }),
      clock
    });

    const outboxDispatcher = createOutboxDispatcher({ session, clock });

    const evidenceStore = {
      openWriter: () => {
        throw new Error("unused");
      },
      verifyHeader: () => {
        throw new Error("unused");
      },
      reap: () => ({ deletedByTtl: 0, deletedByCap: 0, remainingFiles: 0, remainingBytes: 0 }),
      assertDiskHeadroom: () => {},
      getEvidenceDir: () => evidenceDir
    };

    const outboundBridge = createOutboundBridge({
      session,
      evidenceStore: evidenceStore as never,
      outboxDispatcher,
      verifyUpgradeToken: (header) => (verifier.authenticateHeader(header).ok ? verifier.verifyHeader(header) : null),
      clock
    });

    let disposed = false;
    const openSseResponses: ServerResponse[] = [];
    const dashboardUi: DashboardUiPort = {
      enabled: true,
      mountRoutes(registerRoute) {
        registerRoute("GET", "/dashboard", (_req, res) => {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body>Narin</body></html>");
        });
        registerRoute("GET", "/dashboard/i18n/:locale", (_req, res, params) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ locale: params["locale"] }));
        });
        registerRoute("GET", "/dashboard/events", (_req, res) => {
          openSseResponses.push(res);
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write(": heartbeat\n\n");
        });
      },
      publishTelemetryEvent() {},
      async dispose() {
        disposed = true;
      }
    };

    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens,
      sourceUrl: SOURCE_URL,
      session,
      inboundMcp,
      outboundBridge,
      dashboardUi,
      dashboardGuard: {
        enabled: true,
        allowedTailscalePeerIps: ["100.64.0.10"],
        allowedHostHeaders: ["narin.ts.net"]
      },
      clock
    });
    servers.push(server);
    await server.start();

    // 1. /mcp mounted -> 415 on gzip with auth
    const mcpGzip = await httpRequest(socketPath, "POST", "/mcp", {
      headers: {
        Authorization: `Bearer ${TOK_READ}`,
        "Content-Type": "application/json",
        "Content-Encoding": "gzip"
      },
      body: "{}"
    });
    assert.equal(mcpGzip.status, 415);
    assert.equal(mcpGzip.headers["link"], `<${SOURCE_URL}>; rel="source"`);

    // 2. /bridge/ws mounted -> rejects unauthorized and upgrades authorized bridge_worker
    await new Promise<void>((resolve, reject) => {
      const badWs = new WebSocket("ws://127.0.0.1/bridge/ws", {
        headers: { Authorization: `Bearer ${TOK_READ}` },
        createConnection: () => net.connect(socketPath)
      });
      badWs.on("unexpected-response", (_req, res) => {
        assert.equal(res.statusCode, 403);
        res.resume();
        resolve();
      });
      badWs.on("error", () => {});
      badWs.on("open", () => reject(new Error("Should not open WS without bridge_worker scope")));
    });

    const goodWs = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1/bridge/ws", {
        headers: { Authorization: `Bearer ${TOK_BRIDGE}` },
        createConnection: () => net.connect(socketPath)
      });
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
    goodWs.send(
      JSON.stringify({
        type: "WORKER_HELLO",
        worker_id: "ws-worker-1",
        available_accounts: ["acct-1"],
        supported_harnesses: ["agy"],
        multi_profile_supported: false,
        sent_at_ms: clock.nowMs()
      })
    );

    // 3. Dashboard Host, Sec-Fetch-Site, Tailscale header spoofing, and parameterized routes
    const dashBadHost = await httpRequest(socketPath, "GET", "/dashboard", {
      headers: { Host: "attacker.local" }
    });
    assert.equal(dashBadHost.status, 403);

    const dashCrossSite = await httpRequest(socketPath, "GET", "/dashboard", {
      headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "cross-site" }
    });
    assert.equal(dashCrossSite.status, 403);

    const dashSpoofedProxy = await httpRequest(socketPath, "GET", "/dashboard", {
      headers: {
        Host: "127.0.0.1",
        "X-Forwarded-For": "100.64.0.10",
        "Tailscale-User-Login": "admin@example.com"
      }
    });
    assert.equal(dashSpoofedProxy.status, 403);

    const dashOk = await httpRequest(socketPath, "GET", "/dashboard/i18n/vi", {
      headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" }
    });
    assert.equal(dashOk.status, 200);
    assert.equal(
      dashOk.headers["content-security-policy"],
      "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'"
    );
    assert.equal(dashOk.headers["x-frame-options"], "DENY");
    assert.deepEqual(JSON.parse(dashOk.body), { locale: "vi" });

    // 4. Open SSE stream closes cleanly when server.stop() runs
    const sseClosed = new Promise<void>((resolve) => {
      const req = http.get(
        {
          socketPath,
          path: "/dashboard/events",
          headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once("data", () => {
            void server.stop().then(() => {
              resolve();
            });
          });
          res.on("end", () => resolve());
        }
      );
      req.on("error", () => resolve());
    });

    await sseClosed;
    assert.equal(disposed, true);
    assert.equal(openSseResponses.length, 1);

    if (goodWs.readyState === WebSocket.OPEN) {
      goodWs.close();
    }
    await outboundBridge.close();
    await inboundMcp.close();
  });

  it("serves GET /about with AGPL Link header, normalized /dashboard/events/ cap, and apiEnabled=false gating", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-http-step5-"));
    tempDirs.push(dir);
    const socketPath = makeTestSocketPath(dir, "http-step5");
    const licensePath = path.join(dir, "LICENSE");
    fs.writeFileSync(licensePath, "AGPL-3.0\n", "utf8");

    const mockDashboard: DashboardUiPort = {
      enabled: true,
      mountRoutes(register) {
        register("GET", "/dashboard/events", (_req, res) => {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/event-stream");
          res.end("event: ping\ndata: {}\n\n");
        });
      },
      publishTelemetryEvent() {},
      async dispose() {}
    };

    const server = createHttpApiServer({
      http: {
        host: "127.0.0.1",
        port: 0,
        tls: { enabled: false, requireClientCert: false }
      },
      apiEnabled: false,
      listenSocketPath: socketPath,
      tokens: [],
      sourceUrl: "https://github.com/example/narin",
      appVersion: "1.0.0",
      gitCommit: "deadbeef",
      licensePath,
      dashboardUi: mockDashboard,
      dashboardGuard: { enabled: true, maxSseClients: 1 }
    });
    servers.push(server);
    await server.start();

    const health = await httpRequest(socketPath, "GET", "/health", { headers: { Host: "127.0.0.1" } });
    assert.equal(health.status, 200);
    assert.equal(health.headers.link, '<https://github.com/example/narin>; rel="source"');

    const about = await httpRequest(socketPath, "GET", "/about");
    assert.equal(about.status, 200);
    assert.equal(about.headers.link, '<https://github.com/example/narin>; rel="source"');
    const aboutJson = JSON.parse(about.body) as Record<string, unknown>;
    assert.equal(aboutJson.name, "narin");
    assert.equal(aboutJson.version, "1.0.0");
    assert.equal(aboutJson.commit, "deadbeef");
    assert.equal(aboutJson.license, "AGPL-3.0-or-later");

    const disabledApi = await httpRequest(socketPath, "GET", "/api/status");
    assert.equal(disabledApi.status, 404);
    assert.equal(disabledApi.headers.link, '<https://github.com/example/narin>; rel="source"');

    const unknownNotFound = await httpRequest(socketPath, "GET", "/nonexistent-route");
    assert.equal(unknownNotFound.status, 404);
    assert.equal(unknownNotFound.headers.link, '<https://github.com/example/narin>; rel="source"');

    const dashRejectedMethod = await httpRequest(socketPath, "POST", "/dashboard/events", {
      headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" }
    });
    assert.equal(dashRejectedMethod.status, 405);
    assert.equal(dashRejectedMethod.headers["x-frame-options"], "DENY");
    assert.equal(dashRejectedMethod.headers["x-content-type-options"], "nosniff");
    assert.match(String(dashRejectedMethod.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);
    assert.equal(dashRejectedMethod.headers.link, '<https://github.com/example/narin>; rel="source"');

    const trailingSse = await httpRequest(socketPath, "GET", "/dashboard/events/", {
      headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" }
    });
    assert.equal(trailingSse.status, 200);
  });

  it("sanitizes unhandled 500 errors, redacts secrets in 4xx errors, and omits host filesystem paths on missing /license", async () => {
    const dir = makeTempDir();
    const socketPath = makeTestSocketPath(dir, "sanitize");
    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: [{ id: "tok-admin", tokenSha256: hashBearerTokenSha256(TOK_ADMIN), scopes: ["operator_admin"] }],
      sourceUrl: SOURCE_URL,
      licensePath: path.join(dir, "missing-secret-dir", "LICENSE")
    });
    server.onCommand(async (cmd) => {
      if (cmd.args.includes("boom500")) {
        throw new Error("db error with secret Bearer sk-live-secret-token-1234567890 at /var/lib/narin/state.db");
      }
      throw new ValidationError(`Rejected token sk-live-secret-token-1234567890`);
    });
    servers.push(server);
    await server.start();

    const licRes = await httpRequest(socketPath, "GET", "/license");
    assert.equal(licRes.status, 404);
    const licBody = JSON.parse(licRes.body) as Record<string, unknown>;
    assert.equal(licBody.error, "LICENSE file unavailable");
    assert.equal(licRes.body.includes("missing-secret-dir"), false);

    const err500 = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "run", args: ["boom500"] })
    });
    assert.equal(err500.status, 500);
    const body500 = JSON.parse(err500.body) as Record<string, unknown>;
    assert.equal(body500.error, "Internal Server Error");
    assert.equal(err500.body.includes("sk-live-secret"), false);
    assert.equal(err500.body.includes("/var/lib/narin"), false);

    const err400 = await httpRequest(socketPath, "POST", "/api/commands", {
      headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "run", args: ["bad400"] })
    });
    assert.equal(err400.status, 400);
    assert.equal(err400.body.includes("sk-live-secret-token-1234567890"), false);
  });

  it("rejects http.tls.requireClientCert: true when http.tls.caPath is missing", () => {
    assert.throws(
      () =>
        createHttpApiServer({
          http: {
            host: "0.0.0.0",
            port: 8443,
            tls: {
              enabled: true,
              certPath: "/tmp/cert.pem",
              keyPath: "/tmp/key.pem",
              requireClientCert: true
            }
          },
          tokens: [{ id: "admin", tokenSha256: hashBearerTokenSha256(TOK_ADMIN), scopes: ["operator_admin"] }],
          sourceUrl: "https://github.com/example/narin"
        }),
      (err: unknown) => err instanceof ValidationError && err.code === "TLS_CA_MISSING"
    );
  });

  it("rejects cross-scheme Origin on dashboard routes and includes AGPL Link header on raw WebSocket upgrade rejections", async () => {
    const dir = makeTempDir();
    const socketPath = makeTestSocketPath(dir, "origin-link");
    const mockDashboard: DashboardUiPort = {
      enabled: true,
      mountRoutes(register) {
        register("GET", "/dashboard", (_req, res: ServerResponse) => {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end("<html></html>");
        });
      },
      publishTelemetryEvent() {},
      async dispose() {}
    };
    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: buildTokens(),
      sourceUrl: SOURCE_URL,
      dashboardUi: mockDashboard,
      dashboardGuard: { enabled: true, maxSseClients: 2 }
    });
    servers.push(server);
    await server.start();

    const crossSchemeDash = await httpRequest(socketPath, "GET", "/dashboard", {
      headers: { Host: "127.0.0.1", Origin: "https://127.0.0.1" }
    });
    assert.equal(crossSchemeDash.status, 403);

    const rawUpgradeResponse = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(socketPath, () => {
        sock.write(
          "GET /bridge/ws HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n"
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (chunk) => chunks.push(chunk));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
    });
    assert.match(rawUpgradeResponse, /^HTTP\/1\.1 404 Not Found\r\n/);
    assert.match(rawUpgradeResponse, new RegExp(`Link: <${SOURCE_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>; rel="source"\\r\\n`));

    await server.stop();
    assert.equal(server.getPort(), 0);
  });
});
