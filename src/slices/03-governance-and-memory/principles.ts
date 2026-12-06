import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import {
  ApprovalError,
  StorageError,
  SystemClock,
  ValidationError,
  generateUuidV7,
  type Clock,
  type DbSession,
  type Logger,
  type PrecedentGovernancePort,
  type PrecedentProposalInput,
  type PrecedentRecord
} from "../../shared/index.ts";
import { fsyncDirSafe } from "../01-runtime-and-storage/index.ts";
import { ProposedPrecedentSchema, parsePrinciplesMarkdown } from "./frontmatter-schemas.ts";

export const MAX_ROLLING_PRECEDENTS_LINES = 70;

const PrecedentProposalInputSchema = z.object({
  rule_text: ProposedPrecedentSchema.shape.rule_text,
  rationale: ProposedPrecedentSchema.shape.rationale,
  source_task_id: z.string().min(1).optional(),
  source_exec_id: z.string().min(1).optional()
});

const NonEmptyIdSchema = z.string().min(1).max(64);
const DecidedBySchema = z.string().min(1).max(128);

export type CreatePrecedentGovernanceOptions = {
  readonly principlesPath: string;
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

function parsePrecedentRow(row: unknown): PrecedentRecord {
  const parsed = ProposedPrecedentSchema.safeParse(row);
  if (!parsed.success) {
    throw new StorageError(`Corrupted proposed_precedents row: ${parsed.error.message}`);
  }
  return parsed.data;
}

function stripBulletPrefix(line: string): string {
  return line.trim().replace(/^-\s+/, "");
}

function formatPrecedentBullet(ruleText: string): string {
  const normalized = stripBulletPrefix(ruleText);
  return `- ${normalized}`;
}

function writeFileAtomicallySync(targetPath: string, contentUtf8: string): void {
  const dir = path.dirname(targetPath);
  const tmpPath = `${targetPath}.tmp.${crypto.randomUUID()}`;
  const buf = Buffer.from(contentUtf8, "utf8");
  let fd: number | undefined;

  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tmpPath, targetPath);
    fsyncDirSafe(dir);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw new StorageError(`Failed atomic write to "${targetPath}": ${err instanceof Error ? err.message : String(err)}`, {
      cause: err
    });
  }
}

function readPrinciplesFile(principlesPath: string): ReturnType<typeof parsePrinciplesMarkdown> {
  let rawText: string;
  try {
    rawText = fs.readFileSync(principlesPath, "utf8");
  } catch (err) {
    throw new StorageError(`Failed to read principles.md at "${principlesPath}"`, { cause: err });
  }
  return parsePrinciplesMarkdown(rawText);
}

/**
 * Creates a FORK-4 staged Rolling Precedents governance service backed by proposed_precedents and principles.md.
 */
