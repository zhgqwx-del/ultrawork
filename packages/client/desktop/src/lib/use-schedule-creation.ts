import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { APP_BRAND } from "./brand"
import { isNativeDesktop } from "./desktop-runtime"
import { currentScheduleBackend, isCurrentScheduleBackend, schedulingClient, type BackendIdentity, type ScheduleConnection,
  type ScheduleCreationReceipt, type TaskDefinition } from "./scheduling-client"
import { validateScheduleWorkspace } from "./schedule-validation"

type Saved = Extract<ScheduleCreationReceipt, { state: "saved" }>
type ScheduleCreationSource = { key: string; text: string }
type CreationState = { kind: "idle" | "submitting" | "checking" | "deleted" | "cancelled" } |
  { kind: "saved"; receipt: Saved; source?: ScheduleCreationSource } | { kind: "failed"; reason?: string } |
  { kind: "unknown"; canAbandon: boolean }
type FenceOutcome = { kind: "cancelled" } | { kind: "failed"; reason: string }
type Attempt = { id: string; definition: TaskDefinition; source: ScheduleCreationSource; backend: BackendIdentity;
  fenceOutcome?: FenceOutcome }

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

function rememberFence(id: string, outcome: FenceOutcome) {
  if (attemptInView?.id === id) attemptInView.fenceOutcome = outcome
}

export function useScheduleCreation(onSaved: (sourceKey: string, sourceText: string) => void, config: ScheduleConnection) {
  const [state, setState] = useState<CreationState>({ kind: "idle" })
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved
  const currentConfig = useRef(config)
  currentConfig.current = config

  const finish = useCallback((receipt: ScheduleCreationReceipt, canAbandon: boolean,
    deletedState?: FenceOutcome): CreationState => {
    // A missing receipt cannot prove that an earlier write has stopped.
    if (receipt.state === "missing") return { kind: "unknown", canAbandon }
    const attempt = attemptInView?.id === receipt.id ? attemptInView : undefined
    clearPending(receipt.id)
    if (receipt.state === "saved") {
      if (attempt) {
        onSavedRef.current(attempt.source.key, attempt.source.text)
        return { kind: "saved", receipt, source: attempt.source }
      }
      return { kind: "saved", receipt }
    }
    return deletedState ?? attempt?.fenceOutcome ?? { kind: "deleted" }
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
          setState({ kind: "unknown", canAbandon: false })
          return
        }
        const receipt = await schedulingClient.creation(id)
        if (!disposed) setState(finish(receipt, status.supportsCreationRecovery === true))
      } catch {
        if (!disposed) setState({ kind: "unknown", canAbandon: false })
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
      result = { kind: "unknown", canAbandon: state.kind === "unknown" && state.canAbandon }
    } finally {
      activeOperation = undefined
    }
    // A terminal result that arrives during navigation is shown on the next view.
    // Unknown results retain their UUID and use the normal recovery lookup instead.
    if (views.size === 0 && result.kind !== "unknown") unobservedResult = result
    for (const show of views) show(result)
  }

  async function fence(id: string, deletedState: FenceOutcome): Promise<CreationState> {
    // The service atomically fences an absent ID or returns its already committed task.
    rememberFence(id, deletedState)
    const receipt = await schedulingClient.abandonCreation(id)
    return finish(receipt, true, deletedState)
  }

  async function write(attempt: Attempt, retrying: boolean): Promise<CreationState> {
    try {
      return finish(await schedulingClient.create(attempt.definition, attempt.id, attempt.backend), true)
    } catch (error) {
      if (typeof error === "string" && rejectedBeforeWrite.has(error)) {
        if (retrying) {
          try {
            return await fence(attempt.id, { kind: "failed", reason: error })
          } catch {
            return { kind: "unknown", canAbandon: true }
          }
        }
        clearPending(attempt.id)
        return { kind: "failed", reason: error }
      }
      return { kind: "unknown", canAbandon: true }
    }
  }

  async function submit(definition: TaskDefinition, source: ScheduleCreationSource) {
    if (!isNativeDesktop() || activeOperation || pendingId()) return
    await run("submitting", async () => {
      try {
        // The task definition is sent as JSON over IPC. Freeze it before awaiting validation.
        const snapshot = JSON.parse(JSON.stringify(definition)) as TaskDefinition
        const sourceSnapshot = { ...source }
        const backend = currentScheduleBackend(config)
        if (!backend) return { kind: "failed", reason: "profile_changed" }
        await validateScheduleWorkspace(snapshot, config.apiBaseUrl)
        const status = await schedulingClient.status().catch(() => undefined)
        if (status?.state !== "ready") return { kind: "failed", reason: "scheduler_unavailable" }
        if (!status.supportsCreationRecovery) return { kind: "failed", reason: "creation_unsupported" }
        const attempt = { id: createTaskId(), definition: snapshot, source: sourceSnapshot, backend }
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
    await run("checking", async () => {
      const status = await schedulingClient.status()
      if (status.state !== "ready" || !status.supportsCreationId) return { kind: "unknown", canAbandon: false }
      const receipt = await schedulingClient.creation(id)
      const canAbandon = status.supportsCreationRecovery === true
      const attempt = attemptInView
      if (receipt.state !== "missing" || !canAbandon || attempt?.id !== id) return finish(receipt, canAbandon)
      if (attempt.fenceOutcome) return fence(id, attempt.fenceOutcome)
      if (!isCurrentScheduleBackend(attempt.backend, currentConfig.current)) {
        return fence(id, { kind: "failed", reason: "profile_changed" })
      }
      return write(attempt, true)
    })
  }

  async function abandon() {
    const id = pendingId()
    if (!id || activeOperation) return
    const outcome = { kind: "cancelled" } as const
    // Keep cancellation authoritative in this view even if the service or its reply is lost.
    rememberFence(id, outcome)
    await run("checking", async () => {
      const status = await schedulingClient.status()
      if (status.state !== "ready" || !status.supportsCreationRecovery) return { kind: "unknown", canAbandon: false }
      return fence(id, outcome)
    })
  }

  function dismiss() {
    if (!pendingId() && !activeOperation) setState({ kind: "idle" })
  }

  return { state, submit, retry, abandon, dismiss }
}
