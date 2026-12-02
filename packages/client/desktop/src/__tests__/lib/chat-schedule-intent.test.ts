import { describe, expect, it } from "vitest"
import { parseChatScheduleIntent } from "@/lib/chat-schedule-intent"

const timeZone = "Asia/Shanghai"
const now = Date.parse("2026-12-01T16:30:00Z")

describe("parseChatScheduleIntent", () => {
  it.each([
    ["每天早上8点提醒我喝水", "提醒我喝水"],
    ["请每天早上8点提醒我喝水", "提醒我喝水"],
    ["請提醒我每天早上八點喝水", "提醒我喝水"],
    ["每天 ０８：００ 提醒我做 ３ 次伸展。", "提醒我做 ３ 次伸展。"],
    ["每天早上8点提醒我不要喝咖啡", "提醒我不要喝咖啡"],
    ["提醒我每天早上8点不要喝咖啡", "提醒我不要喝咖啡"],
    ["提醒我喝水，每天早上8点", "提醒我喝水"],
    ["Every day at 8 AM, remind me to drink water", "remind me to drink water"],
    ["Remind me every day at 8 AM to drink water", "Remind me to drink water"],
    ["Please remind me to drink water every day at 8 AM", "remind me to drink water"],
    ["Please, remind me to drink water every day at 8 AM", "remind me to drink water"],
  ])("opens a schedule draft for the clear reminder %s", (text, prompt) => {
    expect(parseChatScheduleIntent(text, timeZone, now)).toEqual({
      prompt,
      schedule: { kind: "daily", time: "08:00", timeZone },
      openOnSend: true,
    })
  })

  it.each([
    ["帮我创建一个定时任务：每周五17:30整理周报", "整理周报"],
    ["請幫我新增一個定時任務：每週五17:30整理週報", "整理週報"],
    ["Create a scheduled task: every Friday at 5:30 PM, summarize the week", "summarize the week"],
  ])("opens a draft for an expressly requested schedule %s", (text, prompt) => {
    expect(parseChatScheduleIntent(text, timeZone, now)).toEqual({
      prompt,
      schedule: { kind: "weekly", days: [5], time: "17:30", timeZone },
      openOnSend: true,
    })
  })

  it.each([
    ["每周五17:30整理周报", "整理周报"],
    ["每週五17:30補上報表", "補上報表"],
    ["Every Friday at 17:30, summarize the week", "summarize the week"],
  ])("offers an explicit scheduling action without diverting Send for %s", (text, prompt) => {
    expect(parseChatScheduleIntent(text, timeZone, now)).toEqual({
      prompt,
      schedule: { kind: "weekly", days: [5], time: "17:30", timeZone },
      openOnSend: false,
    })
  })

  it("uses the same time zone for a date in a reminder-first instruction", () => {
    const text = "提醒我明天上午9点參加會議"
    expect(parseChatScheduleIntent(text, timeZone, now)).toEqual({
      prompt: "提醒我參加會議",
      schedule: { kind: "once", date: "2026-12-03", time: "09:00", timeZone },
      openOnSend: true,
    })
  })

  it.each([
    "每天早上8点起床对健康好吗？",
    "每天早上8点我起床",
    "每天8点提醒我喝水可以吗",
    "每天8点提醒我喝水是什么意思",
    "每天8点提醒我喝水这句话用英语怎么说",
    "每天8点提醒我的闹钟怎么修",
    "每天8点提醒我喝水怎么样",
    "「每天早上8点提醒我喝水」",
    "引用：每天早上8点提醒我喝水",
    "```text\n每天早上8点提醒我喝水\n```",
    "每天早上8点『提醒我喝水』",
    "请不要每天早上8点提醒我喝水",
    "每天早上8点别提醒我喝水",
    "每天早上8点提醒我",
    "每天到时候提醒我喝水",
    "每天8点左右提醒我喝水",
    "每天8点到10点提醒我喝水",
    "每天8点提醒我喝水，明天上午9点提醒我开会",
    "每天8点提醒我喝水，晚上8点提醒我睡觉",
    "每天8点提醒我喝水、晚上8点提醒我睡觉",
    "Every day at 8 AM, I drink water",
    "Every day at 8 AM, do not remind me to drink water",
    "Remind me to drink water when convenient",
    "Create a scheduled task: every Friday, summarize the week",
    "How do I create a scheduled task every day at 8 AM?",
  ])("keeps ordinary or ambiguous input in chat for %s", (text) => {
    expect(parseChatScheduleIntent(text, timeZone, now)).toBeNull()
  })
})
