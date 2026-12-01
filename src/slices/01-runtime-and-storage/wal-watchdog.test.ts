import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import type { DbSession, Logger } from "../../shared/index.ts";
import { openDbSession } from "./db.ts";
import { runMigrations } from "./migrations.ts";
import { DEFAULT_WAL_WARN_BYTES, createWalWatchdog } from "./wal-watchdog.ts";

describe("01/wal-watchdog createWalWatchdog", () => {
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

  it("emits CRITICAL when -wal > 32 MiB and busy === 1, and zeroes -wal on TRUNCATE after snapshot closes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "state.db");

    const criticalLogs: Array<{ msg: string; meta: Record<string, unknown> | undefined }> = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
      critical(msg, meta) {
        criticalLogs.push({ msg, meta });
      }
    };

    const session = openDbSession({ dbPath, logger });
    sessions.push(session);
    runMigrations(session);

    // Lower busy_timeout in this test so TRUNCATE returns busy=1 promptly without waiting 5s.
    session.pragma("busy_timeout = 50");

    // Hold an external read snapshot so WAL cannot be truncated past the snapshot.
    const reader = new DatabaseSync(dbPath);
    try {
      reader.exec("BEGIN; SELECT count(*) FROM daemon_meta;");

      // Generate > 32 MiB of WAL frames while reader holds its snapshot.
      const chunk = "x".repeat(32_768);
      session.withWriteTx((tx) => {
        const stmt = tx.prepare(
          "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?)"
        );
        for (let i = 0; i < 1100; i++) {
          stmt.run(`wal_bloat_${i}`, chunk, 1_700_000_000_000 + i);
        }
      });

      const watchdog = createWalWatchdog({
        session,
        dbPath,
        walWarnBytes: DEFAULT_WAL_WARN_BYTES,
        logger
      });

      assert.ok(watchdog.getWalSizeBytes() > DEFAULT_WAL_WARN_BYTES);

      const blockedResult = watchdog.checkpoint("TRUNCATE");
      assert.equal(blockedResult.busy, 1);
      assert.equal(blockedResult.criticalAlert, true);
      assert.equal(criticalLogs.length, 1);
      assert.ok((blockedResult.walBytes) > DEFAULT_WAL_WARN_BYTES);
    } finally {
      reader.exec("COMMIT");
      reader.close();
    }

    const watchdogAfter = createWalWatchdog({
      session,
      dbPath,
      walWarnBytes: DEFAULT_WAL_WARN_BYTES,
      logger
    });
    const cleared = watchdogAfter.checkpointIdle("TRUNCATE");
    assert.equal(cleared.busy, 0);
    assert.equal(cleared.criticalAlert, false);
    assert.equal(cleared.walBytes, 0);
  });
});
