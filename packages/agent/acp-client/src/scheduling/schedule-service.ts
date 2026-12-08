import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { ApiError, createApiClient } from "@agent/api-client"
import { runtimeBrandContext } from "@agent/brand/node"
import { OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import type { createScheduledChatBackends } from "./chat-backends"
import {
  type OpenCodeBackendIdentity,
  type ResolvedOpenCodeProfile,
  OpenCodeProfileError,
  resolveOpenCodeProfile,
  resolveOpenCodeProfileForRun,
  resolveOpenCodeProfileForTask,
  sameOpenCodeIdentity,
} from "./opencode-profile"
import { observeOpenCodeRun, type EngineTiming, type RunObservation } from "./observe-opencode-run"
import { managedEngineExited, managedEngineGeneration } from "./managed-engine"
import { OpenCodePreparationError, prepareOpenCodeTurn, validatePreparedProfile, validateScheduledOpenCodeConfiguration } from "./prepare-opencode-turn"
import { createScheduledDelivery, type ScheduledDelivery } from "./schedule-delivery"
import { ScheduleStore, ScheduleStoreError, validateScheduleNextTime, type JobVersion, type RunStopReason, type ScheduleCreationReceipt, type ScheduledRun, type TaskDefinition } from "./schedule-store"
import { startDueRun, TaskBackendUnboundError, type PreparedTurn } from "./start-due-run"

type ScheduleMode = "opencode" | "external" | "team"
type SchedulerStatus = { state: "ready" | "unavailable"; reason?: string; supportedModes?: ScheduleMode[]; supportsCreationId?: true; supportsCreationRecovery?: true }
type SubmittedDefinition = Omit<TaskDefinition, "backendIdentity"> & { backendIdentity?: unknown }
type ChatBackends = ReturnType<typeof createScheduledChatBackends>

function taskMode(definition: Pick<TaskDefinition, "mode" | "agentId">): ScheduleMode {
  if (definition.mode.kind === "team") return "team"
  return definition.agentId === OPENCODE_DEFAULT_AGENT_ID ? "opencode" : "external"
}

function usesSharedBackend(run: ScheduledRun): boolean {
  return run.mode_kind === "team" || run.agent_id?.startsWith("acp:") === true
}

function isCustomOpenCodeRun(run: ScheduledRun): boolean {
  const single = run.mode_kind === "single" && run.agent_id === OPENCODE_DEFAULT_AGENT_ID
  // Early ledgers pinned the OpenCode connection before storing the agent and mode.
  const legacySingle = run.mode_kind === null && run.agent_id === null
  if ((!single && !legacySingle) || !run.backend_identity || !run.session_id || !run.message_id || !run.workspace) return false
  try {
    const identity = JSON.parse(run.backend_identity) as OpenCodeBackendIdentity | null
    return identity?.kind === "custom" && typeof identity.brandId === "string" &&
      typeof identity.baseUrl === "string" && typeof identity.username === "string"
  } catch {
    return false
  }
}

function hasExecutionEvidence(run: ScheduledRun, observation: RunObservation | undefined): boolean {
  return !!observation && (typeof observation === "string" || !observation.idle || !isCustomOpenCodeRun(run))
}

interface Dependencies {
  availabilityIssue(): string | null
  prepare(
    definition: TaskDefinition,
    profile?: ResolvedOpenCodeProfile,
    revalidate?: () => ResolvedOpenCodeProfile,
  ): Promise<PreparedTurn>
  reconcile(run: ScheduledRun): Promise<RunObservation | undefined>
  hasConfiguredAgent?(id: string): boolean
  canStopSubmitted?(run: ScheduledRun): boolean
  canConfirmInterruption?(run: ScheduledRun): Promise<boolean>
  stopSubmitted?(run: ScheduledRun): Promise<"requested" | "not_active" | "conflict">
  delivery?: ScheduledDelivery
  supportedModes?: ScheduleMode[]
  now?: () => number
  routing?: {
    current(): ResolvedOpenCodeProfile
    resolve(identity: OpenCodeBackendIdentity): ResolvedOpenCodeProfile
  }
}

const MAX_WAKE_DELAY_MS = 30_000
const RECONCILE_INTERVAL_MS = 2_000
const ACTIVE_BUDGET_MS = 15 * 60_000
const WAIT_BUDGET_MS = 30 * 60_000

function timedOut(run: ScheduledRun, now: number, engine?: EngineTiming): RunStopReason | undefined {
  if (engine?.state === "expired" || engine?.terminalReason === "interaction_timeout") return "interaction_timeout"
  const ongoingWait = run.waiting_since === null ? 0 : Math.max(0, now - run.waiting_since)
  const waiting = engine?.waitedMs ?? (run.waiting_ms + ongoingWait)
  if (!engine && run.waiting_since !== null && waiting >= WAIT_BUDGET_MS) return "interaction_timeout"
  if (run.submitted_at !== null && now - run.submitted_at - waiting >= ACTIVE_BUDGET_MS) return "execution_timeout"
}

export class ScheduleService {
  readonly now: () => number
  private started = false
  private wakePending = false
  private timer?: ReturnType<typeof setTimeout>
  private active?: Promise<void>
  private closing?: Promise<void>
  private storageIssue = false
  private readonly recoveredRunId?: string

  constructor(readonly store: ScheduleStore, private readonly dependencies: Dependencies) {
    this.now = dependencies.now ?? Date.now
    store.recoverUnsubmitted()
    this.recoveredRunId = store.submitted()?.id
  }

  status(): SchedulerStatus {
    const reason = this.closing ? "scheduler_unavailable"
      : this.storageIssue ? "storage_unavailable"
      : this.dependencies.availabilityIssue()
    const status: SchedulerStatus = reason ? { state: "unavailable", reason } : {
      state: "ready", supportsCreationId: true, supportsCreationRecovery: true,
    }
    if (this.dependencies.supportedModes) status.supportedModes = this.dependencies.supportedModes
    return status
  }

  supports(definition: Pick<TaskDefinition, "mode" | "agentId" | "attachmentIds">): boolean {
    if (definition.attachmentIds?.length) return false
    if (definition.agentId !== OPENCODE_DEFAULT_AGENT_ID && !definition.agentId.startsWith("acp:")) return false
    return (this.dependencies.supportedModes ?? ["opencode"]).includes(taskMode(definition))
  }

  save(input: SubmittedDefinition, enabled: boolean, previous?: JobVersion): JobVersion {
    return this.store.save(this.bindDefinition(input), enabled, this.now(), previous)
  }

  async create(id: string, input: SubmittedDefinition, expectedBackend?: OpenCodeBackendIdentity): Promise<ScheduleCreationReceipt> {
    const existing = this.store.creationReceipt(id)
    if (existing.state !== "missing") return existing
    try {
      const routing = this.dependencies.routing
      const profile = routing?.current()
      if (expectedBackend && (!profile || !sameOpenCodeIdentity(expectedBackend, profile.identity))) {
        throw new OpenCodePreparationError("profile_changed", "The configured OpenCode profile has changed")
      }
      if (input.deliveryTargetId) {
        await this.verifyDeliveryTarget(input.deliveryTargetId)
        if (profile && routing) validatePreparedProfile(profile, () => routing.current())
      }
      const definition = this.bindDefinition(input, profile?.identity)
      this.validateCreationRoster(definition)
      if (profile && routing && definition.agentId === OPENCODE_DEFAULT_AGENT_ID) {
        await validateScheduledOpenCodeConfiguration(definition, profile)
        validatePreparedProfile(profile, () => routing.current())
        this.validateCreationRoster(definition)
      }
      return this.store.create(id, this.now(), () => definition)
    } catch (error) {
      // Validation waits on other processes. A competing request may already have committed this ID.
      const committed = this.store.creationReceipt(id)
      if (committed.state !== "missing") return committed
      validateScheduleNextTime(input.schedule, this.now(), true)
      throw error
    }
  }

  private validateCreationRoster({ agentId, mode }: TaskDefinition): void {
    if (mode.kind === "team" && mode.memberIds.length === 0) {
      throw new OpenCodePreparationError("team_unavailable", "The Team has no configured members")
    }
    const agents = mode.kind === "team" ? [agentId, ...mode.memberIds] : [agentId]
    if (agents.some((id) => id !== OPENCODE_DEFAULT_AGENT_ID && !this.dependencies.hasConfiguredAgent?.(id))) {
      throw new OpenCodePreparationError("agent_unavailable", "A selected Agent is no longer configured")
    }
  }

  private bindDefinition(input: SubmittedDefinition, backendIdentity = this.dependencies.routing?.current().identity): TaskDefinition {
    const { backendIdentity: _untrustedBinding, ...definition } = input
    if (backendIdentity?.kind === "custom" && definition.mode.kind === "team" &&
        (definition.agentId === OPENCODE_DEFAULT_AGENT_ID || definition.mode.memberIds.includes(OPENCODE_DEFAULT_AGENT_ID))) {
      throw new ScheduleStoreError("team_unavailable", "Scheduled OpenCode Team turns require the managed service")
    }
    return { ...definition, ...(backendIdentity && { backendIdentity }) }
  }

  requestStop(id: string): void {
    this.store.requestStop(id, this.dependencies.canStopSubmitted)
    this.wake()
  }

  async confirmInterruption(id: string): Promise<void> {
    const run = this.store.recoveryRun()
    if (this.closing || !run || run.id !== id || run.id !== this.recoveredRunId) {
      throw new ScheduleStoreError("recovery_unavailable", "The scheduled run is not awaiting recovery confirmation")
    }
    const observation = await this.dependencies.reconcile(run).catch(() => undefined)
    if (this.closing || hasExecutionEvidence(run, observation) ||
        !await this.dependencies.canConfirmInterruption?.(run).catch(() => false)) {
      this.wake()
      throw new ScheduleStoreError("recovery_unavailable", "The scheduled run is not awaiting recovery confirmation")
    }
    if (this.closing) throw new ScheduleStoreError("recovery_unavailable", "The scheduler is shutting down")
    this.store.confirmInterruption(id, this.now())
    this.wake()
  }

  listDeliveryTargets() {
    return this.dependencies.delivery?.list() ?? Promise.resolve([])
  }

  async verifyDeliveryTarget(id: string): Promise<void> {
    if (!(await this.listDeliveryTargets()).some((target) => target.id === id)) {
      throw new ScheduleStoreError("delivery_target_invalid", "The selected delivery target is unavailable")
    }
  }

  retryDelivery(id: string): void {
    if (!this.dependencies.delivery) throw new ScheduleStoreError("delivery_unavailable", "Scheduled delivery is unavailable")
    this.store.retryDelivery(id)
    this.wake()
  }

  start(): void {
    if (this.started || this.closing) return
    this.started = true
    this.wake()
  }

  wake(): void {
    if (!this.started || this.closing) return
    if (this.active) {
      this.wakePending = true
      return
    }
    this.arm(0)
  }

  tick(): Promise<void> {
    if (this.closing) return Promise.resolve()
    if (this.active) return this.active
    this.active = this.step().catch(() => {
      this.storageIssue = true
    }).finally(() => {
      this.active = undefined
      this.armNext()
    })
    return this.active
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.started = false
    clearTimeout(this.timer)
    this.closing = Promise.resolve(this.active).then(() => this.store.close())
    return this.closing
  }

  private async step(): Promise<void> {
    const submitted = this.store.submitted()
    if (submitted) await this.trackSubmitted(submitted)
    if (this.closing) return
    await this.deliverOne()
    if (this.closing || this.dependencies.availabilityIssue()) return
    await startDueRun(this.store, (definition) => {
      const routing = this.dependencies.routing
      if (!routing) return this.dependencies.prepare(definition)
      const identity = definition.backendIdentity
      if (!identity) throw new TaskBackendUnboundError()
      const resolve = () => routing.resolve(identity)
      return this.dependencies.prepare(definition, resolve(), resolve)
    }, this.now, () => !this.closing)
    this.storageIssue = false
  }

  private async deliverOne(): Promise<void> {
    const delivery = this.dependencies.delivery
    if (!delivery) return
    const run = this.store.claimDelivery()
    if (!run?.delivery_target_id) return
    const text = await delivery.readResult(run).catch(() => undefined)
    if (!text) {
      this.store.finishDelivery(run.id, "failed")
      return
    }
    const state = await delivery.send(run.delivery_target_id, text).catch(() => "unknown" as const)
    this.store.finishDelivery(run.id, state)
  }

  private async trackSubmitted(run: ScheduledRun): Promise<void> {
    const observation = await this.dependencies.reconcile(run).catch(() => undefined)
    const now = this.now()
    if (typeof observation === "string") {
      if (observation === "engine_interrupted") {
        this.store.finish(run.id, "interrupted", "engine_restarted", now)
      } else if (observation === "interaction_timeout") {
        this.store.finish(run.id, "timed_out", "interaction_timeout", now)
      } else if (observation === "aborted") {
        const cause = this.store.submitted()?.stop_reason ?? null
        this.store.finish(run.id, cause && cause !== "user_stop" ? "timed_out" : "stopped", cause, now)
      } else {
        this.store.finish(run.id, observation, null, now)
      }
      return
    }
    if (observation?.pending) {
      if (observation.engine) this.store.recordEngineWaiting(run.id, observation.pending, observation.engine, now)
      else this.store.recordPendingInteractions(run.id, observation.pending, now)
    }
    if (!hasExecutionEvidence(run, observation) && run.id === this.recoveredRunId && this.dependencies.canConfirmInterruption &&
        (usesSharedBackend(run) || isCustomOpenCodeRun(run))) {
      this.store.recordUnverifiedRestart(run.id)
      return
    }
    if (observation && run.reason === "restart_unverified") this.store.clearUnverifiedRestart(run.id)
    const current = this.store.submitted()
    if (!current || current.id !== run.id || this.closing) return
    const timeout = current.stop_requested ? undefined : timedOut(current, now, observation?.engine)
    if (timeout) this.store.recordStopIntent(current.id, timeout)
    if ((!timeout && !current.stop_requested) || current.reason === "stopping") return
    if (!this.dependencies.canStopSubmitted?.(current) || !this.dependencies.stopSubmitted) {
      this.store.recordStopStatus(current.id, "stop_unavailable")
      return
    }
    // An acknowledgement or a missing active turn cannot release capacity. Lost
    // acknowledgements retry only the guarded operation against this same message.
    const result = await this.dependencies.stopSubmitted(current).catch(() => undefined)
    this.store.recordStopStatus(current.id, result === "requested" ? "stopping" : "stop_unknown")
  }

  private armNext(): void {
    if (!this.started || this.closing) return
    if (this.wakePending) {
      this.wakePending = false
      this.arm(0)
      return
    }
    try {
      const nextDue = this.store.nextWakeAt(Boolean(this.dependencies.delivery))
      const submitted = this.store.submitted()
      if (!submitted && nextDue === null) return
      const delay = this.status().state === "unavailable" ? MAX_WAKE_DELAY_MS
        : submitted ? RECONCILE_INTERVAL_MS
        : Math.min(MAX_WAKE_DELAY_MS, Math.max(0, nextDue! - this.now()))
      this.arm(delay)
    } catch {
      this.storageIssue = true
      this.arm(MAX_WAKE_DELAY_MS)
    }
  }

  private arm(delay: number): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.tick() }, delay)
  }
}

