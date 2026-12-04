import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { clearModelCache } from "@/components/chat/model-selector"
import { ScheduleEditor } from "@/components/scheduling/schedule-editor"

const { api, invoke } = vi.hoisted(() => ({ api: { getProviders: vi.fn() }, invoke: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ language: "en", t: (key: string) => key }) }))
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ workspacePath: "/workspace", recentPaths: [] }) }))
vi.mock("@/lib/agent-context", () => ({ useAgents: () => ({ agents: [{ id: "acp:fixture", name: "Fixture Agent", source: "acp" }] }) }))
vi.mock("@/lib/use-api", () => ({ useApi: () => api }))

beforeEach(() => {
  clearModelCache()
  api.getProviders.mockReset()
  invoke.mockReset().mockResolvedValue({ nextDue: null })
})
afterEach(cleanup)

test("AC-SCHED-017: the grouped schedule editor explains invalid fields without changing save behavior", () => {
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.manual" }))

  const content = within(screen.getByRole("region", { name: "schedule.section.content" }))
  const plan = within(screen.getByRole("region", { name: "schedule.section.plan" }))
  const delivery = within(screen.getByRole("region", { name: "schedule.section.delivery" }))
  const name = content.getByLabelText("schedule.name")
  const workspace = plan.getByLabelText("schedule.workspace")
  const zone = plan.getByLabelText("schedule.timeZone")
  const saveDraft = screen.getByRole("button", { name: "schedule.draft" })

  expect(name).toBeRequired()
  expect(name).toHaveAttribute("id", "schedule-task-name")
  expect(delivery.getByRole("combobox", { name: "schedule.deliveryTarget" })).toBeInTheDocument()
  expect(saveDraft).toBeDisabled()
  fireEvent.change(name, { target: { value: "Summary" } })
  fireEvent.change(content.getByLabelText("schedule.prompt"), { target: { value: "Summarize reports" } })
  fireEvent.change(workspace, { target: { value: "relative/path" } })
  fireEvent.change(zone, { target: { value: "bad/zone" } })
  expect(workspace).toHaveAttribute("aria-invalid", "true")
  expect(workspace).toHaveAccessibleDescription("schedule.absolutePath")
  expect(zone).toHaveAttribute("aria-invalid", "true")
  expect(zone).toHaveAccessibleDescription("schedule.invalidTimeZone")
  expect(saveDraft).toBeDisabled()
  expect(save).not.toHaveBeenCalled()

  fireEvent.change(workspace, { target: { value: "/workspace" } })
  fireEvent.change(zone, { target: { value: "UTC" } })
  expect(workspace).not.toHaveAttribute("aria-invalid")
  expect(zone).not.toHaveAttribute("aria-invalid")
  fireEvent.click(saveDraft)
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    title: "Summary", prompt: "Summarize reports", workspace: "/workspace",
    schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
  }), "save")
})

test("AC-SCHED-001/009: a task can only select a model from its chosen workspace", async () => {
  api.getProviders.mockImplementation(async (workspace?: string) => {
    const model = workspace === "/other-workspace" ? { id: "b", name: "Model B" } : { id: "a", name: "Model A" }
    return [{ id: "provider", name: "Provider", connected: [model.id], models: [model] }]
  })
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.manual" }))
  fireEvent.change(screen.getByLabelText("schedule.name"), { target: { value: "Summary" } })
  fireEvent.change(screen.getByLabelText("schedule.prompt"), { target: { value: "Summarize reports" } })
  const workspace = screen.getByLabelText("schedule.workspace")
  fireEvent.change(workspace, { target: { value: "/other-workspace" } })
  fireEvent.click(screen.getByRole("button", { name: "model.noModel" }))
  const available = await screen.findByRole("button", { name: /Model B/ })
  expect(screen.queryByRole("button", { name: /Model A/ })).not.toBeInTheDocument()
  expect(api.getProviders).toHaveBeenCalledExactlyOnceWith("/other-workspace")
  fireEvent.click(available)
  fireEvent.click(screen.getByRole("button", { name: "schedule.draft" }))
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: "/other-workspace", model: "provider/b" }), "save")

  fireEvent.change(workspace, { target: { value: "/workspace" } })
  fireEvent.click(screen.getByRole("button", { name: "schedule.draft" }))
  expect(save.mock.lastCall?.[0]).toMatchObject({ workspace: "/workspace" })
  expect(save.mock.lastCall?.[0]).not.toHaveProperty("model")
  fireEvent.click(screen.getByRole("button", { name: "model.noModel" }))
  expect(await screen.findByRole("button", { name: /Model A/ })).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /Model B/ })).not.toBeInTheDocument()
})

