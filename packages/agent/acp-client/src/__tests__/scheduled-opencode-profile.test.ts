import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_BRAND, resolveIdentity } from "@agent/brand"
import { resolveOpenCodeProfile, resolveOpenCodeProfileForRun, resolveOpenCodeProfileForTask } from "../scheduling/opencode-profile"
import { prepareOpenCodeTurn } from "../scheduling/prepare-opencode-turn"
import type { TaskDefinition } from "../scheduling/schedule-store"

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
        return Response.json({ all: providers, connected: providers.map((p) => p.id) })
      }
      if (req.method === "POST" && (path === `${prefix}/session` || path === `${prefix}/session/${sessionId}/prompt_async` ||
        path === `${prefix}/session/${sessionId}/scheduled_prompt_async`)) {
        commands.push({ path, directory, body: await req.json() as Record<string, unknown> })
        return path.endsWith("prompt_async")
          ? new Response(null, { status: 204 })
          : Response.json({ id: sessionId, directory: reportedWorkspace })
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
    expect(server.commands).toHaveLength(1)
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
    brand.profile(custom)
    const switched = await prepareOpenCodeTurn(task(workspace), pinned, revalidate)
    brand.profile({ kind: "managed" })
    await expect(switched.submit()).rejects.toMatchObject({ code: "profile_changed" })
    expect(server.commands.map(({ path }) => path)).toEqual(["/session", "/session"])
  })
})