export function createPrecedentGovernance(
  options: CreatePrecedentGovernanceOptions
): PrecedentGovernancePort {
  const clock = options.clock ?? new SystemClock();
  const { principlesPath, session, logger } = options;

  return {
    readCoreRules(): string {
      const parsed = readPrinciplesFile(principlesPath);
      return parsed.coreRulesSection.trimEnd();
    },

    readRollingPrecedents(): readonly string[] {
      const parsed = readPrinciplesFile(principlesPath);
      return parsed.rollingPrecedentsLines;
    },

    submitPrecedent(input: PrecedentProposalInput): PrecedentRecord {
      const parsedInput = PrecedentProposalInputSchema.safeParse(input);
      if (!parsedInput.success) {
        throw new ValidationError(`Invalid precedent proposal: ${parsedInput.error.message}`, {
          details: { issues: parsedInput.error.issues }
        });
      }

      const nowMs = clock.nowMs();
      const proposalId = `prop_${generateUuidV7(nowMs)}`;
      const sourceTaskId = parsedInput.data.source_task_id ?? null;
      const sourceExecId = parsedInput.data.source_exec_id ?? null;

      try {
        session.withWriteTx((tx) => {
          tx.prepare(
            `INSERT INTO proposed_precedents (
              proposal_id,
              source_task_id,
              source_exec_id,
              rule_text,
              rationale,
              status,
              decided_by,
              decided_at,
              created_at
            ) VALUES (?, ?, ?, ?, ?, 'PENDING', NULL, NULL, ?)`
          ).run(
            proposalId,
            sourceTaskId,
            sourceExecId,
            parsedInput.data.rule_text,
            parsedInput.data.rationale,
            nowMs
          );
        });
      } catch (err) {
        if (err instanceof ValidationError) {
          throw err;
        }
        const causeMsg =
          err instanceof Error && err.cause instanceof Error
            ? err.cause.message
            : typeof (err as { cause?: { message?: unknown } })?.cause?.message === "string"
              ? String((err as { cause: { message: string } }).cause.message)
              : "";
        const msg = `${err instanceof Error ? err.message : String(err)} ${causeMsg}`.trim();
        if (msg.includes("FOREIGN KEY constraint failed") || msg.includes("CHECK constraint failed")) {
          throw new ValidationError(`Precedent proposal violates database constraints: ${msg}`, { cause: err });
        }
        if (err instanceof StorageError) {
          throw err;
        }
        throw new StorageError(`Failed to persist precedent proposal: ${msg}`, { cause: err });
      }

      logger?.info("Precedent proposal staged as PENDING", {
        proposal_id: proposalId,
        source_task_id: sourceTaskId,
        source_exec_id: sourceExecId
      });

      return {
        proposal_id: proposalId,
        source_task_id: sourceTaskId,
        source_exec_id: sourceExecId,
        rule_text: parsedInput.data.rule_text,
        rationale: parsedInput.data.rationale,
        status: "PENDING",
        decided_by: null,
        decided_at: null,
        created_at: nowMs
      };
    },

    approvePrecedent(proposalId: string, decidedBy: string): PrecedentRecord {
      const idCheck = NonEmptyIdSchema.safeParse(proposalId);
      if (!idCheck.success) {
        throw new ValidationError(`Invalid proposalId: ${idCheck.error.message}`);
      }
      const actorCheck = DecidedBySchema.safeParse(decidedBy);
      if (!actorCheck.success) {
        throw new ValidationError(`Invalid decidedBy: ${actorCheck.error.message}`);
      }

      const existing = session.withReadTx((tx) => {
        const row = tx
          .prepare(
            `SELECT proposal_id, source_task_id, source_exec_id, rule_text, rationale, status, decided_by, decided_at, created_at
             FROM proposed_precedents
             WHERE proposal_id = ?`
          )
          .get(idCheck.data);
        return row ? parsePrecedentRow(row) : undefined;
      });

      if (!existing) {
        throw new ApprovalError(`Precedent proposal "${idCheck.data}" was not found`, {
          code: "PRECEDENT_NOT_FOUND"
        });
      }
      if (existing.status !== "PENDING") {
        throw new ApprovalError(
          `Precedent proposal "${idCheck.data}" has status "${existing.status}" and cannot be approved`,
          { code: "PRECEDENT_NOT_PENDING" }
        );
      }

      const parsedDoc = readPrinciplesFile(principlesPath);
      const bullet = formatPrecedentBullet(existing.rule_text);
      const normalizedTarget = stripBulletPrefix(bullet);
      const alreadyPresent = parsedDoc.rollingPrecedentsLines.some(
        (line) => stripBulletPrefix(line) === normalizedTarget
      );

      let nextRollingLines: readonly string[];
      if (alreadyPresent) {
        nextRollingLines = parsedDoc.rollingPrecedentsLines;
      } else {
        const appended = [...parsedDoc.rollingPrecedentsLines, bullet];
        nextRollingLines =
          appended.length > MAX_ROLLING_PRECEDENTS_LINES
            ? appended.slice(appended.length - MAX_ROLLING_PRECEDENTS_LINES)
            : appended;

        const rollingBody = nextRollingLines.length > 0 ? `${nextRollingLines.join("\n")}\n` : "";
        const nextFileContent = `${parsedDoc.preamble}${parsedDoc.coreRulesSection}## Rolling Precedents\n\n${rollingBody}`;
        writeFileAtomicallySync(principlesPath, nextFileContent);
      }

      const decidedAt = clock.nowMs();
      const updated = session.withWriteTx((tx) => {
        const result = tx
          .prepare(
            `UPDATE proposed_precedents
             SET status = 'APPROVED', decided_by = ?, decided_at = ?
             WHERE proposal_id = ? AND status = 'PENDING'`
          )
          .run(actorCheck.data, decidedAt, idCheck.data);

        if (Number(result.changes) !== 1) {
          throw new ApprovalError(
            `Precedent proposal "${idCheck.data}" is no longer PENDING and cannot be approved`,
            { code: "PRECEDENT_NOT_PENDING" }
          );
        }

        const row = tx
          .prepare(
            `SELECT proposal_id, source_task_id, source_exec_id, rule_text, rationale, status, decided_by, decided_at, created_at
             FROM proposed_precedents
             WHERE proposal_id = ?`
          )
          .get(idCheck.data);
        return parsePrecedentRow(row);
      });

      logger?.info("Precedent proposal approved", {
        proposal_id: updated.proposal_id,
        decided_by: actorCheck.data,
        decided_at: decidedAt,
        deduplicated: alreadyPresent,
        rolling_count: nextRollingLines.length
      });

      return updated;
    },

    rejectPrecedent(proposalId: string, decidedBy: string): PrecedentRecord {
      const idCheck = NonEmptyIdSchema.safeParse(proposalId);
      if (!idCheck.success) {
        throw new ValidationError(`Invalid proposalId: ${idCheck.error.message}`);
      }
      const actorCheck = DecidedBySchema.safeParse(decidedBy);
      if (!actorCheck.success) {
        throw new ValidationError(`Invalid decidedBy: ${actorCheck.error.message}`);
      }

      const decidedAt = clock.nowMs();
      const updated = session.withWriteTx((tx) => {
        const existingRow = tx
          .prepare(
            `SELECT proposal_id, source_task_id, source_exec_id, rule_text, rationale, status, decided_by, decided_at, created_at
             FROM proposed_precedents
             WHERE proposal_id = ?`
          )
          .get(idCheck.data);
        if (!existingRow) {
          throw new ApprovalError(`Precedent proposal "${idCheck.data}" was not found`, {
            code: "PRECEDENT_NOT_FOUND"
          });
        }
        const existing = parsePrecedentRow(existingRow);
        if (existing.status !== "PENDING") {
          throw new ApprovalError(
            `Precedent proposal "${idCheck.data}" has status "${existing.status}" and cannot be rejected`,
            { code: "PRECEDENT_NOT_PENDING" }
          );
        }

        tx.prepare(
          `UPDATE proposed_precedents
           SET status = 'REJECTED', decided_by = ?, decided_at = ?
           WHERE proposal_id = ? AND status = 'PENDING'`
        ).run(actorCheck.data, decidedAt, idCheck.data);

        const row = tx
          .prepare(
            `SELECT proposal_id, source_task_id, source_exec_id, rule_text, rationale, status, decided_by, decided_at, created_at
             FROM proposed_precedents
             WHERE proposal_id = ?`
          )
          .get(idCheck.data);
        return parsePrecedentRow(row);
      });

      logger?.info("Precedent proposal rejected", {
        proposal_id: updated.proposal_id,
        decided_by: actorCheck.data,
        decided_at: decidedAt
      });

      return updated;
    },

    listPendingPrecedents(): readonly PrecedentRecord[] {
      return session.withReadTx((tx) => {
        const rows = tx
          .prepare(
            `SELECT proposal_id, source_task_id, source_exec_id, rule_text, rationale, status, decided_by, decided_at, created_at
             FROM proposed_precedents
             WHERE status = 'PENDING'
             ORDER BY created_at ASC, proposal_id ASC`
          )
          .all();
        return rows.map((row) => parsePrecedentRow(row));
      });
    }
  };
}
