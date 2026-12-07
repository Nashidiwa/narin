import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { z } from "zod/v4";
import {
  ConfigError,
  SystemClock,
  ValidationError,
  createSafeEgressClient,
  type Clock,
  type DbSession,
  type Logger,
  type SafeEgressClient,
  type SearchProviderId,
  type SearchProviderPort,
  type SearchResultItem,
  type ToolExecutionContext,
  type ToolPackPort
} from "../../shared/index.ts";
import {
  latchTaintedContext,
  wrapUntrustedExternalContent,
  type TurnSecurityContext
} from "../04-llm-gateway-and-council/index.ts";

export const DEFAULT_WEB_FETCH_MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_WEB_FETCH_MAX_HTML_BYTES = 524_288;
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_WEB_FETCH_MAX_REDIRECTS = 3;
export const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;
export const DEFAULT_SEARCH_MAX_BODY_BYTES = 524_288;
export const DEFAULT_MAX_DOM_NODES = 65_536;
export const DEFAULT_MAX_DOM_DEPTH = 128;

const DEFAULT_PROVIDER_API_KEY_ENV: Readonly<Record<Exclude<SearchProviderId, "remote_searxng">, string>> = {
  tavily: "TAVILY_API_KEY",
  exa: "EXA_API_KEY",
  brave: "BRAVE_API_KEY"
};

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "HEAD"]);
const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "FIGURE", "FIGCAPTION"]);
const TEXT_CONTENT_TYPE_RE = /^(?:text\/(?:plain|markdown|csv)|application\/json)\b/i;
const HTML_CONTENT_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml|application\/xml|text\/xml)\b/i;

export const WebSearchInputSchema = z
  .object({
    query: z.string().min(1).max(400).describe("Web search query string"),
    provider: z
      .enum(["tavily", "exa", "brave", "remote_searxng"])
      .optional()
      .describe("Optional SearchProviderPort override"),
    max_results: z.int().min(1).max(10).default(5).describe("Maximum search hits returned")
  })
  .meta({ id: "WebSearchInput", title: "web_search Input" });
export type WebSearchInput = z.infer<typeof WebSearchInputSchema>;

export const WebSearchOutputSchema = z
  .object({
    provider: z.enum(["tavily", "exa", "brave", "remote_searxng"]),
    tainted: z.literal(true),
    results: z.array(
      z.object({
        title: z.string(),
        url: z.url(),
        snippet: z.string()
      })
    )
  })
  .meta({ id: "WebSearchOutput", title: "web_search Output" });
export type WebSearchOutput = z.infer<typeof WebSearchOutputSchema>;

export const WebFetchInputSchema = z
  .object({
    url: z
      .url({ protocol: /^https$/ })
      .refine((raw) => {
        try {
          const u = new URL(raw);
          const port = u.port || "443";
          return !u.username && !u.password && port === "443";
        } catch {
          return false;
        }
      }, "Only HTTPS port 443 without URL credentials is permitted")
      .describe("Public https URL validated via DNS pre-resolution and IP pinning"),
    max_html_bytes: z
      .int()
      .min(4096)
      .max(DEFAULT_WEB_FETCH_MAX_HTML_BYTES)
      .default(DEFAULT_WEB_FETCH_MAX_HTML_BYTES)
      .describe("Hard HTML cap before DOM readability parse")
  })
  .meta({ id: "WebFetchInput", title: "web_fetch Input" });
export type WebFetchInput = z.infer<typeof WebFetchInputSchema>;

export const WebFetchOutputSchema = z
  .object({
    final_url: z.url(),
    status: z.int().min(100).max(599),
    content_markdown: z.string(),
    truncated: z.boolean(),
    tainted: z.literal(true)
  })
  .meta({ id: "WebFetchOutput", title: "web_fetch Output" });
export type WebFetchOutput = z.infer<typeof WebFetchOutputSchema>;

