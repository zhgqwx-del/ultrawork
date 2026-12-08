import { timingSafeEqual } from "node:crypto"
import { isAbsolute } from "node:path"
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { z } from "zod"
import { OpenCodeProfileError } from "./opencode-profile"
import { OpenCodePreparationError } from "./prepare-opencode-turn"
import type { ScheduleService } from "./schedule-service"
import { ScheduleStoreError, validateScheduleNextTime } from "./schedule-store"
import { nextScheduleTime } from "./schedule-time"

const clock = { time: z.string().max(5), timeZone: z.string().min(1).max(128) }
const schedule = z.discriminatedUnion("kind", [
  z.strictObject({ ...clock, kind: z.literal("once"), date: z.string().max(10) }),
  z.strictObject({ ...clock, kind: z.literal("daily") }),
  z.strictObject({ ...clock, kind: z.literal("weekly"), days: z.array(z.number().int().min(0).max(6)).min(1).max(7) }),
])
const jobVersion = z.strictObject({ id: z.uuid(), version: z.number().int().positive() })
const jobCursor = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive()).optional()
const enable = jobVersion.extend({ enabled: z.boolean() })
const preview = z.strictObject({ schedule })
const reference = z.string().min(1).max(1024)
const workspace = z.string().max(4096).refine(isAbsolute).refine((value) => !value.includes("\0"))
const expectedBackend = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("managed"), brandId: reference }),
  z.strictObject({ kind: z.literal("custom"), brandId: reference, baseUrl: z.string().min(1).max(16_384), username: reference }),
])
const save = z.strictObject({
  enabled: z.boolean(),
  previous: jobVersion.optional(),
  creationId: z.uuid().optional(),
  expectedBackend: expectedBackend.optional(),
  definition: z.strictObject({
    title: z.string().trim().min(1).max(256),
    prompt: z.string().min(1).max(32_000).refine((value) => value.trim() !== ""),
    workspace,
    agentId: reference,
    mode: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("single") }),
      z.strictObject({ kind: z.literal("team"), memberIds: z.array(reference).max(64) }),
    ]),
    model: reference.optional(),
    attachmentIds: z.array(reference).max(64).optional(),
    deliveryTargetId: reference.optional(),
    backendIdentity: z.unknown().optional(),
    schedule,
  }),
})
const updateJobs = z.union([save, z.strictObject({ abandonCreationId: z.uuid() })])
const manual = z.strictObject({
  jobId: z.uuid(),
  requestKey: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
  deliver: z.boolean().optional(),
})
const stop = z.strictObject({ runId: z.uuid() })
const confirmInterruption = stop.extend({ confirmed: z.literal(true) })
const workspaceMatch = stop.extend({ workspace })
const pause = z.strictObject({ paused: z.boolean() })

function controlMatches(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected || !/^[0-9a-f]{64}$/.test(provided) || !/^[0-9a-f]{64}$/.test(expected)) return false
  return timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"))
}

