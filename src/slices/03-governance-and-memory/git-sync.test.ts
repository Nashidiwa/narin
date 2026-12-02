import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  SourceChannel,
  TaskStatus,
  TestClock,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import {
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import { createOutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import {
  CONFIG_SNAPSHOT_PLAYBOOKS_KEY,
  CONFIG_SNAPSHOT_PRINCIPLES_KEY,
  createConfigSyncService
} from "./git-sync.ts";

const VALID_LIAISON_MD = `---
id: liaison
name: Sentinel Liaison
role: liaison
default_tier: fast
allowed_tools:
  - search_memory
  - get_status
  - propose_dispatch
  - escalate_turn
triggers:
  - discord_mention
  - cli_command
enabled: true
version: 1
---

# Sentinel Liaison

Triage inbound messages on fast tier.
`;

function makeWorkerMd(version = 1, enabled = true): string {
  return `---
id: worker
name: Code Worker
role: worker
default_tier: heavy
allowed_tools:
  - run_local_script
  - dispatch_antigravity
triggers:
  - dispatch_approved
enabled: ${String(enabled)}
version: ${String(version)}
---

# Code Worker

Executes heavy engineering tasks.
`;
}

const VALID_PLAYBOOK_MD = `---
id: oom-recovery
title: Cgroup OOM Event Recovery Procedure
domain: runtime-storage
severity: critical
triggers:
  - cgroup_oom_kill_increment
required_evidence: true
version: 1
---

# Cgroup OOM Event Recovery Procedure

1. Inspect cgroup memory.events.
`;

const VALID_PRINCIPLES_MD = `# Sentinel Operational Principles

## Core Rules

1. Never exceed the < 1 GB RAM envelope.
2. Never place --optimize-for-size inside NODE_OPTIONS.

## Rolling Precedents

- [2026-11-28] Always require a verified 512-byte offset-0 evidence header before COMPLETED.
`;

describe("03/git-sync unidirectional config sync, clean-git gate & snapshot fallback", () => {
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

  function setupEnv() {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(rootDir);

    const repoRoot = path.join(rootDir, "repo");
    const stateDir = path.join(rootDir, "state");
    fs.mkdirSync(path.join(repoRoot, "agents"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "playbooks"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const clock = new TestClock(1_700_000_000_000);
    const logs: Array<{ readonly level: string; readonly message: string; readonly meta?: Record<string, unknown> }> =
      [];
    const logger: Logger = {
      debug(message, meta) {
        logs.push({ level: "debug", message, meta });
      },
      info(message, meta) {
        logs.push({ level: "info", message, meta });
      },
      warn(message, meta) {
        logs.push({ level: "warn", message, meta });
      },
      error(message, meta) {
        logs.push({ level: "error", message, meta });
      },
      critical(message, meta) {
        logs.push({ level: "critical", message, meta });
      }
    };

    const session = openDbSession({ dbPath: path.join(stateDir, "state.db"), clock, logger });
    sessions.push(session);
    runMigrations(session, clock);

    const repos = createStorageRepositories(session);
    const outbox = createOutboxDispatcher({ session, clock, logger });
    const service = createConfigSyncService({ repoRoot, session, outbox, clock, logger });

    return { rootDir, repoRoot, stateDir, clock, logs, logger, session, repos, outbox, service };
  }

  function countOutboxAlerts(session: DbSession): Array<{
    readonly effect_kind: string;
    readonly target_channel: string;
    readonly task_id: string | null;
    readonly exec_id: string | null;
    readonly payload_json: string;
  }> {
    return session.withReadTx((tx) =>
      tx
        .prepare("SELECT effect_kind, target_channel, task_id, exec_id, payload_json FROM outbox_effects")
        .all()
    ) as Array<{
      readonly effect_kind: string;
      readonly target_channel: string;
      readonly task_id: string | null;
      readonly exec_id: string | null;
      readonly payload_json: string;
    }>;
  }

  it("syncs valid agents, playbooks, and principles.md into SQLite and daemon_meta", () => {
    const { repoRoot, service } = setupEnv();
    fs.writeFileSync(path.join(repoRoot, "agents", "liaison.md"), VALID_LIAISON_MD, "utf8");
    fs.writeFileSync(path.join(repoRoot, "agents", "worker.md"), makeWorkerMd(1, true), "utf8");
    fs.writeFileSync(path.join(repoRoot, "agents", "retired.md"), makeWorkerMd(1, false).replace("id: worker", "id: retired"), "utf8");
    fs.writeFileSync(path.join(repoRoot, "playbooks", "oom-recovery.md"), VALID_PLAYBOOK_MD, "utf8");
    fs.writeFileSync(path.join(repoRoot, "principles.md"), VALID_PRINCIPLES_MD, "utf8");

    const res = service.sync();
    assert.equal(res.ok, true);
    assert.equal(res.aborted, false);
    assert.equal(res.cleanGit.clean, true);
    assert.deepEqual(res.syncedAgents, ["liaison", "retired", "worker"]);
    assert.deepEqual(res.disabledAgents, []);
    assert.deepEqual(res.syncedPlaybooks, ["oom-recovery"]);
    assert.equal(res.syncedPrinciples, true);
    assert.equal(res.errors.length, 0);

    const liaison = service.getAgent("liaison");
    assert.ok(liaison);
    assert.equal(liaison.status, "active");
    assert.equal(liaison.default_tier, "fast");
    assert.deepEqual(liaison.allowed_tools, ["search_memory", "get_status", "propose_dispatch", "escalate_turn"]);
    assert.equal(liaison.source_path, "agents/liaison.md");
    assert.match(liaison.source_hash, /^[a-f0-9]{64}$/);
    assert.equal(JSON.parse(liaison.last_good_json).id, "liaison");

    assert.equal(service.listAgents("active").length, 2);
    assert.equal(service.listAgents("disabled").length, 1);
    assert.equal(service.listAgents("disabled")[0]?.agent_id, "retired");

    const playbook = service.getPlaybook("oom-recovery");
    assert.ok(playbook);
    assert.equal(playbook.frontmatter.severity, "critical");
    assert.equal(service.listPlaybooks().length, 1);

    const principles = service.getPrinciples();
    assert.ok(principles);
    assert.equal(principles.doc.coreRulesLines.length, 2);
    assert.equal(principles.doc.rollingPrecedentsLines.length, 1);
  });

  it("aborts sync on .git/index.lock while retaining last_good_json and emitting CRITICAL notice", () => {
    const { repoRoot, clock, logs, session, service } = setupEnv();
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "agents", "liaison.md"), VALID_LIAISON_MD, "utf8");
    fs.writeFileSync(path.join(repoRoot, "playbooks", "oom-recovery.md"), VALID_PLAYBOOK_MD, "utf8");

    const initial = service.sync();
    assert.equal(initial.ok, true);
    const initialHash = service.getAgent("liaison")?.source_hash;

    clock.advanceBy(5_000);
    // Modify liaison.md AND add .git/index.lock
    fs.writeFileSync(
      path.join(repoRoot, "agents", "liaison.md"),
      VALID_LIAISON_MD.replace("version: 1", "version: 9"),
      "utf8"
    );
    fs.writeFileSync(path.join(repoRoot, ".git", "index.lock"), "", "utf8");

    const check = service.checkCleanGit();
    assert.equal(check.clean, false);
    assert.equal(check.issues[0]?.kind, "index_lock");

    const aborted = service.sync();
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);

    const liaisonAfter = service.getAgent("liaison");
    assert.ok(liaisonAfter);
    assert.equal(liaisonAfter.version, 1);
    assert.equal(liaisonAfter.source_hash, initialHash);
    assert.equal(liaisonAfter.status, "active");

    assert.ok(logs.some((l) => l.level === "critical"));
    const alerts = countOutboxAlerts(session);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.effect_kind, "discord_notice");
    assert.equal(alerts[0]?.target_channel, "alerts");
    assert.equal(alerts[0]?.task_id, null);
    assert.equal(alerts[0]?.exec_id, null);
    assert.equal(JSON.parse(alerts[0]!.payload_json).severity, "CRITICAL");
  });

  it("resolves worktree .git file gitdir relative path and blocks on worktree index.lock", () => {
    const { rootDir, repoRoot, service } = setupEnv();
    const worktreeGitDir = path.join(rootDir, "main-repo", ".git", "worktrees", "wt-1");
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    const relGitDir = path.relative(repoRoot, worktreeGitDir);
    fs.writeFileSync(path.join(repoRoot, ".git"), `gitdir: ${relGitDir}\r\n`, "utf8");
    fs.writeFileSync(path.join(repoRoot, "agents", "liaison.md"), VALID_LIAISON_MD, "utf8");

    assert.equal(service.checkCleanGit().clean, true);

    const lockPath = path.join(worktreeGitDir, "index.lock");
    fs.writeFileSync(lockPath, "lock", "utf8");

    const dirtyCheck = service.checkCleanGit();
    assert.equal(dirtyCheck.clean, false);
    assert.equal(dirtyCheck.issues[0]?.kind, "index_lock");

    const res = service.sync();
    assert.equal(res.aborted, true);
    assert.equal(service.getAgent("liaison"), undefined);

    fs.rmSync(lockPath);
    assert.equal(service.checkCleanGit().clean, true);
    assert.equal(service.sync().ok, true);
  });

  it("detects line-anchored conflict markers in agents, playbooks, and principles.md", () => {
    const { repoRoot, service } = setupEnv();
    fs.writeFileSync(
      path.join(repoRoot, "agents", "liaison.md"),
      `${VALID_LIAISON_MD}\n<<<<<<< HEAD\nfoo\n=======\r\nbar\n>>>>>>> branch\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(repoRoot, "playbooks", "oom-recovery.md"), `${VALID_PLAYBOOK_MD}\n=======\n`, "utf8");
    fs.writeFileSync(path.join(repoRoot, "principles.md"), `${VALID_PRINCIPLES_MD}\n>>>>>>> theirs\n`, "utf8");

    const check = service.checkCleanGit();
    assert.equal(check.clean, false);
    assert.equal(check.issues.length, 3);
    assert.deepEqual(
      check.issues.map((i) => i.path),
      ["agents/liaison.md", "playbooks/oom-recovery.md", "principles.md"]
    );
    assert.equal(service.sync().aborted, true);
  });

  it("excludes /memory/external/, /var/lib/narin/evidence/, and state.db* from clean-git checks", () => {
    const { repoRoot, service } = setupEnv();
    fs.writeFileSync(path.join(repoRoot, "agents", "liaison.md"), VALID_LIAISON_MD, "utf8");

    fs.mkdirSync(path.join(repoRoot, "memory", "external"), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, "memory", "external", "ext-1.md"),
      "<<<<<<< HEAD\n=======\n>>>>>>> branch\n",
      "utf8"
    );
    fs.mkdirSync(path.join(repoRoot, "var", "lib", "narin", "evidence"), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, "var", "lib", "narin", "evidence", "exec_1.log"),
      "<<<<<<< HEAD\n=======\n>>>>>>> branch\n",
      "utf8"
    );
    fs.writeFileSync(path.join(repoRoot, "state.db"), "<<<<<<< HEAD\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "state.db-wal"), "=======\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "state.db-shm"), ">>>>>>> branch\n", "utf8");

    const check = service.checkCleanGit();
    assert.equal(check.clean, true);
    const res = service.sync();
    assert.equal(res.ok, true);
    assert.equal(res.aborted, false);
  });

  it("retains last_good_json without disabling on parse/schema/stem failure and continues syncing valid files", () => {
    const { repoRoot, logs, session, service } = setupEnv();
    fs.writeFileSync(path.join(repoRoot, "agents", "liaison.md"), VALID_LIAISON_MD, "utf8");
    fs.writeFileSync(path.join(repoRoot, "agents", "worker.md"), makeWorkerMd(1, true), "utf8");
    assert.equal(service.sync().ok, true);

    // Corrupt liaison.md (forbidden tool on fast tier), bump worker.md to v2, and add stem mismatch
    fs.writeFileSync(
      path.join(repoRoot, "agents", "liaison.md"),
      VALID_LIAISON_MD.replace("version: 1", "version: 2").replace("search_memory", "write_file"),
      "utf8"
    );
    fs.writeFileSync(path.join(repoRoot, "agents", "worker.md"), makeWorkerMd(2, true), "utf8");
    fs.writeFileSync(
      path.join(repoRoot, "agents", "wrong-stem.md"),
      makeWorkerMd(1, true),
      "utf8"
    );

    const res = service.sync();
    assert.equal(res.ok, false);
    assert.equal(res.aborted, false);
    assert.deepEqual(res.syncedAgents, ["worker"]);
    assert.deepEqual(res.retainedAgents, ["liaison"]);
    assert.deepEqual(res.disabledAgents, []);
    assert.equal(res.errors.length, 2);

    const liaison = service.getAgent("liaison");
    assert.ok(liaison);
    assert.equal(liaison.status, "active");
    assert.equal(liaison.version, 1);
    assert.equal(JSON.parse(liaison.last_good_json).version, 1);

    const worker = service.getAgent("worker");
    assert.ok(worker);
    assert.equal(worker.version, 2);

    assert.equal(logs.filter((l) => l.level === "critical").length, 2);
    assert.equal(countOutboxAlerts(session).length, 2);
  });

  it("marks deleted agents disabled without deleting rows, preserving task and execution FKs", () => {
    const { repoRoot, clock, repos, service } = setupEnv();
    fs.writeFileSync(path.join(repoRoot, "agents", "worker.md"), makeWorkerMd(1, true), "utf8");
    assert.equal(service.sync().ok, true);

    repos.projects.create({ project_id: "proj-1", name: "narin", now_ms: clock.nowMs() });
    const task = repos.tasks.create({
      task_id: "task-1",
      project_id: "proj-1",
      agent_id: "worker",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-1",
      status: TaskStatus.QUEUED,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    assert.equal(task.agent_id, "worker");

    // Delete /agents/worker.md from disk
    fs.rmSync(path.join(repoRoot, "agents", "worker.md"));
    clock.advanceBy(1_000);
    const res = service.sync();
    assert.equal(res.ok, true);
    assert.deepEqual(res.disabledAgents, ["worker"]);

    const disabledWorker = service.getAgent("worker");
    assert.ok(disabledWorker);
    assert.equal(disabledWorker.status, "disabled");
    assert.equal(repos.tasks.getById("task-1")?.agent_id, "worker");

    // Restoring worker.md re-activates it
    fs.writeFileSync(path.join(repoRoot, "agents", "worker.md"), makeWorkerMd(2, true), "utf8");
    clock.advanceBy(1_000);
    const restored = service.sync();
    assert.equal(restored.ok, true);
    assert.equal(service.getAgent("worker")?.status, "active");
    assert.equal(service.getAgent("worker")?.version, 2);
  });

  it("retains prior daemon_meta playbook and principles snapshots on parse failure and emits CRITICAL", () => {
    const { repoRoot, clock, repos, session, service } = setupEnv();
    fs.writeFileSync(path.join(repoRoot, "playbooks", "oom-recovery.md"), VALID_PLAYBOOK_MD, "utf8");
    fs.writeFileSync(path.join(repoRoot, "principles.md"), VALID_PRINCIPLES_MD, "utf8");
    assert.equal(service.sync().ok, true);

    const initialPlaybooksRaw = repos.daemonMeta.getValue(CONFIG_SNAPSHOT_PLAYBOOKS_KEY);
    const initialPrinciplesRaw = repos.daemonMeta.getValue(CONFIG_SNAPSHOT_PRINCIPLES_KEY);
    assert.ok(initialPlaybooksRaw);
    assert.ok(initialPrinciplesRaw);

    clock.advanceBy(1_000);
    // Corrupt both playbook (stem mismatch / invalid severity) and principles (missing Core Rules)
    fs.writeFileSync(
      path.join(repoRoot, "playbooks", "oom-recovery.md"),
      VALID_PLAYBOOK_MD.replace("severity: critical", "severity: extreme"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(repoRoot, "principles.md"),
      "# Broken Principles\n\n## Rolling Precedents\n\n- only rolling\n",
      "utf8"
    );

    const res = service.sync();
    assert.equal(res.ok, false);
    assert.equal(res.aborted, false);
    assert.equal(res.retainedPlaybooksSnapshot, true);
    assert.equal(res.retainedPrinciplesSnapshot, true);
    assert.equal(res.errors.length, 2);

    assert.equal(repos.daemonMeta.getValue(CONFIG_SNAPSHOT_PLAYBOOKS_KEY), initialPlaybooksRaw);
    assert.equal(repos.daemonMeta.getValue(CONFIG_SNAPSHOT_PRINCIPLES_KEY), initialPrinciplesRaw);
    assert.equal(service.getPlaybook("oom-recovery")?.frontmatter.severity, "critical");
    assert.equal(service.getPrinciples()?.doc.coreRulesLines.length, 2);
    assert.equal(countOutboxAlerts(session).length, 2);
  });

  it("handles empty repoRoot with optional deps omitted and fails closed on malformed .git file", () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(rootDir);
    const emptyRepo = path.join(rootDir, "empty-repo");
    fs.mkdirSync(emptyRepo, { recursive: true });

    const session = openDbSession({ dbPath: path.join(rootDir, "state.db") });
    sessions.push(session);
    runMigrations(session);

    const minimalService = createConfigSyncService({ repoRoot: emptyRepo, session });
    const okRes = minimalService.sync();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.aborted, false);
    assert.deepEqual(minimalService.listAgents(), []);
    assert.deepEqual(minimalService.listPlaybooks(), []);
    assert.equal(minimalService.getPrinciples(), undefined);

    fs.writeFileSync(path.join(emptyRepo, ".git"), "not-a-gitdir-line\n", "utf8");
    const badGitRes = minimalService.sync();
    assert.equal(badGitRes.ok, false);
    assert.equal(badGitRes.aborted, true);
    assert.equal(badGitRes.cleanGit.issues[0]?.kind, "git_dir_error");
  });
});
