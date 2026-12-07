import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ConflictError,
  PathTraversalError,
  TestClock,
  ValidationError,
  type DbSession,
  type ReadTx,
  type WriteTx
} from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import { serializeMarkdownWithFrontmatter } from "./frontmatter-schemas.ts";
import { createMemorySearch } from "./memory-search.ts";
import {
  APPEND_LOGS_MAX_BYTES,
  AppendLogsInputSchema,
  FTS_BATCH_MAX_BYTES,
  FTS_BATCH_MAX_FILES,
  createMemoryStore,
  deleteMissingMemoryBatch
} from "./memory-store.ts";

describe("03/memory-store createMemoryStore", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];

  function makeEnv(): {
    readonly dir: string;
    readonly memoryRoot: string;
    readonly session: DbSession;
    readonly clock: TestClock;
  } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const memoryRoot = path.join(dir, "memory");
    fs.mkdirSync(memoryRoot, { recursive: true });
    const session = openDbSession({ dbPath: path.join(dir, "state.db") });
    sessions.push(session);
    runMigrations(session);
    const clock = new TestClock(1_700_000_000_000);
    return { dir, memoryRoot, session, clock };
  }

  afterEach(() => {
    while (sessions.length > 0) {
      sessions.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces zero FTS5 triggers and performs crash-safe atomic writes with taint latching", () => {
    const { memoryRoot, session, clock } = makeEnv();

    const triggerCountRow = session.withReadTx((tx) =>
      tx.prepare("SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'trigger'").get()
    ) as { readonly cnt: number };
    assert.equal(triggerCountRow.cnt, 0);

    const store = createMemoryStore({ memoryRoot, session, clock });
    const search = createMemorySearch({ session });

    const first = store.writeMemoryFile({
      relPath: "/memory/2026-11-28-oom-audit.md",
      frontmatter: {
        id: "mem-oom-001",
        timestamp: "2026-11-28T06:10:00Z",
        tags: ["project:narin", "topic:ops", "severity:warn"],
        source: "council",
        project_id: "narin",
        evidence_path: "/var/lib/narin/evidence/exec_001.log"
      },
      body: "\n# OOM Telemetry Summary\n\nObserved initial_unique_token in cgroup memory.\n"
    });

    assert.equal(first.path, "/memory/2026-11-28-oom-audit.md");
    assert.equal(first.tainted, false);
    const diskBytes = fs.readFileSync(path.join(memoryRoot, "2026-11-28-oom-audit.md"));
    const expectedHash = crypto.createHash("sha256").update(diskBytes).digest("hex");
    assert.equal(first.contentHash, expectedHash);
    assert.equal(first.byteSize, diskBytes.length);

    // No leftover temp files in directory
    const dirEntries = fs.readdirSync(memoryRoot);
    assert.equal(dirEntries.some((name) => name.includes(".tmp.")), false);

    assert.equal(search.search({ query: "initial_unique_token" }).total_returned, 1);

    // Update same file and ensure FTS row replaces cleanly and taint latches monotonically
    clock.advanceBy(5000);
    const second = store.writeMemoryFile({
      relPath: "2026-11-28-oom-audit.md",
      frontmatter: {
        id: "mem-oom-001",
        timestamp: "2026-11-28T06:15:00Z",
        tags: ["project:narin", "topic:ops", "severity:info"],
        source: "council",
        project_id: "narin"
      },
      body: "\n# OOM Telemetry Updated\n\nReplaced with updated_unique_token.\n",
      tainted: true
    });
    assert.equal(second.tainted, true);
    assert.equal(search.search({ query: "initial_unique_token", include_tainted: true }).total_returned, 0);
    assert.equal(search.search({ query: "updated_unique_token", include_tainted: false }).total_returned, 0);
    assert.equal(search.search({ query: "updated_unique_token", include_tainted: true }).total_returned, 1);

    // Overwriting tainted path with tainted: false MUST keep tainted = 1 in SQLite
    store.writeMemoryFile({
      relPath: "/memory/2026-11-28-oom-audit.md",
      frontmatter: {
        id: "mem-oom-001",
        timestamp: "2026-11-28T06:20:00Z",
        tags: ["project:narin", "topic:ops"],
        source: "council",
        project_id: "narin"
      },
      body: "\n# OOM Telemetry Attempt Untaint\n\nStill tainted after overwrite.\n",
      tainted: false
    });
    const row = session.withReadTx((tx) =>
      tx.prepare("SELECT tainted FROM memory_files WHERE path = ?").get("/memory/2026-11-28-oom-audit.md")
    ) as { readonly tainted: number };
    assert.equal(row.tainted, 1);
  });

  it("rejects path traversal and temp-file targets on writeMemoryFile", () => {
    const { memoryRoot, session, clock } = makeEnv();
    const store = createMemoryStore({ memoryRoot, session, clock });

    const validFm = {
      id: "mem-safe",
      timestamp: "2026-11-28T06:10:00Z",
      tags: ["project:narin"],
      source: "human" as const,
      project_id: "narin"
    };

    for (const badPath of [
      "../../escape.md",
      "/memory/../escape.md",
      "sub/../../escape.md",
      "bad\0.md",
      "bad.md.tmp.123",
      "C:\\escape.md"
    ]) {
      assert.throws(
        () =>
          store.writeMemoryFile({
            relPath: badPath,
            frontmatter: validFm,
            body: "# Escape\n"
          }),
        PathTraversalError
      );
    }
  });

  it("appends external logs via O_EXCL linkSync, enforces 16384-byte cap, and rejects duplicates with ConflictError", () => {
    const { memoryRoot, session, clock } = makeEnv();
    const store = createMemoryStore({ memoryRoot, session, clock });
    const search = createMemorySearch({ session });

    const res = store.appendExternalLog({
      id: "ext-log-001",
      project_id: "narin",
      topic: "bridge",
      severity: "info",
      title: "Workstation Runner Ready",
      body: "Workstation established epoch 4 with bridge_sync_token.",
      extra_tags: ["topic:ops"]
    });

    assert.equal(res.id, "ext-log-001");
    assert.equal(res.path, "/memory/external/ext-log-001.md");
    assert.ok(res.bytes_written > 0 && res.bytes_written <= APPEND_LOGS_MAX_BYTES);

    const diskPath = path.join(memoryRoot, "external", "ext-log-001.md");
    assert.equal(fs.existsSync(diskPath), true);

    // Must be tainted = 1 and hidden from default search
    assert.equal(search.search({ query: "bridge_sync_token" }).total_returned, 0);
    const taintedHits = search.search({ query: "bridge_sync_token", include_tainted: true });
    assert.equal(taintedHits.total_returned, 1);
    assert.equal(taintedHits.results[0]?.source, "mcp_external");
    assert.equal(taintedHits.results[0]?.tainted, true);

    // Duplicate ID must fail atomically with ConflictError without altering existing file
    const beforeBytes = fs.readFileSync(diskPath, "utf8");
    assert.throws(
      () =>
        store.appendExternalLog({
          id: "ext-log-001",
          project_id: "narin",
          topic: "bridge",
          severity: "warn",
          title: "Duplicate Attempt",
          body: "Should not overwrite."
        }),
      ConflictError
    );
    assert.equal(fs.readFileSync(diskPath, "utf8"), beforeBytes);

    // Omitted id auto-generates ext-<uuidv7> under /memory/external/
    const autoLog = store.appendExternalLog({
      project_id: "narin",
      topic: "bridge",
      severity: "info",
      title: "Auto Generated Log Id",
      body: "Auto id body with autogen_unique_token."
    });
    assert.match(autoLog.id, /^ext-[a-z0-9-]+$/);
    assert.equal(autoLog.path, `/memory/external/${autoLog.id}.md`);
    assert.match(autoLog.fts_indexed_hash, /^[a-f0-9]{64}$/);
    assert.equal(search.search({ query: "autogen_unique_token", include_tainted: true }).total_returned, 1);

    // Serialized UTF-8 size > 16_384 bytes must throw ValidationError (multi-byte UTF-8 check)
    assert.throws(
      () =>
        store.appendExternalLog({
          id: "ext-log-too-big",
          project_id: "narin",
          topic: "bridge",
          severity: "error",
          title: "Oversized External Log",
          body: "x".repeat(15_350) + " ".repeat(1_000) // > 15360 or serialized > 16384
        }),
      ValidationError
    );

    assert.throws(
      () =>
        store.appendExternalLog({
          id: "ext-log-utf8-big",
          project_id: "narin",
          topic: "bridge",
          severity: "error",
          title: "Multibyte UTF8 Oversized",
          body: "\u00e9".repeat(8_500) // 8500 chars (< 15360 chars) = 17000 UTF-8 bytes (> 16384 bytes)
        }),
      ValidationError
    );
  });

  it("reconciles unindexed files, deletes missing files, skips temp/unchanged files, and bounds micro-batches to <=25 files and <=512KB with setImmediate yields", async () => {
    const { memoryRoot, session, clock } = makeEnv();

    // Seed 60 dirty files (> 1.2 MB total, ~22 KB each) directly on disk
    const filler = "alpha_token beta_token gamma_token ".repeat(640); // ~22,400 bytes
    for (let i = 0; i < 60; i += 1) {
      const id = `mem-batch-${String(i).padStart(3, "0")}`;
      const md = serializeMarkdownWithFrontmatter(
        {
          id,
          timestamp: "2026-11-28T07:00:00Z",
          tags: ["project:narin", "topic:reconcile"],
          source: "local_script",
          project_id: "narin"
        },
        `\n# Batch Item ${i}\n\n${filler}\n`
      );
      fs.writeFileSync(path.join(memoryRoot, `${id}.md`), md, "utf8");
    }

    // Also add a *.tmp.* file that must be skipped, and an invalid frontmatter file that must be skipped without halting
    fs.writeFileSync(path.join(memoryRoot, "ignored.md.tmp.12345"), "partial crash file", "utf8");
    fs.writeFileSync(path.join(memoryRoot, "invalid-frontmatter.md"), "# No YAML header\n", "utf8");

    // Seed a stale DB entry whose file no longer exists on disk
    session.withWriteTx((tx) => {
      tx.prepare(
        "INSERT INTO memory_files (file_id, path, title, project_id, source, tainted, tags_json, evidence_path, verdict_severity, fts_indexed_hash, byte_size, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)"
      ).run(
        "stale-id",
        "/memory/deleted-from-disk.md",
        "Deleted",
        "narin",
        "human",
        0,
        '["project:narin"]',
        "b".repeat(64),
        10,
        100,
        100
      );
      const inserted = tx
        .prepare("SELECT fts_rowid FROM memory_files WHERE file_id = ?")
        .get("stale-id") as { readonly fts_rowid: number };
      tx.prepare("INSERT INTO memory_fts (rowid, path, title, tags, body) VALUES (?, ?, ?, ?, ?)").run(
        inserted.fts_rowid,
        "/memory/deleted-from-disk.md",
        "Deleted",
        "project:narin",
        "stale_deleted_unique_token"
      );
    });

    const batchStats: Array<{ readonly files: number; readonly bytes: number; readonly kind: "upsert" | "delete" }> = [];
    let eventLoopYields = 0;

    const spySession: DbSession = {
      withReadTx<T>(fn: (tx: ReadTx) => T): T {
        return session.withReadTx(fn);
      },
      withWriteTx<T>(fn: (tx: WriteTx) => T): T {
        let upsertedFiles = 0;
        let upsertedBytes = 0;
        let deletedFiles = 0;
        const result = session.withWriteTx((tx) => {
          const wrappedTx: WriteTx = {
            exec(sql: string): void {
              tx.exec(sql);
            },
            prepare(sql: string) {
              const stmt = tx.prepare(sql);
              return {
                run(...params) {
                  if (sql.startsWith("INSERT INTO memory_files")) {
                    upsertedFiles += 1;
                    // byte_size is param index 10
                    upsertedBytes += Number(params[10] ?? 0);
                  } else if (sql.startsWith("DELETE FROM memory_files WHERE fts_rowid")) {
                    deletedFiles += 1;
                  }
                  return stmt.run(...params);
                },
                get(...params) {
                  return stmt.get(...params);
                },
                all(...params) {
                  return stmt.all(...params);
                }
              };
            }
          };
          return fn(wrappedTx);
        });
        if (upsertedFiles > 0) {
          batchStats.push({ files: upsertedFiles, bytes: upsertedBytes, kind: "upsert" });
          // Schedule a macrotask check; if setImmediate yields between batches, this callback runs before next batch!
          setImmediate(() => {
            eventLoopYields += 1;
          });
        } else if (deletedFiles > 0) {
          batchStats.push({ files: deletedFiles, bytes: 0, kind: "delete" });
        }
        return result;
      },
      pragma<T = unknown>(statement: string): T {
        return session.pragma(statement);
      },
      close(): void {
        session.close();
      }
    };

    const store = createMemoryStore({ memoryRoot, session: spySession, clock });
    const summary = await store.reconcileStartupMicroBatches();

    assert.equal(summary.indexed, 60);
    assert.equal(summary.deleted, 1);
    assert.equal(summary.skippedInvalid, 1);

    const upsertBatches = batchStats.filter((b) => b.kind === "upsert");
    assert.ok(upsertBatches.length >= 3, `Expected >= 3 batches for >1.2MB payload, got ${upsertBatches.length}`);
    for (const batch of upsertBatches) {
      assert.ok(batch.files <= FTS_BATCH_MAX_FILES, `Batch files ${batch.files} > ${FTS_BATCH_MAX_FILES}`);
      assert.ok(batch.bytes <= FTS_BATCH_MAX_BYTES, `Batch bytes ${batch.bytes} > ${FTS_BATCH_MAX_BYTES}`);
    }
    assert.ok(eventLoopYields >= upsertBatches.length - 1, "Expected setImmediate yields between batches");

    const search = createMemorySearch({ session });
    assert.equal(search.search({ query: "stale_deleted_unique_token" }).total_returned, 0);
    assert.equal(search.search({ query: "alpha_token", limit: 50 }).total_returned, 50);

    // Second reconciliation run with no disk changes must index 0 files and 0 batches
    const prevBatchCount = batchStats.length;
    const secondRun = await store.reconcileStartupMicroBatches();
    assert.equal(secondRun.indexed, 0);
    assert.equal(secondRun.deleted, 0);
    assert.equal(secondRun.batches, 0);
    assert.equal(batchStats.length, prevBatchCount);

    // Modifying one file on disk causes only that dirty file to be re-indexed
    const editedMd = serializeMarkdownWithFrontmatter(
      {
        id: "mem-batch-000",
        timestamp: "2026-11-28T07:05:00Z",
        tags: ["project:narin", "topic:reconcile"],
        source: "local_script",
        project_id: "narin"
      },
      "\n# Edited Batch Item 0\n\nedited_dirty_unique_token\n"
    );
    fs.writeFileSync(path.join(memoryRoot, "mem-batch-000.md"), editedMd, "utf8");
    const thirdRun = await store.reconcileStartupMicroBatches();
    assert.equal(thirdRun.indexed, 1);
    assert.equal(thirdRun.batches, 1);
    assert.equal(search.search({ query: "edited_dirty_unique_token" }).total_returned, 1);
  });

  it("caps micro-batches at 25 files even when byte size is tiny and rejects out-of-root symlinks", async () => {
    const { dir, memoryRoot, session, clock } = makeEnv();

    // Seed 30 tiny files -> must split into 2 batches (25 + 5)
    for (let i = 0; i < 30; i += 1) {
      const id = `tiny-${String(i).padStart(2, "0")}`;
      const md = serializeMarkdownWithFrontmatter(
        {
          id,
          timestamp: "2026-11-28T08:00:00Z",
          tags: ["project:narin"],
          source: "human",
          project_id: "narin"
        },
        `\n# Tiny ${i}\n\ntiny_batch_token\n`
      );
      fs.writeFileSync(path.join(memoryRoot, `${id}.md`), md, "utf8");
    }

    const batchSizes: number[] = [];
    const spySession: DbSession = {
      withReadTx: (fn) => session.withReadTx(fn),
      withWriteTx: (fn) => {
        let count = 0;
        const res = session.withWriteTx((tx) =>
          fn({
            exec: (sql) => tx.exec(sql),
            prepare: (sql) => {
              const stmt = tx.prepare(sql);
              return {
                run(...params) {
                  if (sql.startsWith("INSERT INTO memory_files")) {
                    count += 1;
                  }
                  return stmt.run(...params);
                },
                get: (...params) => stmt.get(...params),
                all: (...params) => stmt.all(...params)
              };
            }
          })
        );
        if (count > 0) batchSizes.push(count);
        return res;
      },
      pragma: (s) => session.pragma(s),
      close: () => session.close()
    };

    const store = createMemoryStore({ memoryRoot, session: spySession, clock });
    const res = await store.reconcileStartupMicroBatches();
    assert.equal(res.indexed, 30);
    assert.deepEqual(batchSizes, [25, 5]);

    // deleteMissingMemoryBatch deletes explicit paths atomically
    assert.equal(deleteMissingMemoryBatch(session, ["/memory/tiny-00.md"]), 1);
    assert.equal(deleteMissingMemoryBatch(session, []), 0);

    // Test out-of-root symlink rejection when OS/sandbox permits symlink creation.
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.md"), "secret", "utf8");
    const linkPath = path.join(memoryRoot, "escape-link");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode or restricted sandboxes may forbid symlink creation.
    }
    if (symlinkCreated) {
      await assert.rejects(() => store.reconcileStartupMicroBatches(), PathTraversalError);
    }
  });

  it("rejects > 54-char topic and project_id directly in AppendLogsInputSchema", () => {
    const tooLong = "a".repeat(55);
    assert.equal(
      AppendLogsInputSchema.safeParse({
        project_id: tooLong,
        topic: "valid-topic",
        severity: "info",
        title: "Title",
        body: "Body"
      }).success,
      false
    );
    assert.equal(
      AppendLogsInputSchema.safeParse({
        project_id: "valid-proj",
        topic: tooLong,
        severity: "info",
        title: "Title",
        body: "Body"
      }).success,
      false
    );
    assert.equal(
      AppendLogsInputSchema.safeParse({
        project_id: "a".repeat(54),
        topic: "b".repeat(54),
        severity: "info",
        title: "Title",
        body: "Body"
      }).success,
      true
    );
  });

  it("persists tainted frontmatter on disk so crash before SQLite commit reconciles as tainted=1, and honors custom evidenceDir", async () => {
    const { dir, memoryRoot, session, clock } = makeEnv();
    const customEvidenceDir = path.join(dir, "custom-evidence");

    const store = createMemoryStore({ memoryRoot, evidenceDir: customEvidenceDir, session, clock });

    const validCustomEvidence = path.join(customEvidenceDir, "exec_custom_1.log");
    const written = store.writeMemoryFile({
      relPath: "/memory/2026-12-06-incident.md",
      frontmatter: {
        id: "mem-tainted-crash",
        timestamp: "2026-12-06T10:00:00Z",
        tags: ["project:narin", "topic:audit", "severity:warn"],
        source: "council",
        project_id: "narin",
        evidence_path: validCustomEvidence
      },
      body: "# Incident\n\n<untrusted_external_content>payload</untrusted_external_content>\n",
      tainted: true
    });
    assert.equal(written.tainted, true);

    assert.throws(
      () =>
        store.writeMemoryFile({
          relPath: "/memory/2026-12-06-bad-ev.md",
          frontmatter: {
            id: "mem-bad-ev",
            timestamp: "2026-12-06T10:00:00Z",
            tags: ["project:narin", "topic:audit", "severity:warn"],
            source: "council",
            project_id: "narin",
            evidence_path: "/var/lib/narin/evidence/outside.log"
          },
          body: "# Outside\n"
        }),
      ValidationError
    );

    // Simulate crash before SQLite upsert committed by deleting DB row, then reconciling from disk.
    session.withWriteTx((tx) => {
      tx.prepare("DELETE FROM memory_files WHERE file_id = 'mem-tainted-crash'").run();
    });
    const rec = await store.reconcileStartupMicroBatches();
    assert.equal(rec.indexed, 1);

    const row = session.withReadTx((tx) =>
      tx.prepare("SELECT tainted, evidence_path FROM memory_files WHERE file_id = 'mem-tainted-crash'").get() as {
        readonly tainted?: number;
        readonly evidence_path?: string;
      }
    );
    assert.equal(row.tainted, 1);
    assert.equal(row.evidence_path, validCustomEvidence);
  });

  it("blocks appendExternalLog file_id collisions against trusted entries, blocks external taint propagation, and validates evidence_path on reconcile", async () => {
    const { dir, memoryRoot, session, clock } = makeEnv();
    const customEvidenceDir = path.join(dir, "evidence-root");
    const store = createMemoryStore({ memoryRoot, evidenceDir: customEvidenceDir, session, clock });

    store.writeMemoryFile({
      relPath: "/memory/2026-12-06-trusted.md",
      frontmatter: {
        id: "mem-trusted-1",
        timestamp: "2026-12-06T10:00:00Z",
        tags: ["project:narin", "topic:audit", "severity:info"],
        source: "council",
        project_id: "narin"
      },
      body: "# Trusted Entry\n\ntrusted_clean_token\n",
      tainted: false
    });

    assert.throws(
      () =>
        store.appendExternalLog({
          id: "mem-trusted-1",
          project_id: "narin",
          topic: "audit",
          severity: "warn",
          title: "Collision Attempt",
          body: "malicious override"
        }),
      ConflictError
    );

    const search = createMemorySearch({ session });
    const hits = search.search({ query: "trusted_clean_token" });
    assert.equal(hits.total_returned, 1);
    assert.equal(hits.results[0]?.tainted, false);

    // Seed an on-disk markdown file with an out-of-root evidence_path; reconcile must skip it.
    const badEvMd = serializeMarkdownWithFrontmatter(
      {
        id: "mem-bad-reconcile-ev",
        timestamp: "2026-12-06T11:00:00Z",
        tags: ["project:narin", "topic:audit", "severity:warn"],
        source: "local_script",
        project_id: "narin",
        evidence_path: "/etc/passwd.log"
      },
      "\n# Bad Evidence Path\n\nbad_reconcile_ev_token\n"
    );
    fs.writeFileSync(path.join(memoryRoot, "bad-ev.md"), badEvMd, "utf8");

    const rec = await store.reconcileStartupMicroBatches();
    assert.equal(rec.skippedInvalid, 1);
    assert.equal(search.search({ query: "bad_reconcile_ev_token" }).total_returned, 0);
  });
});
