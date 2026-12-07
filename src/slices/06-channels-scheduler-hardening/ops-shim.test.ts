import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  PathTraversalError,
  SecurityError,
  ValidationError,
  VetoError,
  type HostOpsShimPort
} from "../../shared/index.ts";
import {
  OPS_ALLOWLISTED_SUBCOMMANDS,
  OpsIpcRequestSchema,
  OpsShimClient,
  createOpsShimClient,
  encodeOpsIpcFrame,
  isSelfProtectedUnit,
  normalizeServiceUnitName,
  readOpsIpcFrame,
  type OpsIpcRequest
} from "./ops-shim.ts";

const VALID_SHA = "a".repeat(64);

function makePipePath(tempDir: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\narin-ops-shim-test-${crypto.randomUUID()}`;
  }
  return path.join(tempDir, "ops.sock");
}

describe("06/ops-shim", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("implements HostOpsShimPort and normalizes service names without double .service suffix", async () => {
    const dispatched: OpsIpcRequest[] = [];
    const client: HostOpsShimPort = createOpsShimClient({
      token: "test-ipc-token",
      allowlistedServices: ["narin.service", "demo-app"],
      managedApps: ["demo-app"],
      transport: async (req) => {
        dispatched.push(req);
        return {
          ok: true,
          result: {
            exitCode: 0,
            serviceName: "narin.service",
            activeState: "active",
            subState: "running",
            result: "success",
            mainPid: 1234,
            currentSha256: null
          }
        };
      }
    });

    assert.equal(normalizeServiceUnitName("narin"), "narin.service");
    assert.equal(normalizeServiceUnitName("narin.service"), "narin.service");
    assert.equal(normalizeServiceUnitName("narin-ops.socket"), "narin-ops.socket");

    const res = await client.status("narin");
    assert.equal(res.serviceName, "narin.service");
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.subcommand, "status");
    if (dispatched[0]?.subcommand === "status") {
      assert.equal(dispatched[0].serviceName, "narin.service");
    }
  });

  it("enforces logs tail bounds (1..200) and non-allowlisted service rejection pre-dispatch", async () => {
    let calls = 0;
    const client = createOpsShimClient({
      token: "test-ipc-token",
      allowlistedServices: ["narin.service"],
      managedApps: ["demo-app"],
      transport: async () => {
        calls += 1;
        return { ok: true, result: { exitCode: 0, lines: ["line1"] } };
      }
    });

    const okLogs = await client.readLogs("narin.service", 200);
    assert.deepEqual(okLogs, { exitCode: 0, lines: ["line1"] });
    assert.equal(calls, 1);

    for (const badTail of [0, -1, 201, 1.5, Number.NaN]) {
      await assert.rejects(() => client.readLogs("narin.service", badTail), ValidationError);
    }
    await assert.rejects(() => client.status("sshd.service"), SecurityError);
    await assert.rejects(() => client.readLogs("unknown.service", 10), SecurityError);
    assert.equal(calls, 1);
  });

  it("rejects multiline, CR/LF, NUL, leading-dash, and invalid SHA-256 pre-dispatch", async () => {
    let calls = 0;
    const client = new OpsShimClient({
      token: "test-ipc-token",
      allowlistedServices: ["narin.service"],
      managedApps: ["demo-app"],
      transport: async () => {
        calls += 1;
        return { ok: true, result: {} };
      }
    });

    const badIds = [
      "narin.service\nrestart",
      "narin.service\rrestart",
      "narin.service\0",
      "-f",
      "--follow",
      "../escape",
      "UPPERCASE",
      ""
    ];
    for (const bad of badIds) {
      await assert.rejects(() => client.status(bad), ValidationError);
      await assert.rejects(() => client.restartService(bad), ValidationError);
      await assert.rejects(() => client.stageDeploy(bad, VALID_SHA), ValidationError);
      await assert.rejects(() => client.promoteProd(bad, VALID_SHA), ValidationError);
      await assert.rejects(() => client.rollbackProd(bad), ValidationError);
    }

    await assert.rejects(() => client.stageDeploy("demo-app", "not-a-sha"), ValidationError);
    await assert.rejects(() => client.promoteProd("demo-app", `${VALID_SHA}\n`), ValidationError);
    await assert.rejects(() => client.promoteProd("demo-app", VALID_SHA, 0), ValidationError);
    assert.equal(calls, 0);
  });

  it("rejects subcommands outside the 6 allowlisted pre-dispatch", async () => {
    assert.deepEqual(OPS_ALLOWLISTED_SUBCOMMANDS, [
      "status",
      "logs",
      "restart",
      "stage-deploy",
      "promote-prod",
      "rollback-prod"
    ]);
    let calls = 0;
    const client = createOpsShimClient({
      token: "test-ipc-token",
      allowlistedServices: ["narin.service"],
      managedApps: ["demo-app"],
      transport: async () => {
        calls += 1;
        return { ok: true, result: {} };
      }
    });

    for (const badCmd of ["exec", "shell", "docker", "inspect", "Config.Env", "sudo", "status\n"]) {
      await assert.rejects(() => client.executeSubcommand(badCmd, ["demo-app"]), SecurityError);
    }
    assert.equal(calls, 0);
  });

  it("hard-rejects narin and narin-ops units on all mutating calls with VetoError", async () => {
    assert.throws(
      () =>
        createOpsShimClient({
          token: "test-ipc-token",
          managedApps: ["narin"]
        }),
      VetoError
    );

    let calls = 0;
    const client = createOpsShimClient({
      token: "test-ipc-token",
      allowlistedServices: ["narin.service", "narin-ops.service", "narin-ops.socket"],
      managedApps: ["demo-app"],
      transport: async () => {
        calls += 1;
        return { ok: true, result: {} };
      }
    });

    const selfUnits = ["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"];
    for (const unit of selfUnits) {
      await assert.rejects(() => client.restartService(unit), VetoError);
      if (!unit.endsWith(".service") && !unit.endsWith(".socket")) {
        await assert.rejects(() => client.stageDeploy(unit, VALID_SHA), VetoError);
        await assert.rejects(() => client.promoteProd(unit, VALID_SHA), VetoError);
        await assert.rejects(() => client.rollbackProd(unit), VetoError);
      } else if (unit.endsWith(".service")) {
        await assert.rejects(() => client.stageDeploy(unit, VALID_SHA), ValidationError);
      }
    }
    await assert.rejects(() => client.restartService("unlisted-app"), SecurityError);
    await assert.rejects(() => client.stageDeploy("unlisted-app", VALID_SHA), VetoError);
    assert.equal(calls, 0);
  });

  it("loads ops_ipc_token from CREDENTIALS_DIRECTORY or tokenFilePath and rejects missing/empty tokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-ops-cred-"));
    tempDirs.push(dir);
    const credFile = path.join(dir, "ops_ipc_token");
    fs.writeFileSync(credFile, "secret-token-from-cred\n", "utf8");

    let seenToken = "";
    const clientFromEnv = createOpsShimClient({
      env: { CREDENTIALS_DIRECTORY: dir },
      allowlistedServices: ["narin.service"],
      transport: async (req) => {
        seenToken = req.token;
        return {
          ok: true,
          result: {
            exitCode: 0,
            serviceName: "narin.service",
            activeState: "active",
            subState: "running",
            result: "success",
            mainPid: 99,
            currentSha256: null
          }
        };
      }
    });
    await clientFromEnv.status("narin.service");
    assert.equal(seenToken, "secret-token-from-cred");

    const clientMissing = createOpsShimClient({ env: {}, allowlistedServices: ["narin.service"] });
    await assert.rejects(() => clientMissing.status("narin.service"), SecurityError);

    const clientEmpty = createOpsShimClient({ token: "   ", allowlistedServices: ["narin.service"] });
    await assert.rejects(() => clientEmpty.status("narin.service"), SecurityError);
  });

  it("rejects narin* and narin-ops* prefix unit variants in isSelfProtectedUnit and createOpsShimClient", async () => {
    for (const unit of ["narin-worker.service", "narin-ops-helper.socket", "narin@2", "NARIN-AGENT.timer", "narin.slice"]) {
      assert.equal(isSelfProtectedUnit(unit), true);
    }
    for (const unit of ["narin-worker.service", "narin-ops-helper.socket", "narin.slice"]) {
      const client = createOpsShimClient({
        token: "valid-token",
        allowlistedServices: [unit]
      });
      await assert.rejects(() => client.restartService(unit), VetoError);
    }
  });

  it("communicates over Win32 named pipe / Unix socket with length-prefixed JSON and maps remote errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-ops-ipc-"));
    tempDirs.push(dir);
    const socketPath = makePipePath(dir);

    const server = net.createServer((sock) => {
      void readOpsIpcFrame(sock, 5_000)
        .then((raw) => {
          const parsed = OpsIpcRequestSchema.safeParse(raw);
          if (!parsed.success) {
            sock.write(encodeOpsIpcFrame({ ok: false, errorCode: "VALIDATION_ERROR", message: "bad req" }));
            return;
          }
          if (parsed.data.subcommand === "promote-prod") {
            sock.write(
              encodeOpsIpcFrame({
                ok: true,
                result: {
                  exitCode: 0,
                  appId: parsed.data.appId,
                  artifactSha256: parsed.data.artifactSha256,
                  swapped: true,
                  outcome: "PROMOTED",
                  activeSha256: parsed.data.artifactSha256,
                  probeSeconds: parsed.data.probeSeconds ?? 30,
                  output: "promoted cleanly"
                }
              })
            );
            return;
          }
          sock.write(
            encodeOpsIpcFrame({
              ok: false,
              errorCode: "PATH_TRAVERSAL_ERROR",
              message: "release symlink escape"
            })
          );
        })
        .catch(() => {
          sock.destroy();
        });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const client = createOpsShimClient({
        socketPath,
        token: "pipe-token-123",
        allowlistedServices: ["narin.service"],
        managedApps: ["demo-app"],
        timeoutMs: 5_000
      });

      const promoteRes = await client.promoteProd("demo-app", VALID_SHA, 15);
      assert.equal(promoteRes.outcome, "PROMOTED");
      assert.equal(promoteRes.swapped, true);
      assert.equal(promoteRes.probeSeconds, 15);

      await assert.rejects(() => client.rollbackProd("demo-app"), PathTraversalError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("caches ops_ipc_token in RAM at construction and succeeds even after token file removal", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-ops-token-cache-"));
    try {
      const tokenPath = path.join(tmpDir, "ops_ipc_token");
      fs.writeFileSync(tokenPath, "cached-secret-token\n", { encoding: "utf8", mode: 0o600 });

      let seenToken = "";
      const client = createOpsShimClient({
        allowlistedServices: ["narin.service"],
        managedApps: ["demo-app"],
        env: { CREDENTIALS_DIRECTORY: tmpDir },
        async transport(req) {
          seenToken = req.token;
          return {
            ok: true,
            result: {
              exitCode: 0,
              serviceName: "narin.service",
              activeState: "active",
              subState: "running",
              result: "success",
              mainPid: 42,
              currentSha256: null,
              output: "active"
            }
          };
        }
      });

      fs.unlinkSync(tokenPath);
      const status = await client.status("narin.service");
      assert.equal(status.activeState, "active");
      assert.equal(seenToken, "cached-secret-token");

      // Also verify one-shot NARIN_OPS_TOKEN_FD reads and closes the FD immediately.
      const fdTokenPath = path.join(tmpDir, "fd-token");
      fs.writeFileSync(fdTokenPath, "fd-secret-token\n", "utf8");
      const fd = fs.openSync(fdTokenPath, "r");
      let fdSeenToken = "";
      const fdClient = createOpsShimClient({
        env: { NARIN_OPS_TOKEN_FD: String(fd) },
        allowlistedServices: ["narin.service"],
        async transport(req) {
          fdSeenToken = req.token;
          return {
            ok: true,
            result: {
              exitCode: 0,
              serviceName: "narin.service",
              activeState: "active",
              subState: "running",
              result: "success",
              mainPid: 43,
              currentSha256: null,
              output: "active"
            }
          };
        }
      });
      assert.throws(() => fs.fstatSync(fd), /EBADF/);
      await fdClient.status("narin.service");
      assert.equal(fdSeenToken, "fd-secret-token");

      // Verify NARIN_OPS_TOKEN_ONCE_FILE reads and unlinks immediately, rejects symlinks, and enforces NARIN_REQUIRE_ONESHOT_OPS_TOKEN=1.
      const oncePath = path.join(tmpDir, "ops_ipc_token.once");
      fs.writeFileSync(oncePath, "once-secret-token\n", { encoding: "utf8", mode: 0o600 });
      let onceSeenToken = "";
      const onceClient = createOpsShimClient({
        env: { NARIN_OPS_TOKEN_ONCE_FILE: oncePath, NARIN_REQUIRE_ONESHOT_OPS_TOKEN: "1" },
        allowlistedServices: ["narin.service"],
        async transport(req) {
          onceSeenToken = req.token;
          return {
            ok: true,
            result: {
              exitCode: 0,
              serviceName: "narin.service",
              activeState: "active",
              subState: "running",
              result: "success",
              mainPid: 44,
              currentSha256: null,
              output: "active"
            }
          };
        }
      });
      assert.equal(fs.existsSync(oncePath), false);
      await onceClient.status("narin.service");
      assert.equal(onceSeenToken, "once-secret-token");

      const badOneShotClient = createOpsShimClient({
        env: {
          NARIN_REQUIRE_ONESHOT_OPS_TOKEN: "1",
          CREDENTIALS_DIRECTORY: tmpDir
        },
        allowlistedServices: ["narin.service"]
      });
      await assert.rejects(() => badOneShotClient.status("narin.service"), SecurityError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies strict semver patch increment only (rejecting minor/major/prerelease/metadata)", async () => {
    const { isStrictSemverPatchIncrement } = await import("./ops-shim.ts");
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "1.2.4"), true);
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "1.2.10"), true);
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "1.2.3"), false);
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "1.3.0"), false);
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "2.0.0"), false);
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "1.2.4-rc.1"), false);
    assert.equal(isStrictSemverPatchIncrement("1.2.3", "1.2.4+build.1"), false);
  });

  it("contains zero sudo -n, shell: true, docker.sock, or Config.Env references in ops-shim.ts", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "ops-shim.ts"), "utf8");
    assert.equal(/\bsudo\b/.test(source), false);
    assert.equal(/shell\s*:\s*true/.test(source), false);
    assert.equal(/docker\.sock/.test(source), false);
    assert.equal(/Config\.Env/.test(source), false);
  });

  it("throws synchronously from createOpsShimClient when NARIN_OPS_TOKEN_ONCE_FILE fails and assembles chunked IPC frames in one pass", async () => {
    assert.throws(
      () =>
        createOpsShimClient({
          env: {
            NARIN_OPS_TOKEN_ONCE_FILE: path.join(os.tmpdir(), `nonexistent-once-${crypto.randomUUID()}`),
            NARIN_REQUIRE_ONESHOT_OPS_TOKEN: "1"
          },
          allowlistedServices: ["narin.service"]
        }),
      SecurityError
    );

    const { EventEmitter } = await import("node:events");
    const fakeSock = new EventEmitter() as unknown as net.Socket;
    (fakeSock as unknown as { destroyed: boolean; destroy: () => void }).destroyed = false;
    (fakeSock as unknown as { destroy: () => void }).destroy = () => {
      (fakeSock as unknown as { destroyed: boolean }).destroyed = true;
    };

    const framePromise = readOpsIpcFrame(fakeSock, 2_000, 1024);
    const fullFrame = encodeOpsIpcFrame({ ok: true, value: "chunked" }, 1024);
    // Split across header (2 bytes + 2 bytes) and tiny 3-byte payload chunks
    fakeSock.emit("data", fullFrame.subarray(0, 2));
    fakeSock.emit("data", fullFrame.subarray(2, 4));
    for (let pos = 4; pos < fullFrame.length; pos += 3) {
      fakeSock.emit("data", fullFrame.subarray(pos, Math.min(fullFrame.length, pos + 3)));
    }
    const decoded = await framePromise;
    assert.deepEqual(decoded, { ok: true, value: "chunked" });
  });
});
