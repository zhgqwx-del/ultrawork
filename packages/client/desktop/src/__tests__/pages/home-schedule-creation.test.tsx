import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { beforeEach, expect, test, vi } from "vitest"
import { APP_BRAND } from "@/lib/brand"
import { DraftProvider } from "@/lib/draft-context"
import { HomePage } from "@/pages/Home"

const fixture = vi.hoisted(() => ({
  status: vi.fn(), preview: vi.fn(), create: vi.fn(), creation: vi.fn(), abandonCreation: vi.fn(), useWorkspace: vi.fn(),
  createSession: vi.fn(), prompt: vi.fn(), attachmentItems: [] as { id: string; filename: string }[],
}))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => true) }))
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))
vi.mock("@/lib/config-context", () => ({ useConfig: () => ({ config: { apiBaseUrl: "auto" } }) }))
vi.mock("@/lib/scheduling-client", async (original) => ({ ...await original<typeof import("@/lib/scheduling-client")>(),
  schedulingClient: { status: fixture.status, preview: fixture.preview, create: fixture.create,
    creation: fixture.creation, abandonCreation: fixture.abandonCreation },
}))
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: fixture.useWorkspace }))
vi.mock("@/lib/sessions-context", () => ({ useSessionsContext: () => ({ createSession: fixture.createSession }) }))
vi.mock("@/lib/sse-context", () => ({ useConnector: () => ({ prompt: fixture.prompt, capabilitiesOf: () => ({ model: false }) }) }))
vi.mock("@/lib/model-context", () => ({ useModel: () => ({ currentModel: "fixture/model", setModel: vi.fn(),
  getCurrentModel: () => "fixture/model", maybeOfferFreeTrial: async () => false,
}) }))
vi.mock("@/lib/agent-context", () => {
  const agents = [{ id: "opencode:default", source: "builtin", name: "OpenCode" }]
  return { useAgents: () => ({ agents, acpAvailable: false, bindSessionAgent: vi.fn() }) }
})
vi.mock("@/lib/team-sessions-context", () => ({ useTeamSessions: () => ({ addEntry: vi.fn() }) }))
vi.mock("@/lib/use-api", () => ({ useApi: () => ({}) }))
vi.mock("@/lib/use-attachments", () => ({ useAttachments: () => ({
  items: fixture.attachmentItems, blocker: null, checking: false, add: vi.fn(), addPaths: vi.fn(), remove: vi.fn(), clear: vi.fn(),
  materialize: async () => ({ attachments: [], noteText: "" }),
}) }))
vi.mock("@/lib/use-screenshot", () => ({ useScreenshot: () => undefined }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ t: (key: string) => key, language: "en" }) }))
vi.mock("@/components/layout/top-bar", () => ({ TopBar: () => null }))
vi.mock("@/components/chat/command-selector", () => ({ CommandSelector: () => null }))
vi.mock("@/components/chat", async () => ({
  ChatInput: (await import("@/components/chat/chat-input")).ChatInput,
  CopyButton: () => null, ModelSelector: () => null, AgentSelector: () => null, TeamMemberSelect: () => null,
}))

const workspace = "/fixture/workspace"
const managedBackend = { kind: "managed", brandId: APP_BRAND.brandId }
const nextDue = Date.UTC(2040, 0, 5, 9)
const request = "创建定时任务：每个工作日9点点，生成日报并发送到测试群"
const screenshotInstruction = "使用现有技能，做个新闻速览/日报发送到我钉钉的TechNews早知道这个群"
const screenshotRequest = `每个工作日早上9点，${screenshotInstruction}`

function Destination() {
  const location = useLocation()
  return <output aria-label="navigation">{JSON.stringify(location.state)}</output>
}

function openHome(input: string) {
  render(<DraftProvider><MemoryRouter><Routes>
    <Route path="/" element={<HomePage />} />
    <Route path="*" element={<Destination />} />
  </Routes></MemoryRouter></DraftProvider>)
  const composer = screen.getByRole("textbox")
  fireEvent.change(composer, { target: { value: input } })
  return composer
}

beforeEach(() => {
  vi.clearAllMocks()
  fixture.create.mockReset()
  fixture.creation.mockReset()
  fixture.abandonCreation.mockReset()
  localStorage.clear()
  fixture.attachmentItems = []
  fixture.useWorkspace.mockReturnValue({ workspacePath: workspace })
  fixture.createSession.mockResolvedValue({ id: "ses_fixture", directory: workspace })
  fixture.prompt.mockResolvedValue(undefined)
  fixture.status.mockResolvedValue({ state: "ready", supportedModes: ["opencode"], supportsCreationId: true, supportsCreationRecovery: true })
  fixture.preview.mockResolvedValue({ nextDue })
  fixture.create.mockImplementation(async (_definition, id: string) => ({
    state: "saved", id, version: 1, title: "生成日报并发送到测试群", timeZone: "UTC", enabled: true, nextDue, autoPaused: false,
  }))
  fixture.creation.mockImplementation(async (id: string) => ({ state: "missing", id }))
  fixture.abandonCreation.mockImplementation(async (id: string) => ({ state: "deleted", id }))
})

