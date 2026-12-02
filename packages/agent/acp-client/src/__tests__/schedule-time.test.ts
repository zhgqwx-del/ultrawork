import { describe, expect, test } from "bun:test"
import { nextScheduleTime, occurrencesDue, scheduleStartDeadline, type Schedule } from "../scheduling/schedule-time"

const timestamp = Date.parse

describe("schedule time", () => {
  test("AC-SCHED-006: skips a missing spring time for daily and weekly plans", () => {
    const plan = { timeZone: "America/Los_Angeles", time: "02:30" }
    const before = timestamp("2026-03-08T09:00:00Z")
    expect(nextScheduleTime({ ...plan, kind: "daily" }, before))
      .toBe(timestamp("2026-03-09T09:30:00Z"))
    expect(nextScheduleTime({ ...plan, kind: "weekly", days: [0] }, before))
      .toBe(timestamp("2026-03-15T09:30:00Z"))
    expect(() => nextScheduleTime({ ...plan, kind: "once", date: "2026-03-08" }, before))
      .toThrow(/does not exist/)
  })

  test("AC-SCHED-006: a fall overlap chooses only the earlier occurrence", () => {
    const plan: Schedule = { kind: "daily", time: "01:30", timeZone: "America/Los_Angeles" }
    const earlier = timestamp("2026-11-01T08:30:00Z")
    expect(nextScheduleTime(plan, timestamp("2026-11-01T08:00:00Z"))).toBe(earlier)
    expect(nextScheduleTime({ ...plan, kind: "once", date: "2026-11-01" }, earlier)).toBeNull()
    expect(nextScheduleTime(plan, earlier)).toBe(timestamp("2026-11-02T09:30:00Z"))
  })

  test("AC-SCHED-003/007: selects only the latest missed time and advances to the next", () => {
    const plan: Schedule = { kind: "daily", time: "09:00", timeZone: "Asia/Kathmandu" }
    const first = timestamp("2026-12-01T03:15:00Z")
    const latest = timestamp("2026-12-04T03:15:00Z")
    expect(occurrencesDue(plan, first, latest + 4 * 60_000)).toEqual({
      latest, next: timestamp("2026-12-05T03:15:00Z"),
      missed: { first, last: timestamp("2026-12-03T03:15:00Z") },
    })
    expect(occurrencesDue(plan, first, first - 1)).toBeNull()
    expect(occurrencesDue(plan, first, first)).toEqual({
      latest: first, next: timestamp("2026-12-02T03:15:00Z"), missed: null,
    })
  })

  test("AC-SCHED-003/008: keeps the absolute once/repeating windows and the queue limit independent", () => {
    const at = timestamp("2026-12-01T03:15:00Z")
    const minute = 60_000
    expect(scheduleStartDeadline("once", at, at + minute)).toBe(at + 2 * minute)
    expect(scheduleStartDeadline("daily", at, at)).toBe(at + 15 * minute)
    expect(scheduleStartDeadline("weekly", at, at + 29 * minute)).toBe(at + 30 * minute)
    expect(scheduleStartDeadline("manual", at, at + minute)).toBe(at + 16 * minute)
  })

  test("AC-SCHED-001/006: rejects invalid dates, times, zones and weekly days", () => {
    const plan = { kind: "once" as const, date: "2026-12-01", time: "09:30", timeZone: "Asia/Shanghai" }
    const now = timestamp("2026-11-30T00:00:00Z")
    expect(nextScheduleTime(plan, now)).toBe(timestamp("2026-12-01T01:30:00Z"))
    expect(() => nextScheduleTime({ ...plan, date: "2026-02-31" }, now)).toThrow()
    expect(() => nextScheduleTime({ ...plan, time: "24:00" }, now)).toThrow()
    expect(() => nextScheduleTime({ ...plan, timeZone: "Invalid/Zone" }, now)).toThrow()
    expect(() => nextScheduleTime({ ...plan, timeZone: "+01:00" }, now)).toThrow()
    expect(() => nextScheduleTime({ ...plan, kind: "weekly", days: [] }, now)).toThrow()
    expect(() => nextScheduleTime({ ...plan, kind: "weekly", days: [0.5, 7] }, now)).toThrow()
  })
})
