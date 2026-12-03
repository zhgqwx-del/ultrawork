import { act, cleanup, render } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router-dom"
import type { ComponentProps } from "react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ScheduledNotifications, useVisibleScheduledHistory } from "@/lib/notifications/scheduled-notifications"
import type { ScheduledRun } from "@/lib/scheduling-client"

const { history, isWindowFocused, playChime, sendSystemNotification, flashWindow } = vi.hoisted(() => ({
  history: vi.fn(), isWindowFocused: vi.fn(), playChime: vi.fn(), sendSystemNotification: vi.fn(), flashWindow: vi.fn(),
}))
vi.mock("@/lib/scheduling-client", () => ({ schedulingClient: { history }, SCHEDULED_TASKS_PATH: "/scheduling" }))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))
vi.mock("@/lib/config-context", () => ({ useConfig: () => ({ config: { notifySound: false, notifySystem: true, notifyFlash: true } }) }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock("@/lib/notifications/notify-effects", () => ({ isWindowFocused, playChime, sendSystemNotification, flashWindow }))

function row(id: string, fields: Partial<ScheduledRun> = {}): ScheduledRun {
  return { id, job_id: `job-${id}`, job_title: "private task title", session_id: `ses_${id}`, workspace: "/sensitive",
    scheduled_at: null, accepted_at: 1, submitted_at: 1, state: "submitted", reason: null, backend_identity: null,
    waiting_since: 1_811_200_000_000, waiting_ms: 0, stop_requested: 0, ...fields }
}

function HistoryRows({ rows }: { rows: ScheduledRun[] }) {
  useVisibleScheduledHistory(useLocation().key, rows)
  return <ul>{rows.map((run) => <li key={run.id}>{run.id}</li>)}</ul>
}

async function mount(path: NonNullable<ComponentProps<typeof MemoryRouter>["initialEntries"]>[number] = "/", visible?: ScheduledRun[]) {
  const view = render(<MemoryRouter initialEntries={[path]}>
    <ScheduledNotifications />
    {visible && <HistoryRows rows={visible} />}
  </MemoryRouter>)
  await act(async () => {})
  return view
}

async function tick() {
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  localStorage.clear()
  isWindowFocused.mockResolvedValue(true)
})
afterEach(() => { cleanup(); vi.useRealTimers() })

test("seeds old runs silently and deduplicates pending and terminal notifications across WebView reload", async () => {
  const historical = row("previous", { state: "completed", waiting_since: null })
  const original = row("scheduled")
  history.mockResolvedValue({ runs: [historical] })
  const first = await mount()
  expect(sendSystemNotification).not.toHaveBeenCalled()

  history.mockResolvedValue({ runs: [original, historical] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledExactlyOnceWith("notify.appName", "schedule.notify.attention")
  expect(flashWindow).toHaveBeenCalledOnce()
  expect(playChime).not.toHaveBeenCalled()
  first.unmount()

  await mount()
  expect(sendSystemNotification).toHaveBeenCalledTimes(1)
  history.mockResolvedValue({ runs: [{ ...original, state: "completed", waiting_since: null }, historical] })
  await tick()
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(2)
  expect(sendSystemNotification).toHaveBeenLastCalledWith("notify.appName", "schedule.notify.completed")
})

test("current visible chat is quiet, while a hidden app announces a scheduled failure", async () => {
  history.mockResolvedValue({ runs: [] })
  await mount("/session/ses_scheduled")

  history.mockResolvedValue({ runs: [row("scheduled")] })
  await tick()
  expect(sendSystemNotification).not.toHaveBeenCalled()

  isWindowFocused.mockResolvedValue(false)
  history.mockResolvedValue({ runs: [row("scheduled", { state: "failed", waiting_since: null, reason: "secret error" })] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledExactlyOnceWith("notify.appName", "schedule.notify.failed")
})

test("AC-SCHED-014: filtered history and a different chat from the same task still announce a waiting run", async () => {
  const waiting = row("waiting", { job_id: "18659cff-b5cd-490c-a882-31766cdbbdfe" })
  const filteredJob = "59361a1b-9672-4da7-b7ad-cc47362df545"
  const visible = row("visible", { job_id: filteredJob })
  history.mockResolvedValue({ runs: [] })
  const first = await mount(`/scheduling?view=history&jobId=${filteredJob}`, [visible])
  history.mockResolvedValue({ runs: [waiting, visible] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledExactlyOnceWith("notify.appName", "schedule.notify.attention")
  first.unmount()

  await mount({ pathname: "/session/ses_older", state: { scheduledJobId: waiting.job_id } })
  history.mockResolvedValue({ runs: [row("newer", { job_id: waiting.job_id })] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(2)
})

test("AC-SCHED-014: only shown history rows suppress notices, regardless of task ID", async () => {
  const visible = row("visible")
  const notShown = row("outside-displayed-page", { job_id: visible.job_id })
  history.mockResolvedValue({ runs: [] })
  const onHistory = await mount("/scheduling?view=history", [visible])
  history.mockResolvedValue({ runs: [visible, notShown] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledOnce()
  onHistory.unmount()

  await mount("/scheduling")
  history.mockResolvedValue({ runs: [row("new-on-task-tab")] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(2)
})

test("AC-SCHED-014/022: waiting outside the recent history is announced once and unverified restarts stay quiet", async () => {
  history.mockResolvedValue({ runs: [], pendingRuns: [] })
  const first = await mount()
  const outsideCap = row("outside-recent-history")
  const recentWaiting = row("in-recent-history")
  const needsRecovery = row("unverified-restart", { reason: "restart_unverified" })
  history.mockResolvedValue({ runs: [recentWaiting], pendingRuns: [outsideCap, recentWaiting] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(2)
  expect(sendSystemNotification.mock.calls).toEqual([
    ["notify.appName", "schedule.notify.attention"],
    ["notify.appName", "schedule.notify.attention"],
  ])
  first.unmount()
  await mount()
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(2)

  const anotherOutsideCap = row("another-outside-recent-history")
  history.mockResolvedValue({ runs: [], pendingRuns: [anotherOutsideCap, outsideCap] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(3)

  history.mockResolvedValue({ runs: [needsRecovery], pendingRuns: [outsideCap] })
  await tick()
  expect(sendSystemNotification).toHaveBeenCalledTimes(3)
})
