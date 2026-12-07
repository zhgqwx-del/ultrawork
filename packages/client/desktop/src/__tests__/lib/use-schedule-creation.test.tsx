import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { APP_BRAND } from "@/lib/brand"
import { DraftProvider, HOME_DRAFT_KEY, sessionDraftKey, useDraftBucket, useDraftDispatch } from "@/lib/draft-context"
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
const homeSource = { key: HOME_DRAFT_KEY, text: source }
const managedConfig = { apiBaseUrl: "auto" }
const backend = { kind: "managed", brandId: APP_BRAND.brandId }
const readyStatus = { state: "ready", supportsCreationId: true, supportsCreationRecovery: true }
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
  let checked = false
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return readyStatus
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      checked = true
      return { state: "missing", id }
    }
    if (operation === "save") {
      requests++
      if (requests === 1) {
        id = payload.creationId
        throw "scheduler_unavailable"
      }
      expect(checked).toBe(true)
      expect(payload).toEqual({ creationId: id, enabled: true, definition, expectedBackend: backend })
      return saved(id)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))
  act(() => {
    void result.current.submit(definition, homeSource)
    void result.current.submit(definition, homeSource)
  })
  await waitFor(() => expect(result.current.state.kind).toBe("unknown"))
  expect(requests).toBe(1)
  expect(onSaved).not.toHaveBeenCalled()
  expect(Object.values(localStorage)).toEqual([id])

  await act(async () => result.current.retry())
  expect(requests).toBe(2)
  expect(result.current.state).toEqual({ kind: "saved", receipt: saved(id), source: homeSource })
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(HOME_DRAFT_KEY, source)
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-031: older WebViews can freeze a definition and create a v4 task ID", async () => {
  vi.stubGlobal("structuredClone", undefined)
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) })
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return readyStatus
    if (operation === "save") {
      expect(payload.creationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(payload.definition).toEqual(definition)
      return saved(payload.creationId)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const { result } = renderHook(() => useScheduleCreation(vi.fn(), managedConfig))
  await act(async () => result.current.submit(definition, homeSource))
  expect(result.current.state.kind).toBe("saved")
})

test("AC-SCHED-031: a cold start checks a persisted ID without writing or restoring the original prompt", async () => {
  const id = crypto.randomUUID()
  localStorage.setItem(`ultrawork:${APP_BRAND.brandId}:pending-schedule-creation`, id)
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (operation === "status") return readyStatus
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      return { ...saved(id), autoPaused: true }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))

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
    if (operation === "status") return readyStatus
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      return { ...saved(id), autoPaused: true }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const first = renderHook(() => useScheduleCreation(vi.fn(), managedConfig))
  await act(async () => first.result.current.submit(definition, homeSource))
  expect(first.result.current.state.kind).toBe("unknown")
  first.unmount()
  invoke.mockClear()
  const onSaved = vi.fn()
  const reopened = renderHook(() => useScheduleCreation(onSaved, managedConfig))

  await waitFor(() => expect(reopened.result.current.state).toEqual({ kind: "saved", receipt: { ...saved(id), autoPaused: true }, source: homeSource }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(HOME_DRAFT_KEY, source)
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-033: recovery in another route clears only the in-memory attempt's source", async () => {
  const sourceKey = sessionDraftKey("original")
  let id = ""
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save") {
      id = payload.creationId
      throw "scheduler_unavailable"
    }
    if (operation === "status") return readyStatus
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      return saved(id)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })

  function Creation({ route }: { route: string }) {
    const { clearDraftTextIfMatching } = useDraftDispatch()
    const creation = useScheduleCreation(clearDraftTextIfMatching, managedConfig)
    return <>
      <button onClick={() => void creation.submit(definition, { key: route, text: source })}>Create schedule</button>
      <output data-testid="creation-state">{creation.state.kind}</output>
    </>
  }

  function Fixture({ route }: { route: string }) {
    const original = useDraftBucket(sourceKey)
    const home = useDraftBucket(HOME_DRAFT_KEY)
    const { patchDraft } = useDraftDispatch()
    return <>
      <input aria-label="Original draft" value={original.text} onChange={(event) => patchDraft(sourceKey, { text: event.target.value })} />
      <input aria-label="Home draft" value={home.text} onChange={(event) => patchDraft(HOME_DRAFT_KEY, { text: event.target.value })} />
      <Creation key={route} route={route} />
    </>
  }

  const view = (route: string) => <DraftProvider><Fixture route={route} /></DraftProvider>
  const { rerender } = render(view(sourceKey))
  fireEvent.change(screen.getByLabelText("Original draft"), { target: { value: source } })
  fireEvent.change(screen.getByLabelText("Home draft"), { target: { value: source } })
  fireEvent.click(screen.getByRole("button", { name: "Create schedule" }))
  await waitFor(() => expect(screen.getByTestId("creation-state")).toHaveTextContent("unknown"))
  expect(Object.values(localStorage)).toEqual([id])

  rerender(view(HOME_DRAFT_KEY))
  await waitFor(() => expect(screen.getByTestId("creation-state")).toHaveTextContent("saved"))
  expect(screen.getByLabelText("Original draft")).toHaveValue("")
  expect(screen.getByLabelText("Home draft")).toHaveValue(source)
  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
})

