import { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ChannelManager } from "./channel-manager.js";
import { degradeMathToUnicode } from "./math-unicode.js";
import type { ChannelConfig, IncomingMessage } from "./types.js";

type ChannelType = "feishu" | "dingtalk";
type Target = { id: string; channel_id: string; channel_type: ChannelType; account: string; chat_id: string; label: string };
type DeliveryState = "sent" | "failed" | "unknown";
type Manager = Pick<ChannelManager, "getConfig" | "getChannelStatus" | "sendToChannel">;

function account(config: ChannelConfig): string | undefined {
  const identity = config.type === "feishu" ? [config.domain, config.appId] : config.type === "dingtalk" ? [config.clientId] : null;
  if (identity) return createHash("sha256").update(JSON.stringify([config.type, config.id, ...identity])).digest("hex");
}

export class ScheduledDeliveryTargets {
  private readonly db: Database;

  constructor(path: string, private readonly manager: Manager) {
    const db = new Database(path);
    try {
      db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS delivery_targets (
          id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, channel_type TEXT NOT NULL, account TEXT NOT NULL,
          chat_id TEXT NOT NULL, label TEXT NOT NULL, UNIQUE (channel_id, account, chat_id)
        )`);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  observe(config: ChannelConfig, message: Pick<IncomingMessage, "chatId" | "senderName">): void {
    const identity = account(config);
    if (!identity || !message.chatId || message.chatId.length > 1024) return;
    const label = (message.chatId.startsWith("group:") ? message.chatId : message.senderName || message.chatId).slice(0, 256);
    this.db.query(`INSERT INTO delivery_targets VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (channel_id, account, chat_id) DO UPDATE SET label=excluded.label WHERE label IS NOT excluded.label`)
      .run(randomUUID(), config.id, config.type, identity, message.chatId, label);
  }

  list() {
    return this.db.query<Target, []>("SELECT * FROM delivery_targets ORDER BY id").all().flatMap((target) => {
      const config = this.live(target);
      return config ? [{ id: target.id, label: `${config.name} · ${target.label}`, channelType: target.channel_type }] : [];
    });
  }

  async send(id: string, text: string): Promise<DeliveryState> {
    const target = this.db.query<Target, [string]>("SELECT * FROM delivery_targets WHERE id = ?").get(id);
    if (!target || !this.live(target)) return "failed";
    try {
      await this.manager.sendToChannel(target.channel_id, target.chat_id, degradeMathToUnicode(text));
      return "sent";
    } catch {
      // Once the adapter starts, transport errors can conceal a real delivery.
      return "unknown";
    }
  }

  close() { this.db.close(); }

  private live(target: Target): ChannelConfig | undefined {
    const config = this.manager.getConfig(target.channel_id);
    if (config && config.type === target.channel_type && account(config) === target.account &&
        this.manager.getChannelStatus(target.channel_id)?.state === "connected") return config;
  }
}

export function createScheduledDeliveryRoutes(book?: ScheduledDeliveryTargets, token?: string): Hono {
  const app = new Hono();
  const base = "/channel/scheduled-delivery";
  app.use(`${base}/*`, async (c, next) => {
    const key = c.req.header("X-Ultrawork-Delivery-Control");
    if (!book || !token || !/^[a-f0-9]{64}$/.test(token) || !key || !/^[a-f0-9]{64}$/.test(key) ||
        !timingSafeEqual(Buffer.from(key), Buffer.from(token))) return c.json({ error: "forbidden" }, 403);
    await next();
  });
  app.get(`${base}/targets`, (c) => c.json({ targets: book!.list() }));
  app.post(`${base}/send`, bodyLimit({ maxSize: 51_200 }), async (c) => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.targetId !== "string" || body.targetId.length > 64 || typeof body?.text !== "string" ||
        !body.text.trim() || Buffer.byteLength(body.text, "utf8") > 8_192) return c.json({ error: "invalid_request" }, 400);
    return c.json({ state: await book!.send(body.targetId, body.text) });
  });
  return app;
}