const HttpUrlSchema = z.url({ protocol: /^https?$/ });

const TavilyResponseSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        title: z.string().optional(),
        url: z.string(),
        content: z.string().optional(),
        snippet: z.string().optional()
      })
    )
    .default([])
});

const ExaResponseSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        title: z.string().nullable().optional(),
        url: z.string(),
        text: z.string().optional(),
        snippet: z.string().optional(),
        highlights: z.array(z.string()).optional()
      })
    )
    .default([])
});

const BraveResponseSchema = z.looseObject({
  web: z
    .looseObject({
      results: z
        .array(
          z.looseObject({
            title: z.string().optional(),
            url: z.string(),
            description: z.string().optional(),
            snippet: z.string().optional()
          })
        )
        .default([])
    })
    .optional(),
  results: z
    .array(
      z.looseObject({
        title: z.string().optional(),
        url: z.string(),
        description: z.string().optional(),
        snippet: z.string().optional()
      })
    )
    .optional()
});

const SearxngResponseSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        title: z.string().optional(),
        url: z.string(),
        content: z.string().optional(),
        snippet: z.string().optional()
      })
    )
    .default([])
});

export type DomNodeLike = {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string | null;
  readonly childNodes: Iterable<DomNodeLike>;
  getAttribute?(name: string): string | null;
};

export type CreateSearchProviderOptions = {
  readonly provider: SearchProviderId;
  readonly apiKey?: string;
  readonly apiKeyEnvVar?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly remoteSearxngUrl?: string;
  readonly egressClient?: SafeEgressClient;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
};

export type WebPackConfig = {
  readonly enabled?: boolean;
  readonly provider?: SearchProviderId;
  readonly apiKeyEnvVar?: string;
  readonly remoteSearxngUrl?: string;
  readonly fetchMaxBodyBytes?: number;
  readonly fetchMaxHtmlBytes?: number;
  readonly fetchTimeoutMs?: number;
  readonly fetchMaxRedirects?: number;
};

export type CreateWebPackOptions = {
  readonly config?: WebPackConfig;
  readonly session?: DbSession;
  readonly clock?: Clock;
  readonly egressClient?: SafeEgressClient;
  readonly searchProviders?: Partial<Record<SearchProviderId, SearchProviderPort>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: Logger;
  readonly turnState?: TurnSecurityContext;
};

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

function parseJsonWithSchema<T>(rawText: string, schema: z.ZodType<T>, label: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new ValidationError(`${label}: invalid JSON response`, { cause: err });
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new ValidationError(`${label}: ${formatZodIssues(result.error.issues)}`, {
      details: { issues: result.error.issues }
    });
  }
  return result.data;
}

function normalizeSearchItems(
  rawItems: ReadonlyArray<{ readonly title?: string | null; readonly url: string; readonly snippet?: string }>,
  maxResults: number
): SearchResultItem[] {
  const items: SearchResultItem[] = [];
  for (const item of rawItems) {
    if (items.length >= maxResults) {
      break;
    }
    const urlCheck = HttpUrlSchema.safeParse(item.url);
    if (!urlCheck.success) {
      continue;
    }
    const canonicalUrl = new URL(urlCheck.data).toString();
    const title = (item.title ?? "").trim() || canonicalUrl;
    const snippet = (item.snippet ?? "").trim();
    items.push({
      title,
      url: canonicalUrl,
      snippet
    });
  }
  return items;
}

function resolveSearchApiKey(options: CreateSearchProviderOptions, provider: Exclude<SearchProviderId, "remote_searxng">): string {
  const env = options.env ?? process.env;
  const envVarName = options.apiKeyEnvVar ?? DEFAULT_PROVIDER_API_KEY_ENV[provider];
  const key = options.apiKey ?? env[envVarName];
  if (!key || key.trim().length === 0) {
    throw new ConfigError(`Missing API key for search provider "${provider}" (env: ${envVarName})`, {
      code: "SEARCH_API_KEY_MISSING",
      details: { provider, envVarName }
    });
  }
  return key.trim();
}

