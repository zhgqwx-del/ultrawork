import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Database } from "bun:sqlite"
import type { createScheduledDesktopFixture } from "./verify-scheduled-desktop-fixture"

type Fixture = ReturnType<typeof createScheduledDesktopFixture>
type Task = ReturnType<Fixture["arm"]>
const script = fileURLToPath(new URL("./verify-scheduled-desktop-windows.ps1", import.meta.url))

async function windowsAction(action: string, flags: string[] = [], timeout = 12_000): Promise<string> {
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-File", script,
    "-Action", action, ...flags], { stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(timeout) })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  assert.equal(code, 0, `Windows desktop ${action}: ${stderr.trim() || "PowerShell returned no diagnostics"}`)
  return stdout.trim()
}

async function until<T>(message: string, deadline: number, check: () => Promise<T | undefined>): Promise<T> {
  while (Date.now() < deadline) {
    const result = await check()
    if (result !== undefined) return result
    await Bun.sleep(500)
  }
  throw new Error(`Timed out waiting for ${message}`)
}

export async function assertWindowsInteractiveDesktop() {
  console.log(`Windows desktop preflight ${await windowsAction("desktop")}`)
}

async function verifyHomeCreation(window: string[], databasePath: string) {
  const instructions = `verify the local desktop fixture ${randomUUID()}`
  const prompt = `Create a scheduled task: tomorrow at 09:00, ${instructions}`
  using ledger = new Database(databasePath, { readonly: true })
  const jobs = ledger.query<{ id: string; version: number; enabled: number; deleted: number; next_due: number | null }, [string]>(`
    SELECT id, version, enabled, deleted, next_due FROM jobs WHERE json_extract(definition, '$.prompt') = ?
  `)
  const counts = ledger.query<{ jobs: number; runs: number }, []>(`
    SELECT (SELECT COUNT(*) FROM jobs) AS jobs, (SELECT COUNT(*) FROM runs) AS runs
  `)

  assert.deepEqual(jobs.all(instructions), [])
  const before = counts.get()!
  await windowsAction("home-enter", [...window, "-Prompt", prompt], 35_000)
  assert.deepEqual(counts.get(), before, "Entering the Home prompt and pressing Enter must leave the ledger untouched")
  await windowsAction("home-confirm", window, 15_000)
  const job = await until("the Home creation to commit in the installed app's ledger", Date.now() + 12_000, () => {
    const matches = jobs.all(instructions)
    assert(matches.length <= 1, "The installed Home created duplicate tasks")
    return Promise.resolve(matches[0])
  })
  assert.match(job.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.deepEqual({ version: job.version, enabled: job.enabled, deleted: job.deleted }, { version: 1, enabled: 1, deleted: 0 })
  assert(job.next_due !== null && job.next_due > Date.now(), "The created task must be scheduled in the future")
  await Bun.sleep(1000)
  assert.deepEqual(counts.get(), { jobs: before.jobs + 1, runs: before.runs }, "Creation must add one task without starting a run")
  console.log("PASS Windows desktop: Enter kept Home's preview read-only and Create and enable registered exactly one future task")
}

export async function verifyWindowsDesktop(pid: number, fixture: Fixture, task: Task, productName: string, identifier: string, databasePath?: string) {
  const app = ["-AppPid", String(pid)]
  const handle = await until("the visible installed app window", Date.now() + 35_000, async () => {
    const result = await windowsAction("window", app)
    return /^\d+$/.test(result) ? result : undefined
  })
  const window = [...app, "-Handle", handle]
  const notification = ["-Identifier", identifier]
  const failures: unknown[] = []
  let baseline: string | undefined
  try {
    baseline = await windowsAction("notification", notification)
    assert.match(baseline, /^\d+$/, "Expected a Windows Action Center notification count")
  } catch (error) {
    failures.push(error)
    console.error(error)
  }

  await windowsAction("close", window)
  await until("the original native window to hide", Date.now() + 18_000, async () => {
    const state = await windowsAction("state", window)
    assert.notEqual(state, "missing", "Closing destroyed the original native window")
    return state === "hidden" ? true : undefined
  })
  const hiddenAt = Date.now()
  assert(hiddenAt < task.dueAt, "The window must hide before the planned deadline")
  console.log(`PASS ${productName}: WM_CLOSE hid HWND ${handle}; task due at ${new Date(task.dueAt).toISOString()}`)
  await until("the scheduled run to complete", task.dueAt + 90_000, async () => {
    assert.equal(await windowsAction("state", window), "hidden", "Native app became visible before the run completed")
    return fixture.assertCompleted(task, hiddenAt) ? true : undefined
  })
  console.log("PASS Windows desktop: closing the native window kept the scheduled OpenCode run alive")

  if (baseline !== undefined && /^\d+$/.test(baseline)) {
    try {
      await until("the real Windows notification in Action Center", Date.now() + 45_000, async () => {
        const current = Number(await windowsAction("notification", notification))
        return current > Number(baseline) ? true : undefined
      })
      assert.equal(await windowsAction("state", window), "hidden", "The app must still be hidden when its notification arrives")
      console.log("PASS Windows desktop: Windows Action Center received the scheduled completion notification")
    } catch (error) {
      failures.push(error)
      console.error(error)
    }
  }

  try {
    const clicked = await windowsAction("tray", ["-Product", productName], 30_000)
    console.log(`Windows desktop tray ${clicked}`)
    await until("the same native window to reopen from the Windows taskbar tray", Date.now() + 15_000, async () =>
      await windowsAction("state", window) === "visible" ? true : undefined)
    assert(fixture.assertCompleted(task, hiddenAt))
    console.log("PASS Windows desktop: clicking the taskbar tray icon restored the original app window")
  } catch (error) {
    failures.push(error)
    console.error(error)
  }
  if (failures.length) throw new AggregateError(failures, `${productName} Windows desktop verification failed`)
  if (process.env.ULTRAWORK_VERIFY_SCHEDULED_HOME === "1") {
    assert(databasePath, "Windows Home verification requires the isolated scheduling database path")
    await verifyHomeCreation(window, databasePath)
  }
}
