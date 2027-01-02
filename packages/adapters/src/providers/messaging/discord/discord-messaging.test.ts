import { generateKeyPairSync, sign } from "node:crypto";
import type * as DiscordAdapterModule from "@chat-adapter/discord";
import type {
  AdapterContext,
  MessagingInboundEvent,
  MessagingInboundMessage,
} from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { messagingPlatformsFromEnv } from "../../../messaging/messaging-platforms.js";
import {
  DISCORD_GATEWAY_RECONNECT_DELAY_MS,
  DISCORD_MESSAGE_LIMIT,
  decodeDiscordThreadId,
  discordOutbound,
  encodeDiscordThreadId,
  enrichDiscordTeamRoom,
  LazyDiscordAdapter,
} from "./discord-messaging.js";

const gatewayCalls = vi.hoisted(() => ({
  start: [] as Array<{ durationMs?: number; signal?: AbortSignal; webhookUrl?: string }>,
  behavior: "hang" as "hang" | "fail-start",
}));

vi.mock("@chat-adapter/discord", async (importOriginal) => {
  const actual = await importOriginal<typeof DiscordAdapterModule>();
  class TestDiscordAdapter extends actual.DiscordAdapter {
    override async startGatewayListener(
      options: Parameters<DiscordAdapterModule.DiscordAdapter["startGatewayListener"]>[0],
      durationMs?: number,
      abortSignal?: AbortSignal,
      webhookUrl?: string,
    ): Promise<Response> {
      gatewayCalls.start.push({ durationMs, signal: abortSignal, webhookUrl });
      if (gatewayCalls.behavior === "fail-start") {
        return new Response("unavailable", { status: 503 });
      }
      const task = new Promise<void>((resolve) => {
        if (!abortSignal || abortSignal.aborted) {
          resolve();
          return;
        }
        abortSignal.addEventListener("abort", () => resolve(), { once: true });
      });
      options.waitUntil?.(task);
      return Response.json({ status: "listening", durationMs });
    }
  }
  return {
    ...actual,
    DiscordAdapter: TestDiscordAdapter,
    createDiscordAdapter: (config?: DiscordAdapterModule.DiscordAdapterConfig) =>
      new TestDiscordAdapter(config),
  };
});

// Generate a real Ed25519 keypair offline for Discord Interactions signature verification.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKeyHex = publicKey
  .export({ type: "spki", format: "der" })
  .subarray(-32)
  .toString("hex");

const context: AdapterContext = {
  operationId: "op-test",
  traceId: "trace-test",
  spaceId: "space-test",
  userId: "user-test",
  signal: new AbortController().signal,
};

function createDiscordSurface(options: { pollInboundMessages?: boolean } = {}) {
  const platforms = messagingPlatformsFromEnv(
    {
      discordBotToken: "discord-bot-token",
      discordPublicKey: rawPublicKeyHex,
      discordApplicationId: "111111111111111111",
      discordMentionChannelIds: "222222222222222222",
    },
    options,
  );
  const surface = new ChatSdkMessagingSurface(platforms);
  const events: MessagingInboundEvent[] = [];
  surface.onInbound(async (event) => {
    events.push(event);
  });
  return { surface, events, platform: platforms[0]! };
}

function signedInteractionRequest(payload: unknown, overridePrivateKey = privateKey): Request {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(timestamp + body), overridePrivateKey).toString("hex");
  return new Request("https://rakazo.test/api/v1/messaging/webhook/discord", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-ed25519": signature,
      "x-signature-timestamp": timestamp,
    },
    body,
  });
}

