import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACPManager } from "../acp-manager"
import { createServer } from "../acp-server"
import { ScheduleService } from "../scheduling/schedule-service"
import { ScheduleStore } from "../scheduling/schedule-store"
import type { UwPermissionRequest } from "../types"

const fixture = join(import.meta.dir, "..", "..", "scripts", "mock-scheduled-acp-agent.ts")
const config = { id: "fixture", label: "Schedule fixture", command: process.execPath, args: ["run", fixture] }

async function eventually<T>(read: () => T | undefined): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(10)
  }
  throw new Error("Fixture event never arrived")
}

test("AC-SCHED-009/011/022/023: scheduled ACP uses the saved workspace, public permission route and original turn", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uw-scheduled-acp-")))
  const previous = process.env.ACP_DATA_DIR
  process.env.ACP_DATA_DIR = join(root, "history")
  const workspaceA = join(root, "workspace-a")
  const workspaceB = join(root, "workspace-b")
  mkdirSync(workspaceA)
  mkdirSync(workspaceB)
  const managers: ACPManager[] = []
  const makeManager = () => {
    const manager = new ACPManager([config])
    managers.push(manager)
    return manager
  }
  const turnId = "acp_usr_sched_exact"
  try {
    const manager = makeManager()
    const app = createServer(manager, null)
    const permission = new Map<string, UwPermissionRequest>()
    const observePermissions = (sessionId: string) => manager.subscribe(sessionId, (event) => {
      if (event.type === "permission.asked") permission.set(sessionId, event.properties)
      if (event.type === "permission.replied") permission.delete(sessionId)
    })
    const open = (id: string, cwd: string) => app.request("/acp/session", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "fixture", cwd, clientSessionId: id }),
    })
    const send = (id: string) => app.request(`/acp/session/${id}/prompt`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "ordinary prompt" }),
    })
    const reply = (id: string, permissionId: string) => app.request(`/acp/session/${id}/permission`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissionId, reply: "once" }),
    })

    expect((await open("ordinary", workspaceB)).status).toBe(201)
    const stopOrdinaryEvents = observePermissions("ordinary")
    const ordinary = send("ordinary")
    const ordinaryPermission = await eventually(() => permission.get("ordinary"))

    const session = await manager.createSession("fixture", workspaceA, "scheduled", { scheduledMessageId: turnId })
    const stopScheduleEvents = observePermissions(session)
    expect(manager.observeScheduledTurn(session, turnId)).toBeUndefined()
    manager.startScheduledTurn(session, turnId, "scheduled prompt")
    const scheduledPermission = await eventually(() => permission.get(session))
    expect(manager.observeScheduledTurn(session, turnId)).toMatchObject({
      pending: [{ kind: "permission", id: scheduledPermission.id }],
      engine: { state: "waiting" },
    })
    expect(manager.observeScheduledTurn(session, "other")).toBeUndefined()
    expect(await manager.stopScheduledTurn(session, "other")).toBe("conflict")
    expect((await reply("ordinary", scheduledPermission.id)).status).toBe(404)
    expect((await reply(session, scheduledPermission.id)).status).toBe(200)
    expect(await eventually(() => {
      const status = manager.observeScheduledTurn(session, turnId)
      return typeof status === "string" ? status : undefined
    })).toBe("completed")
    const stored = await (await app.request(`/acp/session/${session}/messages`)).json()
    expect(stored.messages.filter(({ info }: { info: { role: string } }) => info.role === "user")[0].info.id).toBe(turnId)
    expect(JSON.stringify(stored)).toContain(workspaceA)
    expect(JSON.stringify(stored)).not.toContain(workspaceB)
    expect(() => manager.startScheduledTurn(session, turnId, "replay")).toThrow()

    const later = send(session)
    const laterPermission = await eventually(() => permission.get(session))
    expect(await manager.stopScheduledTurn(session, turnId)).toBe("conflict")
    expect(permission.get(session)?.id).toBe(laterPermission.id)
    expect((await reply(session, laterPermission.id)).status).toBe(200)
    expect((await later).status).toBe(200)
    expect(manager.observeScheduledTurn(session, turnId)).toBe("completed")

    const cancelled = await manager.createSession("fixture", workspaceA, "cancelled", { scheduledMessageId: "cancel-me" })
    const stopCancelEvents = observePermissions(cancelled)
    manager.startScheduledTurn(cancelled, "cancel-me", "cancel original")
    const cancelledPermission = await eventually(() => permission.get(cancelled))
    expect(await manager.stopScheduledTurn(cancelled, "cancel-me")).toBe("requested")
    expect(await eventually(() => {
      const result = manager.observeScheduledTurn(cancelled, "cancel-me")
      return typeof result === "string" ? result : undefined
    })).toBe("aborted")
    expect((await reply(cancelled, cancelledPermission.id)).status).toBe(404)
    expect(permission.get("ordinary")?.id).toBe(ordinaryPermission.id)
    expect((await reply("ordinary", ordinaryPermission.id)).status).toBe(200)
    expect((await ordinary).status).toBe(200)

    const ambiguous = await manager.createSession("fixture", workspaceA, "unknown", { scheduledMessageId: "unknown-turn" })
    manager.startScheduledTurn(ambiguous, "unknown-turn", "FIXTURE_TRANSPORT_FAILURE")
    await eventually(() => manager.getMessages(ambiguous)?.some(({ info }) => info.finish === "error") &&
      manager.observeScheduledTurn(ambiguous, "unknown-turn") === undefined ? true : undefined)
    expect(manager.observeScheduledTurn(ambiguous, "unknown-turn")).toBeUndefined()
    stopCancelEvents()
    stopScheduleEvents()
    stopOrdinaryEvents()
    await manager.shutdown()

    const reopened = makeManager()
    expect(reopened.listAgents()[0]?.status).toBe("disconnected")
    expect(reopened.observeScheduledTurn(session, turnId)).toBe("completed")
    expect(reopened.observeScheduledTurn(cancelled, "cancel-me")).toBe("aborted")
    expect(reopened.observeScheduledTurn(ambiguous, "unknown-turn")).toBeUndefined()
    expect(await reopened.stopScheduledTurn(ambiguous, "unknown-turn")).toBe("not_active")
    expect(() => reopened.startScheduledTurn(ambiguous, "unknown-turn", "replay after restart")).toThrow()
    expect(reopened.getMessages(ambiguous)?.filter(({ info }) => info.role === "user")).toHaveLength(1)
    expect(reopened.listAgents()[0]?.status).toBe("disconnected")
  } finally {
    await Promise.all(managers.map((manager) => manager.shutdown()))
    if (previous === undefined) delete process.env.ACP_DATA_DIR
    else process.env.ACP_DATA_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)