function buildSearxngEndpoint(rawBaseUrl: string, query: string, maxResults: number): string {
  let base: URL;
  try {
    base = new URL(rawBaseUrl);
  } catch (err) {
    throw new ConfigError(`Invalid remoteSearxngUrl: "${rawBaseUrl}"`, { cause: err });
  }
  if (base.protocol !== "https:") {
    throw new ConfigError(`remoteSearxngUrl must use https://, got "${base.protocol}"`);
  }
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  base.pathname = basePath.endsWith("/search") ? basePath : `${basePath}/search`;
  base.searchParams.set("q", query);
  base.searchParams.set("format", "json");
  base.searchParams.set("pageno", "1");
  base.searchParams.set("count", String(maxResults));
  return base.toString();
}

/**
 * Creates a stateless HTTPS SearchProviderPort adapter routed strictly through SafeEgressClient.
 */
export function createSearchProvider(options: CreateSearchProviderOptions): SearchProviderPort {
  const egressClient = options.egressClient ?? createSafeEgressClient();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_SEARCH_MAX_BODY_BYTES;
  const providerId = options.provider;

  return {
    providerId,

    async search(input, signal) {
      const maxResults = Math.max(1, Math.min(10, Math.trunc(input.maxResults)));
      const query = input.query.trim();
      if (query.length === 0) {
        throw new ValidationError("Search query must not be empty");
      }

      if (providerId === "tavily") {
        const apiKey = resolveSearchApiKey(options, "tavily");
        const res = await egressClient.fetchSafe({
          url: "https://api.tavily.com/search",
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json"
          },
          body: JSON.stringify({
            api_key: apiKey,
            query,
            max_results: maxResults
          }),
          policy: "public_https",
          maxRedirects: 0,
          maxBodyBytes,
          maxDecompressedBytes: maxBodyBytes,
          timeoutMs,
          signal
        });
        if (res.status < 200 || res.status >= 300) {
          throw new ValidationError(`Tavily search failed with HTTP status ${res.status}`);
        }
        const parsed = parseJsonWithSchema(res.bodyBuffer.toString("utf8"), TavilyResponseSchema, "TavilyResponse");
        return {
          provider: "tavily",
          tainted: true,
          results: normalizeSearchItems(
            parsed.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content ?? r.snippet ?? "" })),
            maxResults
          )
        };
      }

      if (providerId === "exa") {
        const apiKey = resolveSearchApiKey(options, "exa");
        const res = await egressClient.fetchSafe({
          url: "https://api.exa.ai/search",
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "x-api-key": apiKey
          },
          body: JSON.stringify({
            query,
            numResults: maxResults,
            contents: { text: { maxCharacters: 600 } }
          }),
          policy: "public_https",
          maxRedirects: 0,
          maxBodyBytes,
          maxDecompressedBytes: maxBodyBytes,
          timeoutMs,
          signal
        });
        if (res.status < 200 || res.status >= 300) {
          throw new ValidationError(`Exa search failed with HTTP status ${res.status}`);
        }
        const parsed = parseJsonWithSchema(res.bodyBuffer.toString("utf8"), ExaResponseSchema, "ExaResponse");
        return {
          provider: "exa",
          tainted: true,
          results: normalizeSearchItems(
            parsed.results.map((r) => ({
              title: r.title ?? "",
              url: r.url,
              snippet: r.text ?? r.snippet ?? r.highlights?.join(" ") ?? ""
            })),
            maxResults
          )
        };
      }

      if (providerId === "brave") {
        const apiKey = resolveSearchApiKey(options, "brave");
        const searchUrl = new URL("https://api.search.brave.com/res/v1/web/search");
        searchUrl.searchParams.set("q", query);
        searchUrl.searchParams.set("count", String(maxResults));
        const res = await egressClient.fetchSafe({
          url: searchUrl.toString(),
          method: "GET",
          headers: {
            accept: "application/json",
            "x-subscription-token": apiKey
          },
          policy: "public_https",
          maxRedirects: 0,
          maxBodyBytes,
          maxDecompressedBytes: maxBodyBytes,
          timeoutMs,
          signal
        });
        if (res.status < 200 || res.status >= 300) {
          throw new ValidationError(`Brave search failed with HTTP status ${res.status}`);
        }
        const parsed = parseJsonWithSchema(res.bodyBuffer.toString("utf8"), BraveResponseSchema, "BraveResponse");
        const rawList = parsed.web?.results ?? parsed.results ?? [];
        return {
          provider: "brave",
          tainted: true,
          results: normalizeSearchItems(
            rawList.map((r) => ({ title: r.title, url: r.url, snippet: r.description ?? r.snippet ?? "" })),
            maxResults
          )
        };
      }

      if (!options.remoteSearxngUrl) {
        throw new ConfigError("remoteSearxngUrl must be configured for provider \"remote_searxng\"");
      }
      const searxUrl = buildSearxngEndpoint(options.remoteSearxngUrl, query, maxResults);
      const res = await egressClient.fetchSafe({
        url: searxUrl,
        method: "GET",
        headers: { accept: "application/json" },
        policy: "public_https",
        maxRedirects: 0,
        maxBodyBytes,
        maxDecompressedBytes: maxBodyBytes,
        timeoutMs,
        signal
      });
      if (res.status < 200 || res.status >= 300) {
        throw new ValidationError(`SearXNG search failed with HTTP status ${res.status}`);
      }
      const parsed = parseJsonWithSchema(res.bodyBuffer.toString("utf8"), SearxngResponseSchema, "SearxngResponse");
      return {
        provider: "remote_searxng",
        tainted: true,
        results: normalizeSearchItems(
          parsed.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content ?? r.snippet ?? "" })),
          maxResults
        )
      };
    }
  };
}

