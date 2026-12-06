import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import { Button } from "@/components/ui/button"
import type { HomeScheduleIntent } from "@/lib/chat-schedule-intent"
import { isNativeDesktop } from "@/lib/desktop-runtime"
import { HOME_DRAFT_KEY } from "@/lib/draft-context"
import { useI18n } from "@/lib/i18n-context"
import { isAbsolutePath } from "@/lib/path-utils"
import { canScheduleExecutor } from "@/lib/schedule-validation"
import { SCHEDULED_TASKS_PATH, scheduleTitle, schedulingClient, type Schedule, type ScheduleStatus, type TaskDefinition } from "@/lib/scheduling-client"
import type { ChatScheduleHandoff } from "@/lib/use-chat-schedule"
import type { useScheduleCreation } from "@/lib/use-schedule-creation"
import { scheduledTime } from "./schedule-editor"
import { scheduleRecurrence } from "./schedule-recurrence"

type ExplicitSchedule = Extract<HomeScheduleIntent, { kind: "explicit" }>
type ScheduleAgent = Parameters<typeof canScheduleExecutor>[1]["agents"][number] & { name: string }

interface HomeScheduleProps extends Pick<TaskDefinition, "agentId" | "mode" | "model"> {
  request?: ExplicitSchedule
  sourceText: string
  workspace: string | null
  hasFiles: boolean
  busy: boolean
  agents: readonly ScheduleAgent[]
  managed: boolean
  creation: ReturnType<typeof useScheduleCreation>
}

function useScheduleStatus(enabled: boolean) {
  const [status, setStatus] = useState<ScheduleStatus>()
  useEffect(() => {
    if (!enabled) {
      setStatus(undefined)
      return
    }

    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      const result = await schedulingClient.status().catch((): ScheduleStatus => ({ state: "unavailable" }))
      if (!active) return
      setStatus(result)
      if (result.state !== "ready") timer = setTimeout(() => void refresh(), 1500)
    }
    void refresh()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [enabled])
  return status
}

type Preview = { schedule: Schedule; nextDue?: number | null; error?: true; revision: number }

function useSchedulePreview(schedule: Schedule | undefined) {
  const [preview, setPreview] = useState<Preview>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!schedule) return
    let active = true
    const timer = setTimeout(() => {
      void schedulingClient.preview(schedule).then(
        ({ nextDue }) => { if (active) setPreview({ schedule, nextDue, revision }) },
        () => { if (active) setPreview({ schedule, error: true, revision }) },
      )
    }, 200)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [schedule, revision])

  return {
    preview: preview && preview.schedule === schedule && preview.revision === revision ? preview : undefined,
    refresh: () => setRevision((value) => value + 1),
  }
}

