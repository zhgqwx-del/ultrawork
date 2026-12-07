import { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, relative } from "node:path"
import { nextScheduleTime, occurrencesDue, scheduleStartDeadline, type Schedule } from "./schedule-time"
import type { OpenCodeBackendIdentity } from "./opencode-profile"

export interface TaskDefinition {
  title: string
  prompt: string
  workspace: string
  agentId: string
  mode: { kind: "single" } | { kind: "team"; memberIds: string[] }
  model?: string
  attachmentIds?: string[]
  deliveryTargetId?: string
  /** The endpoint/account last authorized by an explicit task save. */
  backendIdentity?: OpenCodeBackendIdentity
  schedule: Schedule
}

export interface JobVersion {
  id: string
  version: number
}

export type ScheduleCreationReceipt =
  | { state: "missing" | "deleted"; id: string }
  | (JobVersion & {
      state: "saved"
      enabled: boolean
      nextDue: number | null
      autoPaused: boolean
      title: string
      timeZone: string
    })

interface Job extends JobVersion {
  definition: string
  enabled: number
  deleted: number
  next_due: number | null
  watermark: number | null
  failures: number
  pause_reason: string | null
}

type RunState = "queued" | "starting" | "submitted" | "skipped" | "stopped" |
  "interrupted" | "completed" | "failed" | "timed_out"

export type RunStopReason = "user_stop" | "interaction_timeout" | "execution_timeout"
export type DeliveryState = "pending" | "sending" | "sent" | "failed" | "unknown"
type StopStatus = "stop_requested" | "stopping" | "stop_unknown" | "stop_unavailable"
const NEEDS_REPAIR = new Set([
  "agent_unavailable", "model_unavailable", "profile_changed", "profile_unbound", "team_unavailable",
  "trial_consent_required", "unsupported_task", "workspace_unavailable",
])
const JOB_PAGE_SIZE = 40
const WAITING_FOR_INTERACTION = "state = 'submitted' AND waiting_since IS NOT NULL AND stop_requested = 0 AND reason IS NOT 'restart_unverified'"
const LOCAL_WORKSPACE = `(substr(agent_id, 1, 4) = 'acp:' OR CASE WHEN json_valid(backend_identity)
  THEN json_extract(backend_identity, '$.kind') = 'managed' ELSE 0 END)`

async function canonicalWorkspace(workspace: string): Promise<string | undefined> {
  if (!isAbsolute(workspace)) return
  try {
    const canonical = await realpath(workspace)
    if ((await stat(canonical)).isDirectory()) return canonical
  } catch {
    // A moved or inaccessible directory cannot prove an alias match.
  }
}

export interface PendingInteractionRef {
  kind: "permission" | "question"
  id: string
  sessionId?: string
  deadlineAt?: number
}

/** The child binding is committed before its prompt can run. */
export interface ScheduledTeamChild {
  sessionId: string
  agentId: string
  messageId?: string
  engineGeneration?: string
}

export interface ScheduledRun {
  id: string
  job_id: string
  job_title: string | null
  agent_id: string | null
  mode_kind: TaskDefinition["mode"]["kind"] | null
  delivery_target_id: string | null
  delivery_state: DeliveryState | null
  version: number
  scheduled_at: number | null
  request_key: string | null
  accepted_at: number
  deadline: number
  state: RunState
  reason: string | null
  missed_through: number | null
  session_id: string | null
  message_id: string | null
  workspace: string | null
  backend_identity: string | null
  engine_deadline: number
  engine_generation: string | null
  stop_requested: number
  stop_reason: RunStopReason | null
  submitted_at: number | null
  waiting_since: number | null
  waiting_ms: number
  interaction_deadline: number | null
  pending_interactions: string | null
}

export class ScheduleStoreError extends Error {
  constructor(readonly code: "version_changed" | "not_found" | "run_active" | "invalid_schedule" |
    "active_stop_unavailable" | "delivery_unavailable" | "delivery_target_invalid" | "recovery_unavailable" | "team_unavailable", message: string) {
    super(message)
  }
}

export function validateScheduleNextTime(schedule: Schedule, now: number, enabled: boolean): number | null {
  let nextDue: number | null
  try {
    nextDue = nextScheduleTime(schedule, now)
  } catch {
    throw new ScheduleStoreError("invalid_schedule", "Invalid schedule date, time or time zone")
  }
  if (enabled && nextDue === null) {
    throw new ScheduleStoreError("invalid_schedule", "One-time schedule needs a future date")
  }
  return nextDue
}

