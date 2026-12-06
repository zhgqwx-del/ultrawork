import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { APP_BRAND } from "./brand"
import { isNativeDesktop } from "./desktop-runtime"
import { schedulingClient, type ScheduleCreationReceipt, type TaskDefinition } from "./scheduling-client"
import { validateScheduleWorkspace } from "./schedule-validation"

type Saved = Extract<ScheduleCreationReceipt, { state: "saved" }>
type CreationState = { kind: "idle" | "submitting" | "checking" | "unknown" | "deleted" | "missing" } |
  { kind: "saved"; receipt: Saved } | { kind: "failed"; reason?: string }
type Attempt = { id: string; definition: TaskDefinition; sourceText: string }

const key = `ultrawork:${APP_BRAND.brandId}:pending-schedule-creation`
const rejectedBeforeWrite = new Set(["invalid_request", "invalid_schedule", "workspace_unavailable", "unsupported_task",
  "team_unavailable", "agent_unavailable", "model_unavailable", "trial_consent_required", "connection_failed",
  "profile_changed", "delivery_target_invalid", "forbidden"])
// Only the UUID survives a WebView restart. The in-memory attempt also survives navigation.
let attemptInView: Attempt | undefined
let activeOperation: "submitting" | "checking" | undefined
const views = new Set<(result: CreationState) => void>()
let unobservedResult: CreationState | undefined

function createTaskId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  // Older native WebViews have Web Crypto but expose no randomUUID method.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
}

function pendingId(): string | null {
  try {
    const id = localStorage.getItem(key)
    return id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : null
  } catch {
    return null
  }
}

function clearPending(id: string) {
  if (pendingId() === id) {
    try { localStorage.removeItem(key) } catch { /* A future start can look up the id again. */ }
  }
  if (attemptInView?.id === id) attemptInView = undefined
}

export function useScheduleCreation(onSaved: (sourceText: string) => void, apiBaseUrl: string) {
  const [state, setState] = useState<CreationState>({ kind: "idle" })
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved

  const finish = useCallback((receipt: ScheduleCreationReceipt, expiredAttempt = false): CreationState => {
    const attempt = attemptInView?.id === receipt.id ? attemptInView : undefined
    if (receipt.state === "missing" && attempt && !expiredAttempt) {
      return { kind: "unknown" }
    }
    clearPending(receipt.id)
    if (receipt.state === "saved") {
      if (attempt) onSavedRef.current(attempt.sourceText)
      return { kind: "saved", receipt }
    }
    return { kind: receipt.state }
  }, [])

  useLayoutEffect(() => {
    if (!isNativeDesktop()) return
    views.add(setState)
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function check(id: string) {
      setState({ kind: "checking" })
      try {
        const status = await schedulingClient.status()
        if (disposed) return
        if (status.state === "starting") {
          timer = setTimeout(() => void check(id), 1_000)
          return
        }
        if (status.state !== "ready" || !status.supportsCreationId) {
          setState({ kind: "unknown" })
          return
        }
        const receipt = await schedulingClient.creation(id)
        if (!disposed) setState(finish(receipt))
      } catch {
        if (!disposed) setState({ kind: "unknown" })
      }
    }
    if (activeOperation) {
      // Workspace validation can still be running before there is a UUID to look up.
      setState({ kind: activeOperation })
    } else if (unobservedResult) {
      setState(unobservedResult)
      unobservedResult = undefined
    } else {
      const id = pendingId()
      if (id) void check(id)
    }
    return () => {
      views.delete(setState)
      disposed = true
      clearTimeout(timer)
    }
  }, [finish])

  async function run(kind: "submitting" | "checking", operation: () => Promise<CreationState>) {
    activeOperation = kind
    for (const show of views) show({ kind })
    let result: CreationState
    try {
      result = await operation()
    } catch {
      result = { kind: "unknown" }
    } finally {
      activeOperation = undefined
    }
    // A terminal result that arrives while Home is absent is shown on its next visit.
    // Unknown results retain their UUID and use the normal recovery lookup instead.
    if (views.size === 0 && result.kind !== "unknown") unobservedResult = result
    for (const show of views) show(result)
  }

  async function reconcile(id: string, expiredAttempt = false): Promise<CreationState> {
    const status = await schedulingClient.status()
    return status.state === "ready" && status.supportsCreationId
      ? finish(await schedulingClient.creation(id), expiredAttempt)
      : { kind: "unknown" }
  }

  async function write(attempt: Attempt, retrying: boolean): Promise<CreationState> {
    try {
      return finish(await schedulingClient.create(attempt.definition, attempt.id))
    } catch (error) {
      // Query the original ID after a rejected retry. An expired one-time definition
      // can be replaced once the ready scheduler confirms that ID has no task.
      if (retrying) return reconcile(attempt.id, error === "invalid_schedule" && attempt.definition.schedule.kind === "once")
      if (typeof error === "string" && rejectedBeforeWrite.has(error)) {
        clearPending(attempt.id)
        return { kind: "failed", reason: error }
      }
      return { kind: "unknown" }
    }
  }

  async function submit(definition: TaskDefinition, sourceText: string) {
    if (!isNativeDesktop() || activeOperation || pendingId()) return
    await run("submitting", async () => {
      try {
        // The task definition is sent as JSON over IPC. Freeze it before awaiting validation.
        const snapshot = JSON.parse(JSON.stringify(definition)) as TaskDefinition
        await validateScheduleWorkspace(snapshot, apiBaseUrl)
        const attempt = { id: createTaskId(), definition: snapshot, sourceText }
        localStorage.setItem(key, attempt.id)
        attemptInView = attempt
        return write(attempt, false)
      } catch (error) {
        return { kind: "failed", reason: typeof error === "string" ? error : "storage_unavailable" }
      }
    })
  }

  async function retry() {
    const id = pendingId()
    if (!id || activeOperation) return
    const attempt = attemptInView
    if (attempt?.id === id) await run("submitting", () => write(attempt, true))
    else await run("checking", () => reconcile(id))
  }

  function dismiss() {
    if (!pendingId() && !activeOperation) setState({ kind: "idle" })
  }

  return { state, submit, retry, dismiss }
}
