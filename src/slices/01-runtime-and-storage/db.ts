import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import {
  SqliteBusyError,
  StorageError,
  isNarinError,
  type Clock,
  type DbSession,
  type Logger,
  type ReadTx,
  type SqlInputValue,
  type SqlRow,
  type SqlStatement,
  type WriteTx
} from "../../shared/index.ts";

export const MANDATORY_STARTUP_PRAGMAS = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = FULL;",
  "PRAGMA busy_timeout = 5000;",
  "PRAGMA cache_size = -2000;",
  "PRAGMA temp_store = FILE;",
  "PRAGMA mmap_size = 0;",
  "PRAGMA journal_size_limit = 16777216;",
  "PRAGMA foreign_keys = ON;"
] as const;

export type OpenDbSessionOptions = {
  readonly dbPath: string;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

const SQLITE_BUSY_ERRCODE = 5;

function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  return typeof (value as { readonly then?: unknown }).then === "function";
}

function isSqliteBusyError(err: unknown): boolean {
  if (err instanceof SqliteBusyError) {
    return true;
  }
  if (err === null || typeof err !== "object") {
    return false;
  }
  const record = err as {
    readonly errcode?: unknown;
    readonly code?: unknown;
    readonly message?: unknown;
  };
  if (typeof record.errcode === "number" && (record.errcode & 0xff) === SQLITE_BUSY_ERRCODE) {
    return true;
  }
  if (record.code === "SQLITE_BUSY") {
    return true;
  }
  if (typeof record.message === "string") {
    const lower = record.message.toLowerCase();
    return lower.includes("database is locked") || lower.includes("sqlite_busy");
  }
  return false;
}

function mapSqliteError(err: unknown, context: string): never {
  if (isSqliteBusyError(err)) {
    throw new SqliteBusyError(`${context}: SQLite database is busy`, { cause: err });
  }
  if (isNarinError(err)) {
    throw err;
  }
  throw new StorageError(`${context}: ${err instanceof Error ? err.message : String(err)}`, {
    cause: err
  });
}

function wrapStatement(stmt: StatementSync): SqlStatement {
  return {
    run(...params: readonly SqlInputValue[]) {
      try {
        return stmt.run(...(params as readonly SQLInputValue[]));
      } catch (err) {
        mapSqliteError(err, "SQLite statement run failed");
      }
    },
    get(...params: readonly SqlInputValue[]): SqlRow | undefined {
      try {
        return stmt.get(...(params as readonly SQLInputValue[])) as SqlRow | undefined;
      } catch (err) {
        mapSqliteError(err, "SQLite statement get failed");
      }
    },
    all(...params: readonly SqlInputValue[]): SqlRow[] {
      try {
        return stmt.all(...(params as readonly SQLInputValue[])) as SqlRow[];
      } catch (err) {
        mapSqliteError(err, "SQLite statement all failed");
      }
    }
  };
}