function profileIssue(): string | null {
  try {
    resolveOpenCodeProfile()
    return null
  } catch (error) {
    return error instanceof OpenCodeProfileError ? error.code : "profile_invalid"
  }
}

async function reconcileOpenCode(run: ScheduledRun): Promise<RunObservation | undefined> {
  if (!run.backend_identity || !run.session_id || !run.message_id || !run.workspace) return
  const identity = JSON.parse(run.backend_identity) as OpenCodeBackendIdentity
  const profile = resolveOpenCodeProfileForRun(identity)
  const api = createApiClient({ ...profile.connection, workingDirectory: run.workspace, timeoutMs: 4000 })
  // A missing authoritative snapshot can conceal a still-live child. An old
  // ledger entry from before marked admission still uses the original REST proof.
  let engine: EngineTiming | undefined
  if (run.engine_deadline === 1) {
    try {
      engine = await api.getScheduledTurn(run.session_id, run.message_id)
    } catch (error) {
      const current = managedEngineGeneration(profile.connection.baseUrl)
      if (!(error instanceof ApiError && error.status === 404) || !run.engine_generation || !current ||
          current === run.engine_generation) throw error
      const terminal = await observeOpenCodeRun(api, run.session_id, run.message_id).catch(() => undefined)
      if (typeof terminal === "string") return terminal
      // The native registry now attests a different owned process and that
      // process reports no admitted turn. Retire this intent without replay.
      return managedEngineExited(run.engine_generation) ? "engine_interrupted" : undefined
    }
  }
  return observeOpenCodeRun(api, run.session_id, run.message_id, engine)
}

