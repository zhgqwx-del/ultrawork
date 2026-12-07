import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OpenCodeProfileError, type ResolvedOpenCodeProfile } from "../scheduling/opencode-profile"
import { createSchedulingRoutes } from "../scheduling/schedule-routes"
import { OpenCodePreparationError } from "../scheduling/prepare-opencode-turn"
import { ScheduleService } from "../scheduling/schedule-service"
import { ScheduleStore, type TaskDefinition } from "../scheduling/schedule-store"
import { removeScheduleFixture } from "./remove-schedule-fixture"

const due = Date.parse("2026-12-01T17:00:00Z")
const identity = { kind: "managed" as const, brandId: "ultrawork" }
const auth = { "X-Ultrawork-Schedule-Control": "d".repeat(64), "Content-Type": "application/json" }
let workspace: string
let database: string
let task: TaskDefinition
let services: ScheduleService[]

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "uw-scheduling-service-"))
  database = join(workspace, "schedules.sqlite")
  task = {
    title: "Daily",
    prompt: "Synthetic scheduled task",
    agentId: "opencode:default",
    workspace,
    mode: { kind: "single" },
    schedule: { kind: "daily", time: "17:00", timeZone: "UTC" },
  }
  services = []
})

afterEach(async () => {
  await Promise.all(services.map((service) => service.close()))
  await removeScheduleFixture(workspace)
})

test("AC-SCHED-009/011: unhydrated profile holds a due job, lost acknowledgement survives restart without resend", async () => {
  let now = due - 1000
  let reason: string | null = "profile_missing"
  let submissions = 0
  const dependencies = {
    now: () => now,
    availabilityIssue: () => reason,
    prepare: async () => ({
      sessionId: "session",
      messageId: "message",
      backendIdentity: identity,
      async submit() {
        submissions++
        throw new Error("Synthetic lost acknowledgement")
      },
    }),
    reconcile: async () => undefined,
  }
  const first = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(first)
  const job = first.store.save(task, true, now)
  now = due
  await first.tick()
  expect(first.status()).toMatchObject({ state: "unavailable", reason: "profile_missing" })
  expect(first.store.history(job.id)).toHaveLength(0)
  expect(submissions).toBe(0)
  reason = null
  await first.tick()
  expect(first.store.history(job.id)[0]).toMatchObject({ state: "submitted", reason: "submission_unknown" })
  await first.close()

  let checked = 0
  const second = new ScheduleService(new ScheduleStore(database), {
    ...dependencies,
    reconcile: async (run) => {
      checked++
      expect(run).toMatchObject({
        session_id: "session",
        message_id: "message",
        workspace,
        backend_identity: JSON.stringify(identity),
      })
      return checked === 1 ? undefined : "completed"
    },
  })
  services.push(second)
  await second.tick()
  expect(second.store.history(job.id)[0]?.state).toBe("submitted")
  await second.tick()
  expect(second.store.history(job.id)[0]?.state).toBe("completed")
  expect(submissions).toBe(1)
})

test("AC-SCHED-011: recovery confirmation is private, scoped to the restored uncertain run, and never replays it", async () => {
  let possibleOriginalWorker = true
  const sent: string[] = []
  const dependencies = {
    now: () => due,
    availabilityIssue: () => null,
    prepare: async (definition: TaskDefinition) => ({
      sessionId: `session-${definition.title}`,
      messageId: `message-${definition.title}`,
      backendIdentity: identity,
      async submit() { sent.push(definition.title) },
    }),
    reconcile: async () => undefined,
    canConfirmInterruption: async () => !possibleOriginalWorker,
  }
  const first = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(first)
  const original = first.store.save({ ...task, title: "First", agentId: "acp:fixture" }, false, due)
  const waiting = first.store.save({ ...task, title: "Second" }, false, due)
  const run = first.store.enqueueManual(original.id, "first", due)
  await first.tick()
  first.store.enqueueManual(waiting.id, "second", due)
  await expect(first.confirmInterruption(run.id)).rejects.toMatchObject({ code: "recovery_unavailable" })
  await first.close()

  const restored = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(restored)
  const app = createSchedulingRoutes(restored, auth["X-Ultrawork-Schedule-Control"])
  const confirm = (headers: HeadersInit, confirmed?: boolean) => app.request("/scheduling/confirm-interruption", {
    method: "POST", headers, body: JSON.stringify({ runId: run.id, confirmed }),
  })
  await restored.tick()
  expect(restored.store.history(original.id)[0]).toMatchObject({
    id: run.id, state: "submitted", reason: "restart_unverified", session_id: "session-First",
  })
  expect(restored.store.history(waiting.id)[0]?.state).toBe("queued")
  expect(await (await app.request("/scheduling/jobs", { headers: auth })).json()).toMatchObject({
    recoveryRun: { id: run.id, job_title: "First" },
  })
  expect(await (await app.request("/scheduling/status")).json()).not.toHaveProperty("recoveryRun")
  expect((await confirm({ "Content-Type": "application/json" }, true)).status).toBe(403)
  expect((await confirm(auth)).status).toBe(400)
  expect((await confirm(auth, true)).status).toBe(409)
  expect(sent).toEqual(["First"])

  possibleOriginalWorker = false
  expect((await confirm(auth, true)).status).toBe(200)
  expect((await confirm(auth, true)).status).toBe(409)
  expect(restored.store.history(original.id)[0]).toMatchObject({
    id: run.id, state: "interrupted", reason: "restart_confirmed_interrupted", session_id: "session-First",
  })
  expect(await (await app.request("/scheduling/jobs", { headers: auth })).json()).not.toHaveProperty("recoveryRun")
  await restored.tick()
  expect(sent).toEqual(["First", "Second"])
})

