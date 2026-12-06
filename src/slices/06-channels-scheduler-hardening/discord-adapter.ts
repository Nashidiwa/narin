import { Client, Intents, InteractionTypes, MessageFlags, type ClientOptions } from "oceanic.js";
import { z } from "zod/v4";
import {
  ConfigError,
  ConflictError,
  DEFAULT_SOURCE_URL,
  OutboxEffectKind,
  SystemClock,
  ValidationError,
  redactSecrets,
  type ChannelAdapterPort,
  type ChannelAdapterRegistry,
  type Clock,
  type DbSession,
  type InboundChannelCommand,
  type Logger,
  type OutboundChannelNotice
} from "../../shared/index.ts";
import type { OutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import {
  DETERMINISTIC_COMMAND_NAMES,
  parseDeterministicCommand,
  type DeterministicCommandName
} from "../04-llm-gateway-and-council/index.ts";
import { QUOTA_SLEEP_ALERT_META_KEY } from "../05-mcp-hub-and-quota-pool/index.ts";

const DEFAULT_APP_VERSION = "1.0.0";
const DEFAULT_TOKEN_ENV_VAR = "DISCORD_BOT_TOKEN";
const DISCORD_MAX_MESSAGE_CHARS = 2000;
const DISCORD_QUOTA_ALERT_COALESCED_KEY = "discord_quota_sleep_alert_sent";

const DISCORD_COMMAND_SET = new Set<string>(DETERMINISTIC_COMMAND_NAMES);

export const ZERO_OCEANIC_COLLECTION_LIMITS = {
  auditLogEntries: 0,
  autoModerationRules: 0,
  channels: 0,
  emojis: 0,
  groupChannels: 0,
  guilds: 0,
  guildThreads: 0,
  integrations: 0,
  invites: 0,
  members: 0,
  messages: 0,
  privateChannels: 0,
  roles: 0,
  scheduledEvents: 0,
  soundboardSounds: 0,
  stageInstances: 0,
  stickers: 0,
  unavailableGuilds: 0,
  users: 0,
  voiceMembers: 0,
  voiceStates: 0
} as const;

export const MINIMAL_DISCORD_INTENTS = [
  Intents.GUILDS,
  Intents.GUILD_MESSAGES,
  Intents.DIRECT_MESSAGES
] as const;

export const DiscordAdapterConfigSchema = z.object({
  enabled: z.boolean().default(true),
  tokenEnvVar: z.string().min(1).default(DEFAULT_TOKEN_ENV_VAR),
  alertChannelId: z.string().min(1).optional(),
  allowedUserIds: z.array(z.string().min(1)).default([]),
  allowedGuildIds: z.array(z.string().min(1)).default([])
});

export type DiscordAdapterConfig = z.input<typeof DiscordAdapterConfigSchema>;

const SourceUrlSchema = z.url({ protocol: /^https?$/ });

export type DiscordRawOptionLike = {
  readonly name: string;
  readonly type?: number;
  readonly value?: string | number | boolean;
  readonly options?: readonly DiscordRawOptionLike[];
};

export type DiscordCommandInteractionLike = {
  readonly id?: string;
  readonly type: number;
  readonly guildID?: string | null;
  readonly channelID?: string;
  readonly user: { readonly id: string; readonly bot?: boolean };
  readonly data: {
    readonly name: string;
    readonly options?: {
      readonly raw?: readonly DiscordRawOptionLike[];
    };
  };
  isChatInputCommand?: () => boolean;
  defer?: (flags?: number) => Promise<unknown>;
  reply(options: { readonly content: string; readonly flags?: number }): Promise<unknown>;
};

export type DiscordMessageLike = {
  readonly id: string;
  readonly channelID: string;
  readonly guildID: string | null;
  readonly content: string;
  readonly author: { readonly id: string; readonly bot?: boolean };
  readonly mentions?: {
    readonly users?: ReadonlyArray<{ readonly id: string }>;
  };
};

export type DiscordClientLike = {
  readonly options?: ClientOptions;
  readonly ready?: boolean;
  readonly user?: { readonly id: string };
  connect(): Promise<void>;
  disconnect(reconnect?: boolean): void;
  on(event: "ready", listener: () => void): unknown;
  on(event: "error", listener: (err: unknown) => void): unknown;
  on(event: "interactionCreate", listener: (interaction: DiscordCommandInteractionLike) => void): unknown;
  on(event: "messageCreate", listener: (message: DiscordMessageLike) => void): unknown;
  readonly rest: {
    readonly channels: {
      createMessage(
        channelID: string,
        options: {
          readonly content: string;
          readonly messageReference?: { readonly messageID: string };
        }
      ): Promise<{ readonly id: string }>;
    };
  };
};

export type OceanicClientFactory = (clientOptions: ClientOptions) => DiscordClientLike;

export type BuildOceanicClientOptionsInput = {
  readonly token: string;
  readonly intents?: NonNullable<ClientOptions["gateway"]>["intents"];
  readonly autoReconnect?: boolean;
};

export type DiscordAdapterOptions = {
  readonly config: DiscordAdapterConfig;
  readonly token?: string;
  readonly env?: Record<string, string | undefined>;
  readonly sourceUrl?: string;
  readonly appVersion?: string;
  readonly defaultProjectId?: string;
  readonly session?: DbSession;
  readonly outbox?: Pick<
    OutboxDispatcher,
    "stageNoticeOutbox" | "claimPendingOutbox" | "recordAck" | "getByIdempotencyKey"
  >;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly clientFactory?: OceanicClientFactory;
};

export interface DiscordAdapter extends ChannelAdapterPort {
  readonly channelId: "discord";
  readonly enabled: boolean;
  getClient(): DiscordClientLike | null;
  isConnected(): boolean;
  getAboutText(): string;
  resetSleepingQuotaAlert(): void;
}

function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const summary = res.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`${label}: ${summary}`, {
      details: { issues: res.error.issues }
    });
  }
  return res.data;
}

