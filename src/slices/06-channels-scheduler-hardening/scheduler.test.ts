import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  TaskStatus,
  TestClock,
  type DbSession,
  type HostOpsShimPort
} from "../../shared/index.ts";
import {
  createCgroupTelemetry,
  createEvidenceStore,
  createWalWatchdog,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import { createOutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import { createAuditorService } from "../04-llm-gateway-and-council/index.ts";
import { createQuotaPoolService } from "../05-mcp-hub-and-quota-pool/index.ts";
import { SCHEDULE_JOB_KINDS, createCronScheduler, type CronScheduler } from "./scheduler.ts";

describe("06/scheduler CronScheduler", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const schedulers: CronScheduler[] = [];

  afterEach(() => {
    while (schedulers.length > 0) {
      schedulers.pop()?.stop();
    }
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupTestEnv() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "state.db");
    const stateDir = path.join(dir, "state");
    const evidenceDir = path.join(dir, "evidence");
    const cgroupEventsPath = path.join(dir, "memory.events");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(cgroupEventsPath, "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n", "utf8");

    const clock = new TestClock(1_700_000_000_000);
    const session = openDbSession({ dbPath });
    sessions.push(session);
    runMigrations(session, clock);

    return { dir, dbPath, stateDir, evidenceDir, cgroupEventsPath, clock, session };
  }

  function createHealthyHostOps(): Pick<HostOpsShimPort, "status" | "readLogs"> {
    return {
      async status(serviceName) {
        return {
          exitCode: 0,
          serviceName,
          activeState: "active",
          subState: "running",
          result: "success",
          mainPid: 1234,
          currentSha256: null
        };
      },
      async readLogs() {
        return {
          exitCode: 0,
          lines: ["2026-12-03T00:00:00Z INFO narin healthy"]
        };
      }
    };
  }

  it("seeds UTC schedules in SQLite and cleanly starts/stops croner jobs", () => {
    const { stateDir, clock, session } = setupTestEnv();
    const scheduler = createCronScheduler({
      session,
      stateDir,
      clock
    });
    schedulers.push(scheduler);

    assert.equal(scheduler.isRunning(), false);
    scheduler.start();
    assert.equal(scheduler.isRunning(), true);

    const rows = scheduler.listSchedules();
    assert.equal(rows.length, SCHEDULE_JOB_KINDS.length);
    for (const kind of SCHEDULE_JOB_KINDS) {
      const row = rows.find((r) => r.job_kind === kind);
      assert.ok(row, `Expected schedule row for ${kind}`);
      assert.equal(row.enabled, true);
      assert.ok(row.next_run_at >= clock.nowMs());
    }

    scheduler.stop();
    assert.equal(scheduler.isRunning(), false);
  });

  it("runs 0-token healthy probes without waking AuditorService and wakes AuditorService on probe anomalies", async () => {
    const { stateDir, cgroupEventsPath, clock, session } = setupTestEnv();
    const cgroupTelemetry = createCgroupTelemetry({
      cgroupEventsPath,
      stateDir,
      session,
      clock
    });

    let auditorCalls = 0;
    const auditorService = createAuditorService({
      session,
      clock,
      evaluate: (ctx) => {
        auditorCalls++;
        return {
          severity: "WARN_DEGRADED",
          reason: `Investigated anomaly: ${ctx.summary ?? ""}`,
          conflict_detected: false,
          evidence_paths: []
        };
      }
    });

    let httpHealthy = true;
    let freeBavail = 500;
    let hostOpsHealthy = true;
    const hostOps: Pick<HostOpsShimPort, "status" | "readLogs"> = {
      async status(serviceName) {
        return {
          exitCode: 0,
          serviceName,
          activeState: hostOpsHealthy ? "active" : "failed",
          subState: hostOpsHealthy ? "running" : "failed",
          result: hostOpsHealthy ? "success" : "exit-code",
          mainPid: 42,
          currentSha256: null
        };
      },
      async readLogs() {
        return {
          exitCode: 0,
          lines: hostOpsHealthy
            ? ["INFO heartbeat ok"]
            : ["CRITICAL UnhandledPromiseRejection: worker crashed"]
        };
      }
    };

    const scheduler = createCronScheduler({
      session,
      stateDir,
      cgroupTelemetry,
      hostOps,
      auditorService,
      httpHealthProbe: async () => ({
        ok: httpHealthy,
        statusCode: httpHealthy ? 200 : 503,
        url: "http://127.0.0.1:8443/health"
      }),
      statfsFn: () => ({ bavail: freeBavail, blocks: 1000 }),
      clock
    });
    schedulers.push(scheduler);

    // 1. Healthy probe -> 0 LLM / Auditor calls
    const healthyReport = await scheduler.triggerProbe();
    assert.equal(healthyReport.healthy, true);
    assert.deepEqual(healthyReport.anomalies, []);
    assert.equal(healthyReport.http?.ok, true);
    assert.equal(healthyReport.disk.ok, true);
    assert.equal(healthyReport.hostOps?.ok, true);
    assert.equal(healthyReport.cgroup?.ok, true);
    assert.equal(healthyReport.auditorWoken, false);
    assert.equal(auditorCalls, 0);

    let probeRow = scheduler.listSchedules().find((r) => r.job_kind === "health_probe");
    assert.equal(probeRow?.last_status, "OK");
    assert.equal(probeRow?.last_run_at, clock.nowMs());

    // 2. Anomaly: HTTP 503 + low disk (<10%) + HostOps failure + cgroup oom_kill
    clock.advanceBy(60_000);
    httpHealthy = false;
    freeBavail = 50; // 5%
    hostOpsHealthy = false;
    fs.writeFileSync(cgroupEventsPath, "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\n", "utf8");

    const anomalyReport = await scheduler.triggerProbe();
    assert.equal(anomalyReport.healthy, false);
    assert.equal(anomalyReport.http?.ok, false);
    assert.equal(anomalyReport.disk.ok, false);
    assert.equal(anomalyReport.hostOps?.ok, false);
    assert.equal(anomalyReport.cgroup?.oomDetected, true);
    assert.equal(anomalyReport.anomalies.length, 5);
    assert.equal(anomalyReport.auditorWoken, true);
    assert.equal(auditorCalls, 1);
    assert.ok(anomalyReport.auditorTaskId);
    assert.ok(anomalyReport.auditorExecId);

    probeRow = scheduler.listSchedules().find((r) => r.job_kind === "health_probe");
    assert.equal(probeRow?.last_status, "ANOMALY");
  });

  it("executes periodic liveness_heartbeat, wal_checkpoint, evidence_reaper, quota_wakeup_tick, and reconcile_deadline_sweep", async () => {
    const { dbPath, stateDir, evidenceDir, cgroupEventsPath, clock, session } = setupTestEnv();
    const walWatchdog = createWalWatchdog({ session, dbPath });
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const cgroupTelemetry = createCgroupTelemetry({
      cgroupEventsPath,
      stateDir,
      session,
      clock
    });
    const outbox = createOutboxDispatcher({ session, clock });
    const quotaPool = createQuotaPoolService({ session, clock });

    // Seed expired evidence file (mtime 20 days ago)
    const oldEvidence = path.join(evidenceDir, "old-exec.log");
    fs.writeFileSync(oldEvidence, "expired evidence", "utf8");
    const oldDate = new Date(clock.nowMs() - 20 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldEvidence, oldDate, oldDate);

    // Seed project, account (cooldown expired), two SLEEPING_QUOTA tasks, and one expired RECONCILING task
    const now = clock.nowMs();
    session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO projects (project_id, name, created_at, updated_at) VALUES ('p1', 'Proj 1', ?, ?)`
      ).run(now, now);
      tx.prepare(
        `INSERT INTO accounts (account_id, label, provider, profile_ref, status, cooldown_until, updated_at)
         VALUES ('acc-1', 'Acc 1', 'antigravity', 'prof-1', 'COOLDOWN', ?, ?)`
      ).run(now - 1000, now);

      tx.prepare(
        `INSERT INTO tasks (task_id, project_id, source_channel, dedup_fingerprint, status, priority, payload_json, created_at, updated_at)
         VALUES ('sleep-1', 'p1', 'cli', 'fp-s1', 'SLEEPING_QUOTA', 10, '{}', ?, ?)`
      ).run(now - 5000, now);
      tx.prepare(
        `INSERT INTO tasks (task_id, project_id, source_channel, dedup_fingerprint, status, priority, payload_json, created_at, updated_at)
         VALUES ('sleep-2', 'p1', 'cli', 'fp-s2', 'SLEEPING_QUOTA', 20, '{}', ?, ?)`
      ).run(now - 4000, now);

      tx.prepare(
        `INSERT INTO tasks (task_id, project_id, source_channel, dedup_fingerprint, status, reconcile_deadline_ms, payload_json, created_at, updated_at)
         VALUES ('rec-expired', 'p1', 'discord', 'fp-r1', 'RECONCILING', ?, '{}', ?, ?)`
      ).run(now - 100, now - 10_000, now - 10_000);
    });

    const scheduler = createCronScheduler({
      session,
      stateDir,
      walWatchdog,
      evidenceStore,
      cgroupTelemetry,
      quotaPool,
      outbox,
      hostOps: createHealthyHostOps(),
      clock
    });
    schedulers.push(scheduler);

    // 1. Atomic liveness_heartbeat
    assert.equal(await scheduler.runJobNow("liveness_heartbeat"), "OK");
    const telemetryAfterHb = cgroupTelemetry.inspect({ persist: false });
    assert.equal(telemetryAfterHb.lastHeartbeatMs, now);

    // 2. WAL checkpoint
    assert.equal(await scheduler.runJobNow("wal_checkpoint"), "OK");

    // 3. Evidence FIFO reaper (14-day TTL)
    assert.equal(await scheduler.runJobNow("evidence_reaper"), "OK");
    assert.equal(fs.existsSync(oldEvidence), false);

    // 4. Quota wakeup tick (LIMIT 1: wakes sleep-1 only, leaves sleep-2 sleeping)
    assert.equal(await scheduler.runJobNow("quota_wakeup_tick"), "OK");
    const sleepStatuses = session.withReadTx((tx) => ({
      s1: tx.prepare("SELECT status FROM tasks WHERE task_id = 'sleep-1'").get()?.["status"],
      s2: tx.prepare("SELECT status FROM tasks WHERE task_id = 'sleep-2'").get()?.["status"]
    }));
    assert.equal(sleepStatuses.s1, TaskStatus.QUEUED);
    assert.equal(sleepStatuses.s2, TaskStatus.SLEEPING_QUOTA);

    // 5. Reconcile deadline sweep (RECONCILING -> QUARANTINED_MANUAL)
    assert.equal(await scheduler.runJobNow("reconcile_deadline_sweep"), "ANOMALY");
    const recRow = session.withReadTx((tx) =>
      tx.prepare("SELECT status, status_reason FROM tasks WHERE task_id = 'rec-expired'").get()
    );
    assert.equal(recRow?.["status"], TaskStatus.QUARANTINED_MANUAL);
    assert.equal(recRow?.["status_reason"], "RECONCILE_DEADLINE_EXPIRED");
  });

  it("isolates AuditorService failures on health_probe anomalies so PROBE_ANOMALY transitions to FAILED and onProbeAnomaly still fires", async () => {
    const { dbPath, stateDir, evidenceDir, cgroupEventsPath, clock, session } = setupTestEnv();

    const walWatchdog = createWalWatchdog({ session, dbPath });
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const cgroupTelemetry = createCgroupTelemetry({
      stateDir,
      cgroupEventsPath,
      session,
      clock
    });
    const quotaPool = createQuotaPoolService({ session, clock });
    const outbox = createOutboxDispatcher({ session, clock });
    const auditorService = createAuditorService({ session, clock });

    let anomalyCallbackCount = 0;
    const scheduler = createCronScheduler({
      session,
      stateDir,
      walWatchdog,
      evidenceStore,
      cgroupTelemetry,
      quotaPool,
      outbox,
      hostOps: createHealthyHostOps(),
      auditorService,
      auditorEvaluate: async () => {
        throw new Error("Upstream LLM timeout during probe audit");
      },
      httpHealthProbe: async () => ({
        ok: false,
        statusCode: 503,
        url: "http://127.0.0.1:8443/health",
        error: "service unavailable"
      }),
      onProbeAnomaly: async () => {
        anomalyCallbackCount += 1;
      },
      clock
    });
    schedulers.push(scheduler);

    const status = await scheduler.runJobNow("health_probe");
    assert.equal(status, "ANOMALY");
    assert.equal(anomalyCallbackCount, 1);

    const runningCount = session.withReadTx((tx) =>
      tx.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status = 'RUNNING'").get()
    ) as { cnt: number };
    assert.equal(runningCount.cnt, 0);

    const failedProbe = session.withReadTx((tx) =>
      tx.prepare("SELECT status, status_reason FROM tasks WHERE task_kind = 'probe_anomaly'").get()
    );
    assert.equal(failedProbe?.["status"], TaskStatus.FAILED);
    assert.equal(failedProbe?.["status_reason"], "AUDITOR_ERROR");

    // Idle WAL checkpoint succeeds because no task is stranded in RUNNING.
    assert.equal(await scheduler.runJobNow("wal_checkpoint"), "OK");
  });

  it("drains in-flight scheduled jobs on drain() and bounds slow jobs by timeoutMs", async () => {
    const { dbPath, stateDir, evidenceDir, cgroupEventsPath, clock, session } = setupTestEnv();

    let releaseProbe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probeDone = false;

    const scheduler = createCronScheduler({
      session,
      stateDir,
      walWatchdog: createWalWatchdog({ session, dbPath }),
      evidenceStore: createEvidenceStore({ evidenceDir, clock }),
      cgroupTelemetry: createCgroupTelemetry({ stateDir, cgroupEventsPath, session, clock }),
      quotaPool: createQuotaPoolService({ session, clock }),
      outbox: createOutboxDispatcher({ session, clock }),
      hostOps: createHealthyHostOps(),
      httpHealthProbe: async () => {
        await gate;
        probeDone = true;
        return { ok: true, statusCode: 200, url: "http://127.0.0.1:8443/health" };
      },
      clock
    });
    schedulers.push(scheduler);
    scheduler.start();

    const runningJob = scheduler.runJobNow("health_probe");
    const boundedDrain = scheduler.drain(25);
    await boundedDrain;
    assert.equal(scheduler.isRunning(), false);
    assert.equal(probeDone, false);

    releaseProbe();
    await runningJob;
    await scheduler.drain(500);
    assert.equal(probeDone, true);
  });
});
