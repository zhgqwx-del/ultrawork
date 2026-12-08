import { invoke } from "@tauri-apps/api/core"
import { OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import { APP_BRAND } from "@/lib/brand"
import { isAutoApiBaseUrl, type AppConfig } from "@/lib/config"
import { normalizeCustomOpenCodeUrl } from "@/lib/opencode-profile"

export const SCHEDULED_TASKS_PATH = "/scheduling"

export type Schedule = { time: string; timeZone: string } & (
  | { kind: "once"; date: string }
  | { kind: "daily" }
  | { kind: "weekly"; days: number[] }
)

export type ScheduledMode = "opencode" | "external" | "team"
export type ScheduleStatus = {
  state: "starting" | "ready" | "unavailable"
  reason?: string
  supportedModes?: ScheduledMode[]
  supportsCreationId?: boolean
  supportsCreationRecovery?: boolean
}
export type ScheduleConnection = Pick<AppConfig, "apiBaseUrl" | "apiUsername">
export type BackendIdentity = { kind: "managed"; brandId: string } |
  { kind: "custom"; brandId: string; baseUrl: string; username: string }

export interface TaskDefinition {
  title: string
  prompt: string
  workspace: string
  agentId: string
  mode: { kind: "single" } | { kind: "team"; memberIds: string[] }
  schedule: Schedule
  model?: string
  attachmentIds?: string[]
  deliveryTargetId?: string
  backendIdentity?: BackendIdentity
}

export function scheduleTitle(prompt: string): string {
  return Array.from(prompt).slice(0, 80).join("")
}

export type JobVersion = { id: string; version: number }
export type ScheduleCreationReceipt = (JobVersion & {
  state: "saved"
  title: string
  timeZone: string
  enabled: boolean
  nextDue: number | null
  autoPaused: boolean
}) | { state: "missing" | "deleted"; id: string }
export type ScheduledJob = JobVersion & {
  definition: TaskDefinition
  enabled: boolean
  nextDue: number | null
  pauseReason?: string | null
}
export type ScheduledJobSummary = Omit<ScheduledJob, "definition"> & {
  definition: Pick<TaskDefinition, "title" | "workspace" | "agentId" | "schedule" | "deliveryTargetId" | "backendIdentity"> &
    { mode: Pick<TaskDefinition["mode"], "kind"> }
  latestRun?: ScheduledRunStatus & Pick<ScheduledRun, "id">
  hasActiveRun?: boolean
}
export type DeliveryTarget = { id: string; label: string; channelType: string }
export type ScheduleRecoveryRun = { id: string; job_title: string | null }
export type ScheduledRun = {
  id: string
  job_id: string
  job_title?: string | null
  agent_id?: string | null
  mode_kind?: "single" | "team" | null
  scheduled_at: number | null
  accepted_at: number
  submitted_at: number | null
  state: "queued" | "starting" | "submitted" | "skipped" | "stopped" | "interrupted" | "completed" | "failed" | "timed_out"
  reason: string | null
  session_id: string | null
  message_id?: string | null
  workspace: string | null
  backend_identity: string | null
  waiting_since: number | null
  waiting_ms: number
  interaction_deadline?: number | null
  pending_interactions?: string | null
  stop_requested: number
  stop_reason?: string | null
  delivery_state?: "pending" | "sending" | "sent" | "unknown" | "failed" | null
  delivery_target_id?: string | null
}
export type ScheduledRunStatus = Pick<ScheduledRun, "state" | "reason" | "waiting_since" | "stop_requested">

type Operation = "status" | "list" | "job" | "history" | "preview" | "save" | "enable" | "run" | "stop" | "delete" | "pause" |
  "deliveryTargets" | "retryDelivery" | "sessions" | "confirmInterruption" | "workspaceMatch"

function request<T>(operation: Operation, payload?: object): Promise<T> {
  return invoke<T>("scheduling_request", payload === undefined ? { operation } : { operation, payload })
}

async function creationReceipt(operation: "job" | "save", id: string, payload: object): Promise<ScheduleCreationReceipt> {
  const raw = await request<unknown>(operation, payload)
  if (raw && typeof raw === "object" && "id" in raw && raw.id === id && "state" in raw) {
    if (raw.state === "deleted" || (operation === "job" && raw.state === "missing")) return { state: raw.state, id }
    if (raw.state === "saved" && "version" in raw && typeof raw.version === "number" && raw.version > 0 &&
        "title" in raw && typeof raw.title === "string" && "timeZone" in raw && typeof raw.timeZone === "string" &&
        "enabled" in raw && typeof raw.enabled === "boolean" && "autoPaused" in raw && typeof raw.autoPaused === "boolean" &&
        "nextDue" in raw && (raw.nextDue === null || (typeof raw.nextDue === "number" && Number.isFinite(raw.nextDue)))) {
      return { state: "saved", id, version: raw.version, title: raw.title, timeZone: raw.timeZone,
        enabled: raw.enabled, autoPaused: raw.autoPaused, nextDue: raw.nextDue }
    }
  }
  throw new Error("Invalid schedule creation receipt")
}

export const schedulingClient = {
  status: () => request<ScheduleStatus>("status"),
  list: (after?: number) => request<{ jobs: ScheduledJobSummary[]; nextCursor?: number; autoPaused: boolean; recoveryRun?: ScheduleRecoveryRun }>(
    "list", after === undefined ? undefined : { after },
  ),
  job: (jobId: string) => request<ScheduledJob>("job", { jobId }),
  creation: (jobId: string) => creationReceipt("job", jobId, { jobId, creation: true }),
  history: (jobId?: string) => request<{ runs: ScheduledRun[]; pendingRuns?: ScheduledRun[]; jobTitle?: string }>(
    "history", jobId ? { jobId } : undefined,
  ),
  sessions: (workspace: string) => request<{ sessionIds: string[]; pendingCount: number }>("sessions", { workspace }),
  workspaceMatch: (runId: string, workspace: string) => request<{ matches: boolean }>("workspaceMatch", { runId, workspace }),
  preview: (schedule: Schedule) => request<{ nextDue: number | null }>("preview", { schedule }),
  save: (definition: TaskDefinition, enabled: boolean, previous?: JobVersion) =>
    request<JobVersion>("save", { definition, enabled, ...(previous && { previous }) }),
  create: (definition: TaskDefinition, creationId: string, expectedBackend: BackendIdentity) =>
    creationReceipt("save", creationId, { definition, enabled: true, creationId, expectedBackend }),
  abandonCreation: (id: string) => creationReceipt("save", id, { abandonCreationId: id }),
  enable: (job: JobVersion, enabled: boolean) => request<JobVersion>("enable", { id: job.id, version: job.version, enabled }),
  run: (jobId: string, requestKey: string, deliver = false) =>
    request<{ run: ScheduledRun }>("run", { jobId, requestKey, ...(deliver && { deliver }) }),
  stop: (runId: string) => request("stop", { runId }),
  confirmInterruption: (runId: string) => request("confirmInterruption", { runId, confirmed: true }),
  delete: (job: JobVersion) => request("delete", job),
  pause: (paused: boolean) => request("pause", { paused }),
  deliveryTargets: () => request<{ targets: DeliveryTarget[] }>("deliveryTargets"),
  retryDelivery: (runId: string) => request("retryDelivery", { runId }),
}

export function currentScheduleBackend(config: ScheduleConnection): BackendIdentity | null {
  if (isAutoApiBaseUrl(config.apiBaseUrl)) return { kind: "managed", brandId: APP_BRAND.brandId }
  try {
    return {
      kind: "custom", brandId: APP_BRAND.brandId,
      baseUrl: normalizeCustomOpenCodeUrl(config.apiBaseUrl), username: config.apiUsername || "opencode",
    }
  } catch {
    return null
  }
}

/** A task or history link must resolve on its original backend. */
export function isCurrentScheduleBackend(
  identity: BackendIdentity | string | null | undefined,
  config: ScheduleConnection,
): boolean {
  if (!identity) return false
  try {
    const target = typeof identity === "string" ? JSON.parse(identity) as BackendIdentity : identity
    const current = currentScheduleBackend(config)
    return current !== null && target.brandId === current.brandId && (current.kind === "managed"
      ? target.kind === "managed"
      : target.kind === "custom" && target.baseUrl === current.baseUrl && target.username === current.username)
  } catch {
    return false
  }
}

export function scheduledMode(definition: Pick<ScheduledJobSummary["definition"], "agentId" | "mode">): ScheduledMode {
  if (definition.mode.kind === "team") return "team"
  return definition.agentId === OPENCODE_DEFAULT_AGENT_ID ? "opencode" : "external"
}

function pendingInteractions(run: ScheduledRun): { sessionId?: string; deadlineAt?: number }[] {
  try {
    const refs: unknown = run.pending_interactions ? JSON.parse(run.pending_interactions) : []
    if (Array.isArray(refs)) return refs.filter((ref) => ref && typeof ref === "object")
  } catch {
    // The original conversation can still be opened when pending metadata is unavailable.
  }
  return []
}

export function pendingConversationIds(run: ScheduledRun): string[] {
  const original = run.session_id
  if (!original) return []
  const ids = pendingInteractions(run).map(({ sessionId }) => sessionId || original)
    .filter((id) => typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id))
  return ids.length ? [...new Set(ids)] : [original]
}

export function scheduledReplyDeadline(run: ScheduledRun): number | undefined {
  if (run.waiting_since === null) return
  const waitLimit = run.interaction_deadline ?? run.waiting_since + Math.max(0, 30 * 60_000 - run.waiting_ms)
  if (run.mode_kind !== "team") return waitLimit
  const deadlines = pendingInteractions(run).flatMap(({ deadlineAt }) =>
    typeof deadlineAt === "number" && Number.isFinite(deadlineAt) && deadlineAt > 0 ? [deadlineAt] : [])
  if (deadlines.length) return Math.min(waitLimit, ...deadlines)
}
