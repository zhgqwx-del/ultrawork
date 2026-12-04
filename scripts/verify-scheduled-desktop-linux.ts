import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Database } from "bun:sqlite"
import { scheduledCompletionBody, type ScheduledDesktopFixture, type ScheduledDesktopTask } from "./verify-scheduled-desktop-fixture"

const observerPath = fileURLToPath(new URL("./verify-scheduled-linux-dbus.py", import.meta.url))
const accessibilityPath = fileURLToPath(new URL("./verify-scheduled-linux-atspi.py", import.meta.url))

function command(binary: string, args: string[], timeout = 8_000): string {
  const result = spawnSync(binary, args, { encoding: "utf8", timeout })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${binary} ${args.join(" ")} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

function desktopBus<T>(...args: string[]): T {
  return JSON.parse(command("/usr/bin/python3", ["-B", observerPath, ...args])) as T
}

function desktopAccessibility<T>(operation: string, ...args: string[]): T {
  const timeout = operation === "inspect" ? 20_000 : undefined
  return JSON.parse(command("/usr/bin/python3", ["-B", accessibilityPath, operation, ...args], timeout)) as T
}

async function waitFor<T>(label: string, timeout: number, observe: () => T | undefined): Promise<T> {
  const until = Date.now() + timeout
  let problem: unknown
  while (Date.now() < until) {
    try {
      const result = observe()
      if (result !== undefined) return result
    } catch (error) { problem = error }
    await Bun.sleep(300)
  }
  throw new Error(`Timed out waiting for ${label}${problem ? `: ${String(problem)}` : ""}`, { cause: problem })
}

function visibleWindow(pid: number, productName: string): string | undefined {
  for (const entry of command("wmctrl", ["-lp"]).split("\n")) {
    const fields = /^(0x[\da-f]+)\s+-?\d+\s+(\d+)\s+\S+\s+(.+)$/i.exec(entry.trim())
    if (!fields) continue
    const [, id, owner, title] = fields
    if (Number(owner) === pid && title === productName && mapState(id) === "isviewable") return id
  }
}

function mapState(window: string) {
  const state = /Map State:\s*(\w+)/.exec(command("xwininfo", ["-id", window]))?.[1]
  assert(state, `X11 could not determine visibility for ${window}`)
  return state.toLowerCase()
}

function activeWindow(): string | undefined {
  return /window id # (0x[0-9a-f]+)/i.exec(command("xprop", ["-root", "_NET_ACTIVE_WINDOW"]))?.[1]
}

function isActiveWindow(window: string): boolean {
  const active = activeWindow()
  return active !== undefined && Number(active) === Number(window)
}

async function verifyHomeSchedule(sandbox: string, pid: number, productName: string, window: string, seededId: string) {
  const root = realpathSync(join(sandbox, "data"))
  const ledgers = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, "scheduling", "schedules.sqlite"))
    .filter(existsSync)
  assert.equal(ledgers.length, 1, "Expected exactly one scheduling ledger in the isolated app data")
  const [ledger] = ledgers
  assert.equal(realpathSync(ledger), ledger, "The test ledger must remain inside the isolated app data directory")
  // On WebKitGTK 2.50.4, AT-SPI may expose only a prefix of the wrapped
  // textarea while the app processes the whole draft. Keep exact readback
  // with a one-line fixture that fits both brands' Home windows.
  const marker = randomUUID().slice(0, 8)
  const prompt = `Remind me to check ${marker}`
  const request = `Remind me tomorrow 12:00 to check ${marker}`

  function snapshot() {
    using db = new Database(ledger, { readonly: true })
    assert(db.query("SELECT id FROM jobs WHERE id = ?").get(seededId), "The ledger must contain the fixture's seeded task")
    return {
      jobs: db.query<{ count: number }, []>("SELECT count(*) AS count FROM jobs").get()!.count,
      matches: db.query<{ id: string; enabled: number; deleted: number; next_due: number | null; definition: string; runCount: number }, [string]>(`
        SELECT id, enabled, deleted, next_due, definition, (SELECT count(*) FROM runs WHERE job_id = jobs.id) AS runCount
        FROM jobs WHERE instr(definition, ?) > 0
      `).all(marker),
    }
  }

  function drive(operation: string) {
    assert.equal(visibleWindow(pid, productName), window, "AT-SPI must target the original process's reopened X11 window")
    assert(isActiveWindow(window), "The verified X11 window must be focused for native Home input")
    const result = desktopAccessibility<{ operation: string; pid: number; window: string }>(operation, String(pid), productName, window, request)
    assert.deepEqual(result, { operation, pid, window })
    return true
  }

  await waitFor("the installed process's accessible Home field", 15_000, () => drive("ready"))
  const before = snapshot()
  assert.equal(before.matches.length, 0, "The new marker must be absent before native input")
  drive("type")
  await waitFor("the named enabled Home confirmation in the native window", 20_000, () => drive("preview"))
  drive("enter")
  await Bun.sleep(800)
  await waitFor("the editable Home preview to remain after pressing Enter", 4_000, () => drive("preview"))
  assert.deepEqual(snapshot(), before, "Native typing and Enter must cause no scheduled task writes")
  console.log(`PASS ${productName}: native Home preview and Enter left the isolated ledger unchanged`)

  drive("activate") // Submit through the exact named button only once, even if the receipt times out.
  await waitFor("one enabled future Home task in the isolated ledger", 10_000, () => {
    const state = snapshot()
    assert.equal(state.matches.length, 1, "The explicit native confirmation must create exactly one matching task")
    assert.equal(state.jobs, before.jobs + 1, "The explicit confirmation must add only one ledger row")
    const [job] = state.matches
    assert.equal(job.enabled, 1)
    assert.equal(job.deleted, 0)
    assert(job.next_due !== null && job.next_due > Date.now(), "The enabled task must have an upcoming time")
    assert.equal(job.runCount, 0, "Creation must not start the new task immediately")
    const definition = JSON.parse(job.definition)
    assert.equal(definition.prompt, prompt, "The ledger must save the previewed instruction")
    assert.equal(definition.schedule.kind, "once")
    assert.equal(definition.schedule.time, "12:00")
    return true
  })
  console.log(`PASS ${productName}: AT-SPI Create and enable wrote one enabled future task and no run`)
}

