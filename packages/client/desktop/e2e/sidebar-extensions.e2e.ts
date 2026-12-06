// sidebar-extensions.e2e.ts — REAL-APP behavioral proof for the sidebar
// task navigation, scheduled task creation, and capability-extension shortcuts.
//
// jsdom can't prove routing/navigation intent end-to-end; this drives the REAL
// rendered LeftSidebar in a real browser and asserts that clicking each shortcut
// deep-links to the CORRECT settings section (the section's nav button goes
// active). The browser also checks the navigation stack, history search and
// narrow-window fit.
//
//   cd packages/client/desktop && bun run --bun e2e/sidebar-extensions.e2e.ts
//   E2E_ENGINE=webkit bun run --bun e2e/sidebar-extensions.e2e.ts   <- WKWebView engine
//   E2E_SIDEBAR_PREVIEW=/tmp/sidebar bun run --bun e2e/sidebar-extensions.e2e.ts
//
// Run BOTH engines: Chromium = Windows WebView2 family, WebKit = macOS/Linux
// WKWebView — the feature ships to all three.
// Needs: built opencode binary (no model key — no prompt is ever sent).
import { chromium, webkit, type Browser, type Page } from "playwright-core"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_BRAND } from "@agent/brand"
import { ScheduleService } from "../../../agent/acp-client/src/scheduling/schedule-service"
import { ScheduleStore } from "../../../agent/acp-client/src/scheduling/schedule-store"
import { createSchedulingRoutes } from "../../../agent/acp-client/src/scheduling/schedule-routes"
import { SCHEDULED_TASKS_PATH } from "../src/lib/scheduling-client"

const DIR = import.meta.dir
const DESKTOP = join(DIR, "..")
const ARCH = process.arch === "arm64" ? "aarch64" : "x86_64"
const TARGET = process.platform === "darwin" ? `${ARCH}-apple-darwin`
  : process.platform === "win32" ? `${ARCH}-pc-windows-msvc.exe` : `${ARCH}-unknown-linux-gnu`
const OPENCODE = join(DESKTOP, "src-tauri/binaries", `opencode-server-${TARGET}`)
const BUN = process.execPath
const PW = "sidebar-extensions-e2e-pw"

// Expected menu order (matches EXTENSION_ENTRIES) and the settings section
// each shortcut must activate. Labels are the English i18n values (config below
// pins language:"en"). `nav` is the exact text of the settings left-nav button
// that must become active after the click.
const ENTRIES = [
  { label: "Channels", nav: "Channels" },
  { label: "Connectors", nav: "Connectors" },
  { label: "Skills", nav: "Skills" },
  { label: "Tools", nav: "Tools" },
]