/** Mount under ACP's normal Basic auth. The private control credential gates task data and all writes. */
export function createSchedulingRoutes(service?: ScheduleService, controlToken?: string): Hono {
  const app = new Hono()
  const disabled = { state: "unavailable", reason: "scheduler_unavailable" } as const
  app.get("/scheduling/status", (c) => c.json(controlToken && service ? service.status() : disabled))
  app.use("/scheduling/*", async (c, next) => {
    if (!controlMatches(c.req.header("X-Ultrawork-Schedule-Control"), controlToken)) {
      return c.json({ error: "forbidden" }, 403)
    }
    if (!service) return c.json({ error: "scheduler_unavailable" }, 503)
    await next()
  })
  app.use("/scheduling/*", bodyLimit({ maxSize: 256 * 1024 }))
  app.onError((error, c) => {
    if (error instanceof OpenCodeProfileError) return c.json({ error: error.code }, 503)
    if (error instanceof OpenCodePreparationError) {
      const status = error.code === "connection_failed" ? 503 : error.code === "profile_changed" ? 409 : 422
      return c.json({ error: error.code }, status)
    }
    if (error instanceof ScheduleStoreError) {
      const status = error.code === "not_found" ? 404
        : ["invalid_schedule", "delivery_target_invalid", "team_unavailable"].includes(error.code) ? 422 : 409
      return c.json({ error: error.code }, status)
    }
    return c.json({ error: "storage_unavailable" }, 503)
  })
  if (!service) return app

  app.get("/scheduling/jobs", (c) => {
    const cursor = jobCursor.safeParse(c.req.query("after"))
    if (!cursor.success) return c.json({ error: "invalid_request" }, 400)
    const recovery = service.store.recoveryRun()
    return c.json({
      ...service.store.jobs(cursor.data), autoPaused: service.store.autoPaused(),
      ...(recovery && { recoveryRun: { id: recovery.id, job_title: recovery.job_title } }),
    })
  })
  app.get("/scheduling/job", (c) => {
    const id = z.uuid().safeParse(c.req.query("jobId"))
    if (!id.success) return c.json({ error: "invalid_request" }, 400)
    const creation = c.req.query("creation")
    if (creation !== undefined) {
      if (creation !== "1") return c.json({ error: "invalid_request" }, 400)
      return c.json(service.store.creationReceipt(id.data.toLowerCase()))
    }
    return c.json(service.store.jobDetail(id.data))
  })
  app.post("/scheduling/preview", async (c) => {
    const result = preview.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    try {
      return c.json({ nextDue: nextScheduleTime(result.data.schedule, service.now()) })
    } catch {
      return c.json({ error: "invalid_schedule" }, 422)
    }
  })
  app.put("/scheduling/jobs", async (c) => {
    const result = updateJobs.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    if ("abandonCreationId" in result.data) {
      return c.json(service.store.abandonCreation(result.data.abandonCreationId.toLowerCase()))
    }
    const { definition, enabled, previous, expectedBackend } = result.data
    const creationId = result.data.creationId?.toLowerCase()
    if (creationId) {
      if (previous || !enabled) return c.json({ error: "invalid_request" }, 400)
      const existing = service.store.creationReceipt(creationId)
      if (existing.state !== "missing") return c.json(existing)
      validateScheduleNextTime(definition.schedule, service.now(), true)
      const status = service.status()
      if (status.state !== "ready") return c.json({ error: status.reason ?? "scheduler_unavailable" }, 503)
    } else if (expectedBackend) {
      return c.json({ error: "invalid_request" }, 400)
    }
    if (!service.supports(definition)) return c.json({ error: "unsupported_task" }, 422)
    if (!creationId && definition.deliveryTargetId) await service.verifyDeliveryTarget(definition.deliveryTargetId)
    const saved = creationId ? await service.create(creationId, definition, expectedBackend) : service.save(definition, enabled, previous)
    service.wake()
    return c.json(saved)
  })
  app.delete("/scheduling/jobs", async (c) => {
    const result = jobVersion.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    service.store.delete(result.data)
    service.wake()
    return c.json({ ok: true })
  })
  app.put("/scheduling/enable", async (c) => {
    const result = enable.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    const { enabled, ...previous } = result.data
    const updated = service.store.setEnabled(previous, enabled, service.now())
    service.wake()
    return c.json(updated)
  })
  app.post("/scheduling/run", async (c) => {
    const result = manual.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    const run = service.store.enqueueManual(result.data.jobId, result.data.requestKey, service.now(), result.data.deliver)
    service.wake()
    return c.json({ run })
  })
  app.post("/scheduling/stop", async (c) => {
    const result = stop.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    service.requestStop(result.data.runId)
    return c.json({ ok: true })
  })
  app.post("/scheduling/confirm-interruption", async (c) => {
    const result = confirmInterruption.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    await service.confirmInterruption(result.data.runId)
    return c.json({ ok: true })
  })
  app.get("/scheduling/delivery-targets", async (c) => c.json({ targets: await service.listDeliveryTargets() }))
  app.post("/scheduling/delivery/retry", async (c) => {
    const result = stop.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    service.retryDelivery(result.data.runId)
    return c.json({ ok: true })
  })
  app.get("/scheduling/history", (c) => {
    const id = c.req.query("jobId")
    if (id !== undefined && !z.uuid().safeParse(id).success) return c.json({ error: "invalid_request" }, 400)
    return c.json({ runs: service.store.recentHistory(id, 300), pendingRuns: service.store.pendingRuns(id),
      ...(id && { jobTitle: service.store.jobTitle(id) }),
    })
  })
  app.get("/scheduling/sessions", async (c) => {
    const result = workspace.safeParse(c.req.query("workspace"))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    return c.json(await service.store.scheduledSessions(result.data))
  })
  app.post("/scheduling/workspace-match", async (c) => {
    const result = workspaceMatch.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    return c.json({ matches: await service.store.matchesLocalRunWorkspace(result.data.runId, result.data.workspace) })
  })
  app.put("/scheduling/pause", async (c) => {
    const result = pause.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: "invalid_request" }, 400)
    service.store.setAutoPaused(result.data.paused, service.now())
    service.wake()
    return c.json({ ok: true })
  })
  return app
}