test("AC-SCHED-009/013/015: only status is public to callers without the native control credential", async () => {
  const service = new ScheduleService(new ScheduleStore(database), {
    availabilityIssue: () => null,
    now: () => due - 1000,
    prepare: async () => { throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const create = (definition: unknown, headers?: HeadersInit) => app.request("/scheduling/jobs", {
    method: "PUT", headers, body: JSON.stringify({ definition, enabled: true }),
  })
  expect((await app.request("/scheduling/status")).status).toBe(200)
  expect((await app.request("/scheduling/jobs")).status).toBe(403)
  expect((await app.request("/scheduling/jobs", { headers: { ...auth, "X-Ultrawork-Schedule-Control": "e".repeat(64) } })).status).toBe(403)
  expect((await app.request("/scheduling/history")).status).toBe(403)
  const preview = (schedule: unknown, headers?: HeadersInit) => app.request("/scheduling/preview", {
    method: "POST", headers, body: JSON.stringify({ schedule }),
  })
  expect((await preview(task.schedule)).status).toBe(403)
  expect(await (await preview(task.schedule, auth)).json()).toEqual({ nextDue: due })
  expect((await preview({ ...task.schedule, timeZone: "Wrong/Zone" }, auth)).status).toBe(422)
  expect((await create(task)).status).toBe(403)
  expect((await create({ ...task, mode: { kind: "team", memberIds: ["acp:fixture"] } }, auth)).status).toBe(422)
  expect((await create({ ...task, attachmentIds: ["fixture"] }, auth)).status).toBe(422)
  expect((await create({ ...task, schedule: { ...task.schedule, timeZone: "Invalid/Zone" } }, auth)).status).toBe(422)
  const created = await create(task, auth)
  expect(created.status).toBe(200)
  const job = await created.json() as { id: string; version: number }
  expect(await (await app.request("/scheduling/jobs", { headers: auth })).json())
    .toMatchObject({ jobs: [{ id: job.id, enabled: true, nextDue: due }] })
  expect((await app.request("/scheduling/run", {
    method: "POST", headers: auth, body: JSON.stringify({ jobId: job.id, requestKey: "fixture-run" }),
  })).status).toBe(200)
  expect(await (await app.request(`/scheduling/history?jobId=${job.id}`, { headers: auth })).json())
    .toMatchObject({ runs: [{ job_id: job.id, state: "queued", agent_id: task.agentId,
      mode_kind: "single", job_title: task.title }] })
})

test("AC-SCHED-030: homepage creation returns the saved schedule after the preview time passes", async () => {
  let now = due - 1000
  let preparations = 0
  const store = new ScheduleStore(database)
  const service = new ScheduleService(store, {
    now: () => now,
    availabilityIssue: () => null,
    prepare: async () => { preparations++; throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const creationId = "8c4e61d7-3f95-4a0b-9e13-4ba1df711a52"
  const create = (definition: TaskDefinition, id = creationId) => app.request("/scheduling/jobs", {
    method: "PUT", headers: auth, body: JSON.stringify({ definition, enabled: true, creationId: id }),
  })
  const preview = await app.request("/scheduling/preview", {
    method: "POST", headers: auth, body: JSON.stringify({ schedule: task.schedule }),
  })
  expect(await preview.json()).toEqual({ nextDue: due })
  now = due + 1000
  const response = await create(task)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    state: "saved", id: creationId, version: 1, title: task.title, enabled: true,
    nextDue: due + 86_400_000, autoPaused: false, timeZone: "UTC",
  })
  expect(store.history(creationId)).toEqual([])

  const expiredId = "2bc29488-4366-4b2b-964d-f8a36e62b265"
  const expired = await create({ ...task, schedule: { ...task.schedule, kind: "once", date: "2026-12-01" } }, expiredId)
  expect(expired.status).toBe(422)
  expect(await expired.json()).toEqual({ error: "invalid_schedule" })
  expect(await (await app.request(`/scheduling/job?jobId=${expiredId}&creation=1`, { headers: auth })).json())
    .toEqual({ state: "missing", id: expiredId })

  store.setAutoPaused(true, now)
  const pausedId = "277c38a1-4fa1-4d3d-971e-088fdf05946b"
  const paused = await create(task, pausedId)
  expect(paused.status).toBe(200)
  expect(await paused.json()).toMatchObject({ state: "saved", id: pausedId, enabled: true, autoPaused: true })
  now = due + 86_400_000
  await service.tick()
  expect(store.history(pausedId)).toEqual([])
  expect(store.history(creationId)).toEqual([])
  expect(preparations).toBe(0)
})

test("AC-SCHED-029/031: fixed-ID creation rejects a missing executor or Team member before saving", async () => {
  const configured = new Set(["acp:leader", "acp:member"])
  const store = new ScheduleStore(database)
  const service = new ScheduleService(store, {
    now: () => due - 1000,
    availabilityIssue: () => null,
    supportedModes: ["opencode", "external", "team"],
    hasConfiguredAgent: (id: string) => configured.has(id),
    prepare: async () => { throw new Error("Creation must never prepare a turn") },
    reconcile: async () => undefined,
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const id = "a4880245-64d4-4cdf-a187-cafb7d50d483"
  const submit = (definition: TaskDefinition) => app.request("/scheduling/jobs", {
    method: "PUT", headers: auth, body: JSON.stringify({ definition, enabled: true, creationId: id }),
  })
  const team = { ...task, agentId: "acp:leader", mode: { kind: "team" as const, memberIds: ["acp:member"] } }
  for (const { definition, reason } of [
    { definition: { ...team, mode: { ...team.mode, memberIds: [] } }, reason: "team_unavailable" },
    { definition: { ...team, mode: { ...team.mode, memberIds: ["acp:removed"] } }, reason: "agent_unavailable" },
    { definition: { ...team, agentId: "acp:removed" }, reason: "agent_unavailable" },
    { definition: { ...task, agentId: "acp:removed" }, reason: "agent_unavailable" },
  ]) {
    const rejected = await submit(definition)
    expect(rejected.status).toBe(422)
    expect(await rejected.json()).toEqual({ error: reason })
    expect(store.creationReceipt(id)).toEqual({ state: "missing", id })
    expect(store.history(id)).toEqual([])
  }

  const saved = await submit(team)
  expect(saved.status).toBe(200)
  const receipt = await saved.json()
  expect(receipt).toMatchObject({ state: "saved", enabled: true, id })
  configured.delete("acp:member")
  expect(await (await submit(team)).json()).toEqual(receipt)
  expect(store.jobDetail(id).definition.mode).toEqual(team.mode)
  expect(store.history(id)).toEqual([])
})

test("AC-SCHED-031: fixed creation IDs are private, survive reopen and identify edited or deleted tasks", async () => {
  const creationId = "75287cce-d6e5-4145-a45f-156d6bdaebb3"
  const otherId = "30ba21f9-71b7-47df-bb57-c2616c02348a"
  const target = { id: "target", label: "Test target", channelType: "dingtalk" }
  let listCalls = 0
  let sendCalls = 0
  let availableTarget = true
  let pausedTargetLookup!: () => void
  let releaseTargetLookup!: () => void
  const targetLookupStarted = new Promise<void>((resolve) => { pausedTargetLookup = resolve })
  const holdTargetLookup = new Promise<void>((resolve) => { releaseTargetLookup = resolve })
  const dependencies = {
    now: () => due - 1000,
    availabilityIssue: () => null,
    prepare: async () => { throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
    delivery: {
      async list() {
        listCalls++
        if (listCalls === 1) {
          pausedTargetLookup()
          await holdTargetLookup
          return []
        }
        return availableTarget ? [target] : []
      },
      async readResult() { return undefined },
      async send() { sendCalls++; return "sent" as const },
    },
  }
  const first = new ScheduleService(new ScheduleStore(database), dependencies)
  const peer = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(first, peer)
  const route = (service: ScheduleService) => createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const app = route(first)
  const storedBeforeUpgrade = first.save(task, false)
  const definition = { ...task, deliveryTargetId: target.id }
  const request = (service: ScheduleService, id: string, changes: object = {}, headers: HeadersInit = auth) =>
    route(service).request("/scheduling/jobs", {
      method: "PUT", headers, body: JSON.stringify({ definition, enabled: true, creationId: id, ...changes }),
    })
  const receiptPath = `/scheduling/job?jobId=${creationId}&creation=1`
  expect((await app.request(receiptPath)).status).toBe(403)
  expect((await request(first, creationId, {}, {})).status).toBe(403)
  expect((await request(first, creationId, { previous: storedBeforeUpgrade })).status).toBe(400)
  expect((await request(first, creationId, { enabled: false })).status).toBe(400)
  expect((await request(first, "not-a-uuid")).status).toBe(400)
  expect(await (await app.request("/scheduling/status", { headers: auth })).json()).toMatchObject({
    state: "ready", supportsCreationId: true,
  })

  const firstRequest = Promise.resolve(request(first, creationId))
  const reachedLookup = await Promise.race([targetLookupStarted.then(() => true), firstRequest.then(() => false)])
  expect(reachedLookup).toBe(true)
  const peerResponse = await request(peer, creationId)
  releaseTargetLookup()
  const responses = [await firstRequest, peerResponse]
  for (const response of responses) {
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ state: "saved", id: creationId, version: 1 })
  }
  expect(first.store.jobs().jobs).toHaveLength(2)
  expect(first.store.jobDetail(creationId).definition.deliveryTargetId).toBe(target.id)
  expect(first.store.history(creationId)).toEqual([])
  expect(sendCalls).toBe(0)
  await first.close()
  await peer.close()

  const oldLedger = new Database(database, { readonly: true })
  try {
    expect(oldLedger.query("PRAGMA user_version").get()).toEqual({ user_version: 11 })
  } finally {
    oldLedger.close()
  }
  const reopened = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(reopened)
  const reopenApp = route(reopened)
  expect(await (await reopenApp.request(receiptPath, { headers: auth })).json())
    .toMatchObject({ state: "saved", id: creationId, version: 1 })
  expect(await (await reopenApp.request(`/scheduling/job?jobId=${storedBeforeUpgrade.id}`, { headers: auth })).json())
    .toMatchObject({ ...storedBeforeUpgrade, definition: task })

  const changed = reopened.save({ ...task, title: "Edited" }, false, { id: creationId, version: 1 })
  const previousListCalls = listCalls
  availableTarget = false
  const retried = await request(reopened, creationId.toUpperCase())
  expect(retried.status).toBe(200)
  expect(await retried.json()).toMatchObject({ state: "saved", ...changed, title: "Edited", enabled: false, nextDue: null })
  expect(listCalls).toBe(previousListCalls)
  reopened.store.delete(changed)
  expect(await (await request(reopened, creationId)).json()).toEqual({ state: "deleted", id: creationId })
  expect(await (await reopenApp.request(receiptPath, { headers: auth })).json()).toEqual({ state: "deleted", id: creationId })
  expect((await reopenApp.request(`/scheduling/job?jobId=${creationId}`, { headers: auth })).status).toBe(404)

  availableTarget = true
  expect(await (await request(reopened, otherId)).json()).toMatchObject({ state: "saved", id: otherId, version: 1 })
  expect(reopened.store.jobs().jobs.map((job) => job.id)).toEqual([storedBeforeUpgrade.id, otherId])
  expect(sendCalls).toBe(0)
})

test("AC-SCHED-036: abandoning a missing creation ID wins against a delayed request and survives reopen", async () => {
  const id = "aac246cb-d166-4e8f-8ea9-84a98792377f"
  const savedId = "875bf873-e8c2-4e97-8728-c8c9bdf297fa"
  const target = { id: "fixture-target", label: "Fixture", channelType: "dingtalk" }
  let enteredPreflight!: () => void
  let releasePreflight!: () => void
  const entered = new Promise<void>((resolve) => { enteredPreflight = resolve })
  const held = new Promise<void>((resolve) => { releasePreflight = resolve })
  const dependencies = {
    now: () => due - 1000,
    availabilityIssue: () => null,
    prepare: async () => { throw new Error("Creation must never prepare a turn") },
    reconcile: async () => undefined,
    delivery: {
      async list() { enteredPreflight(); await held; return [target] },
      async readResult() { return undefined },
      async send() { throw new Error("Creation must never deliver") },
    },
  }
  function open() {
    const service = new ScheduleService(new ScheduleStore(database), dependencies)
    services.push(service)
    const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
    return {
      service,
      read: (path: string) => app.request(path, { headers: auth }),
      write: (body: object, headers: HeadersInit = auth) =>
        app.request("/scheduling/jobs", { method: "PUT", headers, body: JSON.stringify(body) }),
    }
  }
  const first = open()
  const peer = open()
  const payload = { enabled: true, creationId: id, definition: { ...task, deliveryTargetId: target.id } }
  const pending = Promise.resolve(first.write(payload))
  expect(await Promise.race([entered.then(() => true), pending.then(() => false)])).toBe(true)
  const receiptPath = `/scheduling/job?jobId=${id}&creation=1`
  try {
    expect(await (await peer.read(receiptPath)).json()).toEqual({ state: "missing", id })
    expect((await peer.write({ abandonCreationId: id }, {})).status).toBe(403)
    expect((await peer.write({ abandonCreationId: id, enabled: true })).status).toBe(400)
    const fence = await peer.write({ abandonCreationId: id.toUpperCase() })
    expect(fence.status).toBe(200)
    expect(await fence.json()).toEqual({ state: "deleted", id })
  } finally {
    releasePreflight()
    await pending
  }
  expect(await (await pending).json()).toEqual({ state: "deleted", id })
  expect(await (await peer.read(receiptPath)).json()).toEqual({ state: "deleted", id })
  expect((await peer.read(`/scheduling/job?jobId=${id}`)).status).toBe(404)
  expect(await (await peer.read("/scheduling/status")).json()).toMatchObject({
    state: "ready", supportsCreationId: true, supportsCreationRecovery: true,
  })
  expect(peer.service.store.jobs().jobs).toEqual([])
  expect(peer.service.store.history(id)).toEqual([])
  await first.service.close()
  await peer.service.close()

  const reopened = open()
  expect(await (await reopened.write(payload)).json()).toEqual({ state: "deleted", id })
  expect(await (await reopened.write({ abandonCreationId: id })).json()).toEqual({ state: "deleted", id })
  const saved = await (await reopened.write({ ...payload, creationId: savedId })).json()
  expect(saved).toMatchObject({ state: "saved", id: savedId, enabled: true })
  expect(await (await reopened.write({ abandonCreationId: savedId })).json()).toEqual(saved)
  expect(reopened.service.store.jobs().jobs).toMatchObject([{ id: savedId, enabled: true }])
  using rollback = new Database(database, { readonly: true })
  expect(rollback.query("PRAGMA user_version").get()).toEqual({ user_version: 11 })
  expect(rollback.query("SELECT enabled, deleted, next_due, definition FROM jobs WHERE id = ?").get(id)).toEqual({
    enabled: 0, deleted: 1, next_due: null, definition: "{}",
  })
})

test("AC-SCHED-036: keyed creation checks the original backend before preflight and again before committing", async () => {
  const id = "e432bbb2-7118-46e8-8c39-f04d84c70208"
  const target = { id: "fixture-target", label: "Fixture", channelType: "dingtalk" }
  const profile = (host: string): ResolvedOpenCodeProfile => {
    const baseUrl = `http://${host}.invalid`
    return {
      identity: { kind: "custom", brandId: "ultrawork", baseUrl, username: "fixture" },
      connection: { baseUrl, username: "fixture", password: "fixture-only" },
      configRoot: workspace,
    }
  }
  const original = profile("first")
  const replacement = profile("second")
  let current = replacement
  let calls = 0
  let enteredPreflight!: () => void
  let releasePreflight!: () => void
  const entered = new Promise<void>((resolve) => { enteredPreflight = resolve })
  const held = new Promise<void>((resolve) => { releasePreflight = resolve })
  const service = new ScheduleService(new ScheduleStore(database), {
    now: () => due - 1000,
    availabilityIssue: () => null,
    supportedModes: ["opencode", "external"],
    hasConfiguredAgent: (agent) => agent === "acp:fixture",
    prepare: async () => { throw new Error("Creation must never prepare a turn") },
    reconcile: async () => undefined,
    routing: { current: () => current, resolve: () => current },
    delivery: {
      async list() { calls++; enteredPreflight(); await held; return [target] },
      async readResult() { return undefined },
      async send() { throw new Error("Creation must never deliver") },
    },
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const write = (body: object) => app.request("/scheduling/jobs", {
    method: "PUT", headers: auth, body: JSON.stringify(body),
  })
  const definition = { ...task, agentId: "acp:fixture", deliveryTargetId: target.id }
  const payload = { definition, enabled: true, creationId: id, expectedBackend: original.identity }
  expect((await write({ ...payload, expectedBackend: { ...original.identity, password: "ignored" } })).status).toBe(400)
  expect((await write({ ...payload, creationId: undefined })).status).toBe(400)
  const rejected = await write(payload)
  expect(rejected.status).toBe(409)
  expect(await rejected.json()).toEqual({ error: "profile_changed" })
  expect(calls).toBe(0)
  expect(service.store.creationReceipt(id)).toEqual({ state: "missing", id })

  current = original
  const pending = Promise.resolve(write(payload))
  try {
    expect(await Promise.race([entered.then(() => true), pending.then(() => false)])).toBe(true)
    current = replacement
  } finally {
    releasePreflight()
  }
  const stale = await pending
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({ error: "profile_changed" })
  expect(service.store.jobs().jobs).toEqual([])

  // A separate confirmation against the newly selected backend can save normally.
  const confirmedId = "28c13607-667f-49c6-9ce3-ece4bc66e690"
  const confirmed = await write({ ...payload, creationId: confirmedId, expectedBackend: replacement.identity })
  expect(confirmed.status).toBe(200)
  expect(service.store.jobDetail(confirmedId).definition.backendIdentity).toEqual(replacement.identity)
  expect(service.store.history(confirmedId)).toEqual([])
})

test("AC-SCHED-019: newest accepted run is in the first page despite matching timestamps", async () => {
  const store = new ScheduleStore(":memory:")
  const service = new ScheduleService(store, {
    availabilityIssue: () => null,
    prepare: async () => { throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
  })
  services.push(service)
  const job = store.save(task, false, due)
  const accepted: string[] = []
  for (let i = 0; i < 31; i++) {
    const run = store.enqueueManual(job.id, `manual-${i}`, due)
    accepted.push(run.id)
    expect(store.claim(due)?.run.id).toBe(run.id)
    expect(store.recordSubmission(run.id, `session-${i}`, `message-${i}`, due)).toBeTrue()
    if (i < 30) store.finish(run.id, "completed", null, due)
  }

  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const response = await app.request(`/scheduling/history?jobId=${job.id}`, { headers: auth })
  expect(response.status).toBe(200)
  const { runs } = await response.json()
  expect(runs[0]).toMatchObject({ id: accepted.at(-1), state: "submitted" })
  expect(runs.map(({ id }: { id: string }) => id)).toEqual([...accepted].reverse())
})

test("AC-SCHED-005/019/022: active state and pending interaction survive skipped runs and the global history cap", async () => {
  const store = new ScheduleStore(":memory:")
  const service = new ScheduleService(store, {
    now: () => due,
    availabilityIssue: () => null,
    prepare: async () => { throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
  })
  services.push(service)
  const job = store.save(task, true, due - 1000)
  const run = store.enqueueManual(job.id, "waiting", due - 1000)
  expect(store.claim(due - 1000)?.run.id).toBe(run.id)
  expect(store.recordSubmission(run.id, "waiting-session", "waiting-message", due - 1000)).toBeTrue()
  store.recordPendingInteractions(run.id, [{ id: "permission", kind: "permission" }], due - 1000)
  expect(store.enqueueDue(due)).toBe(0)
  const newer = store.history(job.id).at(-1)!
  expect(newer).toMatchObject({ state: "skipped", reason: "overlap" })

  const other = store.save({ ...task, title: "Other task" }, false, due)
  for (let i = 0; i < 300; i++) {
    const queued = store.enqueueManual(other.id, `cancel-${i}`, due)
    store.requestStop(queued.id)
  }

  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const read = async (path: string) => {
    const response = await app.request(path, { headers: auth })
    expect(response.status).toBe(200)
    return await response.json()
  }
  const global = await read("/scheduling/history")
  const sessions = `/scheduling/sessions?workspace=${encodeURIComponent(task.workspace)}`
  expect(global.runs).toHaveLength(300)
  expect(global.runs.every(({ job_id }: { job_id: string }) => job_id === other.id)).toBeTrue()
  expect(global.pendingRuns).toMatchObject([{ id: run.id, waiting_since: due - 1000 }])
  expect((await read(`/scheduling/history?jobId=${job.id}`)).pendingRuns).toMatchObject([{ id: run.id }])
  expect((await read(`/scheduling/history?jobId=${other.id}`)).pendingRuns).toEqual([])
  expect((await read(sessions)).pendingCount).toBe(1)
  expect((await read("/scheduling/jobs")).jobs).toMatchObject([
    { id: job.id, hasActiveRun: true, latestRun: { id: newer.id, state: "skipped" } },
    { id: other.id, hasActiveRun: false, latestRun: { state: "stopped" } },
  ])
  expect((await app.request("/scheduling/run", {
    method: "POST", headers: auth, body: JSON.stringify({ jobId: job.id, requestKey: "duplicate" }),
  })).status).toBe(409)

  store.recordUnverifiedRestart(run.id)
  expect((await read("/scheduling/history")).pendingRuns).toEqual([])
  expect((await read(sessions)).pendingCount).toBe(0)
  store.clearUnverifiedRestart(run.id)
  store.recordStopIntent(run.id, "user_stop")
  expect((await read("/scheduling/history")).pendingRuns).toEqual([])
  expect((await read("/scheduling/jobs")).jobs[0].hasActiveRun).toBeTrue()
  store.finish(run.id, "stopped", null, due)
  expect((await read("/scheduling/jobs")).jobs[0].hasActiveRun).toBeFalse()
})

test("AC-SCHED-009: revoked consent never sends a prompt or blocks later scheduled work", async () => {
  let now = due - 1000
  let staged = 0
  let discarded = 0
  let calledSubmit = 0
  const service = new ScheduleService(new ScheduleStore(database), {
    now: () => now,
    availabilityIssue: () => null,
    reconcile: async () => undefined,
    prepare: async () => {
      const stage = ++staged
      const revoked = () => new OpenCodePreparationError("trial_consent_required", "synthetic revoked consent")
      return {
        sessionId: "session",
        messageId: "message",
        backendIdentity: identity,
        validateBeforeSubmit() { if (stage === 1) throw revoked() },
        discard() { discarded++ },
        async submit() {
          calledSubmit++
          if (stage === 2) throw revoked()
        },
      }
    },
  })
  services.push(service)
  const job = service.store.save(task, true, now)
  now = due
  await service.tick()
  expect(service.store.history(job.id)[0]).toMatchObject({ state: "failed", reason: "trial_consent_required" })
  expect(discarded).toBe(1)
  expect(calledSubmit).toBe(0)
  service.store.enqueueManual(job.id, "revoked-at-submit", now)
  await service.tick()
  expect(service.store.history(job.id).at(-1)).toMatchObject({ state: "failed", reason: "trial_consent_required" })
  service.store.enqueueManual(job.id, "confirmed", now)
  await service.tick()
  expect(service.store.history(job.id).at(-1)?.state).toBe("submitted")
  expect(calledSubmit).toBe(2)
})

test("AC-SCHED-011: shutdown while preparing a turn neither sends it nor replays it on restart", async () => {
  let now = due - 1000
  let releasePrepare!: () => void
  let startedPrepare!: () => void
  const mayPrepare = new Promise<void>((resolve) => { releasePrepare = resolve })
  const preparing = new Promise<void>((resolve) => { startedPrepare = resolve })
  let discarded = 0
  let submissions = 0
  const dependencies = {
    now: () => now,
    availabilityIssue: () => null,
    reconcile: async () => undefined,
    prepare: async () => {
      startedPrepare()
      await mayPrepare
      return {
        sessionId: "session",
        messageId: "message",
        backendIdentity: identity,
        discard() { discarded++ },
        async submit() { submissions++ },
      }
    },
  }
  const first = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(first)
  const job = first.store.save(task, true, now)
  now = due
  const ticking = first.tick()
  await preparing
  const closing = first.close()
  releasePrepare()
  await Promise.all([ticking, closing])
  const restarted = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(restarted)
  await restarted.tick()
  expect(restarted.store.history(job.id)).toMatchObject([{ state: "interrupted", reason: "restart" }])
  expect(submissions).toBe(0)
  expect(discarded).toBe(1)
})

test("AC-SCHED-011: legacy submitted runs without a known backend remain held across the schema upgrade", async () => {
  const legacy = new Database(database)
  legacy.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, version INTEGER NOT NULL,
      scheduled_at INTEGER, request_key TEXT, accepted_at INTEGER NOT NULL,
      deadline INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, missed_through INTEGER,
      session_id TEXT, message_id TEXT, stop_requested INTEGER NOT NULL DEFAULT 0,
      UNIQUE(job_id, scheduled_at), UNIQUE(job_id, request_key)
    );
    INSERT INTO runs (id, job_id, version, accepted_at, deadline, state, session_id, message_id)
      VALUES ('legacy-run', 'legacy-job', 1, 1, 2, 'submitted', 'session', 'message');
    PRAGMA user_version = 1;
  `)
  legacy.close()
  const service = new ScheduleService(new ScheduleStore(database), {
    now: () => due,
    availabilityIssue: () => null,
    reconcile: async (run) => {
      expect(run).toMatchObject({ id: "legacy-run", backend_identity: null, workspace: null })
      return undefined
    },
    prepare: async () => { throw new Error("Unexpected prompt") },
  })
  services.push(service)
  await service.tick()
  expect(service.store.submitted()?.id).toBe("legacy-run")
  expect(service.store.recordSubmission("legacy-run", "wrong", "wrong", due)).toBe(false)
})

test("AC-SCHED-022: pending interaction and cumulative wait survive a scheduler restart", async () => {
  let now = due
  let observed: Awaited<ReturnType<ConstructorParameters<typeof ScheduleService>[1]["reconcile"]>>
  let sent = 0
  const dependencies = {
    now: () => now,
    availabilityIssue: () => null,
    prepare: async () => ({
      sessionId: "session", messageId: "message", backendIdentity: identity,
      async submit() { sent++ },
    }),
    reconcile: async () => observed,
  }
  const first = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(first)
  const job = first.store.save(task, false, now)
  const run = first.store.enqueueManual(job.id, "wait", now)
  await first.tick()
  now += 3000
  const waitStart = now
  observed = { pending: [{ kind: "permission", id: "per_one" }, { kind: "question", id: "que_one" }] }
  await first.tick()
  expect(first.store.history(job.id)[0]).toMatchObject({
    id: run.id, submitted_at: due, waiting_since: waitStart, waiting_ms: 0,
    pending_interactions: JSON.stringify(observed.pending), state: "submitted",
  })
  await first.close()
  const restarted = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(restarted)
  now += 19_000
  observed = undefined
  await restarted.tick()
  expect(restarted.store.history(job.id)[0]).toMatchObject({ waiting_since: waitStart, waiting_ms: 0 })
  observed = { pending: [{ kind: "question", id: "que_one" }] }
  await restarted.tick()
  expect(restarted.store.history(job.id)[0]).toMatchObject({
    waiting_since: waitStart, pending_interactions: JSON.stringify(observed.pending),
  })
  now += 1000
  observed = { pending: [] }
  await restarted.tick()
  expect(restarted.store.history(job.id)[0]).toMatchObject({
    state: "submitted", waiting_since: null, waiting_ms: 20_000, pending_interactions: null,
  })
  now += 1000
  observed = { pending: [{ kind: "permission", id: "per_two" }] }
  await restarted.tick()
  now += 2000
  observed = "completed"
  await restarted.tick()
  expect(restarted.store.history(job.id)[0]).toMatchObject({
    state: "completed", waiting_since: null, waiting_ms: 22_000, pending_interactions: null,
  })
  expect(sent).toBe(1)
})

test("AC-SCHED-023: native stop blocks a pending submission and rejects a session-wide stop after submission", async () => {
  let sent = 0
  const service = new ScheduleService(new ScheduleStore(database), {
    now: () => due,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "session", messageId: "message", async submit() { sent++ } }),
    reconcile: async () => undefined,
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const job = service.store.save(task, false, due)
  const queued = service.store.enqueueManual(job.id, "stop-queued", due)
  const stop = (runId: string, headers?: HeadersInit) => app.request("/scheduling/stop", {
    method: "POST", headers, body: JSON.stringify({ runId }),
  })
  expect((await stop(queued.id)).status).toBe(403)
  expect((await stop(queued.id, auth)).status).toBe(200)
  expect((await stop(queued.id, auth)).status).toBe(200)
  await service.tick()
  expect(sent).toBe(0)
  expect(service.store.history(job.id)[0]).toMatchObject({ id: queued.id, state: "stopped" })
  const submitted = service.store.enqueueManual(job.id, "already-sent", due)
  await service.tick()
  const denied = await stop(submitted.id, auth)
  expect(denied.status).toBe(409)
  expect(await denied.json()).toEqual({ error: "active_stop_unavailable" })
  expect(service.store.submitted()).toMatchObject({ id: submitted.id, state: "submitted", stop_requested: 0 })
  expect(sent).toBe(1)
})

test("AC-SCHED-023: accepted stop keeps capacity until the original turn is proven terminated", async () => {
  let observed: "aborted" | undefined
  const cancelled: string[] = []
  const service = new ScheduleService(new ScheduleStore(database), {
    now: () => due,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "session", messageId: "original", async submit() {} }),
    reconcile: async () => observed,
    canStopSubmitted: () => true,
    stopSubmitted: async (run) => { cancelled.push(run.message_id!); return "requested" },
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const job = service.store.save(task, false, due)
  const run = service.store.enqueueManual(job.id, "stop-target", due)
  await service.tick()
  const stop = await app.request("/scheduling/stop", {
    method: "POST", headers: auth, body: JSON.stringify({ runId: run.id }),
  })
  expect(stop.status).toBe(200)
  await service.tick()
  expect(cancelled).toEqual(["original"])
  expect(service.store.submitted()).toMatchObject({ id: run.id, stop_requested: 1, reason: "stopping" })
  await service.tick()
  expect(cancelled).toEqual(["original"])
  observed = "aborted"
  await service.tick()
  expect(service.store.history(job.id)[0]).toMatchObject({ state: "stopped", reason: "user_stop" })
  expect(service.store.submitted()).toBeNull()
})

test("AC-SCHED-022/023: exact cumulative wait boundary survives restart and lost stop response", async () => {
  let now = due
  let shouldEnd = false
  let pending = [{ kind: "question" as const, id: "first" }]
  let prompts = 0
  const attempts: string[] = []
  const dependencies = {
    now: () => now,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "session", messageId: "original", async submit() { prompts++ } }),
    async reconcile() { return shouldEnd ? "aborted" as const : { pending } },
    canStopSubmitted: () => true,
    async stopSubmitted(run: { message_id: string | null }) {
      attempts.push(run.message_id!)
      if (attempts.length === 1) throw new Error("lost response")
      if (attempts.length === 2) return "not_active" as const
      return "requested" as const
    },
  }
  const first = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(first)
  const job = first.store.save(task, false, now)
  const run = first.store.enqueueManual(job.id, "expire", now)
  await first.tick()
  await first.tick()
  now += 12 * 60_000
  pending = []
  await first.tick()
  now += 3 * 60_000
  pending = [{ kind: "question", id: "second" }]
  await first.tick()
  now += 18 * 60_000 - 1
  await first.tick()
  expect(attempts).toEqual([])
  await first.close()
  const second = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(second)
  now++
  await second.tick()
  expect(attempts).toEqual(["original"])
  expect(second.store.submitted()).toMatchObject({ id: run.id, stop_reason: "interaction_timeout", reason: "stop_unknown" })
  await second.close()

  const restarted = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(restarted)
  await restarted.tick()
  expect(restarted.store.submitted()).toMatchObject({ stop_reason: "interaction_timeout", reason: "stop_unknown" })
  await restarted.tick()
  expect(restarted.store.submitted()).toMatchObject({ stop_reason: "interaction_timeout", reason: "stopping" })
  expect(attempts).toEqual(["original", "original", "original"])
  shouldEnd = true
  await restarted.tick()
  expect(restarted.store.history(job.id)[0]).toMatchObject({ state: "timed_out", reason: "interaction_timeout" })
  expect(prompts).toBe(1)
})

test("AC-SCHED-023: an unsupported backend cannot fall back to session-wide cancellation at a deadline", async () => {
  let now = due
  const stop = mock(async () => "requested" as const)
  const service = new ScheduleService(new ScheduleStore(database), {
    now: () => now,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "external", messageId: "original", async submit() {} }),
    reconcile: async () => undefined,
    canStopSubmitted: () => false,
    stopSubmitted: stop,
  })
  services.push(service)
  const job = service.store.save(task, false, now)
  const run = service.store.enqueueManual(job.id, "unavailable", now)
  await service.tick()
  now += 15 * 60_000
  await service.tick()
  expect(stop).not.toHaveBeenCalled()
  expect(service.store.submitted()).toMatchObject({ id: run.id, reason: "stop_unavailable", stop_reason: "execution_timeout" })
  expect(() => service.store.enqueueManual(job.id, "blocked-by-unverified", now)).toThrow(/active/)
})

test("AC-SCHED-025: uncertain delivery can retry independently without sending the task again", async () => {
  const target = { id: "fixture-target", label: "Work · Review room", channelType: "feishu" }
  let prompts = 0
  const sends: [string, string][] = []
  const dependencies = {
    now: () => due,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "daemon-session", messageId: "original", async submit() { prompts++ } }),
    reconcile: async () => "completed" as const,
    delivery: {
      list: async () => [target],
      readResult: async () => "Exact scheduled result",
      async send(id: string, text: string) {
        sends.push([id, text]);
        if (sends.length === 1) throw new Error("lost receipt")
        return "sent" as const
      },
    },
  }
  const service = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  expect(await (await app.request("/scheduling/delivery-targets", { headers: auth })).json()).toEqual({ targets: [target] })
  const saved = await app.request("/scheduling/jobs", { method: "PUT", headers: auth,
    body: JSON.stringify({ enabled: false, definition: { ...task, deliveryTargetId: target.id } }) })
  expect(saved.status).toBe(200)
  const job = await saved.json() as { id: string }
  const run = service.store.enqueueManual(job.id, "result-delivery", due, true)
  await service.tick()
  await service.tick()
  await service.tick()
  expect(service.store.history(job.id)[0]).toMatchObject({ state: "completed", delivery_state: "unknown" })
  expect(sends).toEqual([[target.id, "Exact scheduled result"]])
  await service.close()
  const restarted = new ScheduleService(new ScheduleStore(database), dependencies)
  services.push(restarted)
  await restarted.tick()
  expect(sends).toHaveLength(1)
  const restored = createSchedulingRoutes(restarted, auth["X-Ultrawork-Schedule-Control"])
  const retry = await restored.request("/scheduling/delivery/retry", { method: "POST", headers: auth,
    body: JSON.stringify({ runId: run.id }) })
  expect(retry.status).toBe(200)
  await restarted.tick()
  expect(restarted.store.history(job.id)[0]).toMatchObject({ state: "completed", delivery_state: "sent" })
  expect(sends).toHaveLength(2)
  expect(prompts).toBe(1)
})

test("AC-SCHED-018: only definite recurring automatic failures pause that task version", async () => {
  let now = due - 1000
  const day = 86_400_000
  const service = new ScheduleService(new ScheduleStore(":memory:"), {
    now: () => now,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "session", messageId: "original", async submit() {} }),
    reconcile: async () => "failed",
  })
  services.push(service)
  const job = service.store.save(task, true, now)
  service.store.enqueueManual(job.id, "failed-trial", now)
  await service.tick()
  await service.tick()
  for (let index = 0; index < 3; index++) {
    now = due + index * day
    await service.tick()
    await service.tick()
    expect(service.store.jobs().jobs[0]).toMatchObject({ enabled: index < 2 })
  }
  expect(service.store.jobs().jobs[0]).toMatchObject({ id: job.id, pauseReason: "failure_threshold", nextDue: null })
  service.store.setEnabled(job, true, now)
  expect(service.store.jobs().jobs[0]).toMatchObject({ enabled: true, pauseReason: null, nextDue: now + day })
})

test("AC-SCHED-023: active time excludes a completed wait and natural completion wins a stop race", async () => {
  let now = due
  let outcome: "completed" | { pending: { kind: "permission"; id: string }[] } = { pending: [] }
  const stopped = mock(async () => "conflict" as const)
  const service = new ScheduleService(new ScheduleStore(":memory:"), {
    now: () => now,
    availabilityIssue: () => null,
    prepare: async () => ({ sessionId: "session", messageId: "original", async submit() {} }),
    reconcile: async () => outcome,
    canStopSubmitted: () => true,
    stopSubmitted: stopped,
  })
  services.push(service)
  const job = service.store.save(task, false, now)
  service.store.enqueueManual(job.id, "active", now)
  await service.tick()
  now += 5 * 60_000
  outcome = { pending: [{ kind: "permission", id: "edit" }] }
  await service.tick()
  now += 20 * 60_000
  outcome = { pending: [] }
  await service.tick()
  now += 10 * 60_000 - 1
  await service.tick()
  expect(stopped).not.toHaveBeenCalled()
  now++
  await service.tick()
  expect(stopped).toHaveBeenCalledTimes(1)
  expect(service.store.submitted()).toMatchObject({ reason: "stop_unknown", stop_reason: "execution_timeout" })
  outcome = "completed"
  await service.tick()
  expect(service.store.history(job.id)[0]).toMatchObject({ state: "completed", reason: null })
})

test("AC-SCHED-009/024: explicit save binds the authorized backend until the user re-saves", async () => {
  let now = due - 1000
  let attempts = 0
  const seenPasswords: string[] = []
  const managed: ResolvedOpenCodeProfile = {
    identity,
    connection: { baseUrl: "http://127.0.0.1:1", username: "managed", password: "local-test" },
    configRoot: workspace,
  }
  const custom: ResolvedOpenCodeProfile = {
    identity: { kind: "custom", brandId: "ultrawork", baseUrl: "http://127.0.0.1:2", username: "other" },
    connection: { baseUrl: "http://127.0.0.1:2", username: "other", password: "fixture-custom" },
    configRoot: workspace,
  }
  let selected = managed
  const service = new ScheduleService(new ScheduleStore(":memory:"), {
    now: () => now,
    availabilityIssue: () => null,
    supportedModes: ["opencode", "external", "team"],
    routing: {
      current: () => selected,
      resolve: (stored) => {
        if (JSON.stringify(stored) !== JSON.stringify(selected.identity)) {
          throw new OpenCodeProfileError("profile_changed", "Synthetic different backend")
        }
        return selected
      },
    },
    prepare: async (_definition, current) => {
      attempts++
      expect(current).toBe(selected)
      seenPasswords.push(current!.connection.password)
      return {
        sessionId: "session",
        messageId: "message",
        backendIdentity: current!.identity,
        async submit() {},
      }
    },
    reconcile: async () => "completed",
  })
  services.push(service)
  const app = createSchedulingRoutes(service, auth["X-Ultrawork-Schedule-Control"])
  const put = (definition: unknown, previous?: unknown) => app.request("/scheduling/jobs", {
    method: "PUT", headers: auth, body: JSON.stringify({ definition, enabled: true, previous }),
  })
  const saved = await put({ ...task, backendIdentity: { ...custom.identity, password: "untrusted" } })
  expect(saved.status).toBe(200)
  const first = await saved.json() as { id: string; version: number }
  expect(service.store.jobs().jobs[0]?.definition.backendIdentity).toEqual(identity)

  selected = custom
  const unsupported = await put({ ...task, agentId: "acp:fixture", mode: { kind: "team", memberIds: [task.agentId] } })
  expect(unsupported.status).toBe(422)
  expect(await unsupported.json()).toEqual({ error: "team_unavailable" })
  expect(service.store.jobs().jobs).toHaveLength(1)
  const updateEnabled = (job: { id: string; version: number }, enabled: boolean) =>
    app.request("/scheduling/enable", { method: "PUT", headers: auth, body: JSON.stringify({ ...job, enabled }) })
  const paused = await updateEnabled(first, false)
  expect(paused.status).toBe(200)
  const pausedVersion = await paused.json() as typeof first
  expect(service.store.jobs().jobs[0]?.definition.backendIdentity).toEqual(identity)
  const resumed = await updateEnabled(pausedVersion, true)
  expect(resumed.status).toBe(200)
  const resumedVersion = await resumed.json() as typeof first
  expect(service.store.jobs().jobs[0]?.definition.backendIdentity).toEqual(identity)
  now = due
  await service.tick()
  expect(service.store.history(first.id)).toMatchObject([{ state: "failed", reason: "profile_changed" }])
  expect(attempts).toBe(0)
  const manual = (requestKey: string) => app.request("/scheduling/run", {
    method: "POST", headers: auth, body: JSON.stringify({ jobId: first.id, requestKey }),
  })
  expect((await manual("mismatch")).status).toBe(200)
  await service.tick()
  expect(service.store.history(first.id).at(-1)).toMatchObject({ state: "failed", reason: "profile_changed" })
  expect(attempts).toBe(0)

  const rebound = await put({ ...task, backendIdentity: identity }, resumedVersion)
  expect(rebound.status).toBe(200)
  expect(service.store.jobs().jobs[0]?.definition.backendIdentity).toEqual(custom.identity)
  const payload = JSON.stringify([service.store.jobs(), service.store.jobDetail(first.id)])
  expect(payload).not.toContain("local-test")
  expect(payload).not.toContain("fixture-custom")
  expect(payload).not.toContain("untrusted")
  selected = { ...custom, connection: { ...custom.connection, password: "rotated" } }
  expect((await manual("with-rotation")).status).toBe(200)
  await service.tick()
  expect(service.store.history(first.id).at(-1)).toMatchObject({ state: "submitted" })
  expect(seenPasswords).toEqual(["rotated"])
})

test("AC-SCHED-009: legacy jobs without a saved backend require explicit re-save", async () => {
  let now = due - 1000
  const store = new ScheduleStore(database)
  const saved = store.save(task, true, now)
  let resolved = 0
  let prepared = 0
  const service = new ScheduleService(store, {
    now: () => now,
    availabilityIssue: () => null,
    routing: {
      current() { throw new Error("Unexpected save") },
      resolve() { resolved++; throw new Error("Unexpected rebind") },
    },
    prepare: async () => { prepared++; throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
  })
  services.push(service)
  now = due
  await service.tick()
  expect(store.history(saved.id)).toMatchObject([{ state: "failed", reason: "profile_unbound" }])
  expect(resolved).toBe(0)
  expect(prepared).toBe(0)
})
