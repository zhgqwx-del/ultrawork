import { useCallback, useEffect, useRef, useState } from "react"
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
  "team_unavailable", "delivery_target_invalid", "forbidden"])
// Only the UUID survives a WebView restart. The in-memory attempt also survives navigation.
let attemptInView: Attempt | undefined
let activeWrite: { id: string; promise: Promise<ScheduleCreationReceipt> } | undefined
let preparing = false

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
  const busy = useRef(false)
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved

  const finish = useCallback((receipt: ScheduleCreationReceipt, sourceText?: string) => {
    if (receipt.state === "missing" && attemptInView?.id === receipt.id) {
      setState({ kind: "unknown" })
      return
    }
    clearPending(receipt.id)
    if (receipt.state === "saved") {
      setState({ kind: "saved", receipt })
      if (sourceText !== undefined) onSavedRef.current(sourceText)
    } else {
      setState({ kind: receipt.state })
    }
  }, [])

  useEffect(() => {
    if (!isNativeDesktop()) return
    const id = pendingId()
    if (!id) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function check(id: string) {
      setState({ kind: "checking" })
      try {
        const pending = activeWrite?.id === id ? activeWrite.promise : undefined
        if (pending) {
          const receipt = await pending
          if (!disposed) finish(receipt)
          return
        }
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
        if (!disposed) finish(receipt)
      } catch {
        if (!disposed) setState({ kind: "unknown" })
      }
    }
    void check(id)
    return () => { disposed = true; clearTimeout(timer) }
  }, [finish])

  async function write(attempt: Attempt) {
    setState({ kind: "submitting" })
    try {
      const promise = schedulingClient.create(attempt.definition, attempt.id)
      activeWrite = { id: attempt.id, promise }
      finish(await promise, attempt.sourceText)
    } catch (error) {
      if (typeof error === "string" && rejectedBeforeWrite.has(error)) {
        clearPending(attempt.id)
        setState({ kind: "failed", reason: error })
      } else {
        setState({ kind: "unknown" })
      }
    } finally {
      if (activeWrite?.id === attempt.id) activeWrite = undefined
    }
  }

  async function submit(definition: TaskDefinition, sourceText: string) {
    if (!isNativeDesktop() || busy.current || preparing || pendingId()) return
    busy.current = true
    preparing = true
    setState({ kind: "submitting" })
    try {
      const snapshot = structuredClone(definition)
      await validateScheduleWorkspace(snapshot, apiBaseUrl)
      const attempt = { id: crypto.randomUUID(), definition: snapshot, sourceText }
      localStorage.setItem(key, attempt.id)
      attemptInView = attempt
      preparing = false
      await write(attempt)
    } catch (error) {
      setState({ kind: "failed", reason: typeof error === "string" ? error : "storage_unavailable" })
    } finally {
      preparing = false
      busy.current = false
    }
  }

  async function retry() {
    const id = pendingId()
    if (!id || busy.current || activeWrite) return
    busy.current = true
    try {
      if (attemptInView?.id === id) {
        await write(attemptInView)
      } else {
        setState({ kind: "checking" })
        const status = await schedulingClient.status()
        if (status.state === "ready" && status.supportsCreationId) finish(await schedulingClient.creation(id))
        else setState({ kind: "unknown" })
      }
    } catch {
      setState({ kind: "unknown" })
    } finally {
      busy.current = false
    }
  }

  function dismiss() {
    if (!pendingId() && !busy.current) setState({ kind: "idle" })
  }

  return { state, submit, retry, dismiss }
}