function ensureDbParentDir(dbPath: string): void {
  if (dbPath === ":memory:" || dbPath.startsWith("file:")) {
    return;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

/**
 * Opens the single synchronous SQLite connection with mandatory startup PRAGMAs
 * and enforces synchronous BEGIN IMMEDIATE write transactions with SAVEPOINT re-entrancy.
 */
export function openDbSession(options: OpenDbSessionOptions): DbSession {
  const { dbPath, clock, logger } = options;
  ensureDbParentDir(dbPath);

  const db = new DatabaseSync(dbPath, {
    enableForeignKeyConstraints: true,
    timeout: 5000
  });

  try {
    for (const pragmaSql of MANDATORY_STARTUP_PRAGMAS) {
      db.exec(pragmaSql);
    }
  } catch (err) {
    db.close();
    mapSqliteError(err, "Failed to apply mandatory SQLite startup PRAGMAs");
  }

  let closed = false;
  let writeDepth = 0;
  let readDepth = 0;
  let savepointSeq = 0;

  const assertOpen = (): void => {
    if (closed) {
      throw new StorageError("Database session is closed");
    }
  };

  const readTx: ReadTx = {
    prepare(sql: string): SqlStatement {
      assertOpen();
      try {
        return wrapStatement(db.prepare(sql));
      } catch (err) {
        mapSqliteError(err, "SQLite prepare failed");
      }
    }
  };

  const writeTx: WriteTx = {
    prepare(sql: string): SqlStatement {
      return readTx.prepare(sql);
    },
    exec(sql: string): void {
      assertOpen();
      try {
        db.exec(sql);
      } catch (err) {
        mapSqliteError(err, "SQLite exec failed");
      }
    }
  };

  logger?.debug("SQLite DbSession opened", {
    dbPath,
    openedAt: clock?.nowIsoUtc()
  });

  return {
    withReadTx<T>(fn: (tx: ReadTx) => T): T {
      assertOpen();

      // When called inside an active write transaction, reuse the outer BEGIN IMMEDIATE scope.
      if (writeDepth > 0 || readDepth > 0) {
        readDepth++;
        try {
          const result = fn(readTx);
          if (isThenable(result)) {
            throw new StorageError("Asynchronous callback (Promise/thenable) is prohibited inside withReadTx");
          }
          return result;
        } finally {
          readDepth--;
        }
      }

      try {
        db.exec("PRAGMA query_only = ON");
      } catch (err) {
        mapSqliteError(err, "Failed to enable read-only query mode");
      }

      try {
        db.exec("BEGIN DEFERRED");
      } catch (err) {
        try {
          db.exec("PRAGMA query_only = OFF");
        } catch {
          // Ignore secondary pragma reset failure
        }
        mapSqliteError(err, "Failed to begin read transaction");
      }

      readDepth++;
      let rolledBack = false;
      try {
        const result = fn(readTx);
        if (isThenable(result)) {
          rolledBack = true;
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore secondary rollback failure
          }
          throw new StorageError("Asynchronous callback (Promise/thenable) is prohibited inside withReadTx");
        }
        db.exec("COMMIT");
        return result;
      } catch (err) {
        if (!rolledBack) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore secondary rollback failure
          }
        }
        if (isNarinError(err)) {
          throw err;
        }
        mapSqliteError(err, "Read transaction failed");
      } finally {
        readDepth--;
        if (!closed) {
          try {
            db.exec("PRAGMA query_only = OFF");
          } catch {
            // Ignore secondary pragma reset failure
          }
        }
      }
    },

    withWriteTx<T>(fn: (tx: WriteTx) => T): T {
      assertOpen();

      if (readDepth > 0 && writeDepth === 0) {
        throw new StorageError("Cannot start write transaction inside an active read transaction");
      }

      if (writeDepth === 0) {
        try {
          db.exec("BEGIN IMMEDIATE");
        } catch (err) {
          mapSqliteError(err, "Failed to begin immediate write transaction");
        }

        writeDepth++;
        let rolledBack = false;
        try {
          const result = fn(writeTx);
          if (isThenable(result)) {
            rolledBack = true;
            try {
              db.exec("ROLLBACK");
            } catch {
              // Ignore secondary rollback failure
            }
            throw new StorageError("Asynchronous callback (Promise/thenable) is prohibited inside withWriteTx");
          }
          db.exec("COMMIT");
          return result;
        } catch (err) {
          if (!rolledBack) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // Ignore secondary rollback failure
            }
          }
          if (isNarinError(err)) {
            throw err;
          }
          mapSqliteError(err, "Write transaction failed");
        } finally {
          writeDepth--;
        }
      }

      const savepointName = `sp_${savepointSeq++}`;
      try {
        db.exec(`SAVEPOINT ${savepointName}`);
      } catch (err) {
        mapSqliteError(err, `Failed to create savepoint ${savepointName}`);
      }

      writeDepth++;
      let rolledBack = false;
      try {
        const result = fn(writeTx);
        if (isThenable(result)) {
          rolledBack = true;
          try {
            db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
            db.exec(`RELEASE SAVEPOINT ${savepointName}`);
          } catch {
            // Ignore secondary rollback failure
          }
          throw new StorageError("Asynchronous callback (Promise/thenable) is prohibited inside withWriteTx");
        }
        db.exec(`RELEASE SAVEPOINT ${savepointName}`);
        return result;
      } catch (err) {
        if (!rolledBack) {
          try {
            db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
            db.exec(`RELEASE SAVEPOINT ${savepointName}`);
          } catch {
            // Ignore secondary rollback failure
          }
        }
        if (isNarinError(err)) {
          throw err;
        }
        mapSqliteError(err, `Savepoint ${savepointName} failed`);
      } finally {
        writeDepth--;
      }
    },

    pragma<T = unknown>(statement: string): T {
      assertOpen();
      const normalized = statement.trim().replace(/;+$/, "");
      const sql = /^pragma\s+/i.test(normalized) ? normalized : `PRAGMA ${normalized}`;
      try {
        const rows = db.prepare(sql).all() as SqlRow[];
        if (rows.length === 0) {
          return undefined as T;
        }
        if (rows.length === 1) {
          return rows[0] as T;
        }
        return rows as T;
      } catch (err) {
        mapSqliteError(err, `PRAGMA failed: ${sql}`);
      }
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
      logger?.debug("SQLite DbSession closed", {
        dbPath,
        closedAt: clock?.nowIsoUtc()
      });
    }
  };
}