test.each(["invalid_request", "agent_unavailable", "model_unavailable", "trial_consent_required", "connection_failed", "profile_changed"])(
  "AC-SCHED-030/031: a definite %s rejection preserves the input and does not retry without an ID", async (reason) => {
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return readyStatus
    if (operation === "save" && typeof payload.creationId === "string") throw reason
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))
  await act(async () => result.current.submit(definition, homeSource))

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
    if (operation === "status") return readyStatus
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
    const creation = useScheduleCreation(clearDraftTextIfMatching, managedConfig)
    return <>
      <button onClick={() => void creation.submit(definition, { key: HOME_DRAFT_KEY, text })}>Create schedule</button>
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
    if (operation === "save" && payload.abandonCreationId) {
      expect(payload).toEqual({ abandonCreationId: id })
      throw "scheduler_unavailable"
    }
    if (operation === "save") {
      requests++
      if (requests === 1) {
        id = payload.creationId
        throw "scheduler_unavailable"
      }
      expect(payload).toEqual({ creationId: id, enabled: true, definition, expectedBackend: backend })
      throw "invalid_request"
    }
    if (operation === "status") return lookupAvailable ? { state: "ready", supportsCreationId: true } : readyStatus
    if (operation === "job") {
      expect(payload).toEqual({ jobId: id, creation: true })
      expect(Object.values(localStorage)).toEqual([id])
      return lookupAvailable ? saved(id) : { state: "missing", id }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))
  await act(async () => result.current.submit(definition, homeSource))
  await act(async () => result.current.retry())
  expect(requests).toBe(2)
  expect(result.current.state.kind).toBe("unknown")
  expect(Object.values(localStorage)).toEqual([id])
  expect(onSaved).not.toHaveBeenCalled()

  lookupAvailable = true
  await act(async () => result.current.retry())
  expect(result.current.state).toEqual({ kind: "saved", receipt: saved(id), source: homeSource })
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(HOME_DRAFT_KEY, source)
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-030/031/036: a rejected expired once schedule can be replaced after the same ID is fenced", async () => {
  const once: TaskDefinition = { ...definition, schedule: { kind: "once", date: "2040-01-01", time: "09:00", timeZone: "Asia/Shanghai" } }
  const ids: string[] = []
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save" && payload.abandonCreationId) {
      expect(payload).toEqual({ abandonCreationId: ids[0] })
      expect(Object.values(localStorage)).toEqual([ids[0]])
      return { state: "deleted", id: ids[0] }
    }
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
    if (operation === "status") return readyStatus
    if (operation === "job") {
      expect(payload).toEqual({ jobId: ids[0], creation: true })
      expect(Object.values(localStorage)).toEqual([ids[0]])
      return { state: "missing", id: ids[0] }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))

  await act(async () => result.current.submit(once, { key: HOME_DRAFT_KEY, text: "Run on January 1" }))
  expect(result.current.state.kind).toBe("unknown")
  await act(async () => result.current.retry())
  expect(result.current.state).toEqual({ kind: "failed", reason: "invalid_schedule" })
  expect(localStorage.length).toBe(0)
  expect(onSaved).not.toHaveBeenCalled()

  await act(async () => result.current.submit(definition, homeSource))
  expect(ids).toHaveLength(3)
  expect(ids[2]).not.toBe(ids[0])
  expect(result.current.state.kind).toBe("saved")
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(HOME_DRAFT_KEY, source)
})

test("AC-SCHED-036: a definitive retry rejection fences the unknown ID before permitting a new submission", async () => {
  const writes: string[] = []
  const fences: string[] = []
  let releaseFence!: () => void
  const pendingFence = new Promise<void>((resolve) => { releaseFence = resolve })
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return readyStatus
    if (operation === "job") return { state: "missing", id: payload.jobId }
    if (operation === "save" && payload.abandonCreationId) {
      fences.push(payload.abandonCreationId)
      await pendingFence
      return { state: "deleted", id: payload.abandonCreationId }
    }
    if (operation === "save") {
      writes.push(payload.creationId)
      if (writes.length === 1) throw "scheduler_unavailable"
      if (writes.length === 2) throw "agent_unavailable"
      return saved(payload.creationId)
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))
  await act(async () => result.current.submit(definition, homeSource))
  expect(result.current.state.kind).toBe("unknown")
  act(() => { void result.current.retry() })
  await waitFor(() => expect(fences).toEqual([writes[0]]))
  await act(async () => result.current.submit(definition, homeSource))
  expect(writes).toEqual([writes[0], writes[0]])
  expect(Object.values(localStorage)).toEqual([writes[0]])
  await act(async () => releaseFence())
  expect(result.current.state).toEqual({ kind: "failed", reason: "agent_unavailable" })
  expect(onSaved).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
  await act(async () => result.current.submit(definition, homeSource))
  expect(writes).toHaveLength(3)
  expect(writes[2]).not.toBe(writes[0])
  expect(result.current.state.kind).toBe("saved")
})