/**
 * Builds cache-trimmed oceanic.js ClientOptions with zeroed collectionLimits across
 * all entity caches and minimal non-privileged Gateway Intents.
 */
export function buildOceanicClientOptions(input: BuildOceanicClientOptionsInput): ClientOptions {
  if (typeof input.token !== "string" || input.token.trim().length === 0) {
    throw new ConfigError("Discord bot token must be a non-empty string");
  }
  const trimmedToken = input.token.trim();
  const auth = trimmedToken.startsWith("Bot ") ? trimmedToken : `Bot ${trimmedToken}`;

  return {
    auth,
    disableCache: "no-warning",
    allowedMentions: {
      everyone: false,
      roles: false,
      users: false,
      repliedUser: false
    },
    collectionLimits: { ...ZERO_OCEANIC_COLLECTION_LIMITS },
    gateway: {
      intents: input.intents ?? [...MINIMAL_DISCORD_INTENTS],
      getAllUsers: false,
      autoReconnect: input.autoReconnect ?? true
    }
  };
}

function defaultOceanicClientFactory(clientOptions: ClientOptions): DiscordClientLike {
  return new Client(clientOptions) as unknown as DiscordClientLike;
}

function truncateDiscordText(text: string): string {
  const redacted = redactSecrets(text);
  if (redacted.length <= DISCORD_MAX_MESSAGE_CHARS) {
    return redacted;
  }
  const suffix = "\n...[truncated]";
  return `${redacted.slice(0, DISCORD_MAX_MESSAGE_CHARS - suffix.length)}${suffix}`;
}

function formatOutboundNotice(notice: OutboundChannelNotice): string {
  const lines = [`[${notice.severity}] ${notice.title}`, notice.body];
  if (notice.task_id) {
    lines.push(`task_id: ${notice.task_id}`);
  }
  if (notice.evidence_path) {
    lines.push(`evidence: ${notice.evidence_path}`);
  }
  return truncateDiscordText(lines.join("\n"));
}

function formatAboutText(appVersion: string, sourceUrl: string): string {
  return `narin v${appVersion} (AGPL-3.0-or-later) Corresponding Source: ${sourceUrl}`;
}

function flattenInteractionOptions(options: readonly DiscordRawOptionLike[] | undefined): string[] {
  if (!options || options.length === 0) {
    return [];
  }
  const args: string[] = [];
  for (const opt of options) {
    if (Array.isArray(opt.options) && opt.options.length > 0) {
      if (opt.name.trim().length > 0) {
        args.push(opt.name.trim());
      }
      args.push(...flattenInteractionOptions(opt.options));
    } else if (opt.value !== undefined) {
      const str = String(opt.value).trim();
      if (str.length > 0) {
        if (opt.name === "args" || opt.name === "input") {
          args.push(...str.split(/\s+/));
        } else {
          args.push(str);
        }
      }
    }
  }
  return args;
}

