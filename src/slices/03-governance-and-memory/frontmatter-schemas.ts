import path from "node:path";
import yaml from "yaml";
import { z } from "zod/v4";
import { ValidationError } from "../../shared/index.ts";

const KEBAB_ID_PATTERN = new RegExp("^[a-z0-9][a-z0-9-]{1,63}$");
const UTC_ISO_PATTERN = new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?Z$");
const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]{1,54}$");
const EVIDENCE_BASENAME_PATTERN = new RegExp("^[a-zA-Z0-9._-]+\\.log$");
const WINDOWS_ABS_EVIDENCE_RE = new RegExp("^[A-Za-z]:[/\\\\].+");

export function isValidEvidencePathFormat(candidate: string): boolean {
  if (candidate.length === 0 || /[\0\r\n]/.test(candidate)) {
    return false;
  }
  const isPosixAbs = candidate.startsWith("/");
  const isWinAbs = WINDOWS_ABS_EVIDENCE_RE.test(candidate);
  if (!isPosixAbs && !isWinAbs) {
    return false;
  }
  const segments = candidate.replaceAll("\\", "/").split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return false;
  }
  const base = segments[segments.length - 1] ?? "";
  return EVIDENCE_BASENAME_PATTERN.test(base);
}

export function isEvidencePathUnderDir(candidate: string, evidenceDir: string): boolean {
  if (!isValidEvidencePathFormat(candidate)) {
    return false;
  }
  const isPosix = evidenceDir.startsWith("/") && candidate.startsWith("/");
  if (isPosix) {
    const cleanDir = path.posix.normalize(evidenceDir).replace(/\/+$/, "");
    const cleanCandidate = path.posix.normalize(candidate);
    return path.posix.dirname(cleanCandidate) === cleanDir;
  }
  const cleanDir = path.resolve(evidenceDir);
  const cleanCandidate = path.resolve(candidate);
  if (process.platform === "win32") {
    return path.dirname(cleanCandidate).toLowerCase() === cleanDir.toLowerCase();
  }
  return path.dirname(cleanCandidate) === cleanDir;
}
const SINGLE_LINE_RULE_PATTERN = new RegExp("^[^#\\r\\n][^\\r\\n]{9,239}$");
const MEMORY_ID_PATTERN = new RegExp("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$");

export const FAST_LIAISON_ALLOWED_TOOLS = [
  "search_memory",
  "get_status",
  "propose_dispatch",
  "escalate_turn"
] as const;

const FAST_READ_ONLY_TOOL_SET = new Set<string>(FAST_LIAISON_ALLOWED_TOOLS);

export const AgentFrontmatterSchema = z.object({
  id: z.string().regex(KEBAB_ID_PATTERN),
  name: z.string().min(1).max(80),
  role: z.enum(["liaison", "dispatcher", "auditor", "worker"]),
  default_tier: z.enum(["fast", "medium", "heavy"]),
  allowed_tools: z.array(z.string().min(1)),
  triggers: z.array(z.string().min(1)),
  enabled: z.boolean(),
  version: z.int().min(1)
}).superRefine((val, ctx) => {
  if (val.default_tier === "fast") {
    for (const tool of val.allowed_tools) {
      if (!FAST_READ_ONLY_TOOL_SET.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["allowed_tools"],
          message: `Tool "${tool}" is forbidden on fast tier agents; only read-only tools and escalate_turn are permitted`
        });
      }
    }
  }
}).meta({ id: "AgentFrontmatter", title: "/agents/*.md Frontmatter" });

export const PlaybookFrontmatterSchema = z.object({
  id: z.string().regex(KEBAB_ID_PATTERN),
  title: z.string().min(1).max(120),
  domain: z.string().min(1).max(64),
  severity: z.enum(["info", "warn", "error", "critical"]),
  triggers: z.array(z.string().min(1)).min(1),
  required_evidence: z.boolean(),
  version: z.int().min(1)
}).meta({ id: "PlaybookFrontmatter", title: "/playbooks/*.md Frontmatter" });

