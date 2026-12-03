import { useEffect, useState } from "react"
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
import { parseScheduleSentence } from "@/lib/parse-schedule-sentence"
import { scheduledMode, scheduleTitle, schedulingClient, type DeliveryTarget, type Schedule, type ScheduledJob, type ScheduledMode, type TaskDefinition } from "@/lib/scheduling-client"

const inputClass = "block w-full min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
const labelClass = "grid min-w-0 gap-1.5 text-sm font-medium text-foreground"
const errorClass = "text-sm text-red-700 dark:text-red-400"
const defaultDelivery = "__conversation__"

function RequiredLabel({ children }: { children: string }) {
  return <span>{children}<span aria-hidden="true" className="ml-1 text-muted-foreground after:content-['*']" /></span>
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

export function ScheduleEditor({ job, initialDefinition, modes, targets, busy, managed, onCancel, onSave }: {
  job: ScheduledJob | null
  initialDefinition?: TaskDefinition
  modes: readonly ScheduledMode[]
  targets: DeliveryTarget[] | null
  busy: boolean
  managed: boolean
  onCancel: () => void
  onSave: (definition: TaskDefinition, action: "save" | "enable" | "test") => void
}) {
  const { t, language } = useI18n()
  const { agents } = useAgents()
  const { workspacePath, recentPaths } = useWorkspace()
  const [definition, setDefinition] = useState<TaskDefinition>(() => job?.definition ?? initialDefinition ?? {
    title: "", prompt: "", workspace: workspacePath ?? "",
    agentId: OPENCODE_DEFAULT_AGENT_ID, mode: { kind: "single" },
    schedule: { kind: "daily", time: "09:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
  })
  const [modelWorkspace, setModelWorkspace] = useState(() => definition.workspace.trim())
  const [preview, setPreview] = useState<{ schedule: Schedule; nextDue?: number | null; invalid?: boolean }>()
  const [pickerError, setPickerError] = useState(false)
  const [sentence, setSentence] = useState("")
  const [sentenceInvalid, setSentenceInvalid] = useState(false)
  const { schedule, mode, agentId } = definition
  const workspace = definition.workspace.trim()
  const model = modelWorkspace === workspace ? definition.model : undefined
  const external = agents.filter((agent) => agent.source === "acp")
  const openCode = { id: OPENCODE_DEFAULT_AGENT_ID, name: "OpenCode" }
  const roster = managed ? [openCode, ...external] : external
  const modeName = scheduledMode(definition)
  const ready = modes.includes(modeName) && (agentId === OPENCODE_DEFAULT_AGENT_ID || external.some((agent) => agent.id === agentId)) &&
    (mode.kind === "single" ||
      roster.some((agent) => agent.id === agentId) && mode.memberIds.length > 0 && mode.memberIds.every((id) => roster.some((agent) => agent.id === id)))
  const currentPreview = preview?.schedule === schedule ? preview : undefined
  const validZone = hasValidZone(schedule.timeZone)
  const validWorkspace = isAbsolutePath(workspace) && !workspace.includes("\0")
  const invalidWorkspace = !!definition.workspace && !validWorkspace
  const invalidZone = !!schedule.timeZone.trim() && !validZone
  const noTeamMembers = mode.kind === "team" && mode.memberIds.length === 0
  const deliveryAvailable = !definition.deliveryTargetId || targets?.some(({ id }) => id === definition.deliveryTargetId) === true
  const canSave = ready && !!definition.title.trim() && !!definition.prompt.trim() && validWorkspace && validZone &&
    scheduleComplete(schedule) && currentPreview?.invalid !== true && deliveryAvailable

  function update(updates: Partial<TaskDefinition>) {
    setDefinition((value) => ({ ...value, ...updates }))
  }

  useEffect(() => {
    if (!scheduleComplete(schedule) || !validZone) return
    let cancelled = false
    const timer = setTimeout(() => {
      void schedulingClient.preview({ ...schedule, timeZone: schedule.timeZone.trim() }).then(
        ({ nextDue }) => { if (!cancelled) setPreview({ schedule, nextDue }) },
        (error: unknown) => { if (!cancelled) setPreview({ schedule, invalid: error === "invalid_schedule" }) },
      )
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [schedule, validZone])

  async function pickWorkspace() {
    setPickerError(false)
    try {
      const selected = await open({ directory: true, multiple: false })
      if (typeof selected === "string") update({ workspace: selected })
    } catch {
      setPickerError(true)
    }
  }

  function fillFromSentence() {
    if (!sentence.trim()) return
    const draft = validZone ? parseScheduleSentence(sentence, schedule.timeZone.trim()) : null
    setSentenceInvalid(!draft)
    if (draft) {
      setDefinition((value) => ({
        ...value,
        ...draft,
        title: value.title.trim() || scheduleTitle(draft.prompt),
      }))
    }
  }

  function save(action: "save" | "enable" | "test") {
    if (!canSave || busy) return
    if ((action === "enable" || job?.enabled) && currentPreview?.nextDue === null) return
    const { title, prompt, deliveryTargetId, attachmentIds } = definition
    onSave({ title: title.trim(), prompt, workspace, agentId, mode,
      schedule: { ...schedule, timeZone: schedule.timeZone.trim() },
      ...(model && { model }), ...(deliveryTargetId && { deliveryTargetId }), ...(attachmentIds?.length && { attachmentIds }),
    }, action)
  }

  return (
    <form aria-labelledby="schedule-editor-heading" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-background"
      onSubmit={(event) => { event.preventDefault(); save("save") }}>
      <div className="@container min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <h2 id="schedule-editor-heading" className="mb-4 text-lg font-semibold">{t(job ? "schedule.edit" : "schedule.create")}</h2>
        <fieldset disabled={busy} className="grid min-w-0 gap-5">
          <section aria-labelledby="schedule-content-heading" className="grid min-w-0 gap-3">
            <h3 id="schedule-content-heading" className="text-base font-semibold">{t("schedule.section.content")}</h3>
            {!job && <div className="grid gap-2 rounded-lg border border-border bg-muted/30 p-3">
              <label className={labelClass} htmlFor="schedule-sentence">{t("schedule.quickFill.label")}</label>
              <div className="flex flex-wrap gap-2">
                <input id="schedule-sentence" type="text" className={`${inputClass} flex-[1_1_12rem]`}
                  placeholder={t("schedule.quickFill.example")} value={sentence} maxLength={32_000}
                  aria-invalid={sentenceInvalid} aria-describedby={sentenceInvalid ? "schedule-sentence-error" : undefined}
                  onChange={(event) => { setSentence(event.target.value); setSentenceInvalid(false) }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      fillFromSentence()
                    }
                  }} />
                <Button type="button" variant="outline" disabled={!sentence.trim()} onClick={fillFromSentence}>
                  {t("schedule.quickFill.apply")}
                </Button>
              </div>
              {sentenceInvalid && <p id="schedule-sentence-error" role="alert" className={errorClass}>
                {t("schedule.quickFill.invalid")}
              </p>}
            </div>}
            <label className={labelClass}>
              <RequiredLabel>{t("schedule.name")}</RequiredLabel>
              <input id="schedule-task-name" className={inputClass} value={definition.title} required maxLength={256}
                onChange={(event) => update({ title: event.target.value })} />
            </label>
            <label className={labelClass}>
              <RequiredLabel>{t("schedule.prompt")}</RequiredLabel>
              <textarea className={`${inputClass} min-h-24 resize-y`} value={definition.prompt} required maxLength={32_000}
                onChange={(event) => update({ prompt: event.target.value })} />
            </label>
          </section>
          <section aria-labelledby="schedule-plan-heading" className="grid min-w-0 gap-3 border-t border-border pt-4">
            <h3 id="schedule-plan-heading" className="text-base font-semibold">{t("schedule.section.plan")}</h3>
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
                <Select value={schedule.kind} onValueChange={(kind: Schedule["kind"]) => update({ schedule: scheduleShape(kind, schedule) })}>
                  <SelectTrigger aria-labelledby="schedule-frequency-label"><SelectValue /></SelectTrigger>
                  <SelectContent>{(["once", "daily", "weekly"] as const).map((kind) => <SelectItem value={kind} key={kind}>{t(`schedule.${kind}`)}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <label className={labelClass}><RequiredLabel>{t("schedule.time")}</RequiredLabel>
                <input type="time" className={inputClass} value={schedule.time} required onChange={(event) => update({ schedule: { ...schedule, time: event.target.value } })} />
              </label>
              <div className="grid min-w-0 gap-1.5 @sm:col-span-2 @min-[36rem]:col-span-1">
                <label htmlFor="schedule-time-zone" className={labelClass}><RequiredLabel>{t("schedule.timeZone")}</RequiredLabel></label>
                <input id="schedule-time-zone" className={inputClass} value={schedule.timeZone} required maxLength={128}
                  aria-invalid={invalidZone || undefined} aria-describedby={invalidZone ? "schedule-time-zone-error" : undefined}
                  onChange={(event) => update({ schedule: { ...schedule, timeZone: event.target.value } })} />
                {invalidZone && <p id="schedule-time-zone-error" role="alert" className={errorClass}>{t("schedule.invalidTimeZone")}</p>}
              </div>
            </div>
            {schedule.kind === "once" && <label className={labelClass}><RequiredLabel>{t("schedule.date")}</RequiredLabel>
              <input type="date" className={inputClass} value={schedule.date} required onChange={(event) => update({ schedule: { ...schedule, date: event.target.value } })} />
            </label>}
            {schedule.kind === "weekly" && (
              <fieldset className="flex min-w-0 flex-wrap gap-2" aria-describedby={!schedule.days.length ? "schedule-days-error" : undefined}>
                <legend className="mb-2 text-sm font-medium"><RequiredLabel>{t("schedule.days")}</RequiredLabel></legend>
                {Array.from({ length: 7 }, (_, day) => (
                  <label key={day} className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-sm">
                    <input type="checkbox" checked={schedule.days.includes(day)} onChange={(event) => update({ schedule: {
                      ...schedule, days: event.target.checked ? [...schedule.days, day].sort() : schedule.days.filter((value) => value !== day),
                    } })} />
                    {new Intl.DateTimeFormat(language, { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2023, 0, 1 + day))}
                  </label>
                ))}
                {!schedule.days.length && <p id="schedule-days-error" className="basis-full text-xs text-muted-foreground">{t("schedule.weekdaysRequired")}</p>}
              </fieldset>
            )}
            {!invalidZone && <p aria-live="polite" className={currentPreview?.invalid ? errorClass : "text-sm text-muted-foreground"}>
              {currentPreview?.invalid ? t("schedule.reason.invalid_schedule") : currentPreview?.nextDue === null ? t("schedule.noUpcoming") :
                currentPreview?.nextDue ? `${t("schedule.nextRun")} · ${scheduledTime(currentPreview.nextDue, language, schedule.timeZone.trim())}` : t("schedule.previewHint")}
            </p>}
            <p className="text-xs text-muted-foreground">{t("schedule.executionNotice")}</p>
          </section>
          {(targets || definition.deliveryTargetId) && <section aria-labelledby="schedule-delivery-heading" className="grid min-w-0 gap-3 border-t border-border pt-4">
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
        <Button type="submit" variant={job?.enabled ? "default" : "outline"} disabled={!canSave || busy || (job?.enabled && currentPreview?.nextDue === null)}>
          {t(job?.enabled ? "schedule.save" : "schedule.draft")}
        </Button>
        {!job?.enabled && <Button type="button" onClick={() => save("enable")} disabled={!canSave || busy || currentPreview?.nextDue === null}>{t("schedule.enable")}</Button>}
      </div>
    </form>
  )
}
