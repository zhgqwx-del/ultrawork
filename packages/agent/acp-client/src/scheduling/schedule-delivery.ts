import { createApiClient } from "@agent/api-client"
import { readFileSync } from "node:fs"
import { runtimeBrandContext } from "@agent/brand/node"
import { OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import { resolveOpenCodeProfileForRun, type OpenCodeBackendIdentity } from "./opencode-profile"
import type { ScheduledRun } from "./schedule-store"

export interface ScheduledDelivery {
  list(): Promise<{ id: string; label: string; channelType: string }[]>
  readResult(run: ScheduledRun): Promise<string | undefined>
  send(id: string, text: string): Promise<"sent" | "failed" | "unknown">
}

async function readOpenCodeResult(run: ScheduledRun): Promise<string | undefined> {
  if ((run.agent_id && run.agent_id !== OPENCODE_DEFAULT_AGENT_ID) || !run.backend_identity ||
      !run.workspace || !run.message_id || !run.session_id) return
  const identity = JSON.parse(run.backend_identity) as OpenCodeBackendIdentity
  const { connection } = resolveOpenCodeProfileForRun(identity)
  const api = createApiClient({ ...connection, workingDirectory: run.workspace, timeoutMs: 4_000 })
  const messages = await api.getMessages(run.session_id)
  const anchor = messages.findIndex(({ info }) =>
    info.sessionID === run.session_id && info.role === "user" && info.id === run.message_id)
  if (anchor < 0) return
  const following = messages.slice(anchor + 1)
  const later = following.findIndex(({ info }) => info.sessionID === run.session_id && info.role === "user")
  const original = later < 0 ? following : following.slice(0, later)
  return original.filter(({ info }) => info.sessionID === run.session_id && info.role === "assistant" &&
    info.parentID === run.message_id && !info.summary && !info.error).at(-1)?.parts.flatMap((part) =>
      part.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string" ? [part.text] : [],
    ).join("\n").trim() || undefined
}

export function createScheduledDelivery(token: string): ScheduledDelivery {
  const context = runtimeBrandContext()
  if (!context) throw new Error("Scheduled delivery requires a managed host")
  const authorization = `Basic ${Buffer.from(`${process.env.ULTRAWORK_SIDECAR_USERNAME ?? "opencode"}:${process.env.ULTRAWORK_SIDECAR_PASSWORD ?? ""}`).toString("base64")}`
  async function request(path: string, body?: object): Promise<unknown> {
    const ports = JSON.parse(readFileSync(context!.portsRegistryPath, "utf8"))
    const port = ports?.gateway?.port
    if (ports?.brandId !== context!.identity.brandId || ports?.instanceId !== context!.instanceId ||
        !Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error("Scheduled delivery is unavailable")
    const response = await fetch(`http://127.0.0.1:${port}/channel/scheduled-delivery/${path}`, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(4_000), redirect: "error",
      headers: { Authorization: authorization, "X-Ultrawork-Delivery-Control": token, "Content-Type": "application/json" },
    })
    if (!response.ok) throw new Error("Scheduled delivery is unavailable")
    return response.json()
  }
  return {
    async list() {
      const data = await request("targets") as { targets?: unknown }
      if (!Array.isArray(data?.targets)) throw new Error("Invalid scheduled delivery targets")
      return data.targets.filter((target) => typeof target?.id === "string" && typeof target.label === "string" &&
        (target.channelType === "feishu" || target.channelType === "dingtalk"))
    },
    readResult: readOpenCodeResult,
    async send(id, content) {
      const bytes = Buffer.from(content, "utf8")
      const text = bytes.length > 6000 ? bytes.subarray(0, 5997).toString("utf8").replace(/\uFFFD$/, "") + "…" : content
      const result = await request("send", { targetId: id, text }) as { state?: unknown }
      if (result?.state === "sent" || result?.state === "failed") return result.state
      return "unknown"
    },
  }
}
