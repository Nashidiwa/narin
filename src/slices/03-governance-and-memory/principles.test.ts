import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ApprovalError, TestClock, ValidationError, type Logger } from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import { parsePrinciplesMarkdown } from "./frontmatter-schemas.ts";
import { MAX_ROLLING_PRECEDENTS_LINES, createPrecedentGovernance } from "./principles.ts";

describe("03/principles createPrecedentGovernance", () => {
  const tempDirs: string[] = [];

  function makeEnv(rollingLines: readonly string[] = [
    "- [2026-11-28] Always require a verified 512-byte offset-0 evidence header before COMPLETED."
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-principles-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "state.db");
    const principlesPath = path.join(dir, "principles.md");

    const initialContent = [
      "# Sentinel Operational Principles",
      "",
      "## Core Rules",
      "",
      "1. Never exceed the < 1 GB RAM envelope or bypass MemoryMax=256M limits.",
      "2. Never use O_APPEND on evidence logs or /tmp/evidence paths.",
      "",
      "## Rolling Precedents",
      "",
      ...(rollingLines.length > 0 ? [...rollingLines, ""] : [])
    ].join("\n");

    fs.writeFileSync(principlesPath, initialContent, "utf8");
    const session = openDbSession({ dbPath });
    runMigrations(session);

    const logs: { level: string; message: string; meta?: Record<string, unknown> }[] = [];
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

    return { dir, principlesPath, initialContent, session, logger, logs };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("stages PENDING precedents without mutating principles.md and lists pending items", () => {
    const { principlesPath, initialContent, session, logger } = makeEnv();
    try {
      const clock = new TestClock(1_795_846_530_000);
      const gov = createPrecedentGovernance({ principlesPath, session, clock, logger });

      assert.ok(gov.readCoreRules().includes("1. Never exceed the < 1 GB RAM envelope"));
      assert.equal(gov.readRollingPrecedents().length, 1);

      const staged = gov.submitPrecedent({
        rule_text: "[2026-11-29] Treat workstation sleep clock jumps above 15000 ms as PAUSED_SLEEP.",
        rationale: "Laptop suspend pauses wall-clock timers without indicating quota exhaustion."
      });

      assert.equal(staged.status, "PENDING");
      assert.equal(staged.decided_by, null);
      assert.equal(staged.decided_at, null);
      assert.equal(staged.created_at, 1_795_846_530_000);
      assert.equal(fs.readFileSync(principlesPath, "utf8"), initialContent);

      const pending = gov.listPendingPrecedents();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.proposal_id, staged.proposal_id);

      assert.throws(
        () =>
          gov.submitPrecedent({
            rule_text: "# forbidden heading",
            rationale: "Valid rationale length for test."
          }),
        ValidationError
      );
    } finally {
      session.close();
    }
  });

  it("approves PENDING precedent atomically, preserves Core Rules byte-identically, and logs audit", () => {
    const { dir, principlesPath, initialContent, session, logger, logs } = makeEnv();
    try {
      const clock = new TestClock(1_795_846_530_000);
      const gov = createPrecedentGovernance({ principlesPath, session, clock, logger });
      const beforeParsed = parsePrinciplesMarkdown(initialContent);

      const staged = gov.submitPrecedent({
        rule_text: "[2026-11-29] Never replay outbox rows with external_ack_at IS NOT NULL.",
        rationale: "Prevents duplicate outbound notifications across crash recovery."
      });

      clock.advanceBy(5_000);
      const approved = gov.approvePrecedent(staged.proposal_id, "operator-alice");
      assert.equal(approved.status, "APPROVED");
      assert.equal(approved.decided_by, "operator-alice");
      assert.equal(approved.decided_at, 1_795_846_535_000);
      assert.equal(gov.listPendingPrecedents().length, 0);

      const afterRaw = fs.readFileSync(principlesPath, "utf8");
      const afterParsed = parsePrinciplesMarkdown(afterRaw);
      assert.equal(afterParsed.preamble, beforeParsed.preamble);
      assert.equal(afterParsed.coreRulesSection, beforeParsed.coreRulesSection);
      assert.equal(afterParsed.rollingPrecedentsLines.length, 2);
      assert.equal(
        afterParsed.rollingPrecedentsLines[1],
        "- [2026-11-29] Never replay outbox rows with external_ack_at IS NOT NULL."
      );

      // Verify zero stray temp files left in directory.
      const files = fs.readdirSync(dir);
      assert.equal(files.some((name) => name.includes(".tmp.")), false);
      assert.ok(logs.some((entry) => entry.level === "info" && entry.message.includes("approved")));

      // Re-approving non-PENDING proposal fails with ApprovalError.
      assert.throws(
        () => gov.approvePrecedent(staged.proposal_id, "operator-alice"),
        ApprovalError
      );
      assert.throws(
        () => gov.rejectPrecedent(staged.proposal_id, "operator-alice"),
        ApprovalError
      );
    } finally {
      session.close();
    }
  });

  it("deduplicates existing bullets on crash-idempotent approval and prunes oldest past 70 lines", () => {
    const seededLines = Array.from(
      { length: MAX_ROLLING_PRECEDENTS_LINES },
      (_, idx) => `- [2026-11-01] Seeded precedent number ${idx + 1}.`
    );
    const { principlesPath, initialContent, session, logger } = makeEnv(seededLines);
    try {
      const clock = new TestClock(1_795_846_600_000);
      const gov = createPrecedentGovernance({ principlesPath, session, clock, logger });
      const beforeParsed = parsePrinciplesMarkdown(initialContent);

      // 1. Duplicate rule already present in principles.md (e.g. crash between rename and DB commit).
      const dupStaged = gov.submitPrecedent({
        rule_text: "[2026-11-01] Seeded precedent number 70.",
        rationale: "Crash idempotency test for already-applied precedent bullet."
      });
      const dupApproved = gov.approvePrecedent(dupStaged.proposal_id, "operator-bob");
      assert.equal(dupApproved.status, "APPROVED");
      const afterDup = gov.readRollingPrecedents();
      assert.equal(afterDup.length, MAX_ROLLING_PRECEDENTS_LINES);
      assert.equal(afterDup[0], "- [2026-11-01] Seeded precedent number 1.");

      // 2. New 71st rule prunes oldest line (#1) while preserving Core Rules byte-identically.
      const overflowStaged = gov.submitPrecedent({
        rule_text: "[2026-11-30] Newest precedent rule seventy-one.",
        rationale: "Verifies FIFO pruning when exceeding the 70-line rolling cap."
      });
      const overflowApproved = gov.approvePrecedent(overflowStaged.proposal_id, "operator-bob");
      assert.equal(overflowApproved.status, "APPROVED");

      const afterOverflowRaw = fs.readFileSync(principlesPath, "utf8");
      const afterOverflowParsed = parsePrinciplesMarkdown(afterOverflowRaw);
      assert.equal(afterOverflowParsed.coreRulesSection, beforeParsed.coreRulesSection);
      assert.equal(afterOverflowParsed.rollingPrecedentsLines.length, MAX_ROLLING_PRECEDENTS_LINES);
      assert.equal(afterOverflowParsed.rollingPrecedentsLines[0], "- [2026-11-01] Seeded precedent number 2.");
      assert.equal(
        afterOverflowParsed.rollingPrecedentsLines[MAX_ROLLING_PRECEDENTS_LINES - 1],
        "- [2026-11-30] Newest precedent rule seventy-one."
      );
    } finally {
      session.close();
    }
  });

  it("rejects PENDING precedents without modifying principles.md and rejects unknown IDs", () => {
    const { principlesPath, initialContent, session, logger } = makeEnv();
    try {
      const clock = new TestClock(1_795_846_700_000);
      const gov = createPrecedentGovernance({ principlesPath, session, clock, logger });

      assert.throws(() => gov.approvePrecedent("prop_missing", "operator"), ApprovalError);
      assert.throws(() => gov.rejectPrecedent("prop_missing", "operator"), ApprovalError);

      const staged = gov.submitPrecedent({
        rule_text: "[2026-11-29] Reject this speculative rule proposal.",
        rationale: "Verifies rejection leaves principles.md untouched."
      });
      clock.advanceBy(1_000);
      const rejected = gov.rejectPrecedent(staged.proposal_id, "operator-carol");
      assert.equal(rejected.status, "REJECTED");
      assert.equal(rejected.decided_by, "operator-carol");
      assert.equal(rejected.decided_at, 1_795_846_701_000);
      assert.equal(fs.readFileSync(principlesPath, "utf8"), initialContent);
      assert.equal(gov.listPendingPrecedents().length, 0);

      assert.throws(() => gov.approvePrecedent(staged.proposal_id, "operator-carol"), ApprovalError);

      assert.throws(
        () =>
          gov.submitPrecedent({
            source_task_id: "nonexistent-task-fk",
            rule_text: "[2026-11-29] Reject invalid foreign key references cleanly.",
            rationale: "Ensures SQLite FOREIGN KEY constraint failures map to ValidationError."
          }),
        ValidationError
      );
    } finally {
      session.close();
    }
  });
});
