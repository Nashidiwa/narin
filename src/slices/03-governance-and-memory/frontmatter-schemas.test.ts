import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ValidationError } from "../../shared/index.ts";
import {
  AgentFrontmatterSchema,
  FAST_LIAISON_ALLOWED_TOOLS,
  MemoryFrontmatterSchema,
  PlaybookFrontmatterSchema,
  PrinciplesDocSchema,
  ProposedPrecedentSchema,
  parseMarkdownWithFrontmatter,
  parsePrinciplesMarkdown,
  serializeMarkdownWithFrontmatter
} from "./frontmatter-schemas.ts";

describe("03/frontmatter-schemas", () => {
  it("validates fast liaison agent frontmatter and rejects mutating tools on fast tier", () => {
    const validMd = [
      "---",
      "id: liaison",
      "name: Sentinel Liaison",
      "role: liaison",
      "default_tier: fast",
      "allowed_tools:",
      ...FAST_LIAISON_ALLOWED_TOOLS.map((t) => `  - ${t}`),
      "triggers:",
      "  - discord_mention",
      "enabled: true",
      "version: 1",
      "---",
      "",
      "# Sentinel Liaison",
      "Body text."
    ].join("\n");

    const parsed = parseMarkdownWithFrontmatter(validMd, AgentFrontmatterSchema);
    assert.equal(parsed.frontmatter.id, "liaison");
    assert.equal(parsed.frontmatter.default_tier, "fast");
    assert.deepEqual(parsed.frontmatter.allowed_tools, [...FAST_LIAISON_ALLOWED_TOOLS]);
    assert.equal(parsed.body, "\n# Sentinel Liaison\nBody text.");

    const forbiddenFastMd = validMd.replace("  - escalate_turn", "  - dispatch_workstation");
    assert.throws(
      () => parseMarkdownWithFrontmatter(forbiddenFastMd, AgentFrontmatterSchema),
      (err) => err instanceof ValidationError && err.message.includes("forbidden on fast tier")
    );

    const mediumWithDispatchMd = forbiddenFastMd.replace("default_tier: fast", "default_tier: medium");
    const mediumParsed = parseMarkdownWithFrontmatter(mediumWithDispatchMd, AgentFrontmatterSchema);
    assert.equal(mediumParsed.frontmatter.default_tier, "medium");
    assert.ok(mediumParsed.frontmatter.allowed_tools.includes("dispatch_workstation"));
  });

  it("handles UTF-8 BOM and CRLF line endings cleanly", () => {
    const crlfWithBom =
      "\uFEFF---\r\n" +
      "id: oom-recovery\r\n" +
      "title: Cgroup OOM Event Recovery Procedure\r\n" +
      "domain: runtime-storage\r\n" +
      "severity: critical\r\n" +
      "triggers:\r\n" +
      "  - cgroup_oom_kill_increment\r\n" +
      "required_evidence: true\r\n" +
      "version: 2\r\n" +
      "---\r\n" +
      "# Heading\r\nLine 2\r\n";

    const parsed = parseMarkdownWithFrontmatter(crlfWithBom, PlaybookFrontmatterSchema);
    assert.equal(parsed.frontmatter.id, "oom-recovery");
    assert.equal(parsed.frontmatter.severity, "critical");
    assert.equal(parsed.body, "# Heading\nLine 2\n");
    assert.equal(parsed.rawFrontmatter.includes("\r"), false);
  });

  it("validates MemoryFrontmatterSchema and ProposedPrecedentSchema and round-trips serialization", () => {
    const memoryFm = {
      id: "mem-2026-11-28-oom-audit",
      timestamp: "2026-11-28T06:10:00Z",
      tags: ["project:narin", "topic:ops", "severity:warn"],
      source: "council" as const,
      project_id: "narin",
      evidence_path: "/var/lib/narin/evidence/exec_01j9x7m0a1.log"
    };
    const serialized = serializeMarkdownWithFrontmatter(memoryFm, "# Summary\n\nRecovered cleanly.\n");
    const parsed = parseMarkdownWithFrontmatter(serialized, MemoryFrontmatterSchema);
    assert.deepEqual(parsed.frontmatter, memoryFm);
    assert.equal(parsed.body, "# Summary\n\nRecovered cleanly.\n");

    const precedent = ProposedPrecedentSchema.safeParse({
      proposal_id: "prop_01j9x7n4z2",
      source_task_id: "task_01j9x7m9b4",
      source_exec_id: null,
      rule_text: "[2026-11-28] Always require a verified 512-byte offset-0 evidence header.",
      rationale: "Prevents false COMPLETED transitions on truncated evidence.",
      status: "PENDING",
      decided_by: null,
      decided_at: null,
      created_at: 1_795_846_530_000
    });
    assert.equal(precedent.success, true);
  });

  it("throws ValidationError on missing delimiters, invalid YAML, non-object YAML, and Zod failures", () => {
    assert.throws(
      () => parseMarkdownWithFrontmatter("# No frontmatter", PlaybookFrontmatterSchema),
      ValidationError
    );
    assert.throws(
      () => parseMarkdownWithFrontmatter("---\nid: unclosed\n", PlaybookFrontmatterSchema),
      ValidationError
    );
    assert.throws(
      () => parseMarkdownWithFrontmatter("---\n---\nbody", PlaybookFrontmatterSchema),
      ValidationError
    );
    assert.throws(
      () => parseMarkdownWithFrontmatter("---\n- item1\n- item2\n---\nbody", PlaybookFrontmatterSchema),
      ValidationError
    );
    assert.throws(
      () => parseMarkdownWithFrontmatter("---\nid: [broken\n---\nbody", PlaybookFrontmatterSchema),
      ValidationError
    );
    assert.throws(
      () =>
        parseMarkdownWithFrontmatter(
          "---\nid: bad\ntimestamp: not-iso\ntags: [badtag]\nsource: council\nproject_id: narin\n---\n",
          MemoryFrontmatterSchema
        ),
      ValidationError
    );
  });

  it("parses principles.md and enforces Core Rules and 70-line Rolling Precedents cap", () => {
    const raw = [
      "\uFEFF# Sentinel Operational Principles",
      "",
      "## Core Rules",
      "",
      "1. Never exceed the 1 GB RAM envelope.",
      "2. Never use O_APPEND on evidence logs.",
      "",
      "## Rolling Precedents",
      "",
      "- [2026-11-28] Require verified 512-byte offset-0 evidence headers."
    ].join("\r\n");

    const parsed = parsePrinciplesMarkdown(raw);
    assert.equal(parsed.preamble, "# Sentinel Operational Principles\n\n");
    assert.equal(
      parsed.coreRulesSection,
      "## Core Rules\n\n1. Never exceed the 1 GB RAM envelope.\n2. Never use O_APPEND on evidence logs.\n\n"
    );
    assert.equal(parsed.coreRulesLines.length, 2);
    assert.equal(parsed.rollingPrecedentsLines.length, 1);
    assert.equal(PrinciplesDocSchema.safeParse(parsed.doc).success, true);

    const emptyRolling = [
      "# Sentinel Operational Principles",
      "",
      "## Core Rules",
      "",
      "1. Keep Core Rules immutable.",
      "",
      "## Rolling Precedents",
      ""
    ].join("\n");
    const parsedEmptyRolling = parsePrinciplesMarkdown(emptyRolling);
    assert.deepEqual(parsedEmptyRolling.rollingPrecedentsLines, []);

    const overCapLines = Array.from({ length: 71 }, (_, idx) => `- [2026-11-28] Precedent rule #${idx + 1}`);
    const overCapRaw = [
      "# Principles",
      "## Core Rules",
      "1. Core rule one.",
      "## Rolling Precedents",
      ...overCapLines
    ].join("\n");
    assert.throws(() => parsePrinciplesMarkdown(overCapRaw), ValidationError);

    assert.throws(
      () => parsePrinciplesMarkdown("# Missing Core\n## Rolling Precedents\n- item"),
      ValidationError
    );
    assert.throws(
      () => parsePrinciplesMarkdown("# Principles\n## Core Rules\n\n## Rolling Precedents\n- item"),
      ValidationError
    );
    assert.throws(
      () =>
        parsePrinciplesMarkdown(
          "# Principles\n## Core Rules\n1. Rule\n## Extra Section\nfoo\n## Rolling Precedents\n"
        ),
      ValidationError
    );
  });
});
