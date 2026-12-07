import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { z } from "zod/v4";
import {
  AuditorVerdictSeveritySchema,
  ConfigError,
  NarinConfigSchema,
  NarinError,
  SecurityError,
  SqliteBusyError,
  StorageError,
  SystemClock,
  TaskStatus,
  TaskStatusSchema,
  TestClock,
  ValidationError,
  createPinnedLookup,
  createRedactingLogger,
  createSafeEgressClient,
  generateUuidV7,
  isNarinError,
  parseNarinConfig,
  redactSecrets,
  validateIpForPolicy
} from "./index.ts";
import type { SsrfLookupRecord, SsrfRequestTransportFn } from "./index.ts";

function buildValidRawConfig(): Record<string, unknown> {
  return {
    http: {
      host: "127.0.0.1",
      port: 8443,
      tls: { enabled: false }
    },
    mcp: {
      inbound: { enabled: true },
      sourceUrl: "https://git.example.org/org/narin",
      tokens: [
        {
          id: "workstation-runner",
          tokenSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          scopes: ["read_only", "append_only", "bridge_worker"]
        },
        {
          id: "operator-cli",
          tokenSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
          scopes: ["read_only", "operator_admin"]
        }
      ]
    },
    channels: {
      discord: {
        enabled: true,
        tokenEnvVar: "DISCORD_BOT_TOKEN",
        allowedUserIds: ["123456789012345678"]
      },
      http: { enabled: true },
      cli: { enabled: true }
    },
    llm: {
      tierHourlyTokenLimits: {
        fast: 200_000,
        medium: 120_000,
        heavy: 80_000
      },
      globalHourlyTokenLimit: 300_000,
      tiers: {
        fast: {
          provider: "gemini",
          model: "gemini-2.5-flash",
          secretRef: "GEMINI_API_KEY"
        },
        medium: {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          secretRef: "ANTHROPIC_API_KEY"
        },
        heavy: {
          provider: "anthropic",
          model: "claude-opus-4-5",
          secretRef: "ANTHROPIC_API_KEY"
        }
      }
    }
  };
}

function makeMockResponse(params: {
  readonly statusCode: number;
  readonly headers?: Record<string, string>;
  readonly body?: Buffer;
}): IncomingMessage {
  const stream = new PassThrough() as unknown as IncomingMessage & PassThrough & {
    statusCode: number;
    headers: Record<string, string>;
    complete: boolean;
  };
  stream.statusCode = params.statusCode;
  stream.headers = params.headers ?? {};
  stream.complete = true;
  queueMicrotask(() => {
    if (params.body && params.body.length > 0) {
      stream.write(params.body);
    }
    stream.end();
  });
  return stream;
}

