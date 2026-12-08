import { useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { analyzeChatSchedule, parseChatScheduleIntent, parseScheduleDraft, scheduleDraftIssueKey } from "./chat-schedule-intent"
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
  hasFiles?: boolean
}

export function useChatSchedule({ text, workspace, agentId, mode, model, sourceKey, available, hasFiles }: ComposerScheduleContext) {
  const navigate = useNavigate()
  const opening = useRef(false)
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  const native = isNativeDesktop()
  const validWorkspace = !!workspace && isAbsolutePath(workspace) && !workspace.includes("\0")
  const ready = available && native && validWorkspace && !hasFiles
  const route = useMemo(() => analyzeChatSchedule(text, timeZone), [text, timeZone])
  const request = route.kind === "explicit" ? route : undefined
  const draft = request?.draft
  const issue = !request ? undefined
    : !native ? "schedule.desktopOnly" as const
    : hasFiles ? "schedule.home.attachments" as const
    : !validWorkspace ? "schedule.reason.workspace_unavailable" as const
    : draft && !draft.ok ? scheduleDraftIssueKey(draft.reason)
    : undefined

  function openDraft() {
    if (!ready || !workspace || opening.current || issue) return
    // Relative dates are resolved at the moment the user opens the draft.
    const current = route.kind === "suggestion" ? parseChatScheduleIntent(text, timeZone) : parseScheduleDraft(text, timeZone)
    if (!current || ("ok" in current && !current.ok)) return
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
  }

  return {
    request,
    issue,
    openSuggestion: ready && route.kind !== "chat" && !issue ? openDraft : undefined,
    openOnSend: () => {
      if (!request) return false
      openDraft()
      return true
    },
  }
}
