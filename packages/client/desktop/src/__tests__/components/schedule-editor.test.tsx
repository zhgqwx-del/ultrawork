import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { clearModelCache } from "@/components/chat/model-selector"
import { ScheduleEditor } from "@/components/scheduling/schedule-editor"

const api = vi.hoisted(() => ({ getProviders: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ nextDue: null })) }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ language: "en", t: (key: string) => key }) }))
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ workspacePath: "/workspace", recentPaths: [] }) }))
vi.mock("@/lib/agent-context", () => ({ useAgents: () => ({ agents: [{ id: "acp:fixture", name: "Fixture Agent", source: "acp" }] }) }))
vi.mock("@/lib/use-api", () => ({ useApi: () => api }))

beforeEach(() => { clearModelCache(); api.getProviders.mockReset() })
afterEach(cleanup)

test("AC-SCHED-017: the grouped schedule editor explains invalid fields without changing save behavior", () => {
  const save = vi.fn()
  render(<ScheduleEditor job={null} modes={["opencode"]} targets={[]} busy={false} managed onCancel={() => {}} onSave={save} />)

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
