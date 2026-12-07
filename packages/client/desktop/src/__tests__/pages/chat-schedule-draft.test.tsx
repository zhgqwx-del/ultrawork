import { StrictMode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createMemoryRouter, Outlet, RouterProvider, useNavigate } from "react-router-dom"
import { afterEach, expect, test, vi } from "vitest"
import { SidebarProvider } from "@/components/layout/sidebar-context"
import { APP_BRAND } from "@/lib/brand"
import { DraftProvider, sessionDraftKey, useDraftBucket, useDraftDispatch } from "@/lib/draft-context"
import type { ScheduledJob, TaskDefinition } from "@/lib/scheduling-client"
import { ScheduledTasksPage } from "@/pages/ScheduledTasks"

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))
vi.mock("@/lib/workspace-context", () => ({
  useWorkspace: () => ({ workspacePath: "/different/current-workspace", recentPaths: [], setWorkspace: vi.fn() }),
}))
vi.mock("@/lib/agent-context", () => ({
  useAgents: () => ({ agents: [{ id: "acp:reviewer", source: "acp", name: "Reviewer" }], bindSessionAgent: vi.fn() }),
}))
vi.mock("@/lib/config-context", () => ({ useConfig: () => ({ config: { apiBaseUrl: "auto" } }) }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ t: (key: string) => key, language: "en" }) }))
vi.mock("@/lib/sse-context", () => ({ useConnector: () => ({}) }))
vi.mock("@/components/chat/model-selector", () => ({ ModelSelector: ({ currentModel }: { currentModel: string }) => <span>{currentModel}</span> }))

const sourceKey = sessionDraftKey("source")
const sourceText = "每周五17:30提醒我整理周报"
const definition: TaskDefinition = {
  title: "提醒我整理周报",
  prompt: "提醒我整理周报",
  workspace: "/source/workspace",
  agentId: "opencode:default",
  mode: { kind: "team", memberIds: ["acp:reviewer"] },
  model: "provider/chosen-model",
  schedule: { kind: "weekly", days: [5], time: "17:30", timeZone: "Asia/Shanghai" },
}

function ChatFixture() {
  const navigate = useNavigate()
  const draft = useDraftBucket(sourceKey)
  const { patchDraft } = useDraftDispatch()
  return <>
    <textarea aria-label="Chat draft" value={draft.text} onChange={(event) => patchDraft(sourceKey, { text: event.target.value })} />
    <button type="button" onClick={() => navigate("/scheduling", {
      state: { chatScheduleDraft: { definition, sourceKey, sourceText: draft.text } },
    })}>Create schedule from chat</button>
  </>
}

function openChat() {
  const router = createMemoryRouter([{
    element: <SidebarProvider><Outlet /></SidebarProvider>,
    children: [
      { path: "/session/:id", element: <ChatFixture /> },
      { path: "/scheduling", element: <ScheduledTasksPage /> },
    ],
  }], { initialEntries: ["/session/source"] })
  render(<StrictMode><DraftProvider><RouterProvider router={router} /></DraftProvider></StrictMode>)
  fireEvent.change(screen.getByLabelText("Chat draft"), { target: { value: sourceText } })
  fireEvent.click(screen.getByRole("button", { name: "Create schedule from chat" }))
  return router
}

const saved = { id: "60712914-b18d-4d0d-90df-9df164833b31", version: 1 }

function mockScheduler(initialState: "starting" | "ready" | "unavailable" = "ready", save = async () => saved) {
  let state = initialState
  invoke.mockImplementation(async (command, { operation } = {}) => {
    if (command === "check_directory_exists") return true
    if (command !== "scheduling_request") return undefined
    if (operation === "status") return { state, supportedModes: ["opencode", "external", "team"] }
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs: [] }
    if (operation === "preview") return { nextDue: Date.UTC(2040, 0, 1, 9) }
    if (operation === "deliveryTargets") return { targets: [] }
    if (operation === "save") return save()
    throw new Error(`Unexpected scheduling operation ${operation}`)
  })
  return () => { state = "ready" }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  invoke.mockReset()
})

