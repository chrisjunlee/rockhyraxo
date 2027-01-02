import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import type { AppEnv } from "../env.js";

export const DEFAULT_DISCORD_OWNER_USER_IDS = ["234911559791542272"] as const;
export const DEFAULT_DISCORD_MENTION_CHANNEL_IDS = ["1585283927436824586"] as const;

export const DISCORD_OWNER_REJECT_REPLY =
  "Only the server owner can create Beads or run owner ops commands.";
export const DISCORD_SEARCH_REJECT_REPLY = "You need the bot-access role to use AI search.";

const OPS_PREFIX_RE = /^(P[0-3]\b|feature\b|bead\b|bug\b)/i;
const LEADING_MENTION_RE = /^(?:<@!?\d+>\s*)+/;

export interface DiscordRouterConfig {
  allowedGuildId?: string;
  ownerUserIds: string[];
  searchRoleIds: string[];
  mentionChannelIds: string[];
  searchBotId?: string;
  opsBotId?: string;
}

export type DiscordRouteDecision =
  | { action: "ignore"; reason: string }
  | { action: "reject"; reply: string; reason: string }
  | {
      action: "route";
      targetBotId: string;
      route: "ops" | "search";
      event: MessagingInboundMessage;
    };

function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export function discordRouterConfigFromEnv(
  env: Pick<
    AppEnv,
    | "discordAllowedGuildId"
    | "discordOwnerUserIds"
    | "discordSearchRoleIds"
    | "discordMentionChannelIds"
    | "discordSearchBotId"
    | "discordOpsBotId"
  >,
): DiscordRouterConfig {
  const ownerOverride = optionalTrimmed(env.discordOwnerUserIds);
  const mentionOverride = optionalTrimmed(env.discordMentionChannelIds);
  return {
    allowedGuildId: optionalTrimmed(env.discordAllowedGuildId),
    ownerUserIds: ownerOverride ? parseCsv(ownerOverride) : [...DEFAULT_DISCORD_OWNER_USER_IDS],
    searchRoleIds: parseCsv(env.discordSearchRoleIds),
    mentionChannelIds: mentionOverride
      ? parseCsv(mentionOverride)
      : [...DEFAULT_DISCORD_MENTION_CHANNEL_IDS],
    searchBotId: optionalTrimmed(env.discordSearchBotId),
    opsBotId: optionalTrimmed(env.discordOpsBotId),
  };
}

/**
 * Deterministic pre-LLM ingress router for dual-bot Discord traffic.
 * Enforces guild isolation, bot-sender loop guard, hard owner allowlist,
 * bot-access role gate, prefix routing, and structured provenance tagging.
 */
export function routeDiscordInbound(
  event: MessagingInboundMessage,
  config: DiscordRouterConfig,
): DiscordRouteDecision {
  if (!event.isDirect && config.allowedGuildId && event.workspaceId !== config.allowedGuildId) {
    return { action: "ignore", reason: "disallowed_guild" };
  }

  if (event.senderIsBot) {
    return { action: "ignore", reason: "bot_sender" };
  }

  const isOwner = config.ownerUserIds.includes(event.from);
  const hasSearchRole =
    isOwner || (event.memberRoleIds ?? []).some((roleId) => config.searchRoleIds.includes(roleId));

  const slashName = event.slashCommand?.name.trim().replace(/^\/+/, "").toLowerCase();
  const isMention = Boolean(event.mentionsBot || event.kind === "mention");
  const inMentionChannel = isInConfiguredChannel(event, config.mentionChannelIds);
  const strippedContent = event.content.replace(LEADING_MENTION_RE, "").trim();

  const isOpsTrigger =
    slashName === "feature" ||
    event.isDirect ||
    (isMention && inMentionChannel && OPS_PREFIX_RE.test(strippedContent));

  if (isOpsTrigger) {
    if (!isOwner) {
      return {
        action: "reject",
        reply: DISCORD_OWNER_REJECT_REPLY,
        reason: "non_owner_ops_attempt",
      };
    }
    if (!config.opsBotId) {
      return { action: "ignore", reason: "ops_bot_unconfigured" };
    }
    return {
      action: "route",
      targetBotId: config.opsBotId,
      route: "ops",
      event: withDiscordProvenance(event),
    };
  }

  const isSearchTrigger = slashName === "search" || (isMention && inMentionChannel);

  if (isSearchTrigger) {
    if (!hasSearchRole) {
      return {
        action: "reject",
        reply: DISCORD_SEARCH_REJECT_REPLY,
        reason: "missing_search_role",
      };
    }
    if (!config.searchBotId) {
      return { action: "ignore", reason: "search_bot_unconfigured" };
    }
    return {
      action: "route",
      targetBotId: config.searchBotId,
      route: "search",
      event: withDiscordProvenance(event),
    };
  }

  return { action: "ignore", reason: "unmatched" };
}

function isInConfiguredChannel(event: MessagingInboundMessage, channelIds: string[]): boolean {
  if (channelIds.length === 0) return false;
  if (event.conversationKey && channelIds.includes(event.conversationKey)) return true;
  const parentChannelId = parentChannelIdFromThreadId(event.threadId);
  return Boolean(parentChannelId && channelIds.includes(parentChannelId));
}

function parentChannelIdFromThreadId(threadId: string): string | undefined {
  const parts = threadId.split(":");
  if (parts.length < 3 || parts[0] !== "discord" || !parts[2]) return undefined;
  return parts[2];
}

function cleanProvenanceValue(value: string): string {
  return value.replace(/[\r\n\]]+/g, " ").trim();
}

function formatDiscordProvenance(event: MessagingInboundMessage): string {
  const fields: string[] = [];
  const guild = event.workspaceId ?? (event.isDirect ? "dm" : undefined);
  if (guild) fields.push(`guild=${cleanProvenanceValue(guild)}`);
  const channel = event.conversationKey ?? event.channelName ?? undefined;
  if (channel) fields.push(`channel=${cleanProvenanceValue(channel)}`);
  fields.push(`message_id=${cleanProvenanceValue(event.handle)}`);
  fields.push(`author_id=${cleanProvenanceValue(event.from)}`);
  if (event.fromLabel?.trim()) fields.push(`author=${cleanProvenanceValue(event.fromLabel)}`);
  if (event.jumpUrl?.trim()) fields.push(`jump_url=${cleanProvenanceValue(event.jumpUrl)}`);
  if (event.slashCommand) {
    const command = event.slashCommand.name.trim().replace(/^\/+/, "");
    fields.push(`command=/${cleanProvenanceValue(command)}`);
    if (event.slashCommand.options && Object.keys(event.slashCommand.options).length > 0) {
      const options = Object.entries(event.slashCommand.options)
        .map(([key, value]) => `${cleanProvenanceValue(key)}=${JSON.stringify(value)}`)
        .join(",");
      fields.push(`options=${options}`);
    }
  }
  return `[discord ${fields.join(" ")}]`;
}

function withDiscordProvenance(event: MessagingInboundMessage): MessagingInboundMessage {
  const provenance = formatDiscordProvenance(event);
  const body = event.content.trim();
  const content = body ? `${provenance}\n${body}` : provenance;
  return {
    ...event,
    workspaceId: event.workspaceId ?? (event.isDirect ? "dm" : "discord"),
    conversationKey: event.conversationKey ?? event.threadId,
    kind: event.isDirect || event.slashCommand ? "mention" : (event.kind ?? "mention"),
    content,
  };
}
