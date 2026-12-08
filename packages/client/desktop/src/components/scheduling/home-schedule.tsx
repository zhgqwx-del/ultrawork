import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { Button } from "@/components/ui/button"
import { scheduleDraftIssueKey, type ChatScheduleRoute } from "@/lib/chat-schedule-intent"
import { isNativeDesktop } from "@/lib/desktop-runtime"
import { HOME_DRAFT_KEY } from "@/lib/draft-context"
import { useI18n } from "@/lib/i18n-context"
import { isAbsolutePath } from "@/lib/path-utils"
import { canScheduleExecutor } from "@/lib/schedule-validation"
import { SCHEDULED_TASKS_PATH, scheduleTitle, schedulingClient, type Schedule, type ScheduleStatus, type TaskDefinition } from "@/lib/scheduling-client"
import type { ChatScheduleHandoff } from "@/lib/use-chat-schedule"
import type { useScheduleCreation } from "@/lib/use-schedule-creation"
import { ScheduleCreationStatus } from "./schedule-creation-status"
import { scheduledTime } from "./schedule-editor"
import { scheduleRecurrence } from "./schedule-recurrence"

type ExplicitSchedule = Extract<ChatScheduleRoute, { kind: "explicit" }>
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
    : draft && !draft.ok ? scheduleDraftIssueKey(draft.reason)
    : !status || status.state === "starting" ? "schedule.loading"
    : status.state === "unavailable" ? "schedule.reason.scheduler_unavailable"
    : !status.supportsCreationRecovery ? "schedule.creationUnsupported"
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
    void creation.submit(definition, { key: HOME_DRAFT_KEY, text: sourceText })
  }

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
    <ScheduleCreationStatus creation={creation} submittedDue={submittedDue.current} />
  </>
}
