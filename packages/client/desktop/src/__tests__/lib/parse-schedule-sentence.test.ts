import { describe, expect, it } from "vitest"
import { parseScheduleSentence } from "@/lib/parse-schedule-sentence"

const timeZone = "America/Los_Angeles"
const now = Date.parse("2026-12-02T02:30:00Z")

describe("parseScheduleSentence", () => {
  it.each([
    ["每个工作日9点点，使用现有技能制作日报并发送到测试群", "使用现有技能制作日报并发送到测试群"],
    ["每个工作日9点，使用现有技能制作日报并发送到测试群", "使用现有技能制作日报并发送到测试群"],
    ["每個工作日９點點，使用現有技能製作日報並傳送到測試群", "使用現有技能製作日報並傳送到測試群"],
    ["每个工作日9点点名签到", "点名签到"],
    ["每个工作日9点，点名签到", "点名签到"],
  ])("AC-SCHED-026: separates the workday clock from the instruction in %s", (input, prompt) => {
    const zone = "Asia/Shanghai"
    expect(parseScheduleSentence(input, zone, now)).toEqual({
      prompt, schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00", timeZone: zone },
    })
  })

  it.each([
    ["每天早上8点提醒我喝水", "08:00", "提醒我喝水"],
    ["每天早上八點提醒我喝水", "08:00", "提醒我喝水"],
    ["每日下午三點半，檢查 ３ 份報告，並寫上備註。", "15:30", "檢查 ３ 份報告，並寫上備註。"],
    ["每天 ０８：０５ 提醒我", "08:05", "提醒我"],
    ["每天早上8点到公司签到", "08:00", "到公司签到"],
    ["Every day at 8 AM, remind me to drink water", "08:00", "remind me to drink water"],
    ["Daily at 12 AM, record the result", "00:00", "record the result"],
    ["Every day at 8:00. Remind me", "08:00", "Remind me"],
    ["Every day at 12:30 PM: remind me; then record it", "12:30", "remind me; then record it"],
  ])("reads the clock and keeps the instruction from %s", (input, time, prompt) => {
    expect(parseScheduleSentence(input, timeZone, now)).toEqual({ prompt, schedule: { kind: "daily", time, timeZone } })
  })

  it.each([
    ["每周一、周五 17:30 整理日报", [1, 5], "17:30", "整理日报"],
    ["每週日和週三下午六點，寫週報", [0, 3], "18:00", "寫週報"],
    ["每个工作日上午九点三十分 检查日程", [1, 2, 3, 4, 5], "09:30", "检查日程"],
    ["Every Monday at 17:30, summarize", [1], "17:30", "summarize"],
    ["Every Monday and Friday at 5:30 PM, summarize", [1, 5], "17:30", "summarize"],
    ["Weekdays at 09:30, check the calendar", [1, 2, 3, 4, 5], "09:30", "check the calendar"],
  ])("fills a weekly schedule from %s", (input, days, time, prompt) => {
    expect(parseScheduleSentence(input, timeZone, now)).toEqual({ prompt, schedule: { kind: "weekly", days, time, timeZone } })
  })

  it.each([
    ["明天上午9点提醒我开会", "2026-12-02", "09:00", "提醒我开会"],
    ["Today at 19:30, remind me to leave", "2026-12-01", "19:30", "remind me to leave"],
    ["Tomorrow at 09:00, remind me to join", "2026-12-02", "09:00", "remind me to join"],
    ["On 2028-02-29 at 1:05 PM, write the report", "2028-02-29", "13:05", "write the report"],
    ["2027年1月3日早上8点提醒我", "2027-01-03", "08:00", "提醒我"],
  ])("fills the date in the schedule's time zone from %s", (input, date, time, prompt) => {
    expect(parseScheduleSentence(input, timeZone, now)).toEqual({ prompt, schedule: { kind: "once", date, time, timeZone } })
  })

  it("uses the scheduled zone across a month or year boundary", () => {
    const duringNewYear = Date.parse("2027-01-01T01:00:00Z")
    expect(parseScheduleSentence("Tomorrow at 09:00, check the inbox", timeZone, duringNewYear)?.schedule)
      .toMatchObject({ date: "2027-01-01" })
    expect(parseScheduleSentence("Tomorrow at 09:00, check the inbox", "Asia/Shanghai", duringNewYear)?.schedule)
      .toMatchObject({ date: "2027-01-02" })
  })

  it.each([
    "每天提醒我喝水",
    "每天8点半",
    "每天08:61整理报告",
    "每天08:01:45整理报告",
    "每天上午18点整理报告",
    "每天25点整理报告",
    "每周一到周五 8:00 提醒我",
    "每天08:00–09:00 提醒我",
    "每天8点到10点提醒我",
    "每天8点到9提醒我",
    "每天8点、下午6点提醒我",
    "每天8点左右提醒我",
    "每天8点提醒我喝水，明天上午9点提醒我开会",
    "Every 30 minutes at 8 AM, check the inbox",
    "Every day at 8, check the inbox",
    "Every day at 8 AM and 5 PM, check the inbox",
    "Every day at 8:00 UTC, check the inbox",
    "Every day at 8:00 America/New_York, check the inbox",
    "Every day at 8 AM, check email; tomorrow at 9 AM, write the report",
    "On 2027-02-29 at 08:00, check the inbox",
    "On 2027-02/18 at 08:00, check the inbox",
  ])("asks for manual entry instead of guessing %s", (input) => {
    expect(parseScheduleSentence(input, timeZone, now)).toBeNull()
  })

  it("rejects invalid zones even with a repeating schedule", () => {
    expect(parseScheduleSentence("每天8点提醒我", "Not/AZone", now)).toBeNull()
    expect(parseScheduleSentence("每天8点提醒我", "+08:00", now)).toBeNull()
  })
})
