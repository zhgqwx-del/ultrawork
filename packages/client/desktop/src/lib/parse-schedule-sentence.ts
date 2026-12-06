import type { Schedule } from "./scheduling-client"

type Frequency = { kind: "daily" } | { kind: "weekly"; days: number[] } | { kind: "once"; date: string }
type ScheduleSentence = { prompt: string; schedule: Schedule }
export type ScheduleSentenceResult = ({ ok: true } & ScheduleSentence) | {
  ok: false
  reason: "pattern" | "time" | "instruction" | "multipleTimes" | "timeZone"
}

const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const chineseWeekdays = "日一二三四五六"
const weekdayPattern = weekdayNames.join("|")
const englishWeek = new RegExp(`^every\\s+((?:${weekdayPattern})(?:\\s*(?:,\\s*(?:and\\s+)?|\\band\\s+)(?:${weekdayPattern}))*)\\b`, "i")
const chineseWeek = /^每(?:周|週|星期)\s*([日天一二三四五六](?:\s*[、,，和及与與]\s*(?:(?:周|週|星期)\s*)?[日天一二三四五六])*)/
const workweek = /^(?:每(?:个|個)?)?工作日|^(?:every\s+weekdays?|weekdays)\b/i
const daily = /^(?:每天|每日)|^(?:every\s+day|daily)\b/i
const relativeDate = /^(?:今天|今日|明天|明日|后天|後天|today\b|tomorrow\b)/i
const explicitDate = /^(?:on\s+)?(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?!\d)|^(\d{4})年(\d{1,2})月(\d{1,2})日/i
const dateOffsets: Record<string, number> = { 今天: 0, 今日: 0, today: 0, 明天: 1, 明日: 1, tomorrow: 1, 后天: 2, 後天: 2 }
const clockSeparator = /^\s*(?:[,，]\s*)?(?:at\s+)?/i
const hourNumber = "(?:[0-9]{1,2}|[零〇一二两兩三四五六七八九十]{1,3})"
const chinesePeriod = "(?:(?<period>凌晨|早上|上午|中午|下午|晚上)\\s*)?"
const colonClock = new RegExp(`^${chinesePeriod}(?<hour>${hourNumber}):(?<minute>[0-9]{2})(?:\\s*(?<meridiem>[ap]\\.?m\\.?)(?![a-z]))?(?![0-9a-z])`, "i")
// Consume a repeated unit only before punctuation. In 9点点名 the second 点 starts the instruction.
const chineseClock = new RegExp(`^${chinesePeriod}(?<hour>${hourNumber})\\s*(?<unit>[点點时時])(?:\\k<unit>(?=\\s*[,，、:：;；.。])|\\s*(?<half>半)|\\s*(?<minute>${hourNumber})\\s*分)?`)
const englishClock = /^(?<hour>[0-9]{1,2})\s*(?<meridiem>[ap]\.?m\.?)(?![a-z0-9])/i
const promptSeparator = /^[\s,，、:：;；.。]+/
const clockConjunction = /^(?:[-–—~～到至和或]|(?:and|or|to|until)\b)\s*/i
const clauseSeparator = /[;；。!！?？,，]|\s+(?:and|or|then)\s+|同时|同時|然后|然後|以及|另外/i
const unsupportedClockSuffix = /^(?:左右|以后|以後|之后|之後|之前)/
const zoneReference = String.raw`(?:北京时间|北京時間|纽约时间|紐約時間|(?:Beijing|New\s+York)\s+time|[a-z_]+(?:/[a-z0-9_+-]+)+|[+-]\d{2}:\d{2}|(?:UTC|GMT)(?:[+-]\d{1,2}(?::\d{2})?)?|PST|PDT|EST|EDT|CST|CDT|MST|MDT|CET|CEST|JST|KST|SGT|HKT)`
const timeZoneSuffix = new RegExp(`^${zoneReference}(?![a-z0-9_/])`, "i")
const exactTimeZone = new RegExp(`^${zoneReference}$`, "i")
const frequencyPrefixes = [daily, workweek, chineseWeek, englishWeek, relativeDate, explicitDate]
const dayMilliseconds = 86_400_000

