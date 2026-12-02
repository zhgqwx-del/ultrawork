import { expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { createSchedulingRoutes } from "../scheduling/schedule-routes"
import { ScheduleService } from "../scheduling/schedule-service"
import { ScheduleStore } from "../scheduling/schedule-store"

test("AC-SCHED-001/015: IPC-sized job pages keep every task editable with its full prompt", async () => {
  const control = "d".repeat(64)
  const headers = { "X-Ultrawork-Schedule-Control": control, "Content-Type": "application/json" }
  const now = Date.parse("2026-12-01T16:00:00Z")
  const service = new ScheduleService(new ScheduleStore(":memory:"), {
    availabilityIssue: () => null,
    now: () => now,
    prepare: async () => { throw new Error("Unexpected prompt") },
    reconcile: async () => undefined,
  })
  const routes = createSchedulingRoutes(service, control)
  const definition = {
    prompt: "测".repeat(32_000), workspace: tmpdir(), agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "17:00", timeZone: "UTC" },
  }
  const save = (title: string, previous?: { id: string; version: number }) => routes.request("/scheduling/jobs", {
    method: "PUT", headers, body: JSON.stringify({ definition: { ...definition, title }, enabled: false, previous }),
  })
  try {
    const ids: string[] = []
    for (let index = 0; index < 88; index++) {
      const response = await save(`Job ${index + 1}`)
      expect(response.status).toBe(200)
      ids.push((await response.json()).id)
    }
    const listedIds: string[] = []
    let after: number | undefined
    do {
      const response = await routes.request(after ? `/scheduling/jobs?after=${after}` : "/scheduling/jobs", { headers })
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(new TextEncoder().encode(body).length).toBeLessThan(8 * 1024 * 1024)
      const page = JSON.parse(body)
      expect(page.jobs.length).toBeLessThan(ids.length)
      expect(page.jobs[0].definition).not.toHaveProperty("prompt")
      expect(page.autoPaused).toBe(false)
      listedIds.push(...page.jobs.map(({ id }: { id: string }) => id))
      if (page.nextCursor !== undefined) expect(page.nextCursor).toBeGreaterThan(after ?? 0)
      after = page.nextCursor
    } while (after)
    expect(listedIds).toEqual(ids)

    const finalId = ids.at(-1)
    const detailPath = `/scheduling/job?jobId=${finalId}`
    expect((await routes.request(detailPath)).status).toBe(403)
    expect((await routes.request("/scheduling/job?jobId=invalid", { headers })).status).toBe(400)
    expect((await routes.request("/scheduling/jobs?after=-1", { headers })).status).toBe(400)
    expect((await routes.request("/scheduling/job?jobId=60712914-b18d-4d0d-90df-9df164833b31", { headers })).status).toBe(404)
    const detail = await (await routes.request(detailPath, { headers })).json()
    expect(detail).toMatchObject({ id: finalId, version: 1, definition: { ...definition, title: "Job 88" } })
    const edited = await save("Renamed", { id: detail.id, version: detail.version })
    expect(edited.status).toBe(200)
    expect(await (await routes.request(detailPath, { headers })).json()).toMatchObject({
      version: 2, definition: { title: "Renamed", prompt: definition.prompt },
    })
    expect(await (await routes.request(`/scheduling/history?jobId=${finalId}`, { headers })).json()).toMatchObject({
      jobTitle: "Renamed", runs: [],
    })

    const firstPage = await (await routes.request("/scheduling/jobs", { headers })).json()
    const anchor = firstPage.jobs.at(-1)
    const deleted = await routes.request("/scheduling/jobs", {
      method: "DELETE", headers, body: JSON.stringify({ id: anchor.id, version: anchor.version }),
    })
    expect(deleted.status).toBe(200)
    const appended = await save("Appended")
    expect(appended.status).toBe(200)
    const appendedId = (await appended.json()).id
    const secondPage = await (await routes.request(`/scheduling/jobs?after=${firstPage.nextCursor}`, { headers })).json()
    const tailPage = await (await routes.request(`/scheduling/jobs?after=${secondPage.nextCursor}`, { headers })).json()
    expect([...secondPage.jobs, ...tailPage.jobs].map(({ id }) => id)).toEqual([
      ...ids.slice(firstPage.jobs.length), appendedId,
    ])
  } finally {
    await service.close()
  }
})
