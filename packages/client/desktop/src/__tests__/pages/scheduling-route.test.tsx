import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { Outlet, RouterProvider } from "react-router-dom"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { router } from "@/router"
import { APP_BRAND } from "@/lib/brand"
import { formatDateTime } from "@/lib/format-time"
import { ApiError } from "@agent/api-client"
import type { ScheduledJob, ScheduledJobSummary, ScheduledRun } from "@/lib/scheduling-client"

const { invoke, setWorkspace, getSession, createApiClient, listSessions } = vi.hoisted(() => ({
  invoke: vi.fn(), setWorkspace: vi.fn(), getSession: vi.fn(), createApiClient: vi.fn(), listSessions: vi.fn(),
}))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@agent/api-client", async (importOriginal) => ({ ...(await importOriginal<typeof import("@agent/api-client")>()), createApiClient }))
vi.mock("@/components/layout", async () => {
  const { SidebarProvider } = await import("@/components/layout/sidebar-context")
  const { DraftProvider } = await import("@/lib/draft-context")
  return { RootLayout: () => <DraftProvider><SidebarProvider><Outlet /></SidebarProvider></DraftProvider> }
})
vi.mock("@/components/layout/top-bar", () => ({ TopBar: () => null }))
vi.mock("@/pages", () => ({
  HomePage: () => null, SessionPage: () => <p>Original chat</p>, SettingsPage: () => null,
  OrchestrationPage: () => null, OrchestrationRunPage: () => null, WorkspaceSelectorPage: () => null,
}))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ workspacePath: "/workspace", recentPaths: [], setWorkspace }) }))
vi.mock("@/lib/agent-context", () => ({ useAgents: () => ({ agents: [], bindSessionAgent: vi.fn() }) }))
vi.mock("@/lib/config-context", () => ({ useConfig: () => ({ config: { apiBaseUrl: "auto" } }) }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({
  t: (key: string, params?: Record<string, string>) => key.startsWith("schedule.recurrence.") && params
    ? [key, ...Object.values(params)].join(" ") : key,
  language: "en",
}) }))
vi.mock("@/lib/sse-context", () => ({ useConnector: () => ({ getBackend: () => ({ http: { listSessions } }) }) }))
vi.mock("@/components/chat/model-selector", () => ({ ModelSelector: () => null }))

const saved = { id: "60712914-b18d-4d0d-90df-9df164833b31", version: 1 }

beforeEach(() => {
  invoke.mockReset()
  setWorkspace.mockReset()
  getSession.mockReset()
  listSessions.mockReset()
  createApiClient.mockReset().mockReturnValue({ getSession })
})
afterEach(() => cleanup())

test("/scheduling previews a real schedule and tests a draft without enabling automatic execution", async () => {
  let job: unknown
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (command !== "scheduling_request") return undefined
    switch (operation) {
      case "status": return { state: "ready", supportedModes: ["opencode"] }
      case "list": return { jobs: job ? [job] : [], autoPaused: false }
      case "history": return { runs: [] }
      case "preview": return { nextDue: Date.UTC(2040, 0, 1, 9) }
      case "deliveryTargets": return { targets: [] }
      case "save": job = { ...saved, ...payload, nextDue: null }; return saved
      case "run": return { run: {} }
      default: throw new Error(`Unexpected operation ${operation}`)
    }
  })

  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  const create = await screen.findByRole("button", { name: "schedule.create" })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.manual" }))
  expect(screen.getByRole("button", { name: "schedule.test" })).toBeDisabled()
  fireEvent.change(screen.getByLabelText("schedule.name"), { target: { value: "Daily summary" } })
  fireEvent.change(screen.getByLabelText("schedule.prompt"), { target: { value: "Summarize recent reports" } })
  fireEvent.change(screen.getByLabelText("schedule.timeZone"), { target: { value: "UTC" } })
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "preview", payload: { schedule: { kind: "daily", time: "09:00", timeZone: "UTC" } },
  }))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.test" })))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "save", payload: { enabled: false, definition: {
      title: "Daily summary", prompt: "Summarize recent reports", workspace: "/workspace",
      agentId: "opencode:default", mode: { kind: "single" }, schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
    } },
  })
  expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "run", payload: { jobId: saved.id, requestKey: expect.any(String) },
  })
  expect(screen.getByRole("tab", { name: "schedule.history" })).toHaveAttribute("aria-selected", "true")
  fireEvent.mouseDown(screen.getByRole("tab", { name: "schedule.jobs" }), { button: 0 })
  expect(await screen.findByRole("heading", { name: "Daily summary" })).toBeInTheDocument()
})