export function HomeSchedule({ request, sourceText, workspace, agentId, agents, model, mode, hasFiles, busy, managed, creation }: HomeScheduleProps) {
  const { t, language } = useI18n()
  const navigate = useNavigate()
  const native = isNativeDesktop()
  const status = useScheduleStatus(native && Boolean(request))
  const draft = request?.draft
  const validWorkspace = workspace && isAbsolutePath(workspace) && !workspace.includes("\0")
  const definition = useMemo((): TaskDefinition | undefined =>
    draft?.ok && validWorkspace && !hasFiles ? {
      title: scheduleTitle(draft.prompt), prompt: draft.prompt, schedule: draft.schedule,
      workspace, agentId, mode, model,
    } : undefined, [draft, validWorkspace, hasFiles, workspace, agentId, mode, model])

  const issue = !request ? undefined
    : !native ? "schedule.desktopOnly"
    : hasFiles ? "schedule.home.attachments"
    : !validWorkspace ? "schedule.reason.workspace_unavailable"
    : draft && !draft.ok ? draft.reason === "tooLong" ? "schedule.home.tooLong"
      : draft.reason === "pattern" ? "schedule.quickFill.invalid" : `schedule.quickFill.${draft.reason}`
    : !status || status.state === "starting" ? "schedule.loading"
    : status.state === "unavailable" ? "schedule.reason.scheduler_unavailable"
    : !status.supportsCreationId ? "schedule.home.unsupported"
    : definition && !canScheduleExecutor(definition, { agents, modes: status.supportedModes ?? ["opencode"], managed })
      ? "schedule.home.executor" : undefined

  const { preview, refresh } = useSchedulePreview(!issue ? definition?.schedule : undefined)
  const submittedDue = useRef<number>(undefined)
  const state = creation.state
  const awaitingOutcome = state.kind === "checking" || state.kind === "submitting" || state.kind === "unknown"

  const openDetails = () => {
    if (!definition || awaitingOutcome) return
    const chatScheduleDraft: ChatScheduleHandoff = { definition, sourceKey: HOME_DRAFT_KEY, sourceText }
    void navigate(SCHEDULED_TASKS_PATH, { state: { chatScheduleDraft } })
  }

  const canSubmit = definition && !issue && !busy && !awaitingOutcome && typeof preview?.nextDue === "number"
  const submit = () => {
    if (!definition || !canSubmit || typeof preview?.nextDue !== "number") return
    if (definition.schedule.kind === "once" && preview.nextDue <= Date.now()) {
      refresh()
      return
    }
    submittedDue.current = preview.nextDue
    void creation.submit(definition, sourceText)
  }

  const reason = state.kind === "failed" && state.reason ? `schedule.reason.${state.reason}` : undefined
  const failureText = reason && t(reason) !== reason ? t(reason) : t("schedule.actionFailed")
  const receipt = state.kind === "saved" ? state.receipt : undefined
  const getAgentName = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id

  return <>
    {request && <section aria-label={t("schedule.home.heading")} className="grid min-w-0 gap-2 rounded-xl border border-border bg-background p-3 text-sm">
      {definition && <>
        <h2 className="break-words font-medium">{definition.title}</h2>
        {definition.prompt !== definition.title && <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground">{definition.prompt}</p>}
        <p>{scheduleRecurrence(definition.schedule, language, t)} · {definition.schedule.timeZone}</p>
        <p className="break-words text-xs text-muted-foreground">
          {[definition.workspace, getAgentName(definition.agentId),
            definition.mode.kind === "team" ? `${t("home.mode.team")} (${definition.mode.memberIds.map(getAgentName).join(", ")})` : undefined,
            definition.model].filter(Boolean).join(" · ")}
        </p>
      </>}
      <div role="status" className="text-xs text-muted-foreground">
        {issue ? t(issue) : preview?.error ? t("schedule.quickFill.previewUnavailable")
          : typeof preview?.nextDue === "number" ? `${t("schedule.nextRun")} · ${scheduledTime(preview.nextDue, language, definition!.schedule.timeZone)}`
            : preview?.nextDue === null ? t("schedule.noUpcoming") : t("schedule.quickFill.previewPending")}
      </div>
      {definition && <div className="flex flex-wrap items-center gap-2">
        {!issue && <Button type="button" size="sm" onClick={submit} disabled={!canSubmit}>{t("schedule.home.create")}</Button>}
        <Button type="button" size="sm" variant="outline" onClick={openDetails} disabled={awaitingOutcome}>{t("schedule.home.review")}</Button>
        {preview?.error && <Button type="button" size="sm" variant="ghost" onClick={refresh}>{t("schedule.quickFill.retryPreview")}</Button>}
      </div>}
      {!issue && definition && <p className="text-xs text-muted-foreground">{t("schedule.executionNotice")}</p>}
    </section>}
    {state.kind !== "idle" && <section aria-label={t("schedule.home.status")} className="grid gap-2 rounded-xl border border-border bg-background p-3 text-sm">
      <div role="status" className="grid gap-1">
        {receipt && <>
          <p className="font-medium">{t(!receipt.enabled ? "schedule.home.inactive" : receipt.autoPaused ? "schedule.home.paused" : "schedule.home.created")}</p>
          <p className="break-words">{receipt.title}</p>
          {receipt.enabled && !receipt.autoPaused && receipt.nextDue !== null && <p>{t("schedule.nextRun")} · {scheduledTime(receipt.nextDue, language, receipt.timeZone)}</p>}
          {receipt.enabled && !receipt.autoPaused && receipt.nextDue !== null && submittedDue.current !== undefined &&
            submittedDue.current !== receipt.nextDue && <p className="text-xs text-muted-foreground">{t("schedule.home.nextRunChanged")}</p>}
        </>}
        {state.kind === "submitting" && <p>{t("schedule.home.submitting")}</p>}
        {state.kind === "checking" && <p>{t("schedule.home.checking")}</p>}
        {state.kind === "unknown" && <p>{t("schedule.home.unknown")}</p>}
        {state.kind === "deleted" && <p>{t("schedule.home.deleted")}</p>}
        {state.kind === "missing" && <p>{t("schedule.home.missing")}</p>}
        {state.kind === "failed" && <p>{failureText}</p>}
      </div>
      {state.kind !== "submitting" && state.kind !== "checking" && <div className="flex flex-wrap items-center gap-2">
        {receipt && <Button asChild size="sm" variant="outline">
          <Link to={`${SCHEDULED_TASKS_PATH}?taskId=${encodeURIComponent(receipt.id)}`} state={{ confirmedScheduleId: receipt.id }}>{t("schedule.home.view")}</Link>
        </Button>}
        {state.kind === "unknown" && <Button type="button" size="sm" variant="outline" onClick={() => void creation.retry()}>{t("schedule.home.retry")}</Button>}
        {state.kind !== "unknown" && <Button type="button" size="sm" variant="ghost" onClick={creation.dismiss}>{t("schedule.home.dismiss")}</Button>}
      </div>}
    </section>}
  </>
}
