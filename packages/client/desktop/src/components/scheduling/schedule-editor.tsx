import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { FolderOpen } from "lucide-react"
import { open } from "@tauri-apps/plugin-dialog"
import { OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ModelSelector } from "@/components/chat/model-selector"
import { useAgents } from "@/lib/agent-context"
import { useI18n } from "@/lib/i18n-context"
import { useWorkspace } from "@/lib/workspace-context"
import { isAbsolutePath } from "@/lib/path-utils"
import { parseScheduleDraft } from "@/lib/chat-schedule-intent"
import { canScheduleExecutor } from "@/lib/schedule-validation"
import { scheduledMode, scheduleTitle, schedulingClient, type DeliveryTarget, type Schedule, type ScheduledJob, type ScheduledMode, type TaskDefinition } from "@/lib/scheduling-client"
import { scheduleRecurrence } from "./schedule-recurrence"

const inputClass = "block w-full min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
const labelClass = "grid min-w-0 gap-1.5 text-sm font-medium text-foreground"
const errorClass = "text-sm text-red-700 dark:text-red-400"
const defaultDelivery = "__conversation__"

type DraftResult = ReturnType<typeof parseScheduleDraft>
type Recognized = Extract<DraftResult, { ok: true }>
type Conflicts = Partial<Pick<Recognized, "prompt" | "schedule">>
type Preview = { schedule: Schedule; version: number } & (
  | { nextDue: number | null }
  | { error: "invalid" | "unavailable" | "expired" }
)

function RequiredLabel({ children }: { children: string }) {
  return <span>{children}<span aria-hidden="true" className="ml-1 text-muted-foreground after:content-['*']" /></span>
}

function RecognizedConflict({ field, value, onResolve }: {
  field: keyof Conflicts
  value: string
  onResolve: (useRecognized: boolean) => void
}) {
  const { t } = useI18n()
  const labelId = `schedule-${field}-conflict`
  return <div aria-labelledby={labelId} role="group" className="grid gap-2 rounded-md border border-border p-3 text-sm">
    <p id={labelId} className="font-medium">{t(field === "prompt" ? "schedule.quickFill.promptConflict" : "schedule.quickFill.scheduleConflict")}</p>
    <p className="whitespace-pre-wrap break-words">{value}</p>
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant="outline" onClick={() => onResolve(false)}>{t("schedule.quickFill.keepEdited")}</Button>
      <Button type="button" size="sm" variant="outline" onClick={() => onResolve(true)}>{t("schedule.quickFill.useRecognized")}</Button>
    </div>
  </div>
}

function scheduleShape(kind: Schedule["kind"], base: Schedule): Schedule {
  const clock = { time: base.time, timeZone: base.timeZone }
  if (kind === "once") return { ...clock, kind, date: "" }
  if (kind === "weekly") return { ...clock, kind, days: [] }
  return { ...clock, kind }
}

function scheduleComplete(schedule: Schedule): boolean {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time) || !schedule.timeZone.trim()) return false
  if (schedule.kind === "once") return /^\d{4}-\d{2}-\d{2}$/.test(schedule.date)
  if (schedule.kind === "weekly") return schedule.days.length > 0
  return true
}

function sameSchedule(first: Schedule, second: Schedule): boolean {
  if (first.time !== second.time || first.timeZone.trim() !== second.timeZone.trim()) return false
  if (first.kind === "daily") return second.kind === "daily"
  if (first.kind === "once") return second.kind === "once" && first.date === second.date
  return second.kind === "weekly" && first.days.length === second.days.length && first.days.every((day) => second.days.includes(day))
}

function hasValidZone(timeZone: string): boolean {
  const zone = timeZone.trim()
  if (!zone || /^[+-]/.test(zone)) return false
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function scheduledTime(instant: number, language: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short", timeZone }).format(instant)
  } catch {
    return ""
  }
}

