import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ScheduleStore, type TaskDefinition } from "../scheduling/schedule-store"
import { startDueRun } from "../scheduling/start-due-run"
import { createSchedulingRoutes } from "../scheduling/schedule-routes"
import { ScheduleService } from "../scheduling/schedule-service"
import { removeScheduleFixture } from "./remove-schedule-fixture"

const day = 86_400_000
const minute = 60_000
const due = Date.parse("2026-12-01T17:00:00Z")
const task: TaskDefinition = {
  title: "Project update",
  prompt: "Use the project skill and prepare a weekly update.",
  workspace: "/fixture/project",
  agentId: "opencode:default",
  mode: { kind: "single" },
  model: "fixture/model",
  schedule: { kind: "daily", time: "09:00", timeZone: "America/Los_Angeles" },
}

describe("schedule store", () => {
  let directory: string
  let workspaceAlias: string | undefined
  let store: ScheduleStore
  let peer: ScheduleStore

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "schedule-store-"))
    workspaceAlias = undefined
    store = new ScheduleStore(join(directory, "ultrawork.sqlite"))
    peer = new ScheduleStore(join(directory, "ultrawork.sqlite"))
  })

  afterEach(async () => {
    peer.close()
    store.close()
    if (workspaceAlias) {
      // Remove the junction or symlink itself before recursively deleting its root.
      if (process.platform === "win32") rmdirSync(workspaceAlias)
      else unlinkSync(workspaceAlias)
    }
    await removeScheduleFixture(directory)
  })

  test("AC-SCHED-009/016: local alias history and sidebar index accept the same directory while custom paths stay scoped", async () => {
    const root = realpathSync(directory)
    const canonical = join(root, "实际 工作区")
    const alias = join(root, "工作区 链接")
    const foreign = join(root, "其他 工作区")
    mkdirSync(canonical)
    mkdirSync(foreign)
    symlinkSync(canonical, alias, process.platform === "win32" ? "junction" : "dir")
    workspaceAlias = alias
    const fixture = { ...task, workspace: alias }
    const managed = { kind: "managed", brandId: "ultrawork" } as const
    const custom = { kind: "custom", brandId: "ultrawork", baseUrl: "https://example.invalid", username: "test" } as const
    const put = (session: string, identity: typeof managed | typeof custom, agentId: string) => {
      const job = store.save({ ...fixture, agentId }, false, due)
      const run = store.enqueueManual(job.id, session, due)
      expect(store.claim(due)?.run.id).toBe(run.id)
      expect(store.recordSubmission(run.id, session, "message", due, { workspace: alias, backendIdentity: identity })).toBe(true)
      expect(store.finish(run.id, "completed", null, due)).toBe(true)
      return run.id
    }
    const localRun = put("local", managed, "opencode:default")
    const externalRun = put("external", custom, "acp:fixture")
    const remoteRun = put("remote", custom, "opencode:default")
    const service = new ScheduleService(store, { availabilityIssue: () => null, reconcile: async () => undefined,
      prepare: async () => { throw new Error("Unexpected preparation") } })
    const token = "a".repeat(64)
    const app = createSchedulingRoutes(service, token)
    const headers = { "Content-Type": "application/json", "X-Ultrawork-Schedule-Control": token }
    const list = async (workspace: string) => {
      const response = await app.request("/scheduling/sessions?workspace=" + encodeURIComponent(workspace), { headers })
      expect(response.status).toBe(200)
      return (await response.json()).sessionIds
    }
    const match = async (runId: string, workspace: string, requestHeaders: HeadersInit = headers) =>
      app.request("/scheduling/workspace-match", { method: "POST", body: JSON.stringify({ runId, workspace }), headers: requestHeaders })
    expect(await list(alias)).toEqual(["remote", "external", "local"])
    expect(await list(canonical)).toEqual(["external", "local"])
    expect(await list(foreign)).toEqual([])
    expect(await (await match(localRun, canonical)).json()).toEqual({ matches: true })
    expect(await (await match(externalRun, canonical)).json()).toEqual({ matches: true })
    expect(await (await match(localRun, foreign)).json()).toEqual({ matches: false })
    expect(await (await match(remoteRun, canonical)).json()).toEqual({ matches: false })
    expect((await match(localRun, canonical, { "Content-Type": "application/json" })).status).toBe(403)
  })

  test("AC-SCHED-007/011: one worker consumes each UTC occurrence, including after reopen and clock rollback", () => {
    const job = store.save(task, true, due - minute)
    expect(store.enqueueDue(due + 2 * day + minute)).toEqual(1)
    expect(peer.enqueueDue(due + 2 * day + minute)).toEqual(0)
    const rows = store.history(job.id)
    expect(rows.map(({ scheduled_at, state, reason, missed_through }) =>
      [scheduled_at, state, reason, missed_through])).toEqual([
      [due, "skipped", "missed", due + day],
      [due + 2 * day, "queued", null, null],
    ])
    const claim = peer.claim(due + 2 * day + minute)!
    expect(claim.definition).toEqual(task)
    expect(store.claim(due + 2 * day + minute)).toBeNull()
    expect(peer.recordSubmission(claim.run.id, "session", "message", due + 2 * day + minute)).toBeTrue()
    const reopened = new ScheduleStore(join(directory, "ultrawork.sqlite"))
    try {
      reopened.recoverUnsubmitted()
      expect(reopened.history(job.id).at(-1)).toMatchObject({ state: "submitted", session_id: "session", message_id: "message" })
      expect(reopened.recordSubmission(claim.run.id, "another", "other", due + 2 * day + minute)).toBeFalse()
      expect(reopened.enqueueDue(due)).toBe(0)
    } finally {
      reopened.close()
    }
  })

  test("AC-SCHED-003/008: expired once and repeating entries become skipped, with no queue claim", () => {
    const once = store.save({ ...task, schedule: { ...task.schedule, kind: "once", date: "2026-12-01" } }, true, due - minute)
    const daily = store.save(task, true, due - minute)
    expect(store.enqueueDue(due + 3 * minute)).toBe(1)
    expect(store.history(once.id)[0]).toMatchObject({ state: "skipped", reason: "missed" })
    expect(store.claim(due + 19 * minute)).toBeNull()
    expect(store.history(daily.id)[0]).toMatchObject({ state: "skipped", reason: "capacity" })
  })

  test("AC-SCHED-004/005: versions, draft manual requests and stop-before-submit are atomic", () => {
    const draft = store.save(task, false, due - minute)
    const manual = store.enqueueManual(draft.id, "request", due)
    expect(peer.enqueueManual(draft.id, "request", due).id).toBe(manual.id)
    expect(() => peer.enqueueManual(draft.id, "second", due)).toThrow(/active/)
    expect(store.claim(due)?.run.id).toBe(manual.id)
    const edited = peer.save({ ...task, title: "new version" }, true, due, draft)
    expect(() => store.save(task, true, due, draft)).toThrow(/version/)
    expect(store.recordSubmission(manual.id, "session", "message", due)).toBeFalse()
    expect(store.history(draft.id)[0]).toMatchObject({ state: "skipped", reason: "changed" })
    expect(edited).toMatchObject({ id: draft.id, version: 2 })
    const run = store.enqueueManual(draft.id, "third", due)
    expect(store.claim(due)?.run.id).toBe(run.id)
    peer.requestStop(run.id)
    expect(store.recordSubmission(run.id, "late-session", "late-message", due)).toBeFalse()
    expect(store.history(draft.id).at(-1)?.state).toBe("stopped")
  })

  test("AC-SCHED-013/021: pausing auto launch affects one brand and resumes future occurrences", () => {
    const foreign = new ScheduleStore(join(directory, "mywork.sqlite"))
    try {
      const ownJob = store.save(task, true, due - minute)
      const otherJob = foreign.save(task, true, due - minute)
      store.setAutoPaused(true, due - 10)
      expect(peer.enqueueDue(due)).toBe(0)
      expect(foreign.enqueueDue(due)).toBe(1)
      expect(store.history(otherJob.id)).toEqual([])
      store.setAutoPaused(false, due + minute)
      expect(peer.enqueueDue(due + minute)).toBe(0)
      expect(peer.enqueueDue(due + day)).toBe(1)
      expect(peer.history(ownJob.id)[0]?.scheduled_at).toBe(due + day)
    } finally {
      foreign.close()
    }
  })

  test("AC-SCHED-011: the execution callback sees a durable intent and a lost acknowledgement blocks replay", async () => {
    const job = store.save(task, true, due - minute)
    let submissions = 0
    const prepare = async (definition: TaskDefinition) => {
      expect(definition).toEqual(task)
      return {
        sessionId: "original-session",
        messageId: "original-message",
        submit: async () => {
          expect(peer.history(job.id)[0]).toMatchObject({
            state: "submitted", session_id: "original-session", message_id: "original-message",
          })
          submissions++
          throw new Error("response lost")
        },
      }
    }
    expect(await startDueRun(store, prepare, () => due)).toMatchObject({ state: "submission_unknown" })
    expect(peer.history(job.id)[0]).toMatchObject({ state: "submitted", reason: "submission_unknown" })
    peer.recoverUnsubmitted()
    expect(await startDueRun(peer, prepare, () => due)).toBeNull()
    expect(submissions).toBe(1)
  })

  test("AC-SCHED-005: an edit between preparing the session and recording intent prevents the prompt", async () => {
    const job = store.save(task, true, due - minute)
    const prepare = async () => {
      peer.save(task, false, due, job)
      return {
        sessionId: "unused-session",
        messageId: "unused-message",
        submit: async () => { throw new Error("must not send") },
      }
    }
    expect(await startDueRun(store, prepare, () => due)).toMatchObject({ state: "invalidated" })
    expect(store.history(job.id)[0]).toMatchObject({ state: "skipped", reason: "changed" })
  })
})
