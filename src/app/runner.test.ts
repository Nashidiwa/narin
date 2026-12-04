import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import WebSocket, { type ClientOptions } from "ws";
import { SecurityError, ValidationError } from "../shared/index.ts";
import { BridgeFrameSchema, type BridgeFrame, type WebSocketLike } from "../slices/05-mcp-hub-and-quota-pool/workstation.ts";
import { parseRunnerCliArgs, resolveRunnerOptions, runWorkstationCli } from "./runner.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-app-runner-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class FakeCliWebSocket extends EventEmitter implements WebSocketLike {
  readyState: number = WebSocket.CONNECTING;
  readonly options: ClientOptions;

  constructor(options: ClientOptions) {
    super();
    this.options = options;
  }

  openNow(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.emit("client_send", data);
    cb?.();
  }

  close(code: number = 1000, reason: string = ""): void {
    if (this.readyState === WebSocket.CLOSED) {
      return;
    }
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }

  terminate(): void {
    this.close(1006, "TERMINATED");
  }
}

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

describe("app/runner workstation CLI entrypoint & isolation", () => {
  it("enforces strict import isolation on src/app/runner.ts and src/slices/05-mcp-hub-and-quota-pool/workstation.ts", () => {
    const runnerPath = path.join(import.meta.dirname, "runner.ts");
    const runnerSource = fs.readFileSync(runnerPath, "utf8");
    const runnerSpecs = parseImportAndExportSpecifiers(runnerPath);

    assert.ok(runnerSpecs.includes("../shared/index.ts"));
    assert.ok(runnerSpecs.includes("../slices/05-mcp-hub-and-quota-pool/workstation.ts"));

    for (const spec of runnerSpecs) {
      const allowed =
        (spec.startsWith("node:") && spec !== "node:sqlite") ||
        spec === "zod/v4" ||
        spec === "../shared/index.ts" ||
        spec === "../slices/05-mcp-hub-and-quota-pool/workstation.ts";
      assert.equal(allowed, true, `Forbidden import specifier in src/app/runner.ts: ${spec}`);
    }
    assert.equal(runnerSource.includes("05-mcp-hub-and-quota-pool/index.ts"), false);
    assert.equal(runnerSource.includes("node:sqlite"), false);

    const workstationPath = path.resolve(import.meta.dirname, "../slices/05-mcp-hub-and-quota-pool/workstation.ts");
    const workstationSource = fs.readFileSync(workstationPath, "utf8");
    const workstationSpecs = parseImportAndExportSpecifiers(workstationPath);

    assert.deepEqual(workstationSpecs.sort(), ["./bridge-schemas.ts", "./runner-client.ts"]);
    assert.equal(workstationSource.includes("node:sqlite"), false);
    assert.equal(workstationSource.includes("outbound-bridge"), false);
    assert.equal(workstationSource.includes("inbound-mcp"), false);
    assert.equal(workstationSource.includes("quota-pool"), false);
  });

  it("rejects raw --token CLI flag and non-TLS ws:// URL outside loopback test mode", () => {
    assert.throws(() => parseRunnerCliArgs(["--token", "raw-secret"]), SecurityError);
    assert.throws(() => parseRunnerCliArgs(["--token=raw-secret"]), SecurityError);
    assert.throws(() => parseRunnerCliArgs(["--unknown-flag"]), ValidationError);

    const parsed = parseRunnerCliArgs(["--url", "ws://vps.example.com/bridge/ws", "--worker-id", "ws-1"]);
    assert.throws(
      () =>
        resolveRunnerOptions(parsed, {
          env: { NARIN_BRIDGE_TOKEN: "secret-123" }
        }),
      SecurityError
    );
  });

  it("loads --config JSON, resolves env token, wires TLS options, and sends WORKER_HELLO", async () => {
    const dir = createTempDir();
    const configPath = path.join(dir, "runner.config.json");
    const ledgerPath = path.join(dir, "ledger.json");
    const repoDir = path.join(dir, "repo");
    const worktreesDir = path.join(dir, "wt");
    const caPath = path.join(dir, "ca.pem");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----\n", "utf8");

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        workerId: "ws-cli-01",
        bridgeUrl: "wss://vps.internal:8443/bridge/ws",
        tokenEnvVar: "CUSTOM_BRIDGE_TOKEN",
        ledgerPath,
        repoDir,
        worktreesDir,
        accounts: [{ accountId: "acct-cli", profileRef: "cli-prof" }],
        tls: { caPath }
      }),
      "utf8"
    );

    const helpLines: string[] = [];
    const helpHandle = await runWorkstationCli(["--help"], {
      writeStdout: (line) => helpLines.push(line)
    });
    assert.equal(helpHandle, null);
    assert.match(helpLines[0] ?? "", /Usage: narin-runner/);

    let seenOptions: ClientOptions | undefined;
    let resolveHello!: (frame: BridgeFrame) => void;
    const helloReceived = new Promise<BridgeFrame>((resolve) => {
      resolveHello = resolve;
    });

    const handle = await runWorkstationCli(["--config", configPath], {
      env: { CUSTOM_BRIDGE_TOKEN: "cli-worker-token" },
      createWebSocket: (_url, wsOpts) => {
        seenOptions = wsOpts;
        const fakeWs = new FakeCliWebSocket(wsOpts);
        fakeWs.on("client_send", (raw: string) => {
          const parsed = BridgeFrameSchema.safeParse(JSON.parse(raw));
          assert.equal(parsed.success, true);
          if (parsed.success && parsed.data.type === "WORKER_HELLO") {
            resolveHello(parsed.data);
          }
        });
        queueMicrotask(() => fakeWs.openNow());
        return fakeWs;
      }
    });
    assert.ok(handle !== null);

    try {
      const hello = await helloReceived;
      assert.equal(hello.type, "WORKER_HELLO");
      if (hello.type === "WORKER_HELLO") {
        assert.equal(hello.worker_id, "ws-cli-01");
        assert.deepEqual(hello.available_accounts, ["acct-cli"]);
        assert.deepEqual(hello.supported_harnesses, ["agy"]);
      }
      assert.equal(seenOptions?.headers?.["Authorization"], "Bearer cli-worker-token");
      assert.ok(Buffer.isBuffer(seenOptions?.ca));
      assert.equal(fs.existsSync(ledgerPath), true);
    } finally {
      await handle.stop();
    }
  });
});