function waitingRun(overrides: Partial<ScheduledRun> = {}): ScheduledRun {
  return {
    id: "3942ca0a-5c7a-463a-b28a-cb249e98cbae", job_id: saved.id, job_title: "Server report",
    scheduled_at: null, accepted_at: 1_811_234_500_000, submitted_at: 1_811_234_500_000,
    session_id: "ses_waiting", workspace: "/original/workspace", state: "submitted", reason: null,
    backend_identity: JSON.stringify({ kind: "managed", brandId: APP_BRAND.brandId }),
    waiting_ms: 8_000, waiting_since: 1_811_234_500_000, interaction_deadline: 1_811_235_000_000, stop_requested: 0,
    ...overrides,
  }
}

test("AC-SCHED-001/019: a task's history opens the filtered view and focuses its heading", async () => {
  const job: ScheduledJob = { ...saved, enabled: true, nextDue: null, definition: {
    title: "Pinned report", prompt: "Summarize reports", workspace: "/ws", agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
  } }
  const run = waitingRun({ job_title: job.definition.title, waiting_since: null, state: "completed" })
  const other = waitingRun({ id: "other", job_id: "other-job", job_title: "Unrelated run" })
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return { jobs: [job], autoPaused: false }
    if (operation === "history") return { runs: payload?.jobId ? [run] : [run, other] }
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  const card = await screen.findByRole("article")
  fireEvent.click(within(card).getByRole("button", { name: "schedule.history" }))
  expect(screen.getByRole("tab", { name: "schedule.history" })).toHaveAttribute("aria-selected", "true")
  const heading = screen.getByRole("heading", { name: /schedule.history.*Pinned report/ })
  expect(heading).toHaveFocus()
  const history = screen.getByRole("tabpanel")
  expect(within(history).getByText("Pinned report")).toBeInTheDocument()
  expect(within(history).queryByText("Unrelated run")).not.toBeInTheDocument()
  expect(new URLSearchParams(router.state.location.search).get("jobId")).toBe(job.id)
})

test("AC-SCHED-001: editing on a later task page loads its full prompt and restores focus on cancel", async () => {
  const job: ScheduledJob = { ...saved, enabled: true, nextDue: null, definition: {
    title: "Report to edit", prompt: "测".repeat(32_000), workspace: "/ws", agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
  } }
  const { prompt, ...definition } = job.definition
  const summary = { ...job, definition }
  const first = { ...summary, id: "17821f24-b048-42e3-8fea-27072fbcab64", definition: { ...definition, title: "First page" } }
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return payload?.after === 40
      ? { jobs: [summary], autoPaused: false }
      : { jobs: [first], autoPaused: false, nextCursor: 40 }
    if (operation === "job" && payload?.jobId === job.id) return job
    if (operation === "history") return { runs: [] }
    if (operation === "deliveryTargets") return { targets: [] }
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  expect(await screen.findByRole("heading", { name: "First page" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "schedule.nextTasks" }))
  const actions = await screen.findByRole("button", { name: /schedule.moreActions.*Report to edit/ })
  expect(screen.queryByRole("heading", { name: "First page" })).not.toBeInTheDocument()
  fireEvent.keyDown(actions, { key: "Enter" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "schedule.edit" }))
  expect(await screen.findByLabelText("schedule.name")).toHaveValue("Report to edit")
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue(prompt)
  expect(screen.getByLabelText("schedule.name")).toHaveFocus()
  expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "schedule.cancel" }))
  expect(screen.getByRole("button", { name: /schedule.moreActions.*Report to edit/ })).toHaveFocus()
  fireEvent.click(screen.getByRole("button", { name: "schedule.previousTasks" }))
  expect(await screen.findByRole("heading", { name: "First page" })).toBeInTheDocument()
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
})