test("AC-SCHED-032/033: Home previews the screenshot request and creates once despite a lost receipt", async () => {
  fixture.create.mockRejectedValueOnce("scheduler_unavailable")
  fixture.creation.mockImplementationOnce(async (id: string) => ({
    state: "saved", id, version: 1, title: screenshotInstruction, timeZone: "UTC", enabled: true, nextDue, autoPaused: false,
  }))
  const composer = openHome(screenshotRequest)
  const create = await screen.findByRole("button", { name: "schedule.home.create" })
  await waitFor(() => expect(create).toBeEnabled())
  expect(screen.getAllByText(screenshotInstruction).length).toBeGreaterThan(0)
  expect(fixture.preview).toHaveBeenCalledWith({
    kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00", timeZone: expect.any(String),
  })

  await act(async () => {
    fireEvent.compositionStart(composer)
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true })
    fireEvent.compositionEnd(composer)
  })
  // The composer defers clearing the IME guard to cover the final composing keydown.
  await screen.findByRole("button", { name: "schedule.sendAsChat" })
  composer.focus()
  await userEvent.keyboard("{Enter}{Enter}")
  expect(composer).toHaveValue(screenshotRequest)
  expect(fixture.createSession).not.toHaveBeenCalled()
  expect(fixture.prompt).not.toHaveBeenCalled()
  expect(fixture.create).not.toHaveBeenCalled()

  fireEvent.click(create)
  expect(await screen.findByText("schedule.home.unknown")).toBeVisible()
  expect(composer).toHaveValue(screenshotRequest)
  const id = fixture.create.mock.calls[0][1]
  fireEvent.click(screen.getByRole("button", { name: "schedule.home.retry" }))
  expect(await screen.findByText("schedule.home.created")).toBeVisible()
  expect(fixture.creation).toHaveBeenCalledExactlyOnceWith(id)
  expect(fixture.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    workspace, model: "fixture/model", prompt: screenshotInstruction,
    schedule: expect.objectContaining({ kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" }),
  }), expect.any(String), managedBackend)
  expect(composer).toHaveValue("")
  expect(fixture.prompt).not.toHaveBeenCalled()
})

test("AC-SCHED-034: explicitly sending the preview as ordinary chat preserves the original text", async () => {
  openHome(screenshotRequest)
  await userEvent.click(await screen.findByRole("button", { name: "schedule.sendAsChat" }))

  expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith("ses_fixture", screenshotRequest, expect.any(Object))
  expect(fixture.create).not.toHaveBeenCalled()
})

test("AC-SCHED-034: an unavailable scheduler keeps the screenshot request without sending or saving", async () => {
  fixture.status.mockResolvedValue({ state: "unavailable" })
  const composer = openHome(screenshotRequest)
  expect(await screen.findByText("schedule.reason.scheduler_unavailable")).toBeVisible()

  await act(async () => fireEvent.keyDown(composer, { key: "Enter" }))

  expect(composer).toHaveValue(screenshotRequest)
  expect(fixture.createSession).not.toHaveBeenCalled()
  expect(fixture.prompt).not.toHaveBeenCalled()
  expect(fixture.create).not.toHaveBeenCalled()
})

test("AC-SCHED-036: cancelling an unknown creation retains the Home draft for a new confirmation", async () => {
  fixture.create.mockRejectedValueOnce("scheduler_unavailable")
  const composer = openHome(screenshotRequest)
  const create = await screen.findByRole("button", { name: "schedule.home.create" })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  const cancel = await screen.findByRole("button", { name: "schedule.home.cancelCreation" })
  const originalId = fixture.create.mock.calls[0][1]
  fireEvent.click(cancel)
  expect(await screen.findByText("schedule.home.cancelled")).toBeVisible()
  expect(fixture.abandonCreation).toHaveBeenCalledExactlyOnceWith(originalId)
  expect(fixture.create).toHaveBeenCalledTimes(1)
  expect(composer).toHaveValue(screenshotRequest)

  fireEvent.click(await screen.findByRole("button", { name: "schedule.home.create" }))
  expect(await screen.findByText("schedule.home.created")).toBeVisible()
  expect(fixture.create.mock.calls[1][1]).not.toBe(originalId)
  expect(fixture.prompt).not.toHaveBeenCalled()
})

