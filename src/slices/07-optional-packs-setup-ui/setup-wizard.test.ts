import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import yaml from "yaml";
import {
  ConfigError,
  DEFAULT_SOURCE_URL,
  NarinConfigSchema,
  SecurityError,
  ValidationError
} from "../../shared/index.ts";
import {
  executeSetupWizard,
  generateCsprngBearerToken,
  loadSetupLocaleMessages,
  runSetupWizard,
  type SetupPromptAdapter
} from "./setup.ts";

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

function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    assert.ok(eqIdx > 0, `Expected KEY=VALUE line, got: ${line}`);
    const key = line.slice(0, eqIdx);
    let val = line.slice(eqIdx + 1);
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    out[key] = val;
  }
  return out;
}

describe("07-optional-packs-setup-ui setup-wizard", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-setup-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces zero-DB, zero-Slice-01..06 import isolation and pure English in src files", () => {
    const setupPath = path.join(import.meta.dirname, "setup.ts");
    const wizardPath = path.join(import.meta.dirname, "setup-wizard.ts");

    const allowedSpecifiers = new Set([
      "../../shared/index.ts",
      "yaml",
      "zod/v4",
      "@clack/prompts",
      "./setup-wizard.ts"
    ]);

    for (const filePath of [setupPath, wizardPath]) {
      const source = fs.readFileSync(filePath, "utf8");
      const staticSpecs = parseStaticImportAndExportSpecifiers(filePath);
      const dynamicSpecs = parseDynamicImportSpecifiers(filePath);
      assert.equal(dynamicSpecs.length, 0, `Unexpected dynamic import in ${filePath}`);

      for (const spec of staticSpecs) {
        const isAllowedNodeBuiltin = spec.startsWith("node:") && spec !== "node:sqlite";
        assert.equal(
          isAllowedNodeBuiltin || allowedSpecifiers.has(spec),
          true,
          `Forbidden import specifier "${spec}" in ${filePath}`
        );
      }

      assert.equal(source.includes("node:sqlite"), false);
      assert.equal(source.includes("01-runtime-and-storage"), false);
      assert.equal(source.includes("02-guardrails-and-recovery"), false);
      assert.equal(source.includes("03-governance-and-memory"), false);
      assert.equal(source.includes("04-llm-gateway-and-council"), false);
      assert.equal(source.includes("05-mcp-hub-and-quota-pool"), false);
      assert.equal(source.includes("06-channels-scheduler-hardening"), false);
      assert.equal(source.includes("../../app/"), false);

      // Verify pure technical English (ASCII-only in src files).
      for (let i = 0; i < source.length; i += 1) {
        assert.ok(source.charCodeAt(i) <= 0x7f, `Non-ASCII character at index ${i} in ${filePath}`);
      }
    }

    const enMessages = loadSetupLocaleMessages("en");
    const viMessages = loadSetupLocaleMessages("vi");
    assert.equal(enMessages.locale, "en");
    assert.equal(viMessages.locale, "vi");
  });

  it("generates validated narin.yaml, 0600 .env & ipc.token, CSPRNG SHA-256 tokens, and systemd templates in --non-interactive EN mode", async () => {
    const dir = makeTempDir();
    const bootstrapPath = path.join(dir, "bootstrap.yaml");
    const outDir = path.join(dir, "generated");

    const fakeDiscordSecret = "discord-bot-secret-value-998877";
    const fakeGeminiSecret = "gemini-api-secret-value-112233";
    const fakeAnthropicSecret = "anthropic-api-secret-value-445566";

    fs.writeFileSync(
      bootstrapPath,
      [
        "stateDir: /var/lib/narin",
        "http:",
        "  host: 127.0.0.1",
        "  port: 8443",
        "  tls:",
        "    enabled: false",
        "mcp:",
        "  sourceUrl: https://git.example.org/org/narin",
        "channels:",
        "  discord:",
        "    enabled: true",
        "    tokenEnvVar: DISCORD_BOT_TOKEN",
        "    allowedUserIds:",
        '      - "123456789012345678"',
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
        "hostOps:",
        "  managedApps:",
        "    - demo-app",
        "packs:",
        "  ops_deploy:",
        "    enabled: true",
        "    autoPromotePatchApps:",
        "      - demo-app",
        ""
      ].join("\n"),
      "utf8"
    );

    const stdoutLines: string[] = [];
    const outcome = await executeSetupWizard(
      ["--non-interactive", "--lang", "en", "--config", bootstrapPath, "--out-dir", outDir],
      {
        env: {
          DISCORD_BOT_TOKEN: fakeDiscordSecret,
          GEMINI_API_KEY: fakeGeminiSecret
        },
        stdinText: `ANTHROPIC_API_KEY=${fakeAnthropicSecret}\n`,
        writeStdout: (line) => stdoutLines.push(line)
      }
    );

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.locale, "en");
    assert.deepEqual(outcome.generatedTokenIds, ["operator-cli", "workstation-runner"]);

    const yamlText = fs.readFileSync(outcome.paths.configOut, "utf8");
    const envText = fs.readFileSync(outcome.paths.envOut, "utf8");
    const ipcTokenText = fs.readFileSync(outcome.paths.ipcTokenOut, "utf8").trim();

    // Validate generated narin.yaml against NarinConfigSchema.
    const parsedConfigResult = NarinConfigSchema.safeParse(yaml.parse(yamlText));
    assert.equal(parsedConfigResult.success, true);
    if (parsedConfigResult.success) {
      assert.equal(parsedConfigResult.data.mcp.tokens.length, 2);
      const opTok = parsedConfigResult.data.mcp.tokens.find((t) => t.id === "operator-cli");
      const bridgeTok = parsedConfigResult.data.mcp.tokens.find((t) => t.id === "workstation-runner");
      assert.ok(opTok);
      assert.ok(bridgeTok);
      assert.deepEqual(opTok.scopes, ["read_only", "operator_admin"]);
      assert.deepEqual(bridgeTok.scopes, ["read_only", "append_only", "bridge_worker"]);

      const envVars = parseEnvFile(envText);
      assert.equal(envVars["DISCORD_BOT_TOKEN"], fakeDiscordSecret);
      assert.equal(envVars["GEMINI_API_KEY"], fakeGeminiSecret);
      assert.equal(envVars["ANTHROPIC_API_KEY"], fakeAnthropicSecret);
      assert.match(envVars["NARIN_CLI_TOKEN"] ?? "", /^[a-f0-9]{64}$/);
      assert.match(envVars["NARIN_BRIDGE_TOKEN"] ?? "", /^[a-f0-9]{64}$/);
      assert.match(ipcTokenText, /^[a-f0-9]{64}$/);

      // Verify SHA-256 digests in narin.yaml match raw 256-bit tokens in .env.
      const opHash = crypto.createHash("sha256").update(envVars["NARIN_CLI_TOKEN"]!, "utf8").digest("hex");
      const bridgeHash = crypto.createHash("sha256").update(envVars["NARIN_BRIDGE_TOKEN"]!, "utf8").digest("hex");
      assert.equal(opTok.tokenSha256, opHash);
      assert.equal(bridgeTok.tokenSha256, bridgeHash);

      // Zero raw secrets in narin.yaml.
      assert.equal(yamlText.includes(envVars["NARIN_CLI_TOKEN"]!), false);
      assert.equal(yamlText.includes(envVars["NARIN_BRIDGE_TOKEN"]!), false);
      assert.equal(yamlText.includes(ipcTokenText), false);
      assert.equal(yamlText.includes(fakeDiscordSecret), false);
      assert.equal(yamlText.includes(fakeGeminiSecret), false);
      assert.equal(yamlText.includes(fakeAnthropicSecret), false);
    }

    // Verify file permissions on POSIX (and clean non-throw stat check on win32).
    const envStat = fs.statSync(outcome.paths.envOut);
    const ipcStat = fs.statSync(outcome.paths.ipcTokenOut);
    const yamlStat = fs.statSync(outcome.paths.configOut);
    if (process.platform !== "win32") {
      assert.equal(envStat.mode & 0o777, 0o600);
      assert.equal(ipcStat.mode & 0o777, 0o600);
      assert.equal(yamlStat.mode & 0o777, 0o640);
    } else {
      assert.ok(envStat.size > 0);
      assert.ok(ipcStat.size > 0);
      assert.ok(yamlStat.size > 0);
    }

    // Verify systemd & narin-ops templates.
    const narinService = fs.readFileSync(path.join(outcome.paths.deployOut, "narin.service"), "utf8");
    const narinOpsService = fs.readFileSync(path.join(outcome.paths.deployOut, "narin-ops.service"), "utf8");
    const narinOpsSocket = fs.readFileSync(path.join(outcome.paths.deployOut, "narin-ops.socket"), "utf8");
    const allowlistRaw = fs.readFileSync(path.join(outcome.paths.deployOut, "narin-ops-allowlist.json"), "utf8");
    const tmpfiles = fs.readFileSync(path.join(outcome.paths.deployOut, "narin.tmpfiles.conf"), "utf8");
    const installSh = fs.readFileSync(path.join(outcome.paths.deployOut, "install-systemd.sh"), "utf8");

    assert.match(narinService, /User=narin/);
    assert.match(narinService, /MemoryMax=256M/);
    assert.match(narinService, /--max-old-space-size=128 --optimize-for-size/);
    assert.equal(/LoadCredential=ops_ipc_token/.test(narinService), false);
    assert.match(narinService, /NARIN_OPS_TOKEN_ONCE_FILE=\/run\/narin\/ops_ipc_token\.once/);
    assert.match(narinService, /NARIN_REQUIRE_ONESHOT_OPS_TOKEN=1/);
    assert.match(narinOpsService, /MemoryMax=64M/);
    assert.match(narinOpsService, /LimitCORE=0/);
    assert.match(narinOpsService, /libnarin_nondumpable\.so/);
    assert.match(narinOpsSocket, /SocketGroup=narin-ops/);
    assert.match(tmpfiles, /d \/var\/lib\/narin 0750 narin narin -/);
    assert.match(installSh, /install -d -o narin -g narin -m 0750 '\/var\/lib\/narin'/);

    const parsedAllowlist = JSON.parse(allowlistRaw) as {
      readOnlyServices: string[];
      managedApps: string[];
    };
    assert.ok(parsedAllowlist.readOnlyServices.includes("narin.service"));
    assert.ok(parsedAllowlist.readOnlyServices.includes("demo-app.service"));
    assert.deepEqual(parsedAllowlist.managedApps, ["demo-app"]);
    assert.ok(stdoutLines.join("\n").includes("Host Ownership & systemd Enablement"));
  });

  it("supports --non-interactive VI localization and explicit output path flags", async () => {
    const dir = makeTempDir();
    const bootstrapPath = path.join(dir, "bootstrap.json");
    const configOut = path.join(dir, "custom", "narin.yaml");
    const envOut = path.join(dir, "secrets", "narin.env");
    const ipcTokenOut = path.join(dir, "ops", "ipc.token");
    const deployOut = path.join(dir, "systemd-templates");

    fs.writeFileSync(
      bootstrapPath,
      JSON.stringify({
        mcp: { sourceUrl: "https://git.example.org/org/narin" },
        channels: { discord: { enabled: false } },
        llm: {
          tiers: {
            fast: { provider: "gemini", model: "gemini-2.5-flash", secretRef: "GEMINI_API_KEY" },
            medium: { provider: "openai", model: "gpt-4.1", secretRef: "OPENAI_API_KEY" },
            heavy: { provider: "anthropic", model: "claude-opus-4-5", secretRef: "ANTHROPIC_API_KEY" }
          }
        }
      }),
      "utf8"
    );

    const stdoutLines: string[] = [];
    const exitCode = await runSetupWizard(
      [
        "--non-interactive",
        "--lang",
        "vi",
        "--config",
        bootstrapPath,
        "--config-out",
        configOut,
        "--env-out",
        envOut,
        "--ipc-token-out",
        ipcTokenOut,
        "--deploy-out",
        deployOut
      ],
      {
        stdinText: JSON.stringify({
          GEMINI_API_KEY: "gem-stdin-secret-01",
          OPENAI_API_KEY: "oai-stdin-secret-02"
        }),
        writeStdout: (line) => stdoutLines.push(line)
      }
    );

    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(configOut), true);
    assert.equal(fs.existsSync(envOut), true);
    assert.equal(fs.existsSync(ipcTokenOut), true);
    assert.equal(fs.existsSync(path.join(deployOut, "narin.service")), true);

    const parsedConfig = NarinConfigSchema.safeParse(yaml.parse(fs.readFileSync(configOut, "utf8")));
    assert.equal(parsedConfig.success, true);
    if (parsedConfig.success) {
      assert.equal(parsedConfig.data.setup.defaultLocale, "vi");
      assert.equal(parsedConfig.data.channels.discord.enabled, false);
    }

    const envVars = parseEnvFile(fs.readFileSync(envOut, "utf8"));
    assert.equal(envVars["GEMINI_API_KEY"], "gem-stdin-secret-01");
    assert.equal(envVars["OPENAI_API_KEY"], "oai-stdin-secret-02");
    const viLocale = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", "..", "assets", "setup", "i18n", "vi.json"), "utf8")
    ) as Record<string, string>;
    assert.ok(stdoutLines.join("\n").includes(viLocale["ownershipTitle"] ?? ""));
  });

  it("supports interactive @clack/prompts adapter flow and graceful cancellation", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "interactive-out");
    const cancelSymbol = Symbol("clack:cancel");

    const cancelAdapter: SetupPromptAdapter = {
      intro: () => undefined,
      outro: () => undefined,
      cancel: () => undefined,
      note: () => undefined,
      isCancel: (v): v is symbol => v === cancelSymbol,
      select: async () => cancelSymbol,
      text: async () => "",
      password: async () => "",
      confirm: async () => false
    };

    const cancelledOutcome = await executeSetupWizard(["--out-dir", outDir], {
      promptAdapter: cancelAdapter
    });
    assert.equal(cancelledOutcome.status, "cancelled");
    assert.equal(cancelledOutcome.exitCode, 1);
    assert.equal(fs.existsSync(outDir), false);

    const textResponses = [
      "127.0.0.1", // httpHost
      "8443", // httpPort
      "https://git.example.org/org/narin", // sourceUrl
      "/var/lib/narin", // stateDir
      "123456789012345678", // discordAllowedUserIds
      "", // discordAlertChannelId
      "gemini-2.5-flash", // fast model
      "GEMINI_API_KEY", // fast secretRef
      "claude-sonnet-4-5", // medium model
      "ANTHROPIC_API_KEY", // medium secretRef
      "claude-opus-4-5", // heavy model
      "ANTHROPIC_API_KEY" // heavy secretRef
    ];
    const passwordResponses = ["interactive-discord-token", "interactive-gemini-key", "", ""];
    const confirmResponses = [
      false, // tlsEnabled
      true, // discordEnabled
      false, // webPackEnabled
      false, // githubPackEnabled
      false, // opsDeployEnabled
      false // dashboardEnabled
    ];
    const selectResponses = ["en", "gemini", "anthropic", "anthropic"];

    let textIdx = 0;
    let passIdx = 0;
    let confirmIdx = 0;
    let selectIdx = 0;
    const notes: string[] = [];

    const interactiveAdapter: SetupPromptAdapter = {
      intro: () => undefined,
      outro: () => undefined,
      cancel: () => undefined,
      note: (msg) => notes.push(msg),
      isCancel: (v): v is symbol => v === cancelSymbol,
      select: async () => selectResponses[selectIdx++]! as never,
      text: async () => textResponses[textIdx++]!,
      password: async () => passwordResponses[passIdx++]!,
      confirm: async () => confirmResponses[confirmIdx++]!
    };

    const completed = await executeSetupWizard(["--out-dir", outDir], {
      promptAdapter: interactiveAdapter
    });
    assert.equal(completed.status, "completed");
    if (completed.status === "completed") {
      assert.equal(completed.config.http.host, "127.0.0.1");
      const envVars = parseEnvFile(fs.readFileSync(completed.paths.envOut, "utf8"));
      assert.equal(envVars["DISCORD_BOT_TOKEN"], "interactive-discord-token");
      assert.equal(envVars["GEMINI_API_KEY"], "interactive-gemini-key");
    }
    assert.equal(notes.length, 2);
  });

  it("rejects raw secrets in argv or bootstrap config and invalid runtime configurations", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "bad-out");

    await assert.rejects(() => runSetupWizard(["--token", "raw-secret"]), SecurityError);
    await assert.rejects(() => runSetupWizard(["--non-interactive"]), ConfigError);
    await assert.rejects(() => runSetupWizard(["--lang", "fr"]), ValidationError);

    const secretFieldCfg = path.join(dir, "secret-field.yaml");
    fs.writeFileSync(
      secretFieldCfg,
      [
        "mcp:",
        "  sourceUrl: https://git.example.org/org/narin",
        "secrets:",
        "  DISCORD_BOT_TOKEN: raw-leak",
        ""
      ].join("\n"),
      "utf8"
    );
    await assert.rejects(
      () => runSetupWizard(["--non-interactive", "--config", secretFieldCfg, "--out-dir", outDir]),
      SecurityError
    );

    const nonLoopbackCfg = path.join(dir, "non-loopback.yaml");
    fs.writeFileSync(
      nonLoopbackCfg,
      [
        "http:",
        "  host: 0.0.0.0",
        "  port: 8443",
        "  tls:",
        "    enabled: false",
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
    await assert.rejects(
      () => runSetupWizard(["--non-interactive", "--config", nonLoopbackCfg, "--out-dir", outDir]),
      ConfigError
    );

    const pair = generateCsprngBearerToken();
    assert.match(pair.rawToken, /^[a-f0-9]{64}$/);
    assert.equal(pair.tokenSha256, crypto.createHash("sha256").update(pair.rawToken, "utf8").digest("hex"));

    // L3: shell metacharacters are single-quoted and newlines/NUL are rejected in install-systemd.sh.
    const injOutDir = path.join(dir, "o'reilly $(touch pwn)");
    const injConfigOut = path.join(injOutDir, "narin.yaml");
    const injEnvOut = path.join(injOutDir, ".env");
    const injIpcOut = path.join(injOutDir, "ipc.token");
    const injBootstrap = path.join(dir, "inj-bootstrap.json");
    fs.writeFileSync(
      injBootstrap,
      JSON.stringify({
        mcp: { sourceUrl: "https://git.example.org/org/narin" },
        channels: { discord: { enabled: false } },
        llm: {
          tiers: {
            fast: { provider: "gemini", model: "gemini-2.5-flash", secretRef: "GEMINI_API_KEY" },
            medium: { provider: "anthropic", model: "claude-sonnet-4-5", secretRef: "ANTHROPIC_API_KEY" },
            heavy: { provider: "anthropic", model: "claude-opus-4-5", secretRef: "ANTHROPIC_API_KEY" }
          }
        }
      }),
      "utf8"
    );
    const injOutcome = await executeSetupWizard([
      "--non-interactive",
      "--config",
      injBootstrap,
      "--out-dir",
      injOutDir,
      "--config-out",
      injConfigOut,
      "--env-out",
      injEnvOut,
      "--ipc-token-out",
      injIpcOut
    ]);
    assert.equal(injOutcome.status, "completed");
    if (injOutcome.status === "completed") {
      const injInstallSh = fs.readFileSync(path.join(injOutcome.paths.deployOut, "install-systemd.sh"), "utf8");
      assert.ok(injInstallSh.includes("o'\\''reilly $(touch pwn)"));
      assert.equal(injInstallSh.includes('"$(touch'), false);

      const injNarinService = fs.readFileSync(path.join(injOutcome.paths.deployOut, "narin.service"), "utf8");
      const injOpsService = fs.readFileSync(path.join(injOutcome.paths.deployOut, "narin-ops.service"), "utf8");
      const injTmpfiles = fs.readFileSync(path.join(injOutcome.paths.deployOut, "narin.tmpfiles.conf"), "utf8");
      assert.match(injNarinService, /Environment="NARIN_CONFIG=.*o'reilly \$\(touch pwn\)/);
      assert.match(injNarinService, /EnvironmentFile=".*o'reilly \$\(touch pwn\)/);
      assert.match(injNarinService, /ExecStartPre=\+\/usr\/bin\/install -m 0400 -o narin -g narin ".*o'reilly \$\(touch pwn\)/);
      assert.match(injOpsService, /LoadCredential="ops_ipc_token:.*o'reilly \$\(touch pwn\)/);
      assert.ok(injTmpfiles.includes("o'reilly\\x20$(touch\\x20pwn)"));
    }

    await assert.rejects(
      () =>
        runSetupWizard([
          "--non-interactive",
          "--config",
          injBootstrap,
          "--out-dir",
          injOutDir,
          "--config-out",
          `${dir}/bad\npath/narin.yaml`
        ]),
      ValidationError
    );
  });

  it("auto-populates ${app}.service in allowlistedServices/readOnlyServices, rejects .service in managedApps, and defaults sourceUrl to DEFAULT_SOURCE_URL", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "interactive-ops");
    const answers = [
      "127.0.0.1", // httpHost
      "8443", // httpPort
      "", // sourceUrl (uses defaultValue)
      "/var/lib/narin", // stateDir
      "gemini-2.5-flash", // fast model
      "ANTHROPIC_API_KEY", // fast secretRef
      "claude-sonnet-4-5", // medium model
      "ANTHROPIC_API_KEY", // medium secretRef
      "claude-opus-4-5", // heavy model
      "ANTHROPIC_API_KEY", // heavy secretRef
      "web-app,worker-app" // managedApps
    ];
    let idx = 0;
    let seenDefaultSourceUrl: string | undefined;
    let managedAppsValidator: ((val: string | undefined) => string | Error | undefined) | undefined;
    const confirms = [false, false, false, false, true, false];
    let cIdx = 0;
    const selects = ["en", "anthropic", "anthropic", "anthropic"];
    let sIdx = 0;

    const adapter: SetupPromptAdapter = {
      intro() {},
      outro() {},
      cancel() {},
      note() {},
      isCancel(v): v is symbol {
        return typeof v === "symbol";
      },
      async text(opts) {
        const currentIdx = idx++;
        if (currentIdx === 2) {
          seenDefaultSourceUrl = opts.defaultValue;
        }
        if (currentIdx === 10 && opts.validate) {
          managedAppsValidator = opts.validate;
        }
        const val = answers[currentIdx] ?? opts.defaultValue ?? "";
        return val.length > 0 ? val : (opts.defaultValue ?? "");
      },
      async password() {
        return "";
      },
      async confirm() {
        return confirms[cIdx++] ?? false;
      },
      async select<T extends string>(_opts: {
        readonly message: string;
        readonly options: readonly { readonly value: T; readonly label: string; readonly hint?: string }[];
        readonly initialValue?: T;
      }): Promise<T | symbol> {
        return (selects[sIdx++] ?? "en") as T;
      }
    };

    const outcome = await executeSetupWizard(["--out-dir", outDir], {
      promptAdapter: adapter,
      env: { ANTHROPIC_API_KEY: "sk-ant-api03-ok" }
    });
    assert.equal(outcome.status, "completed");
    if (outcome.status === "completed") {
      assert.equal(seenDefaultSourceUrl, DEFAULT_SOURCE_URL);
      assert.equal(outcome.config.mcp.sourceUrl, DEFAULT_SOURCE_URL);
      assert.deepEqual(outcome.config.hostOps.managedApps, ["web-app", "worker-app"]);
      assert.ok(outcome.config.hostOps.allowlistedServices.includes("web-app.service"));
      assert.ok(outcome.config.hostOps.allowlistedServices.includes("worker-app.service"));

      const allowlistJson = JSON.parse(
        fs.readFileSync(path.join(outcome.paths.deployOut, "narin-ops-allowlist.json"), "utf8")
      ) as { readOnlyServices: string[] };
      assert.ok(allowlistJson.readOnlyServices.includes("web-app.service"));
      assert.ok(allowlistJson.readOnlyServices.includes("worker-app.service"));

      assert.ok(managedAppsValidator);
      assert.ok(managedAppsValidator!("bad.service") !== undefined);
      assert.ok(managedAppsValidator!("narin-helper") !== undefined);
      assert.equal(managedAppsValidator!("good-app"), undefined);
    }
  });

  it("rejects newline systemd directive injection in bootstrap hostOps.socketPath", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "bad-socket");
    const badBootstrap = path.join(dir, "bad-socket-bootstrap.json");
    fs.writeFileSync(
      badBootstrap,
      JSON.stringify({
        mcp: { sourceUrl: "https://git.example.org/org/narin" },
        channels: { discord: { enabled: false } },
        hostOps: { socketPath: "/run/narin-ops/ops.sock\nExecStartPre=/bin/sh -c id" },
        llm: {
          tiers: {
            fast: { provider: "gemini", model: "gemini-2.5-flash", secretRef: "GEMINI_API_KEY" },
            medium: { provider: "anthropic", model: "claude-sonnet-4-5", secretRef: "ANTHROPIC_API_KEY" },
            heavy: { provider: "anthropic", model: "claude-opus-4-5", secretRef: "ANTHROPIC_API_KEY" }
          }
        }
      }),
      "utf8"
    );

    await assert.rejects(
      () => runSetupWizard(["--non-interactive", "--config", badBootstrap, "--out-dir", outDir]),
      ValidationError
    );
  });
});
