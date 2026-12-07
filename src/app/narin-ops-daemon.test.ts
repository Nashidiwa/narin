import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import {
  PathTraversalError,
  SecurityError,
  ValidationError,
  VetoError
} from "../shared/index.ts";
import { createOpsShimClient } from "../slices/06-channels-scheduler-hardening/ops-shim.ts";
import {
  NarinOpsAllowlistSchema,
  assertSafeAppId,
  atomicSymlinkSwap,
  createNarinOpsDaemon,
  promoteReleaseAtomic,
  runDeterministicHealthProbe,
  type OpsExecResult,
  type OpsFs
} from "./narin-ops-daemon.ts";

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const SHA_3 = "3".repeat(64);

type MockFsState = {
  dirs: Set<string>;
  symlinks: Map<string, string>;
  files: Map<string, { content: string; uid: number; mode: number }>;
};

function normalizeMockPath(p: string): string {
  return path.normalize(p);
}

function createMockOpsFs(initial?: Partial<MockFsState>): { fsOps: OpsFs; state: MockFsState } {
  const state: MockFsState = {
    dirs: new Set((initial?.dirs ? [...initial.dirs] : []).map(normalizeMockPath)),
    symlinks: new Map([...(initial?.symlinks?.entries() ?? [])].map(([k, v]) => [normalizeMockPath(k), normalizeMockPath(v)])),
    files: new Map([...(initial?.files?.entries() ?? [])].map(([k, v]) => [normalizeMockPath(k), v]))
  };

  const resolveReal = (targetPath: string): string => {
    const norm = normalizeMockPath(targetPath);
    if (state.symlinks.has(norm)) {
      return state.symlinks.get(norm)!;
    }
    if (state.dirs.has(norm) || state.files.has(norm)) {
      return norm;
    }
    throw Object.assign(new Error(`ENOENT: ${norm}`), { code: "ENOENT" });
  };

  const fsOps: OpsFs = {
    existsSync(targetPath) {
      const norm = normalizeMockPath(targetPath);
      return state.symlinks.has(norm) || state.dirs.has(norm) || state.files.has(norm);
    },
    readFileSync(targetPath) {
      const norm = normalizeMockPath(targetPath);
      const entry = state.files.get(norm);
      if (!entry) {
        throw Object.assign(new Error(`ENOENT: ${norm}`), { code: "ENOENT" });
      }
      return entry.content;
    },
    lstatSync(targetPath) {
      const norm = normalizeMockPath(targetPath);
      if (state.symlinks.has(norm)) {
        return { isSymbolicLink: () => true, isDirectory: () => false, uid: 0, mode: 0o120777 };
      }
      const file = state.files.get(norm);
      if (file) {
        return { isSymbolicLink: () => false, isDirectory: () => false, uid: file.uid, mode: file.mode };
      }
      if (state.dirs.has(norm)) {
        return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
      }
      throw Object.assign(new Error(`ENOENT: ${norm}`), { code: "ENOENT" });
    },
    statSync(targetPath) {
      const real = resolveReal(targetPath);
      return { isDirectory: () => state.dirs.has(real) };
    },
    realpathSync(targetPath) {
      return resolveReal(targetPath);
    },
    symlinkSync(target, linkPath) {
      state.symlinks.set(normalizeMockPath(linkPath), normalizeMockPath(target));
    },
    renameSync(oldPath, newPath) {
      const oldNorm = normalizeMockPath(oldPath);
      const newNorm = normalizeMockPath(newPath);
      const target = state.symlinks.get(oldNorm);
      if (target === undefined) {
        throw Object.assign(new Error(`ENOENT: ${oldNorm}`), { code: "ENOENT" });
      }
      state.symlinks.delete(oldNorm);
      state.symlinks.set(newNorm, target);
    },
    unlinkSync(targetPath) {
      const norm = normalizeMockPath(targetPath);
      state.symlinks.delete(norm);
      state.files.delete(norm);
    }
  };

  return { fsOps, state };
}