test("AC-SCHED-029: only the dedicated keyboard-activated Home action creates a complete schedule", async () => {
  const composer = openHome(request)
  const create = await screen.findByRole("button", { name: "schedule.home.create" })
  await waitFor(() => expect(create).toBeEnabled())
  expect(screen.getAllByText("生成日报并发送到测试群").length).toBeGreaterThan(0)
  expect(screen.queryByRole("button", { name: "home.startNow" })).not.toBeInTheDocument()

  fireEvent.compositionStart(composer)
  fireEvent.keyDown(composer, { key: "Enter", isComposing: true })
  fireEvent.compositionEnd(composer)
  fireEvent.keyDown(composer, { key: "Enter", shiftKey: true })
  fireEvent.keyDown(composer, { key: "Enter" })
  expect(fixture.create).not.toHaveBeenCalled()
  expect(fixture.createSession).not.toHaveBeenCalled()
  expect(composer).toHaveValue(request)

  create.focus()
  await userEvent.keyboard("{Enter}")
  await waitFor(() => expect(fixture.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    workspace, model: "fixture/model", prompt: "生成日报并发送到测试群",
    schedule: expect.objectContaining({ kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" }),
  }), expect.any(String), managedBackend))
  expect(await screen.findByText("schedule.home.created")).toBeVisible()
  expect(composer).toHaveValue("")
})

test.each([
  ["创建定时任务：每天制作日报", "schedule.quickFill.time"],
  ["每天提醒我喝水", "schedule.quickFill.time"],
  ["每天8点左右提醒我喝水", "schedule.quickFill.time"],
  ["提醒我每天喝水", "schedule.quickFill.time"],
  ["Remind me to drink water every day", "schedule.quickFill.time"],
  ["创建定时任务：每天9点发送日报，17点半", "schedule.quickFill.multipleTimes"],
  ["每天9点提醒我喝水，下午5点提醒我写纪要", "schedule.quickFill.multipleTimes"],
  ["每天9点和17点提醒我喝水", "schedule.quickFill.multipleTimes"],
  ["每天早上9点、晚上7点提醒我喝水", "schedule.quickFill.multipleTimes"],
  ["创建定时任务：每天9点发送日报。时区用北京时间。", "schedule.quickFill.timeZone"],
  ["创建定时任务：每天9点提醒我喝水（北京时间）", "schedule.quickFill.timeZone"],
  ["创建定时任务：每天9点提醒我喝水（纽约时间）", "schedule.quickFill.timeZone"],
  ["创建定时任务：每天9点提醒我喝水，按纽约时间", "schedule.quickFill.timeZone"],
  ["Create a scheduled task: every day at 9 AM, send reports, in UTC", "schedule.quickFill.timeZone"],
  ["Create a scheduled task: every day at 9 AM, send reports (New York time)", "schedule.quickFill.timeZone"],
  ["创建定时任务：每天9点发送日报。现在先试跑一次。", "schedule.quickFill.trial"],
  ["创建定时任务：每个工作日9点发送日报，法定节假日除外。", "schedule.quickFill.holiday"],
  ["创建定时任务：每个工作日9点提醒我喝水（法定节假日除外）", "schedule.quickFill.holiday"],
])("AC-SCHED-029: unresolved explicit request stays in Home (%s)", async (input, reason) => {
  const composer = openHome(input)
  expect(await screen.findByText(reason)).toBeVisible()
  fireEvent.keyDown(composer, { key: "Enter" })
  expect(composer).toHaveValue(input)
  expect(screen.queryByRole("button", { name: "schedule.home.create" })).not.toBeInTheDocument()
  expect(fixture.createSession).not.toHaveBeenCalled()
  expect(fixture.prompt).not.toHaveBeenCalled()
  expect(fixture.create).not.toHaveBeenCalled()
})

test.each([
  "提醒我问客户「交付了吗？」",
  "提醒我向同事复述「交付了吗？明天8点签字」",
])("AC-SCHED-029: preserves the quoted wording inside an explicit scheduled instruction %s", async (instruction) => {
  const input = `创建定时任务：每天9点${instruction}`
  const composer = openHome(input)
  const create = await screen.findByRole("button", { name: "schedule.home.create" })
  await waitFor(() => expect(create).toBeEnabled())
  await act(async () => fireEvent.keyDown(composer, { key: "Enter" }))
  expect(composer).toHaveValue(input)
  expect(fixture.prompt).not.toHaveBeenCalled()
  expect(fixture.create).not.toHaveBeenCalled()

  fireEvent.click(create)
  await waitFor(() => expect(fixture.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ prompt: instruction }), expect.any(String), managedBackend,
  ))
})

