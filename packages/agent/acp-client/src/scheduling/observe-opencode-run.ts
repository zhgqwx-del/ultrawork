import type { ApiClient } from "@agent/api-client"
import { confirmedOpenCodeOutcome } from "./opencode-turn"
import type { PendingInteractionRef } from "./schedule-store"

export type EngineTiming = Awaited<ReturnType<ApiClient["getScheduledTurn"]>>
export type RunObservation = "completed" | "failed" | "aborted" | "interaction_timeout" | "engine_interrupted" |
  { pending?: PendingInteractionRef[]; engine?: EngineTiming; idle?: true }

/** Read the original turn from the same backend and working directory. */
export async function observeOpenCodeRun(
  api: Pick<ApiClient, "getMessages" | "getSessionStatuses" | "listPermissions" | "listQuestions">,
  sessionId: string,
  messageId: string,
  engine?: EngineTiming,
): Promise<RunObservation | undefined> {
  // Read status before history so a new idle status cannot authorize an old snapshot.
  const statuses = await api.getSessionStatuses()
  const status = statuses[sessionId]?.type
  const active = status === "busy" || status === "retry"
  const history = await api.getMessages(sessionId).catch((error) => {
    if (!active) throw error
  })
  // Preserve positive liveness even if a later probe fails, without clearing pending interactions.
  if (!history) return { engine }
  const outcome = confirmedOpenCodeOutcome(sessionId, messageId, history, status)
  const children = new Set(Array.isArray(engine?.childSessionIDs) ? engine.childSessionIDs : [])
  if (outcome && !children.size) {
    return outcome === "aborted" && (engine?.state === "expired" || engine?.terminalReason === "interaction_timeout")
      ? "interaction_timeout" : outcome
  }

  if (!history.some(({ info }) => info.sessionID === sessionId && info.role === "user" && info.id === messageId)) {
    return engine ? { pending: [], engine } : active ? {} : undefined
  }
  const ownedAssistant = new Map(history.filter(({ info }) =>
    info.sessionID === sessionId && info.role === "assistant" && info.parentID === messageId && !info.summary,
  ).map(({ info, parts }) => [info.id, parts]))
  const requests = await Promise.all([api.listPermissions(), api.listQuestions()]).catch(() => undefined)
  if (!requests) return engine || active ? { engine } : undefined
  const [permissions, questions] = requests
  const owned = (request: { sessionID: string; tool?: { messageID: string; callID: string } }) => {
    if (children.has(request.sessionID)) return true
    if (request.sessionID !== sessionId) return false
    if (!request.tool) return engine?.state === "waiting"
    const { callID, messageID } = request.tool
    return ownedAssistant.get(messageID)?.some((part) => part.type === "tool" && part.callID === callID) === true
  }
  const pending: PendingInteractionRef[] = [
    ...permissions.filter(owned).map(({ id, sessionID }) => ({ kind: "permission" as const, id,
      ...(sessionID === sessionId ? {} : { sessionId: sessionID }) })),
    ...questions.filter(owned).map(({ id, sessionID }) => ({ kind: "question" as const, id,
      ...(sessionID === sessionId ? {} : { sessionId: sessionID }) })),
  ]
  pending.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
  if (engine) return { pending, engine }
  // A persisted user message alone cannot prove that an idle server still owns the turn.
  return active || pending.length ? { pending } : { pending, idle: true }
}