test("a chat handoff waits for the scheduler, prefills a Team form and cancels to the untouched draft", async () => {
  const start = mockScheduler("starting")
  const router = openChat()
  await waitFor(() => expect(router.state.location).toMatchObject({ pathname: "/scheduling", state: null }))
  expect(screen.queryByLabelText("schedule.prompt")).not.toBeInTheDocument()
  start()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.refresh" })))

  expect(await screen.findByLabelText("schedule.quickFill.label")).toHaveValue(sourceText)
  expect(await screen.findByLabelText("schedule.prompt")).toHaveValue(definition.prompt)
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.details" }))
  expect(screen.getByLabelText("schedule.workspace")).toHaveValue(definition.workspace)
  expect(screen.getByLabelText("schedule.time")).toHaveValue("17:30")
  expect(screen.getByLabelText("schedule.timeZone")).toHaveValue("Asia/Shanghai")
  expect(screen.getByRole("checkbox", { name: "Reviewer" })).toBeChecked()
  expect(screen.getByText("provider/chosen-model")).toBeInTheDocument()
  expect(router.state.location.state).toBeNull()
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.cancel" })))
  expect(router.state.location.pathname).toBe("/session/source")
  expect(screen.getByLabelText("Chat draft")).toHaveValue(sourceText)
})

test("saving an edited preview clears only the source text after an acknowledged save", async () => {
  mockScheduler()
  const router = openChat()
  const prompt = await screen.findByLabelText("schedule.prompt")
  fireEvent.change(prompt, { target: { value: "整理并发送周报" } })
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.draft" })))
  expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "save", payload: { enabled: false, definition: { ...definition, prompt: "整理并发送周报" } },
  })
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "aria.closeScheduledTasks" })))
  expect(router.state.location.pathname).toBe("/session/source")
  expect(screen.getByLabelText("Chat draft")).toHaveValue("")
})

test("AC-SCHED-033: enabling a chat handoff checks the original task after a lost reply", async () => {
  let ledger: { creationId?: string; enabled: boolean; definition: TaskDefinition } | undefined
  const nextDue = Date.UTC(2040, 0, 1, 9)
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return { state: "ready", supportsCreationId: true, supportsCreationRecovery: true, supportedModes: ["opencode", "external", "team"] }
    if (operation === "list") return { jobs: [], autoPaused: false }
    if (operation === "history") return { runs: [] }
    if (operation === "preview") return { nextDue }
    if (operation === "deliveryTargets") return { targets: [] }
    if (operation === "save") {
      ledger = payload
      throw "scheduler_unavailable"
    }
    if (operation === "job" && payload.creation === true) {
      expect(payload.jobId).toBe(ledger?.creationId)
      return { state: "saved", id: payload.jobId, version: 1, enabled: true, title: definition.title,
        nextDue, timeZone: definition.schedule.timeZone, autoPaused: false }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })

  const router = openChat()
  const enable = await screen.findByRole("button", { name: "schedule.enable" })
  await waitFor(() => expect(enable).toBeEnabled())
  expect(ledger).toBeUndefined()
  await act(async () => fireEvent.click(enable))
  expect(ledger).toEqual({
    creationId: expect.stringMatching(/^[a-f0-9-]{36}$/i), enabled: true, definition,
    expectedBackend: { kind: "managed", brandId: APP_BRAND.brandId },
  })
  expect(enable).toBeDisabled()

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "schedule.home.retry" })))
  expect(await screen.findByRole("link", { name: "schedule.home.view" })).toHaveAttribute("href", `/scheduling?taskId=${ledger!.creationId}`)
  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "aria.closeScheduledTasks" })))
  expect(router.state.location.pathname).toBe("/session/source")
  expect(screen.getByLabelText("Chat draft")).toHaveValue("")
})

test("AC-SCHED-034: implicit form submission in a chat preview writes nothing", async () => {
  mockScheduler()
  openChat()
  const form = await screen.findByRole("form", { name: "schedule.create" })
  await act(async () => fireEvent.submit(form))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "run" }))
})