describe("shared/clock", () => {
  it("SystemClock returns current epoch ms and ISO-8601 UTC string", () => {
    const clock = new SystemClock();
    const before = Date.now();
    const now = clock.nowMs();
    const after = Date.now();
    assert.ok(now >= before && now <= after);
    assert.match(clock.nowIsoUtc(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("TestClock deterministically advances and rejects invalid values", () => {
    const clock = new TestClock(1_700_000_000_000);
    assert.equal(clock.nowMs(), 1_700_000_000_000);
    assert.equal(clock.nowIsoUtc(), "2023-11-14T22:13:20.000Z");

    const next = clock.advanceBy(5_000);
    assert.equal(next, 1_700_000_005_000);
    assert.equal(clock.nowIsoUtc(), "2023-11-14T22:13:25.000Z");

    clock.setNowMs(1_700_000_100_000);
    assert.equal(clock.nowMs(), 1_700_000_100_000);

    assert.throws(() => new TestClock(-1), ValidationError);
    assert.throws(() => clock.advanceBy(-10), ValidationError);
    assert.throws(() => clock.setNowMs(Number.NaN), ValidationError);
  });
});

describe("shared/types and shared/errors", () => {
  it("enforces exact 9 TaskStatus states and UUIDv7 generation", () => {
    const states = Object.values(TaskStatus);
    assert.equal(states.length, 9);
    assert.equal(TaskStatusSchema.safeParse("WARN_DEGRADED").success, false);
    assert.equal(AuditorVerdictSeveritySchema.safeParse("WARN_DEGRADED").success, true);

    const id = generateUuidV7(1_700_000_000_123);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.throws(() => generateUuidV7(-5), ValidationError);
  });

  it("preserves error hierarchy, codes, cause, and details", () => {
    const rootCause = new Error("root");
    const busy = new SqliteBusyError("locked", { cause: rootCause, details: { attempt: 2 } });
    assert.equal(busy instanceof StorageError, true);
    assert.equal(busy instanceof NarinError, true);
    assert.equal(isNarinError(busy), true);
    assert.equal(busy.code, "SQLITE_BUSY");
    assert.equal(busy.cause, rootCause);
    assert.deepEqual(busy.details, { attempt: 2 });
  });
});

describe("shared/logger", () => {
  it("scrubs Bearer tokens, headers, API keys, URLs, PEM keys, and .env secrets", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature12345",
      "X-Api-Key: my-secret-header-value",
      "https://admin:supersecret@git.example.org/repo",
      "OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "ANTHROPIC_API_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz123456",
      "GEMINI_API_KEY=AIzaSyDummyKeyValue123456789012345",
      "export DISCORD_BOT_TOKEN=\"MTIzNDU2Nzg5MDEyMzQ1Njc4.AbCdEf.ghijklmnopqrstuvwxyz1234567\"",
      "GITHUB_PAT='ghp_1234567890abcdefghijklmnopqrstuvwxyz'",
      "TAVILY_API_KEY=tvly-1234567890abcdef1234567890",
      "AWS_KEY=AKIAIOSFODNN7EXAMPLE",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----"
    ].join("\n");

    const scrubbed = redactSecrets(raw);
    assert.equal(scrubbed.includes("signature12345"), false);
    assert.equal(scrubbed.includes("my-secret-header-value"), false);
    assert.equal(scrubbed.includes("supersecret"), false);
    assert.equal(scrubbed.includes("sk-proj-"), false);
    assert.equal(scrubbed.includes("sk-ant-"), false);
    assert.equal(scrubbed.includes("AIzaSy"), false);
    assert.equal(scrubbed.includes("ghp_123456"), false);
    assert.equal(scrubbed.includes("tvly-123456"), false);
    assert.equal(scrubbed.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(scrubbed.includes("MIIEvQIBADAN"), false);
    assert.match(scrubbed, /GEMINI_API_KEY=\[REDACTED\]/);
    assert.match(scrubbed, /export DISCORD_BOT_TOKEN=\[REDACTED\]/);
    assert.match(scrubbed, /\[REDACTED_PRIVATE_KEY\]/);
  });

  it("emits structured JSON logs respecting minLevel and redacting nested metadata", () => {
    const clock = new TestClock(1_700_000_000_000);
    const lines: string[] = [];
    const logger = createRedactingLogger({
      minLevel: "warn",
      clock,
      component: "test-comp",
      writeLine: (line) => lines.push(line)
    });

    logger.debug("ignored");
    logger.info("ignored");
    const circular: Record<string, unknown> = {
      token: "raw-secret-token",
      authorization: "Bearer abcdefghijklmnop",
      nested: {
        api_key: "secret-val",
        safeNote: "Bearer sk-1234567890abcdef123456"
      },
      err: new Error("failed with GEMINI_API_KEY=AIzaSyDummyKeyValue123456789012345")
    };
    circular.self = circular;

    logger.critical("Auth failure Authorization: Bearer topsecret123456", circular);
    assert.equal(lines.length, 1);

    const parsed = JSON.parse(lines[0]!) as {
      timestamp: string;
      level: string;
      component: string;
      message: string;
      meta: {
        token: string;
        authorization: string;
        nested: { api_key: string; safeNote: string };
        err: { message: string };
        self: string;
      };
    };

    assert.equal(parsed.timestamp, "2023-11-14T22:13:20.000Z");
    assert.equal(parsed.level, "critical");
    assert.equal(parsed.component, "test-comp");
    assert.equal(parsed.message.includes("topsecret123456"), false);
    assert.equal(parsed.meta.token, "[REDACTED]");
    assert.equal(parsed.meta.authorization, "[REDACTED]");
    assert.equal(parsed.meta.nested.api_key, "[REDACTED]");
    assert.equal(parsed.meta.nested.safeNote.includes("1234567890"), false);
    assert.equal(parsed.meta.err.message.includes("AIzaSy"), false);
    assert.equal(parsed.meta.self, "[Circular]");
  });
});

describe("shared/config", () => {
  it("parses valid NarinConfig with defaults and generates JSON Schema", () => {
    const cfg = parseNarinConfig(buildValidRawConfig());
    assert.equal(cfg.repoDir, "/var/lib/narin/repo");
    assert.equal(cfg.maxConcurrentLocalScripts, 1);
    assert.equal(cfg.walWarnBytes, 33_554_432);
    assert.deepEqual(cfg.packs.github.app.deniedPermissions, [
      "workflows:write",
      "administration:write",
      "secrets:write",
      "organization_administration:write"
    ]);
    assert.equal(NarinConfigSchema.meta()?.id, "NarinConfig");
    assert.equal(NarinConfigSchema.meta()?.title, "Narin Runtime Configuration");
    const jsonSchema = z.toJSONSchema(NarinConfigSchema) as {
      $ref?: string;
      $defs?: { NarinConfig?: { type?: string; title?: string; properties?: Record<string, unknown> } };
    };
    assert.equal(jsonSchema.$ref, "#/$defs/NarinConfig");
    assert.equal(jsonSchema.$defs?.NarinConfig?.type, "object");
    assert.equal(jsonSchema.$defs?.NarinConfig?.title, "Narin Runtime Configuration");
    assert.ok(typeof jsonSchema.$defs?.NarinConfig?.properties === "object");
  });

  it("rejects policy-violating configs with ConfigError", () => {
    const mutate = (fn: (cfg: Record<string, unknown>) => void): Record<string, unknown> => {
      const clone = structuredClone(buildValidRawConfig());
      fn(clone);
      return clone;
    };

    // 1. Non-loopback HTTP without TLS
    assert.throws(
      () => parseNarinConfig(mutate((c) => { (c.http as Record<string, unknown>).host = "0.0.0.0"; })),
      ConfigError
    );

    // 2. Empty tokens when inbound HTTP/MCP enabled
    assert.throws(
      () => parseNarinConfig(mutate((c) => { (c.mcp as Record<string, unknown>).tokens = []; })),
      ConfigError
    );

    // 3. Privilege escalation: bridge_worker + operator_admin
    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            ((c.mcp as Record<string, unknown>).tokens as Array<Record<string, unknown>>)[0]!.scopes = [
              "bridge_worker",
              "operator_admin"
            ];
          })
        ),
      ConfigError
    );

    // 4. Discord enabled without allowedUserIds
    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            ((c.channels as Record<string, unknown>).discord as Record<string, unknown>).allowedUserIds = [];
          })
        ),
      ConfigError
    );

    // 5. Self unit in managedApps
    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            c.hostOps = { managedApps: ["narin.service"] };
          })
        ),
      ConfigError
    );

    // 6. Hard-denied GitHub scope removed
    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            c.packs = { github: { app: { deniedPermissions: ["secrets:write"] } } };
          })
        ),
      ConfigError
    );

    // 7. Literal AKIA key in endpoint secretRef
    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            (c.llm as Record<string, unknown>).endpoints = {
              bad: { provider: "openai", secretRef: "AKIAIOSFODNN7EXAMPLE" }
            };
          })
        ),
      ConfigError
    );
  });

  it("rejects narin* and narin-ops* prefix unit variants in hostOps.managedApps and autoPromotePatchApps", () => {
    const mutate = (fn: (cfg: Record<string, unknown>) => void): Record<string, unknown> => {
      const clone = structuredClone(buildValidRawConfig());
      fn(clone);
      return clone;
    };
    for (const selfVariant of ["narin-worker", "narin-ops-helper.service", "narin@1.service", "narin.slice"]) {
      assert.throws(
        () =>
          parseNarinConfig(
            mutate((c) => {
              c.hostOps = { managedApps: [selfVariant] };
            })
          ),
        ConfigError
      );
      assert.throws(
        () =>
          parseNarinConfig(
            mutate((c) => {
              c.hostOps = { managedApps: ["demo-app"] };
              c.packs = { ops_deploy: { autoPromotePatchApps: [selfVariant] } };
            })
          ),
        ConfigError
      );
    }

    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            c.hostOps = { managedApps: ["myapp.service"] };
          })
        ),
      ConfigError
    );

    assert.throws(
      () =>
        parseNarinConfig(
          mutate((c) => {
            const llm = c.llm as Record<string, unknown>;
            const tiers = llm.tiers as Record<string, Record<string, unknown>>;
            tiers.fast = { ...tiers.fast, secretRef: "AKIAIOSFODNN7EXAMPLE" };
          })
        ),
      ConfigError
    );
  });
});

