import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  SqliteBusyError,
  StorageError,
  TestClock,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import { openDbSession } from "./db.ts";

function createNoopLogger(): Logger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    critical() {}
  };
}

describe("01/db openDbSession", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];

  function makeTempDb(): { readonly dir: string; readonly dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    return { dir, dbPath: path.join(dir, "state.db") };
  }

  afterEach(() => {
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies all 8 mandatory startup PRAGMAs", () => {
    const { dbPath } = makeTempDb();
    const session = openDbSession({ dbPath, clock: new TestClock(1_700_000_000_000), logger: createNoopLogger() });
    sessions.push(session);

    assert.equal(session.pragma<{ journal_mode: string }>("journal_mode").journal_mode, "wal");
    assert.equal(session.pragma<{ synchronous: number }>("synchronous").synchronous, 2);
    assert.equal(session.pragma<{ timeout: number }>("busy_timeout").timeout, 5000);
    assert.equal(session.pragma<{ cache_size: number }>("cache_size").cache_size, -2000);
    assert.equal(session.pragma<{ temp_store: number }>("temp_store").temp_store, 1);
    assert.equal(session.pragma<{ mmap_size: number }>("mmap_size").mmap_size, 0);
    assert.equal(session.pragma<{ journal_size_limit: number }>("journal_size_limit").journal_size_limit, 16777216);
    assert.equal(session.pragma<{ foreign_keys: number }>("foreign_keys").foreign_keys, 1);
  });

  it("executes withWriteTx via BEGIN IMMEDIATE and supports SAVEPOINT re-entrancy", () => {
    const { dbPath } = makeTempDb();
    const session = openDbSession({ dbPath });
    sessions.push(session);

    session.withWriteTx((tx) => {
      tx.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL) STRICT;");
    });

    session.withWriteTx((outerTx) => {
      outerTx.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run(1, "outer");

      assert.throws(() => {
        session.withWriteTx((innerTx) => {
          innerTx.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run(2, "inner-rolled-back");
          throw new Error("boom");
        });
      }, /boom/);

      // Second connection cannot acquire BEGIN IMMEDIATE while outerTx is active.
      const contender = new DatabaseSync(dbPath, { timeout: 0 });
      try {
        assert.throws(() => {
          contender.exec("BEGIN IMMEDIATE");
        }, /database is locked/);
      } finally {
        contender.close();
      }
    });

    const rows = session.withReadTx((tx) => tx.prepare("SELECT id, val FROM items ORDER BY id").all());
    assert.deepEqual(rows.map((r) => ({ id: r["id"], val: r["val"] })), [{ id: 1, val: "outer" }]);
  });

  it("throws StorageError and rolls back when a Promise/thenable is returned inside withWriteTx or withReadTx", () => {
    const { dbPath } = makeTempDb();
    const session = openDbSession({ dbPath });
    sessions.push(session);

    session.withWriteTx((tx) => {
      tx.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL) STRICT;");
    });

    assert.throws(() => {
      session.withWriteTx((tx) => {
        tx.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run(1, "should-rollback");
        return Promise.resolve("async-disallowed");
      });
    }, StorageError);

    assert.throws(() => {
      session.withReadTx(() => Promise.resolve("async-read-disallowed"));
    }, StorageError);

    const rows = session.withReadTx((tx) => tx.prepare("SELECT * FROM items").all());
    assert.equal(rows.length, 0);
  });

  it("maps SQLITE_BUSY to SqliteBusyError and guards write-inside-read and closed sessions", () => {
    const { dbPath } = makeTempDb();
    const session = openDbSession({ dbPath });
    sessions.push(session);

    session.withWriteTx((tx) => {
      tx.exec("CREATE TABLE items (id INTEGER PRIMARY KEY) STRICT;");
    });

    assert.throws(() => {
      session.withReadTx(() => {
        session.withWriteTx(() => {});
      });
    }, StorageError);

    // Hold write lock on external connection and drop busy_timeout to 0 on session to trigger SQLITE_BUSY immediately.
    const blocker = new DatabaseSync(dbPath);
    blocker.exec("BEGIN IMMEDIATE; INSERT INTO items (id) VALUES (1);");
    session.pragma("busy_timeout = 0");
    try {
      assert.throws(() => {
        session.withWriteTx((tx) => {
          tx.prepare("INSERT INTO items (id) VALUES (2)").run();
        });
      }, SqliteBusyError);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }

    session.close();
    session.close(); // idempotent
    assert.throws(() => session.withReadTx(() => 1), StorageError);
  });

  it("enforces PRAGMA query_only = ON inside withReadTx and restores OFF for subsequent withWriteTx", () => {
    const { dbPath } = makeTempDb();
    const session = openDbSession({ dbPath });
    sessions.push(session);

    session.withWriteTx((tx) => {
      tx.exec("CREATE TABLE ro_check (id INTEGER PRIMARY KEY) STRICT;");
    });

    assert.throws(
      () =>
        session.withReadTx((tx) => {
          tx.prepare("INSERT INTO ro_check (id) VALUES (1)").run();
        }),
      StorageError
    );

    session.withWriteTx((tx) => {
      tx.prepare("INSERT INTO ro_check (id) VALUES (2)").run();
    });
    const rows = session.withReadTx((tx) => tx.prepare("SELECT id FROM ro_check").all()) as Array<{ id: number }>;
    assert.deepEqual(
      rows.map((r) => ({ id: r.id })),
      [{ id: 2 }]
    );
  });
});
