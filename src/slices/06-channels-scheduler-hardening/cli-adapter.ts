import fs from "node:fs";
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https, { type RequestOptions as HttpsRequestOptions } from "node:https";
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
  ValidationError,
  generateUuidV7,
  type ChannelAdapterPort,
  type Clock,
  type InboundChannelCommand,
  type Logger,
  type OutboundChannelNotice
} from "../../shared/index.ts";

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BODY_BYTES = 1_048_576;

export const CLI_COMMANDS = ["status", "run", "approve", "resume", "cancel", "quota", "about"] as const;
export type CliCommandName = (typeof CLI_COMMANDS)[number];

export const CliCommandInputSchema = z.object({
  command: z.enum(CLI_COMMANDS),
  args: z.array(z.string().max(256)).max(16).default([]),
  project_id: z.string().min(1).max(64).optional(),
  source_channel_hint: z.literal("cli").default("cli")
});
export type CliCommandInput = z.input<typeof CliCommandInputSchema>;

export const CliCommandResponseSchema = z.object({
  ok: z.boolean(),
  command: z.enum(CLI_COMMANDS),
  actor: z.string().min(1),
  channel: z.enum(["cli", "http"]),
  summary: z.string(),
  data: z.unknown().optional(),
  llmCalls: z.number().int().nonnegative().optional()
});
export type CliCommandResponse = z.infer<typeof CliCommandResponseSchema>;

export const CliErrorResponseSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  issues: z.array(z.unknown()).optional()
});

export type CliHttpTlsOptions = {
  readonly enabled?: boolean | undefined;
  readonly caPath?: string | undefined;
  readonly certPath?: string | undefined;
  readonly keyPath?: string | undefined;
  readonly rejectUnauthorized?: boolean | undefined;
  readonly servername?: string | undefined;
};

export type CliHttpOptions = {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly socketPath?: string | undefined;
  readonly tls?: CliHttpTlsOptions | undefined;
};

export type CliHttpTransportFn = (
  protocol: "http:" | "https:",
  options: RequestOptions & HttpsRequestOptions,
  callback: (res: IncomingMessage) => void
) => http.ClientRequest;

export type CliAdapterOptions = {
  readonly http?: CliHttpOptions | undefined;
  readonly token?: string | undefined;
  readonly tokenEnvVar?: string | undefined;
  readonly tokenFilePath?: string | undefined;
  readonly defaultProjectId?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly clock?: Clock | undefined;
  readonly logger?: Logger | undefined;
  readonly requestFn?: CliHttpTransportFn | undefined;
  readonly writeStdout?: ((text: string) => void) | undefined;
};

export type CliExecutionResult = {
  readonly exitCode: 0;
  readonly command: CliCommandName;
  readonly response: CliCommandResponse;
  readonly outputText: string;
};

export interface CliAdapter extends ChannelAdapterPort {
  readonly channelId: "cli";
  executeCommand(input: Omit<CliCommandInput, "source_channel_hint">): Promise<CliCommandResponse>;
  runCli(argv: readonly string[]): Promise<CliExecutionResult | null>;
}

const CLI_USAGE_TEXT = [
  "Usage: narin <command> [args...] [options]",
  "",
  "Commands:",
  "  status [id]                                  Show task/daemon status",
  "  run <prompt-or-target>                       Enqueue or run a task",
  "  approve <id|deploy|precedent|github_external_pr> ...",
  "                                               Approve a pending precedent or outbox effect",
  "  resume <taskId>                              Resume a paused/quarantined/failed task",
  "  cancel <taskId>                              Cancel an active task",
  "  quota                                        Show quota pool and token budgets",
  "  about                                        Show version and AGPL-3.0 Section 13 source URL",
  "",
  "Options:",
  "  --project, --project-id <id>                 Target project ID",
  "  --json                                       Output raw JSON response",
  "  -h, --help                                   Show this help message"
].join("\n");

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function defaultRequestFn(
  protocol: "http:" | "https:",
  options: RequestOptions & HttpsRequestOptions,
  callback: (res: IncomingMessage) => void
): http.ClientRequest {
  return protocol === "https:" ? https.request(options, callback) : http.request(options, callback);
}

