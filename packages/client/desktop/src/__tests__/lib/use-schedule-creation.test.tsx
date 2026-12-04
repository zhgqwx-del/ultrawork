import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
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

test("AC-SCHED-031: reopened Home checks a pending ID without writing or restoring the original prompt", async () => {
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
  expect(onSaved).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

test("AC-SCHED-030/031: a definite rejection preserves the input and does not retry without an ID", async () => {
  invoke.mockImplementation(async (command, { operation, payload } = {}) => {
    if (command === "check_directory_exists") return true
    if (operation === "save" && typeof payload.creationId === "string") throw "invalid_request"
    throw new Error(`Unexpected command ${command}/${operation}`)
  })
  const onSaved = vi.fn()
  const { result } = renderHook(() => useScheduleCreation(onSaved, "auto"))
  await act(async () => result.current.submit(definition, source))

  expect(result.current.state).toEqual({ kind: "failed", reason: "invalid_request" })
  expect(onSaved).not.toHaveBeenCalled()
  expect(invoke.mock.calls.filter(([, args]) => args?.operation === "save")).toHaveLength(1)
  expect(localStorage.length).toBe(0)
})
