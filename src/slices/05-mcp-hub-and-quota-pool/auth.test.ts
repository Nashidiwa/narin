import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it, mock } from "node:test";
import { RateLimitError, SecurityError, TestClock, ValidationError } from "../../shared/index.ts";
import {
  ALL_HTTP_COMMANDS,
  MUTATING_HTTP_COMMANDS,
  READ_ONLY_HTTP_COMMANDS,
  assertHttpBindSecurity,
  authorizeBridgeWorker,
  authorizeHttpApiRequest,
  authorizeMcpLifecycle,
  authorizeMcpToolCall,
  createAppendLogsRateLimiter,
  createBearerTokenVerifier,
  getAllowedMcpTools,
  hashBearerTokenSha256,
  isLoopbackHost,
  isMcpToolAllowed
} from "./auth.ts";

describe("05/auth Bearer token verifier and scope guards", () => {
  const tokRead = "secret-read-only-token-001";
  const tokAppend = "secret-append-only-token-002";
  const tokAdmin = "secret-operator-admin-token-003";
  const tokBridge = "secret-bridge-worker-token-004";
  const tokDualMcp = "secret-dual-mcp-token-005";

  function makeVerifier() {
    return createBearerTokenVerifier([
      {
        id: "reader-1",
        tokenSha256: hashBearerTokenSha256(tokRead),
        scopes: ["read_only"]
      },
      {
        id: "appender-1",
        tokenSha256: hashBearerTokenSha256(tokAppend),
        scopes: ["append_only"]
      },
      {
        id: "admin-1",
        tokenSha256: hashBearerTokenSha256(tokAdmin),
        scopes: ["operator_admin"]
      },
      {
        id: "worker-1",
        tokenSha256: hashBearerTokenSha256(tokBridge),
        scopes: ["bridge_worker"]
      },
      {
        id: "dual-mcp-1",
        tokenSha256: hashBearerTokenSha256(tokDualMcp),
        scopes: ["read_only", "append_only"]
      }
    ]);
  }

  it("verifies valid Bearer tokens via SHA-256 constant-time matching and rejects invalid headers", () => {
    const verifier = makeVerifier();

    const timingSpy = mock.method(crypto, "timingSafeEqual");
    try {
      const first = verifier.verifyHeader(`Bearer ${tokRead}`);
      assert.equal(first.id, "reader-1");
      assert.deepEqual(first.scopes, ["read_only"]);
      // Must compare ALL 5 configured digests with no early loop exit even when index 0 matches.
      assert.equal(timingSpy.mock.callCount(), 5);
    } finally {
      timingSpy.mock.restore();
    }

    const last = verifier.verifyHeader(`bearer ${tokDualMcp}`);
    assert.equal(last.id, "dual-mcp-1");
    assert.deepEqual(last.scopes, ["read_only", "append_only"]);

    for (const badHeader of [
      undefined,
      "",
      "Basic dXNlcjpwYXNz",
      "Bearer",
      "Bearer   ",
      `Bearer ${tokRead}-wrong`,
      ["Bearer " + tokRead]
    ]) {
      const res = verifier.authenticateHeader(badHeader);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.httpStatus, 401);
        assert.equal(res.jsonRpcCode, -32001);
      }
      assert.throws(() => verifier.verifyHeader(badHeader), SecurityError);
    }
  });

  it("rejects malformed token configuration at construction time", () => {
    assert.throws(
      () =>
        createBearerTokenVerifier([
          { id: "dup", tokenSha256: "a".repeat(64), scopes: ["read_only"] },
          { id: "dup", tokenSha256: "b".repeat(64), scopes: ["append_only"] }
        ]),
      ValidationError
    );

    assert.throws(
      () =>
        createBearerTokenVerifier([
          { id: "bad-combo-1", tokenSha256: "a".repeat(64), scopes: ["append_only", "operator_admin"] }
        ]),
      ValidationError
    );

    assert.throws(
      () =>
        createBearerTokenVerifier([
          { id: "bad-combo-2", tokenSha256: "a".repeat(64), scopes: ["bridge_worker", "operator_admin"] }
        ]),
      ValidationError
    );

    assert.throws(
      () =>
        createBearerTokenVerifier([
          { id: "bad-hash", tokenSha256: "not-a-sha256", scopes: ["read_only"] }
        ]),
      ValidationError
    );
  });

  it("enforces MCP lifecycle and per-tool scopes across read_only, append_only, operator_admin, and bridge_worker", () => {
    const verifier = makeVerifier();
    const readTok = verifier.verifyRawToken(tokRead);
    const appendTok = verifier.verifyRawToken(tokAppend);
    const adminTok = verifier.verifyRawToken(tokAdmin);
    const bridgeTok = verifier.verifyRawToken(tokBridge);
    const dualTok = verifier.verifyRawToken(tokDualMcp);

    for (const op of ["initialize", "notifications/initialized", "ping", "tools/list", "GET /mcp", "DELETE /mcp"] as const) {
      authorizeMcpLifecycle(readTok, op);
      authorizeMcpLifecycle(appendTok, op);
      authorizeMcpLifecycle(dualTok, op);
      assert.throws(() => authorizeMcpLifecycle(adminTok, op), SecurityError);
      assert.throws(() => authorizeMcpLifecycle(bridgeTok, op), SecurityError);
    }

    assert.deepEqual(getAllowedMcpTools(readTok), ["search_memory", "read_docs"]);
    assert.deepEqual(getAllowedMcpTools(appendTok), ["append_logs"]);
    assert.deepEqual(getAllowedMcpTools(dualTok), ["search_memory", "read_docs", "append_logs"]);
    assert.deepEqual(getAllowedMcpTools(adminTok), []);
    assert.deepEqual(getAllowedMcpTools(bridgeTok), []);

    authorizeMcpToolCall(readTok, "search_memory");
    authorizeMcpToolCall(readTok, "read_docs");
    assert.throws(() => authorizeMcpToolCall(readTok, "append_logs"), SecurityError);

    authorizeMcpToolCall(appendTok, "append_logs");
    assert.throws(() => authorizeMcpToolCall(appendTok, "search_memory"), SecurityError);
    assert.throws(() => authorizeMcpToolCall(appendTok, "read_docs"), SecurityError);

    assert.equal(isMcpToolAllowed(readTok, "unknown_tool"), false);
    assert.throws(() => authorizeMcpToolCall(readTok, "unknown_tool"), SecurityError);
  });

  it("enforces strict HTTP API route scopes and rejects read_only/append_only on operator_admin mutations", () => {
    const verifier = makeVerifier();
    const readTok = verifier.verifyRawToken(tokRead);
    const appendTok = verifier.verifyRawToken(tokAppend);
    const adminTok = verifier.verifyRawToken(tokAdmin);
    const bridgeTok = verifier.verifyRawToken(tokBridge);

    // read_only permits status, tasks, and read-only commands
    authorizeHttpApiRequest(readTok, "GET", "/api/status");
    authorizeHttpApiRequest(readTok, "GET", "/api/tasks");
    for (const cmd of READ_ONLY_HTTP_COMMANDS) {
      authorizeHttpApiRequest(readTok, "POST", "/api/commands", cmd);
      authorizeHttpApiRequest(adminTok, "POST", "/api/commands", cmd);
    }

    // Mutating commands and precedent approval require operator_admin strictly
    for (const cmd of MUTATING_HTTP_COMMANDS) {
      authorizeHttpApiRequest(adminTok, "POST", "/api/commands", cmd);
      assert.throws(() => authorizeHttpApiRequest(readTok, "POST", "/api/commands", cmd), SecurityError);
      assert.throws(() => authorizeHttpApiRequest(appendTok, "POST", "/api/commands", cmd), SecurityError);
      assert.throws(() => authorizeHttpApiRequest(bridgeTok, "POST", "/api/commands", cmd), SecurityError);
    }

    authorizeHttpApiRequest(adminTok, "POST", "/api/precedents/prec_001/approve");
    assert.throws(() => authorizeHttpApiRequest(readTok, "POST", "/api/precedents/prec_001/approve"), SecurityError);
    assert.throws(() => authorizeHttpApiRequest(appendTok, "POST", "/api/precedents/prec_001/approve"), SecurityError);
    assert.throws(() => authorizeHttpApiRequest(bridgeTok, "POST", "/api/precedents/prec_001/approve"), SecurityError);

    // append_only is denied on all /api/* routes including read-only routes
    assert.throws(() => authorizeHttpApiRequest(appendTok, "GET", "/api/status"), SecurityError);
    assert.throws(() => authorizeHttpApiRequest(appendTok, "GET", "/api/tasks"), SecurityError);
    for (const cmd of ALL_HTTP_COMMANDS) {
      assert.throws(() => authorizeHttpApiRequest(appendTok, "POST", "/api/commands", cmd), SecurityError);
    }

    // operator_admin permits read_only GET routes too
    authorizeHttpApiRequest(adminTok, "GET", "/api/status");
    authorizeHttpApiRequest(adminTok, "GET", "/api/tasks");
  });

  it("enforces bridge_worker scope and worker_id === token.id binding", () => {
    const verifier = makeVerifier();
    const bridgeTok = verifier.verifyRawToken(tokBridge);
    const readTok = verifier.verifyRawToken(tokRead);

    authorizeBridgeWorker(bridgeTok);
    authorizeBridgeWorker(bridgeTok, "worker-1");
    assert.throws(() => authorizeBridgeWorker(bridgeTok, "worker-2"), SecurityError);
    assert.throws(() => authorizeBridgeWorker(readTok), SecurityError);
  });

  it("enforces per-token sliding-window rate limit for append_logs using injected Clock", () => {
    const clock = new TestClock(1_700_000_000_000);
    const limiter = createAppendLogsRateLimiter({ maxRpm: 30, clock });

    for (let i = 0; i < 30; i += 1) {
      limiter.assertAllowed("appender-1");
      clock.advanceBy(1000);
    }
    assert.equal(limiter.getCountInWindow("appender-1"), 30);

    // 31st call within 60s fails with RateLimitError (429 / -32029)
    assert.throws(
      () => limiter.assertAllowed("appender-1"),
      (err: unknown) =>
        err instanceof RateLimitError &&
        err.details?.httpStatus === 429 &&
        err.details?.jsonRpcCode === -32029
    );

    // Separate token maintains an independent bucket
    limiter.assertAllowed("appender-2");
    assert.equal(limiter.getCountInWindow("appender-2"), 1);

    // First attempt at t=0 expires after 60_000 ms (we are at t=30_000; advance 30_000 more -> t=60_000)
    clock.advanceBy(30_000);
    assert.equal(limiter.getCountInWindow("appender-1"), 29);
    limiter.assertAllowed("appender-1");
    assert.equal(limiter.getCountInWindow("appender-1"), 30);

    // Advancing past all prior attempts clears window completely
    clock.advanceBy(60_001);
    assert.equal(limiter.getCountInWindow("appender-1"), 0);
  });

  it("rejects non-loopback plain HTTP bindings and incomplete TLS configurations", () => {
    for (const host of ["127.0.0.1", "::1", "[::1]", "localhost", " LOCALHOST "]) {
      assert.equal(isLoopbackHost(host), true);
      assertHttpBindSecurity({ host, tls: { enabled: false } });
    }

    for (const host of ["0.0.0.0", "::", "192.168.1.50", "10.0.0.5", "narin.internal", ""]) {
      assert.equal(isLoopbackHost(host), false);
      assert.throws(() => assertHttpBindSecurity({ host, tls: { enabled: false } }), ValidationError);
    }

    assert.throws(
      () => assertHttpBindSecurity({ host: "0.0.0.0", tls: { enabled: true } }),
      ValidationError
    );

    assertHttpBindSecurity({
      host: "0.0.0.0",
      tls: { enabled: true, certPath: "/etc/narin/cert.pem", keyPath: "/etc/narin/key.pem" }
    });
  });
});
