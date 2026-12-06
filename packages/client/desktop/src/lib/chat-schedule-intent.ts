import { instructionAfterSchedulePrefix, isTimeZoneReference, parseScheduleSentence, readScheduleSentence, withoutQuotedText, type ScheduleSentenceResult } from "./parse-schedule-sentence"
import type { Schedule } from "./scheduling-client"

const politePrefix = /^(?:请|請|麻烦|麻煩|please\b)\s*[,，]?\s*/i
const helperPrefix = /^(?:帮我|幫我|给我|給我|help me\b)\s*/i
const chineseTaskPrefix = /^(?:创建|創建|建立|新建|新增|添加|设[置定]|設[置定]|建)\s*(?:一?[个個项項条條])?\s*(?:定[时時]任[务務]|排程任[务務])\s*[:：,，]?\s*/
const englishTaskPrefix = /^(?:create|add|set up|schedule)\s+(?:(?:a|an)\s+)?(?:new\s+)?(?:(?:scheduled|recurring) task|reminder)\b\s*[:：,，]?\s*/i
const scheduleStart = /^(?:[每工今明后後\d０-９]|(?:every|daily|weekdays?|today|tomorrow|on)\b)/i
const reminderPrefix = /^(提醒我(?!的)|remind me\b)\s*/i
const englishTrailingSchedule = /\s+(?=(?:every|daily|weekdays?|today|tomorrow|on)\b)/i
const chineseTrailingSchedule = /(?:\s*[，,]\s*|\s+)(?=每|工作日|今天|明天|后天|後天|[0-9０-９]{4})/
const chineseAction = /^(?:提醒(?!我的)|整理|汇总|匯總|总结|總結|检查|檢查|生成|发送|發送|同步|备份|備份|记录|記錄|更新|撰写|撰寫|补上|補上|运行|運行|查询|查詢)/
const englishAction = /^(?:remind|summari[sz]e|check|send|write|record|review|prepare|publish|update|clean|sync|run|generate|back up|notify)\b/i
const question = /[?？]|(?:吗|嗎|么|麼|呢|怎么样|怎麼樣|行不行|好不好)[.!。！\s]*$/
const discussion = /(?:是什么意思|是什麼意思|(?:怎么|怎麼)(?:设置|設置|表达|表達|写|寫|说|說|修))/
const quoteStart = /^[“”‘’"'「」『』`>]/
const negation = /^(?:不要|别|別|不必|不用|取消|停止|暂停|暫停|(?:don't|do not|never|cancel|stop|pause)\b)/i
const anotherTimeAtStart = /^(?:[0-9０-９零〇一二两兩三四五六七八九十]|凌晨|早上|上午|中午|下午|晚上|at\b)/i
const timeZoneLabel = /^(?:(?:时区|時區)\s*(?:[:：]|是|为|為|用|设为|設為)\s*\S|time\s*zone\s*(?:[:=]|\bis\b)\s*\S)/i
const placeTimeZone = /(?:^|\s)(?:按|使用|以)\s*[\u3400-\u9fff]{1,12}(?:时间|時間)(?:\s*(?:为准|為準))?$/
const holidayClause = /^(?:(?:排除|跳过|跳過|避开|避開|不含|不包括)\s*(?:法定|公共)?(?:节假日|節假日|假日)|(?:法定|公共)?(?:节假日|節假日|假日)\s*(?:除外|跳过|跳過|不执行|不執行|不运行|不運行)|(?:except(?:\s+on)?|excluding|skip)\s+(?:(?:public|bank)\s+)?holidays\b)/i
const holidayExclusionTail = /(?:(?:节假日|節假日|假日)\s*除外|\b(?:except(?:\s+on)?|excluding)\s+(?:(?:public|bank)\s+)?holidays)$/i
const trialClause = /^(?:(?:现在|現在|马上|馬上|立即)\s*(?:先\s*)?|先\s*)(?:试跑|試跑|试运行|試運行)|^(?:run|do)\s+(?:a\s+)?(?:trial|test)\s+run\s+(?:now|first)\b/i
const exampleClause = /^(?:(?:只是?|仅(?:仅|是)?|僅(?:僅|是)?)\s*(?:做|作|当作|當作)?\s*(?:一?[个個])?\s*(?:示例|示范|示範|例子|演示)|(?:this is |it is )?(?:(?:only|just)\s+)?(?:an?\s+)?(?:example|demonstration)\s*(?:only)?$)/i
const noCreationClause = /^(?:先\s*)?(?:不要|别|別|不必|不用|do not\b|don't\b|never\b)\s*(?:真的|实际|實際|really\b|actually\b)?\s*(?:创建|創建|建立|新建|新增|添加|保存|启用|啟用|设[置定]|設[置定]|create\b|schedule\b|save\b|enable\b)/i

export interface ChatScheduleIntent {
  prompt: string
  schedule: Schedule
  /** Send can open a draft for explicit scheduling requests and direct reminders. */
  openOnSend: boolean
}

function withoutLeadIn(text: string): string {
  return text.replace(politePrefix, "").replace(helperPrefix, "")
}

function isOrdinaryChat(sentence: string, unquoted: string): boolean {
  return !sentence || quoteStart.test(sentence) || negation.test(sentence) || question.test(unquoted) || discussion.test(unquoted)
}

function trailingReminderTiming(body: string, english: boolean) {
  const clause = (english ? englishTrailingSchedule : chineseTrailingSchedule).exec(body)
  if (!clause) return undefined
  return { timing: body.slice(clause.index + clause[0].length), instruction: body.slice(0, clause.index).trimEnd().replace(/[,，]$/, "") }
}

function isScheduledReminder(sentence: string): boolean {
  const reminder = reminderPrefix.exec(sentence)
  if (reminder) {
    const body = sentence.slice(reminder[0].length)
    const trailing = trailingReminderTiming(body, /^remind/i.test(reminder[1]))
    return instructionAfterSchedulePrefix(body) !== undefined ||
      (trailing !== undefined && instructionAfterSchedulePrefix(trailing.timing) !== undefined)
  }
  const instruction = instructionAfterSchedulePrefix(sentence)
  return instruction !== undefined && reminderPrefix.test(withoutLeadIn(instruction))
}

function isTimeZoneClause(clause: string): boolean {
  if (timeZoneLabel.test(clause) || placeTimeZone.test(clause)) return true
  const englishZone = /(?:^|\s)(?:in|using|time\s*zone)\s+(\S+)$/i.exec(clause)?.[1]
  return isTimeZoneReference(englishZone ?? clause.replace(/^(?:按|使用|以)\s*/, "").replace(/\s*(?:为准|為準)$/, ""))
}

function hasAnotherClock(prompt: string, timeZone: string, now: number | undefined, includeBareClock = false): boolean {
  // A second clock can omit the repeated day.
  return withoutQuotedText(prompt).split(/[,，、;；。]|\s+(?:and|then)\s+|然后|然後/i).slice(1).some((clause) => {
    const part = clause.trimStart()
    if (!anotherTimeAtStart.test(part)) return false
    const second = readScheduleSentence(`Daily ${part}`, timeZone, now)
    return second.ok || (includeBareClock && second.reason === "instruction")
  })
}

type ScheduleDraftResult = ScheduleSentenceResult | { ok: false; reason: "holiday" | "trial" }

export type HomeScheduleIntent = { kind: "chat" } | { kind: "suggestion" } | {
  kind: "explicit"
  draft: ScheduleDraftResult | { ok: false; reason: "tooLong" }
}

/** Keep explicit but incomplete requests in the scheduling flow without diverting regular chat. */
export function analyzeHomeSchedule(text: string, timeZone: string, now?: number): HomeScheduleIntent {
  const sentence = withoutLeadIn(text.trim())
  const unquoted = withoutQuotedText(sentence)
  if (isOrdinaryChat(sentence, unquoted)) return { kind: "chat" }

  const isExample = unquoted.split(/[,，;；。!?！？\n]|\.(?=\s|$)/).some((clause) => {
    const part = withoutLeadIn(clause.trim())
    return exampleClause.test(part) || noCreationClause.test(part)
  })
  if (isExample) return { kind: "chat" }

  if (chineseTaskPrefix.test(sentence) || englishTaskPrefix.test(sentence)) {
    return { kind: "explicit", draft: text.length <= 32_000 ? parseScheduleDraft(text, timeZone, now) : { ok: false, reason: "tooLong" } }
  }
  const intent = text.length <= 32_000 && parseChatScheduleIntent(text, timeZone, now)
  if (intent && intent.openOnSend) return { kind: "explicit", draft: parseScheduleDraft(text, timeZone, now) }
  if (!intent && text.length <= 32_000 && isScheduledReminder(sentence)) {
    const draft = parseScheduleDraft(text, timeZone, now)
    if (!draft.ok) return { kind: "explicit", draft }
  }
  return { kind: intent ? "suggestion" : "chat" }
}

/** The editor accepts time-first directives without the action whitelist used to route chat. */
export function parseScheduleDraft(text: string, timeZone: string, now?: number): ScheduleDraftResult {
  const sentence = withoutLeadIn(text.trim())
  const command = chineseTaskPrefix.exec(sentence) ?? englishTaskPrefix.exec(sentence)
  const body = sentence.slice(command?.[0].length ?? 0)
  let draft = readScheduleSentence(body, timeZone, now)
  const reminder = reminderPrefix.exec(body)
  if (!draft.ok && reminder) {
    const intent = parseChatScheduleIntent(body, timeZone, now)
    if (intent) {
      draft = { ok: true, prompt: intent.prompt, schedule: intent.schedule }
    } else {
      const reminderBody = body.slice(reminder[0].length)
      const trailing = trailingReminderTiming(reminderBody, /^remind/i.test(reminder[1]))
      const timing = readScheduleSentence(trailing ? `${trailing.timing}, ${trailing.instruction}` : reminderBody, timeZone, now)
      if (!timing.ok) draft = timing
    }
  }
  if (!draft.ok) return draft

  const clauses = withoutQuotedText(draft.prompt).split(/[,，、;；。!?！？()（）\n]|\.(?=\s|$)/).map((clause) => clause.trim())
  if (clauses.some(isTimeZoneClause)) return { ok: false, reason: "timeZone" }
  if (clauses.some((clause) => holidayClause.test(clause) || holidayExclusionTail.test(clause))) return { ok: false, reason: "holiday" }
  if (clauses.some((clause) => trialClause.test(clause))) return { ok: false, reason: "trial" }
  if (hasAnotherClock(draft.prompt, timeZone, now, true)) return { ok: false, reason: "multipleTimes" }
  return draft
}

/** Route only clear scheduling intent; every result still requires an explicit save or enable. */
export function parseChatScheduleIntent(text: string, timeZone: string, now?: number): ChatScheduleIntent | null {
  const sentence = withoutLeadIn(text.trim())
  if (isOrdinaryChat(sentence, withoutQuotedText(sentence))) return null

  const parse = (value: string) => scheduleStart.test(value) ? parseScheduleSentence(value, timeZone, now) : null
  const isUsable = (prompt: string) => {
    const action = withoutLeadIn(prompt)
    const reminder = reminderPrefix.exec(action)
    if (!action || quoteStart.test(action) || negation.test(action) ||
      (reminder && /^(?:to)?[\s.。!！]*$/i.test(action.slice(reminder[0].length)))) return false
    return !hasAnotherClock(action, timeZone, now)
  }

  const command = chineseTaskPrefix.exec(sentence) ?? englishTaskPrefix.exec(sentence)
  if (command) {
    const draft = parse(sentence.slice(command[0].length))
    return draft && isUsable(draft.prompt) ? { ...draft, openOnSend: true } : null
  }

  const draft = parse(sentence)
  if (draft) {
    const action = withoutLeadIn(draft.prompt)
    return isUsable(draft.prompt) && (chineseAction.test(action) || englishAction.test(action))
      ? { ...draft, openOnSend: reminderPrefix.test(action) }
      : null
  }

  const reminder = reminderPrefix.exec(sentence)
  if (!reminder) return null
  const english = /^remind/i.test(reminder[1])
  const body = sentence.slice(reminder[0].length)
  const reminderDraft = parse(body)
  if (reminderDraft && !quoteStart.test(reminderDraft.prompt)) {
    const prompt = `${reminder[1]}${english ? " " : ""}${reminderDraft.prompt}`
    if (isUsable(prompt)) return { ...reminderDraft, prompt, openOnSend: true }
  }

  // A reminder may also put the time expression after its instruction.
  const trailing = trailingReminderTiming(body, english)
  if (!trailing) return null
  const prompt = `${reminder[0]}${trailing.instruction}`.trimEnd().replace(/[,，]$/, "")
  const trailingDraft = parse(`${trailing.timing}, ${prompt}`)
  return trailingDraft?.prompt === prompt && isUsable(prompt) ? { ...trailingDraft, openOnSend: true } : null
}
