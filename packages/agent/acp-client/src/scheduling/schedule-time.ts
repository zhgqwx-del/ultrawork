type ScheduleClock = { time: string; timeZone: string }

export type Schedule = ScheduleClock & (
  | { kind: "once"; date: string }
  | { kind: "daily" }
  // Sunday = 0, Saturday = 6.
  | { kind: "weekly"; days: readonly number[] }
)

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

interface Calendar {
  formatter: Intl.DateTimeFormat
  minutes: number
}

function calendar(schedule: Schedule): Calendar {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) throw new Error("Invalid schedule time")
  if (!schedule.timeZone || /^[+-]/.test(schedule.timeZone)) throw new Error("Select an IANA time zone")
  if (schedule.kind === "weekly" && (!schedule.days.length ||
    schedule.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6))) {
    throw new Error("Select valid weekdays")
  }
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number]
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: schedule.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  })
  return { formatter, minutes: hour * 60 + minute }
}

function localTime(formatter: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]))
  return Date.parse(`${parts.year!.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`)
}

/** Resolve wall-clock minutes to their first UTC occurrence, or skip a clock gap. */
function wallTime(calendar: Calendar, day: number): number | null {
  const wall = day + calendar.minutes * MINUTE
  // Sample the two sides of a possible offset transition. Round-trip each
  // candidate so a gap yields no match and an overlap chooses the earlier UTC.
  const offsets = new Set([-DAY, 0, DAY].map((delta) => {
    const sample = wall + delta
    return localTime(calendar.formatter, sample) - sample
  }))
  let earliest = Infinity
  for (const offset of offsets) {
    const candidate = wall - offset
    if (candidate < earliest && localTime(calendar.formatter, candidate) === wall) earliest = candidate
  }
  return Number.isFinite(earliest) ? earliest : null
}

function normalizeDate(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid schedule date")
  const instant = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== date) {
    throw new Error("Invalid schedule date")
  }
  return instant
}

function findRepeating(
  schedule: Exclude<Schedule, { kind: "once" }>,
  calendar: Calendar,
  reference: number,
  direction: 1 | -1,
): number {
  const day = Math.floor(localTime(calendar.formatter, reference) / DAY) * DAY
  // A weekly slot can skip one week if it falls inside a civil-time gap.
  for (let delta = 0; delta <= 14; delta++) {
    const candidateDay = day + direction * delta * DAY
    if (schedule.kind === "weekly" && !schedule.days.includes(new Date(candidateDay).getUTCDay())) continue
    const candidate = wallTime(calendar, candidateDay)
    if (candidate !== null && (direction === 1 ? candidate > reference : candidate <= reference)) return candidate
  }
  throw new Error("Could not find a repeating schedule time")
}

export function nextScheduleTime(schedule: Schedule, after: number): number | null {
  const clock = calendar(schedule)
  if (schedule.kind !== "once") return findRepeating(schedule, clock, after, 1)
  const instant = wallTime(clock, normalizeDate(schedule.date))
  if (instant === null) throw new Error("This local time does not exist")
  return instant > after ? instant : null
}

/** Only inspect the ends of a gap; outages covering years need no per-day scan. */
export function occurrencesDue(schedule: Schedule, firstDue: number, now: number) {
  if (firstDue > now) return null
  if (schedule.kind === "once") return { latest: firstDue, next: null, missed: null }
  const clock = calendar(schedule)
  const latest = findRepeating(schedule, clock, now, -1)
  return {
    latest,
    next: findRepeating(schedule, clock, now, 1),
    missed: latest > firstDue ? { first: firstDue, last: findRepeating(schedule, clock, latest - 1, -1) } : null,
  }
}

export function scheduleStartDeadline(kind: Schedule["kind"] | "manual", at: number, enqueuedAt: number): number {
  if (kind === "once") return at + 2 * MINUTE
  const queueDeadline = enqueuedAt + 15 * MINUTE
  return kind === "manual" ? queueDeadline : Math.min(queueDeadline, at + 30 * MINUTE)
}
