import { useEffect, useLayoutEffect, useRef } from "react"
import { useLocation, useMatch } from "react-router-dom"
import { APP_BRAND } from "@/lib/brand"
import { useConfig } from "@/lib/config-context"
import { isNativeDesktop } from "@/lib/desktop-runtime"
import { useI18n } from "@/lib/i18n-context"
import { SCHEDULED_TASKS_PATH, schedulingClient, type ScheduledRun } from "@/lib/scheduling-client"
import { decideChannels, type NotifyKind } from "./notify-decide"
import { flashWindow, isWindowFocused, playChime, sendSystemNotification } from "./notify-effects"

const preferenceKey = `uw.scheduling.notifications.v1.${APP_BRAND.brandId}`
const maximumSeen = 900
const pollInterval = 15_000

let visibleHistory: { routeKey: string; runIds: Set<string> } | undefined

/** The focused WebView can suppress an alert only for rows its current history view renders. */
export function useVisibleScheduledHistory(routeKey: string, rows: readonly Pick<ScheduledRun, "id">[] | undefined) {
  useLayoutEffect(() => {
    if (!rows) return
    const visible = { routeKey, runIds: new Set(rows.map(({ id }) => id)) }
    visibleHistory = visible
    return () => { if (visibleHistory === visible) visibleHistory = undefined }
  }, [routeKey, rows])
}

interface RunNotice {
  key: string
  runId: string
  sessionId: string
  kind: NotifyKind
  textKey: string
}

function noticeFor(run: ScheduledRun): RunNotice | undefined {
  const base = { runId: run.id, sessionId: run.session_id ?? `scheduled:${run.id}` }
  if (run.state === "submitted" && !run.stop_requested && run.waiting_since !== null && run.reason !== "restart_unverified") {
    return { ...base, key: `${run.id}:waiting:${run.waiting_since}`, kind: "attention", textKey: "schedule.notify.attention" }
  }
  const key = `${run.id}:terminal`
  switch (run.state) {
    case "completed":
      return { ...base, key, kind: "completed", textKey: "schedule.notify.completed" }
    case "stopped":
      return { ...base, key, kind: "failed", textKey: "schedule.notify.stopped" }
    case "failed":
    case "interrupted":
    case "timed_out":
      return { ...base, key, kind: "failed", textKey: "schedule.notify.failed" }
  }
}

function readSeen(): Set<string> | undefined {
  try {
    const raw = localStorage.getItem(preferenceKey)
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return new Set(parsed.slice(0, maximumSeen).filter((key): key is string => typeof key === "string"))
  } catch {
    // A restricted or corrupted WebView store can be re-seeded from the current history.
  }
}

export function ScheduledNotifications() {
  const { config } = useConfig()
  const { t } = useI18n()
  const { key } = useLocation()
  const activeSession = useMatch("/session/:sessionId")?.params.sessionId
  const onHistoryRoute = !!useMatch(SCHEDULED_TASKS_PATH)
  const route = useRef({ key, activeSession, onHistoryRoute })
  useLayoutEffect(() => { route.current = { key, activeSession, onHistoryRoute } }, [key, activeSession, onHistoryRoute])
  const settings = useRef({ sound: config.notifySound, system: config.notifySystem, flash: config.notifyFlash })
  settings.current = { sound: config.notifySound, system: config.notifySystem, flash: config.notifyFlash }
  const translate = useRef(t)
  translate.current = t

  useEffect(() => {
    if (!isNativeDesktop()) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let seen = readSeen()

    async function poll() {
      try {
        const { runs, pendingRuns } = await schedulingClient.history()
        if (stopped) return
        const byId = new Map(runs.map((run) => [run.id, run]))
        // The capped recent history can omit a long-running interaction.
        for (const pending of pendingRuns ?? []) {
          if (!byId.has(pending.id)) byId.set(pending.id, pending)
        }
        const current = Array.from(byId.values(), noticeFor).filter((notice): notice is RunNotice => notice !== undefined)
        // An initial snapshot may contain older runs and is only a baseline.
        const newNotices = seen ? current.filter(({ key }) => !seen?.has(key)) : []
        if (seen && !newNotices.length) return
        const updated = [...new Set([...current.map(({ key }) => key), ...(seen ?? [])])].slice(0, maximumSeen)
        seen = new Set(updated)
        try { localStorage.setItem(preferenceKey, JSON.stringify(updated)) } catch { /* Keep in-memory dedupe. */ }
        if (!newNotices.length) return

        const focused = await isWindowFocused()
        if (stopped) return
        for (const event of newNotices) {
          const { key, activeSession, onHistoryRoute } = route.current
          const viewingRun = onHistoryRoute && visibleHistory?.routeKey === key && visibleHistory.runIds.has(event.runId)
          const channels = decideChannels(event, {
            focused, viewingSessionId: viewingRun ? event.sessionId : activeSession,
            locallyPrompted: true, alreadyAlerted: false, settings: settings.current,
          })
          if (channels.sound) void playChime()
          if (channels.system) void sendSystemNotification(translate.current("notify.appName"), translate.current(event.textKey))
          if (channels.flash) void flashWindow()
        }
      } catch {
        // The ledger can be briefly unavailable while the managed sidecar boots or restarts.
      } finally {
        if (!stopped) timer = setTimeout(() => void poll(), pollInterval)
      }
    }

    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  return null
}
