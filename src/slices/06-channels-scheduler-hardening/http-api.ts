import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { z } from "zod/v4";
import {
  ApprovalError,
  ConflictError,
  NarinError,
  RateLimitError,
  SecurityError,
  StorageError,
  SystemClock,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  redactSecrets,
  type ChannelAdapterPort,
  type Clock,
  type DashboardUiPort,
  type DbSession,
  type InboundChannelCommand,
  type Logger,
  type OutboundChannelNotice,
  type PrecedentGovernancePort
} from "../../shared/index.ts";
import {
  TaskRowSchema,
  type HealthTelemetry,
  type TaskRecord,
  type WalWatchdog
} from "../01-runtime-and-storage/index.ts";
import { type HybridRouter } from "../04-llm-gateway-and-council/index.ts";
import {
  assertHttpBindSecurity,
  authorizeHttpApiRequest,
  createBearerTokenVerifier,
  hasTokenScope,
  type AuthenticatedToken,
  type ConfiguredTokenInput,
  type InboundMcpHandler,
  type OutboundBridge
} from "../05-mcp-hub-and-quota-pool/index.ts";

export const MAX_HTTP_BODY_BYTES = 65_536;
export const MAX_HEADERS_TIMEOUT_MS = 15_000;
export const MAX_REQUEST_TIMEOUT_MS = 30_000;

const PRECEDENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PRECEDENT_APPROVE_RAW_RE = /^\/api\/precedents\/([^/]+)\/approve$/;
const EPOCH_META_PREFIX = "bridge_session_epoch:";
const URL_HTTP_HTTPS_SCHEMA = z.url({ protocol: /^https?$/ });
const DEFAULT_CSP = "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'";

export const HttpTasksQuerySchema = z.object({
  status: z
    .enum([
      "QUEUED",
      "RUNNING",
      "SLEEPING_QUOTA",
      "RECONCILING",
      "CRASHED_UNKNOWN",
      "QUARANTINED_MANUAL",
      "VETO_BLOCKING",
      "COMPLETED",
      "FAILED"
    ])
    .optional(),
  project_id: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25)
});
export type HttpTasksQuery = z.infer<typeof HttpTasksQuerySchema>;

export const HttpCommandSchema = z
  .object({
    command: z.enum(["status", "run", "approve", "resume", "cancel", "quota", "about"]),
    args: z.array(z.string().max(256)).max(16).default([]),
    project_id: z.string().min(1).max(64).optional(),
    source_channel_hint: z.enum(["cli", "http"]).optional()
  })
  .meta({ id: "HttpCommandRequest", title: "POST /api/commands Request" });
export type HttpCommand = z.infer<typeof HttpCommandSchema>;

export const HttpPrecedentDecisionSchema = z
  .object({
    decision: z.enum(["approve", "reject"]).default("approve")
  })
  .meta({ id: "HttpPrecedentDecision", title: "POST /api/precedents/:id/approve Request" });
export type HttpPrecedentDecision = z.infer<typeof HttpPrecedentDecisionSchema>;

const StatusCountRowSchema = z.object({
  status: z.string(),
  cnt: z.number().int().nonnegative()
});

const AccountStatusRowSchema = z.object({
  account_id: z.string().min(1),
  label: z.string().min(1),
  provider: z.string().min(1),
  status: z.string().min(1),
  cooldown_until: z.number().int().nonnegative(),
  consecutive_opaque_errors: z.number().int().nonnegative(),
  last_error_code: z.string().nullable()
});

const MetaKvRowSchema = z.object({
  meta_key: z.string().min(1),
  meta_value: z.string()
});

export type HttpTlsOptions = {
  readonly enabled: boolean;
  readonly certPath?: string | undefined;
  readonly keyPath?: string | undefined;
  readonly caPath?: string | undefined;
  readonly requireClientCert?: boolean | undefined;
};

export type HttpBindOptions = {
  readonly host: string;
  readonly port: number;
  readonly tls: HttpTlsOptions;
};

export type HttpDashboardGuardOptions = {
  readonly enabled: boolean;
  readonly allowedHostHeaders?: readonly string[] | undefined;
  readonly allowedTailscalePeerIps?: readonly string[] | undefined;
  readonly maxSseClients?: number | undefined;
};

export type HttpApiServerOptions = {
  readonly http: HttpBindOptions;
  readonly tokens: readonly ConfiguredTokenInput[];
  readonly sourceUrl: string;
  readonly apiEnabled?: boolean | undefined;
  readonly session?: DbSession | undefined;
  readonly hybridRouter?: HybridRouter | undefined;
  readonly precedents?: PrecedentGovernancePort | undefined;
  readonly inboundMcp?: InboundMcpHandler | undefined;
  readonly outboundBridge?: OutboundBridge | undefined;
  readonly walWatchdog?: WalWatchdog | undefined;
  readonly healthTelemetry?: HealthTelemetry | undefined;
  readonly dashboardUi?: DashboardUiPort | undefined;
  readonly dashboardGuard?: HttpDashboardGuardOptions | undefined;
  readonly ui?: { readonly dashboard?: HttpDashboardGuardOptions | undefined } | undefined;
  readonly appVersion?: string | undefined;
  readonly gitCommit?: string | undefined;
  readonly licensePath?: string | undefined;
  readonly headersTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly listenSocketPath?: string | undefined;
  readonly clock?: Clock | undefined;
  readonly logger?: Logger | undefined;
};

