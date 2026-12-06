import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { APP_BRAND } from "@/lib/brand"
import { DraftProvider, HOME_DRAFT_KEY, useDraftBucket, useDraftDispatch } from "@/lib/draft-context"
import type { TaskDefinition } from "@/lib/scheduling-client"
import { useScheduleCreation } from "@/lib/use-schedule-creation"

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))

const definition: TaskDefinition = {
  title: "Daily report", prompt: "Send the daily report to the project group", workspace: "/workspace",
  agentId: "opencode:default", mode: { kind: "single" }, model: "provider/report",
  schedule: { kind: "daily", time: "09:00", timeZone: "Asia/Shanghai" },
}
const source = "创建定时任务：每天9点发送项目日报"
const saved = (id: string) => ({ state: "saved", id, version: 1, enabled: true, title: definition.title,
  nextDue: Date.UTC(2040, 0, 1, 1), timeZone: definition.schedule.timeZone, autoPaused: false })

afterEach(() => {
  cleanup()
  localStorage.clear()
  invoke.mockReset()
  vi.unstubAllGlobals()
})

test("AC-SCHED-031: double activation and an unknown reply retry reuse the frozen creation ID", async () => {
  let requests = 0
  let id = ""
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save") {
      requests++
      if (requests === 1) {
        id = payload.creationId
        throw "scheduler_unavailable"
      }
      expect(payload).toEqual({ creationId: id, enabled: true, definition })
      return saved(id)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, "auto"))
  act(() => {
    void result.current.submit(definition, source)
    void result.current.submit(definition, source)
  })
  await waitFor(() => expect(result.current.state.kind).toBe("unknown"))
  expect(requests).toBe(1)
  expect(onSaved).not.toHaveBeenCalled()
  expect(Object.values(localStorage)).toEqual([id])

  await act(async () => result.current.retry())
  expect(requests).toBe(2)
  expect(result.current.state).toEqual({ kind: "saved", receipt: saved(id) })
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(source)
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-031: older WebViews can freeze a definition and create a v4 task ID", async () => {
  vi.stubGlobal("structuredClone", undefined)
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) })
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save") {
      expect(payload.creationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(payload.definition).toEqual(definition)
      return saved(payload.creationId)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const { result } = renderHook(() => useScheduleCreation(vi.fn(), "auto"))
  await act(async () => result.current.submit(definition, source))
  expect(result.current.state.kind).toBe("saved")
})

test("AC-SCHED-031: a cold start checks a persisted ID without writing or restoring the original prompt", async () => {
  const id = crypto.randomUUID()
  localStorage.setItem(`ultrawork:${APP_BRAND.brandId}:pending-schedule-creation`, id)
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (operation === "status") return { state: "ready", supportsCreationId: true }
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      return { ...saved(id), autoPaused: true }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, "auto"))

  await waitFor(() => expect(result.current.state).toEqual({ kind: "saved", receipt: { ...saved(id), autoPaused: true } }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(onSaved).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-031: a Home remount can confirm its in-memory attempt without another write", async () => {
  let id = ""
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save") {
      id = payload.creationId
      throw "scheduler_unavailable"
    }
    if (operation === "status") return { state: "ready", supportsCreationId: true }
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      return { ...saved(id), autoPaused: true }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const first = renderHook(() => useScheduleCreation(vi.fn(), "auto"))
  await act(async () => first.result.current.submit(definition, source))
  expect(first.result.current.state.kind).toBe("unknown")
  first.unmount()
  invoke.mockClear()
  const onSaved = vi.fn()
  const reopened = renderHook(() => useScheduleCreation(onSaved, "auto"))

  await waitFor(() => expect(reopened.result.current.state).toEqual({ kind: "saved", receipt: { ...saved(id), autoPaused: true } }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(source)
  expect(localStorage.length).toBe(0)
})

test.each(["invalid_request", "agent_unavailable", "model_unavailable", "trial_consent_required", "connection_failed", "profile_changed"])(
  "AC-SCHED-030/031: a definite %s rejection preserves the input and does not retry without an ID", async (reason) => {
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save" && typeof payload.creationId === "string") throw reason
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, "auto"))
  await act(async () => result.current.submit(definition, source))

  expect(result.current.state).toEqual({ kind: "failed", reason })
  expect(onSaved).not.toHaveBeenCalled()
  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
  expect(localStorage.length).toBe(0)
})