interface SubmissionTarget {
  workspace: string
  backendIdentity: OpenCodeBackendIdentity
  engineDeadline?: boolean
  engineGeneration?: string
}

/** Open one database per brand under the host's data lease. */
export class ScheduleStore {
  private readonly db: Database

  constructor(path: string) {
    this.db = new Database(path)
    try {
      const versionQuery = this.db.query<{ user_version: number }, []>("PRAGMA user_version")
      const previousVersion = versionQuery.get()?.user_version
      if (previousVersion === undefined || previousVersion < 0 || previousVersion > 11) {
        throw new Error("Unsupported schedule database version")
      }
      this.db.exec("PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL")
      this.db.transaction(() => {
        const version = versionQuery.get()?.user_version
        if (version === undefined || version < 0 || version > 11) {
          throw new Error("Unsupported schedule database version")
        }
        if (version === 1) {
          this.db.exec(`
            ALTER TABLE runs ADD COLUMN workspace TEXT;
            ALTER TABLE runs ADD COLUMN backend_identity TEXT;
          `)
        }
        if (version === 1 || version === 2) {
          this.db.exec(`
            ALTER TABLE runs ADD COLUMN submitted_at INTEGER;
            ALTER TABLE runs ADD COLUMN waiting_since INTEGER;
            ALTER TABLE runs ADD COLUMN waiting_ms INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE runs ADD COLUMN pending_interactions TEXT;
          `)
        }
        if (version > 0 && version < 4) this.db.exec("ALTER TABLE runs ADD COLUMN stop_reason TEXT")
        if (version > 0 && version < 5) this.db.exec(`
          ALTER TABLE runs ADD COLUMN job_title TEXT;
          ALTER TABLE runs ADD COLUMN agent_id TEXT;
          ALTER TABLE runs ADD COLUMN mode_kind TEXT;
        `)
        if (version > 0 && version < 6) this.db.exec(`
          ALTER TABLE runs ADD COLUMN delivery_target_id TEXT;
          ALTER TABLE runs ADD COLUMN delivery_state TEXT;
        `)
        if (version > 0 && version < 7) this.db.exec("ALTER TABLE runs ADD COLUMN interaction_deadline INTEGER")
        if (version > 0 && version < 8) this.db.exec("ALTER TABLE runs ADD COLUMN engine_deadline INTEGER NOT NULL DEFAULT 0")
        if (version > 0 && version < 9) this.db.exec("ALTER TABLE runs ADD COLUMN engine_generation TEXT")
        if (version > 0 && version < 10) this.db.exec(`
          CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, version INTEGER NOT NULL, definition TEXT NOT NULL,
            enabled INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, next_due INTEGER, watermark INTEGER);
          ALTER TABLE jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE jobs ADD COLUMN pause_reason TEXT;
        `)
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY, version INTEGER NOT NULL, definition TEXT NOT NULL,
          enabled INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
          next_due INTEGER, watermark INTEGER, failures INTEGER NOT NULL DEFAULT 0, pause_reason TEXT
        );
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, job_id TEXT NOT NULL, version INTEGER NOT NULL,
          job_title TEXT, agent_id TEXT, mode_kind TEXT,
          delivery_target_id TEXT, delivery_state TEXT,
          scheduled_at INTEGER, request_key TEXT, accepted_at INTEGER NOT NULL,
          deadline INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, missed_through INTEGER,
          session_id TEXT, message_id TEXT, workspace TEXT, backend_identity TEXT,
          engine_deadline INTEGER NOT NULL DEFAULT 0,
          engine_generation TEXT,
          stop_requested INTEGER NOT NULL DEFAULT 0, stop_reason TEXT,
          submitted_at INTEGER, waiting_since INTEGER, waiting_ms INTEGER NOT NULL DEFAULT 0,
          pending_interactions TEXT, interaction_deadline INTEGER,
          UNIQUE(job_id, scheduled_at), UNIQUE(job_id, request_key)
        );
        CREATE INDEX IF NOT EXISTS jobs_due ON jobs(next_due) WHERE enabled = 1 AND deleted = 0;
        CREATE INDEX IF NOT EXISTS runs_queue ON runs(state, accepted_at);
        CREATE INDEX IF NOT EXISTS runs_workspace ON runs(workspace) WHERE session_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS runs_team_session ON runs(session_id) WHERE mode_kind = 'team';
        CREATE INDEX IF NOT EXISTS runs_delivery ON runs(delivery_state) WHERE delivery_state = 'pending';
        CREATE TABLE IF NOT EXISTS schedule_settings (
          id INTEGER PRIMARY KEY CHECK(id = 1), auto_paused INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS scheduled_team_recovery (
          run_id TEXT PRIMARY KEY, children TEXT NOT NULL
        );
        INSERT OR IGNORE INTO schedule_settings VALUES (1, 0);
        PRAGMA user_version = 11;
      `)
      }).immediate()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  save(definition: TaskDefinition, enabled: boolean, now: number, previous?: JobVersion): JobVersion {
    return this.db.transaction(() => {
      const job = previous && this.job(previous.id)
      if (previous && (!job || job.version !== previous.version)) {
        throw new ScheduleStoreError("version_changed", "Schedule version changed")
      }
      const id = job?.id ?? randomUUID()
      const version = (job?.version ?? 0) + 1
      const next = validateScheduleNextTime(definition.schedule, Math.max(now, job?.watermark ?? now), enabled)
      this.db.query(`
        INSERT INTO jobs (id, version, definition, enabled, next_due) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET version = excluded.version, definition = excluded.definition,
          enabled = excluded.enabled, next_due = excluded.next_due, failures = 0, pause_reason = NULL
      `).run(id, version, JSON.stringify(definition), Number(enabled), enabled ? next : null)
      if (job) this.invalidatePending(id, "changed")
      return { id, version }
    }).immediate()
  }

  create(id: string, now: number, bindDefinition: () => TaskDefinition): ScheduleCreationReceipt {
    return this.db.transaction(() => {
      const existing = this.creationReceipt(id)
      if (existing.state !== "missing") return existing
      const definition = bindDefinition()
      const nextDue = validateScheduleNextTime(definition.schedule, now, true)
      // A retry must never take the versioned edit path or replace a tombstone.
      this.db.query("INSERT INTO jobs (id, version, definition, enabled, next_due) VALUES (?, 1, ?, 1, ?)")
        .run(id, JSON.stringify(definition), nextDue)
      return this.creationReceipt(id)
    }).immediate()
  }

  abandonCreation(id: string): ScheduleCreationReceipt {
    return this.db.transaction(() => {
      const existing = this.creationReceipt(id)
      if (existing.state !== "missing") return existing
      // A timed-out request may still be in preflight. The v11 deleted row
      // keeps that ID unavailable when it attempts to commit, even after rollback.
      this.db.query(`INSERT INTO jobs (id, version, definition, enabled, deleted, pause_reason)
        VALUES (?, 1, '{}', 0, 1, 'creation_abandoned')`).run(id)
      return { state: "deleted" as const, id }
    }).immediate()
  }

  creationReceipt(id: string): ScheduleCreationReceipt {
    const job = this.db.query<Job & { auto_paused: number }, [string]>(`
      SELECT jobs.*, (SELECT auto_paused FROM schedule_settings WHERE id = 1) AS auto_paused
      FROM jobs WHERE id = ?
    `).get(id)
    if (!job) return { state: "missing", id }
    if (job.deleted === 1) return { state: "deleted", id }
    const { title, schedule: { timeZone } } = JSON.parse(job.definition) as TaskDefinition
    return {
      state: "saved", id, version: job.version, enabled: job.enabled === 1, nextDue: job.next_due,
      autoPaused: job.auto_paused === 1, title, timeZone,
    }
  }

  delete(previous: JobVersion): void {
    this.db.transaction(() => {
      const result = this.db.query(`
        UPDATE jobs SET deleted = 1, enabled = 0, next_due = NULL, version = version + 1
        WHERE id = ? AND version = ? AND deleted = 0
      `).run(previous.id, previous.version)
      if (!result.changes) throw new ScheduleStoreError("version_changed", "Schedule version changed")
      this.invalidatePending(previous.id, "deleted")
    }).immediate()
  }

  setEnabled(previous: JobVersion, enabled: boolean, now: number): JobVersion {
    return this.db.transaction(() => {
      const job = this.job(previous.id)
      if (!job || job.version !== previous.version) throw new ScheduleStoreError("version_changed", "Schedule version changed")
      if (job.enabled === Number(enabled)) return previous
      const { schedule } = JSON.parse(job.definition) as TaskDefinition
      const next = enabled ? nextScheduleTime(schedule, Math.max(now, job.watermark ?? now)) : null
      if (enabled && next === null) throw new ScheduleStoreError("invalid_schedule", "One-time schedule needs a future date")
      const version = job.version + 1
      this.db.query("UPDATE jobs SET enabled = ?, next_due = ?, version = ?, failures = 0, pause_reason = NULL WHERE id = ?")
        .run(Number(enabled), next, version, job.id)
      this.invalidatePending(job.id, enabled ? "changed" : "paused")
      return { id: job.id, version }
    }).immediate()
  }

  setAutoPaused(paused: boolean, now: number): void {
    this.db.transaction(() => {
      if (paused === this.autoPaused()) return
      this.db.query("UPDATE schedule_settings SET auto_paused = ? WHERE id = 1").run(Number(paused))
      if (paused) {
        this.db.query(`
          UPDATE runs SET state = 'skipped', reason = 'paused'
          WHERE scheduled_at IS NOT NULL AND state IN ('queued', 'starting')
        `).run()
        return
      }
      const jobs = this.db.query<Job, []>("SELECT * FROM jobs WHERE enabled = 1 AND deleted = 0").all()
      const advance = this.db.query("UPDATE jobs SET next_due = ? WHERE id = ?")
      for (const job of jobs) {
        const { schedule } = JSON.parse(job.definition) as TaskDefinition
        advance.run(nextScheduleTime(schedule, Math.max(now, job.watermark ?? now)), job.id)
      }
    }).immediate()
  }

  enqueueDue(now: number): number {
    return this.db.transaction(() => {
      if (this.autoPaused()) return 0
      this.expireQueue(now)
      const jobs = this.db.query<Job, [number]>(`
        SELECT * FROM jobs WHERE enabled = 1 AND deleted = 0 AND next_due <= ? ORDER BY next_due, id
      `).all(now)
      let queued = 0
      for (const job of jobs) {
        const { schedule } = JSON.parse(job.definition) as TaskDefinition
        const due = occurrencesDue(schedule, job.next_due!, now)!
        if (due.missed) {
          this.addRun(job, now, now, due.missed.first, null, "missed", due.missed.last)
        }
        const deadline = scheduleStartDeadline(schedule.kind, due.latest, now)
        const reason = now > deadline ? "missed" : this.hasActiveRun(job.id) ? "overlap" : null
        this.addRun(job, now, deadline, due.latest, null, reason)
        if (reason === null) queued++
        this.db.query("UPDATE jobs SET next_due = ?, watermark = ? WHERE id = ?")
          .run(due.next, due.latest, job.id)
      }
      return queued
    }).immediate()
  }

  enqueueManual(jobId: string, requestKey: string, now: number, deliver = false): ScheduledRun {
    return this.db.transaction(() => {
      const job = this.job(jobId)
      if (!job) throw new ScheduleStoreError("not_found", "Schedule not found")
      const existing = this.db.query<ScheduledRun, [string, string]>(
        "SELECT * FROM runs WHERE job_id = ? AND request_key = ?",
      ).get(jobId, requestKey)
      if (existing) return existing
      this.expireQueue(now)
      if (this.hasActiveRun(jobId)) throw new ScheduleStoreError("run_active", "Schedule already has an active run")
      const id = this.addRun(job, now, scheduleStartDeadline("manual", now, now), null, requestKey, null, null, deliver)
      return this.run(id)!
    }).immediate()
  }

  claim(now: number): { run: ScheduledRun; definition: TaskDefinition } | null {
    return this.db.transaction(() => {
      this.expireQueue(now)
      if (this.db.query("SELECT 1 FROM runs WHERE state IN ('starting', 'submitted') LIMIT 1").get()) return null
      const queued = this.db.query<ScheduledRun, []>(`
        SELECT * FROM runs WHERE state = 'queued'
        ORDER BY COALESCE(scheduled_at, accepted_at), rowid LIMIT 1
      `).get()
      if (!queued) return null
      const job = this.job(queued.job_id)!
      this.db.query("UPDATE runs SET state = 'starting' WHERE id = ?").run(queued.id)
      const run: ScheduledRun = { ...queued, state: "starting" }
      return { run, definition: JSON.parse(job.definition) as TaskDefinition }
    }).immediate()
  }

  recordSubmission(id: string, sessionId: string, messageId: string, now: number, target?: SubmissionTarget): boolean {
    return this.db.transaction(() => {
      const run = this.run(id)
      if (!run || run.state !== "starting") return false
      if (now > run.deadline) {
        this.db.query("UPDATE runs SET state = 'skipped', reason = 'capacity' WHERE id = ?").run(id)
        return false
      }
      const backend = target?.backendIdentity
      const backendIdentity = backend ? JSON.stringify(backend.kind === "custom"
        ? { kind: backend.kind, brandId: backend.brandId, baseUrl: backend.baseUrl, username: backend.username }
        : { kind: backend.kind, brandId: backend.brandId }) : null
      return this.db.query(`
        UPDATE runs SET state = 'submitted', session_id = ?, message_id = ?, workspace = ?, backend_identity = ?,
          submitted_at = ?, engine_deadline = ?, engine_generation = ?
        WHERE id = ?
      `).run(sessionId, messageId, target?.workspace ?? null, backendIdentity, now,
        Number(Boolean(target?.engineDeadline)), target?.engineGeneration ?? null, id).changes === 1
    }).immediate()
  }

  beginTeamRecovery(sessionId: string, messageId: string): void {
    const result = this.db.query(`INSERT INTO scheduled_team_recovery (run_id, children)
      SELECT id, '[]' FROM runs WHERE state = 'submitted' AND mode_kind = 'team'
        AND session_id = ? AND message_id = ?`).run(sessionId, messageId)
    if (result.changes !== 1) throw new Error("The scheduled Team no longer owns this run")
  }

  recordTeamChild(id: string, child: ScheduledTeamChild): void {
    this.db.transaction(() => {
      const children = this.teamChildren(id)
      if (!children || this.run(id)?.state !== "submitted") throw new Error("The scheduled Team no longer owns this run")
      this.db.query("UPDATE scheduled_team_recovery SET children = ? WHERE run_id = ?")
        .run(JSON.stringify([...children, child]), id)
    }).immediate()
  }

  teamChildren(id: string): ScheduledTeamChild[] | undefined {
    const row = this.db.query<{ children: string }, [string]>("SELECT children FROM scheduled_team_recovery WHERE run_id = ?").get(id)
    return row ? JSON.parse(row.children) : undefined
  }

  recordPendingInteractions(id: string, pending: readonly PendingInteractionRef[], now: number): void {
    if (pending.length) {
      const refs = JSON.stringify(pending)
      this.db.query(`
        UPDATE runs SET waiting_since = COALESCE(waiting_since, ?), pending_interactions = ?
        WHERE id = ? AND state = 'submitted' AND pending_interactions IS NOT ?
      `).run(now, refs, id, refs)
      return
    }
    this.db.query(`
      UPDATE runs SET waiting_ms = waiting_ms + MAX(0, ? - waiting_since),
        waiting_since = NULL, pending_interactions = NULL, interaction_deadline = NULL
      WHERE id = ? AND state = 'submitted' AND waiting_since IS NOT NULL
    `).run(now, id)
  }

  recordEngineWaiting(id: string, pending: readonly PendingInteractionRef[], engine: {
    state: string; waitedMs: number; deadlineAt?: number; waitingSince?: number;
  }, now: number): void {
    const started = engine.state === "waiting" ? engine.waitingSince ?? now : null
    const prior = Math.max(0, engine.waitedMs - (started === null ? 0 : Math.max(0, now - started)))
    const refs = pending.length ? JSON.stringify(pending) : null
    const deadline = started === null ? null : engine.deadlineAt ?? null
    this.db.query(`UPDATE runs SET waiting_since = ?, waiting_ms = ?, pending_interactions = ?, interaction_deadline = ?
      WHERE id = ? AND state = 'submitted' AND (waiting_since IS NOT ? OR waiting_ms IS NOT ?
        OR pending_interactions IS NOT ? OR interaction_deadline IS NOT ?)`)
      .run(started, prior, refs, deadline, id, started, prior, refs, deadline)
  }

  requestStop(id: string, canStopSubmitted?: (run: ScheduledRun) => boolean): void {
    this.db.transaction(() => {
      const run = this.run(id)
      if (!run) throw new ScheduleStoreError("not_found", "Scheduled run not found")
      if (run.state === "submitted") {
        if (!canStopSubmitted?.(run)) {
          throw new ScheduleStoreError("active_stop_unavailable", "The engine cannot stop only this submitted turn")
        }
        this.recordStopIntent(id, "user_stop")
        return
      }
      this.db.query(`
        UPDATE runs SET stop_requested = 1, stop_reason = 'user_stop', reason = 'user_stop', state = 'stopped'
        WHERE id = ? AND state IN ('queued', 'starting')
      `).run(id)
    }).immediate()
  }

  recordStopIntent(id: string, reason: RunStopReason): void {
    this.db.query(`
      UPDATE runs SET stop_requested = 1, stop_reason = ?, reason = 'stop_requested'
      WHERE id = ? AND state = 'submitted' AND stop_requested = 0
    `).run(reason, id)
  }

  recordStopStatus(id: string, status: StopStatus): void {
    this.db.query(`
      UPDATE runs SET reason = ? WHERE id = ? AND state = 'submitted' AND stop_requested = 1 AND reason IS NOT ?
    `).run(status, id, status)
  }

  recordUnknownSubmission(id: string): void {
    this.db.query("UPDATE runs SET reason = 'submission_unknown' WHERE id = ? AND state = 'submitted' AND stop_requested = 0")
      .run(id)
  }

  recordUnverifiedRestart(id: string): void {
    this.db.query(`UPDATE runs SET reason = 'restart_unverified' WHERE id = ? AND state = 'submitted'
      AND reason IS NOT 'restart_unverified'`).run(id)
  }

  clearUnverifiedRestart(id: string): void {
    this.db.query(`UPDATE runs SET reason = CASE WHEN stop_requested = 1 THEN 'stop_requested' ELSE NULL END
      WHERE id = ? AND state = 'submitted' AND reason = 'restart_unverified'`).run(id)
  }

  recoveryRun(): ScheduledRun | null {
    return this.db.query<ScheduledRun, []>(`SELECT * FROM runs WHERE state = 'submitted' AND reason = 'restart_unverified'
      LIMIT 1`).get()
  }

  confirmInterruption(id: string, now: number): void {
    this.db.transaction(() => {
      if (!this.run(id)) throw new ScheduleStoreError("not_found", "The scheduled run was not found")
      if (this.recoveryRun()?.id !== id || !this.finish(id, "interrupted", "restart_confirmed_interrupted", now)) {
        throw new ScheduleStoreError("recovery_unavailable", "The scheduled run is not awaiting recovery confirmation")
      }
    }).immediate()
  }

  /** Call after acquiring the brand lease. Submitted runs still require engine reconciliation. */
  recoverUnsubmitted(): void {
    this.db.query("UPDATE runs SET state = 'interrupted', reason = 'restart' WHERE state = 'starting'").run()
    this.db.query("UPDATE runs SET delivery_state = 'unknown' WHERE delivery_state = 'sending'").run()
  }

  /** A final local guard rejected the run before any prompt request was made. */
  finishUnsent(id: string, reason: "profile_changed" | "trial_consent_required"): void {
    this.db.transaction(() => {
      if (!this.finish(id, "failed", reason)) return
      this.db.query("UPDATE runs SET session_id = NULL, message_id = NULL WHERE id = ?").run(id)
    }).immediate()
  }

  /** The caller must have terminal evidence before releasing a submitted run. */
  finish(id: string, state: "completed" | "failed" | "stopped" | "interrupted" | "timed_out", reason: string | null, now?: number): boolean {
    return this.db.transaction(() => {
      const run = this.run(id)
      if (!run || (run.state !== "starting" && run.state !== "submitted")) return false
      this.db.query(`UPDATE runs SET state = ?, reason = ?, waiting_since = NULL,
        pending_interactions = NULL, interaction_deadline = NULL,
        waiting_ms = waiting_ms + COALESCE(MAX(0, ? - waiting_since), 0),
        delivery_state = CASE WHEN ? = 'completed' AND delivery_target_id IS NOT NULL THEN 'pending' ELSE delivery_state END
        WHERE id = ?`).run(state, reason, now ?? null, state, id)
      this.db.query("DELETE FROM scheduled_team_recovery WHERE run_id = ?").run(id)
      this.recordJobResult(run, state, reason)
      return true
    }).immediate()
  }

  private recordJobResult(run: ScheduledRun, state: RunState, reason: string | null): void {
    const job = this.job(run.job_id)
    if (!job?.enabled || job.version !== run.version) return
    let pause = state === "failed" && reason && NEEDS_REPAIR.has(reason) ? reason : null
    let failures = job.failures
    if (state === "completed") failures = 0
    if (run.scheduled_at !== null && (state === "timed_out" || (state === "failed" && run.submitted_at !== null)) &&
        (JSON.parse(job.definition) as TaskDefinition).schedule.kind !== "once") {
      failures++
      if (!pause && failures >= 3) pause = "failure_threshold"
    }
    if (pause || failures !== job.failures) {
      this.db.query(`UPDATE jobs SET failures = ?, pause_reason = ?, enabled = ?, next_due = ? WHERE id = ?`)
        .run(failures, pause, pause ? 0 : 1, pause ? null : job.next_due, job.id)
    }
  }

  claimDelivery(): ScheduledRun | null {
    return this.db.query<ScheduledRun, []>(`UPDATE runs SET delivery_state = 'sending'
      WHERE id = (SELECT id FROM runs WHERE delivery_state = 'pending' ORDER BY rowid LIMIT 1)
      RETURNING *`).get()
  }

  finishDelivery(id: string, state: "sent" | "failed" | "unknown"): void {
    this.db.query("UPDATE runs SET delivery_state = ? WHERE id = ? AND delivery_state = 'sending'").run(state, id)
  }

  retryDelivery(id: string): void {
    const changed = this.db.query(`UPDATE runs SET delivery_state = 'pending'
      WHERE id = ? AND state = 'completed' AND delivery_state IN ('failed', 'unknown')`).run(id).changes
    if (!changed) throw new ScheduleStoreError("delivery_unavailable", "This run has no retryable delivery")
  }

  history(jobId?: string): ScheduledRun[] {
    return jobId
      ? this.db.query<ScheduledRun, [string]>("SELECT * FROM runs WHERE job_id = ? ORDER BY rowid").all(jobId)
      : this.db.query<ScheduledRun, []>("SELECT * FROM runs ORDER BY rowid").all()
  }

  recentHistory(jobId: string | undefined, limit: number): ScheduledRun[] {
    return jobId
      ? this.db.query<ScheduledRun, [string, number]>(
        "SELECT * FROM runs WHERE job_id = ? ORDER BY rowid DESC LIMIT ?",
      ).all(jobId, limit)
      : this.db.query<ScheduledRun, [number]>("SELECT * FROM runs ORDER BY rowid DESC LIMIT ?").all(limit)
  }

  pendingRuns(jobId?: string): ScheduledRun[] {
    const filter = jobId ?? null
    return this.db.query<ScheduledRun, [string | null, string | null]>(`
      SELECT * FROM runs WHERE ${WAITING_FOR_INTERACTION} AND (? IS NULL OR job_id = ?)
      ORDER BY rowid DESC
    `).all(filter, filter)
  }

  async matchesLocalRunWorkspace(runId: string, workspace: string): Promise<boolean> {
    const original = this.db.query<{ workspace: string }, [string]>(`SELECT workspace FROM runs
      WHERE id = ? AND workspace IS NOT NULL AND session_id IS NOT NULL AND ${LOCAL_WORKSPACE}`).get(runId)
    if (!original) return false
    const [saved, candidate] = await Promise.all([canonicalWorkspace(original.workspace), canonicalWorkspace(workspace)])
    return !!saved && !!candidate && relative(saved, candidate) === ""
  }

  async scheduledSessions(workspace: string): Promise<{ sessionIds: string[]; pendingCount: number }> {
    const canonical = await canonicalWorkspace(workspace)
    const otherPaths = canonical ? this.db.query<{ workspace: string }, [string]>(`SELECT DISTINCT workspace FROM runs
      WHERE workspace <> ? AND session_id IS NOT NULL AND ${LOCAL_WORKSPACE}`).all(workspace) : []
    const aliases = await Promise.all(otherPaths.map(async ({ workspace: path }) => {
      const candidate = await canonicalWorkspace(path)
      return canonical && candidate && relative(canonical, candidate) === "" ? path : undefined
    }))
    const ids = this.db.query<{ session_id: string }, [string, string]>(`SELECT DISTINCT session_id FROM runs
      WHERE session_id IS NOT NULL AND (workspace = ? OR (${LOCAL_WORKSPACE} AND workspace IN (SELECT value FROM json_each(?))))
      ORDER BY rowid DESC LIMIT 4096`).all(workspace, JSON.stringify(aliases.filter((path) => path !== undefined)))
    const pending = this.db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM runs WHERE ${WAITING_FOR_INTERACTION}`).get()
    return { sessionIds: ids.map(({ session_id }) => session_id), pendingCount: pending?.count ?? 0 }
  }

  jobs(after = 0) {
    const rows = this.db.query<Job & { rowid: number }, [number, number]>(
      "SELECT rowid, * FROM jobs WHERE rowid > ? AND deleted = 0 ORDER BY rowid LIMIT ?",
    ).all(after, JOB_PAGE_SIZE + 1)
    const latest = this.db.query<Pick<ScheduledRun, "id" | "state" | "reason" | "waiting_since" | "stop_requested">, [string]>(
      "SELECT id, state, reason, waiting_since, stop_requested FROM runs WHERE job_id = ? ORDER BY rowid DESC LIMIT 1",
    )
    const jobs = rows.slice(0, JOB_PAGE_SIZE).map((job) => {
      const { title, workspace, agentId, mode, schedule, deliveryTargetId, backendIdentity } = JSON.parse(job.definition) as TaskDefinition
      return {
        ...this.jobMetadata(job),
        definition: { title, workspace, agentId, mode: { kind: mode.kind }, schedule, deliveryTargetId, backendIdentity },
        latestRun: latest.get(job.id) ?? undefined,
        hasActiveRun: this.hasActiveRun(job.id),
      }
    })
    return { jobs, ...(rows.length > JOB_PAGE_SIZE && { nextCursor: rows[JOB_PAGE_SIZE - 1]?.rowid }) }
  }

  jobDetail(id: string) {
    const job = this.job(id)
    if (!job) throw new ScheduleStoreError("not_found", "Schedule not found")
    return { ...this.jobMetadata(job), definition: JSON.parse(job.definition) as TaskDefinition }
  }

  jobTitle(id: string): string | undefined {
    return this.db.query<{ title: string }, [string]>(
      "SELECT json_extract(definition, '$.title') AS title FROM jobs WHERE id = ? AND deleted = 0",
    ).get(id)?.title
  }

  teamRunForSession(sessionId: string): ScheduledRun | null {
    return this.db.query<ScheduledRun, [string]>("SELECT * FROM runs WHERE mode_kind = 'team' AND session_id = ? LIMIT 1").get(sessionId)
  }

  submitted(): ScheduledRun | null {
    return this.db.query<ScheduledRun, []>("SELECT * FROM runs WHERE state = 'submitted' LIMIT 1").get()
  }

  nextWakeAt(deliveryEnabled = true): number | null {
    return this.db.query<{ at: number | null }, [number]>(`
      SELECT MIN(value) AS at FROM (
        SELECT MIN(next_due) AS value FROM jobs
          WHERE enabled = 1 AND deleted = 0
          AND (SELECT auto_paused FROM schedule_settings WHERE id = 1) = 0
        UNION ALL
        SELECT MIN(accepted_at) FROM runs WHERE state = 'queued'
        UNION ALL
        SELECT MIN(accepted_at) FROM runs WHERE delivery_state = 'pending' AND ? = 1
      )
    `).get(Number(deliveryEnabled))?.at ?? null
  }

  close(): void {
    this.db.close()
  }

  private job(id: string): Job | null {
    return this.db.query<Job, [string]>("SELECT * FROM jobs WHERE id = ? AND deleted = 0").get(id)
  }

  private jobMetadata(job: Job) {
    return {
      id: job.id,
      version: job.version,
      enabled: job.enabled === 1,
      nextDue: job.next_due,
      pauseReason: job.pause_reason,
    }
  }

  private run(id: string): ScheduledRun | null {
    return this.db.query<ScheduledRun, [string]>("SELECT * FROM runs WHERE id = ?").get(id)
  }

  autoPaused(): boolean {
    return this.db.query<{ auto_paused: number }, []>(
      "SELECT auto_paused FROM schedule_settings WHERE id = 1",
    ).get()?.auto_paused === 1
  }

  private expireQueue(now: number): void {
    this.db.query("UPDATE runs SET state = 'skipped', reason = 'capacity' WHERE state = 'queued' AND deadline < ?")
      .run(now)
  }

  private hasActiveRun(jobId: string): boolean {
    return this.db.query("SELECT 1 FROM runs WHERE job_id = ? AND state IN ('queued', 'starting', 'submitted') LIMIT 1")
      .get(jobId) !== null
  }

  private invalidatePending(jobId: string, reason: string): void {
    this.db.query(`
      UPDATE runs SET state = 'skipped', reason = ? WHERE job_id = ? AND state IN ('queued', 'starting')
    `).run(reason, jobId)
  }

  private addRun(
    job: Job, now: number, deadline: number, scheduledAt: number | null, requestKey: string | null,
    reason: string | null, missedThrough: number | null = null, deliver = scheduledAt !== null,
  ): string {
    const id = randomUUID()
    const definition = JSON.parse(job.definition) as TaskDefinition
    this.db.query(`
      INSERT INTO runs (id, job_id, version, accepted_at, deadline, scheduled_at, request_key,
        state, reason, missed_through, job_title, agent_id, mode_kind, delivery_target_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, job.id, job.version, now, deadline, scheduledAt, requestKey, reason ? "skipped" : "queued", reason,
      missedThrough, definition.title, definition.agentId, definition.mode.kind, deliver ? definition.deliveryTargetId ?? null : null)
    return id
  }
}