export const MemoryFrontmatterSchema = z.object({
  id: z.string().regex(MEMORY_ID_PATTERN),
  timestamp: z.string().regex(UTC_ISO_PATTERN),
  tags: z.array(z.string().regex(MEMORY_TAG_PATTERN)).min(1),
  source: z.enum(["council", "local_script", "mcp_external", "human"]),
  project_id: z.string().min(1).max(64),
  evidence_path: z
    .string()
    .refine(isValidEvidencePathFormat, "Invalid evidence_path: must be an absolute .log path without traversal")
    .optional(),
  tainted: z.boolean().optional()
}).meta({ id: "MemoryFrontmatter", title: "/memory/**/*.md Frontmatter" });

export const ProposedPrecedentSchema = z.object({
  proposal_id: z.string().min(1).max(64),
  source_task_id: z.string().min(1).nullable(),
  source_exec_id: z.string().min(1).nullable(),
  rule_text: z.string().regex(SINGLE_LINE_RULE_PATTERN),
  rationale: z.string().min(10).max(400),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  decided_by: z.string().min(1).nullable(),
  decided_at: z.int().min(0).nullable(),
  created_at: z.int().min(0)
}).meta({ id: "ProposedPrecedent", title: "Staged Rolling Precedent" });

export const PrinciplesDocSchema = z.object({
  coreRulesLines: z.array(z.string().min(1)).min(1),
  rollingPrecedentsLines: z.array(z.string().min(1)).max(70)
}).meta({ id: "PrinciplesDoc", title: "principles.md Structure" });

export type AgentFrontmatter = z.infer<typeof AgentFrontmatterSchema>;
export type PlaybookFrontmatter = z.infer<typeof PlaybookFrontmatterSchema>;
export type MemoryFrontmatter = z.infer<typeof MemoryFrontmatterSchema>;
export type ProposedPrecedent = z.infer<typeof ProposedPrecedentSchema>;
export type PrinciplesDoc = z.infer<typeof PrinciplesDocSchema>;

export type ParsedMarkdownWithFrontmatter<T> = {
  readonly frontmatter: T;
  readonly body: string;
  readonly rawFrontmatter: string;
};

export type ParsedPrinciplesMarkdown = {
  readonly doc: PrinciplesDoc;
  readonly preamble: string;
  readonly coreRulesSection: string;
  readonly coreRulesLines: readonly string[];
  readonly rollingPrecedentsLines: readonly string[];
};

const FRONTMATTER_DELIMITER_RE = /^---[ \t]*$/;
const CORE_RULES_HEADING_RE = /^## Core Rules[ \t]*$/;
const ROLLING_PRECEDENTS_HEADING_RE = /^## Rolling Precedents[ \t]*$/;
const LEVEL_TWO_HEADING_RE = /^##\s+/;

function normalizeMarkdownText(rawText: string): string {
  const withoutBom = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  return withoutBom.replace(/\r\n/g, "\n");
}

function isPlainYamlMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts and validates YAML frontmatter against a Zod v4 schema using .safeParse().
 */