test.each([
  { waitOn: "workspace", returnAfterSave: false, nextDraft: source, expectedDraft: "" },
  { waitOn: "save", returnAfterSave: false, nextDraft: "A newer Home draft", expectedDraft: "A newer Home draft" },
  { waitOn: "save", returnAfterSave: true, nextDraft: source, expectedDraft: "" },
])("AC-SCHED-030/031: Home can reopen after leaving during $waitOn (save completed: $returnAfterSave)", async ({
  waitOn, returnAfterSave, nextDraft, expectedDraft,
}) => {
  let release = () => {}
  const waiting = new Promise<void>((resolve) => { release = resolve })
  let id = ""
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") {
      if (waitOn === "workspace") await waiting
      return true
    }
    if (operation === "save") {
      id = payload.creationId
      if (waitOn === "save") await waiting
      return saved(id)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })

  function Home() {
    const { text } = useDraftBucket(HOME_DRAFT_KEY)
    const { clearDraftTextIfMatching } = useDraftDispatch()
    const creation = useScheduleCreation((source) => clearDraftTextIfMatching(HOME_DRAFT_KEY, source), "auto")
    return <>
      <button onClick={() => void creation.submit(definition, text)}>Create schedule</button>
      <output data-testid="creation-state">{creation.state.kind}</output>
    </>
  }
  function Fixture({ showHome }: { showHome: boolean }) {
    const { text } = useDraftBucket(HOME_DRAFT_KEY)
    const { patchDraft } = useDraftDispatch()
    return <>
      <input aria-label="Draft" value={text} onChange={(event) => patchDraft(HOME_DRAFT_KEY, { text: event.target.value })} />
      {showHome && <Home />}
    </>
  }
  const view = (showHome: boolean) => <DraftProvider><Fixture showHome={showHome} /></DraftProvider>
  const { rerender } = render(view(true))
  fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), { target: { value: source } })
  fireEvent.click(screen.getByRole("button", { name: "Create schedule" }))
  if (waitOn === "save") {
    await waitFor(() => expect(Object.values(localStorage)).toEqual([id]))
  } else {
    expect(invoke).toHaveBeenCalledWith("check_directory_exists", { path: "/workspace" })
    expect(localStorage.length).toBe(0)
  }
  rerender(view(false))
  fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), { target: { value: nextDraft } })
  if (!returnAfterSave) rerender(view(true))
  await act(async () => release())
  if (returnAfterSave) rerender(view(true))

  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
  expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue(expectedDraft)
  expect(screen.getByTestId("creation-state")).toHaveTextContent("saved")
  expect(localStorage.length).toBe(0)
  rerender(view(false))
  rerender(view(true))
  expect(screen.getByTestId("creation-state")).toHaveTextContent("idle")
})

test("AC-SCHED-031: a retry rejection preserves an unknown ID until its receipt can be queried", async () => {
  let id = ""
  let requests = 0
  let lookupAvailable = false
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save") {
      requests++
      if (requests === 1) {
        id = payload.creationId
        throw "scheduler_unavailable"
      }
      expect(payload).toEqual({ creationId: id, enabled: true, definition })
      throw "invalid_request"
    }
    if (operation === "status") return { state: "ready", supportsCreationId: lookupAvailable }
    if (operation === "job" && lookupAvailable) {
      expect(payload).toEqual({ jobId: id, creation: true })
      expect(Object.values(localStorage)).toEqual([id])
      return saved(id)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, "auto"))
  await act(async () => result.current.submit(definition, source))
  await act(async () => result.current.retry())
  expect(requests).toBe(2)
  expect(result.current.state.kind).toBe("unknown")
  expect(Object.values(localStorage)).toEqual([id])
  expect(onSaved).not.toHaveBeenCalled()

  lookupAvailable = true
  await act(async () => result.current.retry())
  expect(result.current.state).toEqual({ kind: "saved", receipt: saved(id) })
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(source)
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-030/031: a rejected expired once schedule can be replaced after the same ID is confirmed missing", async () => {
  const once: TaskDefinition = { ...definition, schedule: { kind: "once", date: "2040-01-01", time: "09:00", timeZone: "Asia/Shanghai" } }
  const ids: string[] = []
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save") {
      ids.push(payload.creationId)
      if (ids.length === 1) throw "scheduler_unavailable"
      if (ids.length === 2) {
        expect(payload.definition).toEqual(once)
        expect(payload.creationId).toBe(ids[0])
        throw "invalid_schedule"
      }
      expect(payload.definition).toEqual(definition)
      return saved(payload.creationId)
    }
    if (operation === "status") return { state: "ready", supportsCreationId: true }
    if (operation === "job") {
      expect(payload).toEqual({ jobId: ids[0], creation: true })
      expect(Object.values(localStorage)).toEqual([ids[0]])
      return { state: "missing", id: ids[0] }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, "auto"))

  await act(async () => result.current.submit(once, "Run on January 1"))
  expect(result.current.state.kind).toBe("unknown")
  await act(async () => result.current.retry())
  expect(result.current.state.kind).toBe("missing")
  expect(localStorage.length).toBe(0)
  expect(onSaved).not.toHaveBeenCalled()

  await act(async () => result.current.submit(definition, source))
  expect(ids).toHaveLength(3)
  expect(ids[2]).not.toBe(ids[0])
  expect(result.current.state.kind).toBe("saved")
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(source)
})
