import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_BRAND, resolveIdentity } from "@agent/brand"
import { resolveOpenCodeProfile, resolveOpenCodeProfileForRun, resolveOpenCodeProfileForTask } from "../scheduling/opencode-profile"
import { prepareOpenCodeTurn } from "../scheduling/prepare-opencode-turn"
import { createSchedulingRoutes } from "../scheduling/schedule-routes"
import { ScheduleService } from "../scheduling/schedule-service"
import { ScheduleStore, type TaskDefinition } from "../scheduling/schedule-store"
import { startDueRun } from "../scheduling/start-due-run"

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  cleanups.length = 0
})

function managedBrand(brandId = "ultrawork") {
  const root = mkdtempSync(join(tmpdir(), "scheduled-profile-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const identity = brandId === "ultrawork" ? DEFAULT_BRAND : resolveIdentity({ brandId, productName: "MyWork" })
  const appRoot = join(root, `.${identity.namespace}`)
  const configRoot = join(root, "config", identity.namespace)
  mkdirSync(configRoot, { recursive: true })
  const env = {
    ULTRAWORK_BRAND_MANAGED: "1",
    ULTRAWORK_BRAND_CONTEXT: JSON.stringify({
      schemaVersion: 1, identity, appRoot, configRoot, instanceId: "test-instance",
      dataRoot: join(root, "data", identity.namespace),
      cacheRoot: join(root, "cache", identity.namespace),
      stateRoot: join(root, "state", identity.namespace),
      skillsRoot: join(configRoot, "skills"),
      portsRegistryPath: join(appRoot, "run", "ports.json"),
    }),
    OPENCODE_BASE_URL: "http://127.0.0.1:11749",
    ULTRAWORK_SIDECAR_USERNAME: "managed-user",
    OPENCODE_SERVER_PASSWORD: "managed-password",
  }
  const profilePath = join(configRoot, "opencode-profile.json")
  return {
    env,
    root,
    configRoot,
    profile: (profile: unknown) => writeFileSync(profilePath, JSON.stringify({ schemaVersion: 1, profile }), { mode: 0o600 }),
    rawProfile: (raw: string) => writeFileSync(profilePath, raw, { mode: 0o600 }),
    consent: (raw: string) => writeFileSync(join(configRoot, "free-trial-consent.json"), raw),
  }
}

function task(workspace: string, overrides: Partial<TaskDefinition> = {}): TaskDefinition {
  return {
    title: "Scheduled report", prompt: "Summarize this workspace", workspace,
    mode: { kind: "single" }, agentId: "opencode:default",
    schedule: { kind: "daily", timeZone: "UTC", time: "10:00" },
    ...overrides,
  }
}

const paidProvider = {
  id: "fixture", name: "Fixture",
  models: { paid: { id: "paid", name: "Paid", cost: { input: 1, output: 1 } } },
}
const freeProvider = {
  id: "opencode", name: "OpenCode",
  models: { free: { id: "free", name: "Free", cost: { input: 0, output: 0 } } },
}

interface Command {
  path: string
  directory: string
  body: Record<string, unknown>
}

function openCodeFixture({
  username, password, workspace, prefix = "", model = "fixture/paid", smallModel,
  providers = [paidProvider], name, reportedWorkspace = workspace,
  beforeProviders, onCreate, onDiscard, discardStatus = 200, promptStatus = 204,
}: {
  username: string
  password: string
  workspace: string
  prefix?: string
  model?: string
  smallModel?: string
  reportedWorkspace?: string
  providers?: Array<typeof paidProvider | typeof freeProvider>
  name: string
  beforeProviders?: () => Promise<void>
  onCreate?: () => void
  onDiscard?: () => void
  discardStatus?: number
  promptStatus?: number
}) {
  mkdirSync(workspace, { recursive: true })
  const commands: Command[] = []
  const sessionId = `ses_${name}`
  let requestCount = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      requestCount++
      const path = new URL(req.url).pathname
      if (req.headers.get("authorization") !== `Basic ${btoa(`${username}:${password}`)}`) {
        return new Response(null, { status: 401 })
      }
      const directory = decodeURIComponent(req.headers.get("x-opencode-directory") ?? "")
      if (directory !== workspace) return new Response(null, { status: 422 })
      if (req.method === "GET" && path === `${prefix}/config`) {
        return Response.json({ model, small_model: smallModel })
      }
      if (req.method === "GET" && path === `${prefix}/provider`) {
        await beforeProviders?.()
        return Response.json({ all: providers, connected: providers.map((p) => p.id) })
      }
      if (path === `${prefix}/session/${sessionId}/discard_empty` && req.method === "POST") {
        commands.push({ path, directory, body: await req.json() as Record<string, unknown> })
        onDiscard?.()
        return Response.json(discardStatus === 200, { status: discardStatus })
      }
      if (path === `${prefix}/session/${sessionId}` && req.method === "DELETE") {
        commands.push({ path, directory, body: {} })
        return Response.json(true)
      }
      if (req.method === "POST" && (path === `${prefix}/session` || path === `${prefix}/session/${sessionId}/prompt_async` ||
        path === `${prefix}/session/${sessionId}/scheduled_prompt_async`)) {
        const body = await req.json() as Record<string, unknown>
        commands.push({ path, directory, body })
        if (path.endsWith("prompt_async")) return new Response(null, { status: promptStatus })
        onCreate?.()
        return Response.json({
          id: sessionId, directory: reportedWorkspace, title: body.title, slug: "scheduled-report",
          time: { created: 123, updated: 124 },
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  cleanups.push(() => { void server.stop(true) })
  return {
    baseUrl: `http://127.0.0.1:${server.port}${prefix}`,
    commands,
    requestCount: () => requestCount,
    sessionId,
  }
}

it("AC-SCHED-030/031: creation checks the selected workspace model and preserves confirmed receipts", async () => {
  const brand = managedBrand()
  const workspace = join(brand.root, "creation-model-workspace")
  let beforeProviders: (() => Promise<void>) | undefined
  const server = openCodeFixture({
    name: "creation_model", username: "managed-user", password: "managed-password", workspace,
    async beforeProviders() { await beforeProviders?.() },
  })
  brand.profile({ kind: "managed" })
  brand.env.OPENCODE_BASE_URL = server.baseUrl
  const current = () => resolveOpenCodeProfile(brand.env)
  const start = Date.parse("2026-12-01T09:00:00Z")
  let now = start
  const service = new ScheduleService(new ScheduleStore(":memory:"), {
    now: () => now,
    availabilityIssue: () => null,
    routing: { current, resolve: current },
    prepare: async () => { throw new Error("Creation must never prepare a turn") },
    reconcile: async () => undefined,
  })
  const token = "b".repeat(64)
  const app = createSchedulingRoutes(service, token)
  const id = "e81cada9-11a0-48b8-bc11-8f280b78e2f4"
  const submit = (definition: TaskDefinition) => app.request("/scheduling/jobs", {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Ultrawork-Schedule-Control": token },
    body: JSON.stringify({ definition, enabled: true, creationId: id }),
  })
  async function changeBeforeCommit(definition: TaskDefinition, change: () => void): Promise<Response> {
    let providerRequested!: () => void
    let releaseProviders!: () => void
    const requested = new Promise<void>((resolve) => { providerRequested = resolve })
    const release = new Promise<void>((resolve) => { releaseProviders = resolve })
    beforeProviders = async () => {
      providerRequested()
      await release
    }
    const pending = Promise.resolve(submit(definition))
    try {
      expect(await Promise.race([requested.then(() => true), pending.then(() => false)])).toBe(true)
      change()
    } finally {
      releaseProviders()
      beforeProviders = undefined
    }
    return pending
  }
  try {
    const expired = await submit(task(workspace, {
      model: "fixture/unavailable", schedule: { kind: "once", date: "2026-11-30", time: "10:00", timeZone: "UTC" },
    }))
    expect(expired.status).toBe(422)
    expect(await expired.json()).toEqual({ error: "invalid_schedule" })
    expect(server.requestCount()).toBe(0)

    const unavailable = await submit(task(workspace, { model: "fixture/unavailable" }))
    expect(unavailable.status).toBe(422)
    expect(await unavailable.json()).toEqual({ error: "model_unavailable" })
    expect(service.store.creationReceipt(id)).toEqual({ state: "missing", id })

    const expiredDuringValidation = await changeBeforeCommit(task(workspace, {
      schedule: { kind: "once", date: "2026-12-01", time: "10:00", timeZone: "UTC" },
    }), () => { now = Date.parse("2026-12-01T10:00:00Z") })
    expect(expiredDuringValidation.status).toBe(422)
    expect(await expiredDuringValidation.json()).toEqual({ error: "invalid_schedule" })
    expect(service.store.creationReceipt(id)).toEqual({ state: "missing", id })

    now = start
    const changedBackend = await changeBeforeCommit(task(workspace), () => {
      brand.profile({ kind: "custom", baseUrl: "http://127.0.0.1:1", username: "different", password: "" })
    })
    expect(changedBackend.status).toBe(409)
    expect(await changedBackend.json()).toEqual({ error: "profile_changed" })
    expect(service.store.creationReceipt(id)).toEqual({ state: "missing", id })

    brand.profile({ kind: "managed" })
    const saved = await submit(task(workspace))
    expect(saved.status).toBe(200)
    const receipt = await saved.json()
    expect(receipt).toMatchObject({ state: "saved", enabled: true, id })
    const requestsAfterSave = server.requestCount()
    expect(requestsAfterSave).toBe(8)
    expect(await (await submit(task(workspace, { model: "fixture/unavailable" }))).json()).toEqual(receipt)
    expect(server.requestCount()).toBe(requestsAfterSave)
    expect(server.commands).toEqual([])
    expect(service.store.history(id)).toEqual([])
  } finally {
    await service.close()
  }
})

describe("scheduled OpenCode backend identity", () => {
  it("AC-SCHED-009/013: needs a valid host profile for the selected brand", () => {
    const ultrawork = managedBrand()
    const mywork = managedBrand("mywork")
    ultrawork.profile({ kind: "managed" })
    expect(resolveOpenCodeProfile(ultrawork.env).identity).toEqual({ kind: "managed", brandId: "ultrawork" })
    expect(() => resolveOpenCodeProfile(mywork.env)).toThrow("not initialized")
    mywork.rawProfile("invalid-json")
    expect(() => resolveOpenCodeProfile(mywork.env)).toThrow("invalid")
  })

  it("AC-SCHED-009: keeps managed identity across port changes and only recovers the original custom account", () => {
    const brand = managedBrand()
    brand.profile({ kind: "managed" })
    const managed = resolveOpenCodeProfile(brand.env)
    brand.env.OPENCODE_BASE_URL = "http://127.0.0.1:11750"
    expect(resolveOpenCodeProfileForRun(managed.identity, brand.env).connection.baseUrl)
      .toEqual(brand.env.OPENCODE_BASE_URL)
    brand.profile({ kind: "custom", baseUrl: "https://example.test/prefix/", username: "user", password: "first" })
    const custom = resolveOpenCodeProfile(brand.env)
    expect(custom.identity).toEqual({ kind: "custom", brandId: "ultrawork", baseUrl: "https://example.test/prefix", username: "user" })
    expect(resolveOpenCodeProfileForRun(managed.identity, brand.env).connection.baseUrl).toBe(brand.env.OPENCODE_BASE_URL)
    expect(() => resolveOpenCodeProfileForTask(managed.identity, brand.env)).toThrow("changed")
    brand.profile({ ...custom.identity, password: "second", brandId: undefined })
    expect(resolveOpenCodeProfileForRun(custom.identity, brand.env).connection.password).toBe("second")
    brand.profile({ ...custom.identity, username: "different", password: "second", brandId: undefined })
    expect(() => resolveOpenCodeProfileForRun(custom.identity, brand.env)).toThrow("changed")
    expect(() => resolveOpenCodeProfileForTask(custom.identity, brand.env)).toThrow("changed")
    brand.profile({ kind: "managed" })
    expect(() => resolveOpenCodeProfileForRun(custom.identity, brand.env)).toThrow("changed")
  })

  it("AC-SCHED-009: rejects ambiguous credentials and unsafe custom addresses", () => {
    const brand = managedBrand()
    for (const baseUrl of ["ftp://localhost", "https://example.test#hidden", "https://user@example.test", "http://example.test/?secret=abc", "https://@example.test"]) {
      brand.profile({ kind: "custom", baseUrl, username: "", password: "" })
      expect(() => resolveOpenCodeProfile(brand.env)).toThrow("invalid")
    }
    brand.profile({ kind: "custom", baseUrl: "https://example.test", username: "", password: brand.env.OPENCODE_SERVER_PASSWORD })
    expect(() => resolveOpenCodeProfile(brand.env)).toThrow("invalid")
    writeFileSync(join(brand.configRoot, "sidecar-auth.json"), JSON.stringify({ password: "old-managed" }))
    brand.profile({ kind: "custom", baseUrl: "https://example.test", username: "", password: "old-managed" })
    expect(() => resolveOpenCodeProfile(brand.env)).toThrow("invalid")
    brand.profile({ kind: "custom", baseUrl: "https://example.test", username: "", password: "" })
    expect(resolveOpenCodeProfile(brand.env).connection.password).toBe("")
  })
})

describe("scheduled OpenCode preparation", () => {
  it("AC-SCHED-005: discards a fresh session on the pinned backend when a task edit wins before submission", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const store = new ScheduleStore(":memory:")
    cleanups.push(() => store.close())
    const savedAt = Date.UTC(2026, 0, 2, 9)
    const due = Date.UTC(2026, 0, 2, 10)
    const definition = task(workspace)
    const saved = store.save(definition, true, savedAt)
    const server = openCodeFixture({
      name: "edited", username: "managed-user", password: "managed-password", workspace,
      onCreate: () => store.save({ ...definition, title: "Edited report" }, true, due, saved),
    })
    brand.profile({ kind: "managed" })
    brand.env.OPENCODE_BASE_URL = server.baseUrl
    const profile = resolveOpenCodeProfile(brand.env)

    expect(await startDueRun(store, (input) => prepareOpenCodeTurn(input, profile), () => due))
      .toMatchObject({ state: "invalidated" })
    expect(server.commands).toEqual([
      { path: "/session", directory: workspace, body: { title: definition.title } },
      {
        path: `/session/${server.sessionId}/discard_empty`, directory: workspace,
        body: { directory: workspace, title: definition.title, slug: "scheduled-report", createdAt: 123, updatedAt: 124 },
      },
    ])
  })

  it("AC-SCHED-023: stop before submission stays stopped even when guarded cleanup fails", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const store = new ScheduleStore(":memory:")
    cleanups.push(() => store.close())
    const due = Date.UTC(2026, 0, 2, 10)
    const saved = store.save(task(workspace), true, due - 60_000)
    let stop = true
    const server = openCodeFixture({
      name: "stopped", username: "managed-user", password: "managed-password", workspace, discardStatus: 503,
      onCreate: () => {
        if (stop) store.requestStop(store.history(saved.id)[0].id)
      },
    })
    brand.profile({ kind: "managed" })
    brand.env.OPENCODE_BASE_URL = server.baseUrl
    const prepare = (input: TaskDefinition) => prepareOpenCodeTurn(input, resolveOpenCodeProfile(brand.env))
    expect(await startDueRun(store, prepare, () => due)).toMatchObject({ state: "invalidated" })
    expect(store.history(saved.id)[0]).toMatchObject({ state: "stopped", reason: "user_stop", session_id: null })
    expect(server.commands.map(({ path }) => path)).toEqual(["/session", `/session/${server.sessionId}/discard_empty`])

    stop = false
    expect(await startDueRun(store, prepare, () => due + 86_400_000)).toMatchObject({ state: "submitted" })
    expect(server.commands.map(({ path }) => path)).toEqual([
      "/session", `/session/${server.sessionId}/discard_empty`,
      "/session", `/session/${server.sessionId}/scheduled_prompt_async`,
    ])
  })

  it("AC-SCHED-011: persists a definite guard rejection before starting cleanup", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const store = new ScheduleStore(":memory:")
    cleanups.push(() => store.close())
    const due = Date.UTC(2026, 0, 2, 10)
    const saved = store.save(task(workspace), true, due - 60_000)
    const observed: ReturnType<ScheduleStore["history"]> = []
    const server = openCodeFixture({
      name: "revalidated", username: "managed-user", password: "managed-password", workspace,
      onDiscard: () => observed.push(store.history(saved.id)[0]),
    })
    brand.profile({ kind: "managed" })
    brand.env.OPENCODE_BASE_URL = server.baseUrl
    const profile = resolveOpenCodeProfile(brand.env)
    let checks = 0
    const prepare = (input: TaskDefinition) => prepareOpenCodeTurn(input, profile, () => {
      if (++checks === 2) throw new Error("Changed just after recording the intent")
      return profile
    })
    expect(await startDueRun(store, prepare, () => due)).toMatchObject({ state: "prepare_failed" })
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({
      state: "failed", reason: "profile_changed", session_id: null, message_id: null,
    })
    expect(server.commands.map(({ path }) => path)).toEqual(["/session", `/session/${server.sessionId}/discard_empty`])
  })

  it("AC-SCHED-011: preserves the session and does not resubmit when the HTTP result is ambiguous", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const store = new ScheduleStore(":memory:")
    cleanups.push(() => store.close())
    const savedAt = Date.UTC(2026, 0, 2, 9)
    const due = Date.UTC(2026, 0, 2, 10)
    store.save(task(workspace), true, savedAt)
    const server = openCodeFixture({
      name: "ambiguous", username: "managed-user", password: "managed-password", workspace, promptStatus: 503,
    })
    brand.profile({ kind: "managed" })
    brand.env.OPENCODE_BASE_URL = server.baseUrl
    const profile = resolveOpenCodeProfile(brand.env)
    const start = () => startDueRun(store, (input) => prepareOpenCodeTurn(input, profile), () => due)
    expect(await start()).toMatchObject({ state: "submission_unknown" })
    expect(await start()).toBeNull()
    expect(server.commands.map(({ path }) => path)).toEqual([
      "/session", `/session/${server.sessionId}/scheduled_prompt_async`,
    ])
  })

  it("preserves unused sessions on custom OpenCode without issuing a cleanup mutation", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const server = openCodeFixture({
      name: "custom-discard", username: "custom-user", password: "custom-password", workspace, discardStatus: 404,
    })
    brand.profile({ kind: "custom", baseUrl: server.baseUrl, username: "custom-user", password: "custom-password" })
    const prepared = await prepareOpenCodeTurn(task(workspace), resolveOpenCodeProfile(brand.env))
    await prepared.discard()
    await prepared.discard()
    await expect(prepared.submit()).rejects.toThrow("already")
    expect(server.commands.map(({ path }) => path)).toEqual(["/session"])
  })

  it("AC-SCHED-009/024: routes to distinct loopback services with each profile's auth and saved workspace", async () => {
    const brand = managedBrand()
    const workA = join(brand.root, "Workspace A")
    const workB = join(brand.root, "工作区 B")
    const managed = openCodeFixture({ name: "managed", username: "managed-user", password: "managed-password", workspace: workA })
    const custom = openCodeFixture({ name: "custom", username: "custom-user", password: "custom-password", workspace: workB, prefix: "/api/opencode" })
    brand.env.OPENCODE_BASE_URL = managed.baseUrl
    brand.profile({ kind: "managed" })
    const first = await prepareOpenCodeTurn(task(workA), resolveOpenCodeProfile(brand.env))
    expect(managed.commands.map(({ path }) => path)).toEqual(["/session"])
    await first.submit()
    expect(managed.commands[1]).toMatchObject({
      path: `/session/${managed.sessionId}/scheduled_prompt_async`, directory: workA,
      body: { messageID: first.messageId, model: { providerID: "fixture", modelID: "paid" } },
    })
    await expect(first.submit()).rejects.toThrow("already")
    await first.discard()

    brand.profile({ kind: "custom", baseUrl: `${custom.baseUrl}/`, username: "custom-user", password: "custom-password" })
    const managedRequestCount = managed.requestCount()
    const second = await prepareOpenCodeTurn(task(workB, { model: "fixture/paid" }), resolveOpenCodeProfile(brand.env))
    expect(second.backendIdentity).toEqual({ kind: "custom", brandId: "ultrawork", baseUrl: custom.baseUrl, username: "custom-user" })
    expect(second.messageId).toMatch(/^msg_[\da-f]{12}[0-9A-Za-z]{14}$/)
    await second.submit()
    expect(custom.commands[1]).toMatchObject({
      path: `/api/opencode/session/${custom.sessionId}/prompt_async`, directory: workB,
      body: { messageID: second.messageId, parts: [{ type: "text", text: "Summarize this workspace" }] },
    })
    expect(managed.requestCount()).toBe(managedRequestCount)
    expect(managed.commands).toHaveLength(2)
    expect(custom.commands).toHaveLength(2)
  })

  it("AC-SCHED-009: checks current native free-trial consent before creating sessions or sending work", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const server = openCodeFixture({ name: "trial", username: "managed-user", password: "managed-password", workspace, model: "fixture/paid", smallModel: "opencode/free", providers: [paidProvider, freeProvider] })
    brand.profile({ kind: "managed" })
    brand.env.OPENCODE_BASE_URL = server.baseUrl
    const run = () => prepareOpenCodeTurn(task(workspace), resolveOpenCodeProfile(brand.env))
    await expect(run()).rejects.toThrow("consent")
    brand.consent("{ bad json")
    await expect(run()).rejects.toThrow("consent")
    for (const invalid of [{ seededModel: false }, { seededSmallModel: 5 }]) {
      brand.consent(JSON.stringify({ consented: true, ...invalid }))
      await expect(run()).rejects.toThrow("consent")
    }
    expect(server.commands).toHaveLength(0)
    brand.consent(JSON.stringify({ consented: true, seededModel: "opencode/free", seededSmallModel: null }))
    const prepared = await run()
    brand.consent(JSON.stringify({ consented: false }))
    expect(() => prepared.validateBeforeSubmit()).toThrow("consent")
    await expect(prepared.submit()).rejects.toThrow("consent")
    await prepared.discard()
    expect(server.commands.map(({ path }) => path)).toEqual(["/session", `/session/${server.sessionId}/discard_empty`])
  })

  it("AC-SCHED-009: a rejected custom connection never retries against local OpenCode", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const local = openCodeFixture({ name: "local", username: "managed-user", password: "managed-password", workspace })
    const remote = openCodeFixture({ name: "remote", username: "custom-user", password: "other-password", workspace })
    brand.env.OPENCODE_BASE_URL = local.baseUrl
    brand.profile({ kind: "custom", baseUrl: remote.baseUrl, username: "custom-user", password: "custom-password" })
    await expect(prepareOpenCodeTurn(task(workspace), resolveOpenCodeProfile(brand.env))).rejects.toThrow("401")
    expect(local.requestCount()).toBe(0)
    expect(remote.commands).toHaveLength(0)
  })

  it("AC-SCHED-009/024: refuses unsupported turns, unavailable models, and a mismatched server workspace", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const server = openCodeFixture({
      name: "workspace", username: "managed-user", password: "managed-password",
      workspace, reportedWorkspace: join(brand.root, "Elsewhere"),
    })
    brand.profile({ kind: "managed" })
    brand.env.OPENCODE_BASE_URL = server.baseUrl
    const profile = resolveOpenCodeProfile(brand.env)
    await expect(prepareOpenCodeTurn(task(workspace, { attachmentIds: ["unresolved-id"] }), profile))
      .rejects.toThrow("single OpenCode text")
    expect(server.requestCount()).toBe(0)
    await expect(prepareOpenCodeTurn(task(workspace, { model: "fixture/removed" }), profile))
      .rejects.toThrow("model is unavailable")
    expect(server.commands).toHaveLength(0)
    await expect(prepareOpenCodeTurn(task(workspace), profile)).rejects.toThrow("different workspace")
    expect(server.commands.map(({ path }) => path)).toEqual(["/session"])
  })

  it("AC-SCHED-009/011: rejects a prepared turn before HTTP if its endpoint or credentials change", async () => {
    const brand = managedBrand()
    const workspace = join(brand.root, "Workspace")
    const server = openCodeFixture({ name: "custom", username: "custom-user", password: "first", workspace })
    const custom = { kind: "custom", baseUrl: server.baseUrl, username: "custom-user", password: "first" }
    brand.profile(custom)
    const pinned = resolveOpenCodeProfile(brand.env)
    const revalidate = () => resolveOpenCodeProfileForTask(pinned.identity, brand.env)
    const rotated = await prepareOpenCodeTurn(task(workspace), pinned, revalidate)
    expect(() => rotated.validateBeforeSubmit()).not.toThrow()
    brand.profile({ ...custom, password: "rotated" })
    expect(() => rotated.validateBeforeSubmit()).toThrow("profile changed")
    await expect(rotated.submit()).rejects.toMatchObject({ code: "profile_changed" })
    await rotated.discard()
    brand.profile(custom)
    const switched = await prepareOpenCodeTurn(task(workspace), pinned, revalidate)
    brand.profile({ kind: "managed" })
    await expect(switched.submit()).rejects.toMatchObject({ code: "profile_changed" })
    await switched.discard()
    expect(server.commands.map(({ path }) => path)).toEqual(["/session", "/session"])
  })
})