interface NativeReceipt {
  pid: number | null
  app: string
  summary: string
  body: string
  id: number
  daemon: string
}

export async function createLinuxDesktopDriver(sandbox: string) {
  assert(process.platform === "linux" && process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS,
    "Linux desktop verification requires a private X11 and D-Bus session")
  const receipts = join(sandbox, "desktop-notifications.jsonl")
  const verifyHome = process.env.ULTRAWORK_VERIFY_SCHEDULED_HOME === "1"
  const children: { child: ChildProcess; done: Promise<void>; label: string }[] = []
  let desktopLog = ""
  let accessibilityPreviouslyEnabled: boolean | undefined

  function launch(label: string, binary: string, args: string[]) {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] })
    const done = new Promise<void>((resolve) => {
      child.once("error", (error) => { desktopLog += `${label}: ${error}\n`; resolve() })
      child.once("exit", () => resolve())
    })
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
      desktopLog = (desktopLog + String(chunk)).slice(-6000)
    })
    children.push({ child, done, label })
  }

  async function close() {
    for (const { child } of [...children].reverse()) child.kill("SIGTERM")
    await Promise.race([Promise.all(children.map(({ done }) => done)), Bun.sleep(2_000)])
    for (const { child, label } of children) {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        console.warn(`Stopping the isolated desktop ${label} after its exit deadline`)
        child.kill("SIGKILL")
      }
    }
    await Promise.race([Promise.all(children.map(({ done }) => done)), Bun.sleep(2_000)])
    if (accessibilityPreviouslyEnabled !== undefined) {
      const previous = accessibilityPreviouslyEnabled
      accessibilityPreviouslyEnabled = undefined
      desktopAccessibility("restore", String(previous))
    }
  }

  try {
    launch("window manager", "openbox", [])
    launch("D-Bus observer", "/usr/bin/python3", ["-B", observerPath, "watch", receipts, scheduledCompletionBody])
    await waitFor("Openbox and the D-Bus observer", 20_000, () => {
      if (desktopLog.includes("READY\n") && /Name:\s*Openbox/i.test(command("wmctrl", ["-m"]))) return true
    })
    const notificationDaemon = await waitFor("the native XFCE notification daemon", 20_000, () => {
      const server = desktopBus<{ name: string; version: string; owner: string }>("notification-server")
      assert.match(server.name, /xfce/i)
      assert.match(server.owner, /^:[0-9.]+$/)
      return server
    }).then((daemon) => ({ daemon }), (error: unknown) => ({ error }))
    console.log("PASS Linux desktop initialized with Openbox and the tray protocol observer")
    if ("daemon" in notificationDaemon) {
      console.log(`PASS Native notification service ${notificationDaemon.daemon.name} ${notificationDaemon.daemon.version} started`)
    }
    if (verifyHome) accessibilityPreviouslyEnabled = desktopAccessibility<{ previousEnabled: boolean }>("initialize").previousEnabled

    return {
      async verify(pid: number, fixture: ScheduledDesktopFixture, armed: ScheduledDesktopTask, productName: string) {
        try {
          const window = await waitFor(`the installed process's real ${productName} window`, 30_000,
            () => visibleWindow(pid, productName))
          const label = `Open ${productName}`
          const item = await waitFor("the installed process's exported tray menu", 25_000,
            () => desktopBus<{ id: number; path: string; pid: number }>("find-menu", String(pid), label))
          command("wmctrl", ["-i", "-a", window])
          await waitFor("activation of the installed process's window", 5_000, () => isActiveWindow(window) ? true : undefined)
          console.log(`PASS ${productName}: native X11 window ${window} is visible and active; tray menu item ${item.id} exists`)
          command("wmctrl", ["-i", "-c", window])
          await waitFor("the window manager close to hide the original window", 10_000, () => {
            const state = mapState(window)
            // An unmapped X11 window cannot receive input. The EWMH property on
            // the root can still name the most recently active window.
            assert.equal(state, "isunmapped", `X11 window ${window} map state ${state}, _NET_ACTIVE_WINDOW ${activeWindow() ?? "unset"}`)
            return true
          })
          const hiddenAt = Date.now()
          assert(hiddenAt < armed.dueAt, "The real X11 window must hide before the task becomes due")
          console.log(`PASS ${productName}: X11 close hid ${window}; task due at ${new Date(armed.dueAt).toISOString()}`)

          function stillHidden() {
            assert.equal(mapState(window), "isunmapped", "The original native window must stay hidden")
            process.kill(pid, 0)
          }
          for (;;) {
            stillHidden()
            if (fixture.assertCompleted(armed, hiddenAt)) break
            assert(Date.now() < armed.dueAt + 45_000, "The scheduled run did not finish while the window was hidden")
            await Bun.sleep(500)
          }
          console.log(`PASS ${productName}: the original hidden process completed the scheduled OpenCode turn`)

          const failures: Error[] = []
          try {
            if ("error" in notificationDaemon) throw notificationDaemon.error
            const receiptDeadline = Date.now() + 65_000
            const image = basename(readlinkSync(`/proc/${pid}/exe`))
            for (;;) {
              stillHidden()
              assert(fixture.assertCompleted(armed, hiddenAt))
              const seen = existsSync(receipts) ? readFileSync(receipts, "utf8").trim().split("\n").filter(Boolean)
                .map((line) => JSON.parse(line) as NativeReceipt) : []
              const matching = seen.filter((notice) => (notice.pid === pid || notice.pid === null && notice.app === image)
                && notice.summary === productName && notice.body === scheduledCompletionBody)
              if (matching.length) {
                assert.equal(matching.length, 1, "The scheduled run produced duplicate native notifications")
                const [receipt] = matching
                assert.equal(receipt.daemon, notificationDaemon.daemon.owner, "The installed notification daemon must acknowledge the notification")
                assert(receipt.id > 0, "The native notification daemon did not accept the completion notification")
                console.log(`PASS ${productName}: XFCE acknowledged the hidden window's scheduled completion notification (ID ${receipt.id})`)
                break
              }
              assert(Date.now() < receiptDeadline, "No native XFCE completion notification arrived while the window was hidden")
              await Bun.sleep(500)
            }
          } catch (error) {
            failures.push(new Error(`Completion notification: ${String(error)}`, { cause: error }))
          }

          try {
            stillHidden()
            const click = desktopBus<typeof item>("click-menu", String(pid), label)
            assert.deepEqual(click, item, "The same installed process must own the clicked tray menu item")
            await waitFor("tray activation to reopen and focus the original native window", 12_000, () => {
              if (mapState(window) === "isviewable" && isActiveWindow(window)) return true
            })
            assert(fixture.assertCompleted(armed, hiddenAt))
            console.log(`PASS ${productName}: clicking the real tray menu over D-Bus reopened ${window}`)
          } catch (error) {
            failures.push(new Error(`Tray reopen: ${String(error)}`, { cause: error }))
          }
          if (failures.length) throw new AggregateError(failures, "Linux desktop acceptance did not complete")
          if (verifyHome) {
            try {
              await verifyHomeSchedule(sandbox, pid, productName, window, armed.id)
            } catch (error) {
              try {
                const tree = desktopAccessibility("inspect", String(pid), productName, window, "")
                console.error(`AT-SPI descendants of the reopened ${productName} window: ${JSON.stringify(tree)}`)
              } catch (inspectionError) {
                console.error(`Could not inspect the reopened ${productName} window's AT-SPI tree: ${inspectionError}`)
              }
              throw error
            }
          }
        } catch (error) {
          console.error(desktopLog)
          throw error
        }
      },
      close,
    }
  } catch (error) {
    console.error(desktopLog)
    await close()
    throw error
  }
}
