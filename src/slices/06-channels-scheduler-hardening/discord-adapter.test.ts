import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client, Intents, InteractionTypes, MessageFlags } from "oceanic.js";
import {
  ConfigError,
  ConflictError,
  TestClock,
  ValidationError,
  type ChannelAdapterPort,
  type DbSession,
  type InboundChannelCommand,
  type Logger,
  type OutboundChannelNotice
} from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import { createOutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import { createQuotaPoolService } from "../05-mcp-hub-and-quota-pool/index.ts";
import {
  MINIMAL_DISCORD_INTENTS,
  ZERO_OCEANIC_COLLECTION_LIMITS,
  buildOceanicClientOptions,
  createChannelAdapterRegistry,
  createDiscordAdapter,
  type DiscordClientLike,
  type DiscordCommandInteractionLike,
  type DiscordMessageLike
} from "./discord-adapter.ts";

type FakeClientHarness = {
  readonly client: DiscordClientLike;
  readonly connectCalls: number[];
  readonly disconnectArgs: Array<boolean | undefined>;
  readonly sentMessages: Array<{ readonly channelID: string; readonly content: string; readonly replyTo?: string }>;
  emitInteraction(interaction: DiscordCommandInteractionLike): Promise<void>;
  emitMessage(message: DiscordMessageLike): Promise<void>;
  emitReady(): void;
};

function createFakeDiscordClient(botUserId = "bot-999"): FakeClientHarness {
  const listeners = new Map<string, Array<(...args: never[]) => void>>();
  const connectCalls: number[] = [];
  const disconnectArgs: Array<boolean | undefined> = [];
  const sentMessages: Array<{ readonly channelID: string; readonly content: string; readonly replyTo?: string }> = [];

  const registerListener = ((event: string, listener: (...args: never[]) => void): unknown => {
    const existing = listeners.get(event) ?? [];
    existing.push(listener);
    listeners.set(event, existing);
    return client;
  }) as DiscordClientLike["on"];

  const client: DiscordClientLike = {
    ready: true,
    user: { id: botUserId },
    async connect(): Promise<void> {
      connectCalls.push(Date.now());
    },
    disconnect(reconnect?: boolean): void {
      disconnectArgs.push(reconnect);
    },
    on: registerListener,
    rest: {
      channels: {
        async createMessage(channelID, options): Promise<{ readonly id: string }> {
          sentMessages.push({
            channelID,
            content: options.content,
            replyTo: options.messageReference?.messageID
          });
          return { id: `msg-${sentMessages.length}` };
        }
      }
    }
  };

  return {
    client,
    connectCalls,
    disconnectArgs,
    sentMessages,
    async emitInteraction(interaction: DiscordCommandInteractionLike): Promise<void> {
      for (const fn of listeners.get("interactionCreate") ?? []) {
        (fn as (i: DiscordCommandInteractionLike) => void)(interaction);
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    async emitMessage(message: DiscordMessageLike): Promise<void> {
      for (const fn of listeners.get("messageCreate") ?? []) {
        (fn as (m: DiscordMessageLike) => void)(message);
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    emitReady(): void {
      for (const fn of listeners.get("ready") ?? []) {
        (fn as () => void)();
      }
    }
  };
}

function createRecordingLogger(): { readonly logger: Logger; readonly warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      debug() {},
      info() {},
      warn(msg) {
        warnings.push(msg);
      },
      error() {},
      critical() {}
    }
  };
}

describe("06/discord-adapter", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];

  afterEach(() => {
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupTempDb(): DbSession {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const session = openDbSession({ dbPath: path.join(dir, "state.db") });
    sessions.push(session);
    runMigrations(session);
    return session;
  }

  it("sets collectionLimits to 0 across all Oceanic entity caches and omits privileged intents", () => {
    const opts = buildOceanicClientOptions({ token: "test-bot-token" });
    assert.equal(opts.auth, "Bot test-bot-token");
    assert.equal(opts.disableCache, "no-warning");
    assert.deepEqual(opts.collectionLimits, ZERO_OCEANIC_COLLECTION_LIMITS);

    for (const [key, limit] of Object.entries(opts.collectionLimits ?? {})) {
      assert.equal(limit, 0, `collectionLimits.${key} must be 0`);
    }

    const intents = opts.gateway?.intents;
    assert.deepEqual(intents, MINIMAL_DISCORD_INTENTS);
    assert.equal(opts.gateway?.getAllUsers, false);
    assert.ok(Array.isArray(intents));
    assert.ok(!intents.includes(Intents.MESSAGE_CONTENT));
    assert.ok(!intents.includes(Intents.GUILD_MEMBERS));
    assert.ok(!intents.includes(Intents.GUILD_PRESENCES));

    // Verify real oceanic.js Client instantiation applies collectionLimits=0 cleanly.
    const realClient = new Client(opts);
    for (const [key, limit] of Object.entries(realClient.options.collectionLimits)) {
      assert.equal(limit, 0, `real Client.options.collectionLimits.${key} must be 0`);
    }
  });

  it("skips gateway connect and client construction when channels.discord.enabled=false", async () => {
    let factoryCalls = 0;
    const adapter = createDiscordAdapter({
      config: {
        enabled: false,
        allowedUserIds: []
      },
      clientFactory: () => {
        factoryCalls++;
        return createFakeDiscordClient().client;
      }
    });

    assert.equal(adapter.channelId, "discord");
    assert.equal(adapter.enabled, false);
    await adapter.start();
    assert.equal(factoryCalls, 0);
    assert.equal(adapter.getClient(), null);
    assert.equal(adapter.isConnected(), false);

    const res = await adapter.sendNotice({
      severity: "INFO",
      title: "Disabled test",
      body: "Should not send"
    });
    assert.equal(res.remoteRef, "discord:disabled");
    await adapter.stop();
  });

  it("requires at least one allowedUserId when enabled=true", () => {
    assert.throws(
      () =>
        createDiscordAdapter({
          config: {
            enabled: true,
            allowedUserIds: []
          }
        }),
      (err: unknown) => err instanceof ValidationError
    );
  });

  it("enforces allowedUserIds and allowedGuildIds across slash commands and @mentions", async () => {
    const fake = createFakeDiscordClient("bot-1");
    const { logger, warnings } = createRecordingLogger();
    const clock = new TestClock(1_700_000_000_000);
    const receivedCommands: InboundChannelCommand[] = [];

    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        alertChannelId: "chan-alerts",
        allowedUserIds: ["user-alice"],
        allowedGuildIds: ["guild-1"]
      },
      token: "test-token",
      sourceUrl: "https://example.org/narin/source",
      clock,
      logger,
      clientFactory: () => fake.client
    });

    adapter.onCommand(async (cmd) => {
      receivedCommands.push(cmd);
      return `ok:${cmd.command}:${cmd.args.join(",")}`;
    });

    await adapter.start();
    fake.emitReady();
    assert.equal(fake.connectCalls.length, 1);
    assert.equal(adapter.isConnected(), true);

    // 1. Reject unauthorized user on /run
    const unauthReplies: Array<{ readonly content: string; readonly flags?: number }> = [];
    await fake.emitInteraction({
      type: InteractionTypes.APPLICATION_COMMAND,
      guildID: "guild-1",
      user: { id: "user-eve" },
      data: { name: "run", options: { raw: [{ name: "prompt", value: "rm -rf" }] } },
      async reply(opts) {
        unauthReplies.push(opts);
      }
    });
    assert.equal(receivedCommands.length, 0);
    assert.equal(unauthReplies.length, 1);
    assert.equal(unauthReplies[0]?.flags, MessageFlags.EPHEMERAL);

    // 2. Reject allowlisted user in non-allowlisted guild (and DM) on /status
    await fake.emitInteraction({
      type: InteractionTypes.APPLICATION_COMMAND,
      guildID: "guild-other",
      user: { id: "user-alice" },
      data: { name: "status" },
      async reply(opts) {
        unauthReplies.push(opts);
      }
    });
    await fake.emitInteraction({
      type: InteractionTypes.APPLICATION_COMMAND,
      guildID: null,
      user: { id: "user-alice" },
      data: { name: "status" },
      async reply(opts) {
        unauthReplies.push(opts);
      }
    });
    assert.equal(receivedCommands.length, 0);
    assert.equal(unauthReplies.length, 3);

    // 3. Reject unauthorized @mention and non-allowlisted guild @mention
    await fake.emitMessage({
      id: "m-1",
      channelID: "c-1",
      guildID: "guild-1",
      content: "<@bot-1> /status",
      author: { id: "user-eve" },
      mentions: { users: [{ id: "bot-1" }] }
    });
    await fake.emitMessage({
      id: "m-2",
      channelID: "c-1",
      guildID: "guild-other",
      content: "<@bot-1> /approve precedent p-1",
      author: { id: "user-alice" },
      mentions: { users: [{ id: "bot-1" }] }
    });
    assert.equal(receivedCommands.length, 0);
    assert.ok(warnings.length >= 4);

    // 4. Allowlisted user + guild across ALL 7 slash commands
    const slashReplies: string[] = [];
    const commandsToTest: Array<{ name: string; raw?: Array<{ name: string; value: string }> }> = [
      { name: "status" },
      { name: "run", raw: [{ name: "prompt", value: "check health" }] },
      { name: "approve", raw: [{ name: "target", value: "precedent" }, { name: "id", value: "prop-1" }] },
      { name: "resume", raw: [{ name: "task_id", value: "task-1" }] },
      { name: "cancel", raw: [{ name: "task_id", value: "task-2" }] },
      { name: "quota" },
      { name: "about" }
    ];

    for (const item of commandsToTest) {
      await fake.emitInteraction({
        type: InteractionTypes.APPLICATION_COMMAND,
        guildID: "guild-1",
        user: { id: "user-alice" },
        data: { name: item.name, options: item.raw ? { raw: item.raw } : undefined },
        async reply(opts) {
          slashReplies.push(opts.content);
        }
      });
    }

    assert.equal(receivedCommands.length, 7);
    assert.deepEqual(
      receivedCommands.map((c) => c.command),
      ["status", "run", "approve", "resume", "cancel", "quota", "about"]
    );
    assert.deepEqual(receivedCommands[2]?.args, ["precedent", "prop-1"]);
    assert.equal(slashReplies[6], "ok:about:");

    // 5. Authorized @mention routes deterministic command & free-form text
    await fake.emitMessage({
      id: "m-3",
      channelID: "c-1",
      guildID: "guild-1",
      content: "<@!bot-1> /resume task-99",
      author: { id: "user-alice" }
    });
    await fake.emitMessage({
      id: "m-4",
      channelID: "c-1",
      guildID: "guild-1",
      content: "<@bot-1> summarize open incidents",
      author: { id: "user-alice" }
    });
    assert.equal(receivedCommands.length, 9);
    assert.equal(receivedCommands[7]?.command, "resume");
    assert.deepEqual(receivedCommands[7]?.args, ["task-99"]);
    assert.equal(receivedCommands[8]?.command, "run");
    assert.deepEqual(receivedCommands[8]?.args, ["summarize open incidents"]);
    assert.equal(fake.sentMessages.length, 2);
    assert.equal(fake.sentMessages[0]?.replyTo, "m-3");

    await adapter.stop();
    assert.equal(fake.disconnectArgs.length, 1);
    assert.equal(adapter.isConnected(), false);
  });

  it("handles /about returning configured AGPL-3.0 Section 13 sourceUrl when no command handler overrides it", async () => {
    const fake = createFakeDiscordClient("bot-1");
    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        allowedUserIds: ["user-1"]
      },
      token: "test-token",
      sourceUrl: "https://git.example.com/org/narin",
      appVersion: "1.0.0",
      clientFactory: () => fake.client
    });
    await adapter.start();

    const replies: string[] = [];
    await fake.emitInteraction({
      type: InteractionTypes.APPLICATION_COMMAND,
      guildID: "g-1",
      user: { id: "user-1" },
      data: { name: "about" },
      async reply(opts) {
        replies.push(opts.content);
      }
    });

    assert.equal(replies.length, 1);
    assert.ok(replies[0]?.includes("https://git.example.com/org/narin"));
    assert.ok(replies[0]?.includes("AGPL-3.0-or-later"));
    assert.equal(adapter.getAboutText().includes("https://git.example.com/org/narin"), true);
    await adapter.stop();
  });

  it("coalesces SLEEPING_QUOTA INFO alerts via OutboxDispatcher and daemon_meta", async () => {
    const session = setupTempDb();
    const clock = new TestClock(1_700_000_000_000);
    const outbox = createOutboxDispatcher({ session, clock });
    const quotaPool = createQuotaPoolService({ session, clock });

    session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO projects (project_id, name, created_at, updated_at) VALUES ('p1', 'Proj 1', ?, ?)`
      ).run(clock.nowMs(), clock.nowMs());
      tx.prepare(
        `INSERT INTO accounts (account_id, label, provider, profile_ref, status, updated_at)
         VALUES ('acc-1', 'Account 1', 'antigravity', 'p1', 'READY', ?)`
      ).run(clock.nowMs());
      tx.prepare(
        `INSERT INTO tasks (task_id, project_id, source_channel, dedup_fingerprint, status, payload_json, created_at, updated_at)
         VALUES ('t1', 'p1', 'discord', 'fp-1', 'RUNNING', '{}', ?, ?)`
      ).run(clock.nowMs(), clock.nowMs());
      tx.prepare(
        `INSERT INTO executions (exec_id, task_id, account_id, execution_kind, step, idempotency_key, status, started_at)
         VALUES ('e1', 't1', 'acc-1', 'remote_antigravity', 1, 'e1:1', 'RUNNING', ?)`
      ).run(clock.nowMs());
    });

    const exh = quotaPool.recordQuotaExhaustion({
      accountId: "acc-1",
      execId: "e1",
      taskId: "t1",
      retryAfterMs: 30_000,
      opaqueError: false,
      errorCode: "RATE_LIMIT"
    });
    assert.equal(exh.taskEnteredSleep, true);
    assert.equal(exh.emitCoalescedInfo, true);

    const fake = createFakeDiscordClient("bot-1");
    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        alertChannelId: "ops-chan",
        allowedUserIds: ["user-1"]
      },
      token: "test-token",
      session,
      outbox,
      clock,
      clientFactory: () => fake.client
    });
    await adapter.start();

    // First SLEEPING_QUOTA INFO alert sends and ACKs in outbox
    const r1 = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "Task t1 entered SLEEPING_QUOTA",
      task_id: "t1",
      idempotency_key: "quota_sleep:ep-1"
    });
    assert.equal(r1.remoteRef, "discord:ops-chan:msg-1");
    assert.equal(fake.sentMessages.length, 1);

    // Second SLEEPING_QUOTA INFO alert during same sleep episode is coalesced
    const r2 = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "Task t2 entered SLEEPING_QUOTA",
      idempotency_key: "quota_sleep:ep-2"
    });
    assert.equal(r2.remoteRef, "coalesced:SLEEPING_QUOTA");
    assert.equal(fake.sentMessages.length, 1);

    // Clearing SLEEPING_QUOTA queue resets coalescing for the next episode
    session.withWriteTx((tx) => {
      tx.prepare("UPDATE tasks SET status = 'COMPLETED', updated_at = ? WHERE task_id = 't1'").run(clock.nowMs());
    });
    quotaPool.clearQuotaSleepAlertIfEmpty(clock.nowMs());

    const r3 = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "New sleep episode",
      idempotency_key: "quota_sleep:ep-3"
    });
    assert.equal(r3.remoteRef, "discord:ops-chan:msg-2");
    assert.equal(fake.sentMessages.length, 2);

    // Normal CRITICAL notice with Bearer secret gets redacted and ACKed
    const r4 = await adapter.sendNotice({
      severity: "CRITICAL",
      title: "Auth failure",
      body: "Authorization: Bearer super_secret_token_value_12345",
      idempotency_key: "crit:1"
    });
    assert.equal(r4.remoteRef, "discord:ops-chan:msg-3");
    assert.equal(fake.sentMessages[2]?.content.includes("super_secret_token_value_12345"), false);
    assert.equal(outbox.getByIdempotencyKey("crit:1")?.status, "ACKED");

    // Pre-existing PENDING row lost to another racing claim returns discord:in_flight without sending
    session.withWriteTx((wtx) => {
      wtx
        .prepare(
          `INSERT INTO outbox_effects (
             outbox_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
           ) VALUES ('ob-race-1', 't1', 1, 'race:1', 'discord_notice', 'discord:ops-chan', '{}', 'PENDING', ?, ?)`
        )
        .run(clock.nowMs(), clock.nowMs());
    });
    const racingAdapter = createDiscordAdapter({
      config: {
        enabled: true,
        alertChannelId: "ops-chan",
        allowedUserIds: ["user-1"]
      },
      token: "test-token",
      session,
      outbox: {
        ...outbox,
        claimPendingOutbox: () => false
      },
      clock,
      clientFactory: () => fake.client
    });
    await racingAdapter.start();
    const rRace = await racingAdapter.sendNotice({
      severity: "WARN",
      title: "Race test",
      body: "Should not duplicate send",
      idempotency_key: "race:1"
    });
    assert.equal(rRace.remoteRef, "discord:in_flight");
    assert.equal(fake.sentMessages.length, 3);
    await racingAdapter.stop();

    await adapter.stop();
  });

  it("manages adapters in ChannelAdapterRegistry (register, get, broadcastNotice, startAll, stopAll)", async () => {
    const registry = createChannelAdapterRegistry();
    const events: string[] = [];

    const makeMockAdapter = (channelId: "cli" | "http"): ChannelAdapterPort => ({
      channelId,
      async start() {
        events.push(`start:${channelId}`);
      },
      async stop() {
        events.push(`stop:${channelId}`);
      },
      async sendNotice(notice: OutboundChannelNotice) {
        events.push(`notice:${channelId}:${notice.title}`);
        return { remoteRef: `${channelId}:ref-1` };
      },
      onCommand() {}
    });

    const cli = makeMockAdapter("cli");
    const http = makeMockAdapter("http");
    registry.register(cli);
    registry.register(http);

    assert.equal(registry.get("cli"), cli);
    assert.equal(registry.get("discord"), undefined);
    assert.throws(() => registry.register(cli), (err: unknown) => err instanceof ConflictError);

    await registry.startAll();
    const resFiltered = await registry.broadcastNotice(
      { severity: "WARN", title: "Disk 88%", body: "Check disk" },
      ["http"]
    );
    assert.deepEqual(resFiltered, [{ channelId: "http", remoteRef: "http:ref-1" }]);

    const resAll = await registry.broadcastNotice({
      severity: "INFO",
      title: "Boot OK",
      body: "Ready"
    });
    assert.equal(resAll.length, 2);

    await registry.stopAll();
    assert.deepEqual(events, [
      "start:cli",
      "start:http",
      "notice:http:Disk 88%",
      "notice:cli:Boot OK",
      "notice:http:Boot OK",
      "stop:cli",
      "stop:http"
    ]);
  });

  it("defers slash command interactions before slow command execution when defer() is available", async () => {
    const order: string[] = [];
    let interactionListener: ((interaction: Record<string, unknown>) => void) | undefined;
    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        allowedUserIds: ["admin-1"]
      },
      env: { DISCORD_BOT_TOKEN: "test-bot-token" },
      sourceUrl: "https://example.com/narin",
      clientFactory: () =>
        ({
          connect: async () => {},
          disconnect: () => {},
          on(event: string, listener: (arg: unknown) => void) {
            if (event === "interactionCreate") {
              interactionListener = listener as (interaction: Record<string, unknown>) => void;
            }
          },
          rest: {
            channels: {
              createMessage: async () => ({ id: "msg-1" })
            }
          }
        }) as unknown as ReturnType<NonNullable<Parameters<typeof createDiscordAdapter>[0]["clientFactory"]>>
    });

    adapter.onCommand(async () => {
      order.push("command");
      return "done";
    });
    await adapter.start();

    let resolveReply!: () => void;
    const replied = new Promise<void>((resolve) => {
      resolveReply = resolve;
    });
    interactionListener!({
      id: "int-1",
      type: 2,
      guildID: "g-1",
      channelID: "c-1",
      user: { id: "admin-1", bot: false },
      data: { name: "status", options: { raw: [] } },
      defer: async () => {
        order.push("defer");
      },
      reply: async (opts: { content: string }) => {
        order.push(`reply:${opts.content}`);
        resolveReply();
      }
    });

    await replied;
    assert.deepEqual(order, ["defer", "command", "reply:done"]);
    await adapter.stop();
  });

  it("claims and ACKs pre-staged PENDING SLEEPING_QUOTA outbox rows when coalesced", async () => {
    const session = setupTempDb();
    const clock = new TestClock(1_700_000_000_000);
    const outbox = createOutboxDispatcher({ session, clock });
    const fake = createFakeDiscordClient("bot-1");

    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        alertChannelId: "ops-chan",
        allowedUserIds: ["user-1"]
      },
      token: "test-token",
      session,
      outbox,
      clock,
      clientFactory: () => fake.client
    });
    await adapter.start();

    const first = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "First alert",
      idempotency_key: "quota_sleep:pre-1"
    });
    assert.equal(first.remoteRef, "discord:ops-chan:msg-1");

    const staged = outbox.stageNoticeOutbox({
      taskId: null,
      idempotencyKey: "quota_sleep:pre-2",
      effectKind: "discord_notice",
      targetChannel: "discord:alerts",
      payload: {
        severity: "INFO",
        title: "SLEEPING_QUOTA: All accounts in cooldown",
        body: "Second alert"
      },
      nowMs: clock.nowMs()
    });

    const second = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "Second alert",
      idempotency_key: "quota_sleep:pre-2"
    });
    assert.equal(second.remoteRef, "coalesced:SLEEPING_QUOTA");
    assert.equal(fake.sentMessages.length, 1);

    const row = outbox.getById(staged.outboxId);
    assert.equal(row?.status, "ACKED");
    assert.equal(row?.remote_ref, "coalesced:SLEEPING_QUOTA");
    assert.ok(row?.external_ack_at !== null);
    await adapter.stop();
  });

  it("fires fresh SLEEPING_QUOTA alert on Cycle 2 after recovery and disables role/user mentions", async () => {
    const clientOpts = buildOceanicClientOptions({ token: "test-token" });
    assert.deepEqual(clientOpts.allowedMentions, {
      everyone: false,
      roles: false,
      users: false,
      repliedUser: false
    });

    const session = setupTempDb();
    const clock = new TestClock(1_700_000_000_000);
    const fake = createFakeDiscordClient("bot-1");
    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        alertChannelId: "ops-chan",
        allowedUserIds: ["user-1"]
      },
      token: "test-token",
      session,
      clock,
      clientFactory: () => fake.client
    });
    await adapter.start();

    // Cycle 1: quota-pool sets quota_sleep_alert_active = 1 before sendNotice runs.
    session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
         VALUES ('quota_sleep_alert_active', '1', ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = '1', updated_at = excluded.updated_at`
      ).run(clock.nowMs());
    });
    const cycle1 = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "Cycle 1",
      idempotency_key: "quota_sleep:c1"
    });
    assert.equal(cycle1.remoteRef, "discord:ops-chan:msg-1");
    assert.equal(fake.sentMessages.length, 1);

    // Recovery + Cycle 2 sets quota_sleep_alert_active = 1 at a later timestamp before sendNotice.
    clock.advanceBy(60_000);
    session.withWriteTx((tx) => {
      tx.prepare(
        `UPDATE daemon_meta SET meta_value = '1', updated_at = ? WHERE meta_key = 'quota_sleep_alert_active'`
      ).run(clock.nowMs());
    });
    const cycle2 = await adapter.sendNotice({
      severity: "INFO",
      title: "SLEEPING_QUOTA: All accounts in cooldown",
      body: "Cycle 2",
      idempotency_key: "quota_sleep:c2"
    });
    assert.equal(cycle2.remoteRef, "discord:ops-chan:msg-2");
    assert.equal(fake.sentMessages.length, 2);
    await adapter.stop();
  });

  it("does not stage or claim outbox notices when sendNotice is called while Discord client is not started", async () => {
    const session = setupTempDb();
    const clock = new TestClock(1_700_000_000_000);
    const outbox = createOutboxDispatcher({ session, clock });
    const adapter = createDiscordAdapter({
      config: {
        enabled: true,
        alertChannelId: "ops-chan",
        allowedUserIds: ["user-1"]
      },
      token: "test-token",
      session,
      outbox,
      clock
    });

    await assert.rejects(
      () =>
        adapter.sendNotice({
          severity: "INFO",
          title: "Not started",
          body: "Should not claim",
          idempotency_key: "notice:before-start:1"
        }),
      ConfigError
    );
    assert.equal(outbox.getByIdempotencyKey("notice:before-start:1"), undefined);
  });
});
