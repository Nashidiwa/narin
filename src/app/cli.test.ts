import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ConfigError,
  SecurityError,
  TestClock,
  type DbSession,
  type InboundChannelCommand
} from "../shared/index.ts";
import { openDbSession, runMigrations } from "../slices/01-runtime-and-storage/index.ts";
import { hashBearerTokenSha256 } from "../slices/05-mcp-hub-and-quota-pool/index.ts";
import { type CliHttpTransportFn } from "../slices/06-channels-scheduler-hardening/cli-adapter.ts";
import { createHttpApiServer, type HttpApiServer } from "../slices/06-channels-scheduler-hardening/http-api.ts";
import { parseNarinCliArgs, resolveCliAdapterOptions, runNarinCli } from "./cli.ts";

function parseImportAndExportSpecifiers(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const specifiers: string[] = [];
  const stmtRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = stmtRe.exec(src)) !== null) {
    specifiers.push(match[1]!);
  }
  return specifiers;
}

describe("app/cli zero-DB operator CLI entrypoint", () => {
  const SOURCE_URL = "https://git.example.org/org/narin";
  const TOK_ADMIN = "narin-cli-e2e-token";

  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const servers: HttpApiServer[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-app-cli-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function makeTestSocketPath(dir: string, label: string): string {
    return process.platform === "win32"
      ? `\\\\.\\pipe\\narin-app-cli-${label}-${process.pid}-${crypto.randomUUID()}`
      : path.join(dir, `${label}.sock`);
  }

  function makeSocketTransport(socketPath: string): CliHttpTransportFn {
    return (_protocol, reqOpts, cb) => {
      const { hostname: _h, port: _p, ...rest } = reqOpts;
      return http.request({ ...rest, socketPath }, cb);
    };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (sessions.length > 0) {
      sessions.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces strict zero-DB, zero-Slice-01..05, zero-06/index, and zero-Slice-07 import isolation", () => {
    const cliPath = path.join(import.meta.dirname, "cli.ts");
    const source = fs.readFileSync(cliPath, "utf8");
    const specs = parseImportAndExportSpecifiers(cliPath);

    assert.ok(specs.includes("../shared/index.ts"));
    assert.ok(specs.includes("../slices/06-channels-scheduler-hardening/cli-adapter.ts"));

    for (const spec of specs) {
      const allowed =
        (spec.startsWith("node:") && spec !== "node:sqlite") ||
        spec === "yaml" ||
        spec === "zod/v4" ||
        spec === "../shared/index.ts" ||
        spec === "../slices/06-channels-scheduler-hardening/cli-adapter.ts";
      assert.equal(allowed, true, `Forbidden import specifier in src/app/cli.ts: ${spec}`);
    }

    assert.equal(source.includes("node:sqlite"), false);
    assert.equal(source.includes("06-channels-scheduler-hardening/index.ts"), false);
    assert.equal(source.includes("07-optional-packs-setup-ui"), false);
    assert.equal(source.includes("01-runtime-and-storage"), false);
    assert.equal(source.includes("02-guardrails-and-recovery"), false);
    assert.equal(source.includes("03-governance-and-memory"), false);
    assert.equal(source.includes("04-llm-gateway-and-council"), false);
    assert.equal(source.includes("05-mcp-hub-and-quota-pool"), false);
  });

  it("parses flags, rejects --token in argv, and delegates init/setup to loadSetupWizard?", async () => {
    assert.throws(() => parseNarinCliArgs(["--token", "secret", "status"]), SecurityError);

    const helpLines: string[] = [];
    const helpRes = await runNarinCli(["--help"], {
      writeStdout: (line) => helpLines.push(line)
    });
    assert.equal(helpRes.kind, "help");
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpLines[0] ?? "", /Usage: narin/);

    await assert.rejects(() => runNarinCli(["init", "--lang", "vi"]), ConfigError);

    let receivedWizardArgs: readonly string[] = [];
    const setupRes = await runNarinCli(["setup", "--non-interactive", "--lang", "vi"], {
      loadSetupWizard: async () => ({
        async runSetupWizard(argv) {
          receivedWizardArgs = argv;
          return 0;
        }
      })
    });
    assert.equal(setupRes.kind, "setup");
    assert.equal(setupRes.exitCode, 0);
    assert.deepEqual(receivedWizardArgs, ["--non-interactive", "--lang", "vi"]);
  });

  it("loads YAML config and dispatches commands end-to-end against HttpApiServer", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.db");
    const socketPath = makeTestSocketPath(dir, "e2e");
    const configPath = path.join(dir, "narin.yaml");
    const session = openDbSession({ dbPath });
    sessions.push(session);
    runMigrations(session);

    const server = createHttpApiServer({
      http: { host: "127.0.0.1", port: 0, tls: { enabled: false } },
      listenSocketPath: socketPath,
      tokens: [{ id: "op-cli-user", tokenSha256: hashBearerTokenSha256(TOK_ADMIN), scopes: ["operator_admin", "read_only"] }],
      sourceUrl: SOURCE_URL,
      session,
      clock: new TestClock(1_700_000_000_000)
    });
    servers.push(server);

    const commandsSeen: InboundChannelCommand[] = [];
    server.onCommand(async (cmd) => {
      commandsSeen.push(cmd);
      return `cli-ok:${cmd.command}:${cmd.args.join(" ")}`;
    });
    await server.start();

    fs.writeFileSync(
      configPath,
      [
        "http:",
        "  host: 127.0.0.1",
        "  port: 8443",
        "  tls:",
        "    enabled: false",
        "channels:",
        "  cli:",
        "    enabled: true",
        "    tokenEnvVar: CUSTOM_NARIN_CLI_TOKEN",
        ""
      ].join("\n"),
      "utf8"
    );

    const parsed = parseNarinCliArgs(["--config", configPath, "approve", "github_external_pr", "out-1", "deadbeef", "--ack-tainted"]);
    assert.equal(parsed.kind, "command");
    if (parsed.kind === "command") {
      const resolved = resolveCliAdapterOptions(parsed, {
        env: { CUSTOM_NARIN_CLI_TOKEN: TOK_ADMIN }
      });
      assert.equal(resolved.http?.port, 8443);
      assert.equal(resolved.tokenEnvVar, "CUSTOM_NARIN_CLI_TOKEN");
    }

    const stdoutLines: string[] = [];
    const runRes = await runNarinCli(
      ["--config", configPath, "approve", "github_external_pr", "out-1", "deadbeef", "--ack-tainted"],
      {
        env: { CUSTOM_NARIN_CLI_TOKEN: TOK_ADMIN },
        requestFn: makeSocketTransport(socketPath),
        writeStdout: (line) => stdoutLines.push(line)
      }
    );

    assert.equal(runRes.kind, "command");
    if (runRes.kind === "command") {
      assert.equal(runRes.exitCode, 0);
      assert.equal(runRes.result.response.actor, "op-cli-user");
      assert.equal(runRes.result.response.channel, "cli");
      assert.equal(runRes.result.response.summary, "cli-ok:approve:github_external_pr out-1 deadbeef --ack-tainted");
    }
    assert.equal(commandsSeen.length, 1);
    assert.deepEqual(commandsSeen[0]?.args, ["github_external_pr", "out-1", "deadbeef", "--ack-tainted"]);
    assert.equal(stdoutLines[0], "cli-ok:approve:github_external_pr out-1 deadbeef --ack-tainted");
  });
});