function isSleepingQuotaInfoNotice(notice: OutboundChannelNotice): boolean {
  if (notice.severity !== "INFO") {
    return false;
  }
  if (notice.idempotency_key?.startsWith("quota_sleep:")) {
    return true;
  }
  const combined = `${notice.title}\n${notice.body}`;
  return (
    combined.includes("SLEEPING_QUOTA") ||
    combined.includes("ALL_ACCOUNTS_IN_COOLDOWN") ||
    combined.toLowerCase().includes("quota exhausted")
  );
}

function readDaemonMetaEntry(
  session: DbSession,
  key: string
): { readonly value: string; readonly updatedAt: number } | undefined {
  return session.withReadTx((tx) => {
    const row = tx.prepare("SELECT meta_value, updated_at FROM daemon_meta WHERE meta_key = ?").get(key);
    if (typeof row?.["meta_value"] !== "string" || typeof row?.["updated_at"] !== "number") {
      return undefined;
    }
    return {
      value: row["meta_value"],
      updatedAt: row["updated_at"]
    };
  });
}

function readDaemonMetaValue(session: DbSession, key: string): string | undefined {
  return readDaemonMetaEntry(session, key)?.value;
}

function writeDaemonMetaValue(session: DbSession, key: string, value: string, nowMs: number): void {
  session.withWriteTx((tx) => {
    tx.prepare(
      `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(meta_key) DO UPDATE SET
         meta_value = excluded.meta_value,
         updated_at = excluded.updated_at`
    ).run(key, value, nowMs);
  });
}

function tryGetBotUserId(client: DiscordClientLike | null): string | null {
  if (!client) {
    return null;
  }
  try {
    return client.user?.id ?? null;
  } catch {
    return null;
  }
}

function stripBotMention(content: string, botUserId: string | null): { readonly mentioned: boolean; readonly text: string } {
  const trimmed = content.trim();
  if (botUserId !== null) {
    const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentionRe = new RegExp(`<@!?${escaped}>`, "g");
    const hasTag = mentionRe.test(trimmed);
    if (hasTag) {
      return {
        mentioned: true,
        text: trimmed.replace(new RegExp(`<@!?${escaped}>`, "g"), "").trim()
      };
    }
    return { mentioned: false, text: trimmed };
  }
  return { mentioned: false, text: trimmed };
}

/**
 * Creates a ChannelAdapterRegistry managing lifecycle and notice broadcasts across adapters.
 */
export function createChannelAdapterRegistry(): ChannelAdapterRegistry {
  const adapters = new Map<ChannelAdapterPort["channelId"], ChannelAdapterPort>();

  return {
    register(adapter: ChannelAdapterPort): void {
      if (adapters.has(adapter.channelId)) {
        throw new ConflictError(`Channel adapter "${adapter.channelId}" is already registered`);
      }
      adapters.set(adapter.channelId, adapter);
    },

    get(channelId: ChannelAdapterPort["channelId"]): ChannelAdapterPort | undefined {
      return adapters.get(channelId);
    },

    async broadcastNotice(
      notice: OutboundChannelNotice,
      channels?: readonly ChannelAdapterPort["channelId"][]
    ): Promise<readonly { readonly channelId: ChannelAdapterPort["channelId"]; readonly remoteRef: string }[]> {
      const targetIds = channels ? [...new Set(channels)] : [...adapters.keys()];
      const results: { readonly channelId: ChannelAdapterPort["channelId"]; readonly remoteRef: string }[] = [];

      for (const channelId of targetIds) {
        const adapter = adapters.get(channelId);
        if (!adapter) {
          continue;
        }
        const res = await adapter.sendNotice(notice);
        results.push({ channelId: adapter.channelId, remoteRef: res.remoteRef });
      }
      return results;
    },

    async startAll(): Promise<void> {
      for (const adapter of adapters.values()) {
        await adapter.start();
      }
    },

    async stopAll(): Promise<void> {
      let firstErr: unknown = null;
      for (const adapter of adapters.values()) {
        try {
          await adapter.stop();
        } catch (err) {
          firstErr ??= err;
        }
      }
      if (firstErr !== null) {
        throw firstErr;
      }
    }
  };
}