const periodRanges: Record<string, readonly [number, number]> = {
  凌晨: [0, 5], 早上: [1, 11], 上午: [1, 11], 中午: [11, 13], 下午: [12, 19], 晚上: [18, 23],
}

function calendarDate(year: string, month: string, day: string): string | null {
  const date = `${year.padStart(4, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`
  const instant = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === date ? date : null
}

function localDate(formatter: Intl.DateTimeFormat, now: number, offset: number): string | null {
  if (!Number.isFinite(new Date(now).getTime())) return null
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]))
  const date = calendarDate(parts.year, parts.month, parts.day)
  if (!date) return null
  const shifted = new Date(Date.parse(`${date}T00:00:00Z`) + offset * dayMilliseconds).toISOString().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(shifted) ? shifted : null
}

function readFrequency(text: string, formatter: Intl.DateTimeFormat, now: number): { frequency: Frequency; length: number } | null {
  const common = daily.exec(text)
  if (common) return { frequency: { kind: "daily" }, length: common[0].length }

  const weekdays = workweek.exec(text)
  if (weekdays) return { frequency: { kind: "weekly", days: [1, 2, 3, 4, 5] }, length: weekdays[0].length }

  const chinese = chineseWeek.exec(text)
  if (chinese) {
    const days = (chinese[1].match(/[日天一二三四五六]/g) ?? [])
      .map((day) => chineseWeekdays.indexOf(day === "天" ? "日" : day))
    return { frequency: { kind: "weekly", days: [...new Set(days)].sort((a, b) => a - b) }, length: chinese[0].length }
  }
  const english = englishWeek.exec(text)
  if (english) {
    const names = english[1].toLowerCase()
    const days = weekdayNames.flatMap((name, day) => names.includes(name.toLowerCase()) ? [day] : [])
    return { frequency: { kind: "weekly", days }, length: english[0].length }
  }

  const relative = relativeDate.exec(text)
  if (relative) {
    const date = localDate(formatter, now, dateOffsets[relative[0].toLowerCase()])
    return date ? { frequency: { kind: "once", date }, length: relative[0].length } : null
  }

  const absolute = explicitDate.exec(text)
  if (!absolute) return null
  const date = calendarDate(absolute[1] ?? absolute[5], absolute[3] ?? absolute[6], absolute[4] ?? absolute[7])
  return date ? { frequency: { kind: "once", date }, length: absolute[0].length } : null
}

function clockNumber(text: string): number {
  if (/^[0-9]+$/.test(text)) return Number(text)
  const digits = "零一二三四五六七八九"
  const normalized = text.replace(/〇/g, "零").replace(/[两兩]/g, "二")
  const [tens, units, extra] = normalized.split("十")
  if (units === undefined) return tens.length === 1 && digits.includes(tens) ? digits.indexOf(tens) : NaN
  if (extra !== undefined || (tens && !"一二三四五六七八九".includes(tens)) || tens.length > 1 || units.length > 1) return NaN
  return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0)
}

function clockAtStart(text: string): RegExpExecArray | null {
  return colonClock.exec(text) ?? chineseClock.exec(text) ?? englishClock.exec(text)
}

function scheduleSyntax(text: string): string {
  return text.replace(/[０-９：]/g, (char) => char.normalize("NFKC"))
}

