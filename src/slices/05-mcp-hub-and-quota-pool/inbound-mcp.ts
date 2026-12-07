import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer, ProtocolError, ProtocolErrorCode, type AuthInfo } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { z } from "zod/v4";
import {
  ConflictError,
  PathTraversalError,
  SystemClock,
  ValidationError,
  type Clock,
  type Logger
} from "../../shared/index.ts";
import {
  AppendLogsInputSchema,
  ReadDocsInputSchema,
  ReadDocsOutputSchema,
  SearchMemoryInputSchema,
  SearchMemoryOutputSchema,
  type DocReader,
  type MemorySearch,
  type MemoryStore
} from "../03-governance-and-memory/index.ts";
import {
  DEFAULT_APPEND_LOGS_RPM,
  assertHttpBindSecurity,
  authorizeMcpToolCall,
  canAccessMcpLifecycle,
  createAppendLogsRateLimiter,
  createBearerTokenVerifier,
  isMcpToolAllowed,
  type AuthenticatedToken,
  type ConfiguredTokenInput,
  type HttpBindSecurityInput
} from "./auth.ts";

export const MAX_INBOUND_BODY_BYTES = 65_536;
export const MAX_MCP_SESSIONS_CAP = 32;
export const DEFAULT_MAX_SESSIONS_PER_TOKEN = 8;
export const DEFAULT_SESSION_IDLE_TTL_MS = 1_800_000;
export const APPEND_LOGS_MAX_SERIALIZED_BYTES = 16_384;

const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const URL_HTTP_HTTPS_SCHEMA = z.url({ protocol: /^https?$/ });

export const AppendLogsOutputSchema = z
  .object({
    id: z.string(),
    path: z.string().startsWith("/memory/external/"),
    fts_indexed_hash: z.string().regex(SHA256_HEX_PATTERN),
    bytes_written: z.int().min(1).max(APPEND_LOGS_MAX_SERIALIZED_BYTES)
  })
  .meta({ id: "AppendLogsOutput", title: "append_logs Output" });

export type AppendLogsOutput = z.infer<typeof AppendLogsOutputSchema>;

export const mcpToolJsonSchemas = {
  search_memory: {
    inputSchema: z.toJSONSchema(SearchMemoryInputSchema),
    outputSchema: z.toJSONSchema(SearchMemoryOutputSchema)
  },
  read_docs: {
    inputSchema: z.toJSONSchema(ReadDocsInputSchema),
    outputSchema: z.toJSONSchema(ReadDocsOutputSchema)
  },
  append_logs: {
    inputSchema: z.toJSONSchema(AppendLogsInputSchema),
    outputSchema: z.toJSONSchema(AppendLogsOutputSchema)
  }
} as const;

export type InboundMcpHandlerOptions = {
  readonly enabled: boolean;
  readonly sourceUrl: string;
  readonly tokens: readonly ConfiguredTokenInput[];
  readonly memorySearch: MemorySearch;
  readonly docReader: DocReader;
  readonly memoryStore: MemoryStore;
  readonly appendLogsRpm?: number;
  readonly maxMcpSessions?: number;
  readonly maxSessionsPerToken?: number;
  readonly sessionIdleTtlMs?: number;
  readonly enableJsonResponse?: boolean;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly httpBind?: HttpBindSecurityInput;
  readonly serverInfo?: {
    readonly name: string;
    readonly version: string;
  };
};

export interface InboundMcpHandler {
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  close(): Promise<void>;
  getActiveSessionCount(): number;
  evictExpiredSessions(): Promise<number>;
}

type McpSessionRecord = {
  readonly sessionId: string;
  readonly tokenId: string;
  readonly server: McpServer;
  readonly transport: NodeStreamableHTTPServerTransport;
  lastActivityMs: number;
};

