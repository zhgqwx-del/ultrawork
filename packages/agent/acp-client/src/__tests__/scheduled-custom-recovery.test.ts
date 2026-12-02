import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_BRAND } from "@agent/brand"
import { OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import { createSchedulingRoutes } from "../scheduling/schedule-routes"
import { openManagedScheduleService } from "../scheduling/schedule-service"
import type { ScheduledRun, TaskDefinition } from "../scheduling/schedule-store"

async function withCustomRun(check: (fixture: Awaited<ReturnType<typeof customRunFixture>>) => Promise<void>) {
  const fixture = await customRunFixture()
  try {
    await check(fixture)
  } finally {
    await fixture.close()
  }
}

async function customRunFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uw-custom-recovery-")))
  const configRoot = join(root, "config", DEFAULT_BRAND.namespace)
  const dataRoot = join(root, "data", DEFAULT_BRAND.namespace)
  const appRoot = join(root, `.${DEFAULT_BRAND.namespace}`)
  const workspace = join(root, "工作区")
  for (const path of [configRoot, dataRoot, workspace]) mkdirSync(path, { recursive: true })
  const originalFetch = globalThis.fetch
  const managed = { kind: "managed", baseUrl: "http://127.0.0.1:11749", username: "opencode", password: "fixture-managed" } as const
  const custom = { kind: "custom", baseUrl: "http://127.0.0.1:18226", username: "fixture-user", password: "fixture-custom" } as const
  const env = {
    ULTRAWORK_BRAND_MANAGED: "1",
    ULTRAWORK_BRAND_CONTEXT_FILE: "",
    ULTRAWORK_BRAND_CONTEXT: JSON.stringify({
      schemaVersion: 1, identity: DEFAULT_BRAND, appRoot, configRoot, dataRoot, instanceId: "custom-recovery-fixture",
      cacheRoot: join(root, "cache", DEFAULT_BRAND.namespace), stateRoot: join(root, "state", DEFAULT_BRAND.namespace),
      skillsRoot: join(configRoot, "skills"), portsRegistryPath: join(appRoot, "run", "ports.json"),
    }),
    OPENCODE_BASE_URL: managed.baseUrl,
    OPENCODE_SERVER_USERNAME: managed.username,
    OPENCODE_SERVER_PASSWORD: managed.password,
  }
  const originalEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  const writeProfile = (profile: unknown) => writeFileSync(join(configRoot, "opencode-profile.json"),
    JSON.stringify({ schemaVersion: 1, profile }), { mode: 0o600 })
  writeProfile(custom)
  const title = "Custom original"
  const definition: TaskDefinition = {
    title, prompt: "Create a report", workspace, mode: { kind: "single" }, agentId: OPENCODE_DEFAULT_AGENT_ID,
    schedule: { kind: "daily", timeZone: "UTC", time: "10:00" },
  }
  const token = "b".repeat(64)
  const headers = { "content-type": "application/json", "X-Ultrawork-Schedule-Control": token }
  const calls = { managed: [] as string[], custom: [] as string[] }
  let originalMessageId: string | undefined
  let status: "busy" | "retry" | "idle" | "unreachable" = "unreachable"
  let oneStatusRead = false
  let history: "unavailable" | "incomplete" | "terminal" = "unavailable"
  let service: ReturnType<typeof openManagedScheduleService> | undefined

  const cleanup = async () => {
    await service?.close()
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const { origin, pathname: path } = new URL(req.url)
    const profile = [managed, custom].find(({ baseUrl }) => baseUrl === origin)
    if (!profile) throw Error("Unexpected fixture URL")
    calls[profile.kind].push(`${req.method} ${path}`)
    expect(req.headers.get("authorization")).toBe(`Basic ${btoa(`${profile.username}:${profile.password}`)}`)
    expect(decodeURIComponent(req.headers.get("x-opencode-directory") ?? "")).toBe(workspace)
    const sessionId = `ses_${profile.kind}`
    if (path === "/config") return Response.json({ model: "fixture/chat" })
    if (path === "/provider") return Response.json({ connected: ["fixture"], all: [{ id: "fixture", models: { chat: { id: "chat" } } }] })
    if (path === "/session" && req.method === "POST") return Response.json({ id: sessionId, directory: workspace })
    if (path === `/session/${sessionId}/scheduled_prompt_async` && profile.kind === "managed") {
      return new Response(null, { status: 204 })
    }
    if (path === `/session/${sessionId}/prompt_async` && profile.kind === "custom") {
      originalMessageId = (await req.json() as { messageID: string }).messageID
      return new Response(null, { status: 204 })
    }
    if (path === "/session/status" && status !== "unreachable") {
      const snapshot = status === "idle" ? {} : { [sessionId]: { type: status } }
      if (oneStatusRead) status = "unreachable"
      return Response.json(snapshot)
    }
    if (path === "/permission" || path === "/question") return Response.json([])
    if (path === `/session/${sessionId}/message` && history !== "unavailable") {
      const user = { info: { id: originalMessageId, sessionID: sessionId, role: "user", time: { created: 1 } }, parts: [] }
      if (history === "incomplete") return Response.json([user])
      const answerId = "msg_answer"
      return Response.json([
        user,
        { info: { id: answerId, sessionID: sessionId, role: "assistant", parentID: originalMessageId, finish: "stop",
          time: { created: 2, completed: 3 } },
        parts: [{ id: "part", sessionID: sessionId, messageID: answerId, type: "text", text: "Report ready" }] },
      ])
    }
    throw Error("Fixture endpoint unavailable")
  }) as typeof fetch

  try {
    service = openManagedScheduleService()
    const initial = service.save(definition, false)
    const original = service.store.enqueueManual(initial.id, "initial", service.now())
    const storedRun = (run: ScheduledRun) => service!.store.history(run.job_id).find(({ id }) => id === run.id)
    await service.tick()
    expect(originalMessageId).toBeTruthy()
    expect(storedRun(original)).toMatchObject({ state: "submitted", message_id: originalMessageId })
    return {
      calls, original, storedRun, title, definition, headers,
      service: () => service!,
      routes: () => createSchedulingRoutes(service, token),
      async restart(next: "managed" | "custom") {
        await service?.close()
        writeProfile(next === "managed" ? { kind: "managed" } : custom)
        service = openManagedScheduleService()
      },
      exposeStatusOnce(value: "busy" | "retry") {
        status = value
        oneStatusRead = true
        history = "unavailable"
      },
      showIdleWithoutResult() {
        status = "idle"
        history = "incomplete"
      },
      complete() {
        status = "idle"
        oneStatusRead = false
        history = "terminal"
      },
      close: cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

test("AC-SCHED-011/023: switched custom profile requires explicit confirmation of the original run before advancing", () =>
  withCustomRun(async (fixture) => {
    const { calls, original, storedRun, title, definition, headers } = fixture
    const stop = await fixture.routes().request("/scheduling/stop", { method: "POST", headers, body: JSON.stringify({ runId: original.id }) })
    expect(stop.status).toBe(409)
    expect(await stop.json()).toEqual({ error: "active_stop_unavailable" })

    await fixture.restart("managed")
    const service = fixture.service()
    const nextJob = service.save({ ...definition, title: "Managed follow-up" }, false)
    const next = service.store.enqueueManual(nextJob.id, "next", service.now())
    await service.tick()
    const routes = fixture.routes()
    const jobs = await routes.request("/scheduling/jobs", { headers })
    expect(await jobs.json()).toMatchObject({ recoveryRun: { id: original.id, job_title: title } })
    expect(storedRun(original)).toMatchObject({ state: "submitted", reason: "restart_unverified" })
    expect(storedRun(next)?.state).toBe("queued")
    expect(calls.managed).toEqual([])
    expect(calls.custom).toEqual(["GET /config", "GET /provider", "POST /session", "POST /session/ses_custom/prompt_async"])

    const confirm = (runId: string, confirmed: boolean) => routes.request("/scheduling/confirm-interruption", {
      method: "POST", headers, body: JSON.stringify({ runId, confirmed }),
    })
    expect((await confirm(original.id, false)).status).toBe(400)
    expect((await confirm(next.id, true)).status).toBe(409)
    expect((await confirm(original.id, true)).status).toBe(200)
    expect((await confirm(original.id, true)).status).toBe(409)
    expect(storedRun(original)).toMatchObject({ state: "interrupted", reason: "restart_confirmed_interrupted" })
    await service.tick()
    expect(storedRun(next)).toMatchObject({ state: "submitted", session_id: "ses_managed" })
    expect(calls.managed).toContain("POST /session/ses_managed/scheduled_prompt_async")
    expect(calls.custom).toHaveLength(4)
    expect(service.store.recoveryRun()).toBeNull()
  }))

test("AC-SCHED-011/023: restored custom server vetoes confirmation for active work and preserves fresh exact completion", () =>
  withCustomRun(async (fixture) => {
    const { calls, original, storedRun, headers } = fixture
    await fixture.restart("custom")
    const service = fixture.service()
    fixture.showIdleWithoutResult()
    await service.tick()
    expect(storedRun(original)).toMatchObject({ state: "submitted", reason: "restart_unverified" })
    const confirm = () => fixture.routes().request("/scheduling/confirm-interruption", {
      method: "POST", headers, body: JSON.stringify({ runId: original.id, confirmed: true }),
    })
    for (const status of ["busy", "retry"] as const) {
      // The first read sees active work, then both history and status become unavailable.
      fixture.exposeStatusOnce(status)
      expect((await confirm()).status).toBe(409)
      expect(storedRun(original)?.state).toBe("submitted")
    }
    fixture.complete()
    expect((await confirm()).status).toBe(409)
    await service.tick()
    expect(storedRun(original)).toMatchObject({ state: "completed", reason: null })
    expect(calls.managed).toEqual([])
    expect(calls.custom.filter((call) => call.startsWith("POST"))).toEqual(["POST /session", "POST /session/ses_custom/prompt_async"])
  }))
