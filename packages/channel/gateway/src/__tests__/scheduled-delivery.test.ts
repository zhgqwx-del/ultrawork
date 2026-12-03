import { expect, test } from "vitest";
import { createScheduledDeliveryRoutes, ScheduledDeliveryTargets } from "../scheduled-delivery.js";
import type { ChannelConfig } from "../types.js";

test("AC-SCHED-025: only native-approved, observed and still matching accounts receive a scheduled result", async () => {
  const config = { id: "ch_1", type: "feishu", name: "Work Feishu", appId: "app_1", appSecret: "secret", domain: "feishu",
    autoConnect: false, workspaceDir: "/fixture" } satisfies ChannelConfig;
  let account: ChannelConfig | undefined = config;
  const sent: string[][] = [];
  const book = new ScheduledDeliveryTargets(":memory:", {
    getConfig: (id) => id === config.id ? account : undefined,
    getChannelStatus: () => ({ id: config.id, name: config.name, type: config.type, state: "connected" }),
    sendToChannel: async (...args) => { sent.push(args); },
  });
  try {
    book.observe(config, { chatId: "group:team_5", senderName: "Someone" });
    book.observe({ ...config, type: "wechat", botToken: "we", ilinkUserId: "u", ilinkBotId: "id", baseUrl: "https://fixture.test" },
      { chatId: "unsupported", senderName: "Someone" });
    const token = "d".repeat(64);
    const routes = createScheduledDeliveryRoutes(book, token);
    const headers = { "X-Ultrawork-Delivery-Control": token, "Content-Type": "application/json" };
    expect((await routes.request("/channel/scheduled-delivery/targets")).status).toBe(403);
    const { targets } = await (await routes.request("/channel/scheduled-delivery/targets", { headers })).json() as {
      targets: { id: string; label: string; channelType: string }[];
    };
    expect(targets).toMatchObject([{ channelType: "feishu", label: "Work Feishu · group:team_5" }]);
    const path = "/channel/scheduled-delivery/send";
    const body = JSON.stringify({ targetId: targets[0]!.id, text: "report" });
    expect((await routes.request(path, { method: "POST", body })).status).toBe(403);
    expect(await (await routes.request(path, { method: "POST", headers, body })).json()).toEqual({ state: "sent" });
    expect(sent).toEqual([["ch_1", "group:team_5", "report"]]);
    account = { ...config, appId: "switched-account" };
    expect(await (await routes.request(path, { method: "POST", headers, body })).json()).toEqual({ state: "failed" });
    expect(sent).toHaveLength(1);
  } finally {
    book.close();
  }
});
