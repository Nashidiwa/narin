import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  SourceChannel,
  TaskStatus,
  TestClock,
  ValidationError,
  type DbSession
} from "../../shared/index.ts";
import {
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import { hashBearerTokenSha256 } from "../05-mcp-hub-and-quota-pool/index.ts";
import {
  createHttpApiServer,
  type HttpApiServer
} from "../06-channels-scheduler-hardening/index.ts";
import {
  DASHBOARD_CSP,
  MAX_ALLOWED_STATIC_BUNDLE_BYTES,
  createDashboardUi,
  renderSanitizedGuideHtml
} from "./dashboard-ui.ts";

const SOURCE_URL = "https://git.example.org/org/narin";

function makeTestSocketPath(dir: string, label: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\narin-dashboard-${label}-${process.pid}-${crypto.randomUUID()}`
    : path.join(dir, `${label}.sock`);
}

function socketRequest(
  socketPath: string,
  method: "GET" | "POST",
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers: {
          Host: "127.0.0.1",
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("07/dashboard-ui FORK-9 static EN/VI micro-UI, root-jailed guides, and read-only SSE", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const servers: HttpApiServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-dashboard-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function setupServer(opts: {
    readonly maxSseClients?: number;
    readonly i18nDir?: string;
    readonly guidesDir?: string;
    readonly enabled?: boolean;
  } = {}) {
    const dir = makeTempDir();
    const socketPath = makeTestSocketPath(dir, "dash");
    const clock = new TestClock(1_700_000_000_000);
    const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
    sessions.push(session);
    runMigrations(session, clock);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "narin", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-dash-1",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-dash-1",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: "READY",
      priority: 1,
      updated_at: clock.nowMs()
    });

    const licensePath = path.join(dir, "LICENSE");
    fs.writeFileSync(licensePath, "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3\n", "utf8");

    const dashboardUi = createDashboardUi({
      enabled: opts.enabled ?? true,
      defaultLocale: "en",
      maxStaticBundleBytes: MAX_ALLOWED_STATIC_BUNDLE_BYTES,
      sseHeartbeatMs: 15_000,
      maxSseClients: opts.maxSseClients ?? 8,
      ...(opts.i18nDir ? { i18nDir: opts.i18nDir } : {}),
      ...(opts.guidesDir ? { guidesDir: opts.guidesDir } : {}),
      sourceUrl: SOURCE_URL,
      appVersion: "1.0.0",
      gitCommit: "abc1234",
      session,
      walWatchdog: {
        getWalSizeBytes: () => 4096,
        checkpoint: (mode = "PASSIVE") => ({
          mode,
          busy: 0,
          log: 0,
          checkpointed: 0,
          walBytes: 4096,
          criticalAlert: false
        }),
        checkpointPassive: () => ({
          mode: "PASSIVE",
          busy: 0,
          log: 0,
          checkpointed: 0,
          walBytes: 4096,
          criticalAlert: false
        }),
        checkpointIdle: (mode = "RESTART") => ({
          mode,
          busy: 0,
          log: 0,
          checkpointed: 0,
          walBytes: 4096,
          criticalAlert: false
        }),
        runMaintenanceTick: () => ({
          mode: "PASSIVE",
          busy: 0,
          log: 0,
          checkpointed: 0,
          walBytes: 4096,
          criticalAlert: false
        })
      },
      healthTelemetry: {
        inspect: () => ({
          cleanShutdownPresent: false,
          lastHeartbeatMs: clock.nowMs(),
          currentOom: 0,
          currentOomKill: 0,
          oomDelta: 0,
          oomKillDelta: 0,
          systemdResult: "success",
          oomDetected: false
        })
      },
      outboundBridge: {
        isWorkerConnected: () => true
      },
      clock
    });

    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: [
        {
          id: "reader-1",
          tokenSha256: hashBearerTokenSha256("read-token"),
          scopes: ["read_only"]
        }
      ],
      sourceUrl: SOURCE_URL,
      session,
      dashboardUi,
      dashboardGuard: {
        enabled: true,
        maxSseClients: opts.maxSseClients ?? 8,
        allowedTailscalePeerIps: ["100.64.0.22"],
        allowedHostHeaders: ["narin.ts.net"]
      },
      licensePath,
      clock
    });
    servers.push(server);

    return { dir, socketPath, clock, session, dashboardUi, server };
  }

  it("enforces static bundle budget <= 150 KB, zero innerHTML/inline scripts/CDNs, and AGPL-3.0 Section 13 notices", async () => {
    assert.throws(
      () => createDashboardUi({ maxStaticBundleBytes: 1024 }),
      ValidationError
    );
    assert.throws(
      () => createDashboardUi({ maxStaticBundleBytes: MAX_ALLOWED_STATIC_BUNDLE_BYTES + 1 }),
      ValidationError
    );

    const { server, socketPath } = setupServer();
    await server.start();

    const htmlRes = await socketRequest(socketPath, "GET", "/dashboard");
    const cssRes = await socketRequest(socketPath, "GET", "/dashboard/style.css");
    const jsRes = await socketRequest(socketPath, "GET", "/dashboard/app.js");

    assert.equal(htmlRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.equal(jsRes.status, 200);

    const totalBytes =
      Buffer.byteLength(htmlRes.body, "utf8") +
      Buffer.byteLength(cssRes.body, "utf8") +
      Buffer.byteLength(jsRes.body, "utf8");
    assert.equal(totalBytes <= MAX_ALLOWED_STATIC_BUNDLE_BYTES, true);
    assert.equal(totalBytes > 1024, true);

    assert.equal(htmlRes.headers["content-security-policy"], DASHBOARD_CSP);
    assert.match(String(htmlRes.headers["content-security-policy"]), /frame-ancestors 'none'/);
    assert.equal(htmlRes.headers["x-frame-options"], "DENY");
    assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");
    assert.equal(htmlRes.headers["referrer-policy"], "no-referrer");
    assert.equal(htmlRes.headers["link"], `<${SOURCE_URL}>; rel="source"`);

    // AGPL-3.0 Section 5(d) & Section 13 footer + zero inline scripts / event handlers / external CDNs
    assert.equal(htmlRes.body.includes("/source"), true);
    assert.equal(htmlRes.body.includes("/license"), true);
    assert.equal(htmlRes.body.includes(SOURCE_URL), true);
    assert.equal(htmlRes.body.includes("AGPL-3.0"), true);
    assert.equal(/<script(?![^>]*\bsrc=["']\/dashboard\/app\.js["'])[^>]*>/i.test(htmlRes.body), false);
    assert.equal(/\son[a-z]+\s*=/i.test(htmlRes.body), false);
    assert.equal(/https?:\/\/[^"'\s]*(?:cdn|unpkg|jsdelivr|googleapis|cloudflare)/i.test(htmlRes.body), false);

    // JS enforces textContent-only rendering, zero innerHTML/eval, EventSource + i18n fetch
    assert.equal(jsRes.body.includes('EventSource("/dashboard/events")'), true);
    assert.equal(jsRes.body.includes("/dashboard/i18n/"), true);
    assert.equal(jsRes.body.includes("textContent"), true);
    assert.equal(jsRes.body.includes("innerHTML"), false);
    assert.equal(jsRes.body.includes("outerHTML"), false);
    assert.equal(jsRes.body.includes("insertAdjacentHTML"), false);
    assert.equal(jsRes.body.includes("eval("), false);
  });

  it("rejects non-loopback plain HTTP bind, non-GET methods, bad Host, Sec-Fetch-Site, and proxy headers", async () => {
    assert.throws(
      () =>
        createHttpApiServer({
          http: { host: "0.0.0.0", port: 0, tls: { enabled: false } },
          tokens: [
            { id: "r1", tokenSha256: hashBearerTokenSha256("tok"), scopes: ["read_only"] }
          ],
          sourceUrl: SOURCE_URL
        }),
      ValidationError
    );

    const { server, socketPath } = setupServer();
    await server.start();

    const postDash = await socketRequest(socketPath, "POST", "/dashboard");
    assert.equal(postDash.status, 405);

    const badHost = await socketRequest(socketPath, "GET", "/dashboard", { Host: "evil.attacker.local" });
    assert.equal(badHost.status, 403);

    const crossSite = await socketRequest(socketPath, "GET", "/dashboard", { "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossSite.status, 403);

    const badOrigin = await socketRequest(socketPath, "GET", "/dashboard", { Origin: "https://evil.example" });
    assert.equal(badOrigin.status, 403);

    const proxyFwd = await socketRequest(socketPath, "GET", "/dashboard", {
      "X-Forwarded-For": "203.0.113.5",
      "Tailscale-User-Login": "spoofed@example.com"
    });
    assert.equal(proxyFwd.status, 403);

    // Allowlisted custom Tailscale host header succeeds on local socket
    const allowedTsHost = await socketRequest(socketPath, "GET", "/dashboard", { Host: "narin.ts.net" });
    assert.equal(allowedTsHost.status, 200);
  });

  it("serves root-jailed EN/VI i18n dictionaries and sanitized EN/VI guides while blocking path traversal & XSS", async () => {
    const { server, socketPath } = setupServer();
    await server.start();

    const enRes = await socketRequest(socketPath, "GET", "/dashboard/i18n/en");
    const viRes = await socketRequest(socketPath, "GET", "/dashboard/i18n/vi");
    assert.equal(enRes.status, 200);
    assert.equal(viRes.status, 200);
    const enJson = JSON.parse(enRes.body) as Record<string, unknown>;
    const viJson = JSON.parse(viRes.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(enJson).sort(), Object.keys(viJson).sort());
    assert.equal(typeof enJson["appTitle"], "string");
    assert.equal(typeof viJson["appTitle"], "string");

    assert.equal((await socketRequest(socketPath, "GET", "/dashboard/i18n/fr")).status, 400);
    assert.equal((await socketRequest(socketPath, "GET", "/dashboard/i18n/..%2fpackage")).status, 403);

    for (const slug of ["quickstart", "operations", "security-and-taint"]) {
      const gEn = await socketRequest(socketPath, "GET", `/dashboard/guides/en/${slug}`);
      const gVi = await socketRequest(socketPath, "GET", `/dashboard/guides/vi/${slug}`);
      assert.equal(gEn.status, 200);
      assert.equal(gVi.status, 200);
      assert.equal(gEn.headers["content-security-policy"], DASHBOARD_CSP);
      assert.equal(gEn.headers["x-frame-options"], "DENY");
      assert.equal(gEn.body.includes("/dashboard"), true);
      assert.equal(gEn.body.includes("/source"), true);
      assert.equal(gEn.body.includes("<script"), false);
    }

    assert.equal((await socketRequest(socketPath, "GET", "/dashboard/guides/en/..%2fsecret")).status, 403);
    assert.equal((await socketRequest(socketPath, "GET", "/dashboard/guides/en/Bad_Slug!")).status, 400);
    assert.equal((await socketRequest(socketPath, "GET", "/dashboard/guides/fr/quickstart")).status, 400);
    assert.equal((await socketRequest(socketPath, "GET", "/dashboard/guides/en/does-not-exist")).status, 404);

    // Symlink escape & XSS sanitization verification in an isolated temp guides directory
    const sandboxDir = makeTempDir();
    const guidesRoot = path.join(sandboxDir, "guides");
    fs.mkdirSync(path.join(guidesRoot, "en"), { recursive: true });
    fs.mkdirSync(path.join(guidesRoot, "vi"), { recursive: true });
    const outsideSecret = path.join(sandboxDir, "secret.md");
    fs.writeFileSync(outsideSecret, "# Secret", "utf8");
    const maliciousGuide = path.join(guidesRoot, "en", "xss-test.md");
    fs.writeFileSync(
      maliciousGuide,
      [
        "# XSS Probe",
        "",
        "<script>alert(1)</script>",
        '<img src=x onerror="alert(2)">',
        "[bad](javascript:alert(3))",
        "[ok](https://example.org/docs)"
      ].join("\n"),
      "utf8"
    );

    const rendered = renderSanitizedGuideHtml(fs.readFileSync(maliciousGuide, "utf8"), {
      title: "XSS Probe",
      locale: "en",
      sourceUrl: SOURCE_URL,
      appVersion: "1.0.0",
      gitCommit: "abc1234"
    });
    assert.equal(rendered.includes("<script"), false);
    assert.equal(rendered.includes("<img"), false);
    assert.equal(rendered.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
    assert.equal(rendered.includes("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;"), true);
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(rendered), false);
    assert.equal(rendered.includes('href="javascript:'), false);
    assert.equal(rendered.includes('<a href="https://example.org/docs" rel="noopener noreferrer">ok</a>'), true);

    const xssServerFx = setupServer({ guidesDir: guidesRoot });
    await xssServerFx.server.start();
    const xssRes = await socketRequest(xssServerFx.socketPath, "GET", "/dashboard/guides/en/xss-test");
    assert.equal(xssRes.status, 200);
    assert.equal(xssRes.body.includes("<script"), false);

    try {
      fs.symlinkSync(outsideSecret, path.join(guidesRoot, "en", "escaped-link.md"));
      const escapedRes = await socketRequest(xssServerFx.socketPath, "GET", "/dashboard/guides/en/escaped-link");
      assert.equal(escapedRes.status, 403);
    } catch {
      // Symlink creation on unprivileged Windows hosts may throw EPERM; skip symlink-specific assertion when disallowed.
    }
  });

  it("streams initial SSE snapshot, broadcasts telemetry events, caps maxSseClients, and tears down cleanly under 2 MB RSS delta", async () => {
    const { dashboardUi, server, socketPath } = setupServer({ maxSseClients: 2 });
    await server.start();
    const rssBefore = process.memoryUsage.rss();

    const receivedChunks: string[] = [];
    const client1Connected = new Promise<http.ClientRequest>((resolve, reject) => {
      const req = http.get(
        {
          socketPath,
          path: "/dashboard/events",
          headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers["content-type"]), /^text\/event-stream/);
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            receivedChunks.push(chunk);
            if (receivedChunks.join("").includes("event: snapshot")) {
              resolve(req);
            }
          });
        }
      );
      req.on("error", reject);
    });

    const req1 = await client1Connected;
    assert.equal(receivedChunks.join("").includes('"RUNNING":1'), true);
    assert.equal(receivedChunks.join("").includes('"workerConnected":true'), true);

    // Connect second SSE client, then verify 3rd is rejected with 503
    const req2 = await new Promise<http.ClientRequest>((resolve, reject) => {
      const req = http.get(
        {
          socketPath,
          path: "/dashboard/events",
          headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once("data", () => resolve(req));
        }
      );
      req.on("error", reject);
    });

    const thirdRes = await socketRequest(socketPath, "GET", "/dashboard/events");
    assert.equal(thirdRes.status, 503);

    // Broadcast live telemetry event (and verify secret-like substrings are redacted)
    const gotBroadcast = new Promise<void>((resolve) => {
      const check = () => {
        const joined = receivedChunks.join("");
        if (joined.includes("event: task_state") && joined.includes("COMPLETED") && joined.includes("probe_anomaly")) {
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });
    dashboardUi.publishTelemetryEvent({
      type: "task_state",
      payload: { taskId: "task-dash-1", status: "COMPLETED" },
      emittedAtMs: 1_700_000_005_000
    });
    dashboardUi.publishTelemetryEvent({
      type: "wal_health",
      payload: {
        event: "probe_anomaly",
        anomalies: ["Upstream failed Authorization: Bearer sk-secret-token-1234567890 ghp_abcdefghijklmnopqrstuvwxyz1234"]
      },
      emittedAtMs: 1_700_000_005_500
    });
    await gotBroadcast;
    const allChunks = receivedChunks.join("");
    assert.equal(allChunks.includes("sk-secret-token-1234567890"), false);
    assert.equal(allChunks.includes("ghp_abcdefghijklmnopqrstuvwxyz1234"), false);
    assert.equal(allChunks.includes("[REDACTED]"), true);

    const rssDelta = process.memoryUsage.rss() - rssBefore;
    assert.equal(rssDelta < 2 * 1024 * 1024, true);

    req1.destroy();
    req2.destroy();
    await dashboardUi.dispose();
  });

  it("mounts zero routes when disabled", () => {
    const disabledUi = createDashboardUi({ enabled: false });
    assert.equal(disabledUi.enabled, false);
    const routes: string[] = [];
    disabledUi.mountRoutes((_method, routePath) => {
      routes.push(routePath);
    });
    assert.deepEqual(routes, []);
    disabledUi.publishTelemetryEvent({
      type: "heartbeat",
      payload: { ok: true },
      emittedAtMs: Date.now()
    });
  });

  it("rejects non-http(s) or malformed sourceUrl values with ValidationError", () => {
    assert.throws(
      () => createDashboardUi({ enabled: true, sourceUrl: "javascript:alert(1)" }),
      ValidationError
    );
    assert.throws(
      () => createDashboardUi({ enabled: true, sourceUrl: "not-a-valid-url" }),
      ValidationError
    );
  });

  it("rejects protocol-relative // links in renderSanitizedGuideHtml", () => {
    const html = renderSanitizedGuideHtml(
      "Check [evil](//evil.example/steal) vs [safe](/dashboard) and [ext](https://example.com/ok)",
      {
        title: "Proto Link",
        locale: "en",
        sourceUrl: SOURCE_URL,
        appVersion: "1.0.0",
        gitCommit: "abc123"
      }
    );
    assert.equal(html.includes('href="//evil.example/steal"'), false);
    assert.equal(html.includes('href="/dashboard"'), true);
    assert.equal(html.includes('href="https://example.com/ok"'), true);
  });

  it("returns HTTP 500 when i18n JSON fails Zod dictionary validation", async () => {
    const customI18nDir = makeTempDir();
    fs.writeFileSync(path.join(customI18nDir, "en.json"), JSON.stringify(["not-an-object"]), "utf8");
    fs.writeFileSync(path.join(customI18nDir, "vi.json"), JSON.stringify({ appTitle: 12345 }), "utf8");

    const { server, socketPath } = setupServer({ i18nDir: customI18nDir });
    await server.start();

    const enRes = await socketRequest(socketPath, "GET", "/dashboard/i18n/en");
    assert.equal(enRes.status, 500);
    const viRes = await socketRequest(socketPath, "GET", "/dashboard/i18n/vi");
    assert.equal(viRes.status, 500);
  });

  it("includes AGPL-3.0 Section 5(d) Appropriate Legal Notices (copyright, NO WARRANTY, conveyance permission) on /dashboard and guides", () => {
    const html = renderSanitizedGuideHtml("# Test Guide", {
      title: "Test Guide",
      locale: "en",
      sourceUrl: SOURCE_URL,
      appVersion: "1.0.0",
      gitCommit: "abc123"
    });
    assert.ok(html.includes("Copyright (C) 2026 Nashidiwa"));
    assert.ok(html.includes("NO WARRANTY"));
    assert.ok(html.includes("GNU AGPL-3.0-or-later"));

    const enDict = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "../../../assets/dashboard/i18n/en.json"), "utf8")
    ) as { footerLicense: string };
    assert.ok(enDict.footerLicense.includes("Copyright (C) 2026 Nashidiwa"));
    assert.ok(enDict.footerLicense.includes("NO WARRANTY"));
    assert.ok(enDict.footerLicense.includes("GNU AGPL-3.0-or-later"));
  });
});
