import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import {
  AgentRoleSchema,
  AgentTierSchema,
  OutboxEffectKind,
  SystemClock,
  ValidationError,
  type Clock,
  type DbSession,
  type Logger,
  type ReadTx,
  type SqlRow
} from "../../shared/index.ts";
import { createDaemonMetaRepo } from "../01-runtime-and-storage/index.ts";
import type { OutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import {
  AgentFrontmatterSchema,
  PlaybookFrontmatterSchema,
  PrinciplesDocSchema,
  parseMarkdownWithFrontmatter,
  parsePrinciplesMarkdown,
  type AgentFrontmatter,
  type PlaybookFrontmatter,
  type PrinciplesDoc
} from "./frontmatter-schemas.ts";

export const CONFIG_SNAPSHOT_PLAYBOOKS_KEY = "config_snapshot:playbooks";
export const CONFIG_SNAPSHOT_PRINCIPLES_KEY = "config_snapshot:principles";

const CONFLICT_START_RE = /^<{7} /m;
const CONFLICT_MID_RE = /^={7}\r?$/m;
const CONFLICT_END_RE = /^>{7} /m;
const GITDIR_LINE_RE = /^gitdir:\s*(.+)$/im;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const NonEmptyStringSchema = z.string().min(1);
const EpochMsSchema = z.number().int().nonnegative();
const StringArraySchema = z.array(z.string());

export const AgentStatusSchema = z.enum(["active", "disabled"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

const AgentIdStatusRowSchema = z.object({
  agent_id: NonEmptyStringSchema,
  status: AgentStatusSchema
});

const AgentRegistryDbRowSchema = z.object({
  agent_id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  role: AgentRoleSchema,
  default_tier: AgentTierSchema,
  allowed_tools_json: z.string(),
  triggers_json: z.string(),
  status: AgentStatusSchema,
  version: z.number().int().min(1),
  source_path: NonEmptyStringSchema,
  source_hash: z.string().regex(SHA256_HEX_RE),
  last_good_json: z.string(),
  synced_at: EpochMsSchema,
  updated_at: EpochMsSchema
});

export type AgentRegistryRecord = {
  readonly agent_id: string;
  readonly name: string;
  readonly role: "liaison" | "dispatcher" | "auditor" | "worker";
  readonly default_tier: "fast" | "medium" | "heavy";
  readonly allowed_tools: readonly string[];
  readonly triggers: readonly string[];
  readonly status: AgentStatus;
  readonly version: number;
  readonly source_path: string;
  readonly source_hash: string;
  readonly last_good_json: string;
  readonly synced_at: number;
  readonly updated_at: number;
};

export const PlaybookSnapshotEntrySchema = z.object({
  id: NonEmptyStringSchema,
  frontmatter: PlaybookFrontmatterSchema,
  body: z.string(),
  source_path: NonEmptyStringSchema,
  source_hash: z.string().regex(SHA256_HEX_RE),
  synced_at: EpochMsSchema
});
export type PlaybookEntry = z.infer<typeof PlaybookSnapshotEntrySchema>;

export const PlaybooksSnapshotSchema = z.object({
  synced_at: EpochMsSchema,
  playbooks: z.array(PlaybookSnapshotEntrySchema)
});
export type PlaybooksSnapshot = z.infer<typeof PlaybooksSnapshotSchema>;

export const PrinciplesSnapshotSchema = z.object({
  doc: PrinciplesDocSchema,
  preamble: z.string(),
  core_rules_section: z.string(),
  source_path: NonEmptyStringSchema,
  source_hash: z.string().regex(SHA256_HEX_RE),
  synced_at: EpochMsSchema
});
export type PrinciplesSnapshot = z.infer<typeof PrinciplesSnapshotSchema>;

export type CleanGitIssueKind = "index_lock" | "conflict_marker" | "git_dir_error";

export type CleanGitIssue = {
  readonly kind: CleanGitIssueKind;
  readonly path: string;
  readonly detail: string;
};

export type CleanGitCheckResult = {
  readonly clean: boolean;
  readonly issues: readonly CleanGitIssue[];
};

export type ConfigSyncErrorEntry = {
  readonly scope: "clean_git" | "agent" | "playbook" | "principles";
  readonly path: string;
  readonly reason: string;
};

export type ConfigSyncResult = {
  readonly ok: boolean;
  readonly aborted: boolean;
  readonly cleanGit: CleanGitCheckResult;
  readonly syncedAgents: readonly string[];
  readonly disabledAgents: readonly string[];
  readonly retainedAgents: readonly string[];
  readonly syncedPlaybooks: readonly string[];
  readonly retainedPlaybooksSnapshot: boolean;
  readonly syncedPrinciples: boolean;
  readonly retainedPrinciplesSnapshot: boolean;
  readonly errors: readonly ConfigSyncErrorEntry[];
  readonly syncedAt: number;
};

export type ConfigSyncServiceOptions = {
  readonly repoRoot: string;
  readonly session: DbSession;
  readonly outbox?: Pick<OutboxDispatcher, "stageNoticeOutbox">;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export interface ConfigSyncService {
  checkCleanGit(): CleanGitCheckResult;
  sync(): ConfigSyncResult;
  getAgent(agentId: string, tx?: ReadTx): AgentRegistryRecord | undefined;
  listAgents(status?: AgentStatus, tx?: ReadTx): AgentRegistryRecord[];
  getPlaybook(playbookId: string, tx?: ReadTx): PlaybookEntry | undefined;
  listPlaybooks(tx?: ReadTx): PlaybookEntry[];
  getPrinciples(tx?: ReadTx): PrinciplesSnapshot | undefined;
}

type MarkdownDiskFile = {
  readonly stem: string;
  readonly absPath: string;
  readonly relPosixPath: string;
};

type ParsedValidAgent = {
  readonly frontmatter: AgentFrontmatter;
  readonly sourcePath: string;
  readonly sourceHash: string;
};

function parseSafe<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new ValidationError(`${label}: ${res.error.message}`);
  }
  return res.data;
}

function parseJsonSafe<T>(rawJson: string, schema: z.ZodType<T>, label: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new ValidationError(`${label}: invalid JSON`, { cause: err });
  }
  return parseSafe(schema, parsed, label);
}

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function hasConflictMarker(text: string): boolean {
  return CONFLICT_START_RE.test(text) || CONFLICT_MID_RE.test(text) || CONFLICT_END_RE.test(text);
}

function isErrnoCode(err: unknown, code: string): boolean {
  return err !== null && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === code;
}

function statSafe(targetPath: string): fs.Stats | undefined {
  try {
    return fs.statSync(targetPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR")) {
      return undefined;
    }
    throw err;
  }
}

function listMarkdownFiles(dirAbsPath: string, relPosixDir: string): MarkdownDiskFile[] {
  const dirStat = statSafe(dirAbsPath);
  if (!dirStat || !dirStat.isDirectory()) {
    return [];
  }

  const entries = fs.readdirSync(dirAbsPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const files: MarkdownDiskFile[] = [];
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith(".md")) {
      continue;
    }
    const absPath = path.join(dirAbsPath, entry.name);
    const fileStat = statSafe(absPath);
    if (!fileStat || !fileStat.isFile()) {
      continue;
    }
    const extLen = path.extname(entry.name).length;
    const stem = entry.name.slice(0, entry.name.length - extLen);
    files.push({
      stem,
      absPath,
      relPosixPath: `${relPosixDir}/${entry.name}`
    });
  }
  return files;
}