function sanitizeMarkdownUrl(rawUrl: string | null): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("data:")) {
    return null;
  }
  return trimmed.replaceAll(")", "%29");
}

type SerializeDomContext = {
  readonly inPre: boolean;
  readonly listDepth: number;
  readonly domDepth: number;
};

/**
 * Iteratively verifies that a parsed DOM tree stays within node-count and nesting-depth bounds
 * before synchronous Readability or Markdown serialization runs on the single-threaded event loop.
 */
export function assertBoundedDomTree(
  root: DomNodeLike,
  maxNodes: number = DEFAULT_MAX_DOM_NODES,
  maxDepth: number = DEFAULT_MAX_DOM_DEPTH
): void {
  const stack: Array<{ readonly node: DomNodeLike; readonly depth: number }> = [{ node: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) {
      throw new ValidationError(`HTML DOM nesting depth exceeded limit (${maxDepth})`, {
        code: "WEB_FETCH_DOM_TOO_COMPLEX",
        details: { maxDepth }
      });
    }
    visited += 1;
    if (visited > maxNodes) {
      throw new ValidationError(`HTML DOM node count exceeded limit (${maxNodes})`, {
        code: "WEB_FETCH_DOM_TOO_COMPLEX",
        details: { maxNodes }
      });
    }
    const nextDepth = current.depth + 1;
    for (const child of current.node.childNodes) {
      stack.push({ node: child, depth: nextDepth });
    }
  }
}

function serializeChildren(node: DomNodeLike, ctx: SerializeDomContext): string {
  if (ctx.domDepth >= DEFAULT_MAX_DOM_DEPTH) {
    return "";
  }
  const childCtx: SerializeDomContext = {
    inPre: ctx.inPre,
    listDepth: ctx.listDepth,
    domDepth: ctx.domDepth + 1
  };
  let out = "";
  for (const child of node.childNodes) {
    out += serializeNode(child, childCtx);
  }
  return out;
}

