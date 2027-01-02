import type { MessagingInboundEvent, MessagingInboundMessage } from "@rakazo/adapter-kit";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscordRouterConfig } from "./discord-router.js";
import {
  DEFAULT_DISCORD_MENTION_CHANNEL_IDS,
  DEFAULT_DISCORD_OWNER_USER_IDS,
  DISCORD_OWNER_REJECT_REPLY,
  DISCORD_SEARCH_REJECT_REPLY,
  discordRouterConfigFromEnv,
  routeDiscordInbound,
} from "./discord-router.js";
import { startMessagingRuntime } from "./messaging-runtime.js";

const mockTeamChatInbound = vi.hoisted(() =>
  vi.fn(async (_bridge: { providerId: string }, _event: MessagingInboundMessage) => undefined),
);
const mockDirectInbound = vi.hoisted(() =>
  Object.assign(
    vi.fn(async () => undefined),
    {
      prepareHandOff: vi.fn(async () => undefined),
      handOffPending: vi.fn(async () => undefined),
    },
  ),
);

vi.mock("./team-chat-inbound.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTeamChatInboundHandler: () => mockTeamChatInbound,
}));

vi.mock("./messaging-inbound.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createMessagingInboundHandler: () => mockDirectInbound,
}));

const GUILD_ID = "111111111111111111";
const OTHER_GUILD_ID = "999999999999999999";
const BRAINSTORM_CHANNEL_ID = "1585283927436824586";
const GENERAL_CHANNEL_ID = "222222222222222222";
const OWNER_ID = "234911559791542272";
const FRIEND_ID = "333333333333333333";
const SEARCH_ROLE_ID = "444444444444444444";
const OPS_BOT_ID = "bot-ops";
const SEARCH_BOT_ID = "bot-search";

const baseConfig: DiscordRouterConfig = {
  allowedGuildId: GUILD_ID,
  ownerUserIds: [OWNER_ID],
  searchRoleIds: [SEARCH_ROLE_ID],
  mentionChannelIds: [BRAINSTORM_CHANNEL_ID],
  opsBotId: OPS_BOT_ID,
  searchBotId: SEARCH_BOT_ID,
};

function makeEvent(overrides: Partial<MessagingInboundMessage> = {}): MessagingInboundMessage {
  const isDirect = overrides.isDirect ?? false;
  const channelId = overrides.conversationKey ?? BRAINSTORM_CHANNEL_ID;
  const workspaceId = overrides.workspaceId ?? (isDirect ? undefined : GUILD_ID);
  return {
    type: "message",
    provider: "discord",
    handle: "555555555555555555",
    threadId: isDirect ? `discord:@me:${channelId}` : `discord:${workspaceId}:${channelId}`,
    isDirect,
    from: OWNER_ID,
    fromLabel: "Christopher",
    channelName: isDirect ? null : "brainstorm",
    participants: [],
    content: "hello",
    mediaUrl: null,
    workspaceId,
    conversationKey: channelId,
    jumpUrl: isDirect
      ? undefined
      : `https://discord.com/channels/${workspaceId}/${channelId}/555555555555555555`,
    ...overrides,
  };
}

describe("discordRouterConfigFromEnv", () => {
  it("applies defaults when owner and mention channel env vars are unset", () => {
    const config = discordRouterConfigFromEnv({
      discordAllowedGuildId: ` ${GUILD_ID} `,
      discordOwnerUserIds: undefined,
      discordSearchRoleIds: ` ${SEARCH_ROLE_ID}, 777 `,
      discordMentionChannelIds: undefined,
      discordSearchBotId: ` ${SEARCH_BOT_ID} `,
      discordOpsBotId: ` ${OPS_BOT_ID} `,
    });

    expect(config).toEqual({
      allowedGuildId: GUILD_ID,
      ownerUserIds: [...DEFAULT_DISCORD_OWNER_USER_IDS],
      searchRoleIds: [SEARCH_ROLE_ID, "777"],
      mentionChannelIds: [...DEFAULT_DISCORD_MENTION_CHANNEL_IDS],
      searchBotId: SEARCH_BOT_ID,
      opsBotId: OPS_BOT_ID,
    });
  });

  it("overrides defaults when explicit CSV values are supplied", () => {
    const config = discordRouterConfigFromEnv({
      discordOwnerUserIds: "100, 200",
      discordMentionChannelIds: "300,400",
    });

    expect(config.ownerUserIds).toEqual(["100", "200"]);
    expect(config.mentionChannelIds).toEqual(["300", "400"]);
  });
});

