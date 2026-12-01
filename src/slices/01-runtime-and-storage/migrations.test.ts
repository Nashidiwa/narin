import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { TestClock, type DbSession } from "../../shared/index.ts";
import { openDbSession } from "./db.ts";
import { CANONICAL_TABLE_NAMES, SCHEMA_USER_VERSION, runMigrations } from "./migrations.ts";

describe("01/migrations runMigrations", () => {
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

  it("creates strictly the 14 canonical tables, sets user_version=1, creates zero triggers, and is idempotent", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "state.db");

    const clock = new TestClock(1_700_000_123_000);
    const session = openDbSession({ dbPath, clock });
    sessions.push(session);

    const first = runMigrations(session, clock);
    assert.deepEqual(first, {
      previousVersion: 0,
      currentVersion: SCHEMA_USER_VERSION,
      applied: true
    });

    const second = runMigrations(session, clock);
    assert.deepEqual(second, {
      previousVersion: SCHEMA_USER_VERSION,
      currentVersion: SCHEMA_USER_VERSION,
      applied: false
    });

    const userVersion = session.pragma<{ user_version: number }>("user_version").user_version;
    assert.equal(userVersion, 1);

    const tables = session.withReadTx((tx) =>
      tx
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT LIKE 'memory_fts_%'
             AND name != 'sqlite_sequence'
           ORDER BY name ASC`
        )
        .all()
        .map((row) => String(row["name"]))
    );
    assert.deepEqual(tables, [...CANONICAL_TABLE_NAMES].sort());
    assert.equal(tables.length, 14);

    const triggers = session.withReadTx((tx) =>
      tx.prepare("SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'trigger'").get()
    );
    assert.equal(Number(triggers?.["cnt"]), 0);

    const metaRow = session.withReadTx((tx) =>
      tx.prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = 'schema_applied_at'").get()
    );
    assert.equal(metaRow?.["meta_value"], String(1_700_000_123_000));
  });
});