type PendingHttpResponseState = {
  httpStatus?: number;
};

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Payload Too Large: body exceeds ${MAX_INBOUND_BODY_BYTES} byte cap`);
    this.name = "PayloadTooLargeError";
  }
}

const pendingStatusStorage = new AsyncLocalStorage<PendingHttpResponseState>();

function setPendingHttpStatus(statusCode: number): void {
  const store = pendingStatusStorage.getStore();
  if (store && store.httpStatus === undefined) {
    store.httpStatus = statusCode;
  }
}

function writeJsonRpcHttpError(
  res: ServerResponse,
  httpStatus: number,
  jsonRpcCode: number,
  message: string,
  linkHeader: string,
  options: { readonly id?: string | number | null; readonly closeConnection?: boolean; readonly extraHeaders?: Record<string, string> } = {}
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Link: linkHeader,
    ...options.extraHeaders
  };
  if (options.closeConnection) {
    headers.Connection = "close";
  }
  res.writeHead(httpStatus, headers);
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id: options.id ?? null,
      error: {
        code: jsonRpcCode,
        message
      }
    })
  );
}

function hasCompressedContentEncoding(req: IncomingMessage): boolean {
  const rawHeader = req.headers["content-encoding"];
  if (rawHeader === undefined) {
    return false;
  }
  const values = Array.isArray(rawHeader) ? rawHeader : [rawHeader];
  for (const val of values) {
    for (const part of val.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (normalized.length > 0 && normalized !== "identity") {
        return true;
      }
    }
  }
  return false;
}

function readBoundedRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      return Promise.reject(new PayloadTooLargeError());
    }
  } else if (Array.isArray(contentLengthHeader)) {
    return Promise.reject(new ValidationError("Duplicate Content-Length headers are forbidden"));
  }

  return new Promise<Buffer>((resolve, reject) => {
    let totalBytes = 0;
    let settled = false;
    const chunks: Buffer[] = [];

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error("Request stream aborted"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function asMessageList(parsedBody: unknown): readonly Record<string, unknown>[] {
  const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      out.push(item as Record<string, unknown>);
    }
  }
  return out;
}

function extractRpcId(msg: Record<string, unknown>): string | number | null {
  const id = msg.id;
  if (typeof id === "string" || typeof id === "number") {
    return id;
  }
  return null;
}

/**
 * Creates the Streamable HTTP /mcp router backed by @modelcontextprotocol/server v2 and @modelcontextprotocol/node.
 */
export function createInboundMcpHandler(options: InboundMcpHandlerOptions): InboundMcpHandler {
  const sourceCheck = URL_HTTP_HTTPS_SCHEMA.safeParse(options.sourceUrl);
  if (!sourceCheck.success) {
    throw new ValidationError(`Invalid mcp.sourceUrl: ${sourceCheck.error.message}`);
  }
  const sourceUrl = sourceCheck.data;
  const linkHeader = `<${sourceUrl}>; rel="source"`;

  if (options.httpBind) {
    assertHttpBindSecurity(options.httpBind);
  }

  const maxMcpSessions = options.maxMcpSessions ?? MAX_MCP_SESSIONS_CAP;
  if (!Number.isInteger(maxMcpSessions) || maxMcpSessions < 1 || maxMcpSessions > MAX_MCP_SESSIONS_CAP) {
    throw new ValidationError(
      `maxMcpSessions must be an integer in 1..${MAX_MCP_SESSIONS_CAP}, got: ${String(maxMcpSessions)}`
    );
  }
  const maxSessionsPerToken = options.maxSessionsPerToken ?? Math.min(DEFAULT_MAX_SESSIONS_PER_TOKEN, maxMcpSessions);
  if (!Number.isInteger(maxSessionsPerToken) || maxSessionsPerToken < 1 || maxSessionsPerToken > maxMcpSessions) {
    throw new ValidationError(
      `maxSessionsPerToken must be an integer in 1..${maxMcpSessions}, got: ${String(maxSessionsPerToken)}`
    );
  }

  const sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
  if (!Number.isInteger(sessionIdleTtlMs) || sessionIdleTtlMs < 1000) {
    throw new ValidationError(
      `sessionIdleTtlMs must be an integer >= 1000, got: ${String(sessionIdleTtlMs)}`
    );
  }

  const clock = options.clock ?? new SystemClock();
  const enableJsonResponse = options.enableJsonResponse ?? true;
  const serverInfo = options.serverInfo ?? { name: "narin-mcp-hub", version: "1.0.0" };
  const verifier = createBearerTokenVerifier(options.tokens);
  const rateLimiter = createAppendLogsRateLimiter({
    maxRpm: options.appendLogsRpm ?? DEFAULT_APPEND_LOGS_RPM,
    clock
  });

  const sessions = new Map<string, McpSessionRecord>();
  const pendingCreationsByToken = new Map<string, number>();
  let pendingSessionCreations = 0;

  const evictionIntervalMs = Math.min(60_000, Math.max(1_000, Math.floor(sessionIdleTtlMs / 2)));
  const evictionTimer = setInterval(() => {
    void evictExpiredSessions().catch(() => {
      // Best-effort background session expiry sweep
    });
  }, evictionIntervalMs);
  evictionTimer.unref?.();

  async function closeSessionRecord(record: McpSessionRecord): Promise<void> {
    sessions.delete(record.sessionId);
    try {
      await record.server.close();
    } catch {
      // Ignore close error during teardown
    }
  }

  async function evictExpiredSessions(): Promise<number> {
    const nowMs = clock.nowMs();
    const expired: McpSessionRecord[] = [];
    for (const record of sessions.values()) {
      if (nowMs - record.lastActivityMs >= sessionIdleTtlMs) {
        expired.push(record);
      }
    }
    for (const record of expired) {
      await closeSessionRecord(record);
    }
    return expired.length;
  }

  function formatToolTextResult<T extends Record<string, unknown>>(payload: T) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      structuredContent: payload
    };
  }

  function createSessionServer(token: AuthenticatedToken): McpServer {
    const server = new McpServer(serverInfo, {
      capabilities: {
        tools: { listChanged: false },
        experimental: {
          agplSourceOffer: {
            license: "AGPL-3.0-or-later",
            sourceUrl
          }
        }
      }
    });

    if (isMcpToolAllowed(token, "search_memory")) {
      server.registerTool(
        "search_memory",
        {
          title: "Search Memory",
          description: "Read-only BM25 full-text search across indexed Narin memory logs.",
          inputSchema: SearchMemoryInputSchema,
          outputSchema: SearchMemoryOutputSchema,
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
        },
        async (args) => formatToolTextResult(options.memorySearch.search(args))
      );
    }

    if (isMcpToolAllowed(token, "read_docs")) {
      server.registerTool(
        "read_docs",
        {
          title: "Read Docs",
          description: "Root-jailed read-only line-window reader for /agents, /playbooks, /memory, and principles.md.",
          inputSchema: ReadDocsInputSchema,
          outputSchema: ReadDocsOutputSchema,
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
        },
        async (args) => formatToolTextResult(options.docReader.readDocs(args))
      );
    }

    if (isMcpToolAllowed(token, "append_logs")) {
      server.registerTool(
        "append_logs",
        {
          title: "Append Logs",
          description: "Append a tainted external log entry under /memory/external/ with atomic O_EXCL creation.",
          inputSchema: AppendLogsInputSchema,
          outputSchema: AppendLogsOutputSchema,
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
        },
        async (args) => formatToolTextResult(options.memoryStore.appendExternalLog(args))
      );
    }

    // Override tools/call to enforce per-tool authorization, rate-limiting, -32602 Zod validation, and 403/409/429 HTTP statuses.
    server.server.setRequestHandler("tools/call", async (request) => {
      const toolName = request.params.name;
      const rawArgs = request.params.arguments ?? {};

      if (toolName !== "search_memory" && toolName !== "read_docs" && toolName !== "append_logs") {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown MCP tool "${toolName}"`);
      }

      try {
        authorizeMcpToolCall(token, toolName);
      } catch (err) {
        setPendingHttpStatus(403);
        throw new ProtocolError(
          -32003,
          err instanceof Error ? err.message : `Forbidden tool "${toolName}"`
        );
      }

      if (toolName === "search_memory") {
        const parsed = SearchMemoryInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Invalid arguments for tool "search_memory": ${parsed.error.message}`,
            { issues: parsed.error.issues }
          );
        }
        return formatToolTextResult(options.memorySearch.search(parsed.data));
      }

      if (toolName === "read_docs") {
        const parsed = ReadDocsInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Invalid arguments for tool "read_docs": ${parsed.error.message}`,
            { issues: parsed.error.issues }
          );
        }
        try {
          return formatToolTextResult(options.docReader.readDocs(parsed.data));
        } catch (err) {
          if (err instanceof PathTraversalError) {
            setPendingHttpStatus(403);
            throw new ProtocolError(-32003, err.message);
          }
          if (err instanceof ValidationError) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, err.message);
          }
          return {
            content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
            isError: true
          };
        }
      }

      // append_logs: enforce per-token rate limit BEFORE schema/store checks so rejected attempts are counted.
      const rateCheck = rateLimiter.recordAndCheck(token.id);
      if (!rateCheck.allowed) {
        setPendingHttpStatus(429);
        throw new ProtocolError(
          -32029,
          `Rate limit exceeded for append_logs (${rateCheck.limit} rpm)`,
          { retryAfterMs: rateCheck.retryAfterMs, limit: rateCheck.limit }
        );
      }

      const parsed = AppendLogsInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Invalid arguments for tool "append_logs": ${parsed.error.message}`,
          { issues: parsed.error.issues }
        );
      }

      try {
        return formatToolTextResult(options.memoryStore.appendExternalLog(parsed.data));
      } catch (err) {
        if (err instanceof ConflictError) {
          setPendingHttpStatus(409);
          throw new ProtocolError(-32009, err.message);
        }
        if (err instanceof ValidationError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, err.message);
        }
        if (err instanceof PathTraversalError) {
          setPendingHttpStatus(403);
          throw new ProtocolError(-32003, err.message);
        }
        throw err;
      }
    });

    return server;
  }

  async function dispatchThroughTransport(
    req: IncomingMessage & { auth?: AuthInfo },
    res: ServerResponse,
    transport: NodeStreamableHTTPServerTransport,
    parsedBody?: unknown
  ): Promise<void> {
    const statusBox: PendingHttpResponseState = {};
    const originalWriteHead = res.writeHead.bind(res);
    res.setHeader("Link", linkHeader);

    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      const finalStatus = statusBox.httpStatus ?? statusCode;
      if (!res.hasHeader("link")) {
        res.setHeader("Link", linkHeader);
      }
      return (originalWriteHead as (...args: unknown[]) => ServerResponse)(finalStatus, ...rest);
    }) as typeof res.writeHead;

    try {
      await pendingStatusStorage.run(statusBox, () =>
        transport.handleRequest(req, res, parsedBody)
      );
    } finally {
      res.writeHead = originalWriteHead;
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Link", linkHeader);

    if (!options.enabled) {
      writeJsonRpcHttpError(res, 404, -32000, "Inbound MCP endpoint is disabled", linkHeader);
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      writeJsonRpcHttpError(res, 405, -32000, "Method not allowed.", linkHeader, {
        extraHeaders: { Allow: "GET, POST, DELETE" }
      });
      return;
    }

    const authResult = verifier.authenticateHeader(req.headers.authorization);
    if (!authResult.ok) {
      writeJsonRpcHttpError(res, 401, -32001, authResult.message, linkHeader);
      return;
    }
    const token = authResult.token;

    if (!canAccessMcpLifecycle(token)) {
      writeJsonRpcHttpError(
        res,
        403,
        -32003,
        `Token "${token.id}" lacks read_only or append_only scope for /mcp`,
        linkHeader
      );
      return;
    }

    if (hasCompressedContentEncoding(req)) {
      writeJsonRpcHttpError(
        res,
        415,
        -32000,
        "Unsupported Content-Encoding: compressed payloads are rejected",
        linkHeader,
        { closeConnection: true }
      );
      return;
    }

    await evictExpiredSessions();

    const authedReq = req as IncomingMessage & { auth?: AuthInfo };
    const rawBearer = req.headers.authorization?.trim().slice(7).trim() ?? "";
    authedReq.auth = {
      token: rawBearer,
      clientId: token.id,
      scopes: [...token.scopes]
    };

    if (method === "GET" || method === "DELETE") {
      const sessionIdHeader = req.headers["mcp-session-id"];
      if (typeof sessionIdHeader !== "string" || sessionIdHeader.trim().length === 0) {
        writeJsonRpcHttpError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required", linkHeader);
        return;
      }
      const record = sessions.get(sessionIdHeader);
      if (!record) {
        writeJsonRpcHttpError(res, 404, -32001, "Session not found", linkHeader);
        return;
      }
      if (record.tokenId !== token.id) {
        writeJsonRpcHttpError(
          res,
          403,
          -32003,
          "Forbidden: mcp-session-id does not belong to authenticated token",
          linkHeader
        );
        return;
      }
      record.lastActivityMs = clock.nowMs();
      await dispatchThroughTransport(authedReq, res, record.transport);
      return;
    }

    // POST /mcp: enforce 64 KB raw stream body cap prior to JSON.parse()
    let rawBody: Buffer;
    try {
      rawBody = await readBoundedRequestBody(req, MAX_INBOUND_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJsonRpcHttpError(
          res,
          413,
          -32000,
          `Payload Too Large: body exceeds ${MAX_INBOUND_BODY_BYTES} byte limit`,
          linkHeader,
          { closeConnection: true }
        );
        return;
      }
      if (err instanceof ValidationError) {
        writeJsonRpcHttpError(res, 400, -32600, err.message, linkHeader, { closeConnection: true });
        return;
      }
      options.logger?.warn("Failed reading inbound /mcp request body", {
        error: err instanceof Error ? err.message : String(err)
      });
      writeJsonRpcHttpError(res, 400, -32700, "Parse error: Failed reading request body", linkHeader);
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody.toString("utf8"));
    } catch {
      writeJsonRpcHttpError(res, 400, -32700, "Parse error: Invalid JSON", linkHeader);
      return;
    }

    const messages = asMessageList(parsedBody);
    const isInit = messages.some((msg) => msg.method === "initialize");

    // Pre-check per-tool scope on single/batched tools/call before dispatching when out of scope
    for (const msg of messages) {
      if (msg.method === "tools/call") {
        const params = typeof msg.params === "object" && msg.params !== null ? (msg.params as Record<string, unknown>) : undefined;
        const toolName = params?.name;
        if (
          (toolName === "search_memory" || toolName === "read_docs" || toolName === "append_logs") &&
          !isMcpToolAllowed(token, toolName)
        ) {
          writeJsonRpcHttpError(
            res,
            403,
            -32003,
            `Token "${token.id}" is not authorized to invoke MCP tool "${toolName}"`,
            linkHeader,
            { id: extractRpcId(msg) }
          );
          return;
        }
      }
    }

    if (isInit) {
      let activeForToken = 0;
      for (const rec of sessions.values()) {
        if (rec.tokenId === token.id) {
          activeForToken += 1;
        }
      }
      const pendingForToken = pendingCreationsByToken.get(token.id) ?? 0;
      if (activeForToken + pendingForToken >= maxSessionsPerToken) {
        writeJsonRpcHttpError(
          res,
          503,
          -32000,
          `Maximum active MCP sessions (${maxSessionsPerToken}) reached for token "${token.id}"`,
          linkHeader
        );
        return;
      }
      if (sessions.size + pendingSessionCreations >= maxMcpSessions) {
        writeJsonRpcHttpError(
          res,
          503,
          -32000,
          `Maximum active MCP sessions (${maxMcpSessions}) reached`,
          linkHeader
        );
        return;
      }

      pendingSessionCreations += 1;
      pendingCreationsByToken.set(token.id, pendingForToken + 1);
      const server = createSessionServer(token);
      let createdRecord: McpSessionRecord | undefined;
      try {
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse,
          onsessioninitialized: (sessionId) => {
            createdRecord = {
              sessionId,
              tokenId: token.id,
              server,
              transport,
              lastActivityMs: clock.nowMs()
            };
            sessions.set(sessionId, createdRecord);
          },
          onsessionclosed: async (sessionId) => {
            const existing = sessions.get(sessionId);
            if (existing) {
              await closeSessionRecord(existing);
            }
          }
        });

        await server.connect(transport);
        await dispatchThroughTransport(authedReq, res, transport, parsedBody);
      } finally {
        pendingSessionCreations = Math.max(0, pendingSessionCreations - 1);
        const remainingForToken = (pendingCreationsByToken.get(token.id) ?? 1) - 1;
        if (remainingForToken > 0) {
          pendingCreationsByToken.set(token.id, remainingForToken);
        } else {
          pendingCreationsByToken.delete(token.id);
        }
        if (!createdRecord) {
          try {
            await server.close();
          } catch {
            // Ignore cleanup failure for failed initialize
          }
        }
      }
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    if (typeof sessionIdHeader !== "string" || sessionIdHeader.trim().length === 0) {
      writeJsonRpcHttpError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required", linkHeader);
      return;
    }

    const record = sessions.get(sessionIdHeader);
    if (!record) {
      writeJsonRpcHttpError(res, 404, -32001, "Session not found", linkHeader);
      return;
    }

    if (record.tokenId !== token.id) {
      writeJsonRpcHttpError(
        res,
        403,
        -32003,
        "Forbidden: mcp-session-id does not belong to authenticated token",
        linkHeader
      );
      return;
    }

    record.lastActivityMs = clock.nowMs();
    await dispatchThroughTransport(authedReq, res, record.transport, parsedBody);
  }

  async function close(): Promise<void> {
    clearInterval(evictionTimer);
    const active = Array.from(sessions.values());
    for (const record of active) {
      await closeSessionRecord(record);
    }
  }

  function getActiveSessionCount(): number {
    const nowMs = clock.nowMs();
    let count = 0;
    for (const record of sessions.values()) {
      if (nowMs - record.lastActivityMs < sessionIdleTtlMs) {
        count += 1;
      }
    }
    return count;
  }

  return {
    handleRequest,
    close,
    getActiveSessionCount,
    evictExpiredSessions
  };
}
