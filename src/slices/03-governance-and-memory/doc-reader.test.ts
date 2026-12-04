import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PathTraversalError, StorageError, ValidationError } from "../../shared/index.ts";
import { createDocReader } from "./doc-reader.ts";

describe("03/doc-reader createDocReader", () => {
  const tempDirs: string[] = [];

  function makeRepoFixture(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "narin-doc-reader-"));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, "agents"), { recursive: true });
    fs.mkdirSync(path.join(root, "playbooks"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory", "external"), { recursive: true });
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });

    fs.writeFileSync(path.join(root, "principles.md"), "line1\nline2\nline3\nline4\n", "utf8");
    fs.writeFileSync(path.join(root, "agents", "liaison.md"), "# Liaison\nHello\n", "utf8");
    fs.writeFileSync(path.join(root, "playbooks", "oom.md"), "a\nb\nc\n", "utf8");
    fs.writeFileSync(path.join(root, "memory", "external", "ext-1.md"), "ext line 1\n", "utf8");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=123\n", "utf8");
    fs.writeFileSync(path.join(root, "state.db"), "sqlite-bytes\n", "utf8");
    fs.writeFileSync(path.join(root, "memory", "secrets.local.md"), "local\n", "utf8");
    fs.writeFileSync(path.join(root, "memory", "draft.md.tmp.1234"), "tmp\n", "utf8");
    fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    return root;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("reads allowed files under /agents, /playbooks, /memory, and principles.md with line slicing and sha256", () => {
    const repoRoot = makeRepoFixture();
    const reader = createDocReader({ repoRoot });

    const principles = reader.readDocs({ path: "principles.md", offset_lines: 2, limit_lines: 2 });
    assert.equal(principles.canonical_path, "principles.md");
    assert.equal(principles.content, "line2\nline3");
    assert.equal(principles.start_line, 2);
    assert.equal(principles.end_line, 3);
    assert.equal(principles.total_lines, 4);
    assert.equal(principles.truncated, true);
    const expectedHash = crypto.createHash("sha256").update("line1\nline2\nline3\nline4\n").digest("hex");
    assert.equal(principles.sha256, expectedHash);

    const agent = reader.readDocs({ path: "/agents/liaison.md" });
    assert.equal(agent.canonical_path, "/agents/liaison.md");
    assert.equal(agent.content, "# Liaison\nHello");
    assert.equal(agent.start_line, 1);
    assert.equal(agent.end_line, 2);
    assert.equal(agent.total_lines, 2);
    assert.equal(agent.truncated, false);

    const ext = reader.readDocs({ path: "/memory/external/ext-1.md" });
    assert.equal(ext.canonical_path, "/memory/external/ext-1.md");
    assert.equal(ext.content, "ext line 1");
  });

  it("handles empty files and out-of-range offsets cleanly", () => {
    const repoRoot = makeRepoFixture();
    fs.writeFileSync(path.join(repoRoot, "memory", "empty.md"), "", "utf8");
    const reader = createDocReader({ repoRoot });

    const emptyRes = reader.readDocs({ path: "memory/empty.md" });
    assert.equal(emptyRes.content, "");
    assert.equal(emptyRes.start_line, 1);
    assert.equal(emptyRes.end_line, 0);
    assert.equal(emptyRes.total_lines, 0);
    assert.equal(emptyRes.truncated, false);

    const pastEnd = reader.readDocs({ path: "/playbooks/oom.md", offset_lines: 99, limit_lines: 10 });
    assert.equal(pastEnd.content, "");
    assert.equal(pastEnd.start_line, 99);
    assert.equal(pastEnd.end_line, 0);
    assert.equal(pastEnd.total_lines, 3);
    assert.equal(pastEnd.truncated, false);
  });

  it("lexically rejects traversal, .env*, *.db*, *.local.md, .git, *.tmp.*, NUL, and disallowed roots", () => {
    const repoRoot = makeRepoFixture();
    const reader = createDocReader({ repoRoot });

    const forbiddenPaths = [
      "../../.env",
      ".env",
      ".ENV.production",
      "agents/.env",
      "state.db",
      "memory/backup.DB-wal",
      "memory/secrets.local.md",
      "memory/SECRETS.LOCAL.MD",
      ".git/HEAD",
      "memory/.GIT/config",
      "memory/draft.md.tmp.1234",
      "agents/evil\0.md",
      "agents/../principles.md",
      "agents\\..\\secrets.txt",
      "C:\\Windows\\win.ini",
      "\\\\server\\share\\file.md",
      "package.json",
      "src/shared/config.ts"
    ];

    for (const badPath of forbiddenPaths) {
      assert.throws(
        () => reader.readDocs({ path: badPath }),
        PathTraversalError,
        `Expected PathTraversalError for ${badPath}`
      );
    }
  });

  it("blocks symlink/junction escapes pointing outside allowed roots", (t) => {
    const repoRoot = makeRepoFixture();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-outside-"));
    tempDirs.push(outsideDir);
    const outsideSecret = path.join(outsideDir, "secret.md");
    fs.writeFileSync(outsideSecret, "top secret", "utf8");

    const reader = createDocReader({ repoRoot });

    // Real OS junction/symlink check when OS/sandbox permits symlink creation.
    const junctionDir = path.join(repoRoot, "memory", "escape-dir");
    try {
      fs.symlinkSync(outsideDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
      assert.throws(
        () => reader.readDocs({ path: "/memory/escape-dir/secret.md" }),
        PathTraversalError
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    const fileSymlink = path.join(repoRoot, "memory", "escape-file.md");
    try {
      fs.symlinkSync(outsideSecret, fileSymlink, "file");
      assert.throws(
        () => reader.readDocs({ path: "/memory/escape-file.md" }),
        PathTraversalError
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    // Deterministic realpath containment check simulating a symlink resolving outside /memory
    // (covers Windows sandboxes where fs.symlinkSync returns EPERM).
    const origRealpathSync = fs.realpathSync;
    const simulatedLinkTarget = path.join(repoRoot, "memory", "simulated-link.md");
    t.mock.method(fs, "realpathSync", (targetPath: fs.PathLike) => {
      if (String(targetPath).endsWith("simulated-link.md")) {
        return outsideSecret;
      }
      return origRealpathSync(targetPath);
    });
    assert.throws(
      () => reader.readDocs({ path: "/memory/simulated-link.md" }),
      PathTraversalError
    );
    assert.ok(simulatedLinkTarget);
  });

  it("enforces maxReadBytes, regular-file check, input schema validation, and missing-doc errors", () => {
    const repoRoot = makeRepoFixture();
    fs.mkdirSync(path.join(repoRoot, "memory", "subdir"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "memory", "big.md"), "x".repeat(256), "utf8");

    const reader = createDocReader({ repoRoot, maxReadBytes: 128 });
    assert.throws(() => reader.readDocs({ path: "/memory/big.md" }), ValidationError);
    assert.throws(() => reader.readDocs({ path: "/memory/subdir" }), ValidationError);
    assert.throws(() => reader.readDocs({ path: "/agents/liaison.md", offset_lines: 0 }), ValidationError);
    assert.throws(() => reader.readDocs({ path: "/agents/liaison.md", limit_lines: 401 }), ValidationError);
    assert.throws(() => reader.readDocs({ path: "/agents/missing.md" }), StorageError);
  });

  it("blocks symlink escapes on principles.md and top-level allowed directories", (t) => {
    const repoRoot = makeRepoFixture();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-outside-root-"));
    tempDirs.push(outsideDir);
    const outsideSecret = path.join(outsideDir, "secret.md");
    fs.writeFileSync(outsideSecret, "root secret", "utf8");

    const reader = createDocReader({ repoRoot });
    const origLstatSync = fs.lstatSync;
    const origRealpathSync = fs.realpathSync;

    // Case 1: principles.md itself is a symlink escaping repoRoot.
    t.mock.method(fs, "lstatSync", (targetPath: fs.PathLike) => {
      const stat = origLstatSync(targetPath);
      if (String(targetPath).endsWith("principles.md")) {
        return {
          ...stat,
          isSymbolicLink: () => true,
          isFile: () => stat.isFile(),
          isDirectory: () => stat.isDirectory()
        } as fs.Stats;
      }
      return stat;
    });
    assert.throws(() => reader.readDocs({ path: "principles.md" }), PathTraversalError);

    t.mock.restoreAll();

    // Case 2: /memory top-level directory resolves outside repoRoot.
    t.mock.method(fs, "realpathSync", (targetPath: fs.PathLike) => {
      if (String(targetPath).endsWith(`${path.sep}memory`)) {
        return outsideDir;
      }
      if (String(targetPath).endsWith(`${path.sep}memory${path.sep}2026-01-01-alpha.md`)) {
        return outsideSecret;
      }
      return origRealpathSync(targetPath);
    });
    assert.throws(() => reader.readDocs({ path: "/memory/2026-01-01-alpha.md" }), PathTraversalError);
  });

  it("propagates DB tainted flag via isMemoryPathTainted for non-external /memory files", () => {
    const repoRoot = makeRepoFixture();
    fs.mkdirSync(path.join(repoRoot, "memory", "projects"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "memory", "projects", "tainted-note.md"), "untrusted note\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "memory", "projects", "clean-note.md"), "clean note\n", "utf8");

    const reader = createDocReader({
      repoRoot,
      isMemoryPathTainted: (canonicalPath) => canonicalPath === "/memory/projects/tainted-note.md"
    });

    assert.equal(reader.readDocs({ path: "/memory/projects/tainted-note.md" }).tainted, true);
    assert.equal(reader.readDocs({ path: "/memory/projects/clean-note.md" }).tainted, false);
    assert.equal(reader.readDocs({ path: "/memory/external/ext-1.md" }).tainted, true);
    assert.equal(reader.readDocs({ path: "principles.md" }).tainted, false);
  });
});
