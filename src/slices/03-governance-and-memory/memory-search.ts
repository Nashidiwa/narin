import { z } from "zod/v4";
import {
  StorageError,
  ValidationError,
  type DbSession,
  type SqlInputValue,
  type SqlRow
} from "../../shared/index.ts";

const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]{1,54}$");
const FTS_TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const MAX_FTS_TOKENS = 64;

export const MemorySourceSchema = z.enum(["council", "local_script", "mcp_external", "human"]);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const SearchMemoryInputSchema = z.object({
  query: z.string().max(512).describe("Full-text search query sanitized before FTS5 MATCH"),
  tags: z
    .array(z.string().regex(MEMORY_TAG_PATTERN))
    .max(12)
    .optional()
    .describe("Optional tag filters (project:*, topic:*, severity:*)"),
  project_id: z.string().min(1).max(64).optional().describe("Optional project_id filter"),
  source: MemorySourceSchema.optional().describe("Optional memory origin filter"),
  include_tainted: z
    .boolean()
    .default(false)
    .describe("Include tainted/external memory hits (latches tainted_context when true)"),
  limit: z.int().min(1).max(50).default(10).describe("Maximum number of ranked hits to return")
}).meta({ id: "SearchMemoryInput", title: "search_memory Input" });

export type SearchMemoryInput = z.input<typeof SearchMemoryInputSchema>;
export type ParsedSearchMemoryInput = z.infer<typeof SearchMemoryInputSchema>;

export const SearchMemoryHitSchema = z.object({
  file_id: z.string(),
  path: z.string(),
  title: z.string(),
  snippet: z.string(),
  bm25_score: z.number(),
  tags: z.array(z.string()),
  source: MemorySourceSchema,
  tainted: z.boolean(),
  project_id: z.string(),
  evidence_path: z.string().nullable(),
  updated_at: z.int()
});

export type SearchMemoryHit = z.infer<typeof SearchMemoryHitSchema>;

export const SearchMemoryOutputSchema = z.object({
  results: z.array(SearchMemoryHitSchema),
  total_returned: z.int().min(0),
  query_sanitized: z.string()
}).meta({ id: "SearchMemoryOutput", title: "search_memory Output" });

export type SearchMemoryOutput = z.infer<typeof SearchMemoryOutputSchema>;

export type MemorySearchOptions = {
  readonly session: DbSession;
};

export interface MemorySearch {
  search(input: unknown): SearchMemoryOutput;
}

const TagsJsonSchema = z.array(z.string());

const RawMemorySearchRowSchema = z.object({
  file_id: z.string(),
  path: z.string(),
  title: z.string(),
  project_id: z.string(),
  source: MemorySourceSchema,
  tainted: z.union([z.literal(0), z.literal(1)]),
  tags_json: z.string(),
  evidence_path: z.string().nullable(),
  updated_at: z.number().int(),
  bm25_score: z.number(),
  snippet: z.string().nullable()
});

/**
 * Extracts safe alphanumeric/underscore tokens and wraps each token in double
 * quotes so FTS5 MATCH never interprets operators, punctuation, or unbalanced quotes.
 */
export function sanitizeFtsQuery(rawQuery: string): string {
  const matches = rawQuery.match(FTS_TOKEN_RE);
  if (!matches || matches.length === 0) {
    return "";
  }
  const bounded = matches.slice(0, MAX_FTS_TOKENS);
  return bounded.map((token) => `"${token}"`).join(" ");
}

function parseTagsJson(tagsJson: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(tagsJson);
  } catch (err) {
    throw new StorageError("Corrupt memory_files.tags_json JSON", { cause: err });
  }
  const parsed = TagsJsonSchema.safeParse(raw);
  if (!parsed.success) {
    throw new StorageError(`Invalid memory_files.tags_json shape: ${parsed.error.message}`);
  }
  return parsed.data;
}

function mapSearchRow(row: SqlRow): SearchMemoryHit {
  const parsedRow = RawMemorySearchRowSchema.safeParse(row);
  if (!parsedRow.success) {
    throw new StorageError(`Invalid memory search row: ${parsedRow.error.message}`);
  }
  const data = parsedRow.data;
  return {
    file_id: data.file_id,
    path: data.path,
    title: data.title,
    snippet: data.snippet ?? "",
    bm25_score: data.bm25_score,
    tags: parseTagsJson(data.tags_json),
    source: data.source,
    tainted: data.tainted === 1,
    project_id: data.project_id,
    evidence_path: data.evidence_path,
    updated_at: data.updated_at
  };
}

/**
 * Creates a read-only BM25 full-text memory search service backed by memory_fts and memory_files.
 */
export function createMemorySearch(options: MemorySearchOptions): MemorySearch {
  const { session } = options;

  return {
    search(input: unknown): SearchMemoryOutput {
      const parsed = SearchMemoryInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new ValidationError(`Invalid memory search input: ${parsed.error.message}`);
      }
      const paramsInput = parsed.data;
      const sanitizedQuery = sanitizeFtsQuery(paramsInput.query);
      if (sanitizedQuery.length === 0) {
        return {
          results: [],
          total_returned: 0,
          query_sanitized: ""
        };
      }

      const conditions: string[] = ["memory_fts MATCH ?"];
      const sqlParams: SqlInputValue[] = [sanitizedQuery];

      if (!paramsInput.include_tainted) {
        conditions.push("mf.tainted = 0");
      }
      if (paramsInput.project_id !== undefined) {
        conditions.push("mf.project_id = ?");
        sqlParams.push(paramsInput.project_id);
      }
      if (paramsInput.source !== undefined) {
        conditions.push("mf.source = ?");
        sqlParams.push(paramsInput.source);
      }
      if (paramsInput.tags !== undefined) {
        for (const tag of paramsInput.tags) {
          conditions.push("EXISTS (SELECT 1 FROM json_each(mf.tags_json) je WHERE je.value = ?)");
          sqlParams.push(tag);
        }
      }

      sqlParams.push(paramsInput.limit);

      const sql =
        "SELECT " +
        "mf.file_id, " +
        "mf.path, " +
        "mf.title, " +
        "mf.project_id, " +
        "mf.source, " +
        "mf.tainted, " +
        "mf.tags_json, " +
        "mf.evidence_path, " +
        "mf.updated_at, " +
        "bm25(memory_fts) AS bm25_score, " +
        "snippet(memory_fts, 3, '[', ']', '...', 24) AS snippet " +
        "FROM memory_fts " +
        "JOIN memory_files mf ON mf.fts_rowid = memory_fts.rowid " +
        `WHERE ${conditions.join(" AND ")} ` +
        "ORDER BY bm25_score ASC, mf.updated_at DESC " +
        "LIMIT ?";

      const rows = session.withReadTx((tx) => tx.prepare(sql).all(...sqlParams));
      const results = rows.map(mapSearchRow);

      return {
        results,
        total_returned: results.length,
        query_sanitized: sanitizedQuery
      };
    }
  };
}