function resolveBearerToken(options: CliAdapterOptions): string {
  if (options.token !== undefined) {
    const trimmed = options.token.trim();
    if (trimmed.length === 0) {
      throw new SecurityError("Configured CLI Bearer token is empty", { code: "AUTH_MISSING" });
    }
    return trimmed;
  }

  const env = options.env ?? process.env;
  const tokenEnvVar = options.tokenEnvVar ?? "NARIN_CLI_TOKEN";
  if (!ENV_VAR_NAME_RE.test(tokenEnvVar)) {
    throw new ValidationError(`Invalid tokenEnvVar name: "${tokenEnvVar}"`);
  }

  const fromEnv = env[tokenEnvVar];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }

  if (options.tokenFilePath) {
    let rawFile: string;
    try {
      rawFile = fs.readFileSync(path.resolve(options.tokenFilePath), "utf8");
    } catch (err) {
      throw new SecurityError(
        `Failed to read CLI Bearer token file "${options.tokenFilePath}": ${err instanceof Error ? err.message : String(err)}`,
        { code: "AUTH_MISSING", cause: err }
      );
    }
    const trimmed = rawFile.trim();
    if (trimmed.length === 0) {
      throw new SecurityError(`CLI Bearer token file "${options.tokenFilePath}" is empty`, {
        code: "AUTH_MISSING"
      });
    }
    return trimmed;
  }

  throw new SecurityError(
    `CLI Bearer token is missing; set ${tokenEnvVar} or configure channels.cli.tokenFilePath`,
    { code: "AUTH_MISSING" }
  );
}

function parseCliCommandArgv(argv: readonly string[]): {
  readonly help: boolean;
  readonly command?: CliCommandName;
  readonly args: readonly string[];
  readonly projectId?: string;
  readonly json: boolean;
} {
  if (argv.length === 0) {
    return { help: true, args: [], json: false };
  }

  let help = false;
  let json = false;
  let projectId: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--token" || token.startsWith("--token=")) {
      throw new SecurityError("Passing raw --token on CLI argv is forbidden; use env var or tokenFilePath", {
        code: "RAW_TOKEN_ARGV_FORBIDDEN"
      });
    }
    if (token === "--project" || token === "--project-id") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new ValidationError(`Missing value for ${token}`);
      }
      projectId = next;
      i += 1;
      continue;
    }
    positional.push(token);
  }

  if (help && positional.length === 0) {
    return { help: true, args: [], json, ...(projectId !== undefined ? { projectId } : {}) };
  }

  const head = positional[0];
  if (!head) {
    return { help: true, args: [], json, ...(projectId !== undefined ? { projectId } : {}) };
  }

  const normalizedHead = head.startsWith("/") ? head.slice(1).toLowerCase() : head.toLowerCase();
  const cmdSchema = z.enum(CLI_COMMANDS);
  const parsedCmd = cmdSchema.safeParse(normalizedHead);
  if (!parsedCmd.success) {
    throw new ValidationError(
      `Unknown CLI command "${head}". Expected one of: ${CLI_COMMANDS.join(", ")}`
    );
  }

  return {
    help,
    command: parsedCmd.data,
    args: positional.slice(1),
    json,
    ...(projectId !== undefined ? { projectId } : {})
  };
}