test.each(["new draft", "saved task"])("AC-SCHED-035: opening the receipt replaces the editor for a %s", async (editor) => {
  const nextDue = Date.UTC(2040, 0, 1, 9)
  const other = {
    id: "155f9d58-a37f-4032-af9e-2438557db8f8", version: 3, enabled: false, nextDue: null,
    definition: { ...definition, title: "Other saved task", prompt: "另一条已有指令" },
  }
  const updates = vi.fn()
  let job: ScheduledJob | undefined
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return {
      state: "ready", supportsCreationId: true, supportsCreationRecovery: true, supportedModes: ["opencode", "team"],
    }
    if (operation === "list") return { jobs: [other, ...(job ? [job] : [])], autoPaused: false }
    if (operation === "history") return { runs: [] }
    if (operation === "preview") return { nextDue }
    if (operation === "deliveryTargets") return { targets: [] }
    if (operation === "job") return payload.jobId === other.id ? other : job
    if (operation === "save" && payload.creationId) {
      job = { id: payload.creationId, version: saved.version, enabled: true, definition, nextDue }
      return { state: "saved", id: job.id, version: job.version, enabled: true, title: definition.title,
        nextDue, timeZone: definition.schedule.timeZone, autoPaused: false }
    }
    if (operation === "save") {
      updates(payload)
      return saved
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  openChat()
  const enable = await screen.findByRole("button", { name: "schedule.enable" })
  await waitFor(() => expect(enable).toBeEnabled())
  await act(async () => fireEvent.click(enable))
  const receipt = await screen.findByRole("link", { name: "schedule.home.view" })

  if (editor === "new draft") {
    fireEvent.click(screen.getByRole("button", { name: "schedule.create" }))
    fireEvent.change(screen.getByLabelText("schedule.quickFill.label"), { target: { value: "每天早上8点提醒我整理另一个项目" } })
  } else {
    const otherCard = await screen.findByRole("article", { name: other.definition.title })
    fireEvent.keyDown(within(otherCard).getByRole("button", { name: /schedule.moreActions/ }), { key: "ArrowDown" })
    fireEvent.click(await screen.findByRole("menuitem", { name: "schedule.edit" }))
  }
  expect(await screen.findByLabelText("schedule.prompt")).not.toHaveValue(definition.prompt)
  fireEvent.click(receipt)
  const editForm = () => within(screen.getByRole("form", { name: "schedule.edit" }))
  await waitFor(() => expect(editForm().getByLabelText("schedule.prompt")).toHaveValue(definition.prompt))
  const form = screen.getByRole("form", { name: "schedule.edit" })
  fireEvent.change(within(form).getByLabelText("schedule.prompt"), { target: { value: "更新正确的任务" } })
  const save = within(form).getByRole("button", { name: "schedule.save" })
  await waitFor(() => expect(save).toBeEnabled())
  await act(async () => fireEvent.click(save))
  expect(updates).toHaveBeenCalledExactlyOnceWith({
    previous: { id: job!.id, version: job!.version },
    enabled: true, definition: { ...definition, prompt: "更新正确的任务" },
  })
})

test("closing before an unavailable scheduler recovers keeps the entire chat draft", async () => {
  mockScheduler("unavailable")
  const router = openChat()
  expect(await screen.findByText("schedule.reason.scheduler_unavailable")).toBeInTheDocument()
  expect(screen.queryByLabelText("schedule.prompt")).not.toBeInTheDocument()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "aria.closeScheduledTasks" })))
  expect(router.state.location.pathname).toBe("/session/source")
  expect(screen.getByLabelText("Chat draft")).toHaveValue(sourceText)
})

test("a late save acknowledgment leaves newer text in the source composer intact", async () => {
  let acknowledge!: (job: typeof saved) => void
  const pendingSave = new Promise<typeof saved>((resolve) => { acknowledge = resolve })
  mockScheduler("ready", () => pendingSave)
  const router = openChat()
  await screen.findByLabelText("schedule.prompt")
  fireEvent.click(screen.getByRole("button", { name: "schedule.draft" }))
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" })))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "aria.closeScheduledTasks" })))
  expect(router.state.location.pathname).toBe("/session/source")
  fireEvent.change(screen.getByLabelText("Chat draft"), { target: { value: "新输入" } })

  await act(async () => acknowledge(saved))
  expect(screen.getByLabelText("Chat draft")).toHaveValue("新输入")
})
