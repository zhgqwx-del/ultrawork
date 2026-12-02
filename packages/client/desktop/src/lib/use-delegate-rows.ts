import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import type { PermissionRequest, QuestionRequest } from "@agent/api-client"
import {
  replyDelegateInteraction,
  subscribeDelegateEvents,
  type DelegateInteraction,
  type DelegateInteractionReply,
  type DelegateRecord,
} from "@/lib/orchestration-client"

type PendingDelegatePermission = Extract<DelegateInteraction, { kind: "permission" }>
type PendingDelegateQuestion = Extract<DelegateInteraction, { kind: "question" }>
type InteractionResponse = { kind: "permission"; reply: "once" | "always" | "reject" }
  | { kind: "question"; answers?: string[][] }

export interface DelegateRows {
  active: DelegateRecord[]
  permissions: PendingDelegatePermission[]
  questions: PendingDelegateQuestion[]
  reply: (pending: PendingDelegatePermission, choice: "once" | "always" | "reject") => Promise<void>
  replyQuestion: (pending: PendingDelegateQuestion, answers?: string[][]) => Promise<void>
}

/** Session-level state stays mounted when the preview moves the dock (ADR-048). */
export function useDelegateRows(sessionId: string | undefined, workspacePath: string | null): DelegateRows {
  const [delegates, setDelegates] = useState<Map<string, DelegateRecord>>(() => new Map())
  const [interactions, setInteractions] = useState<DelegateInteraction[]>([])

  useEffect(() => subscribeDelegateEvents((event) => {
    if (event.type === "delegate.snapshot") {
      setDelegates(new Map(event.properties.delegates.map((record) => [record.id, record])))
      setInteractions(event.properties.interactions ?? [])
    } else if (event.type === "delegate.updated") {
      const record = event.properties.delegate
      setDelegates((previous) => new Map(previous).set(record.id, record))
      if (record.status !== "running") {
        setInteractions((previous) => previous.filter((pending) => pending.delegateId !== record.id))
      }
    } else {
      const { delegateId, sessionId: childSessionId, event: inner } = event.properties
      const request = inner.properties
      const kind = event.type === "delegate.permission" ? "permission" : "question"
      const key = { delegateId, sessionId: childSessionId, kind } as const
      if (event.type === "delegate.permission" && inner.type === "permission.asked") {
        const pending = { ...key, kind: "permission", request: request as PermissionRequest } as const
        setInteractions((previous) => rememberInteraction(previous, pending))
      } else if (event.type === "delegate.question" && inner.type === "question.asked") {
        const pending = { ...key, kind: "question", request: request as QuestionRequest } as const
        setInteractions((previous) => rememberInteraction(previous, pending))
      } else if (inner.type === "permission.replied" || inner.type === "question.replied" || inner.type === "question.rejected") {
        const { requestID, id } = request as { requestID?: string; id?: string }
        setInteractions((previous) => previous.filter((pending) => !matchesInteraction(pending, key, requestID ?? id)))
      }
    }
  }), [])

  const belongs = useCallback(
    (record: DelegateRecord) =>
      record.ownerSessionId ? record.ownerSessionId === sessionId : !workspacePath || record.workspace === workspacePath,
    [sessionId, workspacePath],
  )
  const active = useMemo(
    () => [...delegates.values()].filter((record) => record.status === "running" && belongs(record)),
    [delegates, belongs],
  )

  const ownedChild = useCallback((pending: DelegateInteraction) => {
    const record = delegates.get(pending.delegateId)
    return record?.status === "running" && record.sessionId === pending.sessionId && belongs(record)
      && (record.ownerSessionId || workspacePath) ? record : undefined
  }, [delegates, belongs, workspacePath])
  const visible = useMemo(() => interactions.filter(ownedChild), [interactions, ownedChild])

  const respond = async (pending: DelegateInteraction, response: InteractionResponse) => {
    const record = ownedChild(pending)
    if (!record) return
    const reply: DelegateInteractionReply = {
      ...response,
      ownerSessionId: record.ownerSessionId,
      sessionId: pending.sessionId,
      requestId: pending.request.id,
      workspace: record.workspace,
    }
    try {
      await replyDelegateInteraction(record.id, reply)
      setInteractions((previous) => previous.filter((row) => !matchesInteraction(row, pending, pending.request.id)))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  return {
    active,
    permissions: visible.filter((pending): pending is PendingDelegatePermission => pending.kind === "permission"),
    questions: visible.filter((pending): pending is PendingDelegateQuestion => pending.kind === "question"),
    reply: (pending, choice) => respond(pending, { kind: "permission", reply: choice }),
    replyQuestion: (pending, answers) => respond(pending, { kind: "question", answers }),
  }
}

function matchesInteraction(
  row: DelegateInteraction,
  key: Pick<DelegateInteraction, "delegateId" | "sessionId" | "kind">,
  requestId: string | undefined,
): boolean {
  return row.delegateId === key.delegateId && row.sessionId === key.sessionId
    && row.kind === key.kind && row.request.id === requestId
}

function rememberInteraction(previous: DelegateInteraction[], pending: DelegateInteraction): DelegateInteraction[] {
  return previous.some((row) => matchesInteraction(row, pending, pending.request.id)) ? previous : [...previous, pending]
}
