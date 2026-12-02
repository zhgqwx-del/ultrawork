import type { Connector } from "@agent/connector"
import type { OwnedChildTurn } from "./types"

export class TurnTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TurnTimeoutError"
  }
}

export class TurnCancelledError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TurnCancelledError"
  }
}

export class TurnFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TurnFailedError"
  }
}

export interface RunTurnOptions {
  timeoutMs: number
  ownedTurn?: OwnedChildTurn
  signal?: AbortSignal
  model?: string
  /** Session workspace, forwarded to prompt (ACP agents spawn/cwd there). */
  directory?: string
  /** Per-tool deny map, forwarded to prompt (opencode only — recursion guard). */
  tools?: Record<string, boolean>
}

/**
 * One full child turn: prompt + terminal-state wait. The two backend families
 * have DIFFERENT prompt semantics (verified in stage 3 recon):
 *
 * - opencode (capabilities.sessionStatus): prompt is fire-and-forget
 *   (POST /session/:id/prompt_async → 204 ≠ turn done). Terminal state comes
 *   from events — session.status idle OR an assistant message.updated with a
 *   terminal finish (gateway's bridge needed the same dual signal because
 *   idle events occasionally go missing). A stale idle emitted before our
 *   prompt landed must not settle the turn, so idle only counts after this
 *   turn has shown activity.
 * - ACP (no sessionStatus): the sidecar blocks POST /acp/session/:id/prompt
 *   until StopReason — prompt resolution IS the terminal state. session.error
 *   fails the turn early.
 *
 * Timeout and abort request cancellation. Owned scheduled children provide
 * their exact-turn cancellation and retain their independent terminal proof.
 */
export async function runTurn(
  connector: Connector,
  sessionId: string,
  text: string,
  opts: RunTurnOptions,
): Promise<void> {
  const ownedTurn = opts.ownedTurn
  const stop = () => ownedTurn ? ownedTurn.stop() : connector.cancel(sessionId)
  if (opts.signal?.aborted || (ownedTurn && opts.timeoutMs === 0)) {
    await opts.ownedTurn?.stop().catch(() => {})
    throw new TurnCancelledError("turn aborted before start")
  }

  const waitsForIdle = connector.backendFor(sessionId).capabilities.sessionStatus

  let settled = false
  let settle!: () => void
  let fail!: (err: Error) => void
  const outcome = new Promise<void>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  const resolveOnce = () => {
    if (!settled) {
      settled = true
      settle()
    }
  }
  const rejectOnce = (err: Error) => {
    if (!settled) {
      settled = true
      fail(err)
    }
  }

  let sawActivity = false
  const unsubscribe = connector.subscribeSession(sessionId, (event) => {
    if (event.type === "session.error") {
      const props = event.properties as Record<string, any>
      const message = props?.error?.message ?? props?.message ?? "session error"
      rejectOnce(new TurnFailedError(String(message)))
      return
    }
    if (!waitsForIdle) return
    if (event.type === "session.status") {
      const status = (event.properties as Record<string, any>)?.status
      if (status?.type === "busy") {
        sawActivity = true
      } else if (status?.type === "idle" && sawActivity) {
        resolveOnce()
      }
      return
    }
    if (event.type.startsWith("message.")) {
      sawActivity = true
      if (event.type === "message.updated") {
        const info = (event.properties as Record<string, any>)?.info
        if (info?.role === "assistant" && info?.finish && info.finish !== "tool-calls") {
          resolveOnce()
        }
      }
    }
  })

  const timer = setTimeout(() => {
    void stop().catch(() => {})
    rejectOnce(new TurnTimeoutError(`turn timed out after ${opts.timeoutMs}ms`))
  }, opts.timeoutMs)

  const onAbort = () => {
    void stop().catch(() => {})
    rejectOnce(new TurnCancelledError("turn cancelled"))
  }
  opts.signal?.addEventListener("abort", onAbort)

  try {
    if (ownedTurn && !ownedTurn.begin()) {
      await ownedTurn.stop().catch(() => {})
      throw new TurnCancelledError("turn aborted before submission")
    }
    const prompted = connector.prompt(sessionId, text, {
      model: opts.model,
      directory: opts.directory,
      tools: opts.tools,
      ...(ownedTurn && { messageID: ownedTurn.messageId, scheduled: true }),
    })
    if (waitsForIdle) {
      // Submission errors (4xx/5xx) are the only signal this promise carries.
      prompted.catch((err) => {
        rejectOnce(new TurnFailedError(`prompt submission failed: ${err instanceof Error ? err.message : String(err)}`))
      })
    } else {
      prompted.then(resolveOnce, (err) => {
        rejectOnce(err instanceof TurnCancelledError ? err : new TurnFailedError(err instanceof Error ? err.message : String(err)))
      })
    }
    await outcome
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onAbort)
    unsubscribe()
  }
}
