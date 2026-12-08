import { Link } from "react-router-dom"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n-context"
import { SCHEDULED_TASKS_PATH } from "@/lib/scheduling-client"
import type { useScheduleCreation } from "@/lib/use-schedule-creation"
import { scheduledTime } from "./schedule-editor"

export function ScheduleCreationStatus({ creation, submittedDue }: {
  creation: ReturnType<typeof useScheduleCreation>
  submittedDue?: number
}) {
  const { t, language } = useI18n()
  const { state } = creation
  if (state.kind === "idle") return null

  const reason = state.kind === "failed" && state.reason
    ? state.reason === "profile_changed" ? "schedule.home.profileChanged"
      : state.reason === "creation_unsupported" ? "schedule.creationUnsupported"
      : `schedule.reason.${state.reason}`
    : undefined
  const failureText = reason && t(reason) !== reason ? t(reason) : t("schedule.actionFailed")
  const receipt = state.kind === "saved" ? state.receipt : undefined

  return <section aria-label={t("schedule.home.status")} className="grid min-w-0 shrink-0 gap-2 rounded-xl border border-border bg-background p-3 text-sm">
    <div role="status" className="grid gap-1">
      {receipt && <>
        <p className="font-medium">{t(!receipt.enabled ? "schedule.home.inactive" : receipt.autoPaused ? "schedule.home.paused" : "schedule.home.created")}</p>
        <p className="break-words">{receipt.title}</p>
        {receipt.enabled && !receipt.autoPaused && receipt.nextDue !== null && <p>{t("schedule.nextRun")} · {scheduledTime(receipt.nextDue, language, receipt.timeZone)}</p>}
        {receipt.enabled && !receipt.autoPaused && receipt.nextDue !== null && submittedDue !== undefined &&
          submittedDue !== receipt.nextDue && <p className="text-xs text-muted-foreground">{t("schedule.home.nextRunChanged")}</p>}
      </>}
      {state.kind === "submitting" && <p>{t("schedule.home.submitting")}</p>}
      {state.kind === "checking" && <p>{t("schedule.home.checking")}</p>}
      {state.kind === "unknown" && <p>{t("schedule.home.unknown")}</p>}
      {state.kind === "deleted" && <p>{t("schedule.home.deleted")}</p>}
      {state.kind === "cancelled" && <p>{t("schedule.home.cancelled")}</p>}
      {state.kind === "failed" && <p>{failureText}</p>}
    </div>
    {state.kind !== "submitting" && state.kind !== "checking" && <div className="flex flex-wrap items-center gap-2">
      {receipt && <Button asChild size="sm" variant="outline">
        <Link to={`${SCHEDULED_TASKS_PATH}?taskId=${encodeURIComponent(receipt.id)}`} state={{ confirmedScheduleId: receipt.id }}>{t("schedule.home.view")}</Link>
      </Button>}
      {state.kind === "unknown" && <Button type="button" size="sm" variant="outline" onClick={() => void creation.retry()}>{t("schedule.home.retry")}</Button>}
      {state.kind === "unknown" && state.canAbandon && <Button type="button" size="sm" variant="ghost"
        onClick={() => void creation.abandon()}>{t("schedule.home.cancelCreation")}</Button>}
      {state.kind !== "unknown" && <Button type="button" size="sm" variant="ghost" onClick={creation.dismiss}>{t("schedule.home.dismiss")}</Button>}
    </div>}
  </section>
}