function serializeList(
  node: DomNodeLike,
  ordered: boolean,
  listDepth: number,
  domDepth: number
): string {
  if (domDepth >= DEFAULT_MAX_DOM_DEPTH) {
    return "";
  }
  const indent = "  ".repeat(listDepth);
  const lines: string[] = [];
  let itemIndex = 1;
  for (const child of node.childNodes) {
    if (child.nodeType !== 1 || child.nodeName.toUpperCase() !== "LI") {
      continue;
    }
    const marker = ordered ? `${itemIndex}. ` : "- ";
    itemIndex += 1;
    const rawItem = serializeChildren(child, { inPre: false, listDepth: listDepth + 1, domDepth: domDepth + 1 }).trim();
    if (rawItem.length === 0) {
      continue;
    }
    const itemLines = rawItem.split("\n");
    const first = `${indent}${marker}${itemLines[0] ?? ""}`;
    const rest = itemLines.slice(1).map((line) => (line.length > 0 ? `${indent}  ${line}` : ""));
    lines.push([first, ...rest].join("\n"));
  }
  return lines.length > 0 ? `\n${lines.join("\n")}\n` : "";
}

function serializeTable(node: DomNodeLike, domDepth: number): string {
  const rows: string[][] = [];
  const collectRows = (cur: DomNodeLike, depth: number): void => {
    if (depth > DEFAULT_MAX_DOM_DEPTH) {
      return;
    }
    for (const child of cur.childNodes) {
      if (child.nodeType !== 1) {
        continue;
      }
      const tag = child.nodeName.toUpperCase();
      if (tag === "TR") {
        const cells: string[] = [];
        for (const cell of child.childNodes) {
          if (cell.nodeType !== 1) {
            continue;
          }
          const cellTag = cell.nodeName.toUpperCase();
          if (cellTag === "TH" || cellTag === "TD") {
            const text = serializeChildren(cell, { inPre: false, listDepth: 0, domDepth: depth + 1 })
              .replace(/\s+/g, " ")
              .trim()
              .replaceAll("|", "\\|");
            cells.push(text);
          }
        }
        if (cells.length > 0) {
          rows.push(cells);
        }
      } else if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") {
        collectRows(child, depth + 1);
      }
    }
  };
  collectRows(node, domDepth);
  if (rows.length === 0) {
    return "";
  }
  const colCount = Math.max(...rows.map((r) => r.length));
  const normalizeRow = (r: string[]): string => {
    const padded = [...r];
    while (padded.length < colCount) {
      padded.push("");
    }
    return `| ${padded.join(" | ")} |`;
  };
  const header = normalizeRow(rows[0]!);
  const sep = `| ${new Array<string>(colCount).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(normalizeRow);
  return `\n\n${[header, sep, ...body].join("\n")}\n\n`;
}

function serializeNode(
  node: DomNodeLike,
  ctx: SerializeDomContext
): string {
  if (ctx.domDepth > DEFAULT_MAX_DOM_DEPTH) {
    return "";
  }
  if (node.nodeType === 3) {
    const raw = node.textContent ?? "";
    if (ctx.inPre) {
      return raw;
    }
    return raw.replace(/\s+/g, " ");
  }

  if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) {
    return "";
  }

  const tag = node.nodeName.toUpperCase();
  if (SKIP_TAGS.has(tag)) {
    return "";
  }

  if (tag === "BR") {
    return "\n";
  }
  if (tag === "HR") {
    return "\n\n---\n\n";
  }

  if (/^H([1-6])$/.test(tag)) {
    const level = Number(tag.slice(1));
    const inner = serializeChildren(node, { inPre: false, listDepth: ctx.listDepth, domDepth: ctx.domDepth }).trim();
    return inner.length > 0 ? `\n\n${"#".repeat(level)} ${inner}\n\n` : "";
  }

  if (tag === "PRE") {
    const rawCode = (node.textContent ?? "").replace(/\r\n/g, "\n").trimEnd();
    return rawCode.length > 0 ? `\n\n\`\`\`\n${rawCode}\n\`\`\`\n\n` : "";
  }

  if (tag === "CODE") {
    const inner = (node.textContent ?? "").trim();
    if (ctx.inPre) {
      return inner;
    }
    if (inner.length === 0) {
      return "";
    }
    return inner.includes("`") ? `\`\` ${inner} \`\`` : `\`${inner}\``;
  }

  if (tag === "STRONG" || tag === "B") {
    const inner = serializeChildren(node, ctx).trim();
    return inner.length > 0 ? `**${inner}**` : "";
  }

  if (tag === "EM" || tag === "I") {
    const inner = serializeChildren(node, ctx).trim();
    return inner.length > 0 ? `*${inner}*` : "";
  }

  if (tag === "A") {
    const href = sanitizeMarkdownUrl(node.getAttribute?.("href") ?? null);
    const label = serializeChildren(node, ctx).trim();
    if (!href) {
      return label;
    }
    const text = label || href;
    return `[${text}](${href})`;
  }

  if (tag === "IMG") {
    const alt = (node.getAttribute?.("alt") ?? "").replaceAll("[", "\\[").replaceAll("]", "\\]").trim();
    const src = sanitizeMarkdownUrl(node.getAttribute?.("src") ?? null);
    return src ? `![${alt}](${src})` : alt;
  }

  if (tag === "BLOCKQUOTE") {
    const inner = serializeChildren(node, ctx).trim();
    if (inner.length === 0) {
      return "";
    }
    const quoted = inner
      .split("\n")
      .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
      .join("\n");
    return `\n\n${quoted}\n\n`;
  }

  if (tag === "UL") {
    return serializeList(node, false, ctx.listDepth, ctx.domDepth);
  }
  if (tag === "OL") {
    return serializeList(node, true, ctx.listDepth, ctx.domDepth);
  }
  if (tag === "TABLE") {
    return serializeTable(node, ctx.domDepth);
  }

  const inner = serializeChildren(node, ctx);
  if (BLOCK_TAGS.has(tag)) {
    const trimmed = inner.trim();
    return trimmed.length > 0 ? `\n\n${trimmed}\n\n` : "";
  }
  return inner;
}