function mapHttpFailureToError(statusCode: number, rawText: string): Error {
  let message = `HTTP ${statusCode} from Narin daemon`;
  let code: string | undefined;
  try {
    const parsedJson = JSON.parse(rawText) as unknown;
    const parsedErr = CliErrorResponseSchema.safeParse(parsedJson);
    if (parsedErr.success) {
      message = parsedErr.data.error;
      code = parsedErr.data.code;
    }
  } catch {
    if (rawText.trim().length > 0) {
      message = rawText.trim().slice(0, 512);
    }
  }

  if (statusCode === 401 || statusCode === 403) {
    return new SecurityError(message, {
      code: code ?? (statusCode === 401 ? "AUTH_UNAUTHORIZED" : "AUTH_FORBIDDEN"),
      details: { httpStatus: statusCode }
    });
  }
  if (statusCode === 400 || statusCode === 413 || statusCode === 415) {
    return new ValidationError(message, {
      code: code ?? "VALIDATION_ERROR",
      details: { httpStatus: statusCode }
    });
  }
  if (statusCode === 404) {
    if (code?.includes("PRECEDENT") || code?.includes("APPROVAL") || code?.includes("OUTBOX")) {
      return new ApprovalError(message, { code, details: { httpStatus: statusCode } });
    }
    return new StorageError(message, { code: code ?? "NOT_FOUND", details: { httpStatus: statusCode } });
  }
  if (statusCode === 409) {
    if (code?.includes("PRECEDENT") || code?.includes("OUTBOX")) {
      return new ApprovalError(message, { code, details: { httpStatus: statusCode } });
    }
    return new ConflictError(message, { code: code ?? "CONFLICT_ERROR", details: { httpStatus: statusCode } });
  }
  if (statusCode === 429) {
    return new RateLimitError(message, { code: code ?? "RATE_LIMIT_EXCEEDED", details: { httpStatus: statusCode } });
  }
  return new NarinError(message, { code: code ?? "HTTP_API_ERROR", details: { httpStatus: statusCode } });
}

/**
 * Creates a zero-DB pure HTTP/HTTPS CLI adapter talking to the daemon's /api/commands endpoint.
 */