const procs: ReturnType<typeof Bun.spawn>[] = []
const spawn = (cmd: string[], env: Record<string, string>, cwd?: string) => {
  const p = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" }); procs.push(p); return p
}
async function poll(label: string, fn: () => Promise<boolean>, ms = 60000) {
  const s = Date.now()
  while (Date.now() - s < ms) { try { if (await fn()) return } catch {} await new Promise((r) => setTimeout(r, 400)) }
  throw new Error(`timeout ${label}`)
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "sidebar-extensions-e2e-")))
const ws = join(tmp, "ws"); mkdirSync(ws, { recursive: true })
mkdirSync(join(tmp, ".config/ultrawork"), { recursive: true })
writeFileSync(join(tmp, ".config/ultrawork/opencode.json"), JSON.stringify({
  model: "myqwen/qwen3.7-max",
  provider: { myqwen: { name: "MyQwen", npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://example.invalid/v1", apiKey: "unused-no-prompt-sent" }, models: { "qwen3.7-max": { id: "qwen3.7-max", name: "Qwen3.7 Max", tool_call: true } } } },
}))
const env = {
  HOME: tmp, XDG_CONFIG_HOME: join(tmp, ".config"), XDG_DATA_HOME: join(tmp, ".local/share"),
  XDG_CACHE_HOME: join(tmp, ".cache"), XDG_STATE_HOME: join(tmp, ".local/state"),
  OPENCODE_TEST_HOME: tmp, OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
}
const auth = "Basic " + Buffer.from(`opencode:${PW}`).toString("base64")
const titles = ["Plan the next release", "Review weekly notes"] as const
const clock = Date.UTC(2040, 0, 2)
const scheduleStore = new ScheduleStore(":memory:")
const scheduler = new ScheduleService(scheduleStore, {
  availabilityIssue: () => null,
  now: () => clock,
  prepare: async () => { throw new Error("UI acceptance cannot start a model turn") },
  reconcile: async () => undefined,
})
const controlToken = "a".repeat(64)
const scheduleRoutes = createSchedulingRoutes(scheduler, controlToken)
let temporarilyUnavailableTask: string | undefined

async function schedulingFixture({ operation, payload }: { operation: string; payload?: Record<string, unknown> }) {
  if (operation === "job" && temporarilyUnavailableTask && payload?.jobId === temporarilyUnavailableTask) {
    temporarilyUnavailableTask = undefined
    throw new Error("scheduler_unavailable")
  }
  const readRoutes: Record<string, string> = {
    status: "status", list: "jobs", job: "job", history: "history", sessions: "sessions", deliveryTargets: "delivery-targets",
  }
  const method = operation === "preview" ? "POST" : operation === "save" ? "PUT" : "GET"
  const route = readRoutes[operation] ?? (operation === "preview" ? "preview" : operation === "save" ? "jobs" : undefined)
  if (!route) throw new Error(`Unexpected scheduling fixture call: ${operation}`)
  const query = new URLSearchParams()
  if (method === "GET") for (const [key, value] of Object.entries(payload ?? {})) {
    query.set(key, key === "creation" && value === true ? "1" : String(value))
  }
  const response = await scheduleRoutes.request(`/scheduling/${route}?${query}`, {
    method, headers: { "X-Ultrawork-Schedule-Control": controlToken },
    ...(method !== "GET" && { body: JSON.stringify(payload) }),
  })
  if (!response.ok) throw new Error(`Scheduling fixture returned ${response.status}: ${route}`)
  return response.json()
}

const results: string[] = []
const browserErrors: string[] = []
const check = (name: string, ok: boolean, detail: string) => {
  results.push(`${ok ? "✓" : "✗ FAIL"}  ${name}  [${detail}]`)
  return ok
}

// Read the settings left-nav (w-56) and return the text of the ACTIVE section
// button (active = font-medium → computed fontWeight >= 500). Pure computed
// style on the REAL render, so it can't be faked by matching nav label text
// (every section label is always present in the nav; only one is bold).
async function activeSettingsSection(page: Page): Promise<string | null> {
  return await page.evaluate(() => {
    const nav = document.querySelector('nav[class*="w-56"]')
    if (!nav) return null
    const btns = Array.from(nav.querySelectorAll("button"))
    const active = btns.find((b) => parseInt(getComputedStyle(b as Element).fontWeight || "400", 10) >= 500)
    return active ? (active.textContent || "").trim() : null
  })
}

let browser: Browser | undefined
let allPass = true
// Own every endpoint the test can reach so it can run alongside a desktop app.
const reserve = () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture", { status: 503 }) })
const opencodeReservation = reserve()
const viteReservation = reserve()
const auxiliary = reserve()
const ports = { opencode: opencodeReservation.port!, gateway: auxiliary.port!, knowledge: auxiliary.port!, acp: auxiliary.port! }
const origin = `http://127.0.0.1:${viteReservation.port}`
try {
  opencodeReservation.stop()
  spawn([OPENCODE, "serve", "--port", String(ports.opencode)], { ...env, OPENCODE_SERVER_PASSWORD: PW, OPENCODE_APP_NAME: "ultrawork" }, ws)
  await poll("opencode", async () => (await fetch(`http://127.0.0.1:${ports.opencode}/global/health`, { headers: { authorization: auth } })).ok)
  for (const title of titles) {
    const created = await fetch(`http://127.0.0.1:${ports.opencode}/session`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", "x-opencode-directory": encodeURIComponent(ws) },
      body: JSON.stringify({ title }),
    })
    if (!created.ok) throw new Error(`could not seed OpenCode session (HTTP ${created.status})`)
  }
  viteReservation.stop()
  spawn([BUN, "run", "dev", "--host", "127.0.0.1", "--port", new URL(origin).port], {
    E2E_OPENCODE_PORT: String(ports.opencode), E2E_GATEWAY_PORT: String(ports.gateway), E2E_KNOWLEDGE_PORT: String(ports.knowledge),
  }, DESKTOP)
  await poll("vite", async () => (await fetch(origin)).ok)

  const engine = process.env.E2E_ENGINE === "webkit" ? "webkit" : "chrome"
  console.log(`=== engine: ${engine} ===`)
  browser = engine === "webkit"
    ? await webkit.launch({ headless: true })
    : await chromium.launch({ channel: "chrome", headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, timezoneId: "Asia/Shanghai" })
  page.setDefaultTimeout(5000)
  page.on("pageerror", (error) => browserErrors.push(error.message))
  await page.exposeFunction("schedulingFixture", schedulingFixture)
  await page.addInitScript(({ ws, pw, ports, brand }) => {
    const handlers: Record<string, any> = {
      get_startup_status: () => ({ state: "ready", brand }), get_opencode_profile: () => ({ kind: "managed" }),
      check_directory_exists: () => true, ensure_default_workspace: () => ws, login_shell_path: () => "",
      scan_workspace_changes: () => [], get_sidecar_credentials: () => ({ username: "opencode", password: pw }),
      get_sidecar_ports: () => ports,
      check_cli_connectors: () => [], "plugin:opener|open_url": () => null,
      "plugin:event|listen": () => 0, "plugin:event|unlisten": () => null,
      scheduling_request: (args: object) => (window as any).schedulingFixture(args),
    }
    // @ts-ignore — minimal Tauri IPC + event shim (see sidebar-select.e2e.ts).
    window.__TAURI_INTERNALS__ = { invoke: async (c: string, a: any) => handlers[c] ? handlers[c](a) : null, transformCallback: (cb: any) => cb, metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } }
    // @ts-ignore
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} }
    if (!localStorage.getItem("ultrawork-config")) {
      localStorage.setItem("ultrawork-config", JSON.stringify({ apiBaseUrl: "", apiUsername: "opencode", apiPassword: pw, language: "en" }))
    }
    localStorage.setItem("workspace_path", ws)
  }, { ws, pw: PW, ports, brand: DEFAULT_BRAND })
  await page.goto(origin, { waitUntil: "domcontentloaded" })

  // Sidebar chrome must render (expanded by default).
  await poll("sidebar renders", async () => (await page.locator("aside").count()) > 0)

  const measureRows = () => page.evaluate(() => {
    const aside = document.querySelector("aside")
    const nav = aside?.querySelector("nav")
    if (!aside || !nav) return { ok: false as const }
    const asideRect = aside.getBoundingClientRect()
    const navRect = nav.getBoundingClientRect()
    const actions = Array.from(nav.querySelectorAll("button,a"))
    const rects = actions.map((action) => action.getBoundingClientRect())
    return {
      ok: true as const,
      asideW: Math.round(asideRect.width),
      labels: actions.map((action) => action.getAttribute("aria-label") || action.textContent?.trim()),
      rows: Array.from(new Set(rects.map((rect) => Math.round(rect.top)))),
      overflow: nav.scrollWidth - nav.clientWidth,
      sameWidth: rects.every((r) => Math.abs(r.left - navRect.left) <= 1 && Math.abs(r.right - navRect.right) <= 1),
    }
  })
  const big = await measureRows()
  const expected = ["New Task", "Scheduled Tasks", "Extensions"]
  allPass = check("one labeled column for task actions and extensions", big.ok && JSON.stringify(big.labels) === JSON.stringify(expected), big.labels?.join(", ") ?? "no nav") && allPass
  allPass = check("three rows share the same horizontal margins", big.ok && big.rows.length === 3 && big.overflow <= 1 && big.sameWidth, big.ok ? `rows=${big.rows.join(",")}, overflow=${big.overflow}px, asideW=${big.asideW}` : "no nav") && allPass

  await page.setViewportSize({ width: 900, height: 600 })
  const small = await measureRows()
  allPass = check("small viewport (900x600): navigation stack fits", small.ok && small.rows.length === 3 && small.asideW === big.asideW && small.overflow <= 1 && small.sameWidth, small.ok ? `asideW=${small.asideW}, overflow=${small.overflow}` : "no nav") && allPass
  await page.setViewportSize({ width: 1280, height: 800 })

  const scheduled = page.locator("aside").getByRole("link", { name: "Scheduled Tasks" })
  const newTask = page.locator("aside").getByRole("button", { name: "New Task", exact: true })
  const newTaskBackground = () => newTask.evaluate((button) => getComputedStyle(button).backgroundColor)
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme })
    await poll(`${colorScheme} theme`, () => page.locator(`html.${colorScheme}`).count().then(Boolean), 5000)
    await page.mouse.move(800, 300)
    const idleBackground = await scheduled.evaluate((link) => getComputedStyle(link).backgroundColor)
    const actualBackground = await newTaskBackground()
    allPass = check(`AC-SCHED-028: New Task has the idle navigation background in ${colorScheme} theme`,
      actualBackground === idleBackground, `${actualBackground} / ${idleBackground}`) && allPass
  }
  await page.emulateMedia({ colorScheme: "light" })
  await poll("light theme restored", () => page.locator("html.light").count().then(Boolean), 5000)
  const normalBackground = await scheduled.evaluate((link) => getComputedStyle(link).backgroundColor)
  await scheduled.click()
  await poll("scheduled route", async () => await scheduled.getAttribute("aria-current") === "page")
  await page.mouse.move(800, 300)
  await poll("scheduled active styling", async () => await scheduled.evaluate((link) => getComputedStyle(link).backgroundColor) !== normalBackground)
  allPass = check("scheduled link routes and highlights", new URL(page.url()).pathname === SCHEDULED_TASKS_PATH && await scheduled.getAttribute("aria-current") === "page", page.url()) && allPass
  const scheduledPageBackground = await newTaskBackground()
  allPass = check("AC-SCHED-028: New Task stays idle on Scheduled Tasks", scheduledPageBackground === normalBackground, scheduledPageBackground) && allPass
  await newTask.click()
  await poll("new task returns home", async () => new URL(page.url()).pathname === "/")

  const originalBody = "发送使用现有技能制作的日报到测试群"
  const implicitSentence = `每个工作日9点点，${originalBody}`
  const originalSentence = `创建定时任务：${implicitSentence}`
  const composer = page.getByRole("textbox")
  const sentence = page.getByRole("textbox", { name: "Describe the schedule in one sentence" })
  const form = page.getByRole("form", { name: "Create task" })
  const instruction = form.getByRole("textbox", { name: /Instructions/ })
  const name = form.getByRole("textbox", { name: /Task name/ })
  await page.setViewportSize({ width: 900, height: 600 })
  const createEnabled = page.getByRole("button", { name: "Create and enable", exact: true })
  let unexpectedPrompts = 0
  // Intercept the regression's ordinary-send path before it can reach a model.
  const ordinaryPromptRoute = /\/session\/[^/?]+\/(?:prompt_async|message)(?:\?|$)/
  await page.route(ordinaryPromptRoute, async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    unexpectedPrompts++
    await route.abort()
  })
  for (const [request, hint] of [
    ["Create a scheduled task: every day at 9 AM, send reports, in UTC", /time zone/i],
    ["创建定时任务：每天9点提醒我喝水（纽约时间）", /time zone/i],
    ["创建定时任务：每个工作日9点发送日报（法定节假日除外）", /holiday/i],
    ["每天提醒我喝水", /time of day|specific time|enter a time/i],
    ["每天9点和17点提醒我喝水", /one time/i],
  ] as const) {
    await composer.fill(request)
    const preview = page.getByRole("region", { name: "Scheduled task preview" })
    await preview.getByRole("status").filter({ hasText: hint }).waitFor()
    await composer.press("Enter")
    allPass = check(`AC-SCHED-029: ${request} needs clarification`,
      new URL(page.url()).pathname === "/" && await composer.inputValue() === request &&
      await createEnabled.count() === 0 && unexpectedPrompts === 0 &&
      scheduleStore.jobs().jobs.length === 0 && scheduleStore.history().length === 0,
      "original text retained, no save, run, or ordinary prompt") && allPass
  }
  await page.unroute(ordinaryPromptRoute)
  await composer.fill(originalSentence)
  await poll("a complete explicit plan provides a ready Create and enable button", () => createEnabled.isEnabled(), 5000)
  for (const [entry, source] of [["Review or edit", originalSentence], ["Set as scheduled task", implicitSentence]]) {
    await composer.fill(source)
    await page.getByRole("button", { name: entry, exact: true }).click()
    await poll(`${entry} shows the original sentence and corrected instruction`, async () =>
      await sentence.inputValue() === source && await instruction.inputValue() === originalBody &&
      await name.inputValue() === originalBody, 5000)
    await form.getByText("Monday–Friday at 09:00 · Asia/Shanghai", { exact: true }).waitFor()
    await form.getByText(/^Next run · /).waitFor()
    allPass = check(`AC-SCHED-026/027: ${entry} opens a read-only preview with corrected instructions`,
      scheduleStore.jobs().jobs.length === 0 && scheduleStore.history().length === 0, "zero tasks and runs") && allPass
    await page.getByRole("button", { name: "Cancel", exact: true }).click()
    await poll("cancel returns the original Home draft", async () => await composer.inputValue() === source, 5000)
  }
  await composer.fill(originalSentence)
  await poll("the explicit plan preview is ready after returning from details", () => createEnabled.isEnabled(), 5000)
  await composer.press("Enter")
  allPass = check("AC-SCHED-029: Enter in the composer leaves the plan in preview on Home",
    new URL(page.url()).pathname === "/" && await composer.inputValue() === originalSentence &&
    scheduleStore.jobs().jobs.length === 0 && scheduleStore.history().length === 0, "zero jobs and runs") && allPass
  await createEnabled.press("Enter")
  await page.getByText("Scheduled task created.", { exact: true }).waitFor()
  await poll("the submitted Home draft is cleared", async () => await composer.inputValue() === "", 5000)
  const [created] = scheduleStore.jobs().jobs
  const createdDefinition = created && scheduleStore.jobDetail(created.id).definition
  const weekly = createdDefinition?.schedule
  allPass = check("AC-SCHED-029/030: the explicit action saves one enabled schedule without starting a run",
    new URL(page.url()).pathname === "/" && scheduleStore.jobs().jobs.length === 1 && scheduleStore.history().length === 0 &&
    created?.enabled === true && created.nextDue !== null && createdDefinition?.prompt === originalBody &&
    weekly?.kind === "weekly" && weekly.time === "09:00" && weekly.timeZone === "Asia/Shanghai" &&
    weekly.days.join(",") === "1,2,3,4,5", "one enabled schedule with the previewed time and instruction") && allPass
  temporarilyUnavailableTask = created.id
  await page.getByRole("link", { name: "View task", exact: true }).click()
  await page.getByRole("alert").filter({ hasText: /scheduled task was saved/i }).waitFor()
  allPass = check("AC-SCHED-030: a temporary detail failure retains the confirmed save and its target",
    new URL(page.url()).searchParams.get("taskId") === created.id && scheduleStore.jobs().jobs.length === 1,
    "the original task ID is retained without another write") && allPass
  await page.getByRole("button", { name: "Refresh scheduled tasks" }).click()
  const linkedTask = page.getByRole("form", { name: "Edit task" })
  const linkedName = linkedTask.getByRole("textbox", { name: /Task name/ })
  await linkedName.waitFor()
  allPass = check("AC-SCHED-029: View task opens the saved schedule",
    new URL(page.url()).pathname === SCHEDULED_TASKS_PATH && await linkedName.inputValue() === originalBody &&
    await linkedTask.getByRole("textbox", { name: /Instructions/ }).inputValue() === originalBody,
    "saved name and instruction in the editor") && allPass
  await linkedTask.getByRole("button", { name: "Cancel", exact: true }).click()
  await page.getByRole("button", { name: "Create task", exact: true }).click()
  await poll("blank editor focuses the sentence", () => sentence.evaluate((input) => input === document.activeElement), 5000)
  await sentence.fill("每天早上8点提醒我喝水")
  await poll("sentence fills the instruction without another action", async () => await instruction.inputValue() === "提醒我喝水", 5000)
  const formFits = await form.evaluate((element) => element.scrollWidth <= element.clientWidth)
  allPass = check("AC-SCHED-027: the editor and draft action fit a 900×600 window", formFits, "no horizontal overflow") && allPass
  await form.getByRole("button", { name: "Save draft", exact: true }).click()
  await poll("draft is written to the isolated ledger", async () => scheduleStore.jobs().jobs.length === 2, 5000)
  const draft = scheduleStore.jobs().jobs.find((job) => job.id !== created?.id)
  const savedDefinition = draft && scheduleStore.jobDetail(draft.id).definition
  allPass = check("AC-SCHED-027: explicit Save draft writes the visible instruction and plan",
    draft?.enabled === false && savedDefinition?.prompt === "提醒我喝水" && savedDefinition?.schedule.time === "08:00" &&
    savedDefinition?.schedule.timeZone === "Asia/Shanghai" && scheduleStore.history().length === 0, "one draft and zero runs") && allPass
  await newTask.click()
  await poll("new task returns home", async () => new URL(page.url()).pathname === "/")
  await page.setViewportSize({ width: 1280, height: 800 })

  const aside = page.locator("aside")
  const history = aside.getByRole("region", { name: "History" })
  const search = history.getByRole("button", { name: "Search" })
  const searchInput = history.getByRole("textbox")
  await history.getByText(titles[0], { exact: true }).waitFor()
  await history.getByText(titles[1], { exact: true }).waitFor()
  allPass = check("search belongs to the history region", await search.isVisible() && await aside.locator("nav").getByRole("button", { name: "Search" }).count() === 0, "history has the only search control") && allPass
  await search.click()
  await searchInput.waitFor()
  allPass = check("opening history search focuses its input", await searchInput.evaluate((input) => input === document.activeElement), "search input owns focus") && allPass
  await searchInput.fill(titles[0])
  await history.getByText(titles[1], { exact: true }).waitFor({ state: "hidden" })
  allPass = check("search filters the history list", await history.getByText(titles[0], { exact: true }).isVisible(), titles[0]) && allPass
  await page.mouse.click(800, 300)
  allPass = check("clicking outside preserves an active filter", await searchInput.inputValue() === titles[0], titles[0]) && allPass
  await page.keyboard.press("ControlOrMeta+f")
  allPass = check("Find focuses and selects the current query", await searchInput.evaluate((input: HTMLInputElement) =>
    input === document.activeElement && input.selectionStart === 0 && input.selectionEnd === input.value.length), "query is ready to replace") && allPass
  await history.getByRole("button", { name: "Clear search", exact: true }).click()
  await history.getByText(titles[1], { exact: true }).waitFor()
  allPass = check("clear resets the filter and keeps the field focused", await searchInput.evaluate((input: HTMLInputElement) =>
    input === document.activeElement && !input.value), "empty input owns focus") && allPass
  await page.mouse.click(800, 300)
  await searchInput.waitFor({ state: "hidden" })
  allPass = check("clicking outside closes an empty search", await search.getAttribute("aria-expanded") === "false", "history is unfiltered") && allPass
  await search.click()
  await history.getByRole("heading", { name: "History", exact: true }).click()
  await searchInput.waitFor({ state: "hidden" })
  allPass = check("clicking the history heading closes an empty search", await search.getAttribute("aria-expanded") === "false", "heading is outside the search controls") && allPass
  await search.click()
  await searchInput.press("Tab")
  await searchInput.waitFor({ state: "hidden" })
  allPass = check("leaving an empty search with Tab closes it", await search.getAttribute("aria-expanded") === "false", "keyboard focus moved on") && allPass
  await page.getByRole("button", { name: "Toggle sidebar", exact: true }).click()
  await history.waitFor({ state: "hidden" })
  await page.keyboard.press("ControlOrMeta+f")
  await searchInput.waitFor()
  await searchInput.fill(titles[0])
  await searchInput.press("Escape")
  await searchInput.waitFor({ state: "hidden" })
  await history.getByText(titles[1], { exact: true }).waitFor()
  allPass = check("Find opens a collapsed sidebar and Escape restores it to unfiltered history", await search.evaluate((button) =>
    button === document.activeElement && button.getAttribute("aria-expanded") === "false"), "history trigger owns focus") && allPass
  await search.click()
  await searchInput.waitFor()
  const openRow = history.locator("[data-session-row]").filter({ hasText: titles[0] })
  const expectedSession = await openRow.getAttribute("data-session-row")
  await openRow.click()
  await poll("clicking a history row while an empty field is open picks the intended session", async () =>
    new URL(page.url()).pathname === `/session/${expectedSession}`)
  allPass = check("closing the empty search still opens the row clicked", !await searchInput.isVisible(), titles[0]) && allPass
  await page.mouse.move(800, 300)
  const sessionPageBackground = await newTaskBackground()
  allPass = check("AC-SCHED-028: New Task stays idle on an existing session", sessionPageBackground === normalBackground, sessionPageBackground) && allPass
  await aside.getByRole("button", { name: "New Task", exact: true }).click()
  await poll("new task returns home", async () => new URL(page.url()).pathname === "/")

  const extensions = aside.getByRole("button", { name: "Extensions" })
  const menu = page.getByRole("menu")
  await extensions.focus()
  await extensions.press("Enter")
  await menu.waitFor()
  const menuItems = await menu.getByRole("menuitem").allTextContents()
  allPass = check("extension menu opens from the keyboard with all four destinations", JSON.stringify(menuItems.map((value) => value.trim())) === JSON.stringify(ENTRIES.map(({ label }) => label)), menuItems.join(", ")) && allPass
  await page.keyboard.press("Escape")
  await menu.waitFor({ state: "hidden" })
  await poll("Radix restores focus after closing the menu", () => extensions.evaluate((button) => button === document.activeElement), 5000)
  allPass = check("Escape closes the menu and returns focus", await extensions.evaluate((button) => button === document.activeElement), "trigger owns focus") && allPass

  // Each menu item must open the matching Settings section from the expanded sidebar.
  for (const { label, nav } of ENTRIES) {
    await extensions.click()
    await menu.getByRole("menuitem", { name: label, exact: true }).click()
    await poll(`settings nav after ${label}`, async () => (await page.locator('nav[class*="w-56"]').count()) > 0)
    // The settings page must show and the target section must be the active one.
    let active: string | null = null
    await poll(`section active = ${nav}`, async () => { active = await activeSettingsSection(page); return active === nav })
    allPass = check(`click "${label}" → settings section "${nav}" active`, active === nav, String(active)) && allPass
    const url = page.url()
    allPass = check(`click "${label}" → url is /settings`, url.includes("/settings"), url) && allPass
    if (label !== ENTRIES.at(-1)?.label) {
      await aside.getByRole("button", { name: "New Task" }).click()
      await poll("settings rail returns home", async () => new URL(page.url()).pathname === "/")
    }
  }

  // --- NEGATIVE CONTROL: the detector isn't vacuously true. A section we never
  // navigate to (Models) must NOT read as active at the end (we ended on Tools). ---
  const endActive = await activeSettingsSection(page)
  allPass = check("negative control: 'Models' is NOT the active section (ended on Tools)", endActive !== "Models" && endActive === "Tools", String(endActive)) && allPass
  for (const { label } of ENTRIES) {
    await aside.getByRole("button", { name: label, exact: true }).waitFor()
  }
  await aside.getByRole("button", { name: "Channels", exact: true }).click()
  await poll("collapsed channel shortcut routes directly", async () => await activeSettingsSection(page) === "Channels")

  // --- COLLAPSED-RAIL vertical fit: on /settings the rail is force-collapsed and
  // now carries the four extra icons. On a short (600px) window nothing must be
  // clipped below the fold — the footer avatar stays inside the viewport. ---
  await page.setViewportSize({ width: 1280, height: 600 })
  const rail = await page.evaluate(() => {
    const aside = document.querySelector("aside")
    if (!aside) return { ok: false as const }
    const btns = Array.from(aside.querySelectorAll("button"))
    const maxBottom = Math.max(...btns.map((b) => b.getBoundingClientRect().bottom))
    return { ok: true as const, count: btns.length, maxBottom: Math.round(maxBottom), viewportH: window.innerHeight }
  })
  allPass = check("collapsed rail @600px: no icon clipped below fold", rail.ok && rail.maxBottom <= rail.viewportH, rail.ok ? `maxBottom=${rail.maxBottom} <= vh=${rail.viewportH}, icons=${rail.count}` : "no aside") && allPass

  const preview = process.env.E2E_SIDEBAR_PREVIEW
  if (preview && allPass) {
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => {
        const key = "ultrawork-config"
        const config = JSON.parse(localStorage.getItem(key) ?? "{}")
        localStorage.setItem(key, JSON.stringify({ ...config, language: "zh-Hans", theme }))
      }, theme)
      await page.goto(origin, { waitUntil: "domcontentloaded" })
      await aside.getByRole("button", { name: "新建任务" }).waitFor()
      await aside.getByText(titles[0], { exact: true }).waitFor()
      await page.waitForFunction((theme) => document.documentElement.classList.contains(theme), theme)
      await page.mouse.move(400, 20)
      const bounds = await aside.boundingBox()
      if (!bounds) throw new Error("sidebar screenshot bounds are missing")
      await page.screenshot({ path: `${preview}-${theme}.png`, animations: "disabled", clip: { ...bounds, height: Math.min(350, bounds.height) } })
    }
  }
} catch (e) {
  allPass = false
  results.push(`✗ FAIL  harness error  [${(e as Error).message}]`)
  for (const error of browserErrors.slice(-5)) console.error("Browser runtime error:", error)
} finally {
  auxiliary.stop()
  viteReservation.stop()
  opencodeReservation.stop()
  if (browser) await browser.close()
  await scheduler.close()
  for (const p of procs) try { p.kill() } catch {}
  try { rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log("\n" + results.join("\n") + "\n")
console.log(allPass ? "ALL PASS" : "SOME FAILED")
process.exit(allPass ? 0 : 1)
