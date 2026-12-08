import { describe, expect, it } from "vitest"
import { analyzeChatSchedule, parseChatScheduleIntent, parseScheduleDraft } from "@/lib/chat-schedule-intent"

const timeZone = "Asia/Shanghai"
const now = Date.parse("2026-12-01T16:30:00Z")

describe("AC-SCHED-032/034 shared chat scheduling intent", () => {
  it("opens a preview for the complete screenshot request in Home and an existing session", () => {
    const prompt = "使用现有技能，做个新闻速览/日报发送到我钉钉的TechNews早知道这个群"
    const text = `每个工作日早上9点，${prompt}`
    const schedule = { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00", timeZone }

    expect(analyzeChatSchedule(text, timeZone, now)).toEqual({ kind: "explicit", draft: { ok: true, prompt, schedule } })
    expect(parseChatScheduleIntent(text, timeZone, now)).toEqual({ prompt, schedule, openOnSend: true })
  })

  it.each([
    "每个工作日早上9点，我会使用现有技能做新闻速览",
    "每个工作日早上9点，使用现有技能，做个新闻速览可以吗？",
    "「每个工作日早上9点，使用现有技能，做个新闻速览」",
    "创建定时任务：每天9点发送日报。只是示例。",
    "创建定时任务：每天9点发送日报。先别创建。",
    "每个工作日早上9点，使用 launchd，运行备份脚本",
    "每个工作日早上9点，运行备份脚本，用 launchd 调度",
  ])("keeps %s in ordinary chat in both composers", (text) => {
    expect(analyzeChatSchedule(text, timeZone, now)).toEqual({ kind: "chat" })
    expect(parseChatScheduleIntent(text, timeZone, now)).toBeNull()
  })

  it("offers a managed preview when the named scheduler is the subject of the task", () => {
    const text = "每个工作日早上9点，使用现有技能，检查 launchd 日志并整理日报"

    expect(analyzeChatSchedule(text, timeZone, now)).toMatchObject({ kind: "explicit", draft: { ok: true } })
    expect(parseChatScheduleIntent(text, timeZone, now)).toMatchObject({ openOnSend: true })
  })
})

describe("AC-SCHED-037 distinguish scheduler directives, links and oversized plans", () => {
  it.each([
    "创建定时任务：每天9点使用 `launchd` 运行备份脚本",
    "创建定时任务：每天9点使用「launchd」运行备份脚本",
    "创建定时任务：每天9点使用「schtasks.exe」运行备份脚本",
    "创建定时任务：每天9点使用 systemd timer 运行备份脚本",
    "创建定时任务：每天9点使用 `systemd` timer 运行备份脚本",
    "Create a scheduled task: every day at 9 AM, use `systemd-run` to run the backup",
    "创建定时任务：每天9点 `schtasks /Create /SC DAILY`",
    "创建定时任务：每天9点 launchctl bootstrap gui/501 backup.plist",
    "创建定时任务：每天9点 crontab -e",
    "创建定时任务：每天9点 systemd-run --on-calendar=daily backup",
  ])("sends an explicit system scheduler choice to chat: %s", (text) => {
    expect(analyzeChatSchedule(text, timeZone, now)).toEqual({ kind: "chat" })
    expect(parseChatScheduleIntent(text, timeZone, now)).toBeNull()
  })

  it.each([
    "每天早上9点，使用现有技能，检查 `launchd` 日志并整理日报",
    "创建定时任务：每天9点转述「请用 `launchd` 调度」的说明",
    "创建定时任务：每天9点转述「请用 `launchd`」的说明",
    "创建定时任务：每天9点整理 `schtasks /Create /SC DAILY` 命令的使用说明",
    "创建定时任务：每天9点执行 crontab -l 并整理现有任务",
  ])("previews a task that mentions the scheduler as content: %s", (text) => {
    expect(analyzeChatSchedule(text, timeZone, now)).toMatchObject({ kind: "explicit", draft: { ok: true } })
    expect(parseChatScheduleIntent(text, timeZone, now)).toMatchObject({ openOnSend: true })
  })

  it.each([
    "https://example.test/feed?channel=local&count=2",
    "http://[::1]/feed?channel=local&count=2",
    "https://example.test/feed(daily);local,new?channel=local",
    "[订阅地址](https://example.test/feed?channel=local&count=2)",
    "[订阅地址](https://example.test/feed(daily)?channel=local)",
    "[订阅地址](https://example.test/feed?)",
    "<https://example.test/feed?channel=local&count=2>",
  ])("preserves %s in a preview without reading its query as a question", (link) => {
    const prompt = `使用现有技能，检查 ${link} 并整理日报`
    const text = `每天早上9点，${prompt}`
    const schedule = { kind: "daily", time: "09:00", timeZone }

    expect(analyzeChatSchedule(text, timeZone, now)).toEqual({ kind: "explicit", draft: { ok: true, prompt, schedule } })
    expect(parseChatScheduleIntent(text, timeZone, now)).toEqual({ prompt, schedule, openOnSend: true })
  })

  it.each([
    "每天早上9点，使用现有技能，检查 https://example.test/feed?channel=local，可以吗？",
    "Create a scheduled task: every day at 9 AM, check [this feed](https://example.test/feed?channel=local)?",
    "Create a scheduled task: every day at 9 AM, check https://example.test/feed?",
  ])("retains a real question outside the URL: %s", (text) => {
    expect(analyzeChatSchedule(text, timeZone, now)).toEqual({ kind: "chat" })
    expect(parseChatScheduleIntent(text, timeZone, now)).toBeNull()
  })

  it("blocks an oversized clear recurring assignment with the length error", () => {
    const text = `每个工作日早上9点，使用现有技能制作日报并发送到测试群，${"数据".repeat(16_000)}`

    expect(analyzeChatSchedule(text, timeZone, now)).toEqual({
      kind: "explicit", draft: { ok: false, reason: "tooLong" },
    })
    expect(analyzeChatSchedule(`「${text}」`, timeZone, now)).toEqual({ kind: "chat" })
  })
})

describe("AC-SCHED-029 Home scheduling intent", () => {
  it.each([
    ["创建定时任务：明天9点发送日报", "explicit"],
    ["请帮我创建一个定时任务：每天发送日报", "explicit"],
    ["创建定时任务：每天9点发送日报。时区用北京时间。", "explicit"],
    ["每天9点发送日报", "suggestion"],
    ["每天早上8点提醒我喝水", "explicit"],
    ["创建定时任务：每天9点提醒我问客户「交付了吗？」", "explicit"],
    ["Create a scheduled task: every day at 9 AM, remind me to ask 'Is it ready?'", "explicit"],
    ["创建定时任务：每天9点发送日报，可以吗？", "chat"],
    ["每天9点提醒我喝水这句话怎么写？", "chat"],
    ["每天提醒我的闹钟怎么修", "chat"],
    ["每天不要提醒我喝水", "chat"],
    ["每天8点提醒我喝水。只做个示例，别真的创建。", "chat"],
    ["创建定时任务：每天9点发送日报。只是示例。", "chat"],
    ["创建定时任务：每天9点发送日报。先别创建。", "chat"],
    ["Create a scheduled task: every day at 9 AM, send the report. This is only an example.", "chat"],
    ["“创建定时任务：每天9点发送日报”", "chat"],
    ["别创建定时任务：每天9点发送日报", "chat"],
  ])("classifies %s as %s", (input, kind) => {
    expect(analyzeChatSchedule(input, timeZone, now)).toMatchObject({ kind })
  })

  it("retains the scheduling intent when the time cannot be resolved", () => {
    expect(analyzeChatSchedule("创建定时任务：每天发送日报", timeZone, now)).toMatchObject({
      kind: "explicit", draft: { ok: false, reason: "time" },
    })
  })

  it.each([
    ["每天提醒我喝水", "time"],
    ["每天早上提醒我喝水", "time"],
    ["每天8点左右提醒我喝水", "time"],
    ["提醒我每天喝水", "time"],
    ["Remind me to drink water every day", "time"],
    ["每天9点和17点提醒我喝水", "multipleTimes"],
    ["每天早上9点、晚上7点提醒我喝水", "multipleTimes"],
    ["Every day at 9 AM and 5 PM, remind me to drink water", "multipleTimes"],
    ["每天9点提醒我喝水（北京时间）", "timeZone"],
    ["Every day at 9 AM UTC, remind me to drink water", "timeZone"],
  ])("AC-SCHED-029: keeps the clear but incomplete reminder in scheduling for %s", (input, reason) => {
    expect(analyzeChatSchedule(input, timeZone, now)).toEqual({ kind: "explicit", draft: { ok: false, reason } })
  })
})

describe("parseChatScheduleIntent", () => {
  it.each([
    ["每个工作日9点点，使用现有技能制作日报并发送到测试群", "使用现有技能制作日报并发送到测试群"],
    ["每个工作日9点，使用现有技能制作日报并发送到测试群", "使用现有技能制作日报并发送到测试群"],
    ["每个工作日9点点名签到", "点名签到"],
    ["每个工作日9点，点名签到", "点名签到"],
  ])("AC-SCHED-026: opens the draft for an explicit request containing %s", (input, prompt) => {
    expect(parseChatScheduleIntent(`创建定时任务：${input}`, timeZone, now)).toEqual({
      prompt, schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00", timeZone }, openOnSend: true,
    })
  })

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

describe("parseScheduleDraft", () => {
  it.each([
    ["创建定时任务：每个工作日9点点，使用现有技能制作日报并发送到测试群", "使用现有技能制作日报并发送到测试群", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点，使用现有技能制作日报并发送到测试群", "使用现有技能制作日报并发送到测试群", "09:00", [1, 2, 3, 4, 5]],
    ["提醒我喝水，每周五早上8点", "提醒我喝水", "08:00", [5]],
    ["创建定时任务：提醒我喝水，每周五早上8点", "提醒我喝水", "08:00", [5]],
    ["每个工作日9点，统计法定节假日的访客人数", "统计法定节假日的访客人数", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点生成包含北京时间的日报", "生成包含北京时间的日报", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点生成包含纽约时间的日报", "生成包含纽约时间的日报", "09:00", [1, 2, 3, 4, 5]],
    ["Weekdays at 09:00, convert timestamps from EST to UTC", "convert timestamps from EST to UTC", "09:00", [1, 2, 3, 4, 5]],
    ["Weekdays at 09:00, include New York time in the report", "include New York time in the report", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点，查询『法定节假日除外』的适用范围", "查询『法定节假日除外』的适用范围", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点提醒我向同事复述「交付了吗？明天8点签字」", "提醒我向同事复述「交付了吗？明天8点签字」", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点朗读「先喝水，17点查邮箱」", "朗读「先喝水，17点查邮箱」", "09:00", [1, 2, 3, 4, 5]],
    ["每个工作日9点，检查试跑结果", "检查试跑结果", "09:00", [1, 2, 3, 4, 5]],
  ])("AC-SCHED-027: previews the full instruction and schedule for %s", (input, prompt, time, days) => {
    expect(parseScheduleDraft(input, timeZone, now)).toEqual({
      ok: true, prompt, schedule: { kind: "weekly", days, time, timeZone },
    })
  })

  it.each([
    ["每天整理日报", "time"],
    ["提醒我每天喝水", "time"],
    ["每天9点", "instruction"],
    ["每天9点和17点整理日报", "multipleTimes"],
    ["每天9点提醒我开会，下午5点提醒我写纪要", "multipleTimes"],
    ["每天9点发送日报，17点半", "multipleTimes"],
    ["创建定时任务：每天9点发送日报。时区用北京时间。", "timeZone"],
    ["创建定时任务：每天9点提醒我喝水（北京时间）", "timeZone"],
    ["创建定时任务：每天9点提醒我喝水（纽约时间）", "timeZone"],
    ["创建定时任务：每天9点提醒我喝水，按纽约时间", "timeZone"],
    ["创建定时任务：每天9点提醒我喝水 按纽约时间", "timeZone"],
    ["创建定时任务：每天9点提醒我喝水，America/New_York", "timeZone"],
    ["Create a scheduled task: every day at 9 AM, send reports, in UTC", "timeZone"],
    ["Create a scheduled task: every day at 9 AM, send reports (New York time)", "timeZone"],
    ["Create a scheduled task: every day at 9 AM, send reports in UTC", "timeZone"],
    ["创建定时任务：每个工作日9点提醒我喝水（法定节假日除外）", "holiday"],
    ["Create a scheduled task: every day at 9 AM, send reports (except on public holidays)", "holiday"],
    ["Create a scheduled task: every day at 9 AM, send reports except on public holidays", "holiday"],
    ["创建定时任务：每个工作日9点提醒我喝水法定节假日除外", "holiday"],
    ["创建定时任务：每天9点发送日报。现在先试跑一次。", "trial"],
    ["创建定时任务：每个工作日9点发送日报，法定节假日除外。", "holiday"],
  ])("AC-SCHED-027: identifies what must be resolved for %s", (input, reason) => {
    expect(parseScheduleDraft(input, timeZone, now)).toEqual({ ok: false, reason })
  })
})
