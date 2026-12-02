export {
  type PrecedentGovernancePort,
  type PrecedentProposalInput,
  type PrecedentRecord
} from "../../shared/index.ts";

export {
  AgentFrontmatterSchema,
  FAST_LIAISON_ALLOWED_TOOLS,
  MemoryFrontmatterSchema,
  PlaybookFrontmatterSchema,
  PrinciplesDocSchema,
  ProposedPrecedentSchema,
  parseMarkdownWithFrontmatter,
  parsePrinciplesMarkdown,
  serializeMarkdownWithFrontmatter,
  type AgentFrontmatter,
  type MemoryFrontmatter,
  type ParsedMarkdownWithFrontmatter,
  type ParsedPrinciplesMarkdown,
  type PlaybookFrontmatter,
  type PrinciplesDoc,
  type ProposedPrecedent
} from "./frontmatter-schemas.ts";

export {
  DEFAULT_MAX_READ_BYTES,
  ReadDocsInputSchema,
  ReadDocsOutputSchema,
  createDocReader,
  type CreateDocReaderOptions,
  type DocReader,
  type ReadDocsInput,
  type ReadDocsOutput
} from "./doc-reader.ts";

export {
  MAX_ROLLING_PRECEDENTS_LINES,
  createPrecedentGovernance,
  type CreatePrecedentGovernanceOptions
} from "./principles.ts";

export {
  AgentStatusSchema,
  CONFIG_SNAPSHOT_PLAYBOOKS_KEY,
  CONFIG_SNAPSHOT_PRINCIPLES_KEY,
  PlaybookSnapshotEntrySchema,
  PlaybooksSnapshotSchema,
  PrinciplesSnapshotSchema,
  createConfigSyncService,
  type AgentRegistryRecord,
  type AgentStatus,
  type CleanGitCheckResult,
  type CleanGitIssue,
  type CleanGitIssueKind,
  type ConfigSyncErrorEntry,
  type ConfigSyncResult,
  type ConfigSyncService,
  type ConfigSyncServiceOptions,
  type PlaybookEntry,
  type PlaybooksSnapshot,
  type PrinciplesSnapshot
} from "./git-sync.ts";

export {
  APPEND_LOGS_MAX_BYTES,
  AppendLogsInputSchema,
  FTS_BATCH_MAX_BYTES,
  FTS_BATCH_MAX_FILES,
  createMemoryStore,
  deleteMissingMemoryBatch,
  type AppendExternalLogResult,
  type AppendLogsInput,
  type MemoryStore,
  type MemoryStoreOptions,
  type ReconcileMemoryResult,
  type WriteMemoryFileInput,
  type WriteMemoryFileResult
} from "./memory-store.ts";

export {
  MemorySourceSchema,
  SearchMemoryHitSchema,
  SearchMemoryInputSchema,
  SearchMemoryOutputSchema,
  createMemorySearch,
  sanitizeFtsQuery,
  type MemorySearch,
  type MemorySearchOptions,
  type MemorySource,
  type ParsedSearchMemoryInput,
  type SearchMemoryHit,
  type SearchMemoryInput,
  type SearchMemoryOutput
} from "./memory-search.ts";
