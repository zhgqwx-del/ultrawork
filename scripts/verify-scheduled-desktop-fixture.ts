import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { ScheduleStore, type ScheduledRun } from "../packages/agent/acp-client/src/scheduling/schedule-store"
import { brandModelFixture } from "./brand-model-fixture"

export const scheduledCompletionBody = "A scheduled task completed. Open Scheduled Tasks to view the result."

export interface ScheduledDesktopTask { id: string; dueAt: number }

export function createScheduledDesktopFixture({ brandId, identifier, dataRoot, workspace }: {
  brandId: string
  identifier: string
  dataRoot: string
  workspace: string
}) {
  const modelKey = "brand-probe/offline"
  const prompt = "probe:native-scheduled-desktop"
  let primaryRequests = 0
  const model = brandModelFixture(() => workspace, (namespace, userMessages) => {
    if (namespace === brandId && JSON.stringify(userMessages).includes(prompt)) primaryRequests++
  })
  const databasePath = join(dataRoot, "scheduling", "schedules.sqlite")
  return {
    env: {
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        plugin: [], share: "disabled", autoupdate: false, model: modelKey, small_model: modelKey,
        permission: { "*": "allow" },
        provider: { "brand-probe": { name: "Offline", npm: "@ai-sdk/openai-compatible",
          options: { baseURL: `http://127.0.0.1:${model.server.port}/${brandId}/v1`, apiKey: "offline-fixture" },
          models: { offline: { id: "offline", name: "Offline", tool_call: true } }, whitelist: ["offline"],
        } },
      }),
    } satisfies NodeJS.ProcessEnv,
    arm(): ScheduledDesktopTask {
      assert.equal(primaryRequests, 0, "The scheduled prompt must not run before the fixture is armed")
      assert(!existsSync(dataRoot), "The schedule fixture requires an unused app data root before native startup")
      mkdirSync(join(dataRoot, "scheduling"), { recursive: true, mode: 0o700 })
      writeFileSync(join(dataRoot, ".brand-identity.json"), JSON.stringify({ schemaVersion: 1, brandId, identifier }), { flag: "wx", mode: 0o600 })
      const now = Date.now()
      const dueAt = Math.ceil((now + 110_000) / 60_000) * 60_000
      const [date, time] = new Date(dueAt).toISOString().split("T")
      // Seed the production ledger before boot so the native scheduler arms its
      // idle timer from a persisted task. This probe does not exercise task creation.
      const store = new ScheduleStore(databasePath)
      try {
        const job = store.save({
          title: "Native desktop scheduler verification", workspace, mode: { kind: "single" },
          agentId: "opencode:default", model: modelKey, prompt,
          backendIdentity: { kind: "managed", brandId },
          schedule: { kind: "once", date, time: time.slice(0, 5), timeZone: "UTC" },
        }, true, now)
        return { id: job.id, dueAt }
      } finally {
        store.close()
      }
    },
    assertCompleted({ id, dueAt }: ScheduledDesktopTask, hiddenAt: number): boolean {
      assert(hiddenAt < dueAt, "The native window must have hidden before the real minute became due")
      assert.deepEqual(model.failures, [], "Deterministic model rejected a request")
      using db = new Database(databasePath, { readonly: true })
      const runs = db.query<ScheduledRun, [string]>("SELECT * FROM runs WHERE job_id = ?").all(id)
      if (!runs.length) return false
      assert.equal(runs.length, 1, "Expected a single scheduled run")
      const [run] = runs
      assert.equal(run.scheduled_at, dueAt)
      if (run.submitted_at !== null) assert(run.submitted_at >= hiddenAt, "The scheduler submitted before the window hid")
      if (run.state === "queued" || run.state === "starting" || run.state === "submitted") return false
      assert.equal(run.state, "completed", `Expected scheduled completion, received ${run.state} (${run.reason})`)
      assert(run.session_id && run.message_id && run.submitted_at !== null, "Expected a real OpenCode turn")
      assert.equal(primaryRequests, 1, "The scheduled prompt must reach the deterministic model exactly once")
      return true
    },
    close() { model.server.stop(true) },
  }
}

export type ScheduledDesktopFixture = ReturnType<typeof createScheduledDesktopFixture>
