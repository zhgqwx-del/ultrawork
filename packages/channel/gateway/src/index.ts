import { initializeManagedBrandContext, readNativeControl, sidecarPort } from "@agent/brand/node";
import { join } from "node:path";

import { ChannelManager } from "./channel-manager.js";
import { Bridge } from "./bridge.js";
import { createApp, type SidecarAuth } from "./gateway-server.js";
import { QRRegistry } from "./qr-registry.js";
import { createDingTalkAdapter } from "./adapters/dingtalk/index.js";
import { createDingTalkQRProvider } from "./adapters/dingtalk/qr-provider.js";
import { createWeChatAdapter, qrApi } from "./adapters/wechat/index.js";
import { createWeChatQRProvider } from "./adapters/wechat/qr-provider.js";
import { createWeComAdapter, createWeComQRProvider } from "./adapters/wecom/index.js";
import { createFeishuAdapter, createFeishuQRProvider } from "./adapters/feishu/index.js";
import { ScheduledDeliveryTargets } from "./scheduled-delivery.js";

// The Tauri host picks the port and injects it; the literal is the fallback for
// a standalone run (tests, `bun run`). Read `server.port` afterwards, never this
// — with port 0 the kernel picks and only the server knows.
const context = initializeManagedBrandContext();

const GATEWAY_PORT = sidecarPort("GATEWAY_PORT", 4097);

/**
 * Inbound Basic auth credentials, injected by the Tauri host (ADR-028's
 * per-install random password). Fail fast rather than start unauthenticated:
 * silently serving an unprotected /channel/* to every local process is worse
 * than not starting, and the host always sets this.
 */
function requireSidecarAuth(name: string): SidecarAuth {
  const password = process.env.ULTRAWORK_SIDECAR_PASSWORD;
  if (!password) {
    throw new Error(
      `ULTRAWORK_SIDECAR_PASSWORD is not set — the Tauri host must spawn ${name} with this env var`,
    );
  }
  return { username: process.env.ULTRAWORK_SIDECAR_USERNAME ?? "opencode", password };
}

async function main() {
  const auth = requireSidecarAuth("channel-gateway");
  console.log("Channel Gateway starting...");

  const managedPipe = context && process.env.ULTRAWORK_SCHEDULER_CONTROL === "stdin-v1";
  delete process.env.ULTRAWORK_SCHEDULER_CONTROL;
  const controlToken = managedPipe ? (await readNativeControl(Bun.stdin.stream()))?.deliveryControlToken : undefined;
  let delivery: ScheduledDeliveryTargets | undefined;
  const manager = new ChannelManager((config, message) => delivery?.observe(config, message));
  if (controlToken && context) {
    try { delivery = new ScheduledDeliveryTargets(join(context.dataRoot, "scheduled-delivery-targets.sqlite"), manager); }
    catch { console.warn("[Gateway] Scheduled delivery is unavailable"); }
  }
  const bridge = new Bridge();
  await bridge.init();

  // Register adapter factories
  manager.registerFactory("dingtalk", createDingTalkAdapter);
  manager.registerFactory("wechat", createWeChatAdapter);
  manager.registerFactory("wecom", createWeComAdapter);
  manager.registerFactory("feishu", createFeishuAdapter);

  // Wire bridge as message handler (catch to prevent unhandled rejection)
  manager.setMessageHandler((msg) => {
    bridge.handleMessage(msg).catch((err) => {
      console.error("[Gateway] Bridge error:", err);
    });
  });

  // Load configs + auto-connect
  await manager.init();

  // QR login providers (shared background-poll skeleton, discussion 028 §4.1)
  const qrRegistry = new QRRegistry(manager);
  qrRegistry.registerProvider(createWeChatQRProvider(qrApi));
  qrRegistry.registerProvider(createDingTalkQRProvider());
  qrRegistry.registerProvider(createWeComQRProvider());
  qrRegistry.registerProvider(createFeishuQRProvider());

  const app = createApp(manager, qrRegistry, auth, bridge, delivery && controlToken ? { book: delivery, controlToken } : undefined);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: GATEWAY_PORT,
    fetch: (req) => app.fetch(req),
  });

  console.log(`Channel Gateway listening on 127.0.0.1:${server.port}`);

  // Graceful shutdown (guard against double signal)
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("Shutting down...");
    qrRegistry.stopAll();
    await manager.shutdown();
    await bridge.shutdown();
    server.stop();
    delivery?.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Channel Gateway failed to start:", err);
  process.exit(1);
});

export type { ChannelAdapter, ChannelConfig, ChannelStatus, IncomingMessage } from "./types.js";
export { ChannelManager } from "./channel-manager.js";
export { Bridge } from "./bridge.js";