test("AC-SCHED-024: a Team saved with OpenCode can be repaired after switching to a custom connection", () => {
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode", "external", "team"]} targets={[]} busy={false} managed={false}
    onCancel={() => {}} onSave={save} initialDefinition={{
      title: "Review", prompt: "Review the report", workspace: "/workspace", agentId: "acp:fixture",
      mode: { kind: "team", memberIds: ["acp:fixture", "opencode:default"] },
      schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
    }} />)

  const draft = screen.getByRole("button", { name: "schedule.draft" })
  expect(draft).toBeDisabled()
  expect(screen.getByText("schedule.customTeamHint")).toBeVisible()
  fireEvent.click(screen.getByRole("checkbox", { name: "schedule.executorUnavailable (opencode:default)" }))
  expect(screen.queryByRole("checkbox", { name: "OpenCode" })).not.toBeInTheDocument()
  fireEvent.click(draft)
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ mode: { kind: "team", memberIds: ["acp:fixture"] } }), "save")
})

test("AC-SCHED-027: sentence edits update automatic fields and surface only the conflicting manual fields", () => {
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)

  const sentence = screen.getByLabelText("schedule.quickFill.label")
  fireEvent.change(sentence, { target: { value: "每天9点整理报告" } })
  expect(screen.getByLabelText("schedule.name")).toHaveValue("整理报告")
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("整理报告")
  fireEvent.change(screen.getByLabelText("schedule.name"), { target: { value: "月报工作" } })
  fireEvent.change(screen.getByLabelText("schedule.prompt"), { target: { value: "整理已核对的报告" } })
  fireEvent.change(sentence, { target: { value: "每天10点发送报告" } })

  expect(screen.getByLabelText("schedule.name")).toHaveValue("月报工作")
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("整理已核对的报告")
  expect(screen.getByText("schedule.quickFill.promptConflict")).toBeVisible()
  expect(screen.queryByText("schedule.quickFill.scheduleConflict")).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "schedule.enable" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "schedule.draft" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.useRecognized" }))
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("发送报告")
  fireEvent.click(screen.getByRole("button", { name: "schedule.draft" }))
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: "月报工作", prompt: "发送报告", schedule: expect.objectContaining({ kind: "daily", time: "10:00" }),
  }), "save")
})

test("AC-SCHED-027: changes to the recognized time can keep or replace a separately edited schedule", () => {
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)
  const sentence = screen.getByLabelText("schedule.quickFill.label")
  fireEvent.change(sentence, { target: { value: "每天8点整理报告" } })
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.details" }))
  const time = screen.getByLabelText("schedule.time")
  fireEvent.change(time, { target: { value: "11:00" } })
  fireEvent.change(sentence, { target: { value: "每天10点整理报告" } })

  const conflict = screen.getByRole("group", { name: "schedule.quickFill.scheduleConflict" })
  expect(screen.queryByText("schedule.quickFill.promptConflict")).not.toBeInTheDocument()
  expect(time).toHaveValue("11:00")
  expect(screen.getByRole("button", { name: "schedule.draft" })).toBeDisabled()
  fireEvent.click(within(conflict).getByRole("button", { name: "schedule.quickFill.keepEdited" }))
  fireEvent.click(screen.getByRole("button", { name: "schedule.draft" }))
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    prompt: "整理报告", schedule: expect.objectContaining({ time: "11:00" }),
  }), "save")

  fireEvent.change(sentence, { target: { value: "每天12点整理报告" } })
  fireEvent.click(within(screen.getByRole("group", { name: "schedule.quickFill.scheduleConflict" }))
    .getByRole("button", { name: "schedule.quickFill.useRecognized" }))
  expect(time).toHaveValue("12:00")
})

test("AC-SCHED-027: composing an edit does not submit the previously recognized task", () => {
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)
  const sentence = screen.getByLabelText("schedule.quickFill.label")
  fireEvent.change(sentence, { target: { value: "每天9点整理报告" } })
  fireEvent.compositionStart(sentence)
  fireEvent.change(sentence, { target: { value: "每天9点发送报告" } })
  fireEvent.keyDown(sentence, { key: "Enter", isComposing: true })
  fireEvent.submit(screen.getByRole("form", { name: "schedule.create" }))
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("整理报告")
  expect(save).not.toHaveBeenCalled()
  fireEvent.compositionEnd(sentence)
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("发送报告")
  expect(save).not.toHaveBeenCalled()
})

