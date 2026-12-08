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
      {schedule.issue && <p role="status">{schedule.issue}</p>}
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

test("an offered preview passes its original sentence to the editor to review an extra constraint", () => {
  const text = "每天9点发送日报，时区用北京时间"
  const { router, send } = openComposer(text)
  fireEvent.click(screen.getByRole("button", { name: "Set as scheduled task" }))
  expect(router.state.location.pathname).toBe("/scheduling")
  expect(router.state.location.state).toMatchObject({ chatScheduleDraft: { sourceText: text } })
  expect(send).not.toHaveBeenCalled()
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

test("AC-SCHED-032: sending the screenshot request carries the complete instruction into an existing session's preview", () => {
  const prompt = "使用现有技能，做个新闻速览/日报发送到我钉钉的TechNews早知道这个群"
  const text = `每个工作日早上9点，${prompt}`
  const { router, send } = openComposer(text)

  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/scheduling")
  expect(router.state.location.state).toMatchObject({ chatScheduleDraft: {
    sourceKey: "session:report", sourceText: text,
    definition: { prompt, workspace: "/reports", model: "provider/report-model",
      schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" } },
  } })
})

test("AC-SCHED-034: an unavailable composer does not send an explicit schedule as ordinary chat", () => {
  const { router, send } = openComposer("每天早上8点提醒我喝水", false)
  expect(screen.queryByRole("button", { name: "Set as scheduled task" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/")
})

test("AC-SCHED-034: missing timing leaves an explanatory status and does not send to chat", () => {
  const { router, send } = openComposer("创建定时任务：每天发送日报")
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(screen.getByRole("status")).toHaveTextContent("schedule.quickFill.time")
  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/")
})

test("AC-SCHED-037: a feed URL query stays intact when entering preview without sending to chat", () => {
  const prompt = "使用现有技能，检查 [订阅](https://example.test/feed?channel=local) 并整理日报"
  const text = `每天早上9点，${prompt}`
  const { router, send } = openComposer(text)

  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/scheduling")
  expect(router.state.location.state).toMatchObject({ chatScheduleDraft: {
    sourceText: text,
    definition: { prompt, schedule: { kind: "daily", time: "09:00" } },
  } })
})

test("AC-SCHED-037: an oversized recurring assignment gives feedback without opening a draft or sending", () => {
  const { router, send } = openComposer(`每天9点使用现有技能制作日报，${"内容".repeat(16_000)}`)

  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(screen.getByRole("status")).toHaveTextContent("schedule.home.tooLong")
  expect(screen.queryByRole("button", { name: "Set as scheduled task" })).not.toBeInTheDocument()
  expect(send).not.toHaveBeenCalled()
  expect(router.state.location.pathname).toBe("/")
})