export function ScheduleEditor({ job, initialDefinition, initialSentence, modes, targets, busy, managed, enableDisabled = false, onCancel, onSave }: {
  job: ScheduledJob | null
  initialDefinition?: TaskDefinition
  initialSentence?: string
  modes: readonly ScheduledMode[]
  targets: DeliveryTarget[] | null
  busy: boolean
  managed: boolean
  enableDisabled?: boolean
  onCancel: () => void
  onSave: (definition: TaskDefinition, action: "save" | "enable" | "test") => void
}) {
  const { t, language } = useI18n()
  const chatPreview = initialSentence !== undefined
  const { agents } = useAgents()
  const { workspacePath, recentPaths } = useWorkspace()
  const [definition, setDefinition] = useState<TaskDefinition>(() => job?.definition ?? initialDefinition ?? {
    title: "", prompt: "", workspace: workspacePath ?? "",
    agentId: OPENCODE_DEFAULT_AGENT_ID, mode: { kind: "single" },
    schedule: { kind: "daily", time: "09:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
  })
  const [modelWorkspace, setModelWorkspace] = useState(() => definition.workspace.trim())
  const [preview, setPreview] = useState<Preview>()
  const [previewVersion, setPreviewVersion] = useState(0)
  const [pickerError, setPickerError] = useState(false)
  const [manual, setManual] = useState(Boolean(job || (initialDefinition && !initialSentence)))
  const [showDetails, setShowDetails] = useState(false)
  const [sentence, setSentence] = useState(initialSentence ?? "")
  const [result, setResult] = useState<DraftResult | undefined>(() =>
    initialSentence ? parseScheduleDraft(initialSentence, definition.schedule.timeZone) : undefined)
  const [recognized, setRecognized] = useState<Recognized | undefined>(() =>
    initialDefinition && initialSentence ? { ok: true, prompt: initialDefinition.prompt, schedule: initialDefinition.schedule } : undefined)
  const [manualFields, setManualFields] = useState({ title: false, prompt: false, schedule: false })
  const [conflicts, setConflicts] = useState<Conflicts>({})
  const [composing, setComposing] = useState(false)
  const sentenceInput = useRef<HTMLTextAreaElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const { schedule, mode, agentId } = definition
  const workspace = definition.workspace.trim()
  const model = modelWorkspace === workspace ? definition.model : undefined
  const external = agents.filter((agent) => agent.source === "acp")
  const openCode = { id: OPENCODE_DEFAULT_AGENT_ID, name: "OpenCode" }
  const roster = managed ? [openCode, ...external] : external
  const modeName = scheduledMode(definition)
  const ready = canScheduleExecutor(definition, { agents, modes, managed })
  const currentPreview = preview?.schedule === schedule && preview.version === previewVersion ? preview : undefined
  const nextDue = currentPreview && "nextDue" in currentPreview ? currentPreview.nextDue : undefined
  const previewError = currentPreview && "error" in currentPreview ? currentPreview.error : undefined
  const validZone = hasValidZone(schedule.timeZone)
  const validWorkspace = isAbsolutePath(workspace) && !workspace.includes("\0")
  const invalidWorkspace = !!definition.workspace && !validWorkspace
  const invalidZone = !!schedule.timeZone.trim() && !validZone
  const noTeamMembers = mode.kind === "team" && mode.memberIds.length === 0
  const deliveryAvailable = !definition.deliveryTargetId || targets?.some(({ id }) => id === definition.deliveryTargetId) === true
  const showFields = manual || Boolean(recognized)
  const fieldsExpanded = manual || showDetails
  const usableInput = manual || (result?.ok === true && !composing && !conflicts.prompt && !conflicts.schedule)
  const previewable = validZone && scheduleComplete(schedule) &&
    (manual || (result?.ok === true && !composing && !conflicts.schedule))
  const canSave = usableInput && ready && !!definition.title.trim() && !!definition.prompt.trim() && validWorkspace && validZone &&
    scheduleComplete(schedule) && previewError !== "invalid" && deliveryAvailable
  const canEnable = !enableDisabled && canSave && typeof nextDue === "number" && nextDue > Date.now()
  const sentenceIssue = !composing && result && !result.ok
    ? t(result.reason === "pattern" ? "schedule.quickFill.invalid" : `schedule.quickFill.${result.reason}`)
    : undefined

  useLayoutEffect(() => {
    (manual ? titleInput : sentenceInput).current?.focus({ preventScroll: true })
  }, [manual])

  function update(updates: Partial<TaskDefinition>) {
    setDefinition((value) => ({ ...value, ...updates }))
  }

  function editSchedule(value: Schedule) {
    setManualFields((fields) => ({ ...fields, schedule: true }))
    if (!sameSchedule(schedule, value) || schedule.timeZone !== value.timeZone) update({ schedule: value })
  }

  useEffect(() => {
    if (!previewable) return
    let cancelled = false
    const timer = setTimeout(() => {
      void schedulingClient.preview({ ...schedule, timeZone: schedule.timeZone.trim() }).then(
        ({ nextDue }) => {
          if (cancelled) return
          if (nextDue === null || (Number.isFinite(nextDue) && nextDue > Date.now())) {
            setPreview({ schedule, version: previewVersion, nextDue })
          } else {
            setPreview({ schedule, version: previewVersion, error: "expired" })
          }
        },
        (error: unknown) => {
          if (!cancelled) setPreview({ schedule, version: previewVersion, error: error === "invalid_schedule" ? "invalid" : "unavailable" })
        },
      )
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [schedule, previewable, previewVersion])

  useEffect(() => {
    if (!previewable || typeof nextDue !== "number") return
    // Long one-time schedules can exceed the maximum delay supported by browsers.
    const delay = nextDue - Date.now()
    if (delay < 0 || delay > 2_147_483_647) return
    const timer = setTimeout(() => setPreviewVersion((version) => version + 1), delay)
    return () => clearTimeout(timer)
  }, [nextDue, previewable])

  async function pickWorkspace() {
    setPickerError(false)
    try {
      const selected = await open({ directory: true, multiple: false })
      if (typeof selected === "string") update({ workspace: selected })
    } catch {
      setPickerError(true)
    }
  }

  function recognizeSentence(text: string) {
    const draft = text.trim() ? parseScheduleDraft(text, schedule.timeZone.trim()) : undefined
    setResult(draft)
    if (!draft?.ok) return

    const promptChanged = draft.prompt !== recognized?.prompt
    const scheduleChanged = !recognized || !sameSchedule(draft.schedule, recognized.schedule)
    const promptConflict = manualFields.prompt && draft.prompt !== definition.prompt && (promptChanged || !!conflicts.prompt)
    const scheduleConflict = manualFields.schedule && !sameSchedule(draft.schedule, schedule) && (scheduleChanged || !!conflicts.schedule)
    setConflicts({ prompt: promptConflict ? draft.prompt : undefined, schedule: scheduleConflict ? draft.schedule : undefined })
    setRecognized(draft)
    const prompt = manualFields.prompt ? definition.prompt : draft.prompt
    update({
      title: manualFields.title ? definition.title : scheduleTitle(prompt),
      prompt,
      schedule: manualFields.schedule || sameSchedule(draft.schedule, schedule) ? schedule : draft.schedule,
    })
  }

  function resolveConflict(field: keyof Conflicts, useRecognized: boolean) {
    if (useRecognized && field === "prompt" && conflicts.prompt) {
      update({ prompt: conflicts.prompt, ...(!manualFields.title && { title: scheduleTitle(conflicts.prompt) }) })
    }
    if (useRecognized && field === "schedule" && conflicts.schedule) update({ schedule: conflicts.schedule })
    setConflicts((current) => ({ ...current, [field]: undefined }))
    if (useRecognized) setManualFields((fields) => ({ ...fields, [field]: false }))
  }

  function save(action: "save" | "enable" | "test") {
    if (!canSave || busy) return
    if (action === "enable" || job?.enabled) {
      if (typeof nextDue !== "number") return
      if (nextDue <= Date.now()) {
        setPreviewVersion((version) => version + 1)
        return
      }
    }
    const { title, prompt, deliveryTargetId, attachmentIds } = definition
    onSave({ title: title.trim(), prompt, workspace, agentId, mode,
      schedule: { ...schedule, timeZone: schedule.timeZone.trim() },
      ...(model && { model }), ...(deliveryTargetId && { deliveryTargetId }), ...(attachmentIds?.length && { attachmentIds }),
    }, action)
  }

  return (
    <form aria-labelledby="schedule-editor-heading" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-background"
      onSubmit={(event) => { event.preventDefault(); if (!chatPreview && !composing) save("save") }}>
      <div className="@container min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <h2 id="schedule-editor-heading" className="mb-4 text-lg font-semibold">{t(job ? "schedule.edit" : "schedule.create")}</h2>
        <fieldset disabled={busy} className="grid min-w-0 gap-5">
          <section aria-labelledby="schedule-content-heading" className="grid min-w-0 gap-3">
            <h3 id="schedule-content-heading" className="text-base font-semibold">{t("schedule.section.content")}</h3>
            {!job && (manual ? (
              <Button type="button" variant="outline" className="justify-self-start" onClick={() => {
                setManual(false)
                recognizeSentence(sentence)
              }}>{t("schedule.quickFill.label")}</Button>
            ) : <div className="grid gap-2 rounded-lg border border-border bg-muted/30 p-3">
              <label className={labelClass} htmlFor="schedule-sentence">{t("schedule.quickFill.label")}</label>
              <div className="flex flex-wrap items-start gap-2">
                <textarea ref={sentenceInput} id="schedule-sentence" rows={2} className={`${inputClass} flex-[1_1_12rem] resize-y`}
                  placeholder={t("schedule.quickFill.example")} value={sentence} maxLength={32_000}
                  aria-invalid={sentenceIssue ? true : undefined} aria-describedby={sentenceIssue ? "schedule-sentence-error" : undefined}
                  onChange={(event) => {
                    const text = event.target.value
                    setSentence(text)
                    if (!composing) recognizeSentence(text)
                  }}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={(event) => {
                    setComposing(false)
                    setSentence(event.currentTarget.value)
                    recognizeSentence(event.currentTarget.value)
                  }} />
                <Button type="button" variant="outline" onClick={() => setManual(true)}>{t("schedule.quickFill.manual")}</Button>
              </div>
              {sentenceIssue && <p id="schedule-sentence-error" role="alert" className={errorClass}>{sentenceIssue}</p>}
            </div>)}
            {showFields && <>
              <label className={labelClass}>
                <RequiredLabel>{t("schedule.name")}</RequiredLabel>
                <input ref={titleInput} id="schedule-task-name" className={inputClass} value={definition.title} required maxLength={256}
                  onChange={(event) => {
                    setManualFields((fields) => ({ ...fields, title: true }))
                    update({ title: event.target.value })
                  }} />
              </label>
              <label className={labelClass}>
                <RequiredLabel>{t("schedule.prompt")}</RequiredLabel>
                <textarea className={`${inputClass} min-h-24 resize-y`} value={definition.prompt} required maxLength={32_000}
                  onChange={(event) => {
                    setManualFields((fields) => ({ ...fields, prompt: true }))
                    update({ prompt: event.target.value })
                  }} />
              </label>
              {!manual && result?.ok && conflicts.prompt &&
                <RecognizedConflict field="prompt" value={conflicts.prompt} onResolve={(useRecognized) => resolveConflict("prompt", useRecognized)} />}
            </>}
          </section>
          {showFields && <section aria-labelledby="schedule-plan-heading" className="grid min-w-0 gap-3 border-t border-border pt-4">
            <h3 id="schedule-plan-heading" className="text-base font-semibold">{t("schedule.section.plan")}</h3>
            {!manual && <>
              {result?.ok && !composing && scheduleComplete(schedule) && <p className="break-words text-sm">
                {schedule.kind === "weekly" && schedule.days.length === 5 && schedule.days.every((day) => day >= 1 && day <= 5)
                  ? t("schedule.quickFill.weekdays", { time: schedule.time })
                  : scheduleRecurrence(schedule, language, t)} · {schedule.timeZone.trim()}
              </p>}
              <Button type="button" variant="outline" className="justify-self-start" aria-expanded={showDetails} aria-controls="schedule-settings"
                onClick={() => setShowDetails((visible) => !visible)}>{t("schedule.quickFill.details")}</Button>
              {result?.ok && conflicts.schedule && <RecognizedConflict field="schedule"
                value={`${scheduleRecurrence(conflicts.schedule, language, t)} · ${conflicts.schedule.timeZone}`}
                onResolve={(useRecognized) => resolveConflict("schedule", useRecognized)} />}
            </>}
            <div id="schedule-settings" hidden={!fieldsExpanded} className={fieldsExpanded ? "grid min-w-0 gap-3" : undefined}>
              <div className="grid gap-1.5">
                <label htmlFor="schedule-workspace" className={labelClass}><RequiredLabel>{t("schedule.workspace")}</RequiredLabel></label>
                <div className="flex gap-2">
                  <input id="schedule-workspace" className={inputClass} value={definition.workspace} list="schedule-workspaces" required maxLength={4096}
                    aria-invalid={invalidWorkspace || undefined} aria-describedby={invalidWorkspace ? "schedule-workspace-error" : undefined}
                    onChange={(event) => update({ workspace: event.target.value })} />
                  <Button type="button" variant="outline" onClick={() => void pickWorkspace()}><FolderOpen />{t("schedule.browse")}</Button>
                </div>
                <datalist id="schedule-workspaces">{recentPaths.map((path) => <option value={path} key={path} />)}</datalist>
                {pickerError && <p role="alert" className={errorClass}>{t("schedule.reason.workspace_unavailable")}</p>}
                {invalidWorkspace && <p id="schedule-workspace-error" role="alert" className={errorClass}>{t("schedule.absolutePath")}</p>}
              </div>
              <div className="grid grid-cols-1 gap-3 @min-[30rem]:grid-cols-2">
                <div className={labelClass}>
                  <span id="schedule-agent-label">{t("schedule.executor")}</span>
                  <Select value={modeName === "team" ? "__team__" : agentId} onValueChange={(id) => {
                    if (id === "__team__" && roster[0]) update({ agentId: roster[0].id, mode: { kind: "team", memberIds: [] } })
                    else update({ agentId: id, mode: { kind: "single" }, ...(id !== OPENCODE_DEFAULT_AGENT_ID && { model: undefined }) })
                  }}>
                    <SelectTrigger aria-labelledby="schedule-agent-label"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={OPENCODE_DEFAULT_AGENT_ID} disabled={!modes.includes("opencode")}>OpenCode</SelectItem>
                      {external.map((agent) => <SelectItem key={agent.id} value={agent.id} disabled={!modes.includes("external")}>{agent.name}</SelectItem>)}
                      <SelectItem value="__team__" disabled={!modes.includes("team") || !roster.length}>{t("home.mode.team")}</SelectItem>
                      {modeName === "external" && !external.some((agent) => agent.id === agentId) &&
                        <SelectItem value={agentId} disabled>{t("schedule.executorUnavailable")}</SelectItem>}
                    </SelectContent>
                  </Select>
                  {(!modes.includes("external") || !modes.includes("team")) &&
                    <span className="text-xs font-normal text-muted-foreground">{t("schedule.modesHint")}</span>}
                </div>
                {agentId === OPENCODE_DEFAULT_AGENT_ID && (
                  <div className={labelClass}>
                    {t("schedule.model")}
                    <div className="flex flex-wrap items-center gap-1">
                      {!model && <span className="text-xs font-normal text-muted-foreground">{t("schedule.defaultModel")}</span>}
                      <ModelSelector workspace={validWorkspace ? workspace : null} currentModel={model ?? ""} onModelChange={(model) => {
                        setModelWorkspace(workspace)
                        update({ model })
                      }} />
                      {model && <Button type="button" variant="ghost" size="sm" onClick={() => update({ model: undefined })}>{t("schedule.defaultModel")}</Button>}
                    </div>
                  </div>
                )}
              </div>
              {mode.kind === "team" && (
                <div className="grid gap-3 rounded-lg border border-border p-3 @min-[36rem]:grid-cols-2">
                  <div className={labelClass}>
                    <span id="schedule-leader-label">{t("schedule.leader")}</span>
                    <Select value={agentId} onValueChange={(id) => update({ agentId: id, ...(id !== OPENCODE_DEFAULT_AGENT_ID && { model: undefined }) })}>
                      <SelectTrigger aria-labelledby="schedule-leader-label"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {roster.map((agent) => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}
                        {!roster.some((agent) => agent.id === agentId) && <SelectItem value={agentId} disabled>{t("schedule.executorUnavailable")}</SelectItem>}
                      </SelectContent>
                    </Select>
                  </div>
                  <fieldset className="flex min-w-0 flex-wrap gap-3" aria-describedby={noTeamMembers ? "schedule-team-members-error" : undefined}>
                    <legend className="mb-2 text-sm font-medium"><RequiredLabel>{t("schedule.members")}</RequiredLabel></legend>
                    {[...roster, ...mode.memberIds.filter((id) => !roster.some((agent) => agent.id === id))
                      .map((id) => ({ id, name: `${t("schedule.executorUnavailable")} (${id})` }))].map((agent) => (
                      <label key={agent.id} className="flex items-center gap-1.5 text-sm">
                        <input type="checkbox" checked={mode.memberIds.includes(agent.id)} onChange={(event) => update({
                          mode: { kind: "team", memberIds: event.target.checked ? [...mode.memberIds, agent.id] : mode.memberIds.filter((id) => id !== agent.id) },
                        })} />
                        {agent.name}
                      </label>
                    ))}
                    {noTeamMembers && <p id="schedule-team-members-error" className="basis-full text-xs text-muted-foreground">{t("schedule.teamMembersRequired")}</p>}
                    {!managed && <p className="basis-full text-xs text-muted-foreground">{t("schedule.customTeamHint")}</p>}
                  </fieldset>
                </div>
              )}
              <div className="grid grid-cols-1 gap-3 @sm:grid-cols-2 @min-[36rem]:grid-cols-3">
                <div className={labelClass}>
                  <span id="schedule-frequency-label">{t("schedule.frequency")}</span>
                  <Select value={schedule.kind} onValueChange={(kind: Schedule["kind"]) => editSchedule(scheduleShape(kind, schedule))}>
                    <SelectTrigger aria-labelledby="schedule-frequency-label"><SelectValue /></SelectTrigger>
                    <SelectContent>{(["once", "daily", "weekly"] as const).map((kind) => <SelectItem value={kind} key={kind}>{t(`schedule.${kind}`)}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <label className={labelClass}><RequiredLabel>{t("schedule.time")}</RequiredLabel>
                  <input type="time" className={inputClass} value={schedule.time} required onChange={(event) => editSchedule({ ...schedule, time: event.target.value })} />
                </label>
                <div className="grid min-w-0 gap-1.5 @sm:col-span-2 @min-[36rem]:col-span-1">
                  <label htmlFor="schedule-time-zone" className={labelClass}><RequiredLabel>{t("schedule.timeZone")}</RequiredLabel></label>
                  <input id="schedule-time-zone" className={inputClass} value={schedule.timeZone} required maxLength={128}
                    aria-invalid={invalidZone || undefined} aria-describedby={invalidZone ? "schedule-time-zone-error" : undefined}
                    onChange={(event) => editSchedule({ ...schedule, timeZone: event.target.value })} />
                  {invalidZone && <p id="schedule-time-zone-error" role="alert" className={errorClass}>{t("schedule.invalidTimeZone")}</p>}
                </div>
              </div>
              {schedule.kind === "once" && <label className={labelClass}><RequiredLabel>{t("schedule.date")}</RequiredLabel>
                <input type="date" className={inputClass} value={schedule.date} required onChange={(event) => editSchedule({ ...schedule, date: event.target.value })} />
              </label>}
              {schedule.kind === "weekly" && (
                <fieldset className="flex min-w-0 flex-wrap gap-2" aria-describedby={!schedule.days.length ? "schedule-days-error" : undefined}>
                  <legend className="mb-2 text-sm font-medium"><RequiredLabel>{t("schedule.days")}</RequiredLabel></legend>
                  {Array.from({ length: 7 }, (_, day) => (
                    <label key={day} className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-sm">
                      <input type="checkbox" checked={schedule.days.includes(day)} onChange={(event) => editSchedule({
                        ...schedule, days: event.target.checked ? [...schedule.days, day].sort() : schedule.days.filter((value) => value !== day),
                      })} />
                      {new Intl.DateTimeFormat(language, { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2023, 0, 1 + day))}
                    </label>
                  ))}
                  {!schedule.days.length && <p id="schedule-days-error" className="basis-full text-xs text-muted-foreground">{t("schedule.weekdaysRequired")}</p>}
                </fieldset>
              )}
            </div>
            {!invalidZone && (manual || previewable) && <p aria-live="polite" className={previewError ? errorClass : "text-sm text-muted-foreground"}>
              {previewError === "invalid" ? t("schedule.reason.invalid_schedule") :
                previewError ? t("schedule.quickFill.previewUnavailable") :
                  nextDue === null ? t("schedule.noUpcoming") :
                    nextDue ? `${t("schedule.nextRun")} · ${scheduledTime(nextDue, language, schedule.timeZone.trim())}` :
                      t(previewable ? "schedule.quickFill.previewPending" : "schedule.previewHint")}
            </p>}
            {previewable && (previewError === "unavailable" || previewError === "expired") &&
              <Button type="button" variant="outline" className="justify-self-start" onClick={() => setPreviewVersion((version) => version + 1)}>
                {t("schedule.quickFill.retryPreview")}
              </Button>}
            <p className="text-xs text-muted-foreground">{t("schedule.executionNotice")}</p>
          </section>}
          {showFields && fieldsExpanded && (targets || definition.deliveryTargetId) && <section aria-labelledby="schedule-delivery-heading" className="grid min-w-0 gap-3 border-t border-border pt-4">
            <h3 id="schedule-delivery-heading" className="text-base font-semibold">{t("schedule.section.delivery")}</h3>
            <div className={labelClass}>
              <span id="schedule-delivery-label">{t("schedule.deliveryTarget")}</span>
              <Select value={definition.deliveryTargetId || defaultDelivery}
                onValueChange={(id) => update({ deliveryTargetId: id === defaultDelivery ? undefined : id })}>
                <SelectTrigger aria-labelledby="schedule-delivery-label" aria-invalid={targets !== null && !deliveryAvailable || undefined}
                  aria-describedby={targets !== null && !deliveryAvailable ? "schedule-delivery-error" : undefined}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={defaultDelivery}>{t("schedule.conversationOnly")}</SelectItem>
                  {targets?.map((target) => <SelectItem key={target.id} value={target.id}>{t(`channel.type.${target.channelType}`)} · {target.label}</SelectItem>)}
                  {definition.deliveryTargetId && !deliveryAvailable &&
                    <SelectItem value={definition.deliveryTargetId} disabled>{t("schedule.targetUnavailable")}</SelectItem>}
                </SelectContent>
              </Select>
              {targets !== null && !deliveryAvailable &&
                <p id="schedule-delivery-error" role="alert" className={errorClass}>{t("schedule.reason.delivery_target_invalid")}</p>}
            </div>
          </section>}
        </fieldset>
      </div>
      <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>{t("schedule.cancel")}</Button>
        {!job?.enabled && <Button type="button" variant="outline" onClick={() => save("test")} disabled={!canSave || busy}>{t("schedule.test")}</Button>}
        <Button type={chatPreview ? "button" : "submit"} onClick={chatPreview ? () => save("save") : undefined}
          variant={job?.enabled ? "default" : "outline"} disabled={busy || !(job?.enabled ? canEnable : canSave)}>
          {t(job?.enabled ? "schedule.save" : "schedule.draft")}
        </Button>
        {!job?.enabled && <Button type="button" onClick={() => save("enable")} disabled={!canEnable || busy}>{t("schedule.enable")}</Button>}
      </div>
    </form>
  )
}
