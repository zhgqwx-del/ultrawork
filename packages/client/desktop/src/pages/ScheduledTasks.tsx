import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { CalendarClock, ExternalLink, MoreHorizontal, Plus, RefreshCw } from "lucide-react"
import { useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { ApiError, createApiClient } from "@agent/api-client"
import { ACP_BACKEND_KIND, ACPBackend, makeAgentId, OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import { useSidebar } from "@/components/layout/sidebar-context"
import { TopBar } from "@/components/layout/top-bar"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ScheduleCreationStatus } from "@/components/scheduling/schedule-creation-status"
import { ScheduleEditor, scheduledTime } from "@/components/scheduling/schedule-editor"
import { scheduleRecurrence } from "@/components/scheduling/schedule-recurrence"
import { useAgents } from "@/lib/agent-context"
import { useConfig } from "@/lib/config-context"
import { isAutoApiBaseUrl, resolveApiBaseUrl } from "@/lib/config"
import { isNativeDesktop } from "@/lib/desktop-runtime"
import { useDraftDispatch } from "@/lib/draft-context"
import { formatDateTime, toIsoTimestamp } from "@/lib/format-time"
import { useI18n } from "@/lib/i18n-context"
import { useVisibleScheduledHistory } from "@/lib/notifications/scheduled-notifications"
import { isAbsolutePath, shortenPath } from "@/lib/path-utils"
import { validateScheduleWorkspace } from "@/lib/schedule-validation"
import { isCurrentScheduleBackend, pendingConversationIds, scheduledMode, scheduledReplyDeadline, schedulingClient, type DeliveryTarget, type ScheduledJob, type ScheduledJobSummary, type ScheduledMode, type ScheduledRun, type ScheduledRunStatus, type ScheduleRecoveryRun, type ScheduleStatus, type TaskDefinition } from "@/lib/scheduling-client"
import { useConnector } from "@/lib/sse-context"
import type { ChatScheduleHandoff } from "@/lib/use-chat-schedule"
import { useScheduleCreation } from "@/lib/use-schedule-creation"
import { cn } from "@/lib/utils"
import { useWorkspace } from "@/lib/workspace-context"

const defaultModes = ["opencode"] as const
const noModes = [] as const
const activeRun = new Set<ScheduledRun["state"]>(["queued", "starting", "submitted"])
const sleepBetweenRefreshes = 3000
const initialHistoryLimit = 30

function runStatus(run: ScheduledRunStatus): string {
  if (run.state === "submitted") {
    if (run.reason === "restart_unverified") return "recovery"
    if (run.stop_requested) return "stopping"
    if (run.waiting_since !== null) return "waiting"
    if (run.reason === "submission_unknown") return "unknown"
  }
  return run.state
}

function RunStatusBadge({ state, label }: { state: string; label: string }) {
  const warning = state === "waiting" || state === "recovery" || state === "unknown"
  const failure = state === "failed" || state === "timed_out"
  return <span className={cn(
    "inline-flex w-fit items-center rounded-full px-2 py-0.5 text-xs font-medium",
    warning ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
      : failure ? "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200"
        : "bg-muted text-foreground",
  )}>{label}</span>
}

function sameWorkspace(expected: string, actual: string): boolean {
  const normalize = (value: string) => (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(value) ? value.replace(/\\/g, "/") : value).replace(/\/+$/, "")
  return normalize(expected) === normalize(actual)
}

type Editor = { kind: "create"; handoff?: ChatScheduleHandoff } | { kind: "edit"; job: ScheduledJob }
type Confirmation = { kind: "delete" | "runAndDeliver"; job: ScheduledJobSummary } | { kind: "retry"; run: ScheduledRun }

export function ScheduledTasksPage() {
  const native = isNativeDesktop()
  const { t, language } = useI18n()
  const { config } = useConfig()
  const { setWorkspace } = useWorkspace()
  const { agents, bindSessionAgent } = useAgents()
  const connector = useConnector()
  const { clearDraftTextIfMatching } = useDraftDispatch()
  const creation = useScheduleCreation(clearDraftTextIfMatching, config)
  const creationState = creation.state
  const navigate = useNavigate()
  const { key, pathname, search, hash, state: locationState } = useLocation()
  const { getScheduledTasksReturn } = useSidebar()
  const [searchParams, setSearchParams] = useSearchParams()
  const rawJobFilter = searchParams.get("jobId") ?? ""
  const jobFilter = /^[a-f0-9-]{36}$/i.test(rawJobFilter) ? rawJobFilter : undefined
  const rawTaskLink = searchParams.get("taskId") ?? ""
  const taskLink = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(rawTaskLink) ? rawTaskLink : undefined
  const view = jobFilter || searchParams.get("view") === "history" ? "history" : "tasks"
  const [status, setStatus] = useState<ScheduleStatus>()
  const [jobCursors, setJobCursors] = useState<number[]>([])
  const cursor = jobCursors.at(-1)
  const [jobPage, setJobPage] = useState<{ cursor?: number; jobs: ScheduledJobSummary[]; nextCursor?: number }>()
  const [runs, setRuns] = useState<ScheduledRun[]>([])
  const [pendingRuns, setPendingRuns] = useState<ScheduledRun[]>()
  const [targets, setTargets] = useState<DeliveryTarget[] | null>(null)
  const [autoPaused, setAutoPaused] = useState(false)
  const [recoveryRun, setRecoveryRun] = useState<ScheduleRecoveryRun>()
  const [recoveringRunId, setRecoveringRunId] = useState<string>()
  const [loadedHistory, setLoadedHistory] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [jobRuns, setJobRuns] = useState<{ jobId: string; runs: ScheduledRun[]; title?: string }>()
  const [deletedChats, setDeletedChats] = useState<Set<string>>(() => new Set())
  const [historyLimit, setHistoryLimit] = useState(initialHistoryLimit)
  const [busy, setBusy] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [error, setError] = useState<string>()
  const [failedTaskLink, setFailedTaskLink] = useState<string>()
  const [taskLinkRetry, setTaskLinkRetry] = useState(0)
  const mounted = useRef(false)
  const requestVersion = useRef(0)
  const mutation = useRef(false)
  const manualKeys = useRef(new Map<string, string>())
  const receivedHandoffKey = useRef<string | undefined>(undefined)
  const pendingHandoff = useRef<ChatScheduleHandoff | undefined>(undefined)
  const content = useRef<HTMLElement>(null)
  const historyHeading = useRef<HTMLHeadingElement>(null)
  const focusHistory = useRef(false)
  const editorReturn = useRef<{ top: number; actionId: string } | undefined>(undefined)
  const ready = native && status?.state === "ready"
  const loadedJobs = !!jobPage && jobPage.cursor === cursor
  const jobs = loadedJobs ? jobPage.jobs : []
  const nextCursor = loadedJobs ? jobPage.nextCursor : undefined
  const canBrowse = ready || !!jobPage?.jobs.length || cursor !== undefined || runs.length > 0 || !!pendingRuns?.length
  const routeState = locationState as { chatScheduleDraft?: ChatScheduleHandoff; confirmedScheduleId?: string } | null
  const handoff = routeState?.chatScheduleDraft

  useEffect(() => {
    if (handoff && receivedHandoffKey.current !== key) {
      receivedHandoffKey.current = key
      pendingHandoff.current = handoff
      // React Router stores state in history; hold the handoff here while the service starts.
      navigate({ pathname, search, hash }, { replace: true, state: null })
    }
    if (!ready || !pendingHandoff.current) return
    setEditor({ kind: "create", handoff: pendingHandoff.current })
    pendingHandoff.current = undefined
  }, [handoff, hash, key, navigate, pathname, ready, search])

  const clearTaskLink = useCallback(() => {
    const params = new URLSearchParams(search)
    params.delete("taskId")
    navigate({ pathname, search: params.toString(), hash }, { replace: true })
  }, [hash, navigate, pathname, search])

  useEffect(() => {
    if (!taskLink || !ready || handoff) return
    let cancelled = false
    setFailedTaskLink(undefined)
    void schedulingClient.job(taskLink).then((job) => {
      if (cancelled) return
      editorReturn.current = { top: 0, actionId: "schedule-create" }
      setEditor({ kind: "edit", job })
      clearTaskLink()
    }, () => {
      if (cancelled) return
      setFailedTaskLink(taskLink)
    })
    return () => { cancelled = true }
  }, [clearTaskLink, handoff, ready, taskLink, taskLinkRetry])

  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0
  }, [view, jobFilter, cursor])

  const registerHistoryHeading = useCallback((heading: HTMLHeadingElement | null) => {
    historyHeading.current = heading
    if (!heading || !focusHistory.current) return
    focusHistory.current = false
    heading.focus({ preventScroll: true })
  }, [])

  useLayoutEffect(() => {
    if (!editor && editorReturn.current) {
      const { top, actionId } = editorReturn.current
      editorReturn.current = undefined
      if (content.current) content.current.scrollTop = top
      document.getElementById(actionId)?.focus({ preventScroll: true })
    }
  }, [editor])

  const refresh = useCallback(async () => {
    if (!native) return
    const version = ++requestVersion.current
    const [state, list, history, filteredHistory] = await Promise.allSettled([
      schedulingClient.status(), schedulingClient.list(cursor), schedulingClient.history(), jobFilter ? schedulingClient.history(jobFilter) : Promise.resolve(null),
    ])
    if (!mounted.current || version !== requestVersion.current) return
    setStatus(state.status === "fulfilled" ? state.value : { state: "unavailable", reason: "scheduler_unavailable" })
    if (list.status === "fulfilled") {
      setJobPage({ cursor, jobs: list.value.jobs, nextCursor: list.value.nextCursor })
      setAutoPaused(list.value.autoPaused)
      setRecoveryRun(list.value.recoveryRun)
    }
    if (history.status === "fulfilled") {
      setLoadedHistory(true)
      setRuns(history.value.runs)
      setPendingRuns(history.value.pendingRuns)
    }
    if (jobFilter && filteredHistory.status === "fulfilled" && filteredHistory.value) {
      setJobRuns({ jobId: jobFilter, runs: filteredHistory.value.runs, title: filteredHistory.value.jobTitle })
    }
    setReadFailed(list.status === "rejected" || history.status === "rejected" || filteredHistory.status === "rejected")
  }, [native, jobFilter, cursor])

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      await refresh()
      if (!cancelled && native) timer = setTimeout(() => void poll(), sleepBetweenRefreshes)
    }
    void poll()
    return () => {
      mounted.current = false
      cancelled = true
      clearTimeout(timer)
      requestVersion.current++
    }
  }, [native, refresh])

  useEffect(() => {
    if (creationState.kind !== "saved") return
    const { source } = creationState
    if (source) {
      setEditor((current) => current?.kind === "create" && current.handoff?.sourceKey === source.key &&
        current.handoff.sourceText === source.text ? null : current)
    }
    void refresh()
  }, [creationState, refresh])

  useEffect(() => {
    if (!editor) return
    let cancelled = false
    void schedulingClient.deliveryTargets().then(
      (value) => { if (!cancelled) setTargets(value.targets) },
      () => { if (!cancelled) setTargets(null) },
    )
    return () => { cancelled = true }
  }, [editor])

  function reason(code: string | undefined | null): string | undefined {
    if (!code || !/^[a-z_]+$/.test(code)) return undefined
    const key = `schedule.reason.${code}`
    const value = t(key)
    return value === key ? undefined : value
  }

  function showHistory(jobId?: string) {
    if (view === "history" && historyHeading.current) historyHeading.current.focus({ preventScroll: true })
    else focusHistory.current = true
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      next.set("view", "history")
      if (jobId) next.set("jobId", jobId)
      else next.delete("jobId")
      return next
    })
    setHistoryLimit(initialHistoryLimit)
  }

  function selectView(value: string) {
    if (value === view) return
    setConfirmation(null)
    setHistoryLimit(initialHistoryLimit)
    focusHistory.current = false
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      next.delete("jobId")
      if (value === "history") next.set("view", "history")
      else next.delete("view")
      return next
    })
  }

  function turnTaskPage(after?: number) {
    setConfirmation(null)
    setJobCursors((current) => after === undefined ? current.slice(0, -1) : [...current, after])
  }

  async function perform(action: () => Promise<unknown>, success?: string) {
    if (mutation.current) return
    mutation.current = true
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      await action()
      if (mounted.current && success) setNotice(success)
    } catch (error) {
      const code = typeof error === "string" ? error : undefined
      if (mounted.current) setError(reason(code) ?? t("schedule.actionFailed"))
    } finally {
      mutation.current = false
      if (mounted.current) {
        setBusy(false)
        void refresh()
      }
    }
  }

  async function startManual(jobId: string, deliver = false) {
    // Reuse an unknown acknowledgement's key for the user's retry.
    const action = `${jobId}:${deliver}`
    const key = manualKeys.current.get(action) ?? crypto.randomUUID()
    manualKeys.current.set(action, key)
    await schedulingClient.run(jobId, key, deliver)
    manualKeys.current.delete(action)
    if (!mounted.current) return
    showHistory(jobId)
  }

  function beginEditing(value: Editor) {
    editorReturn.current = {
      top: content.current?.scrollTop ?? 0,
      actionId: value.kind === "edit" ? `schedule-actions-${value.job.id}` : "schedule-create",
    }
    setError(undefined)
    setFailedTaskLink(undefined)
    if (taskLink) clearTaskLink()
    setNotice(undefined)
    setTargets(null)
    setEditor(value)
  }

  function editJob(jobId: string) {
    void perform(async () => {
      const job = await schedulingClient.job(jobId)
      if (mounted.current) beginEditing({ kind: "edit", job })
    })
  }

  function closePage() {
    const { path, state } = getScheduledTasksReturn()
    navigate(path, { replace: true, state })
  }

  const activeHandoff = editor?.kind === "create" ? editor.handoff : undefined
  const creationPending = creationState.kind === "checking" || creationState.kind === "submitting" || creationState.kind === "unknown"
  const creationUnsupported = Boolean(activeHandoff && ready && !status?.supportsCreationRecovery)

  function save(definition: TaskDefinition, action: "save" | "enable" | "test") {
    if (activeHandoff && creationPending) return
    if (activeHandoff && action === "enable") {
      if (!ready || creationUnsupported || mutation.current) return
      setError(undefined)
      setNotice(undefined)
      void creation.submit(definition, { key: activeHandoff.sourceKey, text: activeHandoff.sourceText })
      return
    }

    const job = editor?.kind === "edit" ? editor.job : null
    void perform(async () => {
      await validateScheduleWorkspace(definition, config.apiBaseUrl)
      const previous = job ? { id: job.id, version: job.version } : undefined
      const saved = await schedulingClient.save(definition, action === "enable" || job?.enabled === true, previous)
      if (activeHandoff) clearDraftTextIfMatching(activeHandoff.sourceKey, activeHandoff.sourceText)
      if (action === "test") editorReturn.current = undefined
      if (mounted.current) setEditor(null)
      if (action === "test") await startManual(saved.id)
    }, t(action === "test" ? "schedule.runQueued" : "schedule.saved"))
  }

  function openOriginal(run: ScheduledRun, respondingTo?: string) {
    void perform(async () => {
      const id = run.session_id
      const workspace = run.workspace
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !workspace || !isAbsolutePath(workspace) || workspace.includes("\0")) throw "session_unavailable"
      const agentId = run.agent_id || OPENCODE_DEFAULT_AGENT_ID
      const localWorkspace = agentId.startsWith("acp:") || isAutoApiBaseUrl(config.apiBaseUrl)
      const matchesWorkspace = async (candidate: string | undefined): Promise<boolean> => {
        if (typeof candidate !== "string" || !isAbsolutePath(candidate) || candidate.includes("\0")) return false
        if (sameWorkspace(workspace, candidate)) return true
        if (!localWorkspace) return false
        const result = await schedulingClient.workspaceMatch(run.id, candidate).catch(() => undefined)
        return result?.matches === true
      }
      let targetId = id
      if (agentId !== OPENCODE_DEFAULT_AGENT_ID) {
        const backend = connector.getBackend<ACPBackend>(ACP_BACKEND_KIND)
        const sessions = await backend?.http.listSessions()
        const current = sessions?.find((session) => session.sessionId === id)
        if (sessions && !current) {
          if (mounted.current) setDeletedChats((current) => new Set([...current, run.id]))
          throw "session_deleted"
        }
        if (!current || makeAgentId("acp", current.agentId) !== agentId || !await matchesWorkspace(current.cwd)) throw "session_unavailable"
        if (!mounted.current) return
        bindSessionAgent(id, agentId)
      } else {
        if (!isCurrentScheduleBackend(run.backend_identity, config)) throw "profile_changed"
        const api = createApiClient({ baseUrl: resolveApiBaseUrl(config.apiBaseUrl), username: config.apiUsername,
          password: config.apiPassword, workingDirectory: workspace, timeoutMs: 4000 })
        const session = await api.getSession(id).catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 404) {
            if (mounted.current) setDeletedChats((current) => new Set([...current, run.id]))
            throw "session_deleted"
          }
          throw "session_unavailable"
        })
        if (session.id !== id || !await matchesWorkspace(session.directory)) throw "session_unavailable"
        if (respondingTo && respondingTo !== id) {
          if (!run.message_id || !pendingConversationIds(run).includes(respondingTo)) throw "session_unavailable"
          const timing = await api.getScheduledTurn(id, run.message_id).catch(() => { throw "session_unavailable" })
          if (timing.state !== "waiting" || !timing.childSessionIDs?.includes(respondingTo)) throw "session_unavailable"
          const child = await api.getSession(respondingTo).catch(() => { throw "session_unavailable" })
          if (child.id !== respondingTo || !await matchesWorkspace(child.directory)) throw "session_unavailable"
          targetId = child.id
        }
      }
      if (!mounted.current) return
      setWorkspace(workspace)
      navigate(`/session/${targetId}`, { state: { scheduledJobId: run.job_id, scheduledPending: !!respondingTo, scheduledSessionId: targetId } })
    })
  }

  const modes: readonly ScheduledMode[] = ready ? status.supportedModes ?? defaultModes : noModes
  const jobById = new Map(jobs.map((job) => [job.id, job]))
  const lastRunByJob = new Map<string, ScheduledRun>()
  const knownActiveJobs = new Set<string>()
  for (const run of runs) {
    const last = lastRunByJob.get(run.job_id)
    if (!last || run.accepted_at > last.accepted_at) lastRunByJob.set(run.job_id, run)
    if (activeRun.has(run.state)) knownActiveJobs.add(run.job_id)
  }
  const matchingRuns = jobFilter ? jobRuns?.jobId === jobFilter ? jobRuns.runs : runs.filter((run) => run.job_id === jobFilter) : runs
  const waitingRuns = (pendingRuns ?? runs).filter((run) => runStatus(run) === "waiting")
  const matchingWaiting = jobFilter ? waitingRuns.filter((run) => run.job_id === jobFilter) : waitingRuns
  const waitingIds = new Set(matchingWaiting.map((run) => run.id))
  const visibleRuns = [...matchingWaiting, ...matchingRuns.filter((run) => !waitingIds.has(run.id))]
  const shownRuns = visibleRuns.slice(0, historyLimit)
  useVisibleScheduledHistory(key, !editor && canBrowse && view === "history" ? shownRuns : undefined)
  const visibleHistoryLoaded = jobFilter ? jobRuns?.jobId === jobFilter : loadedHistory
  const historyTaskTitle = jobFilter && (jobById.get(jobFilter)?.definition.title ??
    (jobRuns?.jobId === jobFilter ? jobRuns.title : undefined) ?? visibleRuns[0]?.job_title)
  const deviceTimeZone = view === "history" ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined
  const taskLinkError = taskLink && failedTaskLink === taskLink
    ? t(routeState?.confirmedScheduleId === taskLink ? "schedule.savedDetailUnavailable" : "schedule.detailUnavailable")
    : undefined

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      <TopBar title={editor ? t("sidebar.scheduled") : undefined} closeLabel={t("aria.closeScheduledTasks")} onClose={closePage} />
      <main ref={content} className={cn("min-h-0 flex-1 px-4 sm:px-8",
        editor ? "flex flex-col overflow-hidden pb-4" : "overflow-y-auto pb-10",
      )}>
        <div className={cn("mx-auto w-full max-w-4xl", editor ? "flex min-h-0 flex-1 flex-col gap-3" : "grid gap-5")}>
          {!editor && <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
            <div className="grid gap-1.5">
              <h1 className="flex items-center gap-2 text-xl font-semibold"><CalendarClock className="size-5" />{t("sidebar.scheduled")}</h1>
              <p className="text-sm text-muted-foreground">{t("schedule.backgroundHint")}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {native && <Button type="button" size="sm" variant="ghost" onClick={() => {
                if (taskLinkError) setTaskLinkRetry((revision) => revision + 1)
                void refresh()
              }} aria-label={t("schedule.refresh")}><RefreshCw /></Button>}
              <Button id="schedule-create" type="button" size="sm" onClick={() => beginEditing({ kind: "create" })} disabled={!ready || busy}><Plus />{t("schedule.create")}</Button>
            </div>
          </header>}
          {!native && <p role="status" className="text-sm text-muted-foreground">{t("schedule.desktopOnly")}</p>}
          {native && (!status || status.state === "starting") && <p role="status" className="text-sm text-muted-foreground">{t("schedule.loading")}</p>}
          {native && status?.state === "unavailable" && <p role="status" className="rounded-lg border border-border p-3 text-sm">{reason(status.reason) ?? t("schedule.reason.scheduler_unavailable")}</p>}
          {readFailed && ready && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{t("schedule.readFailed")}</p>}
          {(error || taskLinkError) && <p role="alert" className="rounded-lg border border-border p-3 text-sm text-red-700 dark:text-red-300">{error ?? taskLinkError}</p>}
          {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
          {creationUnsupported && <p role="status" className="text-sm text-muted-foreground">{t("schedule.creationUnsupported")}</p>}
          <ScheduleCreationStatus creation={creation} />
          {!editor && ready && recoveryRun && <section aria-labelledby="schedule-recovery-title" className="grid gap-2 rounded-lg border border-border p-4 text-sm">
            <h2 id="schedule-recovery-title" className="font-medium">{t("schedule.recovery.title")}</h2>
            {recoveryRun.job_title && <p>{recoveryRun.job_title}</p>}
            {recoveringRunId === recoveryRun.id ? <>
              <p className="text-muted-foreground">{t("schedule.recovery.verifyStopped")}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" disabled={busy} onClick={() => void perform(async () => {
                  await schedulingClient.confirmInterruption(recoveryRun.id)
                  setRecoveringRunId(undefined)
                })}>{t("schedule.recovery.confirm")}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setRecoveringRunId(undefined)}>{t("schedule.cancel")}</Button>
              </div>
            </> : <Button type="button" size="sm" variant="outline" className="justify-self-start" disabled={busy}
              onClick={() => setRecoveringRunId(recoveryRun.id)}>{t("schedule.recovery.review")}</Button>}
          </section>}
          {editor ? <ScheduleEditor key={editor.kind === "edit" ? `job:${editor.job.id}:${editor.job.version}` : activeHandoff?.sourceKey ?? "new"}
            job={editor.kind === "edit" ? editor.job : null}
            initialDefinition={activeHandoff?.definition} initialSentence={activeHandoff?.sourceText}
            modes={modes} targets={targets} busy={busy || Boolean(activeHandoff && creationPending)} managed={isAutoApiBaseUrl(config.apiBaseUrl)}
            enableDisabled={creationUnsupported}
            onCancel={activeHandoff ? closePage : () => setEditor(null)} onSave={save} />
          : canBrowse && <Tabs value={view} onValueChange={selectView} activationMode="manual" className="grid min-w-0 gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TabsList aria-label={t("schedule.views")} className="h-9">
                <TabsTrigger value="tasks">{t("schedule.jobs")}</TabsTrigger>
                <TabsTrigger value="history">{t("schedule.history")}</TabsTrigger>
              </TabsList>
              {view === "tasks" && <div className="flex flex-wrap gap-1">
                {waitingRuns.length > 0 && <Button type="button" variant="ghost" size="sm" className="text-amber-900 dark:text-amber-200"
                  onClick={() => showHistory()}>{t("schedule.pendingRuns", { count: waitingRuns.length })}</Button>}
                {(jobs.length > 0 || autoPaused) && <Button type="button" size="sm" variant="ghost" disabled={!loadedJobs || busy}
                  onClick={() => void perform(() => schedulingClient.pause(!autoPaused))}>
                  {t(autoPaused ? "schedule.resumeAll" : "schedule.pauseAll")}
                </Button>}
              </div>}
            </div>
            <TabsContent value="tasks" className="mt-0 min-w-0">
              <section aria-label={t("schedule.jobs")} className="grid gap-3">
                {autoPaused && <p className="text-sm text-muted-foreground">{t("schedule.pausedHint")}</p>}
                {(cursor !== undefined || nextCursor !== undefined) && <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={cursor === undefined || busy}
                    onClick={() => turnTaskPage()}>{t("schedule.previousTasks")}</Button>
                  <Button type="button" size="sm" variant="outline" disabled={nextCursor === undefined || busy}
                    onClick={() => turnTaskPage(nextCursor)}>{t("schedule.nextTasks")}</Button>
                </div>}
                {cursor !== undefined && !loadedJobs && !readFailed && <p role="status" className="text-sm text-muted-foreground">{t("schedule.loadingTasks")}</p>}
                {loadedJobs && !jobs.length && <p className="rounded-lg border border-dashed border-border p-5 text-sm text-muted-foreground">{t("schedule.emptyJobs")}</p>}
                {jobs.map((job) => {
                  const { definition } = job
                  const last = job.latestRun ?? lastRunByJob.get(job.id)
                  const lastState = last && runStatus(last)
                  const nextRun = job.enabled && !autoPaused && job.nextDue !== null
                    ? scheduledTime(job.nextDue, language, definition.schedule.timeZone) : ""
                  const executor = agents.find((agent) => agent.id === definition.agentId)?.name ??
                    (definition.agentId === OPENCODE_DEFAULT_AGENT_ID ? "OpenCode" : t("schedule.executorUnavailable"))
                  const pauseReason = !job.enabled && reason(job.pauseReason)
                  const mode = scheduledMode(definition)
                  const configured = modes.includes(mode) &&
                    (mode === "external" || !definition.backendIdentity || isCurrentScheduleBackend(definition.backendIdentity, config))
                  const canRun = ready && configured && !busy && !(job.hasActiveRun ?? knownActiveJobs.has(job.id))
                  const confirm = confirmation?.kind !== "retry" && confirmation?.job.id === job.id ? confirmation : null
                  const titleId = `schedule-task-${job.id}`
                  return (
                    <article key={job.id} aria-labelledby={titleId} className="grid min-w-0 gap-2 rounded-lg border border-border p-3 sm:px-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="grid min-w-0 flex-1 gap-1">
                          <h3 id={titleId} className="break-words text-sm font-semibold">{definition.title}</h3>
                          <p className="break-words text-xs text-muted-foreground">
                            <span title={definition.workspace}>{shortenPath(definition.workspace)}</span>
                            {" · "}{mode === "team" && `${t("home.mode.team")} · `}{executor}
                          </p>
                        </div>
                        <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs">
                          {t(job.enabled ? "schedule.enabled" : "schedule.inactive")}
                        </span>
                      </div>
                      <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                        <span className="font-medium">{scheduleRecurrence(definition.schedule, language, t)}</span>
                        <span className="break-all text-xs text-muted-foreground">{t("schedule.timeZone")} {definition.schedule.timeZone}</span>
                      </p>
                      {(nextRun || lastState) && <dl className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                        {nextRun && <div className="flex flex-wrap items-baseline gap-1.5">
                          <dt className="text-muted-foreground">{t("schedule.nextRun")}</dt>
                          <dd className="font-medium tabular-nums"><time dateTime={toIsoTimestamp(job.nextDue)}>{nextRun}</time></dd>
                        </div>}
                        {lastState && <div className="flex flex-wrap items-center gap-1.5">
                          <dt className="text-muted-foreground">{t("schedule.latest")}</dt>
                          <dd><RunStatusBadge state={lastState} label={t(`schedule.state.${lastState}`)} /></dd>
                        </div>}
                      </dl>}
                      {pauseReason && <p className="text-sm text-muted-foreground">{pauseReason}</p>}
                      {ready && !configured && <p className="text-sm text-muted-foreground">{t("schedule.checkConfiguration")}</p>}
                      <div className="flex flex-wrap items-center gap-1">
                        <Button type="button" size="sm" variant="outline" disabled={!canRun} onClick={() => void perform(() => startManual(job.id), t("schedule.runQueued"))}>{t("schedule.runNow")}</Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => showHistory(job.id)}>{t("schedule.history")}</Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button id={`schedule-actions-${job.id}`} type="button" size="sm" variant="ghost" className="w-9 px-0"
                              aria-label={`${t("schedule.moreActions")} · ${definition.title}`} title={t("schedule.moreActions")}>
                              <MoreHorizontal aria-hidden="true" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem disabled={!ready || busy || editor !== null} onSelect={() => editJob(job.id)}>
                              {t("schedule.edit")}
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={busy || (!job.enabled && (!ready || !configured))}
                              onSelect={() => void perform(() => schedulingClient.enable(job, !job.enabled))}>
                              {t(job.enabled ? "schedule.pause" : "schedule.resume")}
                            </DropdownMenuItem>
                            {definition.deliveryTargetId && <DropdownMenuItem disabled={!canRun || !!confirm}
                              onSelect={() => setConfirmation({ kind: "runAndDeliver", job })}>
                              {t("schedule.runAndDeliver")}
                            </DropdownMenuItem>}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem disabled={busy || !!confirm}
                              className="text-red-700 focus:text-red-700 dark:text-red-400 dark:focus:text-red-400"
                              onSelect={() => setConfirmation({ kind: "delete", job })}>
                              {t("schedule.delete")}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                      {confirm?.kind === "delete" && <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span>{t("schedule.confirmDelete")}</span>
                        <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void perform(async () => {
                          await schedulingClient.delete({ id: job.id, version: confirm.job.version })
                          setConfirmation(null)
                        })}>{t("schedule.confirmDeleteAction")}</Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmation(null)}>{t("schedule.cancel")}</Button>
                      </div>}
                      {confirm?.kind === "runAndDeliver" && <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span>{t("schedule.confirmRunDelivery")}</span>
                        <Button type="button" size="sm" disabled={!canRun} onClick={() => void perform(async () => {
                          if (job.version !== confirm.job.version) throw "version_changed"
                          await startManual(job.id, true)
                          setConfirmation(null)
                        }, t("schedule.runQueued"))}>{t("schedule.confirmRunDeliveryAction")}</Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmation(null)}>{t("schedule.cancel")}</Button>
                      </div>}
                    </article>
                  )
                })}
              </section>
            </TabsContent>
            <TabsContent value="history" className="mt-0 min-w-0">
              <section aria-labelledby="schedule-history-heading" className="grid gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 ref={registerHistoryHeading} id="schedule-history-heading" tabIndex={-1} className="min-w-0 break-words text-lg font-semibold focus:outline-none">
                    {t("schedule.history")}{historyTaskTitle && ` · ${historyTaskTitle}`}
                  </h2>
                  {jobFilter && <Button type="button" size="sm" variant="ghost" onClick={() => showHistory()}>{t("schedule.allHistory")}</Button>}
                </div>
                {visibleRuns.length > 0 && <p className="text-xs text-muted-foreground">
                  {t("schedule.historyDeviceTime")}{deviceTimeZone && ` · ${deviceTimeZone}`}
                </p>}
                {visibleHistoryLoaded && !visibleRuns.length && <p className="rounded-lg border border-dashed border-border p-5 text-sm text-muted-foreground">{t("schedule.emptyRuns")}</p>}
                <ul className="divide-y divide-border rounded-lg border border-border empty:hidden">
                  {shownRuns.map((run) => {
                    const state = runStatus(run)
                    const detail = reason(run.reason)
                    const target = run.session_id && run.workspace && !deletedChats.has(run.id)
                    const childIds = state === "waiting" && run.mode_kind !== "team" && (!run.agent_id || run.agent_id === OPENCODE_DEFAULT_AGENT_ID)
                      ? pendingConversationIds(run).filter((id) => id !== run.session_id) : []
                    const replyBy = state === "waiting" ? formatDateTime(scheduledReplyDeadline(run), language) : null
                    const retry = run.delivery_state === "unknown" || run.delivery_state === "failed"
                    const confirm = confirmation?.kind === "retry" && confirmation.run.id === run.id
                    return (
                      <li key={run.id} className="flex flex-wrap items-start justify-between gap-3 p-4">
                        <div className="grid min-w-0 gap-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <p className="min-w-0 break-words text-sm font-semibold">{run.job_title ?? jobById.get(run.job_id)?.definition.title ?? t("schedule.deletedJob")}</p>
                            <RunStatusBadge state={state} label={t(`schedule.state.${state}`)} />
                          </div>
                          <p className="text-xs text-muted-foreground">{formatDateTime(run.scheduled_at ?? run.accepted_at, language)}</p>
                          {run.submitted_at !== null && <p className="text-xs text-muted-foreground">{t("schedule.startedAt")} · {formatDateTime(run.submitted_at, language)}</p>}
                          {detail && <p className={cn("text-xs", state === "failed" || state === "timed_out" ? "text-red-700 dark:text-red-300" : "text-muted-foreground")}>{detail}</p>}
                          {deletedChats.has(run.id) && <p className="text-xs text-muted-foreground">{t("schedule.reason.session_deleted")}</p>}
                          {replyBy && <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
                            {t(run.mode_kind === "team" ? "schedule.earliestReplyBy" : "schedule.replyBy")} · {replyBy}
                          </p>}
                          {run.delivery_state && <p className={cn("text-xs", retry ? "text-red-700 dark:text-red-300" : "text-muted-foreground")}>{t(`schedule.delivery.${run.delivery_state}`)}</p>}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {target && <Button type="button" size="sm" variant={state === "waiting" && childIds.length === 0 ? "default" : "ghost"} disabled={busy} onClick={() => openOriginal(run, state === "waiting" ? run.session_id! : undefined)}><ExternalLink />{t(state === "waiting" && childIds.length === 0 ? "schedule.respond" : "schedule.openSession")}</Button>}
                          {target && childIds.map((child, index) => <Button key={child} type="button" size="sm" variant="ghost" disabled={busy} onClick={() => openOriginal(run, child)}>
                            {t("schedule.respondChild")}{childIds.length > 1 && ` ${index + 1}`}
                          </Button>)}
                          {state !== "recovery" && activeRun.has(run.state) && (!run.stop_requested || run.reason === "stop_unknown") &&
                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void perform(() => schedulingClient.stop(run.id))}>{t("schedule.stop")}</Button>}
                          {retry && !confirm && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmation({ kind: "retry", run })}>{t("schedule.retryDelivery")}</Button>}
                        </div>
                        {confirm && <div className="flex w-full flex-wrap items-center gap-2 text-sm">
                          <span>{t("schedule.confirmDelivery")}</span>
                          <Button type="button" size="sm" disabled={busy} onClick={() => void perform(async () => {
                            await schedulingClient.retryDelivery(run.id)
                            setConfirmation(null)
                          })}>{t("schedule.confirmDeliveryAction")}</Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmation(null)}>{t("schedule.cancel")}</Button>
                        </div>}
                      </li>
                    )
                  })}
                </ul>
                {visibleRuns.length > historyLimit && <Button type="button" variant="outline" className="justify-self-start" onClick={() => setHistoryLimit(historyLimit + initialHistoryLimit)}>{t("schedule.moreRuns")}</Button>}
              </section>
            </TabsContent>
          </Tabs>}
        </div>
      </main>
    </div>
  )
}
