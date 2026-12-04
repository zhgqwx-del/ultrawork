import { fireEvent, render, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router-dom"
import { expect, test, vi } from "vitest"
import { useChatSchedule } from "@/lib/use-chat-schedule"

vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))

function openComposer(text: string, available = true) {
  const send = vi.fn()
  function Composer() {
    const schedule = useChatSchedule({
      text, available, workspace: "/reports", sourceKey: "session:report",
      agentId: "opencode:default", mode: { kind: "team", memberIds: ["acp:tester"] }, model: "provider/report-model",
    })
    return <>
      <button onClick={() => { if (!schedule.openOnSend()) send() }}>Send</button>
      {schedule.openSuggestion && <button onClick={schedule.openSuggestion}>Set as scheduled task</button>}
    </>
  }
  const router = createMemoryRouter([
    { path: "/", element: <Composer /> },
    { path: "/scheduling", element: <p>Schedule review</p> },
  ])
  render(<RouterProvider router={router} />)
  return { router, send }
}

test("sending an explicit reminder carries the original chat context into the task draft", () => {
  const text = "每天早上8点提醒我喝水"
  const { router, send } = openComposer(text)
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/scheduling")
  expect(router.state.location.state).toEqual({ chatScheduleDraft: {
    sourceKey: "session:report", sourceText: text,
    definition: {
      title: "提醒我喝水", prompt: "提醒我喝水", workspace: "/reports",
      agentId: "opencode:default", mode: { kind: "team", memberIds: ["acp:tester"] }, model: "provider/report-model",
      schedule: { kind: "daily", time: "08:00", timeZone: expect.any(String) },
    },
  } })
})

test("a time-prefixed instruction opens the draft only through its suggestion", () => {
  const { router, send } = openComposer("每周五 17:30 整理周报")
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(send).toHaveBeenCalledOnce()
  expect(router.state.location.pathname).toBe("/")
  fireEvent.click(screen.getByRole("button", { name: "Set as scheduled task" }))
  expect(router.state.location.pathname).toBe("/scheduling")
})

test.each(["Send", "Set as scheduled task"])("AC-SCHED-026: %s preserves the original request and its corrected draft", (button) => {
  const body = "使用现有技能制作日报并发送到测试群"
  const text = `创建定时任务：每个工作日9点点，${body}`
  const { router, send } = openComposer(text)

  fireEvent.click(screen.getByRole("button", { name: button }))

  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/scheduling")
  expect(router.state.location.state).toMatchObject({ chatScheduleDraft: {
    sourceKey: "session:report", sourceText: text,
    definition: {
      title: body, prompt: body, workspace: "/reports",
      agentId: "opencode:default", mode: { kind: "team", memberIds: ["acp:tester"] }, model: "provider/report-model",
      schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00", timeZone: expect.any(String) },
    },
  } })
})

test("an unavailable composer does not redirect scheduling text", () => {
  const { router, send } = openComposer("每天早上8点提醒我喝水", false)
  expect(screen.queryByRole("button", { name: "Set as scheduled task" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(send).toHaveBeenCalledOnce()
  expect(router.state.location.pathname).toBe("/")
})
