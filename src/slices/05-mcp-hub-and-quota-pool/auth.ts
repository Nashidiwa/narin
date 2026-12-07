import crypto from "node:crypto";
import { z } from "zod/v4";
import {
  McpTokenConfigSchema,
  RateLimitError,
  SecurityError,
  SystemClock,
  ValidationError,
  type Clock
} from "../../shared/index.ts";

export const TOKEN_SCOPES = [
  "read_only",
  "append_only",
  "operator_admin",
  "bridge_worker"
] as const;

export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const MCP_TOOL_NAMES = ["search_memory", "read_docs", "append_logs"] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export const MCP_LIFECYCLE_METHODS = [
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list"
] as const;
export type McpLifecycleMethod = (typeof MCP_LIFECYCLE_METHODS)[number];

export const READ_ONLY_HTTP_COMMANDS = ["status", "quota", "about"] as const;
export const MUTATING_HTTP_COMMANDS = ["run", "approve", "resume", "cancel"] as const;
export const ALL_HTTP_COMMANDS = [...READ_ONLY_HTTP_COMMANDS, ...MUTATING_HTTP_COMMANDS] as const;
export type HttpCommandName = (typeof ALL_HTTP_COMMANDS)[number];

export const DEFAULT_APPEND_LOGS_RPM = 30;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const BEARER_HEADER_RE = /^Bearer\s+(\S+)$/i;
const PRECEDENT_APPROVE_PATH_RE = /^\/api\/precedents\/([A-Za-z0-9_-]{1,64})\/approve$/;
const READ_ONLY_COMMAND_SET = new Set<string>(READ_ONLY_HTTP_COMMANDS);
const MUTATING_COMMAND_SET = new Set<string>(MUTATING_HTTP_COMMANDS);
const MCP_LIFECYCLE_METHOD_SET = new Set<string>(MCP_LIFECYCLE_METHODS);

export const ConfiguredTokenInputSchema = McpTokenConfigSchema;
export type ConfiguredTokenInput = z.infer<typeof ConfiguredTokenInputSchema>;

export type AuthenticatedToken = {
  readonly id: string;
  readonly scopes: readonly TokenScope[];
};

export type AuthFailure = {
  readonly ok: false;
  readonly httpStatus: 401 | 403;
  readonly jsonRpcCode: -32001 | -32003;
  readonly code: "AUTH_UNAUTHORIZED" | "AUTH_FORBIDDEN";
  readonly message: string;
};

export type AuthSuccess = {
  readonly ok: true;
  readonly token: AuthenticatedToken;
};

export type AuthResult = AuthSuccess | AuthFailure;

export type HttpBindSecurityInput = {
  readonly host: string;
  readonly tls: {
    readonly enabled: boolean;
    readonly certPath?: string | undefined;
    readonly keyPath?: string | undefined;
    readonly caPath?: string | undefined;
    readonly requireClientCert?: boolean | undefined;
  };
};

type CompiledTokenEntry = {
  readonly id: string;
  readonly scopes: readonly TokenScope[];
  readonly scopeSet: ReadonlySet<TokenScope>;
  readonly digestBuffer: Buffer;
};

/**
 * Returns true when the configured HTTP bind host resolves strictly to loopback.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Rejects plain HTTP bindings on non-loopback interfaces at config/startup time.
 */
export function assertHttpBindSecurity(httpConfig: HttpBindSecurityInput): void {
  if (!httpConfig.tls.enabled && !isLoopbackHost(httpConfig.host)) {
    throw new ValidationError(
      `Plain HTTP binding outside loopback (127.0.0.1, ::1, localhost) is forbidden; got "${httpConfig.host}"`,
      {
        code: "NON_LOOPBACK_PLAIN_HTTP_FORBIDDEN",
        details: { host: httpConfig.host, tlsEnabled: false }
      }
    );
  }
  if (httpConfig.tls.enabled && (!httpConfig.tls.certPath || !httpConfig.tls.keyPath)) {
    throw new ValidationError("http.tls.enabled requires both certPath and keyPath", {
      code: "TLS_CREDENTIALS_MISSING"
    });
  }
  if (httpConfig.tls.enabled && httpConfig.tls.requireClientCert && !httpConfig.tls.caPath) {
    throw new ValidationError("http.tls.requireClientCert requires http.tls.caPath", {
      code: "TLS_CA_MISSING"
    });
  }
}

/**
 * Extracts a presented Bearer token from an Authorization header value.
 */