test.each([
  ["attachments", "schedule.home.attachments"], ["workspace", "workspace_unavailable"],
  ["unavailable", "schedule.reason.scheduler_unavailable"], ["old scheduler", "schedule.creationUnsupported"],
])("AC-SCHED-029: explicit scheduling preserves the source when blocked by %s", async (blocker, message) => {
  if (blocker === "attachments") fixture.attachmentItems = [{ id: "fixture", filename: "notes.txt" }]
  if (blocker === "workspace") fixture.useWorkspace.mockReturnValue({ workspacePath: null })
  if (blocker === "unavailable") fixture.status.mockResolvedValue({ state: "unavailable" })
  if (blocker === "old scheduler") fixture.status.mockResolvedValue({ state: "ready", supportedModes: ["opencode"], supportsCreationId: true })

  const composer = openHome(request)
  expect(await screen.findByText(message, { exact: false })).toBeVisible()
  fireEvent.keyDown(composer, { key: "Enter" })
  expect(composer).toHaveValue(request)
  expect(fixture.createSession).not.toHaveBeenCalled()
  expect(fixture.create).not.toHaveBeenCalled()
})

test.each([
  "每天9点发送日报",
  "每个工作日早上9点，我会使用现有技能做新闻速览",
  "每个工作日早上9点，运行备份脚本，用 launchd 调度",
  "创建定时任务：每天9点发送日报。只做个示例，别真的创建。",
  "创建定时任务：每天9点发送日报，可以吗？",
  "“创建定时任务：每天9点发送日报”",
  "不要创建定时任务：每天9点发送日报",
])("AC-SCHED-029/034: ordinary input or an optional preview keeps Home Send (%s)", async (input) => {
  const composer = openHome(input)
  expect(screen.queryByRole("button", { name: "schedule.home.create" })).not.toBeInTheDocument()
  await act(async () => fireEvent.keyDown(composer, { key: "Enter" }))
  expect(fixture.prompt).toHaveBeenCalledWith("ses_fixture", input, expect.any(Object))
  expect(fixture.create).not.toHaveBeenCalled()
})

test("AC-SCHED-029: an implicit plan offers an editable draft and does not write a schedule", async () => {
  const input = "每天9点发送日报"
  openHome(input)
  fireEvent.click(screen.getByRole("button", { name: "schedule.fromChat" }))
  const handoff = JSON.parse((await screen.findByLabelText("navigation")).textContent!).chatScheduleDraft
  expect(handoff).toMatchObject({ sourceText: input, definition: { prompt: "发送日报", schedule: { time: "09:00" } } })
  expect(fixture.create).not.toHaveBeenCalled()
  expect(fixture.createSession).not.toHaveBeenCalled()
})

test("AC-SCHED-031: an unknown result blocks an unkeyed draft and retries the same task id", async () => {
  fixture.create.mockRejectedValueOnce("scheduler_unavailable")
  const composer = openHome(request)
  const create = await screen.findByRole("button", { name: "schedule.home.create" })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  expect(await screen.findByText("schedule.home.unknown")).toBeVisible()
  expect(composer).toHaveValue(request)
  const review = screen.getByRole("button", { name: "schedule.home.review" })
  expect(review).toBeDisabled()
  fireEvent.click(review)
  expect(screen.queryByLabelText("navigation")).not.toBeInTheDocument()
  const firstCall = fixture.create.mock.calls[0]

  fireEvent.change(composer, { target: { value: "每天9点发送日报" } })
  expect(screen.queryByRole("button", { name: "schedule.fromChat" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "schedule.home.retry" }))
  expect(await screen.findByText("schedule.home.created")).toBeVisible()
  expect(fixture.creation).toHaveBeenCalledExactlyOnceWith(firstCall[1])
  expect(fixture.creation.mock.invocationCallOrder[0]).toBeLessThan(fixture.create.mock.invocationCallOrder[1])
  expect(fixture.create.mock.calls[1]).toEqual(firstCall)
  expect(composer).toHaveValue("每天9点发送日报")
})

test("AC-SCHED-030/031: the receipt shows the stored title and an individually inactive task", async () => {
  fixture.create.mockImplementationOnce(async (_definition, id: string) => ({
    state: "saved", id, version: 2, title: "编辑后的日报", timeZone: "UTC", enabled: false, nextDue: null, autoPaused: true,
  }))
  openHome(request)
  const create = await screen.findByRole("button", { name: "schedule.home.create" })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)

  expect(await screen.findByText("schedule.home.inactive")).toBeVisible()
  expect(screen.getByText("编辑后的日报")).toBeVisible()
  expect(screen.queryByText("schedule.home.paused")).not.toBeInTheDocument()
})