test("AC-SCHED-027: chat handoff keeps an absolute date and flags unsupported source constraints", () => {
  const save = vi.fn()
  const initialDefinition = {
    title: "整理报告", prompt: "整理报告", workspace: "/workspace",
    agentId: "opencode:default", mode: { kind: "single" as const },
    schedule: { kind: "once" as const, date: "2040-01-01", time: "08:00", timeZone: "Asia/Shanghai" },
  }
  const source = "明天8点整理报告\n把摘要发给项目组"
  const { unmount } = render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed
    onCancel={() => {}} onSave={save} initialDefinition={initialDefinition} initialSentence={source} />)
  expect(screen.getByLabelText("schedule.quickFill.label")).toHaveValue(source)
  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.details" }))
  expect(screen.getByLabelText("schedule.date")).toHaveValue("2040-01-01")
  expect(screen.getByLabelText("schedule.timeZone")).toHaveValue("Asia/Shanghai")
  unmount()

  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed
    onCancel={() => {}} onSave={save} initialDefinition={initialDefinition} initialSentence="创建定时任务：每天8点整理报告，法定节假日除外。" />)
  expect(screen.getByRole("alert")).toHaveTextContent("schedule.quickFill.holiday")
  expect(screen.getByRole("button", { name: "schedule.draft" })).toBeDisabled()
  fireEvent.change(screen.getByLabelText("schedule.quickFill.label"), { target: { value: "每天10点发送报告" } })
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  expect(screen.getByLabelText("schedule.prompt")).toHaveValue("发送报告")
  expect(save).not.toHaveBeenCalled()
})

test("AC-SCHED-027: only the latest valid sentence preview permits enabling", async () => {
  let releaseEarlier!: (result: { nextDue: number | null }) => void
  let releaseCurrent!: (result: { nextDue: number | null }) => void
  invoke.mockImplementation((_, { payload: { schedule } }) => {
    if (schedule.time === "08:00") return new Promise((resolve) => { releaseEarlier = resolve })
    return new Promise((resolve) => { releaseCurrent = resolve })
  })
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)
  const sentence = screen.getByLabelText("schedule.quickFill.label")
  const enable = screen.getByRole("button", { name: "schedule.enable" })

  fireEvent.change(sentence, { target: { value: "每天8点整理报告" } })
  await waitFor(() => expect(releaseEarlier).toBeTypeOf("function"))
  expect(enable).toBeDisabled()
  fireEvent.change(sentence, { target: { value: "每天10点整理报告" } })
  await waitFor(() => expect(releaseCurrent).toBeTypeOf("function"))
  expect(enable).toBeDisabled()
  await act(async () => releaseCurrent({ nextDue: Date.UTC(2040, 0, 1, 10) }))
  expect(enable).toBeEnabled()
  await act(async () => releaseEarlier({ nextDue: null }))
  expect(enable).toBeEnabled()
  fireEvent.change(sentence, { target: { value: "想起来再整理报告" } })
  expect(enable).toBeDisabled()
  expect(screen.getByRole("button", { name: "schedule.draft" })).toBeDisabled()
  fireEvent.click(enable)
  expect(save).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "schedule.quickFill.manual" }))
  fireEvent.change(screen.getByLabelText("schedule.time"), { target: { value: "11:00" } })
  fireEvent.click(screen.getByRole("button", { name: "schedule.draft" }))
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    prompt: "整理报告", schedule: expect.objectContaining({ kind: "daily", time: "11:00" }),
  }), "save")
})

test("AC-SCHED-027: a preview that expires before the click cannot enable the task", async () => {
  const due = Date.UTC(2040, 0, 1, 8)
  invoke.mockResolvedValue({ nextDue: due })
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)
  fireEvent.change(screen.getByLabelText("schedule.quickFill.label"), { target: { value: "每天8点整理报告" } })
  const enable = screen.getByRole("button", { name: "schedule.enable" })
  await waitFor(() => expect(enable).toBeEnabled())

  const clock = vi.spyOn(Date, "now").mockReturnValue(due + 1)
  try {
    fireEvent.click(enable)
    expect(save).not.toHaveBeenCalled()
    expect(enable).toBeDisabled()
  } finally {
    clock.mockRestore()
  }
})
