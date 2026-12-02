import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ValidationError, type DbSession } from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import { createMemorySearch, sanitizeFtsQuery } from "./memory-search.ts";

type SeedRow = {
  readonly fileId: string;
  readonly path: string;
  readonly title: string;
  readonly projectId: string;
  readonly source: "council" | "local_script" | "mcp_external" | "human";
  readonly tainted: 0 | 1;
  readonly tags: readonly string[];
  readonly evidencePath: string | null;
  readonly body: string;
  readonly updatedAt: number;
};

describe("03/memory-search createMemorySearch", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];

  function makeSession(): DbSession {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const session = openDbSession({ dbPath: path.join(dir, "state.db") });
    sessions.push(session);
    runMigrations(session);
    return session;
  }

  function seedMemoryRow(session: DbSession, row: SeedRow): void {
    session.withWriteTx((tx) => {
      tx.prepare(
        "INSERT INTO memory_files (file_id, path, title, project_id, source, tainted, tags_json, evidence_path, verdict_severity, fts_indexed_hash, byte_size, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)"
      ).run(
        row.fileId,
        row.path,
        row.title,
        row.projectId,
        row.source,
        row.tainted,
        JSON.stringify(row.tags),
        row.evidencePath,
        "a".repeat(64),
        Buffer.byteLength(row.body, "utf8"),
        row.updatedAt,
        row.updatedAt
      );
      const inserted = tx
        .prepare("SELECT fts_rowid FROM memory_files WHERE file_id = ?")
        .get(row.fileId) as { readonly fts_rowid: number };
      tx.prepare("INSERT INTO memory_fts (rowid, path, title, tags, body) VALUES (?, ?, ?, ?, ?)").run(
        inserted.fts_rowid,
        row.path,
        row.title,
        row.tags.join(" "),
        row.body
      );
    });
  }

  afterEach(() => {
    while (sessions.length > 0) {
      sessions.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("handles malformed and empty FTS5 queries without throwing ERR_SQLITE_ERROR", () => {
    const session = makeSession();
    seedMemoryRow(session, {
      fileId: "mem-1",
      path: "/memory/2026-11-28-oom.md",
      title: "OOM Audit",
      projectId: "narin",
      source: "council",
      tainted: 0,
      tags: ["project:narin", "topic:ops", "severity:warn"],
      evidencePath: "/var/lib/narin/evidence/exec_01.log",
      body: "Detected oom_kill in memory.events with foo bar baz",
      updatedAt: 1_700_000_000_000
    });

    const searchSvc = createMemorySearch({ session });

    for (const raw of ["", "   ", "*", "()::--", "\"\"\""]) {
      const emptyRes = searchSvc.search({ query: raw });
      assert.deepEqual(emptyRes, {
        results: [],
        total_returned: 0,
        query_sanitized: ""
      });
    }

    const malformed = [
      "foo:bar-baz (AND)",
      "\"unclosed",
      "AND OR NOT NEAR",
      "oom_kill; DROP TABLE memory_files;--"
    ];
    for (const query of malformed) {
      const res = searchSvc.search({ query });
      assert.ok(res.query_sanitized.length > 0);
      assert.equal(res.total_returned, res.results.length);
    }

    assert.equal(sanitizeFtsQuery("oom_kill memory.events"), "\"oom_kill\" \"memory\" \"events\"");
    const hit = searchSvc.search({ query: "oom_kill memory.events" });
    assert.equal(hit.total_returned, 1);
    assert.equal(hit.results[0]?.file_id, "mem-1");
    assert.ok(hit.results[0]?.snippet.includes("[oom_kill]") || hit.results[0]?.snippet.includes("[memory]"));
  });

  it("ranks hits by bm25_score ascending and excludes tainted rows unless include_tainted is true", () => {
    const session = makeSession();
    seedMemoryRow(session, {
      fileId: "mem-low",
      path: "/memory/low.md",
      title: "General note",
      projectId: "narin",
      source: "human",
      tainted: 0,
      tags: ["project:narin", "topic:ops"],
      evidencePath: null,
      body: "Single checkpoint mention among unrelated words alpha beta gamma delta epsilon.",
      updatedAt: 1_700_000_000_100
    });
    seedMemoryRow(session, {
      fileId: "mem-high",
      path: "/memory/high.md",
      title: "WAL Checkpoint Tuning",
      projectId: "narin",
      source: "council",
      tainted: 0,
      tags: ["project:narin", "topic:ops"],
      evidencePath: "/var/lib/narin/evidence/exec_02.log",
      body: "WAL checkpoint checkpoint recovery checkpoint passive truncate.",
      updatedAt: 1_700_000_000_200
    });
    seedMemoryRow(session, {
      fileId: "mem-ext",
      path: "/memory/external/ext-1.md",
      title: "External Checkpoint Alert",
      projectId: "narin",
      source: "mcp_external",
      tainted: 1,
      tags: ["project:narin", "topic:ops"],
      evidencePath: null,
      body: "External checkpoint note from mcp_external.",
      updatedAt: 1_700_000_000_300
    });

    const searchSvc = createMemorySearch({ session });

    const cleanOnly = searchSvc.search({ query: "checkpoint" });
    assert.equal(cleanOnly.total_returned, 2);
    assert.equal(cleanOnly.results[0]?.file_id, "mem-high");
    assert.equal(cleanOnly.results[1]?.file_id, "mem-low");
    assert.ok(cleanOnly.results[0]!.bm25_score <= cleanOnly.results[1]!.bm25_score);
    assert.equal(cleanOnly.results.every((r) => r.tainted === false), true);

    const withTainted = searchSvc.search({ query: "checkpoint", include_tainted: true });
    assert.equal(withTainted.total_returned, 3);
    assert.equal(withTainted.results.some((r) => r.file_id === "mem-ext" && r.tainted === true), true);
  });

  it("filters exactly via json_each tags, project_id, source, and limit", () => {
    const session = makeSession();
    seedMemoryRow(session, {
      fileId: "mem-a",
      path: "/memory/a.md",
      title: "Alpha",
      projectId: "proj-alpha",
      source: "council",
      tainted: 0,
      tags: ["project:alpha", "topic:ops", "severity:warn"],
      evidencePath: null,
      body: "watchdog timeout investigation",
      updatedAt: 1_700_000_000_100
    });
    seedMemoryRow(session, {
      fileId: "mem-b",
      path: "/memory/b.md",
      title: "Beta",
      projectId: "proj-alpha",
      source: "local_script",
      tainted: 0,
      tags: ["project:alpha", "topic:ops-extra", "severity:info"],
      evidencePath: null,
      body: "watchdog timeout investigation",
      updatedAt: 1_700_000_000_200
    });
    seedMemoryRow(session, {
      fileId: "mem-c",
      path: "/memory/c.md",
      title: "Gamma",
      projectId: "proj-beta",
      source: "council",
      tainted: 0,
      tags: ["project:beta", "topic:ops", "severity:warn"],
      evidencePath: null,
      body: "watchdog timeout investigation",
      updatedAt: 1_700_000_000_300
    });

    const searchSvc = createMemorySearch({ session });

    // Exact tag match must not match topic:ops-extra when filtering topic:ops
    const byTag = searchSvc.search({
      query: "watchdog",
      tags: ["topic:ops", "severity:warn"]
    });
    assert.deepEqual(
      byTag.results.map((r) => r.file_id).sort(),
      ["mem-a", "mem-c"]
    );

    const byProjectAndSource = searchSvc.search({
      query: "watchdog",
      project_id: "proj-alpha",
      source: "local_script"
    });
    assert.equal(byProjectAndSource.total_returned, 1);
    assert.equal(byProjectAndSource.results[0]?.file_id, "mem-b");

    const limited = searchSvc.search({
      query: "watchdog",
      limit: 1
    });
    assert.equal(limited.total_returned, 1);
    assert.equal(limited.results.length, 1);
  });

  it("rejects invalid search payloads with ValidationError", () => {
    const session = makeSession();
    const searchSvc = createMemorySearch({ session });

    assert.throws(() => searchSvc.search({}), ValidationError);
    assert.throws(() => searchSvc.search({ query: "ok", limit: 0 }), ValidationError);
    assert.throws(() => searchSvc.search({ query: "ok", limit: 51 }), ValidationError);
    assert.throws(() => searchSvc.search({ query: "ok", source: "unknown" }), ValidationError);
    assert.throws(() => searchSvc.search({ query: "ok", tags: ["badtag"] }), ValidationError);
    assert.throws(() => searchSvc.search({ query: "a".repeat(513) }), ValidationError);
  });
});