describe("shared/ssrf", () => {
  it("blocks all canonical IPv4 and IPv6 special/private/IMDS CIDRs and allows public IPs", () => {
    const blockedUnderPublic = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "[::ffff:a9fe:a9fe]",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::192.0.2.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:2::1",
      "2001:db8::1",
      "2002:c0a8:0101::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf:ffff::1",
      "fe80::1%eth0",
      "[fe80::1%25eth0]",
      "::1%lo",
      "ff02::1"
    ];

    for (const ip of blockedUnderPublic) {
      assert.throws(
        () =>
          validateIpForPolicy({
            rawIp: ip,
            targetHostname: ip,
            targetPort: 443,
            protocol: "https:",
            policy: "public_https"
          }),
        SecurityError,
        `Expected ${ip} to be blocked under public_https`
      );
    }

    const allowedPublic = [
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.255.255",
      "2606:2800:220:1:248:1893:25c8:1946"
    ];

    for (const ip of allowedPublic) {
      const rec = validateIpForPolicy({
        rawIp: ip,
        targetHostname: "example.com",
        targetPort: 443,
        protocol: "https:",
        policy: "public_https"
      });
      assert.equal(rec.address, ip);
    }
  });

  it("enforces loopback_allowlisted, private_lan_allowlisted, and daemonHttpPort self-protection", () => {
    // Allowlisted loopback on non-daemon port succeeds
    assert.deepEqual(
      validateIpForPolicy({
        rawIp: "127.0.0.1",
        targetHostname: "localhost",
        targetPort: 11434,
        protocol: "http:",
        policy: "loopback_allowlisted",
        allowlistedHosts: ["localhost"],
        daemonHttpHost: "127.0.0.1",
        daemonHttpPort: 8443
      }),
      { address: "127.0.0.1", family: 4 }
    );

    // Loopback hit to daemonHttpPort is blocked
    assert.throws(
      () =>
        validateIpForPolicy({
          rawIp: "::1",
          targetHostname: "localhost",
          targetPort: 8443,
          protocol: "http:",
          policy: "loopback_allowlisted",
          allowlistedHosts: ["localhost"],
          daemonHttpHost: "127.0.0.1",
          daemonHttpPort: 8443
        }),
      SecurityError
    );

    // Wildcard daemonHttpHost blocks daemonHttpPort on LAN too
    assert.throws(
      () =>
        validateIpForPolicy({
          rawIp: "192.168.1.50",
          targetHostname: "192.168.1.50",
          targetPort: 8443,
          protocol: "http:",
          policy: "private_lan_allowlisted",
          allowlistedHosts: ["192.168.1.50"],
          daemonHttpHost: "0.0.0.0",
          daemonHttpPort: 8443
        }),
      SecurityError
    );

    // Allowlisted private LAN on non-daemon port succeeds
    assert.deepEqual(
      validateIpForPolicy({
        rawIp: "192.168.1.50",
        targetHostname: "ollama.lan",
        targetPort: 11434,
        protocol: "http:",
        policy: "private_lan_allowlisted",
        allowlistedHosts: ["ollama.lan"],
        daemonHttpHost: "127.0.0.1",
        daemonHttpPort: 8443
      }),
      { address: "192.168.1.50", family: 4 }
    );

    // IMDSv2 169.254.169.254 is ALWAYS blocked even if allowlisted under private_lan_allowlisted
    assert.throws(
      () =>
        validateIpForPolicy({
          rawIp: "::ffff:a9fe:a9fe",
          targetHostname: "169.254.169.254",
          targetPort: 80,
          protocol: "http:",
          policy: "private_lan_allowlisted",
          allowlistedHosts: ["169.254.169.254"]
        }),
      SecurityError
    );
  });

  it("createPinnedLookup supports both options.all === true and options.all !== true", () => {
    const lookup = createPinnedLookup("example.com", [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }
    ]) as unknown as (
      host: string,
      opts: Record<string, unknown> | undefined,
      cb: (err: Error | null, addr: unknown, fam?: number) => void
    ) => void;

    lookup("example.com", undefined, (err, addr, fam) => {
      assert.equal(err, null);
      assert.equal(addr, "93.184.216.34");
      assert.equal(fam, 4);
    });

    lookup("example.com", { all: false, family: 6 }, (err, addr, fam) => {
      assert.equal(err, null);
      assert.equal(addr, "2606:2800:220:1:248:1893:25c8:1946");
      assert.equal(fam, 6);
    });

    lookup("example.com", { all: true }, (err, addresses) => {
      assert.equal(err, null);
      assert.deepEqual(addresses, [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }
      ]);
    });

    lookup("evil.example", { all: false }, (err) => {
      assert.ok(err instanceof SecurityError);
    });
  });

  it("pins IP, sets autoSelectFamily: false + TLS SNI, and blocks multi-record DNS with any private IP", async () => {
    const seenOptions: Array<RequestOptions & { servername?: string; autoSelectFamily?: boolean }> = [];
    const mockRequest: SsrfRequestTransportFn = (_protocol, options, callback) => {
      seenOptions.push(options);
      const req = new EventEmitter() as unknown as ClientRequest;
      req.write = () => true;
      req.end = () => {
        queueMicrotask(() => {
          callback(
            makeMockResponse({
              statusCode: 200,
              headers: { "content-type": "text/plain" },
              body: Buffer.from("hello-pinned")
            })
          );
        });
        return req;
      };
      req.destroy = () => req;
      return req;
    };

    const client = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: mockRequest
    });

    const res = await client.fetchSafe({
      url: "https://example.com/data",
      method: "GET",
      maxRedirects: 2,
      maxBodyBytes: 4096,
      maxDecompressedBytes: 4096,
      timeoutMs: 5000
    });

    assert.equal(res.status, 200);
    assert.equal(res.bodyBuffer.toString("utf8"), "hello-pinned");
    assert.equal(res.truncated, false);
    assert.equal(seenOptions.length, 1);
    assert.equal(seenOptions[0]!.autoSelectFamily, false);
    assert.equal(seenOptions[0]!.servername, "example.com");
    assert.equal(typeof seenOptions[0]!.lookup, "function");

    const mixedDnsClient = createSafeEgressClient({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 }
      ],
      request: mockRequest
    });

    await assert.rejects(
      () =>
        mixedDnsClient.fetchSafe({
          url: "https://rebind.example.com/",
          method: "GET",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      SecurityError
    );
  });

  it("re-validates manual redirects, strips cross-origin auth headers, and blocks redirect to IMDS", async () => {
    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const mockRequest: SsrfRequestTransportFn = (_protocol, options, callback) => {
      seenHeaders.push(options.headers as Record<string, string> | undefined);
      const req = new EventEmitter() as unknown as ClientRequest;
      req.write = () => true;
      req.end = () => {
        queueMicrotask(() => {
          if (options.hostname === "a.example.com") {
            callback(
              makeMockResponse({
                statusCode: 302,
                headers: { location: "https://b.example.com/final" }
              })
            );
          } else if (options.hostname === "b.example.com") {
            callback(
              makeMockResponse({
                statusCode: 200,
                body: Buffer.from("ok")
              })
            );
          } else {
            callback(
              makeMockResponse({
                statusCode: 302,
                headers: { location: "http://169.254.169.254/latest/meta-data/" }
              })
            );
          }
        });
        return req;
      };
      req.destroy = () => req;
      return req;
    };

    const client = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: mockRequest
    });

    const ok = await client.fetchSafe({
      url: "https://a.example.com/start",
      method: "GET",
      headers: { Authorization: "Bearer secret-abc", "X-Trace": "1" },
      maxRedirects: 2,
      maxBodyBytes: 4096,
      maxDecompressedBytes: 4096,
      timeoutMs: 5000
    });
    assert.equal(ok.finalUrl, "https://b.example.com/final");
    assert.equal(seenHeaders[1]?.Authorization, undefined);
    assert.equal(seenHeaders[1]?.["X-Trace"], "1");

    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://evil.example.com/redir",
          method: "GET",
          maxRedirects: 3,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      SecurityError
    );

    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://a.example.com/start",
          method: "GET",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      SecurityError
    );
  });

  it("caps decompression bombs at maxDecompressedBytes and handles AbortSignal", async () => {
    const bigPayload = Buffer.alloc(32_768, 0x61);
    const gzipped = zlib.gzipSync(bigPayload);

    const mockRequest: SsrfRequestTransportFn = (_protocol, _options, callback) => {
      const req = new EventEmitter() as unknown as ClientRequest;
      req.write = () => true;
      req.end = () => {
        queueMicrotask(() => {
          callback(
            makeMockResponse({
              statusCode: 200,
              headers: { "content-encoding": "gzip" },
              body: gzipped
            })
          );
        });
        return req;
      };
      req.destroy = () => req;
      return req;
    };

    const client = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: mockRequest
    });

    const capped = await client.fetchSafe({
      url: "https://example.com/bomb",
      method: "GET",
      maxRedirects: 0,
      maxBodyBytes: 65_536,
      maxDecompressedBytes: 1024,
      timeoutMs: 5000
    });

    assert.equal(capped.truncated, true);
    assert.equal(capped.bodyBuffer.byteLength, 1024);

    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://example.com/aborted",
          method: "GET",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000,
          signal: ac.signal
        }),
      /cancelled/
    );
  });

  it("decompresses gzip, deflate, and br responses, caps raw maxBodyBytes, and enforces loopback_allowlisted", async () => {
    const encodings = [
      { header: "gzip", compressed: zlib.gzipSync(Buffer.from("gzip-payload")) },
      { header: "deflate", compressed: zlib.deflateSync(Buffer.from("deflate-payload")) },
      { header: "br", compressed: zlib.brotliCompressSync(Buffer.from("br-payload")) }
    ] as const;

    for (const entry of encodings) {
      const mockRequest: SsrfRequestTransportFn = (_protocol, options, callback) => {
        assert.equal(options.autoSelectFamily, false);
        assert.equal(typeof options.lookup, "function");
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            callback(
              makeMockResponse({
                statusCode: 200,
                headers: { "content-encoding": entry.header },
                body: entry.compressed
              })
            );
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      };

      const client = createSafeEgressClient({ request: mockRequest });
      const res = await client.fetchSafe({
        url: "http://127.0.0.1:11434/api/tags",
        method: "GET",
        policy: "loopback_allowlisted",
        allowlistedHosts: ["127.0.0.1"],
        daemonHttpPort: 8443,
        maxRedirects: 0,
        maxBodyBytes: 4096,
        maxDecompressedBytes: 4096,
        timeoutMs: 5000
      });
      assert.equal(res.status, 200);
      assert.equal(res.bodyBuffer.toString("utf8"), `${entry.header}-payload`);
      assert.equal(res.truncated, false);
    }

    const rawCapClient = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: (_protocol, _options, callback) => {
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            callback(
              makeMockResponse({
                statusCode: 200,
                body: Buffer.alloc(2048, 0x78)
              })
            );
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      }
    });

    const truncatedRes = await rawCapClient.fetchSafe({
      url: "https://example.com/large",
      method: "GET",
      maxRedirects: 0,
      maxBodyBytes: 512,
      maxDecompressedBytes: 4096,
      timeoutMs: 5000
    });
    assert.equal(truncatedRes.truncated, true);
    assert.equal(truncatedRes.bodyBuffer.byteLength, 512);
  });

  it("enforces allowedPorts on redirects, blocks HTTPS->HTTP downgrades, and enforces default daemonHttpPort self-guard", async () => {
    let redirectLocation = "https://example.com:8443/internal";
    const client = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      daemonHttpHost: "127.0.0.1",
      daemonHttpPort: 8443,
      request: (_protocol, _options, callback) => {
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            callback(
              makeMockResponse({
                statusCode: 302,
                headers: { location: redirectLocation },
                body: Buffer.alloc(0)
              })
            );
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      }
    });

    // Redirect to non-80/443 port blocked when allowedPorts=[80, 443]
    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://example.com/start",
          method: "GET",
          policy: "public_https",
          allowedPorts: [80, 443],
          maxRedirects: 2,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      SecurityError
    );

    // HTTPS -> HTTP downgrade redirect blocked even under loopback_allowlisted
    redirectLocation = "http://localhost:3000/downgrade";
    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://localhost:3443/start",
          method: "GET",
          policy: "loopback_allowlisted",
          allowlistedHosts: ["localhost"],
          maxRedirects: 2,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      SecurityError
    );

    // Default daemonHttpHost/daemonHttpPort from client deps blocks self-target without per-call override
    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "http://127.0.0.1:8443/api/status",
          method: "GET",
          policy: "loopback_allowlisted",
          allowlistedHosts: ["127.0.0.1"],
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      SecurityError
    );

    // Unconditional blocks for ::ffff:0:0:0/96, fec0::/10, and AWS IPv6 IMDS fd00:ec2::254 even under private_lan_allowlisted
    for (const blockedV6 of ["::ffff:0:a9fe:a9fe", "fec0::1", "fd00:ec2::254"]) {
      assert.throws(
        () =>
          validateIpForPolicy({
            rawIp: blockedV6,
            targetHostname: blockedV6,
            targetPort: 80,
            protocol: "http:",
            policy: "private_lan_allowlisted",
            allowlistedHosts: [blockedV6]
          }),
        SecurityError
      );
    }
  });

  it("aborts stalled response body stream on timeoutMs and disables global keep-alive agent", async () => {
    let observedAgent: unknown = Symbol("unset");
    const stallingClient = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: (_protocol, options, callback) => {
        observedAgent = (options as unknown as { agent?: unknown }).agent;
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            const res = new EventEmitter() as unknown as IncomingMessage;
            res.statusCode = 200;
            res.headers = {};
            res.complete = false;
            res.destroy = () => res;
            res.resume = () => res;
            res.pause = () => res;
            callback(res);
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      }
    });

    await assert.rejects(
      () =>
        stallingClient.fetchSafe({
          url: "https://example.com/stall",
          method: "GET",
          policy: "public_https",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 40
        }),
      (err: unknown) =>
        err instanceof SecurityError &&
        err.code === "EGRESS_TIMEOUT" &&
        err.details?.["pre_first_byte"] === false &&
        /timed out/i.test(err.message)
    );
    assert.equal(observedAgent, false);
  });

  it("matches bracketed IPv6 host:port allowlist entries and marks mid-stream closes as post-dispatch", async () => {
    const v6Allowed = validateIpForPolicy({
      rawIp: "::1",
      targetHostname: "::1",
      targetPort: 11434,
      protocol: "http:",
      policy: "loopback_allowlisted",
      allowlistedHosts: ["[::1]:11434"]
    });
    assert.equal(v6Allowed.address, "::1");

    const abortingClient = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: (_protocol, _options, callback) => {
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            const res = new EventEmitter() as unknown as IncomingMessage;
            res.statusCode = 200;
            res.headers = {};
            res.complete = false;
            res.destroy = () => res;
            res.resume = () => res;
            res.pause = () => res;
            callback(res);
            queueMicrotask(() => {
              res.emit("close");
            });
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      }
    });

    await assert.rejects(
      () =>
        abortingClient.fetchSafe({
          url: "https://example.com/drop",
          method: "GET",
          policy: "public_https",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000
        }),
      (err: unknown) =>
        err instanceof SecurityError &&
        err.code === "EGRESS_STREAM_ABORTED" &&
        err.details?.["pre_first_byte"] === false
    );
  });

  it("retains no-op error handlers on destroyed streams after truncation or redirect to prevent uncaughtException", async () => {
    const destroyedResponses: IncomingMessage[] = [];
    const client = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: (_protocol, options, callback) => {
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            const isRedirect = options.path === "/redirect";
            const res = new EventEmitter() as unknown as IncomingMessage;
            res.statusCode = isRedirect ? 302 : 200;
            res.headers = isRedirect ? { location: "https://other.example/final" } : {};
            res.complete = false;
            res.resume = () => res;
            res.pause = () => res;
            res.destroy = () => {
              destroyedResponses.push(res);
              queueMicrotask(() => {
                res.emit("error", new Error("ECONNRESET after destroy"));
              });
              return res;
            };
            callback(res);
            if (!isRedirect) {
              setTimeout(() => {
                if (options.path === "/big") {
                  res.emit("data", Buffer.alloc(1024, 0x61));
                } else {
                  res.emit("data", Buffer.from("final-ok"));
                  res.complete = true;
                  res.emit("end");
                }
              }, 0);
            }
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      }
    });

    const truncated = await client.fetchSafe({
      url: "https://example.com/big",
      method: "GET",
      maxRedirects: 0,
      maxBodyBytes: 128,
      maxDecompressedBytes: 128,
      timeoutMs: 5000
    });
    assert.equal(truncated.truncated, true);

    const redirected = await client.fetchSafe({
      url: "https://example.com/redirect",
      method: "GET",
      maxRedirects: 1,
      maxBodyBytes: 4096,
      maxDecompressedBytes: 4096,
      timeoutMs: 5000
    });
    assert.equal(redirected.finalUrl, "https://other.example/final");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(destroyedResponses.length >= 2, true);
  });

  it("strips host/auth headers on cross-origin redirects and content headers on POST-to-GET 302", async () => {
    const capturedRequests: Array<{ method?: string; headers?: Record<string, string> }> = [];
    let hop = 0;
    const client = createSafeEgressClient({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: (_protocol, options, callback) => {
        capturedRequests.push({
          method: options.method,
          headers: (options.headers ?? {}) as Record<string, string>
        });
        const req = new EventEmitter() as unknown as ClientRequest;
        req.write = () => true;
        req.end = () => {
          queueMicrotask(() => {
            hop += 1;
            if (hop === 1) {
              callback(
                makeMockResponse({
                  statusCode: 302,
                  headers: { location: "https://other.example/target" },
                  body: Buffer.alloc(0)
                })
              );
            } else {
              callback(
                makeMockResponse({
                  statusCode: 200,
                  body: Buffer.from("ok")
                })
              );
            }
          });
          return req;
        };
        req.destroy = () => req;
        return req;
      }
    });

    const res = await client.fetchSafe({
      url: "https://example.com/post",
      method: "POST",
      headers: {
        Host: "example.com",
        Authorization: "Bearer secret",
        "X-Subscription-Token": "brave-secret",
        "X-Auth-Token": "auth-secret",
        "Api-Key": "key-secret",
        "Content-Type": "application/json",
        "Content-Length": "11",
        Accept: "application/json"
      },
      body: '{"a":"bbb"}',
      maxRedirects: 1,
      maxBodyBytes: 4096,
      maxDecompressedBytes: 4096,
      timeoutMs: 5000
    });
    assert.equal(res.status, 200);
    assert.equal(capturedRequests.length, 2);
    assert.equal(capturedRequests[1]?.method, "GET");
    assert.deepEqual(capturedRequests[1]?.headers, { Accept: "application/json" });
  });

  it("rejects newline/whitespace hostOps.socketPath and tls.requireClientCert without caPath", () => {
    const withNewlineSocket = structuredClone(buildValidRawConfig());
    withNewlineSocket.hostOps = { socketPath: "/run/narin-ops/ops.sock\nExecStartPre=/bin/sh" };
    assert.throws(
      () => parseNarinConfig(withNewlineSocket),
      (err: unknown) => err instanceof ConfigError && /socketPath/i.test(err.message)
    );

    const missingCa = structuredClone(buildValidRawConfig());
    missingCa.http = {
      host: "0.0.0.0",
      tls: {
        enabled: true,
        certPath: "/etc/narin/cert.pem",
        keyPath: "/etc/narin/key.pem",
        requireClientCert: true
      }
    };
    assert.throws(
      () => parseNarinConfig(missingCa),
      (err: unknown) => err instanceof ConfigError && /caPath/i.test(err.message)
    );
  });

  it("aborts hanging DNS lookup promptly on timeoutMs and external AbortSignal", async () => {
    const hangingLookup = (): Promise<readonly SsrfLookupRecord[]> => new Promise(() => {});
    const client = createSafeEgressClient({
      lookup: hangingLookup,
      request: () => {
        throw new Error("requestFn must not be called when DNS hangs");
      }
    });

    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://tarpit-dns.example/path",
          method: "GET",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 30
        }),
      (err: unknown) => err instanceof SecurityError && err.code === "EGRESS_TIMEOUT"
    );

    const externalAbort = new AbortController();
    setTimeout(() => externalAbort.abort(new Error("Caller cancelled DNS")), 15);
    await assert.rejects(
      () =>
        client.fetchSafe({
          url: "https://tarpit-dns.example/path",
          method: "GET",
          maxRedirects: 0,
          maxBodyBytes: 4096,
          maxDecompressedBytes: 4096,
          timeoutMs: 5000,
          signal: externalAbort.signal
        }),
      /Caller cancelled DNS/
    );
  });
});
