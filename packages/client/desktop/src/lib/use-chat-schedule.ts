import { useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { parseChatScheduleIntent } from "./chat-schedule-intent"
import { isNativeDesktop } from "./desktop-runtime"
import { isAbsolutePath } from "./path-utils"
import { SCHEDULED_TASKS_PATH, scheduleTitle, type TaskDefinition } from "./scheduling-client"

export interface ChatScheduleHandoff {
  definition: TaskDefinition
  sourceKey: string
  sourceText: string
}

type ComposerScheduleContext = Pick<TaskDefinition, "agentId" | "mode" | "model"> & {
  text: string
  workspace?: string | null
  sourceKey: string
  available: boolean
}

export function useChatSchedule({ text, workspace, agentId, mode, model, sourceKey, available }: ComposerScheduleContext) {
  const navigate = useNavigate()
  const opening = useRef(false)
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  const ready = available && isNativeDesktop() && !!workspace && isAbsolutePath(workspace) && text.length <= 32_000
  const intent = useMemo(() => ready ? parseChatScheduleIntent(text, timeZone) : null, [ready, text, timeZone])

  function openDraft(automatic: boolean): boolean {
    if (!intent || !workspace || (automatic && !intent.openOnSend)) return false
    if (opening.current) return true
    // Relative dates are resolved at the moment the user opens the draft.
    const current = parseChatScheduleIntent(text, timeZone)
    if (!current || (automatic && !current.openOnSend)) return false
    const chatScheduleDraft: ChatScheduleHandoff = {
      definition: {
        title: scheduleTitle(current.prompt), prompt: current.prompt,
        workspace, agentId, mode, model, schedule: current.schedule,
      },
      sourceKey,
      sourceText: text,
    }
    opening.current = true
    void navigate(SCHEDULED_TASKS_PATH, { state: { chatScheduleDraft } })
    return true
  }

  return {
    openSuggestion: intent ? () => { openDraft(false) } : undefined,
    openOnSend: () => openDraft(true),
  }
}