describe("LazyDiscordAdapter lifecycle & Gateway gating", () => {
  beforeEach(() => {
    gatewayCalls.start.length = 0;
    gatewayCalls.behavior = "hang";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defers loading until initialized and exposes thread id helpers synchronously", () => {
    const adapter = new LazyDiscordAdapter({
      botToken: "tok",
      publicKey: rawPublicKeyHex,
      applicationId: "111111111111111111",
      pollInboundMessages: false,
    });
    expect(adapter.name).toBe("discord");
    expect(adapter.userName).toBe("discord");
    expect(gatewayCalls.start).toEqual([]);

    const threadId = adapter.encodeThreadId({
      guildId: "999",
      channelId: "888",
      threadId: "777",
    });
    expect(threadId).toBe("discord:999:888:777");
    expect(adapter.decodeThreadId(threadId)).toEqual({
      guildId: "999",
      channelId: "888",
      threadId: "777",
    });
    expect(adapter.channelIdFromThreadId(threadId)).toBe("discord:999:888");
    expect(adapter.isDM("discord:@me:123")).toBe(true);
    expect(adapter.isDM(threadId)).toBe(false);
    expect(() => decodeDiscordThreadId("slack:C1:1.2")).toThrow("Invalid Discord thread ID");
    expect(encodeDiscordThreadId({ guildId: "@me", channelId: "555" })).toBe("discord:@me:555");
  });

  it("never starts the Gateway listener when pollInboundMessages is false", async () => {
    const { surface } = createDiscordSurface({ pollInboundMessages: false });
    try {
      await surface.initialize();
      expect(gatewayCalls.start).toEqual([]);
    } finally {
      await surface.shutdown();
    }
  });

  it("starts the Gateway listener when pollInboundMessages is true and stopPolling aborts it cleanly", async () => {
    const { surface, platform } = createDiscordSurface({ pollInboundMessages: true });
    await surface.initialize();
    expect(gatewayCalls.start).toHaveLength(1);
    const signal = gatewayCalls.start[0]!.signal;
    expect(signal?.aborted).toBe(false);

    await (platform.adapter as LazyDiscordAdapter).stopPolling();
    expect(signal?.aborted).toBe(true);

    // Flush microtasks to verify no reconnect is scheduled after stopPolling.
    await Promise.resolve();
    await Promise.resolve();
    expect(gatewayCalls.start).toHaveLength(1);

    await surface.shutdown();
  });

  it("cancels scheduled Gateway reconnect timers on stopPolling", async () => {
    vi.useFakeTimers();
    gatewayCalls.behavior = "fail-start";
    const { surface, platform } = createDiscordSurface({ pollInboundMessages: true });
    await surface.initialize();
    await Promise.resolve();
    expect(gatewayCalls.start).toHaveLength(1);

    await (platform.adapter as LazyDiscordAdapter).stopPolling();
    await vi.advanceTimersByTimeAsync(DISCORD_GATEWAY_RECONNECT_DELAY_MS * 3);
    expect(gatewayCalls.start).toHaveLength(1);

    await surface.shutdown();
  });
});

describe("Discord outbound splitting & links", () => {
  it("splits long markdown bodies into parts within 2000 characters", () => {
    const paragraph = "Discord message chunk content. ".repeat(100);
    const parts = discordOutbound.split!(paragraph);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
    }
    expect(parts.join(" ").replace(/\s+/g, " ").trim()).toBe(paragraph.replace(/\s+/g, " ").trim());
  });

  it("keeps bare @mentions from pushing a part past Discord's 2000-character limit", () => {
    const body = `${"a".repeat(1985)} @alice`;
    const parts = discordOutbound.split!(body);
    expect(parts.length).toBe(2);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
    }
  });

  it("builds message jump links for channels and threads and rejects non-snowflakes", async () => {
    const { surface } = createDiscordSurface({ pollInboundMessages: false });
    try {
      await expect(surface.getMessageLink("discord:100:200", "300", context)).resolves.toBe(
        "https://discord.com/channels/100/200/300",
      );
      await expect(surface.getMessageLink("discord:100:200:250", "300", context)).resolves.toBe(
        "https://discord.com/channels/100/250/300",
      );
      await expect(
        surface.getMessageLink("discord:100:200", "not-a-snowflake", context),
      ).resolves.toBeNull();
    } finally {
      await surface.shutdown();
    }
  });

  it("refuses deleting a non-snowflake handle as a permanent error", async () => {
    const { surface } = createDiscordSurface({ pollInboundMessages: false });
    try {
      await expect(
        surface.deleteMessage("discord:100:200", "bad-id", context),
      ).rejects.toMatchObject({ name: "MessagingSendError", permanent: true });
    } finally {
      await surface.shutdown();
    }
  });
});

describe("enrichDiscordTeamRoom", () => {
  const baseMessage: MessagingInboundMessage = {
    type: "message",
    provider: "discord",
    handle: "900000000000000003",
    threadId: "discord:900000000000000001:900000000000000002",
    isDirect: false,
    from: "800000000000000001",
    fromLabel: "Alice",
    channelName: null,
    participants: [],
    content: "hello",
    mediaUrl: null,
    mentionsBot: true,
  };

  it("extracts guildId, channelId, replyThreadId, memberRoleIds, jumpUrl, and mention kind", () => {
    const enriched = enrichDiscordTeamRoom(
      {
        id: "900000000000000003",
        guild_id: "900000000000000001",
        channel_id: "900000000000000002",
        author: { id: "800000000000000001", bot: false },
        member: { roles: ["role-1", "role-2"] },
      },
      baseMessage,
    );
    expect(enriched).toEqual({
      workspaceId: "900000000000000001",
      conversationKey: "900000000000000002",
      replyThreadId: "900000000000000003",
      memberRoleIds: ["role-1", "role-2"],
      jumpUrl:
        "https://discord.com/channels/900000000000000001/900000000000000002/900000000000000003",
      kind: "mention",
    });
  });

  it("marks ambient messages, bot senders, and thread reply targets", () => {
    const enriched = enrichDiscordTeamRoom(
      {
        id: "900000000000000010",
        guild_id: "900000000000000001",
        channel_id: "900000000000000009",
        thread: { id: "900000000000000009", parent_id: "900000000000000002" },
        author: { id: "800000000000000099", bot: true },
      },
      {
        ...baseMessage,
        threadId: "discord:900000000000000001:900000000000000002:900000000000000009",
        mentionsBot: false,
      },
    );
    expect(enriched).toEqual({
      workspaceId: "900000000000000001",
      conversationKey: "900000000000000009",
      replyThreadId: "900000000000000009",
      senderIsBot: true,
      jumpUrl:
        "https://discord.com/channels/900000000000000001/900000000000000009/900000000000000010",
      kind: "ambient",
    });
  });

  it("omits workspaceId and replyThreadId on direct messages", () => {
    const enriched = enrichDiscordTeamRoom(
      {
        id: "900000000000000020",
        guild_id: "@me",
        channel_id: "900000000000000019",
      },
      {
        ...baseMessage,
        isDirect: true,
        threadId: "discord:@me:900000000000000019",
        mentionsBot: undefined,
      },
    );
    expect(enriched).toEqual({
      conversationKey: "900000000000000019",
      replyThreadId: null,
      jumpUrl: "https://discord.com/channels/@me/900000000000000019/900000000000000020",
    });
  });
});

