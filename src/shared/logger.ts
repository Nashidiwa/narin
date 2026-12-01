import type { Clock } from "./clock.ts";
import { SystemClock } from "./clock.ts";

export type LogLevel = "debug" | "info" | "warn" | "error" | "critical";

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  critical(message: string, meta?: Record<string, unknown>): void;
}

export type CreateRedactingLoggerOptions = {
  readonly minLevel?: LogLevel;
  readonly clock?: Clock;
  readonly component?: string;
  readonly writeLine?: (line: string) => void;
};

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  critical: 4
};

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Bot|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTH_HEADER_RE = /\b(Authorization|Proxy-Authorization|X-Api-Key|X-Auth-Token|Cookie|Set-Cookie)\s*([:=])\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:Bearer|Basic|Bot|Token)\s+)?[^\s,;'"}\]]+)/gi;
const KNOWN_API_KEY_RE = /\b(?:sk-proj-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-or-v1-[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|tvly-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[MN][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})\b/g;
const ENV_SECRET_ASSIGNMENT_RE = /(^|[\r\n]\s*|;\s*)(export\s+)?([A-Z_][A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET|WEBHOOK_SECRET|PAT|CREDENTIAL|DATABASE_URL|DSN)[A-Z0-9_]*)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s#\r\n;]+)/gim;

const SENSITIVE_META_KEY_RE = /^(?:authorization|proxy[-_]?authorization|api[-_]?key|secret|token|password|passwd|private[-_]?key|access[-_]?key|auth[-_]?key|client[-_]?secret|webhook[-_]?secret|pat|cookie|set[-_]?cookie|bearer|credential|dsn|database[-_]?url)$/i;
const SENSITIVE_META_SUFFIX_RE = /(?:_secret|_token|_password|_passwd|_api_key|_private_key|_access_key|_credential)$/i;

/**
 * Scrubs Bearer tokens, Authorization headers, known API keys, private keys,
 * URL credentials, and .env-formatted KEY=value secrets from arbitrary text.
 */
export function redactSecrets(input: string): string {
  if (input.length === 0) {
    return input;
  }
  return input
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]:[REDACTED]@")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(AUTH_HEADER_RE, "$1$2 [REDACTED]")
    .replace(ENV_SECRET_ASSIGNMENT_RE, "$1$2$3=[REDACTED]")
    .replace(KNOWN_API_KEY_RE, "[REDACTED]");
}

function isSensitiveMetaKey(key: string): boolean {
  return SENSITIVE_META_KEY_RE.test(key) || SENSITIVE_META_SUFFIX_RE.test(key);
}

function sanitizeMetaValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactSecrets(value.message)
    };
    const errWithCode = value as Error & { code?: unknown; cause?: unknown };
    if (errWithCode.code !== undefined) {
      out.code = sanitizeMetaValue(errWithCode.code, seen);
    }
    if (errWithCode.cause !== undefined && !seen.has(value)) {
      seen.add(value);
      out.cause = sanitizeMetaValue(errWithCode.cause, seen);
    }
    return out;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeMetaValue(item, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = isSensitiveMetaKey(key) ? "[REDACTED]" : sanitizeMetaValue(entry, seen);
    }
    return result;
  }
  return String(value);
}

function sanitizeMetaRecord(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) {
    return undefined;
  }
  const seen = new WeakSet<object>();
  seen.add(meta);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    result[key] = isSensitiveMetaKey(key) ? "[REDACTED]" : sanitizeMetaValue(value, seen);
  }
  return result;
}

/**
 * Creates a structured JSON logger that scrubs secrets from messages and metadata.
 */
export function createRedactingLogger(opts: CreateRedactingLoggerOptions = {}): Logger {
  const minPriority = LOG_LEVEL_PRIORITY[opts.minLevel ?? "info"];
  const clock = opts.clock ?? new SystemClock();
  const component = opts.component;
  const writeLine = opts.writeLine ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });

  const emit = (level: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LOG_LEVEL_PRIORITY[level] < minPriority) {
      return;
    }
    const sanitizedMeta = sanitizeMetaRecord(meta);
    const payload: Record<string, unknown> = {
      timestamp: clock.nowIsoUtc(),
      level,
      message: redactSecrets(message)
    };
    if (component !== undefined) {
      payload.component = component;
    }
    if (sanitizedMeta !== undefined) {
      payload.meta = sanitizedMeta;
    }
    writeLine(JSON.stringify(payload));
  };

  return {
    debug(message: string, meta?: Record<string, unknown>): void {
      emit("debug", message, meta);
    },
    info(message: string, meta?: Record<string, unknown>): void {
      emit("info", message, meta);
    },
    warn(message: string, meta?: Record<string, unknown>): void {
      emit("warn", message, meta);
    },
    error(message: string, meta?: Record<string, unknown>): void {
      emit("error", message, meta);
    },
    critical(message: string, meta?: Record<string, unknown>): void {
      emit("critical", message, meta);
    }
  };
}