test("AC-SCHED-036: checking an unresolved submission after a backend change fences the original ID without resending", async () => {
  const writes: string[] = []
  const fences: string[] = []
  const onSaved = vi.fn()
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (operation === "status") return readyStatus
    if (operation === "job") return { state: "missing", id: payload.jobId }
    if (operation === "save" && payload.abandonCreationId) {
      fences.push(payload.abandonCreationId)
      return { state: "deleted", id: payload.abandonCreationId }
    }
    if (operation === "save") {
      writes.push(payload.creationId)
      throw "scheduler_unavailable"
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const { result, rerender } = renderHook(({ config }) => useScheduleCreation(onSaved, config), {
    initialProps: { config: { apiBaseUrl: "https://first.example.test/api/", apiUsername: "first-user", apiPassword: "secret" } },
  })
  await act(async () => result.current.submit(definition, homeSource))
  expect(result.current.state.kind).toBe("unknown")
  expect(invoke).toHaveBeenCalledWith("scheduling_request", {
    operation: "save", payload: { creationId: writes[0], definition, enabled: true, expectedBackend: {
      kind: "custom", brandId: APP_BRAND.brandId, baseUrl: "https://first.example.test/api", username: "first-user",
    } },
  })
  rerender({ config: { apiBaseUrl: "https://second.example.test/api/", apiUsername: "first-user", apiPassword: "secret" } })
  await act(async () => result.current.retry())
  expect(writes).toHaveLength(1)
  expect(fences).toEqual([writes[0]])
  expect(result.current.state).toEqual({ kind: "failed", reason: "profile_changed" })
  expect(onSaved).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

test.each([false, true])("AC-SCHED-036: explicit cancellation leaves a committed task intact (committed: %s)", async (committed) => {
  const id = crypto.randomUUID()
  localStorage.setItem(`ultrawork:${APP_BRAND.brandId}:pending-schedule-creation`, id)
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (operation === "status") return readyStatus
    if (operation === "job") return { state: "missing", id: payload.jobId }
    if (operation === "save") {
      expect(payload).toEqual({ abandonCreationId: id })
      return committed ? saved(id) : { state: "deleted", id }
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))
  await waitFor(() => expect(result.current.state).toEqual({ kind: "unknown", canAbandon: true }))
  expect(invoke).not.toHaveBeenCalledWith("scheduling_request", expect.objectContaining({ operation: "save" }))
  expect(Object.values(localStorage)).toEqual([id])
  await act(async () => result.current.abandon())
  expect(result.current.state).toEqual(committed ? { kind: "saved", receipt: saved(id) } : { kind: "cancelled" })
  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
  expect(onSaved).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-036: a lost cancellation receipt can only retry cancellation, even when the task is missing", async () => {
  let id = ""
  let fences = 0
  const onSaved = vi.fn()
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return readyStatus
    if (operation === "job") return { state: "missing", id: payload.jobId }
    if (operation === "save" && payload.abandonCreationId) {
      expect(payload).toEqual({ abandonCreationId: id })
      fences++
      if (fences === 1) throw "scheduler_unavailable"
      return { state: "deleted", id }
    }
    if (operation === "save") {
      id = payload.creationId
      throw "scheduler_unavailable"
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const { result } = renderHook(() => useScheduleCreation(onSaved, managedConfig))
  await act(async () => result.current.submit(definition, homeSource))
  await act(async () => result.current.abandon())
  expect(result.current.state.kind).toBe("unknown")
  expect(Object.values(localStorage)).toEqual([id])
  await act(async () => result.current.retry())
  expect(result.current.state.kind).toBe("cancelled")
  expect(fences).toBe(2)
  expect(invoke.mock.calls.filter(([, args]) => args?.payload?.creationId)).toHaveLength(1)
  expect(onSaved).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-036: an older scheduler can read a pending ID but cannot retry or release an unknown write", async () => {
  let modern = true
  let id = ""
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "status") return modern ? readyStatus : { state: "ready", supportsCreationId: true }
    if (operation === "job") return { state: "missing", id: payload.jobId }
    if (operation === "save") {
      expect(modern).toBe(true)
      id = payload.creationId
      throw "scheduler_unavailable"
    }
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const { result } = renderHook(() => useScheduleCreation(vi.fn(), managedConfig))
  await act(async () => result.current.submit(definition, homeSource))
  modern = false
  await act(async () => result.current.retry())
  expect(result.current.state).toEqual({ kind: "unknown", canAbandon: false })
  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "job", payload: { jobId: id, creation: true } })
  expect(Object.values(localStorage)).toEqual([id])
})
