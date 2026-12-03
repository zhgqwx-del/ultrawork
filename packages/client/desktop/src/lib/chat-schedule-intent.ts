import { parseScheduleSentence } from "./parse-schedule-sentence"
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

export interface ChatScheduleIntent {
  prompt: string
  schedule: Schedule
  /** Send can open a draft for explicit scheduling requests and direct reminders. */
  openOnSend: boolean
}

function withoutLeadIn(text: string): string {
  return text.replace(politePrefix, "").replace(helperPrefix, "")
}

/** Route only clear scheduling intent; every result still requires an explicit save or enable. */
export function parseChatScheduleIntent(text: string, timeZone: string, now?: number): ChatScheduleIntent | null {
  const sentence = withoutLeadIn(text.trim())
  if (!sentence || question.test(sentence) || discussion.test(sentence) || quoteStart.test(sentence) || negation.test(sentence)) return null

  const parse = (value: string) => scheduleStart.test(value) ? parseScheduleSentence(value, timeZone, now) : null
  const isUsable = (prompt: string) => {
    const action = withoutLeadIn(prompt)
    const reminder = reminderPrefix.exec(action)
    if (!action || quoteStart.test(action) || negation.test(action) ||
      (reminder && /^(?:to)?[\s.。!！]*$/i.test(action.slice(reminder[0].length)))) return false
    // A second clock can omit the repeated day. Keep these messages in chat too.
    return !action.split(/[,，、;；。]|\s+(?:and|then)\s+|然后|然後/i).slice(1).some((clause) => {
      const part = clause.trimStart()
      return anotherTimeAtStart.test(part) && parseScheduleSentence(`Daily ${part}`, timeZone, now)
    })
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
  const trailing = (english ? englishTrailingSchedule : chineseTrailingSchedule).exec(body)
  if (!trailing) return null
  const prompt = sentence.slice(0, reminder[0].length + trailing.index).trimEnd().replace(/[,，]$/, "")
  const timing = body.slice(trailing.index + trailing[0].length)
  const trailingDraft = parse(`${timing}, ${prompt}`)
  return trailingDraft?.prompt === prompt && isUsable(prompt) ? { ...trailingDraft, openOnSend: true } : null
}
