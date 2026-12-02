import { Database } from "bun:sqlite"
import type { MessagePart, SendMessageResponse } from "@agent/api-client"

interface ScheduledTurn {
  key: string
  sessionId: string
  messageId: string
}

interface JournalEntry extends ScheduledTurn {
  submitted: number
  stopRequested: number
}

/** T1 journal for a brand's turn submissions. The caller owns occurrence keys and dispatch. */
export class ScheduledTurnJournal {
  private readonly db: Database

  constructor(path: string) {
    const db = new Database(path)
    try {
      db.exec("PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;")
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_turns (
          key TEXT PRIMARY KEY NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          submitted INTEGER NOT NULL DEFAULT 0,
          stop_requested INTEGER NOT NULL DEFAULT 0
        )
      `)
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
  }

  prepare(turn: ScheduledTurn): boolean {
    return this.db.query(`
      INSERT INTO scheduled_turns (key, session_id, message_id) VALUES (?, ?, ?)
      ON CONFLICT (key) DO NOTHING
    `).run(turn.key, turn.sessionId, turn.messageId).changes === 1
  }

  /** Commit before sending. Even a lost acknowledgement must never clear this intent. */
  recordSubmissionIntent(key: string): boolean {
    return this.db.query(`
      UPDATE scheduled_turns SET submitted = 1
      WHERE key = ? AND submitted = 0 AND stop_requested = 0
    `).run(key).changes === 1
  }

  requestStop(key: string): void {
    this.db.query("UPDATE scheduled_turns SET stop_requested = 1 WHERE key = ?").run(key)
  }

  get(key: string): (ScheduledTurn & { submitted: boolean; stopRequested: boolean }) | null {
    const entry = this.db.query<JournalEntry, [string]>(`
      SELECT key, session_id AS sessionId, message_id AS messageId,
             submitted, stop_requested AS stopRequested
      FROM scheduled_turns WHERE key = ?
    `).get(key)
    return entry && { ...entry, submitted: entry.submitted === 1, stopRequested: entry.stopRequested === 1 }
  }

  close(): void {
    this.db.close()
  }
}

export type OpenCodeTurnMessage = SendMessageResponse

function ownsPart({ info }: OpenCodeTurnMessage, part: MessagePart): boolean {
  return part.sessionID === info.sessionID && part.messageID === info.id
}

/**
 * Interpret the original submitted turn, even after the user continues the session.
 * Use a successful status read from the same engine; undefined means the session's
 * key was absent (idle), not that the request failed. History is in server order.
 */
export function confirmedOpenCodeOutcome(
  sessionId: string,
  messageId: string,
  history: readonly OpenCodeTurnMessage[],
  status?: string,
): "completed" | "failed" | "aborted" | undefined {
  if (status !== undefined && status !== "idle") return
  const messages = history.filter(({ info }) => info.sessionID === sessionId)
  const anchors = messages.filter(({ info }) => info.role === "user" && info.id === messageId)
  if (anchors.length !== 1) return

  const following = messages.slice(messages.indexOf(anchors[0]!) + 1)
  const nextUserIndex = following.findIndex(({ info }) => info.role === "user")
  const turn = nextUserIndex < 0 ? following : following.slice(0, nextUserIndex)
  const assistants = turn.filter(({ info }) =>
    info.role === "assistant" && info.parentID === messageId && !info.summary)
  const assistant = assistants.at(-1)
  const completedAt = assistant?.info.time.completed
  if (!assistant || completedAt === undefined || !Number.isFinite(completedAt)) return

  if (nextUserIndex >= 0) {
    const nextUser = following[nextUserIndex]!
    const laterAssistants = following.slice(nextUserIndex + 1).filter(({ info }) => info.role === "assistant")
    // A queued prompt or an original reply spanning the next turn is ambiguous.
    if (!(completedAt <= nextUser.info.time.created) ||
        laterAssistants.some(({ info }) => info.parentID === messageId) ||
        !laterAssistants.some(({ info }) => info.parentID === nextUser.info.id && !info.summary)) return
  }

  let hasToolResult = false
  let allToolsSucceeded = true
  for (const message of assistants) {
    const { completed, created } = message.info.time
    if (!completed || !Number.isFinite(completed) || !Number.isFinite(created) || completed < created) return
    for (const part of message.parts) {
      if (part.type !== "tool") continue
      if (!ownsPart(message, part)) return
      const state = part.state
      if (state?.status !== "completed" && state?.status !== "error") return
      if (state.status === "completed" && typeof state.output === "string" && Number.isFinite(state.time?.end) &&
          !message.info.error && (message.info.finish === "tool-calls" || message.info.finish === "stop")) {
        hasToolResult = true
      } else {
        allToolsSucceeded = false
      }
    }
  }

  const { error, finish } = assistant.info
  if (error) return typeof error === "object" && error.name === "MessageAbortedError" ? "aborted" : "failed"
  // OpenCode continues after a message with tool calls even when a provider reports "stop".
  if (finish !== "stop" || assistant.parts.some((part) => part.type === "tool")) return
  if (assistant.parts.some((part) => ownsPart(assistant, part) && (
    (part.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string" && !!part.text.trim()) ||
    (part.type === "file" && typeof part.url === "string" && !!part.url.trim() && typeof part.mime === "string" && !!part.mime)
  ))) {
    return "completed"
  }

  // For a final step without visible output, require the processor's persisted stop
  // marker as well as successful tool results from preceding steps in the same turn.
  const finalStep = assistant.parts.filter((part) => part.type === "step-finish").at(-1)
  if (hasToolResult && allToolsSucceeded && finalStep?.type === "step-finish" &&
      finalStep.reason === "stop" && ownsPart(assistant, finalStep)) {
    return "completed"
  }
}