/**
 * Lightweight built-in linkedom DOM-to-Markdown serializer (zero turndown dependency).
 */
export function htmlToMarkdown(input: string | DomNodeLike): string {
  let root: DomNodeLike;
  if (typeof input === "string") {
    if (input.trim().length === 0) {
      return "";
    }
    const { document } = parseHTML(input);
    const body = document.body as (DomNodeLike & { readonly childNodes: { readonly length?: number } }) | null;
    root = (body && (body.childNodes.length ?? 0) > 0 ? body : document) as unknown as DomNodeLike;
  } else {
    root = input;
  }

  const raw = serializeNode(root, { inPre: false, listDepth: 0, domDepth: 0 });
  return raw
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractContentType(headers: Record<string, string | string[] | undefined>): string {
  const raw = headers["content-type"];
  if (!raw) {
    return "";
  }
  const joined = Array.isArray(raw) ? raw[0] ?? "" : raw;
  return joined.split(";")[0]?.trim().toLowerCase() ?? "";
}

function buildTurnStateFromContext(ctx: ToolExecutionContext, override?: TurnSecurityContext): TurnSecurityContext {
  return (
    override ?? {
      taskId: ctx.taskId,
      tier: "medium",
      sourceChannel: ctx.sourceChannel,
      isScheduledCron: ctx.isScheduledCron,
      tainted_context: ctx.taintedContext,
      userIntentProvenance: ctx.userIntentProvenance
    }
  );
}

/**
 * Creates the lazy-loadable packs.web ToolPackPort (web_search + web_fetch).
 */
export function createWebPack(options: CreateWebPackOptions = {}): ToolPackPort {
  const clock = options.clock ?? new SystemClock();
  const egressClient = options.egressClient ?? createSafeEgressClient();
  const cfg = options.config ?? {};
  const defaultProvider: SearchProviderId = cfg.provider ?? "tavily";
  const maxBodyBytes = Math.min(cfg.fetchMaxBodyBytes ?? DEFAULT_WEB_FETCH_MAX_BODY_BYTES, DEFAULT_WEB_FETCH_MAX_BODY_BYTES);
  const maxHtmlBytesConfig = Math.min(
    cfg.fetchMaxHtmlBytes ?? DEFAULT_WEB_FETCH_MAX_HTML_BYTES,
    DEFAULT_WEB_FETCH_MAX_HTML_BYTES,
    maxBodyBytes
  );
  const timeoutMs = cfg.fetchTimeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS;
  const maxRedirects = Math.min(cfg.fetchMaxRedirects ?? DEFAULT_WEB_FETCH_MAX_REDIRECTS, DEFAULT_WEB_FETCH_MAX_REDIRECTS);

  const providerCache = new Map<SearchProviderId, SearchProviderPort>();
  const getSearchProvider = (providerId: SearchProviderId): SearchProviderPort => {
    const injected = options.searchProviders?.[providerId];
    if (injected) {
      return injected;
    }
    const existing = providerCache.get(providerId);
    if (existing) {
      return existing;
    }
    const created = createSearchProvider({
      provider: providerId,
      apiKeyEnvVar: providerId === defaultProvider ? cfg.apiKeyEnvVar : undefined,
      remoteSearxngUrl: cfg.remoteSearxngUrl,
      env: options.env,
      egressClient,
      timeoutMs
    });
    providerCache.set(providerId, created);
    return created;
  };

  return {
    packId: "web",

    tools() {
      return [
        {
          name: "web_search",
          description: "Search the public web via configured SearchProviderPort (returns tainted untrusted content).",
          inputSchema: WebSearchInputSchema,
          outputSchema: WebSearchOutputSchema,
          mutating: false,
          allowedWhenTainted: true,

          async execute(ctx: ToolExecutionContext, rawInput: unknown, signal: AbortSignal): Promise<WebSearchOutput> {
            const parsed = WebSearchInputSchema.safeParse(rawInput);
            if (!parsed.success) {
              throw new ValidationError(`Invalid web_search input: ${formatZodIssues(parsed.error.issues)}`, {
                details: { issues: parsed.error.issues }
              });
            }

            const providerId = parsed.data.provider ?? defaultProvider;
            const searchProvider = getSearchProvider(providerId);
            const searchRes = await searchProvider.search(
              {
                query: parsed.data.query,
                maxResults: parsed.data.max_results
              },
              signal
            );

            const sourceTag = `web_search:${providerId}`;
            const wrappedResults = searchRes.results.map((item) => ({
              title: wrapUntrustedExternalContent(sourceTag, item.title),
              url: item.url,
              snippet: wrapUntrustedExternalContent(sourceTag, item.snippet)
            }));

            if (options.session) {
              latchTaintedContext(
                options.session,
                buildTurnStateFromContext(ctx, options.turnState),
                sourceTag,
                clock.nowMs()
              );
            }

            options.logger?.debug("Executed web_search", {
              taskId: ctx.taskId,
              provider: providerId,
              resultCount: wrappedResults.length
            });

            return {
              provider: providerId,
              tainted: true,
              results: wrappedResults
            };
          }
        },
        {
          name: "web_fetch",
          description: "Fetch a public HTTPS page via SSRF-hardened SafeEgressClient and extract Markdown (tainted).",
          inputSchema: WebFetchInputSchema,
          outputSchema: WebFetchOutputSchema,
          mutating: false,
          allowedWhenTainted: true,

          async execute(ctx: ToolExecutionContext, rawInput: unknown, signal: AbortSignal): Promise<WebFetchOutput> {
            const parsed = WebFetchInputSchema.safeParse(rawInput);
            if (!parsed.success) {
              throw new ValidationError(`Invalid web_fetch input: ${formatZodIssues(parsed.error.issues)}`, {
                details: { issues: parsed.error.issues }
              });
            }

            const effectiveMaxHtmlBytes = Math.min(parsed.data.max_html_bytes, maxHtmlBytesConfig);
            const res = await egressClient.fetchSafe({
              url: parsed.data.url,
              method: "GET",
              headers: {
                accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
                "accept-encoding": "gzip, deflate, br"
              },
              policy: "public_https",
              allowedPorts: [443],
              maxRedirects,
              maxBodyBytes,
              maxDecompressedBytes: effectiveMaxHtmlBytes,
              timeoutMs,
              signal
            });

            if (res.truncated || res.bodyBuffer.byteLength > effectiveMaxHtmlBytes) {
              throw new ValidationError(
                `web_fetch body exceeded limit (${effectiveMaxHtmlBytes} bytes decompressed / ${maxBodyBytes} bytes raw)`,
                {
                  code: "WEB_FETCH_BODY_TOO_LARGE",
                  details: {
                    finalUrl: res.finalUrl,
                    bodyBytes: res.bodyBuffer.byteLength,
                    maxHtmlBytes: effectiveMaxHtmlBytes,
                    maxBodyBytes
                  }
                }
              );
            }

            const contentType = extractContentType(res.headers);
            const isPlainText = TEXT_CONTENT_TYPE_RE.test(contentType);
            const isHtml = contentType === "" || HTML_CONTENT_TYPE_RE.test(contentType);
            if (!isPlainText && !isHtml) {
              throw new ValidationError(`Unsupported content-type "${contentType}" for web_fetch`, {
                code: "UNSUPPORTED_CONTENT_TYPE",
                details: { contentType, finalUrl: res.finalUrl }
              });
            }

            const rawText = res.bodyBuffer.toString("utf8");
            let markdown = "";
            if (isPlainText) {
              markdown = rawText.trim();
            } else {
              const release = await ctx.executionSlotLock.acquire("web_dom_parse", signal);
              try {
                // Short-lived non-cached linkedom scope so parsed DOM nodes are reclaimed immediately after extraction.
                const { document } = parseHTML(rawText);
                assertBoundedDomTree(document as unknown as DomNodeLike);
                const article = new Readability(document as never, {
                  maxElemsToParse: DEFAULT_MAX_DOM_NODES
                }).parse();
                const title = article?.title?.trim() ?? "";
                const bodyMarkdown =
                  article?.content && article.content.trim().length > 0
                    ? htmlToMarkdown(article.content)
                    : htmlToMarkdown(
                        (document.body && document.body.childNodes.length > 0
                          ? document.body
                          : document) as unknown as DomNodeLike
                      );
                markdown =
                  title.length > 0 && !bodyMarkdown.startsWith(`# ${title}`)
                    ? `# ${title}\n\n${bodyMarkdown}`.trim()
                    : bodyMarkdown;
              } finally {
                release();
              }
            }

            const wrappedMarkdown = wrapUntrustedExternalContent(res.finalUrl, markdown);
            if (options.session) {
              latchTaintedContext(
                options.session,
                buildTurnStateFromContext(ctx, options.turnState),
                `web_fetch:${res.finalUrl}`,
                clock.nowMs()
              );
            }

            options.logger?.debug("Executed web_fetch", {
              taskId: ctx.taskId,
              finalUrl: res.finalUrl,
              status: res.status,
              bytes: res.bodyBuffer.byteLength
            });

            return {
              final_url: res.finalUrl,
              status: res.status,
              content_markdown: wrappedMarkdown,
              truncated: false,
              tainted: true
            };
          }
        }
      ];
    },

    async dispose() {
      providerCache.clear();
    }
  };
}
