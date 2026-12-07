import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ConflictError,
  DiskSpaceError,
  EvidenceError,
  PathTraversalError,
  TestClock,
  ValidationError,
  type Logger
} from "../../shared/index.ts";
import {
  EVIDENCE_TTL_MS,
  HEADER_BYTES,
  MAX_BODY_STREAM_BYTES,
  MAX_EVIDENCE_BYTES,
  TRUNCATION_MARKER,
  TRUNCATION_MARKER_BYTES,
  createEvidenceStore,
  truncateUtf8Safe
} from "./evidence-store.ts";

describe("01/evidence-store createEvidenceStore", () => {
  const tempDirs: string[] = [];

  function makeEvidenceDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("writes 512-byte header, patches bytes 0..63 on finalize without corrupting offset 512 body, and verifies header", () => {
    const dir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);
    const store = createEvidenceStore({ evidenceDir: dir, clock });

    const writer = store.openWriter("exec-001", "git status --short");
    assert.throws(() => store.verifyEvidenceHeader(writer.filePath), EvidenceError);

    const payload = "line-1\nline-2\n";
    assert.equal(writer.write(Buffer.from(payload, "utf8")), true);
    clock.advanceBy(2500);
    writer.finalize(0);

    const verified = store.verifyEvidenceHeader(writer.filePath);
    assert.equal(verified.exitCode, 0);
    assert.equal(verified.timestampIso, clock.nowIsoUtc());
    assert.equal(verified.command, "git status --short");
    assert.equal(verified.byteSize, HEADER_BYTES + Buffer.byteLength(payload, "utf8"));

    const raw = fs.readFileSync(writer.filePath);
    assert.equal(raw.subarray(HEADER_BYTES).toString("utf8"), payload);
  });

  it("truncates multi-byte UTF-8 commands cleanly at <= 438 bytes without broken code points", () => {
    const dir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);
    const store = createEvidenceStore({ evidenceDir: dir, clock });

    // 4-byte emoji repeated 120 times = 480 bytes (> 438 bytes), plus newlines that must be sanitized.
    const emoji = "\u{1F680}";
    const emojiCmd = `${emoji.repeat(120)}\n--flag`;
    const truncatedBuf = truncateUtf8Safe(emojiCmd, 438);
    assert.ok(truncatedBuf.length <= 438);
    assert.equal(truncatedBuf.length, 436); // 109 * 4 bytes
    assert.equal(truncatedBuf.toString("utf8").includes("\uFFFD"), false);

    const writer = store.openWriter("exec-utf8", emojiCmd);
    writer.write("ok\n");
    writer.finalize(0);

    const verified = store.verifyEvidenceHeader(writer.filePath);
    assert.equal(verified.command.includes("\uFFFD"), false);
    assert.equal(verified.command, emoji.repeat(109));
  });

  it("enforces exact 2 MiB MAX_EVIDENCE_BYTES cap (2_096_594 body + 46B marker = 2_097_152B)", () => {
    const dir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);
    const store = createEvidenceStore({ evidenceDir: dir, clock });

    const writer = store.openWriter("exec-big", "node stream.js");
    const chunk = Buffer.alloc(65_536, 0x61); // 64 KiB ASCII 'a'
    let keepGoing = true;
    for (let i = 0; i < 40; i++) {
      keepGoing = writer.write(chunk);
      if (!keepGoing) {
        break;
      }
    }
    assert.equal(keepGoing, false);
    assert.equal(writer.truncated, true);
    assert.equal(writer.bodyBytesWritten, MAX_BODY_STREAM_BYTES);

    // Subsequent writes after truncation are ignored.
    assert.equal(writer.write("ignored"), false);
    writer.finalize(137);

    const stat = fs.statSync(writer.filePath);
    assert.equal(stat.size, MAX_EVIDENCE_BYTES);
    assert.equal(
      HEADER_BYTES + MAX_BODY_STREAM_BYTES + TRUNCATION_MARKER_BYTES,
      MAX_EVIDENCE_BYTES
    );

    const tail = fs.readFileSync(writer.filePath).subarray(MAX_EVIDENCE_BYTES - TRUNCATION_MARKER_BYTES);
    assert.equal(tail.toString("utf8"), TRUNCATION_MARKER);
    const verified = store.verifyEvidenceHeader(writer.filePath);
    assert.equal(verified.exitCode, 137);
  });

  it("rejects empty/short files, invalid execIds, and path traversal escapes", () => {
    const dir = makeEvidenceDir();
    const outsideDir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);
    const store = createEvidenceStore({ evidenceDir: dir, clock });

    assert.throws(() => store.openWriter("../escape", "echo hi"), ValidationError);
    assert.throws(() => store.openWriter("exec-1", "   "), ValidationError);

    const zeroPath = path.join(dir, "empty.log");
    fs.writeFileSync(zeroPath, Buffer.alloc(0));
    assert.throws(() => store.verifyEvidenceHeader(zeroPath), EvidenceError);

    const outsideLog = path.join(outsideDir, "outside.log");
    fs.writeFileSync(outsideLog, Buffer.alloc(HEADER_BYTES, 0x20));
    assert.throws(() => store.verifyEvidenceHeader(outsideLog), PathTraversalError);

    // Test symlink escape when OS permits symlink creation without admin elevation.
    const linkPath = path.join(dir, "escape-link.log");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideLog, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may forbid unprivileged symlinks.
    }
    if (symlinkCreated) {
      assert.throws(() => store.verifyEvidenceHeader(linkPath), PathTraversalError);
    }
  });

  it("reaps 14-day TTL and FIFO disk cap, and enforces < 10% statfs guard with emergency prune + DiskSpaceError", () => {
    const dir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);

    const criticalLogs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
      critical(msg) {
        criticalLogs.push(msg);
      }
    };

    let simulatedBavail = 500;
    const simulatedBlocks = 1000;
    const store = createEvidenceStore({
      evidenceDir: dir,
      clock,
      logger,
      statfsFn: () => ({ bavail: simulatedBavail, blocks: simulatedBlocks })
    });

    // Create 3 finalized evidence files with staggered mtimes.
    const paths: string[] = [];
    for (let i = 0; i < 3; i++) {
      const w = store.openWriter(`exec-reap-${i}`, `echo ${i}`);
      w.write("x".repeat(512));
      w.finalize(0);
      const tSec = (clock.nowMs() - (3 - i) * 1_000_000) / 1000;
      fs.utimesSync(w.filePath, tSec, tSec);
      paths.push(w.filePath);
    }

    // Active writer must never be reaped.
    const activeWriter = store.openWriter("exec-active", "sleep 10");

    // FIFO disk cap test (cap = 1500 bytes, each closed file is 1024 bytes -> 2 oldest removed, newest + active kept).
    const removedByCap = store.reapExpired({ nowMs: clock.nowMs(), diskCapBytes: 1500 });
    assert.equal(removedByCap, 2);
    assert.equal(fs.existsSync(paths[0]!), false);
    assert.equal(fs.existsSync(paths[1]!), false);
    assert.equal(fs.existsSync(paths[2]!), true);
    assert.equal(fs.existsSync(activeWriter.filePath), true);

    // 14-day TTL test.
    clock.advanceBy(EVIDENCE_TTL_MS + 10_000);
    const removedByTtl = store.reapExpired({ nowMs: clock.nowMs() });
    assert.equal(removedByTtl, 1);
    assert.equal(fs.existsSync(paths[2]!), false);
    assert.equal(fs.existsSync(activeWriter.filePath), true);
    activeWriter.finalize(0);

    // < 10% free space triggers emergency prune, then throws DiskSpaceError + emits CRITICAL if still < 10%.
    simulatedBavail = 50; // 5%
    assert.throws(() => store.openWriter("exec-oom-disk", "echo fail"), DiskSpaceError);
    assert.equal(criticalLogs.length, 1);
    assert.equal(fs.existsSync(activeWriter.filePath), false);
  });

  it("rejects concurrent openWriter calls targeting the same active evidence file with ConflictError", () => {
    const dir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);
    const store = createEvidenceStore({ evidenceDir: dir, clock });

    const first = store.openWriter("exec-concurrent-1", "echo first");
    first.write("first-output\n");

    assert.throws(
      () => store.openWriter("exec-concurrent-1", "echo second"),
      ConflictError
    );

    first.finalize(0);
    const body = fs.readFileSync(first.filePath, "utf8");
    assert.match(body, /first-output/);
    assert.equal(store.verifyEvidenceHeader(first.filePath).exitCode, 0);
  });

  it("rejects crafted 512-byte evidence files with malformed newline framing", () => {
    const dir = makeEvidenceDir();
    const store = createEvidenceStore({ evidenceDir: dir });
    const badPath = path.join(dir, "malformed-header.log");
    const buf = Buffer.alloc(512, 0x20);
    const l1 = "exit_code: 0           \n";
    const l2 = "timestamp: 2026-01-01T00:00:00.000Z   \n";
    const l3 = "command: echo hi\nextra-line-inside-header";
    buf.write(l1, 0, "ascii");
    buf.write(l2, 24, "ascii");
    buf.write(l3, 64, "ascii");
    buf[511] = 0x0a;
    fs.writeFileSync(badPath, buf);

    assert.throws(
      () => store.verifyEvidenceHeader(badPath),
      (err: unknown) => err instanceof EvidenceError && /line count|framing/i.test(err.message)
    );
  });

  it("trims leading whitespace in command before truncating the 512-byte evidence header", () => {
    const dir = makeEvidenceDir();
    const clock = new TestClock(1_700_000_000_000);
    const store = createEvidenceStore({ evidenceDir: dir, clock });
    const writer = store.openWriter("exec-leading-ws", `${" ".repeat(450)}echo ok`);
    writer.write("ok\n");
    writer.finalize(0);

    const verified = store.verifyEvidenceHeader(writer.filePath);
    assert.equal(verified.exitCode, 0);
    assert.equal(verified.command, "echo ok");
  });
});