function checkGitIndexLock(repoRoot: string): CleanGitIssue | undefined {
  const dotGitPath = path.join(repoRoot, ".git");
  const dotGitStat = statSafe(dotGitPath);
  if (!dotGitStat) {
    return undefined;
  }

  if (dotGitStat.isDirectory()) {
    const lockPath = path.join(dotGitPath, "index.lock");
    if (statSafe(lockPath)) {
      return {
        kind: "index_lock",
        path: ".git/index.lock",
        detail: "Git index.lock is present"
      };
    }
    return undefined;
  }

  if (dotGitStat.isFile()) {
    const rawGitFile = fs.readFileSync(dotGitPath, "utf8");
    const match = GITDIR_LINE_RE.exec(rawGitFile);
    const rawGitDir = match?.[1]?.trim();
    if (!rawGitDir) {
      return {
        kind: "git_dir_error",
        path: ".git",
        detail: "Worktree .git file is missing a valid gitdir entry"
      };
    }
    const resolvedGitDir = path.resolve(repoRoot, rawGitDir);
    const lockPath = path.join(resolvedGitDir, "index.lock");
    if (statSafe(lockPath)) {
      return {
        kind: "index_lock",
        path: lockPath,
        detail: "Git worktree index.lock is present"
      };
    }
    return undefined;
  }

  return {
    kind: "git_dir_error",
    path: ".git",
    detail: "Unexpected .git entry type"
  };
}