test("AC-SCHED-019/022: a separate pending run appears before a newer history page and gates Run now", async () => {
  const pending = waitingRun()
  const latest = waitingRun({ id: "latest", job_title: "Recently skipped", accepted_at: pending.accepted_at + 100,
    waiting_since: null, state: "skipped", reason: "overlap" })
  const job: ScheduledJobSummary = { ...saved, enabled: true, nextDue: null, latestRun: latest, hasActiveRun: true, definition: {
    title: "Server report", workspace: "/ws", agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
  } }
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return { jobs: [job], autoPaused: false }
    if (operation === "history") return { runs: [latest], pendingRuns: [pending] }
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  const card = await screen.findByRole("article")
  expect(within(card).getByText("schedule.state.skipped")).toBeVisible()
  expect(within(card).getByRole("button", { name: "schedule.runNow" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "schedule.pendingRuns" }))
  const [first, second] = screen.getAllByRole("listitem")
  expect(within(first!).getByRole("button", { name: "schedule.respond" })).toBeVisible()
  expect(within(second!).getByText("Recently skipped")).toBeVisible()
  expect(screen.getByText(/schedule.historyDeviceTime/)).toBeVisible()
})

async function renderHistory(runs: ScheduledRun[]) {
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready", supportedModes: ["opencode"] }
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs }
    return { ok: true }
  })
  await router.navigate("/scheduling?view=history")
  render(<RouterProvider router={router} />)
}

test("AC-SCHED-022: Team history shows the earliest known request expiry within the overall wait limit", async () => {
  const expiredFirst = 1_811_234_620_000
  const waitStarted = 1_811_234_500_000
  const overallLimit = waitStarted + 60_000
  const requests = JSON.stringify([
    { sessionId: "ses_member_a", id: "permission_a", deadlineAt: expiredFirst },
    { sessionId: "ses_member_b", id: "question_b", deadlineAt: 1_811_234_740_000 },
    { sessionId: "ses_member_c", id: "unknown", deadlineAt: "invalid" },
  ])
  await renderHistory([
    waitingRun({ mode_kind: "team", job_title: "Known Team deadline", interaction_deadline: null, pending_interactions: requests }),
    waitingRun({ id: "limited", mode_kind: "team", job_title: "Limited Team budget", waiting_ms: 29 * 60_000,
      interaction_deadline: null, pending_interactions: requests }),
    waitingRun({ id: "legacy", mode_kind: "team", job_title: "Legacy Team wait", interaction_deadline: null }),
  ])

  const known = (await screen.findByText("Known Team deadline")).closest("li")!
  const limited = screen.getByText("Limited Team budget").closest("li")!
  const legacy = screen.getByText("Legacy Team wait").closest("li")!
  expect(within(known).getByText(`schedule.earliestReplyBy · ${formatDateTime(expiredFirst, "en")}`)).toBeVisible()
  expect(within(limited).getByText(`schedule.earliestReplyBy · ${formatDateTime(overallLimit, "en")}`)).toBeVisible()
  expect(within(legacy).queryByText(/schedule\.(earliestReplyBy|replyBy)/)).not.toBeInTheDocument()
})

test("AC-SCHED-016: an external run opens after the native scheduler verifies its workspace alias", async () => {
  const run = waitingRun({ agent_id: "acp:fixture", workspace: "/original/工作区 链接", state: "completed", waiting_since: null })
  const canonical = "/original/实际 工作区"
  listSessions.mockResolvedValue([{ sessionId: run.session_id, agentId: "fixture", cwd: canonical }])
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs: [run] }
    if (operation === "workspaceMatch") return { matches: payload.runId === run.id && payload.workspace === canonical }
  })
  await router.navigate("/scheduling?view=history")
  render(<RouterProvider router={router} />)
  const history = await screen.findByRole("button", { name: "schedule.openSession" })
  await act(async () => fireEvent.click(history))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "workspaceMatch", payload: { runId: run.id, workspace: canonical },
  })
  expect(setWorkspace).toHaveBeenCalledWith(run.workspace)
  expect(screen.getByText("Original chat")).toBeInTheDocument()
})

