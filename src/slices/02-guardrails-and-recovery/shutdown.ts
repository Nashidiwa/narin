import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SystemClock,
  ValidationError,
  type Clock,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import { fsyncDirSafe, type WalWatchdog } from "../01-runtime-and-storage/index.ts";
import type { LocalChildRunner } from "./child-runner.ts";

export const DEFAULT_SHUTDOWN_DRAIN_GRACE_MS = 5_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 18_000;
export const CLEAN_SHUTDOWN_FILENAME = "CLEAN_SHUTDOWN";

export type ShutdownControllerOptions = {
  readonly session: DbSession;
  readonly childRunner: Pick<LocalChildRunner, "activeCount" | "drain">;
  readonly walWatchdog: Pick<WalWatchdog, "checkpointIdle">;
  readonly stateDir: string;
  readonly clock?: Clock;
  readonly drainGraceMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly logger?: Logger;
  readonly onBeforeDrain?: () => Promise<void> | void;
  readonly onAfterClose?: () => Promise<void> | void;
};

export type ShutdownResult = {
  readonly signalName: string | null;
  readonly completedAtIso: string;
  readonly cleanShutdownPath: string;
  readonly walCheckpointBusy: number;
  readonly walBytesRemaining: number;
};

export interface ShutdownHandler {
  shutdown(signalName?: string): Promise<ShutdownResult>;
  isShuttingDown(): boolean;
  hasCompleted(): boolean;
  registerSignalHandlers(): void;
  unregisterSignalHandlers(): void;
}

function writeAllSync(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written);
  }
}

function writeAtomicCleanShutdownMarker(stateDir: string, content: string): string {
  fs.mkdirSync(stateDir, { recursive: true });
  const targetPath = path.join(stateDir, CLEAN_SHUTDOWN_FILENAME);
  const tempPath = path.join(
    stateDir,
    `.${CLEAN_SHUTDOWN_FILENAME}.tmp.${process.pid}.${crypto.randomUUID()}`
  );

  const flags = fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC;
  const fd = fs.openSync(tempPath, flags, 0o640);
  try {
    writeAllSync(fd, Buffer.from(content, "utf8"));
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Preserve primary write/fsync error
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }

  fs.closeSync(fd);
  try {
    fs.renameSync(tempPath, targetPath);
    fsyncDirSafe(stateDir);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }

  return targetPath;
}

/**
 * Creates an idempotent graceful shutdown controller that drains active local child scripts,
 * truncates the SQLite WAL, atomically writes stateDir/CLEAN_SHUTDOWN, and closes DbSession.
 */
export function createShutdownController(options: ShutdownControllerOptions): ShutdownHandler {
  const { session, childRunner, walWatchdog, stateDir, logger, onBeforeDrain, onAfterClose } = options;
  const clock = options.clock ?? new SystemClock();
  const drainGraceMs = options.drainGraceMs ?? DEFAULT_SHUTDOWN_DRAIN_GRACE_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  if (!Number.isFinite(drainGraceMs) || drainGraceMs < 0) {
    throw new ValidationError(
      `drainGraceMs must be a non-negative finite number, got ${String(drainGraceMs)}`
    );
  }
  if (!Number.isFinite(shutdownTimeoutMs) || shutdownTimeoutMs < 0) {
    throw new ValidationError(
      `shutdownTimeoutMs must be a non-negative finite number, got ${String(shutdownTimeoutMs)}`
    );
  }

  let activeShutdownPromise: Promise<ShutdownResult> | null = null;
  let completed = false;
  let handlersRegistered = false;

  const executeShutdown = async (signalName?: string): Promise<ShutdownResult> => {
    const normalizedSignal = signalName ?? null;
    logger?.info("Initiating graceful shutdown", {
      signalName: normalizedSignal,
      activeChildren: childRunner.activeCount(),
      drainGraceMs
    });

    try {
      if (onBeforeDrain) {
        if (shutdownTimeoutMs > 0) {
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              Promise.resolve().then(() => onBeforeDrain()),
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  logger?.warn("onBeforeDrain exceeded shutdownTimeoutMs; continuing shutdown", {
                    shutdownTimeoutMs
                  });
                  resolve();
                }, shutdownTimeoutMs);
                timer.unref?.();
              })
            ]);
          } finally {
            if (timer !== null) {
              clearTimeout(timer);
            }
          }
        } else {
          await onBeforeDrain();
        }
      }

      await childRunner.drain(drainGraceMs);

      const checkpoint = walWatchdog.checkpointIdle("TRUNCATE");
      const completedAtMs = clock.nowMs();
      const completedAtIso = clock.nowIsoUtc();

      const markerPayload = JSON.stringify({
        signal: normalizedSignal,
        shutdown_at: completedAtIso,
        shutdown_at_ms: completedAtMs,
        wal_checkpoint_busy: checkpoint.busy,
        wal_bytes_remaining: checkpoint.walBytes
      });

      const cleanShutdownPath = writeAtomicCleanShutdownMarker(stateDir, `${markerPayload}\n`);
      session.close();
      completed = true;

      logger?.info("Graceful shutdown completed", {
        signalName: normalizedSignal,
        cleanShutdownPath,
        walCheckpointBusy: checkpoint.busy,
        walBytesRemaining: checkpoint.walBytes
      });

      return {
        signalName: normalizedSignal,
        completedAtIso,
        cleanShutdownPath,
        walCheckpointBusy: checkpoint.busy,
        walBytesRemaining: checkpoint.walBytes
      };
    } finally {
      if (onAfterClose) {
        try {
          await onAfterClose();
        } catch (err) {
          logger?.warn("onAfterClose callback failed", {
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }
  };

  const shutdown = (signalName?: string): Promise<ShutdownResult> => {
    if (activeShutdownPromise !== null) {
      return activeShutdownPromise;
    }
    activeShutdownPromise = executeShutdown(signalName);
    return activeShutdownPromise;
  };

  const onSigterm = (): void => {
    void shutdown("SIGTERM").catch((err) => {
      process.exitCode = 1;
      logger?.error("SIGTERM shutdown handler failed", { error: err });
    });
  };

  const onSigint = (): void => {
    void shutdown("SIGINT").catch((err) => {
      process.exitCode = 1;
      logger?.error("SIGINT shutdown handler failed", { error: err });
    });
  };

  return {
    shutdown,

    isShuttingDown(): boolean {
      return activeShutdownPromise !== null;
    },

    hasCompleted(): boolean {
      return completed;
    },

    registerSignalHandlers(): void {
      if (handlersRegistered) {
        return;
      }
      handlersRegistered = true;
      process.on("SIGTERM", onSigterm);
      process.on("SIGINT", onSigint);
    },

    unregisterSignalHandlers(): void {
      if (!handlersRegistered) {
        return;
      }
      handlersRegistered = false;
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  };
}