export function parseMarkdownWithFrontmatter<TSchema extends z.ZodType>(
  rawText: string,
  schema: TSchema
): ParsedMarkdownWithFrontmatter<z.infer<TSchema>> {
  const normalized = normalizeMarkdownText(rawText);
  const lines = normalized.split("\n");

  if (lines.length === 0 || !FRONTMATTER_DELIMITER_RE.test(lines[0] ?? "")) {
    throw new ValidationError("Markdown document must begin with YAML frontmatter delimiter '---'");
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (FRONTMATTER_DELIMITER_RE.test(lines[i] ?? "")) {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    throw new ValidationError("Markdown YAML frontmatter block is missing closing delimiter '---'");
  }

  const rawFrontmatter = lines.slice(1, closingIndex).join("\n");
  const body = lines.slice(closingIndex + 1).join("\n");

  let parsedYaml: unknown;
  try {
    parsedYaml = yaml.parse(rawFrontmatter);
  } catch (err) {
    throw new ValidationError(
      `Invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }

  if (!isPlainYamlMapping(parsedYaml)) {
    throw new ValidationError("YAML frontmatter must decode to a mapping object");
  }

  const validation = schema.safeParse(parsedYaml);
  if (!validation.success) {
    throw new ValidationError(`Frontmatter validation failed: ${validation.error.message}`, {
      details: { issues: validation.error.issues }
    });
  }

  return {
    frontmatter: validation.data,
    body,
    rawFrontmatter
  };
}

/**
 * Parses and validates principles.md into immutable Core Rules and capped Rolling Precedents sections.
 */
export function parsePrinciplesMarkdown(rawText: string): ParsedPrinciplesMarkdown {
  const normalized = normalizeMarkdownText(rawText);
  const lines = normalized.split("\n");

  let coreHeadingLine = -1;
  let rollingHeadingLine = -1;
  let cursorOffset = 0;
  const lineStartOffsets: number[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    lineStartOffsets.push(cursorOffset);
    const line = lines[i] ?? "";
    cursorOffset += line.length + 1;

    if (CORE_RULES_HEADING_RE.test(line)) {
      if (coreHeadingLine !== -1) {
        throw new ValidationError("principles.md must contain exactly one '## Core Rules' heading");
      }
      coreHeadingLine = i;
    } else if (ROLLING_PRECEDENTS_HEADING_RE.test(line)) {
      if (rollingHeadingLine !== -1) {
        throw new ValidationError("principles.md must contain exactly one '## Rolling Precedents' heading");
      }
      rollingHeadingLine = i;
    } else if (LEVEL_TWO_HEADING_RE.test(line)) {
      throw new ValidationError(`Unexpected section heading in principles.md: "${line.trim()}"`);
    }
  }

  if (coreHeadingLine === -1) {
    throw new ValidationError("principles.md is missing required '## Core Rules' heading");
  }
  if (rollingHeadingLine === -1) {
    throw new ValidationError("principles.md is missing required '## Rolling Precedents' heading");
  }
  if (coreHeadingLine > rollingHeadingLine) {
    throw new ValidationError("principles.md must place '## Core Rules' before '## Rolling Precedents'");
  }

  const coreStartOffset = lineStartOffsets[coreHeadingLine] ?? 0;
  const rollingStartOffset = lineStartOffsets[rollingHeadingLine] ?? normalized.length;

  const preamble = normalized.slice(0, coreStartOffset);
  const coreRulesSection = normalized.slice(coreStartOffset, rollingStartOffset);

  const coreRulesLines = lines
    .slice(coreHeadingLine + 1, rollingHeadingLine)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const rollingPrecedentsLines = lines
    .slice(rollingHeadingLine + 1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const validation = PrinciplesDocSchema.safeParse({
    coreRulesLines,
    rollingPrecedentsLines
  });
  if (!validation.success) {
    throw new ValidationError(`principles.md validation failed: ${validation.error.message}`, {
      details: { issues: validation.error.issues }
    });
  }

  return {
    doc: validation.data,
    preamble,
    coreRulesSection,
    coreRulesLines: validation.data.coreRulesLines,
    rollingPrecedentsLines: validation.data.rollingPrecedentsLines
  };
}

/**
 * Serializes a frontmatter object with yaml.stringify and appends a Markdown body.
 */
export function serializeMarkdownWithFrontmatter(
  frontmatter: Record<string, unknown>,
  body: string
): string {
  const normalizedBody = normalizeMarkdownText(body);
  const yamlText = yaml.stringify(frontmatter);
  const ensuredYaml = yamlText.endsWith("\n") ? yamlText : `${yamlText}\n`;
  return `---\n${ensuredYaml}---\n${normalizedBody}`;
}
