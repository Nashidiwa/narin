import fs from "node:fs";
import {
  ValidationError,
  type DbSession,
  type Logger
} from "../../shared/index.ts";

export const DEFAULT_WAL_WARN_BYTES = 33_554_432; // 32 MiB

export type WalCheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";

export type WalCheckpointResult = {
  readonly mode: WalCheckpointMode;
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly walBytes: number;
  readonly criticalAlert: boolean;
};

export type WalWatchdogOptions = {
  readonly session: DbSession;
  readonly dbPath: string;
  readonly walWarnBytes?: number;
  readonly logger?: Logger;
};

export interface WalWatchdog {
  getWalSizeBytes(): number;
  checkpoint(mode?: WalCheckpointMode): WalCheckpointResult;
  checkpointPassive(): WalCheckpointResult;
  checkpointIdle(mode?: "RESTART" | "TRUNCATE"): WalCheckpointResult;
  runMaintenanceTick(idle?: boolean): WalCheckpointResult;
}

const VALID_MODES = new Set<WalCheckpointMode>(["PASSIVE", "FULL", "RESTART", "TRUNCATE"]);

function isMemoryDbPath(dbPath: string): boolean {
  return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

/**
 * Monitors SQLite WAL size and runs PASSIVE / RESTART / TRUNCATE checkpoints,
 * emitting CRITICAL alerts when WAL exceeds walWarnBytes and checkpointing is blocked.
 */
export function createWalWatchdog(options: WalWatchdogOptions): WalWatchdog {
  const { session, dbPath, logger } = options;
  const walWarnBytes = options.walWarnBytes ?? DEFAULT_WAL_WARN_BYTES;
  if (!Number.isFinite(walWarnBytes) || walWarnBytes <= 0) {
    throw new ValidationError(`walWarnBytes must be a positive finite number, got ${String(walWarnBytes)}`);
  }

  const walPath = isMemoryDbPath(dbPath) ? null : `${dbPath}-wal`;

  const getWalSizeBytes = (): number => {
    if (walPath === null) {
      return 0;
    }
    try {
      return fs.statSync(walPath).size;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return 0;
      }
      throw err;
    }
  };

  const checkpoint = (mode: WalCheckpointMode = "PASSIVE"): WalCheckpointResult => {
    if (!VALID_MODES.has(mode)) {
      throw new ValidationError(`Unsupported WAL checkpoint mode: ${String(mode)}`);
    }

    const row = session.pragma<Record<string, unknown> | undefined>(`wal_checkpoint(${mode})`);
    const busy = Number(row?.["busy"] ?? 0);
    const log = Number(row?.["log"] ?? 0);
    const checkpointed = Number(row?.["checkpointed"] ?? 0);
    const walBytes = getWalSizeBytes();
    const criticalAlert = walBytes > walWarnBytes && busy === 1;

    if (criticalAlert) {
      logger?.critical("SQLite WAL exceeded warning threshold while checkpoint was blocked", {
        dbPath,
        mode,
        walBytes,
        walWarnBytes,
        busy,
        log,
        checkpointed
      });
    } else if (walBytes > walWarnBytes) {
      logger?.warn("SQLite WAL exceeded warning threshold", {
        dbPath,
        mode,
        walBytes,
        walWarnBytes,
        busy,
        log,
        checkpointed
      });
    }

    return {
      mode,
      busy,
      log,
      checkpointed,
      walBytes,
      criticalAlert
    };
  };

  return {
    getWalSizeBytes,
    checkpoint,
    checkpointPassive(): WalCheckpointResult {
      return checkpoint("PASSIVE");
    },
    checkpointIdle(mode: "RESTART" | "TRUNCATE" = "TRUNCATE"): WalCheckpointResult {
      return checkpoint(mode);
    },
    runMaintenanceTick(idle = false): WalCheckpointResult {
      return checkpoint(idle ? "TRUNCATE" : "PASSIVE");
    }
  };
}