/** Ignore quoted content when interpreting intent, timing and qualifiers. Keep the original instruction for saving. */
export function withoutQuotedText(text: string): string {
  return text.replace(/「[^「」]*」|『[^『』]*』|“[^“”]*”|‘[^‘’]*’|"[^"\n]*"|`[^`]*`/g, " ")
    .replace(/(^|[\s(:,])'[^'\n]*'(?![a-z0-9])/gi, "$1 ")
}

export function isTimeZoneReference(text: string): boolean {
  return exactTimeZone.test(text)
}

/** Locate the instruction even when its time is incomplete. Use for intent only, never as a saved plan. */
export function instructionAfterSchedulePrefix(text: string): string | undefined {
  const syntax = scheduleSyntax(text.trimStart())
  const frequency = frequencyPrefixes.map((pattern) => pattern.exec(syntax)).find((match) => match !== null)
  if (!frequency) return undefined
  let remainder = syntax.slice(frequency[0].length).replace(clockSeparator, "")
  let clock = clockAtStart(remainder)
  if (!clock) return remainder.replace(/^(?:凌晨|早上|上午|中午|下午|晚上)\s*/, "")

  while (clock) {
    remainder = remainder.slice(clock[0].length).replace(promptSeparator, "")
    const next = remainder.replace(clockConjunction, "")
    clock = clockAtStart(next)
    if (clock) remainder = next
  }
  return remainder.replace(timeZoneSuffix, "").replace(unsupportedClockSuffix, "").replace(promptSeparator, "")
}

function clockTime({ hour, minute, half, period, meridiem }: Record<string, string | undefined>): string | null {
  if (!hour || (period && meridiem)) return null
  let hours = clockNumber(hour)
  const minutes = half ? 30 : minute ? clockNumber(minute) : 0
  if (!(hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59)) return null

  if (meridiem) {
    if (hours < 1 || hours > 12) return null
    hours = hours % 12 + (meridiem[0].toLowerCase() === "p" ? 12 : 0)
  } else if (period) {
    if (period === "中午" && hours === 1) hours = 13
    if ((period === "下午" || period === "晚上") && hours >= 1 && hours < 12) hours += 12
    const [start, end] = periodRanges[period]
    if (hours < start || hours > end) return null
  }

  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`
}

/** Interpret a single schedule before an instruction. */
export function readScheduleSentence(input: string, timeZone: string, now = Date.now()): ScheduleSentenceResult {
  if (!timeZone || /^[+-]/.test(timeZone)) return { ok: false, reason: "timeZone" }
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
  } catch {
    return { ok: false, reason: "timeZone" }
  }

  const sentence = input.trimStart()
  // These substitutions preserve lengths so the model instruction can retain the original text.
  const syntax = scheduleSyntax(sentence)
  const head = readFrequency(syntax, formatter, now)
  if (!head) return { ok: false, reason: "pattern" }
  const suffix = syntax.slice(head.length)
  const separator = clockSeparator.exec(suffix)![0]
  const clock = clockAtStart(suffix.slice(separator.length))
  const time = clock?.groups ? clockTime(clock.groups) : null
  if (!clock || !time) return { ok: false, reason: "time" }

  const promptStart = head.length + separator.length + clock[0].length
  const remainder = syntax.slice(promptStart)
  const delimiter = promptSeparator.exec(remainder)?.[0] ?? ""
  const promptSyntax = remainder.slice(delimiter.length)
  if (!promptSyntax.trim()) return { ok: false, reason: "instruction" }
  if (timeZoneSuffix.test(promptSyntax)) return { ok: false, reason: "timeZone" }
  if (/^[.:]?[0-9]/.test(remainder) || unsupportedClockSuffix.test(promptSyntax)) return { ok: false, reason: "time" }
  const afterConjunction = promptSyntax.replace(clockConjunction, "")
  if (clockAtStart(afterConjunction) || (afterConjunction !== promptSyntax && /^[0-9]/.test(afterConjunction))) {
    return { ok: false, reason: "multipleTimes" }
  }
  if (withoutQuotedText(promptSyntax).split(clauseSeparator).some((clause) => {
    const trimmed = clause.trimStart()
    const next = readFrequency(trimmed, formatter, now)
    return next && clockAtStart(trimmed.slice(next.length).replace(clockSeparator, ""))
  })) return { ok: false, reason: "multipleTimes" }

  return { ok: true, prompt: sentence.slice(promptStart + delimiter.length), schedule: { ...head.frequency, time, timeZone } }
}

export function parseScheduleSentence(input: string, timeZone: string, now?: number): ScheduleSentence | null {
  const result = readScheduleSentence(input, timeZone, now)
  return result.ok ? { prompt: result.prompt, schedule: result.schedule } : null
}