export function createCliAdapter(options: CliAdapterOptions = {}): CliAdapter {
  const host = options.http?.host ?? "127.0.0.1";
  const port = options.http?.port ?? 8443;
  const tls = options.http?.tls;
  const tlsEnabled = Boolean(tls?.enabled);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError(`Invalid http.port for CLI adapter: ${String(port)}`);
  }
  if (!tlsEnabled && !isLoopbackHost(host)) {
    throw new SecurityError(
      `Plain HTTP CLI connection outside loopback is forbidden; enable TLS for host "${host}"`,
      { code: "NON_LOOPBACK_PLAIN_HTTP_FORBIDDEN" }
    );
  }

  const clock = options.clock ?? new SystemClock();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const requestFn = options.requestFn ?? defaultRequestFn;
  const writeStdout = options.writeStdout ?? ((text: string) => {
    process.stdout.write(`${text}\n`);
  });

  const caBuffer = tlsEnabled && tls?.caPath ? fs.readFileSync(path.resolve(tls.caPath)) : undefined;
  const certBuffer = tlsEnabled && tls?.certPath ? fs.readFileSync(path.resolve(tls.certPath)) : undefined;
  const keyBuffer = tlsEnabled && tls?.keyPath ? fs.readFileSync(path.resolve(tls.keyPath)) : undefined;

  let localCommandHook: ((cmd: InboundChannelCommand) => Promise<string>) | null = null;
  let started = false;

  async function postApiCommand(payload: z.infer<typeof CliCommandInputSchema>): Promise<CliCommandResponse> {
    const bearerToken = resolveBearerToken(options);
    const bodyUtf8 = JSON.stringify(payload);
    const protocol: "http:" | "https:" = tlsEnabled ? "https:" : "http:";
    const normalizedConnectHost =
      host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
    const hostHeader = `${formatHostForUrl(normalizedConnectHost)}:${port}`;

    const reqOptions: RequestOptions & HttpsRequestOptions = {
      ...(options.http?.socketPath
        ? { socketPath: options.http.socketPath }
        : { hostname: normalizedConnectHost, port }),
      path: "/api/commands",
      method: "POST",
      timeout: timeoutMs,
      headers: {
        Host: hostHeader,
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(bodyUtf8, "utf8")),
        Accept: "application/json"
      },
      ...(tlsEnabled
        ? {
            rejectUnauthorized: tls?.rejectUnauthorized ?? true,
            ...(caBuffer !== undefined ? { ca: caBuffer } : {}),
            ...(certBuffer !== undefined ? { cert: certBuffer } : {}),
            ...(keyBuffer !== undefined ? { key: keyBuffer } : {}),
            ...(tls?.servername !== undefined ? { servername: tls.servername } : {})
          }
        : {})
    };

    const { statusCode, responseText } = await new Promise<{
      readonly statusCode: number;
      readonly responseText: string;
    }>((resolve, reject) => {
      const req = requestFn(protocol, reqOptions, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;

        res.on("data", (chunk: Buffer | string) => {
          if (settled) {
            return;
          }
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          total += buf.byteLength;
          if (total > MAX_RESPONSE_BODY_BYTES) {
            settled = true;
            res.destroy();
            reject(new ValidationError("HTTP API response exceeded 1 MiB safety cap"));
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          if (settled) {
            return;
          }
          settled = true;
          resolve({
            statusCode: res.statusCode ?? 500,
            responseText: Buffer.concat(chunks, total).toString("utf8")
          });
        });

        res.on("error", (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });

      req.on("timeout", () => {
        req.destroy(new NarinError(`CLI HTTP request timed out after ${timeoutMs} ms`, { code: "HTTP_TIMEOUT" }));
      });

      req.on("error", (err) => {
        reject(err);
      });

      req.end(bodyUtf8);
    });

    if (statusCode < 200 || statusCode >= 300) {
      throw mapHttpFailureToError(statusCode, responseText);
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(responseText);
    } catch (err) {
      throw new ValidationError("Invalid JSON response from Narin HTTP API", { cause: err });
    }

    const parsedRes = CliCommandResponseSchema.safeParse(rawJson);
    if (!parsedRes.success) {
      throw new ValidationError(`Unexpected HTTP API response schema: ${parsedRes.error.message}`, {
        details: { issues: parsedRes.error.issues }
      });
    }
    return parsedRes.data;
  }

  async function executeCommand(
    input: Omit<CliCommandInput, "source_channel_hint">
  ): Promise<CliCommandResponse> {
    const parsedInput = CliCommandInputSchema.safeParse({
      ...input,
      source_channel_hint: "cli"
    });
    if (!parsedInput.success) {
      throw new ValidationError(`Invalid CLI command input: ${parsedInput.error.message}`, {
        details: { issues: parsedInput.error.issues }
      });
    }

    if (localCommandHook !== null) {
      const summary = await localCommandHook({
        channel: "cli",
        sender_id: "cli",
        command: parsedInput.data.command,
        args: parsedInput.data.args,
        ...(parsedInput.data.project_id !== undefined ? { project_id: parsedInput.data.project_id } : {}),
        received_at_ms: clock.nowMs()
      });
      return {
        ok: true,
        command: parsedInput.data.command,
        actor: "cli",
        channel: "cli",
        summary
      };
    }

    return postApiCommand(parsedInput.data);
  }

  async function runCli(argv: readonly string[]): Promise<CliExecutionResult | null> {
    const parsed = parseCliCommandArgv(argv);
    if (parsed.help || !parsed.command) {
      writeStdout(CLI_USAGE_TEXT);
      return null;
    }

    const projectId = parsed.projectId ?? options.defaultProjectId;
    const response = await executeCommand({
      command: parsed.command,
      args: [...parsed.args],
      ...(projectId !== undefined ? { project_id: projectId } : {})
    });

    const outputText = parsed.json ? JSON.stringify(response, null, 2) : response.summary;
    writeStdout(outputText);
    return {
      exitCode: 0,
      command: parsed.command,
      response,
      outputText
    };
  }

  return {
    channelId: "cli",

    async start(): Promise<void> {
      started = true;
    },

    async stop(): Promise<void> {
      started = false;
    },

    async sendNotice(notice: OutboundChannelNotice): Promise<{ readonly remoteRef: string }> {
      const ref = `cli:${generateUuidV7(clock.nowMs())}`;
      if (started) {
        writeStdout(`[${notice.severity}] ${notice.title}: ${notice.body}`);
      } else {
        options.logger?.info("CLI notice recorded", {
          remoteRef: ref,
          severity: notice.severity,
          title: notice.title
        });
      }
      return { remoteRef: ref };
    },

    onCommand(handler: (cmd: InboundChannelCommand) => Promise<string>): void {
      localCommandHook = handler;
    },

    executeCommand,
    runCli
  };
}