test("/scheduling navigates to a pending run only after verifying its original workspace", async () => {
  getSession.mockResolvedValueOnce({ id: "ses_waiting", directory: "/other" })
  getSession.mockResolvedValueOnce({ id: "ses_waiting", directory: "/original/workspace" })
  await renderHistory([waitingRun()])
  const respond = await screen.findByRole("button", { name: "schedule.respond" })
  expect(screen.getByText(/schedule.replyBy/)).toBeInTheDocument()

  await act(async () => fireEvent.click(respond))
  expect(setWorkspace).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/scheduling")

  await act(async () => fireEvent.click(respond))
  expect(createApiClient).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: "/original/workspace" }))
  expect(getSession).toHaveBeenLastCalledWith("ses_waiting")
  expect(setWorkspace).toHaveBeenCalledWith("/original/workspace")
  expect(await screen.findByText("Original chat")).toBeInTheDocument()
})

test("/scheduling stops only the intended run and retries delivery without queueing a chat", async () => {
  const waiting = waitingRun()
  const deliveryRun = waitingRun({ id: "1c969884-c027-4a0c-aec5-6e7556df7483", state: "completed", delivery_state: "unknown", waiting_since: null })
  await renderHistory([waiting, deliveryRun])
  const stop = await screen.findByRole("button", { name: "schedule.stop" })
  await act(async () => fireEvent.click(stop))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "stop", payload: { runId: waiting.id } })
  fireEvent.click(screen.getByRole("button", { name: "schedule.retryDelivery" }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "retryDelivery" }))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.confirmDeliveryAction" })))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "retryDelivery", payload: { runId: deliveryRun.id } })
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))
})

test("/scheduling distinguishes a verified deleted chat from other connection failures", async () => {
  getSession.mockRejectedValueOnce(new Error("sidecar not reachable"))
  getSession.mockRejectedValueOnce(new ApiError(404, "Not Found"))
  await renderHistory([waitingRun({ state: "completed", waiting_since: null })])
  const open = await screen.findByRole("button", { name: "schedule.openSession" })

  await act(async () => fireEvent.click(open))
  expect(screen.queryByText("schedule.reason.session_deleted")).not.toBeInTheDocument()
  await act(async () => fireEvent.click(open))
  expect(screen.getByText("schedule.reason.session_deleted")).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "schedule.openSession" })).not.toBeInTheDocument()
  expect(setWorkspace).not.toHaveBeenCalled()
  expect(screen.getByText("Server report")).toBeInTheDocument()
})

test("/scheduling pauses a task by version without saving or rebinding it", async () => {
  let job: ScheduledJob = { ...saved, enabled: true, nextDue: 1_811_234_500_000, definition: {
    title: "Manual audit", prompt: "Inspect reports", workspace: "/ws", agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
    backendIdentity: { kind: "custom", brandId: APP_BRAND.brandId, baseUrl: "https://prior.example", username: "user" },
  } }
  let paused = false
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready", supportedModes: ["opencode"] }
    if (operation === "list") return { jobs: [job], autoPaused: paused }
    if (operation === "history") return { runs: [] }
    if (operation === "enable") {
      job = { ...job, enabled: payload.enabled, version: job.version + 1, nextDue: null }
      return { id: job.id, version: job.version }
    }
    if (operation === "pause") { paused = payload.paused; return { ok: true } }
    throw new Error(`Unexpected operation ${operation}`)
  })

  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  const actions = await screen.findByRole("button", { name: /schedule.moreActions.*Manual audit/ })
  fireEvent.keyDown(actions, { key: "Enter" })
  const pause = await screen.findByRole("menuitem", { name: "schedule.pause" })
  expect(pause).not.toHaveAttribute("aria-disabled", "true")
  await act(async () => fireEvent.click(pause))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "enable", payload: { ...saved, enabled: false } })
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  await screen.findByText("schedule.inactive")
  fireEvent.keyDown(actions, { key: "Enter" })
  expect(await screen.findByRole("menuitem", { name: "schedule.resume" })).toHaveAttribute("aria-disabled", "true")
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })

  const pauseAll = screen.getByRole("button", { name: "schedule.pauseAll" })
  await act(async () => fireEvent.click(pauseAll))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "pause", payload: { paused: true } })
  expect(await screen.findByRole("button", { name: "schedule.resumeAll" })).toBeEnabled()
})

test("/scheduling distinguishes a failed load from a valid empty history", async () => {
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    throw "storage_unavailable"
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  expect(await screen.findByRole("alert")).toHaveTextContent("schedule.readFailed")
  expect(screen.queryByText("schedule.emptyJobs")).not.toBeInTheDocument()
  expect(screen.queryByText("schedule.emptyRuns")).not.toBeInTheDocument()
})