describe("routeDiscordInbound", () => {
  it("ignores messages from disallowed guilds and allows the configured guild", () => {
    expect(routeDiscordInbound(makeEvent({ workspaceId: OTHER_GUILD_ID }), baseConfig)).toEqual({
      action: "ignore",
      reason: "disallowed_guild",
    });

    const allowed = routeDiscordInbound(
      makeEvent({ workspaceId: GUILD_ID, mentionsBot: true, content: "<@123> status?" }),
      baseConfig,
    );
    expect(allowed.action).toBe("route");
    if (allowed.action === "route") {
      expect(allowed.targetBotId).toBe(SEARCH_BOT_ID);
    }
  });

  it("ignores messages sent by bots", () => {
    expect(
      routeDiscordInbound(
        makeEvent({ senderIsBot: true, mentionsBot: true, content: "P0 loop" }),
        baseConfig,
      ),
    ).toEqual({ action: "ignore", reason: "bot_sender" });
  });

  it("routes owner /feature, owner DM, and owner ops @bot prefixes to opsBotId with provenance", () => {
    const slashDecision = routeDiscordInbound(
      makeEvent({
        conversationKey: GENERAL_CHANNEL_ID,
        slashCommand: { name: "/FEATURE", text: "add nightly backup" },
        content: "/FEATURE add nightly backup",
      }),
      baseConfig,
    );
    expect(slashDecision.action).toBe("route");
    if (slashDecision.action === "route") {
      expect(slashDecision.targetBotId).toBe(OPS_BOT_ID);
      expect(slashDecision.route).toBe("ops");
      expect(slashDecision.event.kind).toBe("mention");
      expect(slashDecision.event.content).toContain(`[discord guild=${GUILD_ID}`);
      expect(slashDecision.event.content).toContain(`channel=${GENERAL_CHANNEL_ID}`);
      expect(slashDecision.event.content).toContain("message_id=555555555555555555");
      expect(slashDecision.event.content).toContain(`author_id=${OWNER_ID}`);
      expect(slashDecision.event.content).toContain("author=Christopher");
      expect(slashDecision.event.content).toContain("command=/FEATURE");
      expect(slashDecision.event.content).toContain("jump_url=https://discord.com/channels/");
    }

    const dmDecision = routeDiscordInbound(
      makeEvent({ isDirect: true, content: "check queue" }),
      baseConfig,
    );
    expect(dmDecision.action).toBe("route");
    if (dmDecision.action === "route") {
      expect(dmDecision.targetBotId).toBe(OPS_BOT_ID);
      expect(dmDecision.event.kind).toBe("mention");
      expect(dmDecision.event.workspaceId).toBe("dm");
      expect(dmDecision.event.content).toContain("[discord guild=dm");
    }

    for (const prefix of ["P0", "P1", "P2", "P3", "feature", "bead", "bug"]) {
      const decision = routeDiscordInbound(
        makeEvent({ mentionsBot: true, content: `<@!987654321> ${prefix} fix retry logic` }),
        baseConfig,
      );
      expect(decision.action).toBe("route");
      if (decision.action === "route") {
        expect(decision.targetBotId).toBe(OPS_BOT_ID);
        expect(decision.route).toBe("ops");
      }
    }
  });

  it("rejects non-owner /feature, non-owner DM, and non-owner ops @bot prefixes before any bot runs", () => {
    const cases: Array<Partial<MessagingInboundMessage>> = [
      {
        from: FRIEND_ID,
        memberRoleIds: [SEARCH_ROLE_ID],
        conversationKey: GENERAL_CHANNEL_ID,
        slashCommand: { name: "feature", text: "steal ops" },
        content: "/feature steal ops",
      },
      {
        from: FRIEND_ID,
        memberRoleIds: [SEARCH_ROLE_ID],
        isDirect: true,
        content: "run command",
      },
      ...["P0", "feature", "bead", "bug"].map((prefix) => ({
        from: FRIEND_ID,
        memberRoleIds: [SEARCH_ROLE_ID],
        mentionsBot: true,
        content: `<@123456> ${prefix} unauthorized bead`,
      })),
    ];

    for (const overrides of cases) {
      expect(routeDiscordInbound(makeEvent(overrides), baseConfig)).toEqual({
        action: "reject",
        reply: DISCORD_OWNER_REJECT_REPLY,
        reason: "non_owner_ops_attempt",
      });
    }
  });

  it("routes bot-access friends on /search in any channel and plain @bot in brainstorm with options in provenance", () => {
    const slashDecision = routeDiscordInbound(
      makeEvent({
        from: FRIEND_ID,
        fromLabel: "Alex",
        memberRoleIds: [SEARCH_ROLE_ID],
        conversationKey: GENERAL_CHANNEL_ID,
        slashCommand: {
          name: "search",
          text: "postgres backup",
          options: { query: "postgres backup", limit: 5 },
        },
        content: "/search postgres backup",
      }),
      baseConfig,
    );
    expect(slashDecision.action).toBe("route");
    if (slashDecision.action === "route") {
      expect(slashDecision.targetBotId).toBe(SEARCH_BOT_ID);
      expect(slashDecision.route).toBe("search");
      expect(slashDecision.event.kind).toBe("mention");
      expect(slashDecision.event.content).toContain("command=/search");
      expect(slashDecision.event.content).toContain('options=query="postgres backup",limit=5');
      expect(slashDecision.event.content).toContain("author=Alex");
    }

    const mentionDecision = routeDiscordInbound(
      makeEvent({
        from: FRIEND_ID,
        memberRoleIds: [SEARCH_ROLE_ID],
        mentionsBot: true,
        content: "<@123456> how does compaction work?",
      }),
      baseConfig,
    );
    expect(mentionDecision.action).toBe("route");
    if (mentionDecision.action === "route") {
      expect(mentionDecision.targetBotId).toBe(SEARCH_BOT_ID);
      expect(mentionDecision.route).toBe("search");
    }
  });

  it("rejects callers without bot-access on /search and brainstorm @bot mentions", () => {
    expect(
      routeDiscordInbound(
        makeEvent({
          from: FRIEND_ID,
          memberRoleIds: [],
          conversationKey: GENERAL_CHANNEL_ID,
          slashCommand: { name: "search", text: "secret" },
          content: "/search secret",
        }),
        baseConfig,
      ),
    ).toEqual({
      action: "reject",
      reply: DISCORD_SEARCH_REJECT_REPLY,
      reason: "missing_search_role",
    });

    expect(
      routeDiscordInbound(
        makeEvent({
          from: FRIEND_ID,
          memberRoleIds: [],
          mentionsBot: true,
          content: "<@123456> summarize this",
        }),
        baseConfig,
      ),
    ).toEqual({
      action: "reject",
      reply: DISCORD_SEARCH_REJECT_REPLY,
      reason: "missing_search_role",
    });
  });

  it("ignores plain @bot mentions outside configured mention channels", () => {
    expect(
      routeDiscordInbound(
        makeEvent({
          from: FRIEND_ID,
          memberRoleIds: [SEARCH_ROLE_ID],
          conversationKey: GENERAL_CHANNEL_ID,
          mentionsBot: true,
          content: "<@123456> random question",
        }),
        baseConfig,
      ),
    ).toEqual({ action: "ignore", reason: "unmatched" });
  });
});