test("AC-SCHED-022/023: ACP replies share the exact waiting budget across requests before the next scheduler tick", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uw-acp-permission-budget-")))
  const previous = process.env.ACP_DATA_DIR
  const realNow = Date.now
  process.env.ACP_DATA_DIR = join(root, "history")
  const manager = new ACPManager([config])
  const app = createServer(manager, null)
  const store = new ScheduleStore(":memory:")
  const minute = 60_000
  const start = Date.UTC(2030, 0, 1)
  let now = start
  Date.now = () => now
  const turn = "scheduled-permission-budget"
  const session = "permission-budget"
  const pending = (id: string, message: string) => {
    const observed = manager.observeScheduledTurn(id, message)
    return typeof observed === "object" ? observed.pending : []
  }
  const reply = (id: string, permissionId: string, choice = "once") => app.request(`/acp/session/${id}/permission`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionId, reply: choice }),
  })
  const service = new ScheduleService(store, {
    availabilityIssue: () => null,
    prepare: async () => { throw new Error("Unexpected submission") },
    reconcile: async () => manager.observeScheduledTurn(session, turn),
    canStopSubmitted: () => manager.isScheduledTurnActive(session, turn),
    stopSubmitted: () => manager.stopScheduledTurn(session, turn),
    now: () => now,
  })
  try {
    await manager.createSession("fixture", root, session, { scheduledMessageId: turn })
    const job = store.save({ title: "Permission budget", prompt: "Check", workspace: root,
      agentId: "acp:fixture", mode: { kind: "single" }, schedule: { kind: "daily", timeZone: "UTC", time: "17:00" } }, false, now)
    const run = store.enqueueManual(job.id, "budget", now)
    expect(store.claim(now)?.run.id).toBe(run.id)
    expect(store.recordSubmission(run.id, session, turn, now)).toBe(true)

    manager.startScheduledTurn(session, turn, "FIXTURE_SEQUENTIAL_PERMISSIONS")
    const first = await eventually(() => pending(session, turn)[0])
    await service.tick()
    now = start + 29 * minute
    // Simulate two minutes of executing between the first reply and the next
    // event by advancing the clock after resolving but before the next RPC.
    const advanceBetweenRequests = manager.subscribe(session, (event) => {
      if (event.type === "permission.replied") now += 2 * minute
    })
    expect((await reply(session, first.id)).status).toBe(200)
    advanceBetweenRequests()
    const second = await eventually(() => pending(session, turn).find(({ id }) => id !== first.id))
    const secondStartedAt = now
    const recentWaiting = manager.observeScheduledTurn(session, turn)

    now += minute + 1
    // The API must fail before any later scheduler polling can send a cancel.
    expect((await reply(session, second.id, "always")).status).toBe(404)
    expect(recentWaiting).toMatchObject({ engine: { state: "waiting", waitingSince: secondStartedAt } })
    const observation = manager.observeScheduledTurn(session, turn)
    expect(observation).toMatchObject({ engine: { state: "expired", waitedMs: 30 * minute } })
    await service.tick()
    expect(await eventually(() => manager.observeScheduledTurn(session, turn) === "aborted" ? true : undefined)).toBe(true)
    await service.tick()
    expect(store.history(job.id).at(-1)).toMatchObject({ state: "timed_out", reason: "interaction_timeout" })

    const overlap = await manager.createSession("fixture", root, "overlap", { scheduledMessageId: "overlap-turn" })
    manager.startScheduledTurn(overlap, "overlap-turn", "FIXTURE_OVERLAPPING_PERMISSIONS")
    const [a, b] = await eventually(() => {
      const requests = pending(overlap, "overlap-turn")
      return requests.length === 2 ? requests : undefined
    })
    now += 20 * minute
    expect((await reply(overlap, a!.id)).status).toBe(200)
    now += 9 * minute
    expect((await reply(overlap, b!.id)).status).toBe(200)
    expect(await eventually(() => manager.observeScheduledTurn(overlap, "overlap-turn") === "completed" ? true : undefined)).toBe(true)

    const rollback = await manager.createSession("fixture", root, "rollback", { scheduledMessageId: "rollback-turn" })
    manager.startScheduledTurn(rollback, "rollback-turn", "Permission after sleep")
    const permission = await eventually(() => pending(rollback, "rollback-turn")[0])
    now += 30 * minute - 50
    expect(manager.observeScheduledTurn(rollback, "rollback-turn")).toMatchObject({ engine: { state: "waiting" } })
    now -= minute
    await Bun.sleep(80)
    expect((await reply(rollback, permission.id)).status).toBe(404)
    expect(await manager.stopScheduledTurn(rollback, "rollback-turn")).toBe("requested")
    expect(await eventually(() => manager.observeScheduledTurn(rollback, "rollback-turn") === "aborted" ? true : undefined)).toBe(true)
  } finally {
    Date.now = realNow
    await service.close()
    await manager.shutdown()
    if (previous === undefined) delete process.env.ACP_DATA_DIR
    else process.env.ACP_DATA_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)