test("/scheduling reports a starting scheduler and enables creation after it becomes ready", async () => {
  let started = false
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: started ? "ready" : "starting" }
    if (!started) throw "The scheduling service is unavailable."
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs: [] }
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  const create = screen.getByRole("button", { name: "schedule.create" })
  await act(async () => {})
  expect(screen.getByRole("status")).toHaveTextContent("schedule.loading")
  expect(create).toBeDisabled()
  expect(screen.queryByText("schedule.emptyJobs")).not.toBeInTheDocument()

  started = true
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.refresh" })))
  expect(create).toBeEnabled()
  expect(screen.getByText("schedule.emptyJobs")).toBeInTheDocument()
})

test("AC-SCHED-030: the Home success link opens the exact task even when it is off the first page", async () => {
  const job: ScheduledJob = { ...saved, enabled: true, nextDue: Date.UTC(2040, 0, 2), definition: {
    title: "Recently created report", prompt: "Summarize the project", workspace: "/workspace", agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "08:00", timeZone: "Asia/Shanghai" },
  } }
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs: [] }
    if (operation === "job") return job
    if (operation === "deliveryTargets") return { targets: [] }
    if (operation === "preview") return { nextDue: job.nextDue }
    throw new Error(`Unexpected operation ${operation}`)
  })
  await router.navigate(`/scheduling?taskId=${job.id}`)
  render(<RouterProvider router={router} />)

  expect(await screen.findByRole("heading", { name: "schedule.edit" })).toBeVisible()
  expect(screen.getByLabelText("schedule.name")).toHaveValue(job.definition.title)
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "job", payload: { jobId: job.id } })
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
})

test("AC-SCHED-030: refresh retries a confirmed task's temporarily unavailable detail", async () => {
  const job: ScheduledJob = { ...saved, enabled: true, nextDue: Date.UTC(2040, 0, 2), definition: {
    title: "Saved task on a later page", prompt: "Read the report", workspace: "/workspace", agentId: "opencode:default",
    mode: { kind: "single" }, schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
  } }
  let detailReads = 0
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return { jobs: [], autoPaused: false, nextCursor: 40 }
    if (operation === "history") return { runs: [] }
    if (operation === "deliveryTargets") return { targets: [] }
    if (operation === "preview") return { nextDue: job.nextDue }
    if (operation === "job" && payload?.jobId === job.id) {
      if (++detailReads === 1) throw "scheduler_unavailable"
      return job
    }
    throw new Error(`Unexpected operation ${operation}`)
  })
  await router.navigate(`/scheduling?taskId=${job.id}`, { state: { confirmedScheduleId: job.id } })
  render(<RouterProvider router={router} />)

  expect(await screen.findByRole("alert")).toHaveTextContent("schedule.savedDetailUnavailable")
  expect(router.state.location.search).toBe(`?taskId=${job.id}`)
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.refresh" })))
  expect(await screen.findByRole("heading", { name: "schedule.edit" })).toBeVisible()
  expect(screen.getByLabelText("schedule.name")).toHaveValue(job.definition.title)
  expect(router.state.location.search).toBe("")
  expect(detailReads).toBe(2)
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
})

test("AC-SCHED-027: /scheduling starts with a sentence and requires a separate save", async () => {
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command === "check_directory_exists") return true
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready", supportedModes: ["opencode"] }
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs: [] }
    if (operation === "preview") return { nextDue: Date.UTC(2040, 0, 1, 8) }
    if (operation === "deliveryTargets") return { targets: [] }
    if (operation === "save") return saved
    throw new Error(`Unexpected operation ${operation}`)
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)
  const create = screen.getByRole("button", { name: "schedule.create" })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  const sentence = screen.getByLabelText("schedule.quickFill.label")
  expect(sentence).toHaveFocus()
  fireEvent.change(sentence, { target: { value: "等我想起来再提醒我喝水" } })
  expect(screen.getByRole("alert")).toBeVisible()

  fireEvent.compositionStart(sentence)
  fireEvent.change(sentence, { target: { value: "每天早上8点提醒我喝水" } })
  fireEvent.keyDown(sentence, { key: "Enter", isComposing: true })
  expect(screen.getByRole("button", { name: "schedule.enable" })).toBeDisabled()
  fireEvent.compositionEnd(sentence)
  expect(screen.getByLabelText("schedule.name")).toHaveValue("提醒我喝水")
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("提醒我喝水")
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  fireEvent.click(screen.getByText("schedule.quickFill.details"))
  expect(screen.getByLabelText("schedule.time")).toHaveValue("08:00")
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "preview", payload: { schedule: { kind: "daily", time: "08:00", timeZone } },
  }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))

  fireEvent.change(screen.getByLabelText("schedule.prompt"), { target: { value: "提醒我喝一杯水" } })
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.draft" })))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "save", payload: { enabled: false, definition: {
      title: "提醒我喝水", prompt: "提醒我喝一杯水", workspace: "/workspace",
      agentId: "opencode:default", mode: { kind: "single" }, schedule: { kind: "daily", time: "08:00", timeZone },
    } },
  })
})

