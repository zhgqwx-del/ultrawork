import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Connector, OpenCodeBackend } from "@agent/connector"
import { DelegateManager, Orchestrator, RunStore } from "@agent/orchestrator"
import { ACPManager } from "../acp-manager"
import { createServer } from "../acp-server"
import { InProcACPBackend } from "../inproc-acp-backend"
import { createTeamSessions, teamRoutes } from "../team-routes"
import { createScheduledChatBackends } from "../scheduling/chat-backends"
import type { ResolvedOpenCodeProfile } from "../scheduling/opencode-profile"
import { ScheduleStore, type TaskDefinition } from "../scheduling/schedule-store"
import { startDueRun } from "../scheduling/start-due-run"

const fixture = join(import.meta.dir, "..", "..", "scripts", "mock-scheduled-acp-agent.ts")
const config = { id: "fixture", label: "Fixture agent", command: process.execPath, args: ["run", fixture] }

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(10)
  }
  throw new Error("Expected the original scheduled observation")
}

test("AC-SCHED-009/022/023: Team reuses the public registry, existing Leader instructions and live child permission", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "uw-team-schedule-")))
  const otherWorkspace = join(workspace, "prestarted")
  mkdirSync(otherWorkspace)
  const previousData = process.env.ACP_DATA_DIR
  const previousTeams = process.env.TEAM_SESSIONS_FILE
  const previousPermissionTimeout = process.env.ACP_PERMISSION_TIMEOUT_MS
  process.env.ACP_DATA_DIR = join(workspace, "acp")
  process.env.TEAM_SESSIONS_FILE = join(workspace, "teams.json")
  const profile: ResolvedOpenCodeProfile = {
    identity: { kind: "managed", brandId: "ultrawork" },
    connection: { baseUrl: "http://127.0.0.1:19000", username: "opencode", password: "fixture" },
    configRoot: workspace,
  }
  const native = globalThis.fetch
  const prompts: { path: string; body: Record<string, unknown> }[] = []
  let rootCount = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin !== profile.connection.baseUrl) throw new Error("Unexpected test connection")
    switch (url.pathname) {
      case "/config": return Response.json({ model: "fixture/chat" })
      case "/provider": return Response.json({ connected: ["fixture"], all: [{
        id: "fixture", models: { chat: { id: "chat" } },
      }] })
      case "/mcp": return Response.json({ orchestrator: { status: "connected" } })
      case "/session": return Response.json({ id: `ses_fixture_${++rootCount}`, directory: workspace })
      default:
        if (url.pathname.includes("/scheduled_turn/")) return Response.json({ state: "active", waitedMs: 0 })
        if (url.pathname.endsWith("/scheduled_prompt_async")) {
          prompts.push({ path: url.pathname, body: JSON.parse(String(init?.body)) })
          return new Response(null, { status: 204 })
        }
        throw new Error(`Unexpected fixture method ${init?.method} ${url.pathname}`)
    }
  }) as typeof fetch
  const manager = new ACPManager([config])
  const connector = new Connector()
  connector.registerBackend(new InProcACPBackend(manager))
  connector.registerBackend(new OpenCodeBackend({ ...profile.connection, workingDirectory: workspace }))
  const connectorFor = () => connector
  const orchestrator = new Orchestrator({ connectorFor, store: new RunStore(join(workspace, "orchestration")) })
  const delegates = new DelegateManager({ orchestrator, connectorFor })
  const deps = { manager, connectorFor }
  const teams = createTeamSessions(deps)
  const backends = createScheduledChatBackends({
    manager, teams, orchestration: { orchestrator, delegates, connectorFor, hiddenParentWorkspace: workspace },
  })
  const path = join(workspace, "scheduled.sqlite")
  let store = new ScheduleStore(path)
  backends.attachRecoveryStore(store)
  const app = createServer(manager, null).route("/", teamRoutes(deps, teams))
  const definition: TaskDefinition = {
    title: "Scheduled team", prompt: "Read workspace", workspace, agentId: "acp:fixture",
    mode: { kind: "team", memberIds: ["acp:fixture", "opencode:default"] },
    schedule: { kind: "daily", timeZone: "UTC", time: "17:00" },
  }
  const reply = (sessionId: string, permissionId: string) => app.request(`/acp/session/${sessionId}/permission`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionId, reply: "once" }),
  })
  const submit = async (task: TaskDefinition) => {
    const now = Date.parse("2026-12-01T16:00:00Z")
    const job = store.save(task, false, now)
    store.enqueueManual(job.id, job.id, now)
    expect((await startDueRun(store, (saved) => backends.prepare(saved, profile), () => now))?.state).toBe("submitted")
    return store.history(job.id)[0]!
  }
  try {
    await manager.createSession("fixture", otherWorkspace, "ordinary-started-elsewhere")
    const run = await submit(definition)
    expect(manager.getSession(run.session_id!)?.orchestrate).toBe(true)
    expect(manager.getSession(run.session_id!)?.systemPrompt).toContain("opencode:default")
    const list = await (await app.request("/orchestration/team/sessions")).json()
    expect(list.sessions[0]).toMatchObject({
      id: run.session_id, leaderAgentId: "acp:fixture", members: ["acp:fixture", "opencode:default"],
    })

    const child = delegates.delegate({
      agentId: "acp:fixture", task: "Read files", workspace, ownerSessionId: run.session_id!, timeoutMs: 15_000,
    })
    const pending = await eventually(async () => {
      const observation = await backends.observe(run)
      return typeof observation === "object" && observation.pending?.length === 2 ? observation.pending : undefined
    })
    const childSessionId = delegates.list()[0]!.sessionId!
    const childPermission = pending.find(({ sessionId }) => sessionId === childSessionId)!
    expect(childPermission).toMatchObject({ sessionId: childSessionId, kind: "permission" })
    expect(childPermission.deadlineAt).toBeGreaterThan(Date.now())
    expect(childPermission.deadlineAt).toBeLessThanOrEqual(Date.now() + 15_000)
    expect((await reply(run.session_id!, childPermission.id)).status).toBe(404)
    expect((await reply(childSessionId, childPermission.id)).status).toBe(200)
    expect(await child).toMatchObject({ status: "completed", deliverable: workspace })

    process.env.ACP_PERMISSION_TIMEOUT_MS = "500"
    const expiringChild = delegates.delegate({
      agentId: "acp:fixture", task: "Request with native timeout", workspace, ownerSessionId: run.session_id!, timeoutMs: 15_000,
    })
    const expiring = await eventually(async () => {
      const observation = await backends.observe(run)
      return typeof observation === "object" ? observation.pending?.find(({ sessionId }) => sessionId) : undefined
    })
    expect(expiring.deadlineAt).toBeLessThanOrEqual(Date.now() + 500)
    await Bun.sleep(Math.max(0, expiring.deadlineAt! - Date.now() + 1))
    expect((await reply(expiring.sessionId!, expiring.id)).status).toBe(404)
    expect((await expiringChild).status).toBe("cancelled")
    process.env.ACP_PERMISSION_TIMEOUT_MS = "300000"
    const stillWaiting = await backends.observe(run)
    expect(stillWaiting).toMatchObject({ pending: [{ kind: "permission" }] })

    const unrelated = delegates.delegate({
      agentId: "acp:fixture", task: "Ordinary parallel child", workspace, ownerSessionId: "unrelated-leader",
    })
    const controlled = delegates.delegate({
      agentId: "acp:fixture", task: "Cancel the owned child", workspace, ownerSessionId: run.session_id!,
    })
    const originalChild = await eventually(async () => {
      const observation = await backends.observe(run)
      return typeof observation === "object" ? observation.pending?.find(({ sessionId }) => sessionId) : undefined
    })
    const other = await eventually(async () => {
      const entry = delegates.list().find(({ ownerSessionId }) => ownerSessionId === "unrelated-leader")
      const sessionId = entry?.sessionId
      if (!sessionId) return
      let permissionId: string | undefined
      const unsubscribe = manager.subscribe(sessionId, (event) => {
        if (event.type === "permission.asked") permissionId = event.properties.id
      })
      unsubscribe()
      if (permissionId) return { sessionId, permissionId }
    })
    expect(await backends.stop(run)).toBe("conflict")
    await controlled
    expect(manager.hasConfirmedSingleTurn(originalChild.sessionId!)).toBe(true)
    expect((await reply(originalChild.sessionId!, originalChild.id)).status).toBe(404)
    expect((await reply(other.sessionId, other.permissionId)).status).toBe(200)
    expect((await unrelated).status).toBe("completed")
    expect(await backends.stop(run)).toBe("requested")
    expect(await eventually(async () => {
      const result = await backends.observe(run)
      return typeof result === "string" ? result : undefined
    })).toBe("aborted")
    store.close()
    store = new ScheduleStore(path)
    backends.attachRecoveryStore(store)
    const restoredManager = new ACPManager([config])
    const restoredBackends = createScheduledChatBackends({
      manager: restoredManager, teams, orchestration: { orchestrator, delegates, connectorFor, hiddenParentWorkspace: workspace },
    })
    restoredBackends.attachRecoveryStore(store)
    try {
      expect(store.teamChildren(run.id)?.map(({ sessionId }) => sessionId)).toEqual([childSessionId, expiring.sessionId!, originalChild.sessionId!])
      expect(await restoredBackends.observe(store.submitted()!)).toBe("aborted")
    } finally {
      restoredBackends.dispose()
      await restoredManager.shutdown()
    }
    store.finish(run.id, "stopped", null)

    const late = await delegates.delegate({
      agentId: "acp:fixture", task: "Late tool call from the stopped scheduled turn", workspace, ownerSessionId: run.session_id!,
    })
    expect(late).toMatchObject({ status: "failed", error: "The original scheduled Team turn has already ended" })
    expect(manager.getMessages(late.sessionId)).toEqual([])

    const followUp = manager.prompt(run.session_id!, "A real manual follow-up")
    const followUpPermission = await eventually(async () => {
      let permissionId: string | undefined
      const unsubscribe = manager.subscribe(run.session_id!, (event) => {
        if (event.type === "permission.asked") permissionId = event.properties.id
      })
      unsubscribe()
      return permissionId
    })
    const followUpChild = delegates.delegate({
      agentId: "acp:fixture", task: "Delegate from the live manual follow-up", workspace, ownerSessionId: run.session_id!,
    })
    const manualChildPermission = await eventually(async () => {
      const interaction = delegates.snapshot().properties.interactions.find(({ delegateId }) =>
        delegates.list().some((row) => row.id === delegateId && row.task === "Delegate from the live manual follow-up"))
      return interaction?.kind === "permission" ? interaction : undefined
    })
    expect((await reply(manualChildPermission.sessionId, manualChildPermission.request.id)).status).toBe(200)
    expect((await followUpChild).status).toBe("completed")
    expect((await reply(run.session_id!, followUpPermission)).status).toBe(200)
    expect(await followUp).toBe("end_turn")

    const uncertain = await submit(definition)
    const failedChild = await delegates.delegate({
      agentId: "acp:fixture", task: "FIXTURE_TRANSPORT_FAILURE", workspace, ownerSessionId: uncertain.session_id!,
    })
    expect(failedChild.status).toBe("failed")
    const leaderPermission = await eventually(async () => {
      const result = manager.observeScheduledTurn(uncertain.session_id!, uncertain.message_id!)
      return typeof result === "object" ? result.pending?.[0] : undefined
    })
    expect((await reply(uncertain.session_id!, leaderPermission.id)).status).toBe(200)
    await eventually(async () =>
      manager.observeScheduledTurn(uncertain.session_id!, uncertain.message_id!) === "completed" ? true : undefined)
    expect(await backends.observe(uncertain)).toEqual({ pending: [] })
    expect(await backends.stop(uncertain)).toBe("conflict")
    const ambiguousManager = new ACPManager([config])
    const reopened = createScheduledChatBackends({
      manager: ambiguousManager, teams, orchestration: { orchestrator, delegates, connectorFor, hiddenParentWorkspace: workspace },
    })
    reopened.attachRecoveryStore(store)
    try {
      expect(await reopened.observe(uncertain)).toBeUndefined()
      expect(reopened.canStop(uncertain)).toBe(false)
      expect(await reopened.canConfirmInterruption(uncertain, async () => false)).toBe(false)
    } finally {
      reopened.dispose()
      await ambiguousManager.shutdown()
    }
    store.finish(uncertain.id, "interrupted", "fixture")

    const opencodeTeam = await submit({ ...definition, agentId: "opencode:default" })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({
      path: `/session/${opencodeTeam.session_id}/scheduled_prompt_async`,
      body: { messageID: opencodeTeam.message_id, tools: { task: false } },
    })
    expect(prompts[0]?.body.system).toContain("acp:fixture")
    expect(prompts[0]?.body.system).toContain(workspace)

    const opencodeOwnedChild = delegates.delegate({
      agentId: "acp:fixture", task: "Stop this OpenCode Team member", workspace, ownerSessionId: opencodeTeam.session_id!,
    })
    const observeLeader = async () => ({ pending: [] })
    const request = await eventually(async () => {
      const observation = await backends.observe(opencodeTeam, profile, observeLeader)
      return typeof observation === "object" ? observation.pending?.[0] : undefined
    })
    let leaderStops = 0
    const stopLeader = async () => { leaderStops++; return "requested" as const }
    expect(await backends.stop(opencodeTeam, profile, stopLeader)).toBe("conflict")
    expect(leaderStops).toBe(1)
    expect((await reply(request.sessionId!, request.id)).status).toBe(404)
    expect((await opencodeOwnedChild).status).toBe("cancelled")
    expect(await backends.stop(opencodeTeam, profile, stopLeader)).toBe("requested")
    expect(leaderStops).toBe(1)
  } finally {
    store.close()
    backends.dispose()
    connector.dispose()
    await manager.shutdown()
    globalThis.fetch = native
    if (previousData === undefined) delete process.env.ACP_DATA_DIR
    else process.env.ACP_DATA_DIR = previousData
    if (previousTeams === undefined) delete process.env.TEAM_SESSIONS_FILE
    else process.env.TEAM_SESSIONS_FILE = previousTeams
    if (previousPermissionTimeout === undefined) delete process.env.ACP_PERMISSION_TIMEOUT_MS
    else process.env.ACP_PERMISSION_TIMEOUT_MS = previousPermissionTimeout
    rmSync(workspace, { recursive: true, force: true })
  }
}, 10_000)

test("AC-SCHED-011: graceful ACP shutdown persists the original scheduled cancellation", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "uw-acp-schedule-shutdown-")))
  const previousData = process.env.ACP_DATA_DIR
  process.env.ACP_DATA_DIR = join(workspace, "acp")
  const manager = new ACPManager([config])
  try {
    const messageId = "scheduled-shutdown"
    const sessionId = await manager.createSession("fixture", workspace, "ses_shutdown", { scheduledMessageId: messageId })
    manager.startScheduledTurn(sessionId, messageId, "Review workspace")
    await eventually(async () => {
      const observation = manager.observeScheduledTurn(sessionId, messageId)
      return typeof observation === "object" ? observation.pending?.[0] : undefined
    })
    await manager.shutdown()

    const restored = new ACPManager([config])
    try {
      expect(restored.observeScheduledTurn(sessionId, messageId)).toBe("aborted")
      expect(restored.isScheduledWorkerPresent(sessionId, messageId)).toBe(false)
    } finally {
      await restored.shutdown()
    }
  } finally {
    await manager.shutdown()
    if (previousData === undefined) delete process.env.ACP_DATA_DIR
    else process.env.ACP_DATA_DIR = previousData
    rmSync(workspace, { recursive: true, force: true })
  }
})
