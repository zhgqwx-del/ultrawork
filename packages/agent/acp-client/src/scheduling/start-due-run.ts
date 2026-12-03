import type { ScheduleStore, TaskDefinition } from "./schedule-store"
import { OpenCodeProfileError, type OpenCodeBackendIdentity } from "./opencode-profile"
import { OpenCodePreparationError } from "./prepare-opencode-turn"

export interface PreparedTurn {
  sessionId: string
  messageId: string
  backendIdentity?: OpenCodeBackendIdentity
  engineDeadline?: boolean
  engineGeneration?: string
  validateBeforeSubmit?(): void
  discard?(): void | Promise<void>
  submit(): Promise<void>
}

export class TaskBackendUnboundError extends Error {
  readonly code = "profile_unbound"

  constructor() {
    super("Save this task again to select an OpenCode backend")
  }
}

/** Prepare one turn through its existing backend, then consume the send right transactionally. */
export async function startDueRun(
  store: ScheduleStore,
  prepare: (definition: TaskDefinition) => Promise<PreparedTurn>,
  now = Date.now,
  canSubmit = () => true,
) {
  const checkedAt = now()
  store.enqueueDue(checkedAt)
  const next = store.claim(checkedAt)
  if (!next) return null
  const runId = next.run.id

  let turn: PreparedTurn | undefined
  try {
    turn = await prepare(next.definition)
    turn.validateBeforeSubmit?.()
  } catch (error) {
    const reason = error instanceof OpenCodePreparationError || error instanceof OpenCodeProfileError ||
        error instanceof TaskBackendUnboundError
      ? error.code
      : "prepare_failed"
    store.finish(runId, "failed", reason)
    await turn?.discard?.()
    return { runId, state: "prepare_failed" as const }
  }

  if (!canSubmit()) {
    store.finish(runId, "interrupted", "restart")
    await turn.discard?.()
    return { runId, state: "invalidated" as const }
  }
  const target = turn.backendIdentity
    ? { workspace: next.definition.workspace, backendIdentity: turn.backendIdentity,
        engineDeadline: turn.engineDeadline, engineGeneration: turn.engineGeneration }
    : undefined
  if (!store.recordSubmission(runId, turn.sessionId, turn.messageId, now(), target)) {
    await turn.discard?.()
    return { runId, state: "invalidated" as const }
  }
  try {
    await turn.submit()
  } catch (error) {
    // The OpenCode guard throws this before making the HTTP request. All
    // transport failures remain ambiguous, including lost acknowledgements.
    if (error instanceof OpenCodePreparationError &&
        (error.code === "trial_consent_required" || error.code === "profile_changed")) {
      store.finishUnsent(runId, error.code)
      await turn.discard?.()
      return { runId, state: "prepare_failed" as const }
    }
    store.recordUnknownSubmission(runId)
    return { runId, state: "submission_unknown" as const }
  }
  return { runId, state: "submitted" as const }
}