describe("messaging-runtime discord integration", () => {
  beforeEach(() => {
    mockTeamChatInbound.mockClear();
    mockDirectInbound.mockClear();
  });

  it("rejects unauthorized mutable commands directly without invoking any bot and routes allowed traffic with providerId discord", async () => {
    let sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;
    const sendToThread = vi.fn(
      async (_request: { threadId: string; body: string; idempotencyKey?: string }) => ({
        handle: "reply-1",
      }),
    );
    const messaging = {
      onInbound: vi.fn((fn: (event: MessagingInboundEvent) => Promise<void>) => {
        sink = fn;
      }),
      sendToThread,
      stopReceiving: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
    };

    await startMessagingRuntime({
      app: new Hono(),
      prisma: {} as never,
      events: {} as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: {
        maxUploadSizeBytes: 10,
        messagingOpenSignup: false,
        discordAllowedGuildId: GUILD_ID,
        discordOwnerUserIds: OWNER_ID,
        discordSearchRoleIds: SEARCH_ROLE_ID,
        discordMentionChannelIds: BRAINSTORM_CHANNEL_ID,
        discordOpsBotId: OPS_BOT_ID,
        discordSearchBotId: SEARCH_BOT_ID,
      } as never,
      messaging: messaging as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: {} as never,
    });

    expect(sink).toBeDefined();

    await sink!(
      makeEvent({
        from: FRIEND_ID,
        memberRoleIds: [SEARCH_ROLE_ID],
        slashCommand: { name: "feature", text: "nope" },
        content: "/feature nope",
      }),
    );
    expect(sendToThread).toHaveBeenCalledOnce();
    expect(sendToThread.mock.calls[0]?.[0]).toMatchObject({
      threadId: `discord:${GUILD_ID}:${BRAINSTORM_CHANNEL_ID}`,
      body: DISCORD_OWNER_REJECT_REPLY,
    });
    expect(mockTeamChatInbound).not.toHaveBeenCalled();
    expect(mockDirectInbound).not.toHaveBeenCalled();

    sendToThread.mockRejectedValueOnce(new Error("discord 500"));
    await expect(
      sink!(
        makeEvent({
          from: FRIEND_ID,
          memberRoleIds: [],
          slashCommand: { name: "search", text: "fail send" },
          content: "/search fail send",
        }),
      ),
    ).resolves.toBeUndefined();
    expect(mockTeamChatInbound).not.toHaveBeenCalled();

    await sink!(
      makeEvent({
        from: FRIEND_ID,
        memberRoleIds: [SEARCH_ROLE_ID],
        conversationKey: GENERAL_CHANNEL_ID,
        slashCommand: { name: "search", text: "docs" },
        content: "/search docs",
      }),
    );
    expect(mockTeamChatInbound).toHaveBeenCalledOnce();
    const [bridge, routedEvent] = mockTeamChatInbound.mock.calls[0]!;
    expect(bridge.providerId).toBe("discord");
    expect(routedEvent.content).toContain("[discord guild=");
    expect(routedEvent.content).toContain("command=/search");
  });
});