export interface HttpApiServer extends ChannelAdapterPort {
  readonly channelId: "http";
  start(): Promise<void>;
  stop(): Promise<void>;
  getPort(): number;
  getAddress(): string;
}

type RegisteredRoute = {
  readonly method: "GET";
  readonly segments: readonly string[];
  readonly handler: (req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => void;
};

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Payload Too Large: request body exceeds ${limit} byte limit`);
    this.name = "PayloadTooLargeError";
  }
}

function emptyTaskStatusCounts(): Record<TaskStatus, number> {
  return {
    QUEUED: 0,
    RUNNING: 0,
    SLEEPING_QUOTA: 0,
    RECONCILING: 0,
    CRASHED_UNKNOWN: 0,
    QUARANTINED_MANUAL: 0,
    VETO_BLOCKING: 0,
    COMPLETED: 0,
    FAILED: 0
  };
}

function resolveDefaultLicensePath(): string {
  const fromModule = path.resolve(import.meta.dirname, "../../../LICENSE");
  if (fs.existsSync(fromModule)) {
    return fromModule;
  }
  return path.resolve(process.cwd(), "LICENSE");
}

function normalizeRemoteIp(rawAddress: string | undefined): string {
  if (!rawAddress) {
    return "";
  }
  const trimmed = rawAddress.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function isLoopbackRemoteAddress(rawAddress: string | undefined, allowUndefinedLocalPipe = false): boolean {
  if (rawAddress === undefined) {
    return allowUndefinedLocalPipe;
  }
  const normalized = normalizeRemoteIp(rawAddress);
  return normalized === "127.0.0.1" || normalized === "::1";
}

function hasProxyForwardingHeaders(req: IncomingMessage): boolean {
  return (
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers["forwarded"] !== undefined ||
    req.headers["x-real-ip"] !== undefined ||
    req.headers["x-forwarded-host"] !== undefined ||
    req.headers["x-forwarded-proto"] !== undefined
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

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      return Promise.reject(new PayloadTooLargeError(maxBytes));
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
        reject(new PayloadTooLargeError(maxBytes));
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
      reject(new ValidationError("Request stream aborted before completion"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers
  });
  res.end(JSON.stringify(body));
}

function writeText(
  res: ServerResponse,
  statusCode: number,
  body: string,
  headers: Record<string, string> = {}
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    ...headers
  });
  res.end(body);
}

function mapErrorToHttpStatus(
  err: unknown,
  logger?: Logger
): { readonly status: number; readonly code: string; readonly message: string } {
  const safeMsg = (value: string): string => redactSecrets(value);
  if (err instanceof ValidationError) {
    return { status: 400, code: err.code, message: safeMsg(err.message) };
  }
  if (err instanceof SecurityError) {
    const rawStatus = err.details?.["httpStatus"];
    const status = rawStatus === 401 ? 401 : 403;
    return { status, code: err.code, message: safeMsg(err.message) };
  }
  if (err instanceof ApprovalError) {
    if (
      err.code === "PRECEDENT_NOT_FOUND" ||
      err.code === "APPROVAL_TARGET_NOT_FOUND" ||
      err.code === "OUTBOX_NOT_FOUND"
    ) {
      return { status: 404, code: err.code, message: safeMsg(err.message) };
    }
    if (err.code === "PRECEDENT_NOT_PENDING" || err.code === "OUTBOX_NOT_AWAITING_APPROVAL") {
      return { status: 409, code: err.code, message: safeMsg(err.message) };
    }
    return { status: 400, code: err.code, message: safeMsg(err.message) };
  }
  if (err instanceof ConflictError) {
    return { status: 409, code: err.code, message: safeMsg(err.message) };
  }
  if (err instanceof StorageError) {
    if (err.code === "TASK_NOT_FOUND") {
      return { status: 404, code: err.code, message: safeMsg(err.message) };
    }
    logger?.error("HTTP API internal storage failure", {
      code: err.code,
      error: safeMsg(err.message)
    });
    return { status: 500, code: err.code, message: "Internal Server Error" };
  }
  if (err instanceof RateLimitError) {
    return { status: 429, code: err.code, message: safeMsg(err.message) };
  }
  if (err instanceof NarinError) {
    return { status: 400, code: err.code, message: safeMsg(err.message) };
  }
  logger?.error("HTTP API unhandled error", {
    error: safeMsg(err instanceof Error ? err.message : String(err))
  });
  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "Internal Server Error"
  };
}

function splitPathSegments(pathname: string): string[] {
  const normalized = pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
  return normalized.split("/").filter((s) => s.length > 0);
}

function matchRoute(
  routes: readonly RegisteredRoute[],
  pathname: string
): { readonly route: RegisteredRoute; readonly params: Record<string, string> } | "invalid_encoding" | null {
  const reqSegments = splitPathSegments(pathname);
  for (const route of routes) {
    if (route.segments.length !== reqSegments.length) {
      continue;
    }
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < route.segments.length; i += 1) {
      const patternSeg = route.segments[i]!;
      const reqSeg = reqSegments[i]!;
      if (patternSeg.startsWith(":")) {
        try {
          params[patternSeg.slice(1)] = decodeURIComponent(reqSeg);
        } catch {
          return "invalid_encoding";
        }
      } else if (patternSeg !== reqSeg) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return { route, params };
    }
  }
  return null;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * Creates the shared node:http/https API, MCP, WebSocket bridge, and guarded Dashboard server.
 */
export function createHttpApiServer(options: HttpApiServerOptions): HttpApiServer {
  assertHttpBindSecurity(options.http);

  const sourceCheck = URL_HTTP_HTTPS_SCHEMA.safeParse(options.sourceUrl);
  if (!sourceCheck.success) {
    throw new ValidationError(`Invalid sourceUrl: ${sourceCheck.error.message}`);
  }
  const sourceUrl = sourceCheck.data;
  const linkHeader = `<${sourceUrl}>; rel="source"`;

  const clock = options.clock ?? new SystemClock();
  const verifier = createBearerTokenVerifier(options.tokens);
  const appVersion = options.appVersion ?? "1.0.0";
  const gitCommit = options.gitCommit ?? process.env["NARIN_BUILD_COMMIT"] ?? "unknown";
  const apiEnabled = options.apiEnabled ?? true;
  const licensePath = options.licensePath ?? resolveDefaultLicensePath();
  const maxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new ValidationError(`maxBodyBytes must be an integer >= 1024, got ${String(maxBodyBytes)}`);
  }

  const headersTimeoutMs = Math.min(Math.max(1000, options.headersTimeoutMs ?? MAX_HEADERS_TIMEOUT_MS), MAX_HEADERS_TIMEOUT_MS);
  const requestTimeoutMs = Math.min(Math.max(1000, options.requestTimeoutMs ?? MAX_REQUEST_TIMEOUT_MS), MAX_REQUEST_TIMEOUT_MS);

  const effectiveDashboardGuard = options.dashboardGuard ?? options.ui?.dashboard;
  const allowedTailscaleIps = new Set(
    (effectiveDashboardGuard?.allowedTailscalePeerIps ?? []).map((ip) => normalizeRemoteIp(ip))
  );
  const allowedHostHeaders = new Set(
    (effectiveDashboardGuard?.allowedHostHeaders ?? []).map((h) => h.trim().toLowerCase())
  );
  const maxSseClients = Math.min(Math.max(1, effectiveDashboardGuard?.maxSseClients ?? 8), 32);

  const dashboardRoutes: RegisteredRoute[] = [];
  const dashboardEnabled = Boolean(
    options.dashboardUi &&
      options.dashboardUi.enabled &&
      (effectiveDashboardGuard?.enabled ?? true)
  );

  if (dashboardEnabled && options.dashboardUi) {
    options.dashboardUi.mountRoutes((method, routePath, handler) => {
      if (method !== "GET") {
        throw new ValidationError(`DashboardUiPort only permits GET routes, got ${method}`);
      }
      if (!routePath.startsWith("/dashboard")) {
        throw new ValidationError(`DashboardUiPort routes must start with /dashboard, got ${routePath}`);
      }
      dashboardRoutes.push({
        method,
        segments: splitPathSegments(routePath),
        handler
      });
    });
  }

  let commandHandler: ((cmd: InboundChannelCommand) => Promise<string>) | null = null;
  let startedAtMs = clock.nowMs();
  let listening = false;
  let boundPort = options.http.port;
  let boundHost = options.http.host;

  const activeSockets = new Set<Socket>();
  const activeStreamingResponses = new Set<ServerResponse>();
  const activeSseResponses = new Set<ServerResponse>();

  function getAllowedLoopbackHostHeaders(port: number): ReadonlySet<string> {
    const allowed = new Set<string>([
      `127.0.0.1:${port}`,
      `[::1]:${port}`,
      `localhost:${port}`
    ]);
    if (port === 80 || port === 443 || (port === 0 && options.listenSocketPath !== undefined)) {
      allowed.add("127.0.0.1");
      allowed.add("[::1]");
      allowed.add("localhost");
    }
    return allowed;
  }

  function isHostHeaderAllowed(req: IncomingMessage, allowCustomHosts: boolean): boolean {
    const rawHost = req.headers.host;
    if (typeof rawHost !== "string" || rawHost.trim().length === 0) {
      return false;
    }
    const normalizedHost = rawHost.trim().toLowerCase();
    if (getAllowedLoopbackHostHeaders(boundPort).has(normalizedHost)) {
      return true;
    }
    if (allowCustomHosts && allowedHostHeaders.has(normalizedHost)) {
      return true;
    }
    return false;
  }

  function validateSecFetchSiteAndOrigin(req: IncomingMessage): boolean {
    const rawSecFetch = req.headers["sec-fetch-site"];
    if (rawSecFetch !== undefined) {
      if (typeof rawSecFetch !== "string") {
        return false;
      }
      const val = rawSecFetch.trim().toLowerCase();
      if (val !== "same-origin" && val !== "none") {
        return false;
      }
    }
    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      if (typeof rawOrigin !== "string") {
        return false;
      }
      const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
      const expectedProtocol = options.http.tls.enabled ? "https:" : "http:";
      try {
        const originUrl = new URL(rawOrigin);
        if (originUrl.protocol !== expectedProtocol || originUrl.host.toLowerCase() !== rawHost) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  function isLocalOrAllowedDashboardPeer(req: IncomingMessage): boolean {
    if (hasProxyForwardingHeaders(req)) {
      return false;
    }
    if (req.socket.remoteAddress === undefined && options.listenSocketPath !== undefined) {
      return true;
    }
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
    if (remoteIp === "127.0.0.1" || remoteIp === "::1") {
      return true;
    }
    return allowedTailscaleIps.has(remoteIp);
  }

  function handleGetHealth(req: IncomingMessage, res: ServerResponse): void {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
      return;
    }
    if (
      hasProxyForwardingHeaders(req) ||
      !isLoopbackRemoteAddress(req.socket.remoteAddress, options.listenSocketPath !== undefined)
    ) {
      writeJson(res, 403, { error: "Forbidden: /health requires direct loopback peer" });
      return;
    }
    if (!isHostHeaderAllowed(req, true) || !validateSecFetchSiteAndOrigin(req)) {
      writeJson(res, 403, { error: "Forbidden: invalid Host or Fetch metadata header" });
      return;
    }

    const nowMs = clock.nowMs();
    const uptimeS = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
    const dbWalBytes = options.walWatchdog ? options.walWatchdog.getWalSizeBytes() : 0;
    const oomKillDelta = options.healthTelemetry
      ? options.healthTelemetry.inspect({ persist: false, nowMs }).oomKillDelta
      : 0;
    const workerConnected = options.outboundBridge ? options.outboundBridge.isWorkerConnected() : false;

    writeJson(
      res,
      200,
      {
        status: "ok",
        uptime_s: uptimeS,
        db_wal_bytes: dbWalBytes,
        oom_kill_delta: oomKillDelta,
        worker_connected: workerConnected
      },
      { Link: linkHeader }
    );
  }

  function handleGetAbout(req: IncomingMessage, res: ServerResponse): void {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET", Link: linkHeader });
      return;
    }
    writeJson(
      res,
      200,
      {
        name: "narin",
        version: appVersion,
        commit: gitCommit,
        license: "AGPL-3.0-or-later",
        source_url: sourceUrl
      },
      { Link: linkHeader }
    );
  }

  function handleGetSource(req: IncomingMessage, res: ServerResponse): void {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET", Link: linkHeader });
      return;
    }
    writeJson(
      res,
      200,
      {
        license: "AGPL-3.0-or-later",
        source_url: sourceUrl,
        version: appVersion,
        commit: gitCommit,
        corresponding_source_offer: "GNU AGPL-3.0 Section 13 remote network interaction source offer"
      },
      { Link: linkHeader }
    );
  }

  function handleGetLicense(req: IncomingMessage, res: ServerResponse): void {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET", Link: linkHeader });
      return;
    }
    let text: string;
    try {
      text = fs.readFileSync(licensePath, "utf8");
    } catch (err) {
      options.logger?.warn("Failed to read LICENSE file for GET /license", {
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      });
      writeJson(
        res,
        404,
        { error: "LICENSE file unavailable" },
        { Link: linkHeader }
      );
      return;
    }
    writeText(res, 200, text, { Link: linkHeader });
  }

  function handleGetApiStatus(token: AuthenticatedToken, res: ServerResponse): void {
    try {
      authorizeHttpApiRequest(token, "GET", "/api/status");
    } catch (err) {
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
      return;
    }

    if (!options.session) {
      writeJson(res, 503, { error: "Database session not configured", code: "SESSION_UNAVAILABLE" }, { Link: linkHeader });
      return;
    }

    const summary = options.session.withReadTx((tx) => {
      const counts = emptyTaskStatusCounts();
      let totalTasks = 0;
      const taskRows = tx.prepare("SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status").all();
      for (const rawRow of taskRows) {
        const parsed = StatusCountRowSchema.safeParse(rawRow);
        if (parsed.success && parsed.data.status in counts) {
          counts[parsed.data.status as TaskStatus] = parsed.data.cnt;
          totalTasks += parsed.data.cnt;
        }
      }

      const accountRows = tx
        .prepare(
          `SELECT account_id, label, provider, status, cooldown_until, consecutive_opaque_errors, last_error_code
           FROM accounts
           ORDER BY priority ASC, last_used_at ASC`
        )
        .all();
      const accounts = accountRows
        .map((r) => AccountStatusRowSchema.safeParse(r))
        .filter((r) => r.success)
        .map((r) => r.data);

      const epochRows = tx
        .prepare("SELECT meta_key, meta_value FROM daemon_meta WHERE meta_key LIKE ?")
        .all(`${EPOCH_META_PREFIX}%`);
      const sessionEpochs: Record<string, number> = {};
      for (const rawRow of epochRows) {
        const parsed = MetaKvRowSchema.safeParse(rawRow);
        if (parsed.success && parsed.data.meta_key.startsWith(EPOCH_META_PREFIX)) {
          const workerId = parsed.data.meta_key.slice(EPOCH_META_PREFIX.length);
          const epochNum = Number.parseInt(parsed.data.meta_value, 10);
          if (workerId.length > 0 && Number.isSafeInteger(epochNum) && epochNum >= 0) {
            sessionEpochs[workerId] = epochNum;
          }
        }
      }

      const alertRow = tx
        .prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = 'quota_sleep_alert_active'")
        .get() as { readonly meta_value?: unknown } | undefined;

      return {
        total_tasks: totalTasks,
        tasks_by_status: counts,
        accounts,
        quota_sleep_alert_active: alertRow?.meta_value === "1",
        session_epochs: sessionEpochs
      };
    });

    const connectedWorkers = options.outboundBridge ? options.outboundBridge.getConnectedWorkerIds() : [];
    for (const workerId of connectedWorkers) {
      if (options.outboundBridge) {
        summary.session_epochs[workerId] = options.outboundBridge.getWorkerSessionEpoch(workerId);
      }
    }

    writeJson(
      res,
      200,
      {
        ...summary,
        worker_connected: options.outboundBridge ? options.outboundBridge.isWorkerConnected() : false,
        connected_workers: connectedWorkers
      },
      { Link: linkHeader }
    );
  }

  function handleGetApiTasks(url: URL, token: AuthenticatedToken, res: ServerResponse): void {
    try {
      authorizeHttpApiRequest(token, "GET", "/api/tasks");
    } catch (err) {
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
      return;
    }

    const queryInput = {
      status: url.searchParams.get("status") ?? undefined,
      project_id: url.searchParams.get("project_id") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined
    };
    const parsedQuery = HttpTasksQuerySchema.safeParse(queryInput);
    if (!parsedQuery.success) {
      writeJson(
        res,
        400,
        { error: "Invalid /api/tasks query parameters", issues: parsedQuery.error.issues },
        { Link: linkHeader }
      );
      return;
    }

    if (!options.session) {
      writeJson(res, 503, { error: "Database session not configured", code: "SESSION_UNAVAILABLE" }, { Link: linkHeader });
      return;
    }

    const { status, project_id: projectId, limit } = parsedQuery.data;
    const tasks = options.session.withReadTx((tx): TaskRecord[] => {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (status !== undefined) {
        clauses.push("status = ?");
        params.push(status);
      }
      if (projectId !== undefined) {
        clauses.push("project_id = ?");
        params.push(projectId);
      }
      const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(limit);

      const rows = tx
        .prepare(`SELECT * FROM tasks ${whereClause} ORDER BY created_at DESC LIMIT ?`)
        .all(...params);

      const out: TaskRecord[] = [];
      for (const row of rows) {
        const parsedRow = TaskRowSchema.safeParse(row);
        if (!parsedRow.success) {
          throw new StorageError(`Corrupted tasks row: ${parsedRow.error.message}`);
        }
        out.push(parsedRow.data);
      }
      return out;
    });

    writeJson(res, 200, { tasks, count: tasks.length, limit }, { Link: linkHeader });
  }

  async function handlePostApiCommands(req: IncomingMessage, token: AuthenticatedToken, res: ServerResponse): Promise<void> {
    if (!hasTokenScope(token, "read_only") && !hasTokenScope(token, "operator_admin")) {
      writeJson(
        res,
        403,
        {
          error: `Token "${token.id}" lacks read_only or operator_admin scope for POST /api/commands`,
          code: "AUTH_FORBIDDEN"
        },
        { Link: linkHeader }
      );
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJson(res, 413, { error: err.message, code: "PAYLOAD_TOO_LARGE" }, { Link: linkHeader, Connection: "close" });
        return;
      }
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
      return;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      writeJson(res, 400, { error: "Invalid JSON body", code: "INVALID_JSON" }, { Link: linkHeader });
      return;
    }

    const parsedBody = HttpCommandSchema.safeParse(rawJson);
    if (!parsedBody.success) {
      writeJson(
        res,
        400,
        { error: "Invalid /api/commands payload", code: "VALIDATION_ERROR", issues: parsedBody.error.issues },
        { Link: linkHeader }
      );
      return;
    }

    const cmd = parsedBody.data;
    try {
      authorizeHttpApiRequest(token, "POST", "/api/commands", cmd.command);
    } catch (err) {
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
      return;
    }

    const channel = cmd.source_channel_hint ?? "http";
    const inboundCommand: InboundChannelCommand = {
      channel,
      sender_id: token.id,
      command: cmd.command,
      args: cmd.args,
      ...(cmd.project_id !== undefined ? { project_id: cmd.project_id } : {}),
      received_at_ms: clock.nowMs()
    };

    try {
      if (commandHandler !== null) {
        const summary = await commandHandler(inboundCommand);
        writeJson(
          res,
          200,
          {
            ok: true,
            command: cmd.command,
            actor: token.id,
            channel,
            summary
          },
          { Link: linkHeader }
        );
        return;
      }

      if (options.hybridRouter) {
        const rawText = `/${cmd.command}${cmd.args.length > 0 ? ` ${cmd.args.join(" ")}` : ""}`;
        const routed = options.hybridRouter.routeIngress({
          rawText,
          projectId: cmd.project_id ?? "default",
          sourceChannel: channel,
          senderId: token.id,
          nowMs: inboundCommand.received_at_ms
        });
        if (routed.kind !== "deterministic_cmd") {
          writeJson(
            res,
            400,
            { error: `Unexpected non-deterministic route result "${routed.kind}"`, code: "ROUTING_ERROR" },
            { Link: linkHeader }
          );
          return;
        }
        writeJson(
          res,
          200,
          {
            ok: true,
            command: routed.command,
            actor: token.id,
            channel,
            summary: routed.summary,
            data: routed.data,
            llmCalls: routed.llmCalls
          },
          { Link: linkHeader }
        );
        return;
      }

      writeJson(
        res,
        503,
        { error: "Command handler is not configured", code: "COMMAND_HANDLER_UNAVAILABLE" },
        { Link: linkHeader }
      );
    } catch (err) {
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
    }
  }

  async function handlePostPrecedentApprove(
    req: IncomingMessage,
    rawProposalId: string,
    token: AuthenticatedToken,
    res: ServerResponse
  ): Promise<void> {
    if (!hasTokenScope(token, "operator_admin")) {
      writeJson(
        res,
        403,
        { error: `Token "${token.id}" lacks operator_admin scope`, code: "AUTH_FORBIDDEN" },
        { Link: linkHeader }
      );
      return;
    }

    if (!PRECEDENT_ID_RE.test(rawProposalId)) {
      writeJson(
        res,
        400,
        {
          error: `Invalid precedent id "${rawProposalId}": must match ^[A-Za-z0-9_-]{1,64}$`,
          code: "VALIDATION_ERROR"
        },
        { Link: linkHeader }
      );
      return;
    }

    try {
      authorizeHttpApiRequest(token, "POST", `/api/precedents/${rawProposalId}/approve`);
    } catch (err) {
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJson(res, 413, { error: err.message, code: "PAYLOAD_TOO_LARGE" }, { Link: linkHeader, Connection: "close" });
        return;
      }
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
      return;
    }

    let rawJson: unknown = {};
    if (rawBody.byteLength > 0) {
      try {
        rawJson = JSON.parse(rawBody.toString("utf8"));
      } catch {
        writeJson(res, 400, { error: "Invalid JSON body", code: "INVALID_JSON" }, { Link: linkHeader });
        return;
      }
    }

    const parsedDecision = HttpPrecedentDecisionSchema.safeParse(rawJson);
    if (!parsedDecision.success) {
      writeJson(
        res,
        400,
        { error: "Invalid precedent decision payload", code: "VALIDATION_ERROR", issues: parsedDecision.error.issues },
        { Link: linkHeader }
      );
      return;
    }

    if (!options.precedents) {
      writeJson(
        res,
        503,
        { error: "PrecedentGovernancePort is not configured", code: "PRECEDENT_PORT_MISSING" },
        { Link: linkHeader }
      );
      return;
    }

    try {
      const record =
        parsedDecision.data.decision === "approve"
          ? options.precedents.approvePrecedent(rawProposalId, token.id)
          : options.precedents.rejectPrecedent(rawProposalId, token.id);
      writeJson(
        res,
        200,
        {
          ok: true,
          decision: parsedDecision.data.decision,
          decided_by: token.id,
          record
        },
        { Link: linkHeader }
      );
    } catch (err) {
      const mapped = mapErrorToHttpStatus(err, options.logger);
      writeJson(res, mapped.status, { error: mapped.message, code: mapped.code }, { Link: linkHeader });
    }
  }

  async function handleApiRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    res.setHeader("Link", linkHeader);

    const authResult = verifier.authenticateHeader(req.headers.authorization);
    if (!authResult.ok) {
      writeJson(res, 401, { error: authResult.message, code: authResult.code }, { Link: linkHeader });
      return;
    }
    const token = authResult.token;

    if (hasCompressedContentEncoding(req)) {
      writeJson(
        res,
        415,
        { error: "Unsupported Content-Encoding: compressed payloads are rejected", code: "UNSUPPORTED_MEDIA_TYPE" },
        { Link: linkHeader, Connection: "close" }
      );
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    if (pathname === "/api/status") {
      if (method !== "GET") {
        writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET", Link: linkHeader });
        return;
      }
      handleGetApiStatus(token, res);
      return;
    }

    if (pathname === "/api/tasks") {
      if (method !== "GET") {
        writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET", Link: linkHeader });
        return;
      }
      handleGetApiTasks(url, token, res);
      return;
    }

    if (pathname === "/api/commands") {
      if (method !== "POST") {
        writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST", Link: linkHeader });
        return;
      }
      await handlePostApiCommands(req, token, res);
      return;
    }

    const precMatch = PRECEDENT_APPROVE_RAW_RE.exec(pathname);
    if (precMatch && precMatch[1] !== undefined) {
      if (method !== "POST") {
        writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST", Link: linkHeader });
        return;
      }
      let decodedId: string;
      try {
        decodedId = decodeURIComponent(precMatch[1]);
      } catch {
        writeJson(res, 400, { error: "Invalid URL encoding in precedent id", code: "VALIDATION_ERROR" }, { Link: linkHeader });
        return;
      }
      await handlePostPrecedentApprove(req, decodedId, token, res);
      return;
    }

    writeJson(res, 404, { error: `Unknown API route: ${pathname}` }, { Link: linkHeader });
  }

  function handleDashboardRoute(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'"
    );
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Link", linkHeader);

    if (!dashboardEnabled) {
      writeJson(res, 404, { error: "Dashboard UI is disabled" });
      return;
    }

    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
      return;
    }

    if (!isLocalOrAllowedDashboardPeer(req)) {
      writeJson(res, 403, { error: "Forbidden: /dashboard requires loopback or allowedTailscalePeerIps" });
      return;
    }

    if (!isHostHeaderAllowed(req, true) || !validateSecFetchSiteAndOrigin(req)) {
      writeJson(res, 403, { error: "Forbidden: invalid Host, Origin, or Sec-Fetch-Site header" });
      return;
    }

    const matched = matchRoute(dashboardRoutes, pathname);
    if (matched === "invalid_encoding") {
      writeJson(res, 400, { error: "Malformed URL encoding" });
      return;
    }
    if (matched === null) {
      writeJson(res, 404, { error: `Dashboard route not found: ${pathname}` });
      return;
    }

    if (matched.route.segments.join("/") === "dashboard/events") {
      if (activeSseResponses.size >= maxSseClients) {
        writeJson(res, 503, { error: `Maximum SSE clients (${maxSseClients}) reached` });
        return;
      }
      activeSseResponses.add(res);
      const cleanupSse = () => {
        activeSseResponses.delete(res);
      };
      res.once("close", cleanupSse);
      res.once("finish", cleanupSse);
    }

    if (!res.hasHeader("content-security-policy")) {
      res.setHeader("Content-Security-Policy", DEFAULT_CSP);
    }
    if (!res.hasHeader("x-frame-options")) {
      res.setHeader("X-Frame-Options", "DENY");
    }
    if (!res.hasHeader("x-content-type-options")) {
      res.setHeader("X-Content-Type-Options", "nosniff");
    }
    if (!res.hasHeader("referrer-policy")) {
      res.setHeader("Referrer-Policy", "no-referrer");
    }
    res.setHeader("Link", linkHeader);

    activeStreamingResponses.add(res);
    const cleanupRes = () => {
      activeStreamingResponses.delete(res);
    };
    res.once("close", cleanupRes);
    res.once("finish", cleanupRes);

    matched.route.handler(req, res, matched.params);
  }

  async function requestListener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Link", linkHeader);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    const pathname = url.pathname;

    if (pathname === "/mcp") {
      if (options.inboundMcp) {
        await options.inboundMcp.handleRequest(req, res);
      } else {
        writeJson(res, 404, { error: "Inbound MCP endpoint is disabled" }, { Link: linkHeader });
      }
      return;
    }

    if (pathname === "/health") {
      handleGetHealth(req, res);
      return;
    }

    if (pathname === "/about") {
      handleGetAbout(req, res);
      return;
    }

    if (pathname === "/source") {
      handleGetSource(req, res);
      return;
    }

    if (pathname === "/license") {
      handleGetLicense(req, res);
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (!apiEnabled) {
        writeJson(res, 404, { error: "HTTP API endpoint is disabled" }, { Link: linkHeader });
        return;
      }
      await handleApiRoute(req, res, url);
      return;
    }

    if (pathname === "/dashboard" || pathname.startsWith("/dashboard/")) {
      handleDashboardRoute(req, res, pathname);
      return;
    }

    writeJson(res, 404, { error: `Not Found: ${pathname}` });
  }

  if (options.http.tls.enabled && options.http.tls.requireClientCert && !options.http.tls.caPath) {
    throw new ValidationError("http.tls.requireClientCert requires http.tls.caPath", {
      code: "TLS_CA_MISSING"
    });
  }

  const server = options.http.tls.enabled
    ? https.createServer(
        {
          cert: fs.readFileSync(options.http.tls.certPath!),
          key: fs.readFileSync(options.http.tls.keyPath!),
          ...(options.http.tls.caPath ? { ca: fs.readFileSync(options.http.tls.caPath) } : {}),
          requestCert: options.http.tls.requireClientCert ?? false,
          rejectUnauthorized: options.http.tls.requireClientCert ?? false
        },
        (req, res) => {
          void requestListener(req, res).catch((err) => {
            options.logger?.error("Unhandled HTTP request error", {
              error: err instanceof Error ? err.message : String(err)
            });
            writeJson(res, 500, { error: "Internal Server Error" }, { Link: linkHeader });
          });
        }
      )
    : http.createServer((req, res) => {
        void requestListener(req, res).catch((err) => {
          options.logger?.error("Unhandled HTTP request error", {
            error: err instanceof Error ? err.message : String(err)
          });
          writeJson(res, 500, { error: "Internal Server Error" }, { Link: linkHeader });
        });
      });

  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = requestTimeoutMs;
  server.keepAliveTimeout = 5_000;

  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.once("close", () => {
      activeSockets.delete(socket);
    });
  });

  server.on("upgrade", (req, socket, head) => {
    if (!options.outboundBridge) {
      if (!socket.destroyed) {
        socket.write(`HTTP/1.1 404 Not Found\r\nLink: ${linkHeader}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      }
      return;
    }

    void options.outboundBridge
      .handleUpgrade(req, socket, head)
      .then((handled) => {
        if (!handled && !socket.destroyed) {
          socket.write(`HTTP/1.1 404 Not Found\r\nLink: ${linkHeader}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
        }
      })
      .catch((err) => {
        options.logger?.warn("WebSocket upgrade failed", {
          error: err instanceof Error ? err.message : String(err)
        });
        if (!socket.destroyed) {
          socket.write(`HTTP/1.1 500 Internal Server Error\r\nLink: ${linkHeader}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
        }
      });
  });

  return {
    channelId: "http",

    async start(): Promise<void> {
      if (listening) {
        return;
      }
      startedAtMs = clock.nowMs();
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          listening = true;
          const addr = server.address();
          if (addr && typeof addr === "object") {
            const info = addr as AddressInfo;
            boundPort = info.port;
            boundHost = info.address;
          }
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        if (options.listenSocketPath) {
          server.listen(options.listenSocketPath);
        } else {
          server.listen(options.http.port, options.http.host);
        }
      });
    },

    async stop(): Promise<void> {
      for (const res of [...activeStreamingResponses]) {
        try {
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }
        } catch {
          // Ignore teardown stream error.
        }
      }
      activeStreamingResponses.clear();
      activeSseResponses.clear();

      if (options.dashboardUi) {
        await options.dashboardUi.dispose();
      }

      if (!listening) {
        boundPort = 0;
        for (const socket of [...activeSockets]) {
          if (!socket.destroyed) {
            socket.destroy();
          }
        }
        activeSockets.clear();
        return;
      }

      listening = false;
      boundPort = 0;
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        for (const socket of [...activeSockets]) {
          if (!socket.destroyed) {
            socket.destroy();
          }
        }
      });
      activeSockets.clear();
    },

    async sendNotice(notice: OutboundChannelNotice): Promise<{ readonly remoteRef: string }> {
      const ref = `http:${generateUuidV7(clock.nowMs())}`;
      options.logger?.info("HTTP channel outbound notice", {
        remoteRef: ref,
        severity: notice.severity,
        title: notice.title,
        task_id: notice.task_id
      });
      return { remoteRef: ref };
    },

    onCommand(handler: (cmd: InboundChannelCommand) => Promise<string>): void {
      commandHandler = handler;
    },

    getPort(): number {
      return boundPort;
    },

    getAddress(): string {
      const scheme = options.http.tls.enabled ? "https" : "http";
      return `${scheme}://${formatHostForUrl(boundHost)}:${boundPort}`;
    }
  };
}