describe("Discord Ed25519 HTTP Interactions & slash commands", () => {
  it("responds to PING with PONG when validly signed and rejects forged signatures", async () => {
    const { surface, events } = createDiscordSurface({ pollInboundMessages: false });
    try {
      const pong = await surface.handleWebhook("discord", signedInteractionRequest({ type: 1 }));
      expect(pong?.status).toBe(200);
      expect(await pong?.json()).toEqual({ type: 1 });

      const forgedKey = generateKeyPairSync("ed25519").privateKey;
      const rejected = await surface.handleWebhook(
        "discord",
        signedInteractionRequest({ type: 1 }, forgedKey),
      );
      expect(rejected?.status).toBe(401);
      expect(events).toEqual([]);
    } finally {
      await surface.shutdown();
    }
  });

  it("delivers /search and /feature slash commands as MessagingInboundMessage with options and member roles", async () => {
    const { surface, events } = createDiscordSurface({ pollInboundMessages: false });
    try {
      const searchResponse = await surface.handleWebhook(
        "discord",
        signedInteractionRequest({
          type: 2,
          id: "999000000000000001",
          application_id: "111111111111111111",
          token: "interaction-token-search",
          guild_id: "500000000000000001",
          channel_id: "500000000000000002",
          channel: { id: "500000000000000002", name: "ops", type: 0 },
          member: {
            roles: ["role-search", "role-member"],
            user: { id: "700000000000000001", username: "chris", global_name: "Christopher" },
          },
          data: {
            id: "800000000000000001",
            name: "search",
            type: 1,
            options: [
              { name: "query", type: 3, value: "incident report" },
              { name: "limit", type: 4, value: 5 },
            ],
          },
        }),
      );
      expect(searchResponse?.status).toBe(200);
      expect(await searchResponse?.json()).toEqual({ type: 5 });

      const featureResponse = await surface.handleWebhook(
        "discord",
        signedInteractionRequest({
          type: 2,
          id: "999000000000000002",
          application_id: "111111111111111111",
          token: "interaction-token-feature",
          guild_id: "500000000000000001",
          channel_id: "500000000000000002",
          channel: { id: "500000000000000002", name: "ops", type: 0 },
          member: {
            roles: ["role-owner"],
            user: { id: "700000000000000001", username: "chris", global_name: "Christopher" },
          },
          data: {
            id: "800000000000000002",
            name: "feature",
            type: 1,
            options: [
              {
                name: "request",
                type: 1,
                options: [
                  { name: "title", type: 3, value: "Add weekly digest" },
                  { name: "urgent", type: 5, value: true },
                ],
              },
            ],
          },
        }),
      );
      expect(featureResponse?.status).toBe(200);

      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        type: "message",
        provider: "discord",
        handle: "999000000000000001",
        threadId: "discord:500000000000000001:500000000000000002",
        isDirect: false,
        from: "700000000000000001",
        fromLabel: "Christopher",
        mentionsBot: true,
        kind: "mention",
        workspaceId: "500000000000000001",
        conversationKey: "500000000000000002",
        replyThreadId: null,
        memberRoleIds: ["role-search", "role-member"],
        content: "/search incident report 5",
        slashCommand: {
          name: "/search",
          text: "incident report 5",
          options: { query: "incident report", limit: 5 },
        },
      });
      expect(events[0]).not.toHaveProperty("jumpUrl");

      expect(events[1]).toMatchObject({
        type: "message",
        provider: "discord",
        handle: "999000000000000002",
        memberRoleIds: ["role-owner"],
        slashCommand: {
          name: "/feature request",
          text: "Add weekly digest true",
          options: { title: "Add weekly digest", urgent: true },
        },
      });
    } finally {
      await surface.shutdown();
    }
  });
});
