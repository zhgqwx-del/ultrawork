import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { ApiError } from "@agent/api-client"
import { afterEach, expect, test, vi } from "vitest"
import { useSessionPermission } from "@/lib/use-session-permission"

const { listQuestions, listPermissions, replyQuestion, info } = vi.hoisted(() => ({
  listQuestions: vi.fn(), listPermissions: vi.fn(), replyQuestion: vi.fn(), info: vi.fn(),
}))
vi.mock("@/lib/use-api", () => {
  const api = { listQuestions, listPermissions, replyQuestion }
  return { useApi: () => api }
})
vi.mock("@/lib/sse-context", () => {
  const connector = { capabilitiesOf: () => ({ questions: true }) }
  return { useConnector: () => connector, useSessionSubscribe: () => {} }
})
vi.mock("@/lib/i18n-context", () => {
  const t = (key: string) => key
  return { useI18n: () => ({ t }) }
})
vi.mock("sonner", () => ({ toast: { info } }))

afterEach(() => { cleanup(); vi.clearAllMocks() })

test("scheduled history restores only the original wait without an SSE busy event and drops a late answer", async () => {
  const question = { id: "que_original", sessionID: "ses_scheduled", questions: [] }
  listQuestions.mockResolvedValueOnce([{ ...question, id: "que_other", sessionID: "ses_other" }, question]).mockResolvedValue([])
  listPermissions.mockResolvedValue([])
  replyQuestion.mockRejectedValue(new ApiError(409, "Conflict"))

  const ordinary = renderHook(() => useSessionPermission("ses_other", false))
  expect(listQuestions).not.toHaveBeenCalled()
  expect(ordinary.result.current.pendingQuestion).toBeNull()

  const { result } = renderHook(() => useSessionPermission("ses_scheduled", false, true))
  await waitFor(() => expect(result.current.pendingQuestion).toEqual(question))
  await act(async () => result.current.replyQuestion([["Yes"]]))
  expect(replyQuestion).toHaveBeenCalledOnce()
  expect(replyQuestion).toHaveBeenCalledWith(question.id, [["Yes"]])
  expect(info).toHaveBeenCalledWith("schedule.reason.interaction_timeout")
  expect(result.current.pendingQuestion).toBeNull()
})