/**
 * Creates a cache-trimmed Discord ChannelAdapterPort using oceanic.js (collectionLimits = 0),
 * strict user/guild allowlist enforcement, SLEEPING_QUOTA alert coalescing, and /about support.
 */
export function createDiscordAdapter(options: DiscordAdapterOptions): DiscordAdapter {
  const config = parseOrThrow(DiscordAdapterConfigSchema, options.config, "Invalid DiscordAdapterConfig");
  const sourceUrl = parseOrThrow(
    SourceUrlSchema,
    options.sourceUrl ?? DEFAULT_SOURCE_URL,
    "Invalid sourceUrl"
  );
  const appVersion = options.appVersion ?? DEFAULT_APP_VERSION;
  const clock = options.clock ?? new SystemClock();
  const env = options.env ?? process.env;
  const clientFactory = options.clientFactory ?? defaultOceanicClientFactory;
  const { session, outbox, logger, defaultProjectId } = options;

  if (config.enabled && config.allowedUserIds.length === 0) {
    throw new ValidationError(
      "channels.discord.allowedUserIds must contain at least one Discord user ID when discord is enabled"
    );
  }

  const allowedUserSet = new Set(config.allowedUserIds);
  const allowedGuildSet = new Set(config.allowedGuildIds);

  let client: DiscordClientLike | null = null;
  let connected = false;
  let commandHandler: ((cmd: InboundChannelCommand) => Promise<string>) | null = null;
  let sleepingQuotaCoalescedMem = false;

  const isAuthorized = (userId: string, guildId: string | null | undefined, isBot?: boolean): boolean => {
    if (isBot === true) {
      return false;
    }
    if (!allowedUserSet.has(userId)) {
      return false;
    }
    if (allowedGuildSet.size > 0) {
      if (typeof guildId !== "string" || !allowedGuildSet.has(guildId)) {
        return false;
      }
    }
    return true;
  };

  const dispatchCommand = async (cmd: InboundChannelCommand): Promise<string> => {
    if (commandHandler !== null) {
      return commandHandler(cmd);
    }
    if (cmd.command === "about") {
      return formatAboutText(appVersion, sourceUrl);
    }
    return `Command /${cmd.command} received, but no command handler is attached.`;
  };

  const handleInteractionCreate = async (interaction: DiscordCommandInteractionLike): Promise<void> => {
    const isSlash =
      typeof interaction.isChatInputCommand === "function"
        ? interaction.isChatInputCommand()
        : interaction.type === InteractionTypes.APPLICATION_COMMAND;
    if (!isSlash) {
      return;
    }

    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildID ?? null;
    if (!isAuthorized(userId, guildId, interaction.user?.bot)) {
      logger?.warn("Rejected unauthorized Discord slash command", {
        userId,
        guildId,
        command: interaction.data?.name
      });
      await interaction.reply({
        content: "Unauthorized.",
        flags: MessageFlags.EPHEMERAL
      });
      return;
    }

    const rawCmd = interaction.data?.name?.trim().toLowerCase() ?? "";
    if (!DISCORD_COMMAND_SET.has(rawCmd)) {
      await interaction.reply({
        content: `Unsupported command: /${rawCmd}`,
        flags: MessageFlags.EPHEMERAL
      });
      return;
    }

    const cmd: InboundChannelCommand = {
      channel: "discord",
      sender_id: userId,
      command: rawCmd as DeterministicCommandName,
      args: flattenInteractionOptions(interaction.data.options?.raw),
      ...(defaultProjectId !== undefined ? { project_id: defaultProjectId } : {}),
      received_at_ms: clock.nowMs()
    };

    try {
      if (typeof interaction.defer === "function") {
        await interaction.defer();
      }
      const replyText = await dispatchCommand(cmd);
      await interaction.reply({ content: truncateDiscordText(replyText) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger?.warn("Discord slash command handler failed", {
        command: cmd.command,
        userId,
        error: message
      });
      await interaction.reply({
        content: truncateDiscordText(`Error: ${message}`),
        flags: MessageFlags.EPHEMERAL
      });
    }
  };

  const handleMessageCreate = async (message: DiscordMessageLike): Promise<void> => {
    const userId = message.author?.id ?? "";
    if (message.author?.bot === true) {
      return;
    }

    const botUserId = tryGetBotUserId(client);
    const mentionList = message.mentions?.users ?? [];
    const mentionedInList = botUserId !== null && mentionList.some((u) => u.id === botUserId);
    const stripped = stripBotMention(message.content ?? "", botUserId);
    const isDm = message.guildID === null || message.guildID === undefined;
    const isMention = isDm || mentionedInList || stripped.mentioned;

    if (!isMention) {
      return;
    }

    if (!isAuthorized(userId, message.guildID, message.author?.bot)) {
      logger?.warn("Rejected unauthorized Discord @mention event", {
        userId,
        guildId: message.guildID,
        channelID: message.channelID
      });
      return;
    }

    const cleanedText = stripped.text;
    if (cleanedText.length === 0) {
      return;
    }

    const parsed = parseDeterministicCommand(cleanedText);
    const cmd: InboundChannelCommand = parsed
      ? {
          channel: "discord",
          sender_id: userId,
          command: parsed.command,
          args: parsed.args,
          ...(defaultProjectId !== undefined ? { project_id: defaultProjectId } : {}),
          received_at_ms: clock.nowMs()
        }
      : {
          channel: "discord",
          sender_id: userId,
          command: "run",
          args: [cleanedText],
          ...(defaultProjectId !== undefined ? { project_id: defaultProjectId } : {}),
          received_at_ms: clock.nowMs()
        };

    try {
      const replyText = await dispatchCommand(cmd);
      if (client) {
        await client.rest.channels.createMessage(message.channelID, {
          content: truncateDiscordText(replyText),
          messageReference: { messageID: message.id }
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger?.warn("Discord @mention handler failed", {
        command: cmd.command,
        userId,
        error: errMsg
      });
      if (client) {
        await client.rest.channels.createMessage(message.channelID, {
          content: truncateDiscordText(`Error: ${errMsg}`),
          messageReference: { messageID: message.id }
        });
      }
    }
  };

  return {
    channelId: "discord",
    enabled: config.enabled,

    getClient(): DiscordClientLike | null {
      return client;
    },

    isConnected(): boolean {
      return connected;
    },

    getAboutText(): string {
      return formatAboutText(appVersion, sourceUrl);
    },

    resetSleepingQuotaAlert(): void {
      sleepingQuotaCoalescedMem = false;
      if (session) {
        writeDaemonMetaValue(session, DISCORD_QUOTA_ALERT_COALESCED_KEY, "0", clock.nowMs());
      }
    },

    onCommand(handler: (cmd: InboundChannelCommand) => Promise<string>): void {
      commandHandler = handler;
    },

    async start(): Promise<void> {
      if (!config.enabled) {
        logger?.info("Discord adapter disabled via channels.discord.enabled=false; skipping gateway connect");
        return;
      }

      if (client !== null && connected) {
        return;
      }

      const token = options.token ?? env[config.tokenEnvVar];
      if (typeof token !== "string" || token.trim().length === 0) {
        throw new ConfigError(
          `Discord bot token is missing (env var "${config.tokenEnvVar}") while channels.discord.enabled=true`
        );
      }

      const clientOptions = buildOceanicClientOptions({ token });
      const instance = clientFactory(clientOptions);
      client = instance;

      instance.on("ready", () => {
        connected = true;
        logger?.info("Discord gateway ready", {
          botUserId: tryGetBotUserId(instance)
        });
      });

      instance.on("error", (err: unknown) => {
        logger?.warn("Discord client error", {
          error: err instanceof Error ? err.message : String(err)
        });
      });

      instance.on("interactionCreate", (interaction) => {
        void handleInteractionCreate(interaction).catch((err: unknown) => {
          logger?.warn("Unhandled Discord interactionCreate error", {
            error: err instanceof Error ? err.message : String(err)
          });
        });
      });

      instance.on("messageCreate", (message) => {
        void handleMessageCreate(message).catch((err: unknown) => {
          logger?.warn("Unhandled Discord messageCreate error", {
            error: err instanceof Error ? err.message : String(err)
          });
        });
      });

      await instance.connect();
      connected = true;
    },

    async stop(): Promise<void> {
      if (client === null) {
        connected = false;
        return;
      }
      try {
        client.disconnect(false);
      } finally {
        connected = false;
        client = null;
      }
    },

    async sendNotice(notice: OutboundChannelNotice): Promise<{ readonly remoteRef: string }> {
      if (!config.enabled) {
        return { remoteRef: "discord:disabled" };
      }

      const nowMs = clock.nowMs();
      const isQuotaAlert = isSleepingQuotaInfoNotice(notice);

      if (isQuotaAlert) {
        let isCoalesced = false;
        if (session) {
          const activeEntry = readDaemonMetaEntry(session, QUOTA_SLEEP_ALERT_META_KEY);
          if (activeEntry?.value === "0") {
            sleepingQuotaCoalescedMem = false;
            writeDaemonMetaValue(session, DISCORD_QUOTA_ALERT_COALESCED_KEY, "0", nowMs);
          } else {
            const alreadySent = readDaemonMetaValue(session, DISCORD_QUOTA_ALERT_COALESCED_KEY);
            if (activeEntry?.value === "1") {
              const currentEpisode = `episode:${activeEntry.updatedAt}`;
              isCoalesced = alreadySent === currentEpisode;
            } else {
              isCoalesced = alreadySent === "1" || sleepingQuotaCoalescedMem;
            }
          }
        } else {
          isCoalesced = sleepingQuotaCoalescedMem;
        }

        if (isCoalesced) {
          if (outbox && notice.idempotency_key) {
            const existing = outbox.getByIdempotencyKey(notice.idempotency_key);
            if (existing?.status === "PENDING") {
              const claimed = outbox.claimPendingOutbox(
                existing.outbox_id,
                OutboxEffectKind.DISCORD_NOTICE,
                undefined,
                nowMs
              );
              if (claimed) {
                outbox.recordAck({
                  idempotencyKey: notice.idempotency_key,
                  remoteRef: "coalesced:SLEEPING_QUOTA",
                  nowMs
                });
              }
            }
          }
          return { remoteRef: "coalesced:SLEEPING_QUOTA" };
        }
      }

      const targetChannelId = notice.channel_id ?? config.alertChannelId;
      if (!targetChannelId) {
        throw new ValidationError("Discord sendNotice requires notice.channel_id or channels.discord.alertChannelId");
      }

      if (outbox && notice.idempotency_key) {
        const existing = outbox.getByIdempotencyKey(notice.idempotency_key);
        if (existing?.status === "ACKED" && existing.remote_ref) {
          return { remoteRef: existing.remote_ref };
        }
        let outboxId = existing?.outbox_id;
        if (!outboxId) {
          const staged = outbox.stageNoticeOutbox({
            taskId: notice.task_id ?? null,
            idempotencyKey: notice.idempotency_key,
            effectKind: OutboxEffectKind.DISCORD_NOTICE,
            targetChannel: `discord:${targetChannelId}`,
            payload: {
              severity: notice.severity,
              title: notice.title,
              body: notice.body
            },
            nowMs
          });
          outboxId = staged.outboxId;
        }
        if (existing === undefined || existing.status === "PENDING") {
          const claimed = outbox.claimPendingOutbox(outboxId, OutboxEffectKind.DISCORD_NOTICE, undefined, nowMs);
          if (!claimed) {
            return {
              remoteRef: "discord:in_flight"
            };
          }
        }
      }

      if (!client) {
        throw new ConfigError("Discord client is not started; cannot send notice");
      }

      const sent = await client.rest.channels.createMessage(targetChannelId, {
        content: formatOutboundNotice(notice)
      });
      const remoteRef = `discord:${targetChannelId}:${sent.id}`;

      if (outbox && notice.idempotency_key) {
        outbox.recordAck({
          idempotencyKey: notice.idempotency_key,
          remoteRef,
          nowMs: clock.nowMs()
        });
      }

      if (isQuotaAlert) {
        sleepingQuotaCoalescedMem = true;
        if (session) {
          const activeEntry = readDaemonMetaEntry(session, QUOTA_SLEEP_ALERT_META_KEY);
          const episodeMarker =
            activeEntry?.value === "1" ? `episode:${activeEntry.updatedAt}` : "1";
          writeDaemonMetaValue(session, DISCORD_QUOTA_ALERT_COALESCED_KEY, episodeMarker, clock.nowMs());
        }
      }

      return { remoteRef };
    }
  };
}
