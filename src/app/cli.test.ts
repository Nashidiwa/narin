import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import yaml from "yaml";
import {
  NarinConfigSchema,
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

function parseStaticImportAndExportSpecifiers(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const specifiers: string[] = [];
  const stmtRe = /^\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
  let match: RegExpExecArray | null;
  while ((match = stmtRe.exec(src)) !== null) {
    specifiers.push(match[1]!);
  }
  return specifiers;
}

function parseDynamicImportSpecifiers(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const specifiers: string[] = [];
  const dynRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = dynRe.exec(src)) !== null) {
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

  it("enforces zero static Slice-07, zero Slice-01..05, zero 06/index, and zero node:sqlite imports", () => {
    const cliPath = path.join(import.meta.dirname, "cli.ts");
    const source = fs.readFileSync(cliPath, "utf8");
    const staticSpecs = parseStaticImportAndExportSpecifiers(cliPath);
    const dynamicSpecs = parseDynamicImportSpecifiers(cliPath);

    assert.ok(staticSpecs.includes("../shared/index.ts"));
    assert.ok(staticSpecs.includes("../slices/06-channels-scheduler-hardening/cli-adapter.ts"));

    for (const spec of staticSpecs) {
      const allowed =
        (spec.startsWith("node:") && spec !== "node:sqlite") ||
        spec === "yaml" ||
        spec === "zod/v4" ||
        spec === "../shared/index.ts" ||
        spec === "../slices/06-channels-scheduler-hardening/cli-adapter.ts";
      assert.equal(allowed, true, `Forbidden static import specifier in src/app/cli.ts: ${spec}`);
    }

    // Slice 07 setup.ts may ONLY appear via dynamic await import(...) inside parsed.kind === "setup".
    assert.deepEqual(dynamicSpecs, ["../slices/07-optional-packs-setup-ui/setup.ts"]);
    assert.equal(staticSpecs.some((s) => s.includes("07-optional-packs-setup-ui")), false);
    const setupBranchIdx = source.indexOf('parsed.kind === "setup"');
    const dynImportIdx = source.indexOf('await import("../slices/07-optional-packs-setup-ui/setup.ts")');
    assert.ok(setupBranchIdx >= 0 && dynImportIdx > setupBranchIdx);

    assert.equal(source.includes("node:sqlite"), false);
    assert.equal(source.includes("06-channels-scheduler-hardening/index.ts"), false);
    assert.equal(source.includes("01-runtime-and-storage"), false);
    assert.equal(source.includes("02-guardrails-and-recovery"), false);
    assert.equal(source.includes("03-governance-and-memory"), false);
    assert.equal(source.includes("04-llm-gateway-and-council"), false);
    assert.equal(source.includes("05-mcp-hub-and-quota-pool"), false);
  });

  it("parses flags, rejects --token in argv, supports injected loadSetupWizard, and dynamically loads 07/setup.ts by default", async () => {
    assert.throws(() => parseNarinCliArgs(["--token", "secret", "status"]), SecurityError);
    assert.throws(() => parseNarinCliArgs(["--token=secret", "status"]), SecurityError);

    const helpLines: string[] = [];
    const helpRes = await runNarinCli(["--help"], {
      writeStdout: (line) => helpLines.push(line)
    });
    assert.equal(helpRes.kind, "help");
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpLines[0] ?? "", /Usage: narin/);

    let receivedWizardArgs: readonly string[] = [];
    const injectedRes = await runNarinCli(["setup", "--non-interactive", "--lang", "vi"], {
      loadSetupWizard: async () => ({
        async runSetupWizard(argv) {
          receivedWizardArgs = argv;
          return 0;
        }
      })
    });
    assert.equal(injectedRes.kind, "setup");
    assert.equal(injectedRes.exitCode, 0);
    assert.deepEqual(receivedWizardArgs, ["--non-interactive", "--lang", "vi"]);

    // Test default dynamic import of ../slices/07-optional-packs-setup-ui/setup.ts via runNarinCli.
    const dir = makeTempDir();
    const bootstrapPath = path.join(dir, "bootstrap.yaml");
    const outDir = path.join(dir, "setup-out");
    fs.writeFileSync(
      bootstrapPath,
      [
        "mcp:",
        "  sourceUrl: https://git.example.org/org/narin",
        "channels:",
        "  discord:",
        "    enabled: false",
        "llm:",
        "  tiers:",
        "    fast:",
        "      provider: gemini",
        "      model: gemini-2.5-flash",
        "      secretRef: GEMINI_API_KEY",
        "    medium:",
        "      provider: anthropic",
        "      model: claude-sonnet-4-5",
        "      secretRef: ANTHROPIC_API_KEY",
        "    heavy:",
        "      provider: anthropic",
        "      model: claude-opus-4-5",
        "      secretRef: ANTHROPIC_API_KEY",
        ""
      ].join("\n"),
      "utf8"
    );

    const setupStdout: string[] = [];
    const defaultSetupRes = await runNarinCli(
      ["init", "--non-interactive", "--lang", "en", "--config", bootstrapPath, "--out-dir", outDir],
      {
        env: { GEMINI_API_KEY: "gem-cli-default-dyn-import-secret" },
        writeStdout: (line) => setupStdout.push(line)
      }
    );
    assert.equal(defaultSetupRes.kind, "setup");
    assert.equal(defaultSetupRes.exitCode, 0);

    const generatedYaml = fs.readFileSync(path.join(outDir, "narin.yaml"), "utf8");
    const generatedEnv = fs.readFileSync(path.join(outDir, ".env"), "utf8");
    assert.equal(NarinConfigSchema.safeParse(yaml.parse(generatedYaml)).success, true);
    assert.equal(generatedYaml.includes("gem-cli-default-dyn-import-secret"), false);
    assert.equal(generatedEnv.includes("GEMINI_API_KEY=gem-cli-default-dyn-import-secret"), true);
    assert.equal(fs.existsSync(path.join(outDir, "ipc.token")), true);
    assert.equal(fs.existsSync(path.join(outDir, "deploy", "narin.service")), true);
    assert.ok(setupStdout.join("\n").includes("narin"));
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
