import type { Language } from "@/lib/i18n-translations"
import type { Schedule } from "@/lib/scheduling-client"

type Translate = (key: string, params?: Record<string, string>) => string
const formatters = new Map<Language, { weekday: Intl.DateTimeFormat; date: Intl.DateTimeFormat }>()

export function scheduleRecurrence(schedule: Schedule, language: Language, t: Translate): string {
  const { time } = schedule
  if (schedule.kind === "daily") return t("schedule.recurrence.daily", { time })

  let formats = formatters.get(language)
  if (!formats) {
    formats = {
      weekday: new Intl.DateTimeFormat(language, { weekday: language === "en" ? "short" : "narrow", timeZone: "UTC" }),
      date: new Intl.DateTimeFormat(language, { dateStyle: "medium", timeZone: "UTC" }),
    }
    formatters.set(language, formats)
  }
  if (schedule.kind === "once") {
    // A planned date is a calendar day, independent of the device's timezone.
    const date = Date.parse(`${schedule.date}T00:00:00Z`)
    return t("schedule.recurrence.once", { date: Number.isFinite(date) ? formats.date.format(date) : schedule.date, time })
  }

  // Jan 1, 2023 was Sunday, matching the stored 0–6 numbering.
  const days = [...schedule.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
    .map((day) => formats.weekday.format(Date.UTC(2023, 0, 1 + day)))
    .join(language === "en" ? ", " : "、")
  return t("schedule.recurrence.weekly", { days, time })
}