function makeTestSocketPath(): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\narin-ops-daemon-test-${crypto.randomUUID()}`;
  }
  return `/tmp/narin-ops-daemon-test-${crypto.randomUUID()}.sock`;
}

describe("app/narin-ops-daemon", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    mock.restoreAll();
    for (const fn of cleanups.splice(0)) {
      await fn();
    }
  });

  it("validates app_id strictly via assertSafeAppId and rejects self-units/injection/.service", () => {
    const managed = new Set(["demo-app", "worker_1"]);
    assert.equal(assertSafeAppId("demo-app", managed), "demo-app");
    assert.equal(assertSafeAppId("worker_1", managed), "worker_1");

    for (const bad of ["demo-app.service", "demo-app\n", "demo-app\r", "demo\0app", "-demo", "BAD"]) {
      assert.throws(() => assertSafeAppId(bad, managed), ValidationError);
    }
    for (const veto of ["narin", "narin-ops", "narin-ops.socket", "unlisted-app"]) {
      assert.throws(() => assertSafeAppId(veto, new Set(["narin", "narin-ops", "demo-app"])), VetoError);
    }
  });

  it("validates root-owned allowlist.json permissions and rejects symlinks/non-root/writable files", () => {
    const allowlistJson = JSON.stringify({
      readOnlyServices: ["narin.service", "demo-app.service"],
      managedApps: ["demo-app"]
    });

    const nonRoot = createMockOpsFs({
      files: new Map([["/etc/narin-ops/allowlist.json", { content: allowlistJson, uid: 1000, mode: 0o100644 }]])
    });
    assert.throws(
      () =>
        createNarinOpsDaemon({
          allowlistPath: "/etc/narin-ops/allowlist.json",
          requireRootOwnedAllowlist: true,
          fsOps: nonRoot.fsOps,
          token: "tok"
        }),
      SecurityError
    );

    const worldWritable = createMockOpsFs({
      files: new Map([["/etc/narin-ops/allowlist.json", { content: allowlistJson, uid: 0, mode: 0o100666 }]])
    });
    assert.throws(
      () =>
        createNarinOpsDaemon({
          allowlistPath: "/etc/narin-ops/allowlist.json",
          requireRootOwnedAllowlist: true,
          fsOps: worldWritable.fsOps,
          token: "tok"
        }),
      SecurityError
    );

    const symlinked = createMockOpsFs({
      symlinks: new Map([["/etc/narin-ops/allowlist.json", "/tmp/evil.json"]])
    });
    assert.throws(
      () =>
        createNarinOpsDaemon({
          allowlistPath: "/etc/narin-ops/allowlist.json",
          requireRootOwnedAllowlist: true,
          fsOps: symlinked.fsOps,
          token: "tok"
        }),
      SecurityError
    );

    const valid = createMockOpsFs({
      files: new Map([["/etc/narin-ops/allowlist.json", { content: allowlistJson, uid: 0, mode: 0o100644 }]])
    });
    const daemon = createNarinOpsDaemon({
      allowlistPath: "/etc/narin-ops/allowlist.json",
      requireRootOwnedAllowlist: true,
      fsOps: valid.fsOps,
      token: "tok"
    });
    assert.ok(daemon);
  });

  it("performs atomicSymlinkSwap and cleans up temp symlink on rename failure", () => {
    const { fsOps, state } = createMockOpsFs({
      dirs: new Set(["/opt/apps/demo-app/releases/" + SHA_1])
    });
    atomicSymlinkSwap(`/opt/apps/demo-app/releases/${SHA_1}`, "/opt/apps/demo-app/current", fsOps);
    assert.equal(
      state.symlinks.get(normalizeMockPath("/opt/apps/demo-app/current")),
      normalizeMockPath(`/opt/apps/demo-app/releases/${SHA_1}`)
    );

    const failingFs: OpsFs = {
      ...fsOps,
      renameSync() {
        throw new Error("EXDEV simulated");
      }
    };
    assert.throws(
      () => atomicSymlinkSwap(`/opt/apps/demo-app/releases/${SHA_1}`, "/opt/apps/demo-app/current", failingFs),
      /EXDEV simulated/
    );
    const leftoverNext = [...state.symlinks.keys()].filter((k) => k.includes(".next."));
    assert.equal(leftoverNext.length, 0);
  });

  it("enforces realpathSync release containment and handles PROMOTED, ROLLED_BACK, and FAILED outcomes", async () => {
    const releasesDir = "/opt/apps/demo-app/releases";
    const r1 = `${releasesDir}/${SHA_1}`;
    const r2 = `${releasesDir}/${SHA_2}`;
    const rEscape = `${releasesDir}/${SHA_3}`;
    const currentLink = "/opt/apps/demo-app/current";
    const previousLink = "/opt/apps/demo-app/previous";

    const { fsOps, state } = createMockOpsFs({
      dirs: new Set([releasesDir, r1, r2, "/etc/secrets"]),
      symlinks: new Map([
        [currentLink, r1],
        [rEscape, "/etc/secrets"]
      ])
    });

    const systemctlCalls: string[][] = [];
    const execFile = async (_file: string, args: readonly string[]): Promise<OpsExecResult> => {
      systemctlCalls.push([...args]);
      return { stdout: "", stderr: "" };
    };

    // 1. Symlink escape outside releasesRoot throws PathTraversalError
    await assert.rejects(
      () =>
        promoteReleaseAtomic("/opt/apps", "demo-app", SHA_3, new Set(["demo-app"]), {
          fsOps,
          execFile,
          probeSeconds: 1,
          healthProbe: async () => ({ healthy: true, detail: "ok" })
        }),
      PathTraversalError
    );

    // 2. Pre-swap failure returns FAILED with swapped: false without touching live current
    const preFail = await promoteReleaseAtomic("/opt/apps", "demo-app", SHA_2, new Set(["demo-app"]), {
      fsOps,
      execFile,
      probeSeconds: 1,
      preSwapCheck: async () => ({ ok: false, detail: "artifact signature missing" }),
      healthProbe: async () => ({ healthy: true, detail: "ok" })
    });
    assert.equal(preFail.outcome, "FAILED");
    assert.equal(preFail.swapped, false);
    assert.equal(preFail.activeSha256, SHA_1);
    assert.equal(state.symlinks.get(normalizeMockPath(currentLink)), normalizeMockPath(r1));

    // 3. Health probe failure after swap triggers instant auto-rollback to r1
    systemctlCalls.length = 0;
    const rolledBack = await promoteReleaseAtomic("/opt/apps", "demo-app", SHA_2, new Set(["demo-app"]), {
      fsOps,
      execFile,
      probeSeconds: 1,
      healthProbe: async () => ({ healthy: false, detail: "HTTP 503" })
    });
    assert.equal(rolledBack.outcome, "ROLLED_BACK");
    assert.equal(rolledBack.swapped, true);
    assert.equal(rolledBack.exitCode, 1);
    assert.equal(rolledBack.activeSha256, SHA_1);
    assert.equal(state.symlinks.get(normalizeMockPath(currentLink)), normalizeMockPath(r1));
    assert.equal(systemctlCalls.length, 2);

    // 4. Healthy promotion swaps current -> r2, preserves previous -> r1
    systemctlCalls.length = 0;
    const promoted = await promoteReleaseAtomic("/opt/apps", "demo-app", SHA_2, new Set(["demo-app"]), {
      fsOps,
      execFile,
      probeSeconds: 30,
      healthProbe: async () => ({ healthy: true, detail: "HTTP 200" })
    });
    assert.equal(promoted.outcome, "PROMOTED");
    assert.equal(promoted.swapped, true);
    assert.equal(promoted.exitCode, 0);
    assert.equal(promoted.activeSha256, SHA_2);
    assert.equal(state.symlinks.get(normalizeMockPath(currentLink)), normalizeMockPath(r2));
    assert.equal(state.symlinks.get(normalizeMockPath(previousLink)), normalizeMockPath(r1));

    // 5. Re-promoting same SHA_2 preserves previous -> r1 (only updates previous when currentReal !== target)
    await promoteReleaseAtomic("/opt/apps", "demo-app", SHA_2, new Set(["demo-app"]), {
      fsOps,
      execFile,
      probeSeconds: 1,
      healthProbe: async () => ({ healthy: true, detail: "HTTP 200" })
    });
    assert.equal(state.symlinks.get(normalizeMockPath(previousLink)), normalizeMockPath(r1));
  });

  it("serializes concurrent promote-prod calls per appId via async mutex", async () => {
    const releasesDir = "/opt/apps/demo-app/releases";
    const { fsOps } = createMockOpsFs({
      dirs: new Set([releasesDir, `${releasesDir}/${SHA_1}`, `${releasesDir}/${SHA_2}`])
    });

    const timeline: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    const daemon = createNarinOpsDaemon({
      token: "mutex-token",
      requireRootOwnedAllowlist: false,
      allowlist: {
        readOnlyServices: ["narin.service", "demo-app.service"],
        managedApps: ["demo-app"]
      },
      releasesRoot: "/opt/apps",
      fsOps,
      execFile: async () => ({ stdout: "", stderr: "" }),
      healthProbe: async (ctx) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        timeline.push(`start:${ctx.artifactSha256.slice(0, 4)}`);
        await new Promise((r) => setTimeout(r, 25));
        timeline.push(`end:${ctx.artifactSha256.slice(0, 4)}`);
        activeCount -= 1;
        return { healthy: true, detail: "ok" };
      }
    });

    const [p1, p2] = await Promise.all([
      daemon.handleRequest({
        token: "mutex-token",
        subcommand: "promote-prod",
        appId: "demo-app",
        artifactSha256: SHA_1,
        probeSeconds: 1
      }),
      daemon.handleRequest({
        token: "mutex-token",
        subcommand: "promote-prod",
        appId: "demo-app",
        artifactSha256: SHA_2,
        probeSeconds: 1
      })
    ]);

    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(timeline, ["start:1111", "end:1111", "start:2222", "end:2222"]);
  });

  it("serves all 6 allowlisted commands over Win32 named pipe / socket with timingSafeEqual auth and secret redaction", async () => {
    const socketPath = makeTestSocketPath();
    const releasesDir = "/opt/apps/demo-app/releases";
    const r1 = `${releasesDir}/${SHA_1}`;
    const r2 = `${releasesDir}/${SHA_2}`;
    const currentLink = "/opt/apps/demo-app/current";
    const { fsOps, state } = createMockOpsFs({
      dirs: new Set([releasesDir, r1, r2]),
      symlinks: new Map([[currentLink, r1]])
    });

    const daemon = createNarinOpsDaemon({
      socketPath,
      token: "super-secret-ipc-token",
      requireRootOwnedAllowlist: false,
      allowlist: {
        readOnlyServices: ["narin.service", "demo-app.service"],
        managedApps: ["demo-app"]
      },
      releasesRoot: "/opt/apps",
      idleTimeoutMs: 60_000,
      fsOps,
      execFile: async (file, args) => {
        if (file.endsWith("systemctl") && args[0] === "show") {
          return { stdout: "active\nrunning\nsuccess\n4242\n", stderr: "" };
        }
        if (file.endsWith("journalctl")) {
          return {
            stdout: "2026-12-02T17:00:00Z demo-app[1]: Authorization: Bearer super-secret-jwt-value\n",
            stderr: ""
          };
        }
        return { stdout: "reloaded", stderr: "" };
      },
      stagingSmoke: async () => ({ passed: true, output: "smoke ok" }),
      healthProbe: async () => ({ healthy: true, detail: "HTTP 200" })
    });

    await daemon.start();
    cleanups.push(() => daemon.stop());

    const badClient = createOpsShimClient({
      socketPath,
      token: "wrong-token",
      allowlistedServices: ["narin.service", "demo-app.service"],
      managedApps: ["demo-app"]
    });
    await assert.rejects(() => badClient.status("narin.service"), SecurityError);

    const client = createOpsShimClient({
      socketPath,
      token: "super-secret-ipc-token",
      allowlistedServices: ["narin.service", "demo-app.service"],
      managedApps: ["demo-app"]
    });

    const statusRes = await client.status("demo-app.service");
    assert.equal(statusRes.activeState, "active");
    assert.equal(statusRes.mainPid, 4242);
    assert.equal(statusRes.currentSha256, SHA_1);

    const logsRes = await client.readLogs("demo-app.service", 5);
    assert.equal(logsRes.lines.length, 1);
    assert.equal(logsRes.lines[0]!.includes("super-secret-jwt-value"), false);
    assert.equal(logsRes.lines[0]!.includes("[REDACTED]"), true);

    const restartRes = await client.restartService("demo-app");
    assert.equal(restartRes.exitCode, 0);

    const stageRes = await client.stageDeploy("demo-app", SHA_2);
    assert.equal(stageRes.smokePassed, true);
    assert.equal(state.symlinks.get(normalizeMockPath("/opt/apps/demo-app/staging_current")), normalizeMockPath(r2));

    const promoteRes = await client.promoteProd("demo-app", SHA_2, 5);
    assert.equal(promoteRes.outcome, "PROMOTED");
    assert.equal(promoteRes.activeSha256, SHA_2);

    const rollbackRes = await client.rollbackProd("demo-app");
    assert.equal(rollbackRes.activeSha256, SHA_1);
    assert.equal(state.symlinks.get(normalizeMockPath(currentLink)), normalizeMockPath(r1));
  });

  it("adopts systemd LISTEN_FDS=1 (fd 3) and triggers idle-exit after timeout", async () => {
    const listenCalls: unknown[] = [];
    mock.method(net.Server.prototype, "listen", function (this: net.Server, arg: unknown, cb?: () => void) {
      listenCalls.push(arg);
      if (typeof cb === "function") {
        queueMicrotask(cb);
      }
      return this;
    });
    mock.method(net.Server.prototype, "close", function (this: net.Server, cb?: () => void) {
      if (typeof cb === "function") {
        queueMicrotask(cb);
      }
      return this;
    });

    let idleExited = false;
    const daemon = createNarinOpsDaemon({
      env: { LISTEN_FDS: "1" },
      token: "fd3-token",
      requireRootOwnedAllowlist: false,
      allowlist: {
        readOnlyServices: ["narin.service"],
        managedApps: []
      },
      idleTimeoutMs: 30,
      onIdleExit: () => {
        idleExited = true;
      }
    });

    await daemon.start();
    assert.deepEqual(listenCalls, [{ fd: 3 }]);
    assert.equal(daemon.listeningFd, 3);

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(idleExited, true);
    await daemon.stop();
  });

  it("runs deterministic HTTP and TCP health probes across retry/deadline windows", async () => {
    let httpResponses = [503, 200];
    mock.method(http, "request", (_url: unknown, _opts: unknown, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & { statusCode?: number; resume: () => void };
        res.statusCode = httpResponses.shift() ?? 503;
        res.resume = () => {};
        queueMicrotask(() => cb(res));
      };
      return req;
    });

    let virtualNow = 1_000;
    const okProbe = await runDeterministicHealthProbe(
      {
        appId: "demo-app",
        artifactSha256: SHA_1,
        probeSeconds: 30,
        config: { url: "http://127.0.0.1:3000/health" }
      },
      async (ms) => {
        virtualNow += ms;
      },
      () => virtualNow
    );
    assert.equal(okProbe.healthy, true);
    assert.equal(okProbe.detail, "HTTP 200");

    httpResponses = [503, 503, 503];
    virtualNow = 10_000;
    const failProbe = await runDeterministicHealthProbe(
      {
        appId: "demo-app",
        artifactSha256: SHA_1,
        probeSeconds: 2,
        config: { url: "http://127.0.0.1:3000/health" }
      },
      async (ms) => {
        virtualNow += ms;
      },
      () => virtualNow
    );
    assert.equal(failProbe.healthy, false);
    assert.equal(failProbe.detail, "HTTP 503");

    let tcpConnectSucceeds = true;
    mock.method(net, "createConnection", () => {
      const sock = new EventEmitter() as EventEmitter & { destroy: () => void };
      sock.destroy = () => {};
      queueMicrotask(() => {
        if (tcpConnectSucceeds) {
          sock.emit("connect");
        } else {
          sock.emit("error", new Error("ECONNREFUSED"));
        }
      });
      return sock;
    });

    virtualNow = 20_000;
    const tcpOk = await runDeterministicHealthProbe(
      {
        appId: "demo-app",
        artifactSha256: SHA_1,
        probeSeconds: 5,
        config: { tcpHost: "127.0.0.1", tcpPort: 3000 }
      },
      async (ms) => {
        virtualNow += ms;
      },
      () => virtualNow
    );
    assert.equal(tcpOk.healthy, true);

    tcpConnectSucceeds = false;
    virtualNow = 30_000;
    const tcpFail = await runDeterministicHealthProbe(
      {
        appId: "demo-app",
        artifactSha256: SHA_1,
        probeSeconds: 1,
        config: { tcpHost: "127.0.0.1", tcpPort: 3000 }
      },
      async (ms) => {
        virtualNow += ms;
      },
      () => virtualNow
    );
    assert.equal(tcpFail.healthy, false);
    assert.match(tcpFail.detail, /ECONNREFUSED/);
  });

  it("validates deploy/narin-ops-allowlist.example.json and systemd/nftables hardening directives", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const allowlistRaw = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "deploy", "narin-ops-allowlist.example.json"), "utf8")
    );
    const parsed = NarinOpsAllowlistSchema.safeParse(allowlistRaw);
    assert.equal(parsed.success, true);

    const narinService = fs.readFileSync(path.join(repoRoot, "deploy", "narin.service"), "utf8");
    assert.match(narinService, /Environment=NODE_OPTIONS=--max-old-space-size=128\b/);
    assert.equal(/NODE_OPTIONS=.*--optimize-for-size/.test(narinService), false);
    assert.match(narinService, /Environment=LD_PRELOAD=\/opt\/narin\/deploy\/libnarin_nondumpable\.so/);
    assert.match(narinService, /Environment=NARIN_REQUIRE_NONDUMPABLE=1/);
    assert.match(narinService, /ExecStart=\/usr\/bin\/node --max-old-space-size=128 --optimize-for-size/);
    assert.match(narinService, /SupplementaryGroups=narin-ops/);
    assert.equal(/LoadCredential=ops_ipc_token/.test(narinService), false);
    assert.match(narinService, /RuntimeDirectory=narin/);
    assert.match(narinService, /Environment=NARIN_OPS_TOKEN_ONCE_FILE=\/run\/narin\/ops_ipc_token\.once/);
    assert.match(narinService, /Environment=NARIN_REQUIRE_ONESHOT_OPS_TOKEN=1/);
    assert.match(narinService, /LimitCORE=0/);
    assert.match(narinService, /ProtectProc=invisible/);
    assert.match(narinService, /ProcSubset=pid/);
    assert.match(narinService, /SystemCallFilter=~@debug/);
    assert.match(narinService, /MemoryMax=256M/);

    const nondumpableSrc = fs.readFileSync(path.join(repoRoot, "deploy", "narin_nondumpable.c"), "utf8");
    assert.match(nondumpableSrc, /prctl\(PR_SET_DUMPABLE,\s*0/);

    const opsService = fs.readFileSync(path.join(repoRoot, "deploy", "narin-ops.service"), "utf8");
    assert.match(opsService, /MemoryMax=64M/);
    assert.match(opsService, /LoadCredential=ops_ipc_token/);
    assert.match(opsService, /Environment=LD_PRELOAD=\/opt\/narin\/deploy\/libnarin_nondumpable\.so/);
    assert.match(opsService, /LimitCORE=0/);
    assert.match(opsService, /PrivateDevices=yes/);
    assert.match(opsService, /ProtectClock=yes/);
    assert.match(opsService, /LockPersonality=yes/);
    assert.match(opsService, /SystemCallFilter=~@debug/);
    assert.match(opsService, /TimeoutStopSec=45s/);

    const opsSocket = fs.readFileSync(path.join(repoRoot, "deploy", "narin-ops.socket"), "utf8");
    assert.match(opsSocket, /ListenStream=\/run\/narin-ops\/ops\.sock/);
    assert.match(opsSocket, /SocketGroup=narin-ops/);
    assert.match(opsSocket, /SocketMode=0660/);

    const nft = fs.readFileSync(path.join(repoRoot, "deploy", "nftables.conf"), "utf8");
    assert.match(nft, /flush table inet narin_egress/);
    assert.match(nft, /ct state established,related accept/);
    assert.match(nft, /ct state invalid drop/);
    assert.match(nft, /169\.254\.0\.0\/16 drop/);
    assert.match(nft, /ip6 daddr fd00:ec2::254 drop/);
    assert.match(nft, /ip6 daddr ::ffff:0:0\/96 drop/);
    assert.match(nft, /socket cgroupv2 level 2 "narin\.slice\/narin-workloads\.slice"/);
  });

  it("handles oversized responses (> 1 MiB) and abrupt client disconnects without crashing", async () => {
    const socketPath = makeTestSocketPath();
    const { fsOps } = createMockOpsFs({});

    const daemon = createNarinOpsDaemon({
      socketPath,
      token: "resilience-token",
      requireRootOwnedAllowlist: false,
      allowlist: { readOnlyServices: ["demo-app.service"], managedApps: ["demo-app"] },
      idleTimeoutMs: 60_000,
      fsOps,
      execFile: async (file) => {
        if (file.endsWith("journalctl")) {
          // Oversized logs line (> 1 MiB) triggers RESPONSE_TOO_LARGE fallback instead of crashing daemon.
          return { stdout: "X".repeat(1_200_000), stderr: "" };
        }
        return { stdout: "active\nrunning\nsuccess\n101\n", stderr: "" };
      }
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Abrupt client disconnect mid-write does not crash daemon.
    await new Promise<void>((resolve) => {
      const rawSock = net.createConnection({ path: socketPath }, () => {
        rawSock.write(Buffer.from([0, 0, 0, 10, 123]));
        rawSock.destroy();
        setTimeout(resolve, 25);
      });
    });

    // 2. Oversized logs response returns clean RESPONSE_TOO_LARGE IPC error and keeps daemon healthy.
    const client = createOpsShimClient({
      socketPath,
      token: "resilience-token",
      allowlistedServices: ["demo-app.service"],
      managedApps: ["demo-app"]
    });
    await assert.rejects(() => client.readLogs("demo-app.service", 10), /1 MiB frame limit|RESPONSE_TOO_LARGE/);
    const status = await client.status("demo-app.service");
    assert.equal(status.activeState, "active");
  });

  it("serializes stage-deploy via appId mutex, falls back to systemctl is-active when no HTTP/TCP probe exists, and marks outcome FAILED when rollback has no prior", async () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const releasesRoot = "/srv/narin-apps";
    const { fsOps } = createMockOpsFs({
      dirs: new Set([
        `${releasesRoot}/demo-app/releases`,
        `${releasesRoot}/demo-app/releases/${shaA}`,
        `${releasesRoot}/demo-app/releases/${shaB}`
      ])
    });

    // 1. stage-deploy uses per-appId mutex (second request waits until first finishes).
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let stageCalls = 0;
    const daemon = createNarinOpsDaemon({
      socketPath: makeTestSocketPath(),
      token: "stage-mutex-token",
      requireRootOwnedAllowlist: false,
      allowlist: { readOnlyServices: ["demo-app.service"], managedApps: ["demo-app"] },
      releasesRoot,
      fsOps,
      stagingSmoke: async ({ artifactSha256 }) => {
        stageCalls += 1;
        events.push(`start:${artifactSha256.slice(0, 4)}`);
        if (stageCalls === 1) {
          await firstGate;
        }
        events.push(`end:${artifactSha256.slice(0, 4)}`);
        return { passed: true, output: "ok" };
      }
    });

    const p1 = daemon.handleRequest({
      token: "stage-mutex-token",
      subcommand: "stage-deploy",
      appId: "demo-app",
      artifactSha256: shaA
    });
    const p2 = daemon.handleRequest({
      token: "stage-mutex-token",
      subcommand: "stage-deploy",
      appId: "demo-app",
      artifactSha256: shaB
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(events, ["start:aaaa"]);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok && r2.ok, true);
    assert.deepEqual(events, ["start:aaaa", "end:aaaa", "start:bbbb", "end:bbbb"]);

    // 2. promoteReleaseAtomic checks systemctl is-active when no HTTP/TCP probe is configured,
    // and reports outcome='FAILED' when rollback fails or no prior release exists.
    const noPriorRes = await promoteReleaseAtomic(releasesRoot, "demo-app", shaA, new Set(["demo-app"]), {
      fsOps,
      probeSeconds: 1,
      execFile: async (_file, args) => {
        if (args[0] === "is-active") {
          return { stdout: "inactive\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      }
    });
    assert.equal(noPriorRes.exitCode, 1);
    assert.equal(noPriorRes.outcome, "FAILED");
    assert.match(noPriorRes.output, /is-active returned inactive/);
  });

  it("rolls back on thrown healthProbe, polls systemd is-active across probeSeconds, verifies stage-deploy semver patch, and drains active promote on stop()", async () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const releasesRoot = "/srv/narin-apps";
    const rA = `${releasesRoot}/demo-app/releases/${shaA}`;
    const rB = `${releasesRoot}/demo-app/releases/${shaB}`;
    const currentLink = `${releasesRoot}/demo-app/current`;
    const previousLink = `${releasesRoot}/demo-app/previous`;

    const { fsOps, state } = createMockOpsFs({
      dirs: new Set([`${releasesRoot}/demo-app/releases`, rA, rB]),
      files: new Map([
        [`${rA}/release.json`, { content: JSON.stringify({ version: "1.2.3" }), uid: 0, mode: 0o644 }],
        [`${rB}/release.json`, { content: JSON.stringify({ version: "1.2.4" }), uid: 0, mode: 0o644 }]
      ]),
      symlinks: new Map([[currentLink, rA]])
    });

    // 1. M1: thrown healthProbe after symlink swap triggers rollbackToPrior.
    const thrownRes = await promoteReleaseAtomic(releasesRoot, "demo-app", shaB, new Set(["demo-app"]), {
      fsOps,
      probeSeconds: 5,
      execFile: async () => ({ stdout: "", stderr: "" }),
      healthProbe: async () => {
        throw new Error("probe socket blew up");
      }
    });
    assert.equal(thrownRes.exitCode, 1);
    assert.equal(thrownRes.swapped, true);
    assert.equal(thrownRes.outcome, "ROLLED_BACK");
    assert.equal(thrownRes.activeSha256, shaA);
    assert.equal(state.symlinks.get(normalizeMockPath(currentLink)), normalizeMockPath(rA));

    // 2. M2: fallback systemd is-active survives transient activating and catches post-start crash.
    const activatingStates = ["activating", "active", "active"];
    let vNow = 1_000;
    const okSystemdProbe = await runDeterministicHealthProbe(
      {
        appId: "demo-app",
        artifactSha256: shaB,
        probeSeconds: 2,
        systemctlBin: "/usr/bin/systemctl",
        execFile: async () => ({ stdout: `${activatingStates.shift() ?? "active"}\n`, stderr: "" })
      },
      async (ms) => {
        vNow += ms;
      },
      () => vNow
    );
    assert.equal(okSystemdProbe.healthy, true);

    const crashStates = ["active", "failed"];
    vNow = 5_000;
    const crashedSystemdProbe = await runDeterministicHealthProbe(
      {
        appId: "demo-app",
        artifactSha256: shaB,
        probeSeconds: 2,
        systemctlBin: "/usr/bin/systemctl",
        execFile: async () => ({ stdout: `${crashStates.shift() ?? "failed"}\n`, stderr: "" })
      },
      async (ms) => {
        vNow += ms;
      },
      () => vNow
    );
    assert.equal(crashedSystemdProbe.healthy, false);
    assert.match(crashedSystemdProbe.detail, /failed/);

    // 3. M3: stage-deploy inspects release.json versions and sets verifiedPatchRelease.
    // 4. H6: daemon.stop() drains active promote-prod probe + auto-rollback before closing.
    const socketPath = makeTestSocketPath();
    let probeStartedResolve!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      probeStartedResolve = resolve;
    });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });

    const daemon = createNarinOpsDaemon({
      socketPath,
      token: "drain-token",
      requireRootOwnedAllowlist: false,
      allowlist: { readOnlyServices: ["demo-app.service"], managedApps: ["demo-app"] },
      releasesRoot,
      idleTimeoutMs: 60_000,
      fsOps,
      execFile: async () => ({ stdout: "", stderr: "" }),
      stagingSmoke: async () => ({ passed: true, output: "ok" }),
      healthProbe: async () => {
        probeStartedResolve();
        await probeGate;
        return { healthy: false, detail: "post-swap check failed" };
      }
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const client = createOpsShimClient({
      socketPath,
      token: "drain-token",
      allowlistedServices: ["demo-app.service"],
      managedApps: ["demo-app"]
    });
    const stageRes = await client.stageDeploy("demo-app", shaB);
    assert.equal(stageRes.activeVersion, "1.2.3");
    assert.equal(stageRes.candidateVersion, "1.2.4");
    assert.equal(stageRes.verifiedPatchRelease, true);

    const promotePromise = client.promoteProd("demo-app", shaB, 5);
    await probeStarted;

    let stopCompleted = false;
    const stopPromise = daemon.stop().then(() => {
      stopCompleted = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopCompleted, false);

    releaseProbe();
    const [promoteRes] = await Promise.all([promotePromise, stopPromise]);
    assert.equal(stopCompleted, true);
    assert.equal(promoteRes.swapped, true);
    assert.equal(promoteRes.outcome, "ROLLED_BACK");
    assert.equal(state.symlinks.get(normalizeMockPath(currentLink)), normalizeMockPath(rA));
    assert.equal(state.symlinks.get(normalizeMockPath(previousLink)), normalizeMockPath(rA));
  });

  it("ignores stale LISTEN_FDS=1 when LISTEN_PID does not match process.pid and binds socketPath", async () => {
    const socketPath = makeTestSocketPath();
    const { fsOps } = createMockOpsFs({});

    const daemon = createNarinOpsDaemon({
      socketPath,
      token: "pid-check-token",
      requireRootOwnedAllowlist: false,
      allowlist: { readOnlyServices: ["demo-app.service"], managedApps: ["demo-app"] },
      releasesRoot: "/srv/narin-apps",
      idleTimeoutMs: 60_000,
      env: {
        LISTEN_FDS: "1",
        LISTEN_PID: String(process.pid + 99_999)
      },
      fsOps,
      execFile: async () => ({ stdout: "active\n", stderr: "" })
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const client = createOpsShimClient({
      socketPath,
      token: "pid-check-token",
      allowlistedServices: ["demo-app.service"],
      managedApps: ["demo-app"]
    });
    const statusRes = await client.status("demo-app.service");
    assert.equal(statusRes.activeState, "active");
  });
});