function canStopManagedRun(run: ScheduledRun): boolean {
  if (!run.backend_identity || !run.session_id || !run.message_id || !run.workspace) return false
  return (JSON.parse(run.backend_identity) as OpenCodeBackendIdentity).kind === "managed"
}

async function stopManagedRun(run: ScheduledRun) {
  const identity = JSON.parse(run.backend_identity!) as OpenCodeBackendIdentity
  const profile = resolveOpenCodeProfileForRun(identity)
  const api = createApiClient({ ...profile.connection, workingDirectory: run.workspace!, timeoutMs: 4000 })
  return api.abortTurn(run.session_id!, run.message_id!)
}

/** A current busy status independently vetoes confirmation even if the turn snapshot is unavailable. */
async function isOpenCodeSessionBusy(run: ScheduledRun): Promise<boolean> {
  if (!run.backend_identity || !run.session_id || !run.workspace) return false
  const identity = JSON.parse(run.backend_identity) as OpenCodeBackendIdentity
  const profile = resolveOpenCodeProfileForRun(identity)
  const api = createApiClient({ ...profile.connection, workingDirectory: run.workspace, timeoutMs: 4000 })
  const status = (await api.getSessionStatuses())[run.session_id]?.type
  return status === "busy" || status === "retry"
}

export function openManagedScheduleService(deliveryControl?: string, chatBackends?: ChatBackends): ScheduleService {
  const context = runtimeBrandContext()
  if (!context) throw new Error("Scheduling requires a managed host")
  const dir = join(context.dataRoot, "scheduling")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory() || dirname(realpathSync(dir)) !== realpathSync(context.dataRoot)) {
    throw new Error("Invalid scheduling directory")
  }
  const path = join(dir, "schedules.sqlite")
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing && !existing.isFile()) throw new Error("Invalid scheduling database path")
  const store = new ScheduleStore(path)
  try {
    chatBackends?.attachRecoveryStore(store)
    const delivery = deliveryControl ? createScheduledDelivery(deliveryControl) : undefined
    return new ScheduleService(store, {
      availabilityIssue: profileIssue,
      hasConfiguredAgent: chatBackends?.hasConfiguredAgent,
      prepare: (definition, profile, revalidate) => chatBackends && profile && taskMode(definition) !== "opencode"
        ? chatBackends.prepare(definition, profile, revalidate) : prepareOpenCodeTurn(definition, profile, revalidate),
      reconcile: (run) => chatBackends && usesSharedBackend(run)
        ? chatBackends.observe(run, undefined, () => reconcileOpenCode(run)) : reconcileOpenCode(run),
      canStopSubmitted: (run) => chatBackends && usesSharedBackend(run) ? chatBackends.canStop(run) : canStopManagedRun(run),
      canConfirmInterruption: async (run) => {
        if (usesSharedBackend(run)) {
          return chatBackends?.canConfirmInterruption(run, () => isOpenCodeSessionBusy(run)) ?? false
        }
        if (!isCustomOpenCodeRun(run)) return false
        // Only the current credentials for the pinned custom identity can check
        // the original session. Otherwise the user must verify it independently.
        return !(await isOpenCodeSessionBusy(run).catch(() => false))
      },
      stopSubmitted: (run) => chatBackends && usesSharedBackend(run)
        ? chatBackends.stop(run, undefined, () => stopManagedRun(run)) : stopManagedRun(run),
      supportedModes: chatBackends ? ["opencode", "external", "team"] : ["opencode"],
      delivery: delivery && { ...delivery, async readResult(run) {
        return chatBackends?.readResult(run) ?? delivery.readResult(run)
      } },
      routing: { current: resolveOpenCodeProfile, resolve: resolveOpenCodeProfileForTask },
    })
  } catch (error) {
    store.close()
    throw error
  }
}
