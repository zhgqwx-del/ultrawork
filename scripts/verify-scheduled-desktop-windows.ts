import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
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

export async function verifyWindowsDesktop(pid: number, fixture: Fixture, task: Task, productName: string, identifier: string) {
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
}
