import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  SecurityError,
  TestClock,
  ValidationError,
  type DbSession,
  type InboundChannelCommand
} from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import { hashBearerTokenSha256 } from "../05-mcp-hub-and-quota-pool/index.ts";
import { createCliAdapter, type CliHttpTransportFn } from "./cli-adapter.ts";
import { createHttpApiServer, type HttpApiServer } from "./http-api.ts";

function parseImportAndExportSpecifiers(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const specifiers: string[] = [];
  const stmtRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = stmtRe.exec(src)) !== null) {
    specifiers.push(match[1]!);
  }
  return specifiers;
}

describe("06/cli-adapter pure HTTP/HTTPS CLI adapter", () => {
  const SOURCE_URL = "https://git.example.org/org/narin";
  const TOK_ADMIN = "cli-admin-token-secret";
  const TOK_READ = "cli-read-token-secret";

  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const servers: HttpApiServer[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-cli-adapter-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function makeTestSocketPath(dir: string, label: string): string {
    return process.platform === "win32"
      ? `\\\\.\\pipe\\narin-cli-adapter-${label}-${process.pid}-${crypto.randomUUID()}`
      : path.join(dir, `${label}.sock`);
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

  it("enforces strict zero-DB and zero-slice-01..05 import isolation", () => {
    const adapterPath = path.join(import.meta.dirname, "cli-adapter.ts");
    const source = fs.readFileSync(adapterPath, "utf8");
    const specs = parseImportAndExportSpecifiers(adapterPath);

    assert.ok(specs.includes("../../shared/index.ts"));
    for (const spec of specs) {
      const allowed =
        (spec.startsWith("node:") && spec !== "node:sqlite") ||
        spec === "zod/v4" ||
        spec === "../../shared/index.ts";
      assert.equal(allowed, true, `Forbidden import specifier in cli-adapter.ts: ${spec}`);
    }
    assert.equal(source.includes("node:sqlite"), false);
    assert.equal(source.includes("01-runtime-and-storage"), false);
    assert.equal(source.includes("02-guardrails-and-recovery"), false);
    assert.equal(source.includes("03-governance-and-memory"), false);
    assert.equal(source.includes("04-llm-gateway-and-council"), false);
    assert.equal(source.includes("05-mcp-hub-and-quota-pool"), false);
    assert.equal(source.includes("./http-api.ts"), false);
  });

  it("rejects non-loopback plain HTTP, raw --token argv, and missing Bearer tokens", async () => {
    assert.throws(
      () =>
        createCliAdapter({
          http: { host: "203.0.113.10", port: 8443, tls: { enabled: false } },
          env: { NARIN_CLI_TOKEN: TOK_ADMIN }
        }),
      SecurityError
    );

    const adapter = createCliAdapter({
      http: { host: "127.0.0.1", port: 8443, tls: { enabled: false } },
      env: {}
    });

    await assert.rejects(() => adapter.runCli(["--token", "raw-secret", "status"]), SecurityError);
    await assert.rejects(() => adapter.runCli(["--token=raw-secret", "status"]), SecurityError);
    await assert.rejects(() => adapter.runCli(["status"]), SecurityError);
    await assert.rejects(() => adapter.runCli(["unknowncmd"]), ValidationError);
  });

  it("dispatches all 7 Tier-0 commands over HTTP to http-api.ts with source_channel_hint=cli", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.db");
    const socketPath = makeTestSocketPath(dir, "cmd");
    const tokenFilePath = path.join(dir, "cli.token");
    fs.writeFileSync(tokenFilePath, `  ${TOK_ADMIN}  \n`, "utf8");

    const session = openDbSession({ dbPath });
    sessions.push(session);
    runMigrations(session);

    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: [
        { id: "cli-op", tokenSha256: hashBearerTokenSha256(TOK_ADMIN), scopes: ["operator_admin", "read_only"] },
        { id: "cli-ro", tokenSha256: hashBearerTokenSha256(TOK_READ), scopes: ["read_only"] }
      ],
      sourceUrl: SOURCE_URL,
      session,
      clock: new TestClock(1_700_000_000_000)
    });
    servers.push(server);

    const received: InboundChannelCommand[] = [];
    server.onCommand(async (cmd) => {
      received.push(cmd);
      return `ok:${cmd.command}:${cmd.channel}:${cmd.sender_id}:${cmd.args.join(",")}`;
    });
    await server.start();

    const outputs: string[] = [];
    const adapter = createCliAdapter({
      http: { host: "127.0.0.1", port: 8443, socketPath, tls: { enabled: false } },
      tokenFilePath,
      env: {},
      writeStdout: (line) => outputs.push(line)
    });

    assert.equal(adapter.channelId, "cli");
    await adapter.start();
    const noticeRef = await adapter.sendNotice({
      severity: "INFO",
      title: "Ready",
      body: "Connected"
    });
    assert.match(noticeRef.remoteRef, /^cli:/);

    const allArgvs: readonly (readonly string[])[] = [
      ["/status", "proj-a"],
      ["/run", "fix-tests", "--project", "proj-a"],
      ["/approve", "deploy", "outbox-1"],
      ["/resume", "task-1"],
      ["/cancel", "task-2"],
      ["/quota"],
      ["about", "--json"]
    ];

    for (const argv of allArgvs) {
      const res = await adapter.runCli(argv);
      assert.ok(res !== null);
      assert.equal(res.exitCode, 0);
      assert.equal(res.response.channel, "cli");
      assert.equal(res.response.actor, "cli-op");
    }

    assert.equal(received.length, 7);
    assert.deepEqual(
      received.map((c) => c.command),
      ["status", "run", "approve", "resume", "cancel", "quota", "about"]
    );
    assert.equal(received.every((c) => c.channel === "cli" && c.sender_id === "cli-op"), true);
    assert.equal(received[1]?.project_id, "proj-a");

    // read_only token fails mutating /run with SecurityError (HTTP 403)
    const roAdapter = createCliAdapter({
      http: { host: "127.0.0.1", port: 8443, socketPath, tls: { enabled: false } },
      tokenEnvVar: "TEST_RO_TOKEN",
      env: { TEST_RO_TOKEN: TOK_READ }
    });
    await assert.rejects(() => roAdapter.executeCommand({ command: "run", args: ["x"] }), SecurityError);

    await adapter.stop();
  });

  it("supports TLS CA loading and stamps source_channel_hint=cli on HTTPS transport", async () => {
    const dir = makeTempDir();
    const caPath = path.join(dir, "ca.pem");
    const caPem = "-----BEGIN CERTIFICATE-----\nMOCK_CA\n-----END CERTIFICATE-----\n";
    fs.writeFileSync(caPath, caPem, "utf8");

    let capturedProtocol = "";
    let capturedAuth = "";
    let capturedCa = "";
    let capturedBody = "";

    const mockRequestFn: CliHttpTransportFn = (protocol, reqOpts, cb) => {
      capturedProtocol = protocol;
      capturedAuth = String((reqOpts.headers as Record<string, string>)["Authorization"] ?? "");
      capturedCa = Buffer.isBuffer(reqOpts.ca) ? reqOpts.ca.toString("utf8") : "";

      const fakeReq = new EventEmitter() as http.ClientRequest;
      (fakeReq as unknown as { end: (chunk?: string) => void }).end = (chunk?: string) => {
        capturedBody = chunk ?? "";
        const fakeRes = new EventEmitter() as http.IncomingMessage;
        fakeRes.statusCode = 200;
        cb(fakeRes);
        queueMicrotask(() => {
          fakeRes.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                ok: true,
                command: "about",
                actor: "cli-tls",
                channel: "cli",
                summary: "narin v1.0.0"
              })
            )
          );
          fakeRes.emit("end");
        });
      };
      (fakeReq as unknown as { destroy: (err?: Error) => void }).destroy = () => {};
      return fakeReq;
    };

    const adapter = createCliAdapter({
      http: {
        host: "vps.internal.example",
        port: 8443,
        tls: { enabled: true, caPath }
      },
      env: { NARIN_CLI_TOKEN: "tls-secret-token" },
      requestFn: mockRequestFn
    });

    const result = await adapter.executeCommand({ command: "about", args: [] });
    assert.equal(capturedProtocol, "https:");
    assert.equal(capturedAuth, "Bearer tls-secret-token");
    assert.equal(capturedCa, caPem);
    assert.equal(JSON.parse(capturedBody).source_channel_hint, "cli");
    assert.equal(result.summary, "narin v1.0.0");
  });
});
