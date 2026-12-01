import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { TestClock, type DbSession, type Logger } from "../../shared/index.ts";
import { createCgroupTelemetry } from "./cgroup-telemetry.ts";
import { openDbSession } from "./db.ts";
import { runMigrations } from "./migrations.ts";

describe("01/cgroup-telemetry createCgroupTelemetry", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];

  afterEach(() => {
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("detects cgroup v2 oom_kill deltas, missing CLEAN_SHUTDOWN, heartbeat_liveness, and systemd Result=oom-kill without dmesg", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "state.db");
    const cgroupEventsPath = path.join(dir, "memory.events");
    const clock = new TestClock(1_700_000_000_000);

    const warnLogs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg) {
        warnLogs.push(msg);
      },
      error() {},
      critical() {}
    };

    const session = openDbSession({ dbPath, clock, logger });
    sessions.push(session);
    runMigrations(session, clock);

    fs.writeFileSync(cgroupEventsPath, "low 0\nhigh 0\nmax 3\noom 3\noom_kill 2\n", "utf8");
    fs.writeFileSync(path.join(dir, "heartbeat_liveness"), "1699999990000", "utf8");

    let systemdResult = "signal";
    const telemetry = createCgroupTelemetry({
      cgroupEventsPath,
      stateDir: dir,
      session,
      clock,
      logger,
      systemdResultProvider: () => systemdResult
    });

    const first = telemetry.inspect();
    assert.deepEqual(first, {
      cleanShutdownPresent: false,
      lastHeartbeatMs: 1699999990000,
      currentOom: 3,
      currentOomKill: 2,
      oomDelta: 3,
      oomKillDelta: 2,
      systemdResult: "signal",
      oomDetected: true
    });
    assert.equal(warnLogs.length, 1);

    // Unchanged counters -> zero delta on second boot/check.
    fs.writeFileSync(path.join(dir, "CLEAN_SHUTDOWN"), "1", "utf8");
    systemdResult = "success";
    const second = telemetry.inspect();
    assert.equal(second.cleanShutdownPresent, true);
    assert.equal(second.oomDelta, 0);
    assert.equal(second.oomKillDelta, 0);
    assert.equal(second.oomDetected, false);

    // Host reboot resets cgroup counters below persisted daemon_meta total -> delta equals current.
    fs.writeFileSync(cgroupEventsPath, "oom 1\noom_kill 1\n", "utf8");
    const afterReboot = telemetry.inspect();
    assert.equal(afterReboot.oomDelta, 1);
    assert.equal(afterReboot.oomKillDelta, 1);
    assert.equal(afterReboot.oomDetected, true);

    // Missing paths on win32 / non-systemd host must degrade gracefully.
    const missingTelemetry = createCgroupTelemetry({
      cgroupEventsPath: path.join(dir, "nonexistent.events"),
      stateDir: path.join(dir, "nonexistent-state"),
      session,
      clock,
      systemdResultProvider: () => "oom-kill"
    });
    const missingSummary = missingTelemetry.inspect({ persist: false });
    assert.equal(missingSummary.cleanShutdownPresent, false);
    assert.equal(missingSummary.lastHeartbeatMs, null);
    assert.equal(missingSummary.currentOom, 0);
    assert.equal(missingSummary.systemdResult, "oom-kill");
    assert.equal(missingSummary.oomDetected, true);
  });
});