function mapAgentRow(row: SqlRow | undefined): AgentRegistryRecord | undefined {
  if (row === undefined) {
    return undefined;
  }
  const parsed = parseSafe(AgentRegistryDbRowSchema, row, "Invalid agents_registry row");
  return {
    agent_id: parsed.agent_id,
    name: parsed.name,
    role: parsed.role,
    default_tier: parsed.default_tier,
    allowed_tools: parseJsonSafe(parsed.allowed_tools_json, StringArraySchema, "Invalid allowed_tools_json"),
    triggers: parseJsonSafe(parsed.triggers_json, StringArraySchema, "Invalid triggers_json"),
    status: parsed.status,
    version: parsed.version,
    source_path: parsed.source_path,
    source_hash: parsed.source_hash,
    last_good_json: parsed.last_good_json,
    synced_at: parsed.synced_at,
    updated_at: parsed.updated_at
  };
}

function runRead<T>(session: DbSession, tx: ReadTx | undefined, fn: (rtx: ReadTx) => T): T {
  return tx ? fn(tx) : session.withReadTx(fn);
}

/**
 * Creates the unidirectional Git markdown -> SQLite configuration sync service
 * governing /agents/*.md, /playbooks/*.md, and principles.md.
 */
export function createConfigSyncService(options: ConfigSyncServiceOptions): ConfigSyncService {
  const repoRoot = path.resolve(parseSafe(NonEmptyStringSchema, options.repoRoot, "Invalid repoRoot"));
  const { session, outbox, logger } = options;
  const clock = options.clock ?? new SystemClock();
  const daemonMeta = createDaemonMetaRepo(session);

  const emitCriticalAlert = (title: string, body: string, meta?: Record<string, unknown>): void => {
    logger?.critical(title, { ...meta, detail: body });
    outbox?.stageNoticeOutbox({
      taskId: null,
      execId: null,
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "alerts",
      payload: {
        severity: "CRITICAL",
        title,
        body
      },
      nowMs: clock.nowMs()
    });
  };

  const checkCleanGit = (): CleanGitCheckResult => {
    const issues: CleanGitIssue[] = [];

    const lockIssue = checkGitIndexLock(repoRoot);
    if (lockIssue) {
      issues.push(lockIssue);
    }

    const trackedMarkdownFiles: MarkdownDiskFile[] = [
      ...listMarkdownFiles(path.join(repoRoot, "agents"), "agents"),
      ...listMarkdownFiles(path.join(repoRoot, "playbooks"), "playbooks")
    ];

    const principlesAbsPath = path.join(repoRoot, "principles.md");
    const principlesStat = statSafe(principlesAbsPath);
    if (principlesStat && principlesStat.isFile()) {
      trackedMarkdownFiles.push({
        stem: "principles",
        absPath: principlesAbsPath,
        relPosixPath: "principles.md"
      });
    }

    for (const file of trackedMarkdownFiles) {
      const content = fs.readFileSync(file.absPath, "utf8");
      if (hasConflictMarker(content)) {
        issues.push({
          kind: "conflict_marker",
          path: file.relPosixPath,
          detail: `Git conflict marker detected in ${file.relPosixPath}`
        });
      }
    }

    return {
      clean: issues.length === 0,
      issues
    };
  };

  const sync = (): ConfigSyncResult => {
    const syncedAt = clock.nowMs();
    const cleanGit = checkCleanGit();
    const errors: ConfigSyncErrorEntry[] = [];

    if (!cleanGit.clean) {
      for (const issue of cleanGit.issues) {
        errors.push({
          scope: "clean_git",
          path: issue.path,
          reason: issue.detail
        });
      }
      const summary = cleanGit.issues.map((i) => `${i.path}: ${i.detail}`).join("; ");
      emitCriticalAlert(
        "Config sync aborted: Clean-Git gate failed",
        summary,
        { issueCount: cleanGit.issues.length }
      );
      return {
        ok: false,
        aborted: true,
        cleanGit,
        syncedAgents: [],
        disabledAgents: [],
        retainedAgents: [],
        syncedPlaybooks: [],
        retainedPlaybooksSnapshot: false,
        syncedPrinciples: false,
        retainedPrinciplesSnapshot: false,
        errors,
        syncedAt
      };
    }

    // 1. Validate /agents/*.md
    const agentFiles = listMarkdownFiles(path.join(repoRoot, "agents"), "agents");
    const presentAgentStems = new Set<string>();
    const failedAgentStems = new Set<string>();
    const validAgents: ParsedValidAgent[] = [];

    for (const file of agentFiles) {
      presentAgentStems.add(file.stem);
      try {
        const rawBuf = fs.readFileSync(file.absPath);
        const sourceHash = sha256Hex(rawBuf);
        const parsed = parseMarkdownWithFrontmatter(rawBuf.toString("utf8"), AgentFrontmatterSchema);
        if (parsed.frontmatter.id !== file.stem) {
          throw new ValidationError(
            `Agent filename stem "${file.stem}" does not match frontmatter id "${parsed.frontmatter.id}"`
          );
        }
        validAgents.push({
          frontmatter: parsed.frontmatter,
          sourcePath: file.relPosixPath,
          sourceHash
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        failedAgentStems.add(file.stem);
        errors.push({
          scope: "agent",
          path: file.relPosixPath,
          reason
        });
        emitCriticalAlert(
          `Agent config validation failed: ${file.relPosixPath}`,
          reason,
          { agentStem: file.stem, path: file.relPosixPath }
        );
      }
    }

    // 2. Validate /playbooks/*.md
    const playbookFiles = listMarkdownFiles(path.join(repoRoot, "playbooks"), "playbooks");
    const validPlaybooks: PlaybookEntry[] = [];
    let playbookFailed = false;

    for (const file of playbookFiles) {
      try {
        const rawBuf = fs.readFileSync(file.absPath);
        const sourceHash = sha256Hex(rawBuf);
        const parsed = parseMarkdownWithFrontmatter(rawBuf.toString("utf8"), PlaybookFrontmatterSchema);
        if (parsed.frontmatter.id !== file.stem) {
          throw new ValidationError(
            `Playbook filename stem "${file.stem}" does not match frontmatter id "${parsed.frontmatter.id}"`
          );
        }
        validPlaybooks.push({
          id: parsed.frontmatter.id,
          frontmatter: parsed.frontmatter,
          body: parsed.body,
          source_path: file.relPosixPath,
          source_hash: sourceHash,
          synced_at: syncedAt
        });
      } catch (err) {
        playbookFailed = true;
        const reason = err instanceof Error ? err.message : String(err);
        errors.push({
          scope: "playbook",
          path: file.relPosixPath,
          reason
        });
        emitCriticalAlert(
          `Playbook config validation failed: ${file.relPosixPath}`,
          reason,
          { playbookStem: file.stem, path: file.relPosixPath }
        );
      }
    }

    // 3. Validate principles.md (if present)
    const principlesAbsPath = path.join(repoRoot, "principles.md");
    const principlesStat = statSafe(principlesAbsPath);
    let validPrinciples: PrinciplesSnapshot | undefined;
    let principlesFailed = false;

    if (principlesStat && principlesStat.isFile()) {
      try {
        const rawBuf = fs.readFileSync(principlesAbsPath);
        const sourceHash = sha256Hex(rawBuf);
        const parsed = parsePrinciplesMarkdown(rawBuf.toString("utf8"));
        const validatedDoc: PrinciplesDoc = parseSafe(
          PrinciplesDocSchema,
          parsed.doc,
          "Invalid principles.md document"
        );
        validPrinciples = {
          doc: validatedDoc,
          preamble: parsed.preamble,
          core_rules_section: parsed.coreRulesSection,
          source_path: "principles.md",
          source_hash: sourceHash,
          synced_at: syncedAt
        };
      } catch (err) {
        principlesFailed = true;
        const reason = err instanceof Error ? err.message : String(err);
        errors.push({
          scope: "principles",
          path: "principles.md",
          reason
        });
        emitCriticalAlert(
          "Principles config validation failed: principles.md",
          reason,
          { path: "principles.md" }
        );
      }
    }

    // 4. Commit all valid updates and missing-agent disables atomically in a single write tx
    const syncedAgents: string[] = [];
    const disabledAgents: string[] = [];
    const retainedAgents: string[] = [];
    let retainedPlaybooksSnapshot = false;
    let retainedPrinciplesSnapshot = false;

    session.withWriteTx((tx) => {
      const upsertStmt = tx.prepare(
        `INSERT INTO agents_registry (
           agent_id, name, role, default_tier, allowed_tools_json, triggers_json,
           status, version, source_path, source_hash, last_good_json, synced_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           name = excluded.name,
           role = excluded.role,
           default_tier = excluded.default_tier,
           allowed_tools_json = excluded.allowed_tools_json,
           triggers_json = excluded.triggers_json,
           status = excluded.status,
           version = excluded.version,
           source_path = excluded.source_path,
           source_hash = excluded.source_hash,
           last_good_json = excluded.last_good_json,
           synced_at = excluded.synced_at,
           updated_at = excluded.updated_at`
      );

      for (const agent of validAgents) {
        const fm = agent.frontmatter;
        upsertStmt.run(
          fm.id,
          fm.name,
          fm.role,
          fm.default_tier,
          JSON.stringify(fm.allowed_tools),
          JSON.stringify(fm.triggers),
          fm.enabled ? "active" : "disabled",
          fm.version,
          agent.sourcePath,
          agent.sourceHash,
          JSON.stringify(fm),
          syncedAt,
          syncedAt
        );
        syncedAgents.push(fm.id);
      }

      const existingRows = tx
        .prepare("SELECT agent_id, status FROM agents_registry ORDER BY agent_id ASC")
        .all()
        .map((row) => parseSafe(AgentIdStatusRowSchema, row, "Invalid agents_registry status row"));

      const disableStmt = tx.prepare(
        "UPDATE agents_registry SET status = 'disabled', updated_at = ? WHERE agent_id = ?"
      );

      for (const row of existingRows) {
        if (failedAgentStems.has(row.agent_id)) {
          retainedAgents.push(row.agent_id);
          continue;
        }
        if (!presentAgentStems.has(row.agent_id) && row.status !== "disabled") {
          disableStmt.run(syncedAt, row.agent_id);
          disabledAgents.push(row.agent_id);
        }
      }

      if (!playbookFailed) {
        const snapshot: PlaybooksSnapshot = {
          synced_at: syncedAt,
          playbooks: validPlaybooks
        };
        daemonMeta.set(CONFIG_SNAPSHOT_PLAYBOOKS_KEY, JSON.stringify(snapshot), syncedAt, tx);
      } else {
        retainedPlaybooksSnapshot = daemonMeta.getValue(CONFIG_SNAPSHOT_PLAYBOOKS_KEY, tx) !== undefined;
      }

      if (validPrinciples !== undefined) {
        daemonMeta.set(CONFIG_SNAPSHOT_PRINCIPLES_KEY, JSON.stringify(validPrinciples), syncedAt, tx);
      } else if (principlesFailed) {
        retainedPrinciplesSnapshot = daemonMeta.getValue(CONFIG_SNAPSHOT_PRINCIPLES_KEY, tx) !== undefined;
      }
    });

    return {
      ok: errors.length === 0,
      aborted: false,
      cleanGit,
      syncedAgents,
      disabledAgents,
      retainedAgents,
      syncedPlaybooks: playbookFailed ? [] : validPlaybooks.map((p) => p.id),
      retainedPlaybooksSnapshot,
      syncedPrinciples: validPrinciples !== undefined,
      retainedPrinciplesSnapshot,
      errors,
      syncedAt
    };
  };

  const getAgent = (agentId: string, tx?: ReadTx): AgentRegistryRecord | undefined => {
    const id = parseSafe(NonEmptyStringSchema, agentId, "Invalid agentId");
    return runRead(session, tx, (rtx) =>
      mapAgentRow(rtx.prepare("SELECT * FROM agents_registry WHERE agent_id = ?").get(id))
    );
  };

  const listAgents = (status?: AgentStatus, tx?: ReadTx): AgentRegistryRecord[] => {
    const validStatus =
      status === undefined ? undefined : parseSafe(AgentStatusSchema, status, "Invalid agent status");
    return runRead(session, tx, (rtx) => {
      const rows =
        validStatus === undefined
          ? rtx.prepare("SELECT * FROM agents_registry ORDER BY agent_id ASC").all()
          : rtx.prepare("SELECT * FROM agents_registry WHERE status = ? ORDER BY agent_id ASC").all(validStatus);
      const out: AgentRegistryRecord[] = [];
      for (const row of rows) {
        const mapped = mapAgentRow(row);
        if (mapped) {
          out.push(mapped);
        }
      }
      return out;
    });
  };

  const readPlaybooksSnapshot = (tx?: ReadTx): PlaybooksSnapshot | undefined => {
    const raw = runRead(session, tx, (rtx) => daemonMeta.getValue(CONFIG_SNAPSHOT_PLAYBOOKS_KEY, rtx));
    if (raw === undefined) {
      return undefined;
    }
    return parseJsonSafe(raw, PlaybooksSnapshotSchema, "Invalid config_snapshot:playbooks");
  };

  const listPlaybooks = (tx?: ReadTx): PlaybookEntry[] => {
    const snapshot = readPlaybooksSnapshot(tx);
    return snapshot ? [...snapshot.playbooks] : [];
  };

  const getPlaybook = (playbookId: string, tx?: ReadTx): PlaybookEntry | undefined => {
    const id = parseSafe(NonEmptyStringSchema, playbookId, "Invalid playbookId");
    return listPlaybooks(tx).find((p) => p.id === id);
  };

  const getPrinciples = (tx?: ReadTx): PrinciplesSnapshot | undefined => {
    const raw = runRead(session, tx, (rtx) => daemonMeta.getValue(CONFIG_SNAPSHOT_PRINCIPLES_KEY, rtx));
    if (raw === undefined) {
      return undefined;
    }
    return parseJsonSafe(raw, PrinciplesSnapshotSchema, "Invalid config_snapshot:principles");
  };

  return {
    checkCleanGit,
    sync,
    getAgent,
    listAgents,
    getPlaybook,
    listPlaybooks,
    getPrinciples
  };
}
