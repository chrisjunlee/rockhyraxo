import { AsyncLocalStorage } from "node:async_hooks";
import type { DiscordAdapter, DiscordAdapterConfig, DiscordThreadId } from "@chat-adapter/discord";
import { replaceBareMentions } from "@chat-adapter/shared";
import type {
  MessagingCapabilities,
  MessagingInboundMessage,
  MessagingOutbound,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import type {
  Adapter,
  AdapterPostableMessage,
  ChatInstance,
  EmojiValue,
  FormattedContent,
  Logger,
  WebhookOptions,
} from "chat";
import { convertEmojiPlaceholders, stringifyMarkdown } from "chat";
import { boundInboundMarkdown } from "../../../messaging/chat-sdk-surface.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";

/** What Discord supports on both HTTP Interactions and Gateway WebSocket listeners. */
export const DISCORD_MESSAGING_CAPABILITIES: MessagingCapabilities = {
  direct: true,
  groups: true,
  receipt: "reaction",
  messageLinks: true,
  deleteOwnMessage: true,
};

/** Discord caps message content at 2,000 characters. */
export const DISCORD_MESSAGE_LIMIT = 2_000;

/** Discord snowflakes are unsigned decimal integers (up to 20 digits). */
const DISCORD_SNOWFLAKE_RE = /^\d+$/;

/** Keep each Gateway WebSocket listener window alive for 3 minutes before cycling. */
export const DISCORD_GATEWAY_LISTEN_WINDOW_MS = 180_000;

/** Delay before restarting the Gateway listener after an unexpected close or error. */
export const DISCORD_GATEWAY_RECONNECT_DELAY_MS = 5_000;

const THREAD_PREFIX = "discord:";

/** Discord API error codes that retrying cannot fix. */
const DISCORD_PERMANENT_ERROR_CODES = new Set([
  10003, // Unknown Channel
  10008, // Unknown Message
  50001, // Missing Access
  50007, // Cannot send messages to this user
  50013, // Missing Permissions
]);

const DISCORD_PERMANENT_HTTP_STATUSES = new Set([401, 403, 404]);

const DISCORD_UNKNOWN_MESSAGE = 10008;

/** A request Discord would refuse every time, caught before it is sent. */
class DiscordRequestError extends Error {
  override readonly name = "DiscordRequestError";
}

const discordLogger: Logger = {
  child: () => discordLogger,
  debug: () => undefined,
  info: () => undefined,
  warn: (message, bindings) => getLogger().warn(`discord: ${message}`, logBindings(bindings)),
  error: (message, bindings) => getLogger().error(`discord: ${message}`, logBindings(bindings)),
};

function logBindings(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function parseCsvIds(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * The text the adapter sends for a Markdown part: emoji placeholders resolved and each bare
 * `@name` mention widened to `<@id>` form (up to 20 digits), so a split part never overflows.
 */
export function discordPayloads(markdown: string): string[] {
  return [
    replaceBareMentions(
      convertEmojiPlaceholders(markdown, "discord"),
      (_mention, name) => `<@${name.padEnd(20, "0")}>`,
    ),
  ];
}

export const discordOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) => splitMarkdown(body, { limit: DISCORD_MESSAGE_LIMIT, sent: discordPayloads }),
};

export function encodeDiscordThreadId({ guildId, channelId, threadId }: DiscordThreadId): string {
  return threadId
    ? `${THREAD_PREFIX}${guildId}:${channelId}:${threadId}`
    : `${THREAD_PREFIX}${guildId}:${channelId}`;
}

export function decodeDiscordThreadId(threadId: string): DiscordThreadId {
  const parts = threadId.split(":");
  if (parts.length < 3 || parts[0] !== "discord" || !parts[1] || !parts[2]) {
    throw new Error(`Invalid Discord thread ID: ${threadId}`);
  }
  return {
    guildId: parts[1],
    channelId: parts[2],
    ...(parts[3] ? { threadId: parts[3] } : {}),
  };
}

export interface LazyDiscordAdapterConfig extends DiscordAdapterConfig {
  botToken: string;
  publicKey: string;
  applicationId: string;
  /** Connect the Gateway WebSocket listener after initialize (API process only). */
  pollInboundMessages: boolean;
}

interface GatewayMessageMeta {
  memberRoles?: string[];
  authorBot: boolean;
  thread?: { id: string; parent_id: string };
}

/**
 * Discord adapter loaded lazily on first use so unconfigured processes never
 * import `@chat-adapter/discord` or `discord.js`.
 *
 * Inbound HTTP Interactions use Ed25519 signature verification via
 * `handleWebhook`. When `pollInboundMessages === true` (API process only),
 * `initialize()` starts a reconnecting `startGatewayListener` loop; worker and
 * CLI processes stay send-only.
 */
export class LazyDiscordAdapter implements Adapter<DiscordThreadId, unknown> {
  readonly name = "discord";
  private loaded: Promise<DiscordAdapter> | undefined;
  private implementation: DiscordAdapter | undefined;
  private gatewayController: AbortController | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private listening = false;
  private readonly gatewayMeta = new AsyncLocalStorage<GatewayMessageMeta>();

  constructor(readonly config: LazyDiscordAdapterConfig) {}

  get userName() {
    return this.implementation?.userName ?? "discord";
  }

  private load(): Promise<DiscordAdapter> {
    this.loaded ??= (async () => {
      const { DiscordAdapter: BaseDiscordAdapter } = await import("@chat-adapter/discord");
      const gatewayMeta = this.gatewayMeta;

      class RakazoDiscordAdapter extends BaseDiscordAdapter {
        protected override async handleGatewayMessage(
          message: Parameters<DiscordAdapter["handleGatewayMessage"]>[0],
          isMentioned: boolean,
        ): Promise<void> {
          const memberRoles = message.member ? [...message.member.roles.cache.keys()] : undefined;
          const isInThread = message.channel.isThread();
          const parentId =
            isInThread && "parentId" in message.channel ? message.channel.parentId : null;
          const meta: GatewayMessageMeta = {
            ...(memberRoles ? { memberRoles } : {}),
            authorBot: message.author.bot,
            ...(isInThread && parentId
              ? { thread: { id: message.channelId, parent_id: parentId } }
              : {}),
          };
          await gatewayMeta.run(meta, () => super.handleGatewayMessage(message, isMentioned));
        }

        protected override normalizeGatewayInteractionBase(
          interaction: Parameters<DiscordAdapter["normalizeGatewayInteractionBase"]>[0],
        ) {
          const base = super.normalizeGatewayInteractionBase(interaction);
          if (!interaction.inGuild()) return base;
          const rawRoles = interaction.member.roles;
          const roles = Array.isArray(rawRoles) ? rawRoles : [...rawRoles.cache.keys()];
          return {
            ...base,
            member: { roles, user: base.user },
          } as typeof base;
        }
      }

      const adapter = new RakazoDiscordAdapter({
        botToken: this.config.botToken,
        publicKey: this.config.publicKey,
        applicationId: this.config.applicationId,
        logger: this.config.logger ?? discordLogger,
        ...(this.config.apiUrl ? { apiUrl: this.config.apiUrl } : {}),
        ...(this.config.contentFormat ? { contentFormat: this.config.contentFormat } : {}),
        ...(this.config.mentionRoleIds ? { mentionRoleIds: this.config.mentionRoleIds } : {}),
        ...(this.config.respondToChannelIds
          ? { respondToChannelIds: this.config.respondToChannelIds }
          : {}),
        ...(this.config.respondToGlobalMentions !== undefined
          ? { respondToGlobalMentions: this.config.respondToGlobalMentions }
          : {}),
        ...(this.config.userName ? { userName: this.config.userName } : {}),
        ...(this.config.interactionFlags ? { interactionFlags: this.config.interactionFlags } : {}),
        ...(this.config.webhookVerifier ? { webhookVerifier: this.config.webhookVerifier } : {}),
      });
      boundInboundMarkdown(adapter);
      const deleteMessage = adapter.deleteMessage.bind(adapter);
      adapter.deleteMessage = async (threadId, messageId) => {
        if (!DISCORD_SNOWFLAKE_RE.test(messageId)) {
          throw new DiscordRequestError("Invalid Discord message id");
        }
        await deleteMessage(threadId, messageId).catch((error: unknown) => {
          if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) throw error;
        });
      };
      this.implementation = adapter;
      return adapter;
    })().catch((error: unknown) => {
      this.loaded = undefined;
      throw error;
    });
    return this.loaded;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    const adapter = await this.load();
    await adapter.initialize(this.enrichingChat(chat));
    if (this.config.pollInboundMessages && !this.stopped) {
      this.startListening(adapter);
    }
  }

  /** Preserve Gateway member roles, bot flag, and thread parent omitted by the SDK's raw object. */
  private enrichingChat(chat: ChatInstance): ChatInstance {
    const gatewayMeta = this.gatewayMeta;
    const handleIncomingMessage: ChatInstance["handleIncomingMessage"] = (
      adapter,
      threadId,
      message,
    ) => {
      const meta = gatewayMeta.getStore();
      if (meta) {
        const raw = asRecord(message.raw) ?? {};
        const author = asRecord(raw.author) ?? {};
        message.raw = {
          ...raw,
          author: { ...author, bot: meta.authorBot },
          ...(meta.memberRoles
            ? { member: { ...(asRecord(raw.member) ?? {}), roles: meta.memberRoles } }
            : {}),
          ...(meta.thread ? { thread: meta.thread } : {}),
        };
      }
      return chat.handleIncomingMessage(adapter, threadId, message);
    };
    return new Proxy(chat, {
      get: (target, key) => {
        if (key === "handleIncomingMessage") return handleIncomingMessage;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** Stop the Gateway WebSocket listener and prevent reconnects; called on shutdown. */
  async stopPolling(): Promise<void> {
    this.stopped = true;
    this.listening = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.gatewayController?.abort();
    this.gatewayController = undefined;
  }

  private startListening(adapter: DiscordAdapter): void {
    if (this.listening || this.stopped) return;
    this.listening = true;

    const scheduleReconnect = () => {
      if (this.stopped || this.reconnectTimer) return;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        if (!this.stopped) connect();
      }, DISCORD_GATEWAY_RECONNECT_DELAY_MS);
      this.reconnectTimer.unref?.();
    };

    const connect = () => {
      if (this.stopped) return;
      const controller = new AbortController();
      this.gatewayController = controller;
      const tasks: Promise<unknown>[] = [];
      const options: WebhookOptions = {
        waitUntil: (task) => {
          tasks.push(task);
        },
      };
      adapter
        .startGatewayListener(options, DISCORD_GATEWAY_LISTEN_WINDOW_MS, controller.signal)
        .then(async (response) => {
          if (!response.ok) {
            getLogger().warn("discord gateway listener did not start", {
              status: response.status,
            });
            scheduleReconnect();
            return;
          }
          await Promise.allSettled(tasks);
          if (!this.stopped && this.gatewayController === controller) {
            // Normal window rollover: reconnect immediately.
            connect();
          }
        })
        .catch((error: unknown) => {
          if (!this.stopped) {
            getLogger().warn("discord gateway listener failed", { error: String(error) });
            scheduleReconnect();
          }
        });
    };

    connect();
  }

  async handleWebhook(request: Request, options?: WebhookOptions) {
    return (await this.load()).handleWebhook(request, options);
  }
  async postMessage(threadId: string, message: AdapterPostableMessage) {
    return (await this.load()).postMessage(threadId, message);
  }
  async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage) {
    return (await this.load()).editMessage(threadId, messageId, message);
  }
  async deleteMessage(threadId: string, messageId: string) {
    await (await this.load()).deleteMessage(threadId, messageId);
  }
  async addReaction(threadId: string, messageId: string, emoji: EmojiValue | string) {
    await (await this.load()).addReaction(threadId, messageId, emoji);
  }
  async removeReaction(threadId: string, messageId: string, emoji: EmojiValue | string) {
    await (await this.load()).removeReaction(threadId, messageId, emoji);
  }
  async startTyping(threadId: string) {
    await (await this.load()).startTyping(threadId);
  }
  async fetchMessages(threadId: string) {
    return (await this.load()).fetchMessages(threadId);
  }
  async fetchThread(threadId: string) {
    return (await this.load()).fetchThread(threadId);
  }
  async fetchChannelInfo(channelId: string) {
    return (await this.load()).fetchChannelInfo(channelId);
  }
  async openDM(userId: string) {
    return (await this.load()).openDM(userId);
  }
  async disconnect() {
    await this.stopPolling();
  }
  parseMessage(raw: unknown) {
    if (!this.implementation) throw new Error("Discord adapter is not initialized");
    return this.implementation.parseMessage(raw);
  }
  renderFormatted(content: FormattedContent) {
    return this.implementation?.renderFormatted(content) ?? stringifyMarkdown(content);
  }
  encodeThreadId(platformData: DiscordThreadId) {
    return encodeDiscordThreadId(platformData);
  }
  decodeThreadId(threadId: string) {
    return decodeDiscordThreadId(threadId);
  }
  channelIdFromThreadId(threadId: string) {
    const parts = threadId.split(":");
    return parts.slice(0, 3).join(":");
  }
  isDM(threadId: string) {
    return decodeDiscordThreadId(threadId).guildId === "@me";
  }
}

export const discordMessaging = defineMessagingPlatform({
  env: {
    discordBotToken: { name: "DISCORD_BOT_TOKEN", required: true },
    discordPublicKey: { name: "DISCORD_PUBLIC_KEY", required: true },
    discordApplicationId: { name: "DISCORD_APPLICATION_ID", required: true },
    discordAllowedGuildId: { name: "DISCORD_ALLOWED_GUILD_ID" },
    discordOwnerUserIds: { name: "DISCORD_OWNER_USER_IDS" },
    discordSearchRoleIds: { name: "DISCORD_SEARCH_ROLE_IDS" },
    discordMentionChannelIds: { name: "DISCORD_MENTION_CHANNEL_IDS" },
    discordSearchBotId: { name: "DISCORD_SEARCH_BOT_ID" },
    discordOpsBotId: { name: "DISCORD_OPS_BOT_ID" },
  },
  mount(env, options) {
    const respondToChannelIds = parseCsvIds(env.discordMentionChannelIds);
    const adapter = new LazyDiscordAdapter({
      botToken: env.discordBotToken,
      publicKey: env.discordPublicKey,
      applicationId: env.discordApplicationId,
      pollInboundMessages: options.pollInboundMessages ?? false,
      ...(respondToChannelIds.length > 0 ? { respondToChannelIds } : {}),
    });
    return {
      provider: "discord",
      outbound: discordOutbound,
      capabilities: DISCORD_MESSAGING_CAPABILITIES,
      adapter,
      enrichTeamRoom: enrichDiscordTeamRoom,
      isPermanentSendError: (error) => {
        if (error instanceof DiscordRequestError) return true;
        const code = discordErrorCode(error);
        if (code !== undefined && DISCORD_PERMANENT_ERROR_CODES.has(code)) return true;
        const status = discordErrorStatus(error);
        return status !== undefined && DISCORD_PERMANENT_HTTP_STATUSES.has(status);
      },
      getMessageLink: async (threadId, handle) => {
        if (!DISCORD_SNOWFLAKE_RE.test(handle)) return null;
        try {
          const decoded = decodeDiscordThreadId(threadId);
          const channelId = decoded.threadId ?? decoded.channelId;
          return `https://discord.com/channels/${decoded.guildId}/${channelId}/${handle}`;
        } catch {
          return null;
        }
      },
    };
  },
});

/** Pull Discord guild, channel, thread, role, bot, and jump-link fields into team-room metadata. */
export function enrichDiscordTeamRoom(
  raw: unknown,
  base: MessagingInboundMessage,
): Partial<MessagingInboundMessage> {
  const root = asRecord(raw);
  if (!root) return {};
  const enrichment: Partial<MessagingInboundMessage> = {};

  let decoded: DiscordThreadId | undefined;
  try {
    decoded = decodeDiscordThreadId(base.threadId);
  } catch {
    decoded = undefined;
  }

  const rawGuildId = stringField(root, "guild_id");
  const guildId = rawGuildId ?? decoded?.guildId;
  if (guildId && guildId !== "@me") {
    enrichment.workspaceId = guildId;
  }

  const rawChannelId = stringField(root, "channel_id");
  const conversationKey = rawChannelId ?? decoded?.threadId ?? decoded?.channelId;
  if (conversationKey) {
    enrichment.conversationKey = conversationKey;
  }

  const isInteraction = typeof root.token === "string" && asRecord(root.data) !== null;
  const threadRecord = asRecord(root.thread);
  const threadId = stringField(threadRecord ?? {}, "id") ?? decoded?.threadId;
  if (threadId) {
    enrichment.replyThreadId = threadId;
  } else if (base.isDirect) {
    enrichment.replyThreadId = null;
  } else {
    enrichment.replyThreadId = isInteraction ? null : (stringField(root, "id") ?? null);
  }

  const member = asRecord(root.member);
  if (Array.isArray(member?.roles)) {
    enrichment.memberRoleIds = member.roles.filter(
      (role): role is string => typeof role === "string" && role.length > 0,
    );
  }

  const author = asRecord(root.author);
  const memberUser = asRecord(member?.user);
  if (author?.bot === true || memberUser?.bot === true) {
    enrichment.senderIsBot = true;
  }

  const jumpMessageId = isInteraction
    ? stringField(asRecord(root.message) ?? {}, "id")
    : (stringField(root, "id") ?? base.handle);
  if (guildId && conversationKey && jumpMessageId && DISCORD_SNOWFLAKE_RE.test(jumpMessageId)) {
    enrichment.jumpUrl = `https://discord.com/channels/${guildId}/${conversationKey}/${jumpMessageId}`;
  }

  if (!base.isDirect) {
    enrichment.kind = base.mentionsBot ? "mention" : "ambient";
  }

  return enrichment;
}

function discordErrorCode(error: unknown): number | undefined {
  const original = asRecord(error)?.originalError;
  const code = asRecord(original)?.code ?? asRecord(error)?.code;
  return typeof code === "number" ? code : undefined;
}

function discordErrorStatus(error: unknown): number | undefined {
  const original = asRecord(error)?.originalError;
  const status = asRecord(original)?.status ?? asRecord(error)?.status;
  return typeof status === "number" ? status : undefined;
}