export function extractBearerToken(authorizationHeader: string | readonly string[] | undefined): string | null {
  if (typeof authorizationHeader !== "string") {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  const match = BEARER_HEADER_RE.exec(trimmed);
  if (!match || !match[1]) {
    return null;
  }
  return match[1];
}

/**
 * Computes the lowercase SHA-256 hex digest of a plaintext Bearer token.
 */
export function hashBearerTokenSha256(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export interface BearerTokenVerifier {
  authenticateHeader(authorizationHeader: string | readonly string[] | undefined): AuthResult;
  verifyHeader(authorizationHeader: string | readonly string[] | undefined): AuthenticatedToken;
  verifyRawToken(rawToken: string): AuthenticatedToken;
}

/**
 * Creates a constant-time SHA-256 Bearer token verifier evaluating every configured digest.
 */
export function createBearerTokenVerifier(
  tokens: readonly ConfiguredTokenInput[]
): BearerTokenVerifier {
  const compiled: CompiledTokenEntry[] = [];
  const seenIds = new Set<string>();

  for (const rawEntry of tokens) {
    const parsed = ConfiguredTokenInputSchema.safeParse(rawEntry);
    if (!parsed.success) {
      throw new ValidationError(`Invalid MCP token configuration: ${parsed.error.message}`, {
        details: { issues: parsed.error.issues }
      });
    }
    const entry = parsed.data;
    if (seenIds.has(entry.id)) {
      throw new ValidationError(`Duplicate token id "${entry.id}"`);
    }
    seenIds.add(entry.id);
    if (
      (entry.scopes.includes("bridge_worker") || entry.scopes.includes("append_only")) &&
      entry.scopes.includes("operator_admin")
    ) {
      throw new ValidationError(
        `Token "${entry.id}" cannot combine operator_admin with bridge_worker or append_only`
      );
    }

    compiled.push({
      id: entry.id,
      scopes: [...entry.scopes],
      scopeSet: new Set(entry.scopes),
      digestBuffer: Buffer.from(entry.tokenSha256, "hex")
    });
  }

  function matchDigestConstantTime(rawToken: string): AuthenticatedToken | null {
    if (rawToken.length === 0) {
      return null;
    }
    const presentedDigest = crypto.createHash("sha256").update(rawToken, "utf8").digest();
    let matched: CompiledTokenEntry | null = null;

    // Compare ALL configured digests unconditionally with no early loop exit.
    for (let i = 0; i < compiled.length; i += 1) {
      const candidate = compiled[i]!;
      const isMatch = crypto.timingSafeEqual(presentedDigest, candidate.digestBuffer);
      if (isMatch && matched === null) {
        matched = candidate;
      }
    }

    if (matched === null) {
      return null;
    }
    return {
      id: matched.id,
      scopes: matched.scopes
    };
  }

  function authenticateHeader(authorizationHeader: string | readonly string[] | undefined): AuthResult {
    const rawToken = extractBearerToken(authorizationHeader);
    if (rawToken === null) {
      return {
        ok: false,
        httpStatus: 401,
        jsonRpcCode: -32001,
        code: "AUTH_UNAUTHORIZED",
        message: "Missing or malformed Authorization: Bearer token"
      };
    }
    const matched = matchDigestConstantTime(rawToken);
    if (matched === null) {
      return {
        ok: false,
        httpStatus: 401,
        jsonRpcCode: -32001,
        code: "AUTH_UNAUTHORIZED",
        message: "Invalid Bearer token"
      };
    }
    return { ok: true, token: matched };
  }

  function verifyRawToken(rawToken: string): AuthenticatedToken {
    const matched = matchDigestConstantTime(rawToken);
    if (matched === null) {
      throw new SecurityError("Invalid Bearer token", {
        code: "AUTH_UNAUTHORIZED",
        details: { httpStatus: 401, jsonRpcCode: -32001 }
      });
    }
    return matched;
  }

  function verifyHeader(authorizationHeader: string | readonly string[] | undefined): AuthenticatedToken {
    const res = authenticateHeader(authorizationHeader);
    if (!res.ok) {
      throw new SecurityError(res.message, {
        code: res.code,
        details: { httpStatus: res.httpStatus, jsonRpcCode: res.jsonRpcCode }
      });
    }
    return res.token;
  }

  return {
    authenticateHeader,
    verifyHeader,
    verifyRawToken
  };
}

export function hasTokenScope(token: AuthenticatedToken, scope: TokenScope): boolean {
  return token.scopes.includes(scope);
}

/**
 * Returns true if the token holds read_only or append_only for MCP lifecycle operations.
 */
export function canAccessMcpLifecycle(token: AuthenticatedToken): boolean {
  return hasTokenScope(token, "read_only") || hasTokenScope(token, "append_only");
}

/**
 * Checks authorization for an MCP HTTP method (GET/DELETE) or JSON-RPC lifecycle method.
 */
export function authorizeMcpLifecycle(
  token: AuthenticatedToken,
  operation: McpLifecycleMethod | "GET /mcp" | "DELETE /mcp"
): void {
  if (
    operation !== "GET /mcp" &&
    operation !== "DELETE /mcp" &&
    !MCP_LIFECYCLE_METHOD_SET.has(operation)
  ) {
    throw new SecurityError(`Unsupported MCP lifecycle operation "${operation}"`, {
      code: "AUTH_FORBIDDEN",
      details: { httpStatus: 403, jsonRpcCode: -32003, tokenId: token.id, operation }
    });
  }
  if (!canAccessMcpLifecycle(token)) {
    throw new SecurityError(
      `Token "${token.id}" lacks read_only or append_only scope for MCP operation "${operation}"`,
      {
        code: "AUTH_FORBIDDEN",
        details: { httpStatus: 403, jsonRpcCode: -32003, tokenId: token.id, operation }
      }
    );
  }
}

/**
 * Returns true when the token scope permits calling the named MCP tool.
 */
export function isMcpToolAllowed(token: AuthenticatedToken, toolName: string): boolean {
  if (toolName === "search_memory" || toolName === "read_docs") {
    return hasTokenScope(token, "read_only");
  }
  if (toolName === "append_logs") {
    return hasTokenScope(token, "append_only");
  }
  return false;
}

/**
 * Returns the ordered list of MCP tools visible to this token in tools/list.
 */
export function getAllowedMcpTools(token: AuthenticatedToken): readonly McpToolName[] {
  return MCP_TOOL_NAMES.filter((name) => isMcpToolAllowed(token, name));
}

/**
 * Enforces per-tool scope authorization for MCP tools/call.
 */
export function authorizeMcpToolCall(token: AuthenticatedToken, toolName: string): void {
  if (!isMcpToolAllowed(token, toolName)) {
    throw new SecurityError(
      `Token "${token.id}" is not authorized to invoke MCP tool "${toolName}"`,
      {
        code: "AUTH_FORBIDDEN",
        details: { httpStatus: 403, jsonRpcCode: -32003, tokenId: token.id, toolName }
      }
    );
  }
}

/**
 * Enforces HTTP API scope rules for /api/status, /api/tasks, /api/commands, and /api/precedents/:id/approve.
 */
export function authorizeHttpApiRequest(
  token: AuthenticatedToken,
  method: string,
  pathname: string,
  command?: string
): void {
  const upperMethod = method.toUpperCase();
  const isOperator = hasTokenScope(token, "operator_admin");
  const isReadOnly = hasTokenScope(token, "read_only");

  if (upperMethod === "GET" && (pathname === "/api/status" || pathname === "/api/tasks")) {
    if (isReadOnly || isOperator) {
      return;
    }
    throw new SecurityError(
      `Token "${token.id}" lacks read_only or operator_admin scope for GET ${pathname}`,
      {
        code: "AUTH_FORBIDDEN",
        details: { httpStatus: 403, tokenId: token.id, method: upperMethod, pathname }
      }
    );
  }

  if (upperMethod === "POST" && pathname === "/api/commands") {
    if (!command) {
      throw new ValidationError("POST /api/commands authorization requires a command name");
    }
    if (READ_ONLY_COMMAND_SET.has(command)) {
      if (isReadOnly || isOperator) {
        return;
      }
      throw new SecurityError(
        `Token "${token.id}" lacks read_only or operator_admin scope for command "${command}"`,
        {
          code: "AUTH_FORBIDDEN",
          details: { httpStatus: 403, tokenId: token.id, command }
        }
      );
    }
    if (MUTATING_COMMAND_SET.has(command)) {
      if (isOperator) {
        return;
      }
      throw new SecurityError(
        `Token "${token.id}" lacks operator_admin scope for mutating command "${command}"`,
        {
          code: "AUTH_FORBIDDEN",
          details: { httpStatus: 403, tokenId: token.id, command }
        }
      );
    }
    throw new ValidationError(`Unknown HTTP command "${command}"`);
  }

  if (upperMethod === "POST" && PRECEDENT_APPROVE_PATH_RE.test(pathname)) {
    if (isOperator) {
      return;
    }
    throw new SecurityError(
      `Token "${token.id}" lacks operator_admin scope for POST ${pathname}`,
      {
        code: "AUTH_FORBIDDEN",
        details: { httpStatus: 403, tokenId: token.id, method: upperMethod, pathname }
      }
    );
  }

  throw new SecurityError(
    `Token "${token.id}" is not authorized for ${upperMethod} ${pathname}`,
    {
      code: "AUTH_FORBIDDEN",
      details: { httpStatus: 403, tokenId: token.id, method: upperMethod, pathname }
    }
  );
}

/**
 * Enforces bridge_worker scope for /bridge/ws upgrades and matching worker_id on WORKER_HELLO.
 */
export function authorizeBridgeWorker(token: AuthenticatedToken, workerId?: string): void {
  if (!hasTokenScope(token, "bridge_worker")) {
    throw new SecurityError(
      `Token "${token.id}" lacks bridge_worker scope for outbound bridge`,
      {
        code: "AUTH_FORBIDDEN",
        details: { httpStatus: 403, tokenId: token.id }
      }
    );
  }
  if (workerId !== undefined && workerId !== token.id) {
    throw new SecurityError(
      `WORKER_HELLO worker_id "${workerId}" does not match authenticated token id "${token.id}"`,
      {
        code: "WORKER_ID_MISMATCH",
        details: { httpStatus: 403, tokenId: token.id, workerId }
      }
    );
  }
}

export type AppendLogsRateLimiterOptions = {
  readonly maxRpm?: number;
  readonly windowMs?: number;
  readonly clock?: Clock;
};

export type RateLimitCheckResult =
  | {
      readonly allowed: true;
      readonly remaining: number;
      readonly limit: number;
    }
  | {
      readonly allowed: false;
      readonly retryAfterMs: number;
      readonly limit: number;
    };

export interface AppendLogsRateLimiter {
  readonly maxRpm: number;
  readonly windowMs: number;
  recordAndCheck(tokenId: string): RateLimitCheckResult;
  assertAllowed(tokenId: string): void;
  getCountInWindow(tokenId: string): number;
}

/**
 * Creates a per-token sliding-window rate limiter for append_logs using an injected Clock.
 * Records every attempt that reaches the limiter (including downstream schema/conflict rejections).
 */
export function createAppendLogsRateLimiter(
  options: AppendLogsRateLimiterOptions = {}
): AppendLogsRateLimiter {
  const maxRpm = options.maxRpm ?? DEFAULT_APPEND_LOGS_RPM;
  const windowMs = options.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const clock = options.clock ?? new SystemClock();

  if (!Number.isInteger(maxRpm) || maxRpm < 1 || maxRpm > 60) {
    throw new ValidationError(`appendLogsRpm must be an integer in 1..60, got: ${String(maxRpm)}`);
  }
  if (!Number.isInteger(windowMs) || windowMs < 1000) {
    throw new ValidationError(`windowMs must be an integer >= 1000, got: ${String(windowMs)}`);
  }

  const attemptsByToken = new Map<string, number[]>();

  function pruneExpired(timestamps: number[], nowMs: number): number[] {
    const cutoff = nowMs - windowMs;
    let firstValid = 0;
    while (firstValid < timestamps.length && timestamps[firstValid]! <= cutoff) {
      firstValid += 1;
    }
    return firstValid > 0 ? timestamps.slice(firstValid) : timestamps;
  }

  function recordAndCheck(tokenId: string): RateLimitCheckResult {
    const nowMs = clock.nowMs();
    const existing = pruneExpired(attemptsByToken.get(tokenId) ?? [], nowMs);

    if (existing.length >= maxRpm) {
      attemptsByToken.set(tokenId, existing);
      const oldest = existing[0]!;
      const retryAfterMs = Math.max(1, oldest + windowMs - nowMs);
      return {
        allowed: false,
        retryAfterMs,
        limit: maxRpm
      };
    }

    existing.push(nowMs);
    attemptsByToken.set(tokenId, existing);
    return {
      allowed: true,
      remaining: maxRpm - existing.length,
      limit: maxRpm
    };
  }

  function assertAllowed(tokenId: string): void {
    const res = recordAndCheck(tokenId);
    if (!res.allowed) {
      throw new RateLimitError(
        `append_logs rate limit exceeded for token "${tokenId}" (${res.limit} rpm)`,
        {
          code: "RATE_LIMIT_EXCEEDED",
          details: {
            httpStatus: 429,
            jsonRpcCode: -32029,
            tokenId,
            limit: res.limit,
            retryAfterMs: res.retryAfterMs
          }
        }
      );
    }
  }

  function getCountInWindow(tokenId: string): number {
    const nowMs = clock.nowMs();
    const pruned = pruneExpired(attemptsByToken.get(tokenId) ?? [], nowMs);
    if (pruned.length === 0) {
      attemptsByToken.delete(tokenId);
    } else {
      attemptsByToken.set(tokenId, pruned);
    }
    return pruned.length;
  }

  return {
    maxRpm,
    windowMs,
    recordAndCheck,
    assertAllowed,
    getCountInWindow
  };
}