test("/scheduling releases an unverified restart only after confirming the exact old run", async () => {
  const run = waitingRun({ waiting_since: null, reason: "restart_unverified" })
  let interrupted = false
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready" }
    if (operation === "list") return { jobs: [], autoPaused: false, ...(!interrupted && { recoveryRun: { id: run.id, job_title: run.job_title } }) }
    if (operation === "history") return { runs: [] }
    if (operation === "confirmInterruption") { interrupted = true; return { ok: true } }
    throw new Error(`Unexpected operation ${operation}`)
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)

  const verify = await screen.findByRole("button", { name: "schedule.recovery.review" })
  expect(screen.getByText("Server report")).toBeInTheDocument()
  fireEvent.click(verify)
  fireEvent.click(screen.getByRole("button", { name: "schedule.cancel" }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "confirmInterruption" }))
  fireEvent.click(screen.getByRole("button", { name: "schedule.recovery.review" }))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.recovery.confirm" })))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "confirmInterruption", payload: { runId: run.id, confirmed: true } })
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))
  expect(screen.queryByText("Server report")).not.toBeInTheDocument()
})

test("AC-SCHED-001/005: cards expose the full recurrence and keep manual delivery behind confirmation", async () => {
  const weekly: ScheduledJob = {
    ...saved, enabled: true, nextDue: Date.UTC(2040, 0, 2, 1, 30),
    definition: {
      title: "Weekly report", prompt: "Summarize updates", workspace: "/reports",
      agentId: "opencode:default", mode: { kind: "team", memberIds: ["acp:member"] },
      schedule: { kind: "weekly", days: [0, 3, 1], time: "09:30", timeZone: "Asia/Shanghai" },
      deliveryTargetId: "group",
    },
  }
  const once: ScheduledJob = {
    ...weekly, id: "d2d1cd5a-093c-4de9-ac0d-a447953e7315", enabled: false, nextDue: null,
    definition: {
      ...weekly.definition, title: "One-day reminder", mode: { kind: "single" },
      schedule: { kind: "once", date: "2040-01-01", time: "12:00", timeZone: "America/Los_Angeles" },
    },
  }
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state: "ready", supportedModes: ["opencode", "team"] }
    if (operation === "list") return { jobs: [weekly, once], autoPaused: false }
    if (operation === "history") return { runs: [] }
    throw new Error(`Unexpected operation ${operation}`)
  })
  await router.navigate("/scheduling")
  render(<RouterProvider router={router} />)

  const card = within((await screen.findByRole("heading", { name: "Weekly report" })).closest("article")!)
  expect(card.getByText(/Mon, Wed, Sun 09:30/)).toBeVisible()
  expect(card.getByText(/schedule.timeZone Asia\/Shanghai/)).toBeVisible()
  expect(card.getByText(/home.mode.team/)).toBeVisible()
  expect(card.getByText("schedule.nextRun")).toBeVisible()
  expect(screen.getByText(/Jan 1, 2040 12:00/)).toBeVisible()
  expect(card.getByRole("button", { name: "schedule.runNow" })).toBeEnabled()
  expect(card.getByRole("button", { name: "schedule.history" })).toBeEnabled()

  fireEvent.keyDown(card.getByRole("button", { name: /schedule.moreActions/ }), { key: "Enter" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "schedule.runAndDeliver" }))
  expect(card.getByText("schedule.confirmRunDelivery")).toBeVisible()
  expect(card.getByRole("button", { name: "schedule.confirmRunDeliveryAction" })).toBeEnabled()
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))
})
