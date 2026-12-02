import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import type { Connector, ConnectorEvent, OpenCodeBackend, Unsubscribe } from "@agent/connector"
import { OPENCODE_DEFAULT_AGENT_ID, parseAgentId } from "@agent/connector"
import type { PermissionRequest, QuestionRequest, SendMessageResponse } from "@agent/api-client"
import type { Orchestrator } from "./orchestrator"
import type { OwnedChildTurn, TaskStatus } from "./types"

// Agent-driven delegate (ADR-031 ②, D-1/D-2): the host MCP shim calls
// POST /orchestration/delegate, which lands here. Blocking semantics by
// decision (2026-06-12): the call resolves with the deliverable contract
// { deliverable, sessionId, tokens, cost } — opencode `task` 同构. The shim
// keeps the MCP call alive with progress notifications meanwhile.
//
// Recursion guard is at the INJECTION side (ACP children get no mcpServers
// entry; opencode children get the orchestrator_* tool deny) — if a child
// ever reached this endpoint anyway (vendor behavior change), depth would
// restart at 0. Accepted residual risk; the injection guards are the fence.

export interface DelegateRequest {
  /** Namespaced target agent id: "opencode:default" | "acp:claude" | ... */
  agentId: string
  /** Self-contained subtask prompt (D-2: never the parent transcript). */
  task: string
  /** Absolute workspace the child session runs in. */
  workspace: string
  model?: string
  timeoutMs?: number
  /** The LEADER session that issued this delegate (when the shim could supply it:
   * ACP via per-session env, opencode via MCP `_meta`). Lets the DelegateDock
   * scope by originating session so two teams in one workspace don't cross-show
   * (discussions/022). Absent → dock falls back to workspace scope. */
  ownerSessionId?: string
}

export type DelegateStatus = "running" | TaskStatus

export interface DelegateRecord {
  id: string
  agentId: string
  task: string
  workspace: string
  status: DelegateStatus
  sessionId?: string
  /** The leader session that issued this delegate (from DelegateRequest), for
   * per-session DelegateDock scoping (discussions/022). */
  ownerSessionId?: string
  startedAt: number
  endedAt?: number
  error?: string
}

type DelegateAdmission = (record: DelegateRecord & { sessionId: string }, deadlineAt: number) => Promise<OwnedChildTurn | undefined>

/** D-2 deliverable contract — the JSON the MCP tool result carries back. */
export interface DelegateResult {
  status: TaskStatus
  sessionId: string
  deliverable?: string
  tokens?: { input: number; output: number }
  cost?: number
  error?: string
  /**
   * Files the child wrote in its (sidebar-hidden) session, so the Team
   * artifacts panel can surface them without depending on the deliverable
   * text mentioning a path (018: a member's writes live in the child session,
   * invisible to the Leader transcript otherwise).
   */
  artifacts?: string[]
}

// File-writing tool names (suffix match, MCP-prefix tolerant) + their path
// params — mirrors the desktop artifacts-panel so child writes are detected
// the same way the Leader's own writes are.
const FILE_WRITE_SUFFIXES = ["write", "edit", "create", "patch"]
const PATH_PARAMS = ["filePath", "file_path", "path", "outputPath", "filename"]

function isFileWriteTool(tool: string): boolean {
  const t = tool.toLowerCase()
  return FILE_WRITE_SUFFIXES.some((s) => t === s || t.endsWith("_" + s))
}

/** Absolute/relative file paths the child session wrote (write/edit/create/patch). */
function extractArtifactPaths(messages: SendMessageResponse[]): string[] {
  const paths = new Set<string>()
  for (const { info, parts } of messages) {
    if (info?.role !== "assistant" || !parts) continue
    for (const part of parts as any[]) {
      if (part?.type !== "tool" || !isFileWriteTool(String(part.tool ?? ""))) continue
      const input = part.state?.input as Record<string, unknown> | undefined
      if (!input) continue
      for (const param of PATH_PARAMS) {
        const v = input[param]
        if (typeof v === "string" && v.trim()) {
          paths.add(v.trim())
          break
        }
      }
    }
  }
  return [...paths]
}

export type DelegateInteraction = { delegateId: string; sessionId: string } & (
  | { kind: "permission"; request: PermissionRequest }
  | { kind: "question"; request: QuestionRequest }
)

export type DelegateInteractionReply = {
  ownerSessionId?: string
  sessionId: string
  workspace: string
  requestId: string
} & (
  | { kind: "permission"; reply: "once" | "always" | "reject" }
  | { kind: "question"; answers?: string[][] }
)

export type DelegateEvent =
  /** Route-level SSE first frame, followed by incremental events. */
  | { type: "delegate.snapshot"; properties: { delegates: DelegateRecord[]; interactions: DelegateInteraction[] } }
  | { type: "delegate.updated"; properties: { delegate: DelegateRecord } }
  /** permission.asked/replied from the child session, relayed for the DelegateDock. */
  | {
      type: "delegate.permission" | "delegate.question"
      properties: { delegateId: string; workspace: string; sessionId: string; event: ConnectorEvent }
    }

export type DelegateEventHandler = (event: DelegateEvent) => void

export class DelegateRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DelegateRequestError"
  }
}

export class DelegateInteractionUnavailableError extends Error {
  constructor() {
    super("Delegate interaction is no longer active")
    this.name = "DelegateInteractionUnavailableError"
  }
}

export interface DelegateManagerDeps {
  orchestrator: Orchestrator
  connectorFor(workspace: string): Connector
  /** Same non-workspace dir the pipeline uses; unset disables hidden-parent creation. */
  hiddenParentWorkspace?: string
  now?: () => number
}

/** Terminal records kept for the dock/inspection beyond the active set. */
const KEEP_TERMINAL = 50
const TITLE_MAX = 48

export class DelegateManager {
  private records = new Map<string, DelegateRecord>()
  private interactions = new Map<string, Map<string, DelegateInteraction>>()
  private replying = new Set<DelegateInteraction>()
  private handlers = new Set<DelegateEventHandler>()
  private admissionHandlers = new Set<DelegateAdmission>()
  private ownedTurns = new Map<string, OwnedChildTurn>()
  /** One long-lived hidden opencode parent shared by ALL delegate children (sidebar guard). */
  private hiddenParentId: Promise<string> | undefined
  private readonly now: () => number

  constructor(private deps: DelegateManagerDeps) {
    this.now = deps.now ?? Date.now
  }

  async delegate(req: DelegateRequest): Promise<DelegateResult> {
    if (!req?.agentId?.trim()) throw new DelegateRequestError("agentId is required")
    if (!req.task?.trim()) throw new DelegateRequestError("task is required")
    if (!req.workspace?.trim()) throw new DelegateRequestError("workspace is required")
    let workspace: string
    try {
      workspace = realpathSync(req.workspace)
    } catch {
      throw new DelegateRequestError(`workspace does not exist: ${req.workspace}`)
    }

    const record: DelegateRecord = {
      id: `dlg_${randomUUID()}`,
      agentId: req.agentId,
      task: req.task,
      workspace,
      status: "running",
      ownerSessionId: req.ownerSessionId,
      startedAt: this.now(),
    }
    this.records.set(record.id, record)
    this.emitUpdated(record)
    const earlyInteractions: ConnectorEvent[] = []

    try {
      const parentSessionId =
        parseAgentId(req.agentId).source === "opencode" ? await this.ensureHiddenParent() : undefined
      const handle = await this.deps.orchestrator.spawn({
        agentId: req.agentId,
        task: req.task,
        workspace,
        model: await this.delegateModel(req, workspace),
        timeoutMs: req.timeoutMs,
        parentSessionId,
        title: `[delegate] ${req.task.slice(0, TITLE_MAX)}`,
        beforePrompt: async (sessionId, deadlineAt) => {
          for (const handler of this.admissionHandlers) {
            const turn = await handler({ ...record, sessionId }, deadlineAt)
            if (turn) {
              this.ownedTurns.set(record.id, turn)
              return turn
            }
          }
        },
        onEvent: (event) => {
          if (!interactionKind(event.type)) return
          if (record.sessionId) this.observeInteraction(record, event)
          else earlyInteractions.push(event)
        },
      })
      record.sessionId = handle.sessionId
      this.emitUpdated(record)
      for (const event of earlyInteractions) this.observeInteraction(record, event)
      earlyInteractions.length = 0

      const result = await handle.done
      record.status = result.status
      record.endedAt = this.now()
      record.error = result.error
      this.interactions.delete(record.id)
      this.emitUpdated(record)
      this.prune()

      if (result.status !== "completed") {
        return { status: result.status, sessionId: handle.sessionId, error: result.error }
      }
      const { deliverable, tokens, cost, artifacts } = await this.collectDeliverable(workspace, handle.sessionId)
      return { status: "completed", sessionId: handle.sessionId, deliverable, tokens, cost, artifacts }
    } catch (err) {
      // GovernanceError (depth) propagates for a 4xx; infrastructure errors
      // settle the record so the dock never shows a stuck "running".
      record.status = "failed"
      record.endedAt = this.now()
      record.error = err instanceof Error ? err.message : String(err)
      this.interactions.delete(record.id)
      this.emitUpdated(record)
      this.prune()
      throw err
    } finally {
      this.ownedTurns.delete(record.id)
    }
  }

  list(): DelegateRecord[] {
    // Map preserves insertion (= creation) order; reverse for newest-first.
    // startedAt can tie within one ms, so sorting on it would be unstable.
    return [...this.records.values()].reverse()
  }

  /** Throwing from an admission handler prevents the child prompt. */
  subscribeBeforePrompt(handler: DelegateAdmission): () => void {
    this.admissionHandlers.add(handler)
    return () => { this.admissionHandlers.delete(handler) }
  }

  snapshot(): Extract<DelegateEvent, { type: "delegate.snapshot" }> {
    return {
      type: "delegate.snapshot",
      properties: {
        delegates: this.list(),
        interactions: [...this.interactions.values()].flatMap((requests) => [...requests.values()]),
      },
    }
  }

  /** A reply uses the child's existing binding, credentials and working directory. */
  async replyInteraction(delegateId: string, body: DelegateInteractionReply): Promise<void> {
    const record = this.records.get(delegateId)
    const key = `${body.kind}:${body.requestId}`
    const pending = this.interactions.get(delegateId)?.get(key)
    const ownedTurn = this.ownedTurns.get(delegateId)
    if (!record || record.status !== "running" || ownedTurn?.acceptsInteractions() === false || record.ownerSessionId !== body.ownerSessionId ||
        record.sessionId !== body.sessionId || record.workspace !== body.workspace ||
        !pending || pending.sessionId !== body.sessionId || this.replying.has(pending)) {
      throw new DelegateInteractionUnavailableError()
    }
    this.replying.add(pending)
    try {
      const connector = this.deps.connectorFor(record.workspace)
      const sessionID = body.sessionId
      const requestID = body.requestId
      if (parseAgentId(record.agentId).source === "acp") {
        const backend = connector.getBackend("acp")
        if (!backend || body.kind !== "permission") throw new DelegateInteractionUnavailableError()
        await backend.replyPermission(sessionID, requestID, body.reply)
      } else {
        const backend = connector.getBackend<OpenCodeBackend>("opencode")
        if (!backend) throw new DelegateInteractionUnavailableError()
        // Recheck the OpenCode request's actual session because its reply API is
        // addressed by request ID alone. A cached event never authorizes a reply.
        const requests = await (body.kind === "permission" ? backend.api.listPermissions() : backend.api.listQuestions())
        if (record.status !== "running" || ownedTurn?.acceptsInteractions() === false || this.interactions.get(delegateId)?.get(key) !== pending ||
            !requests.some((item) => item.id === requestID && item.sessionID === sessionID)) {
          throw new DelegateInteractionUnavailableError()
        }
        if (body.kind === "permission") await backend.replyPermission(sessionID, requestID, body.reply)
        else if (body.answers !== undefined) await backend.api.replyQuestion(requestID, body.answers)
        else await backend.api.rejectQuestion(requestID)
      }
      if (this.interactions.get(delegateId)?.get(key) === pending) {
        // Clear on the confirmed reply even when its upstream SSE is delayed.
        this.observeInteraction(record, body.kind === "permission"
          ? { type: "permission.replied", properties: { sessionID, requestID, reply: body.reply } }
          : body.answers !== undefined
            ? { type: "question.replied", properties: { sessionID, requestID, answers: body.answers } }
            : { type: "question.rejected", properties: { sessionID, requestID } })
      }
    } finally {
      this.replying.delete(pending)
    }
  }

  subscribe(handler: DelegateEventHandler): Unsubscribe {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  // --- internals ---

  private observeInteraction(record: DelegateRecord, event: ConnectorEvent): void {
    const kind = interactionKind(event.type)
    const sessionId = record.sessionId
    const properties = event.properties as { sessionID?: unknown; id?: unknown; requestID?: unknown }
    if (!kind || !sessionId || record.status !== "running" || properties.sessionID !== sessionId) return

    const asked = event.type === "permission.asked" || event.type === "question.asked"
    const requestId = asked ? properties.id : properties.requestID ?? properties.id
    if (typeof requestId !== "string" || requestId.length === 0) return
    const key = `${kind}:${requestId}`
    const requests = this.interactions.get(record.id)
    if (asked) {
      const fields = { delegateId: record.id, sessionId }
      const pending = kind === "permission"
        ? { ...fields, kind, request: event.properties as PermissionRequest }
        : { ...fields, kind, request: event.properties as QuestionRequest }
      if (requests?.has(key)) return
      if (requests) requests.set(key, pending)
      else this.interactions.set(record.id, new Map([[key, pending]]))
    } else {
      if (!requests?.delete(key)) return
      if (!requests.size) this.interactions.delete(record.id)
    }
    this.emit({ type: kind === "permission" ? "delegate.permission" : "delegate.question",
      properties: { delegateId: record.id, workspace: record.workspace, sessionId, event } })
  }

  /** Default OpenCode members follow the issuing turn's actual model, including local fallback. */
  private async delegateModel(req: DelegateRequest, workspace: string): Promise<string | undefined> {
    if (req.model !== undefined || req.agentId !== OPENCODE_DEFAULT_AGENT_ID || !req.ownerSessionId) return req.model
    const connector = this.deps.connectorFor(workspace)
    if (!connector.capabilitiesOf(req.ownerSessionId).model) return undefined
    try {
      const { messages } = await connector.fetchHistory(req.ownerSessionId)
      // Never revive an older model when the latest assistant lacks routing metadata.
      const info = [...messages].reverse().find((message) => message.info.role === "assistant")?.info
      if (!info?.providerID?.trim() || !info.modelID?.trim()) return undefined
      return `${info.providerID}/${info.modelID}`
    } catch {
      return undefined
    }
  }

  /**
   * The deliverable is the final assistant text (D-2): walk history from the
   * end to the last assistant message that carries text. Tokens/cost are
   * best-effort sums over assistant messages (ACP backends may not report
   * cost — omitted when nothing is reported).
   */
  private async collectDeliverable(
    workspace: string,
    sessionId: string,
  ): Promise<{
    deliverable?: string
    tokens?: { input: number; output: number }
    cost?: number
    artifacts?: string[]
  }> {
    let messages: SendMessageResponse[]
    try {
      const result = await this.deps.connectorFor(workspace).fetchHistory(sessionId)
      messages = result.messages
    } catch (err) {
      console.error(`[delegate] fetchHistory failed for ${sessionId}:`, err)
      return {}
    }

    let deliverable: string | undefined
    for (let i = messages.length - 1; i >= 0; i--) {
      const { info, parts } = messages[i]
      if (info?.role !== "assistant") continue
      const text = (parts ?? [])
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n")
        .trim()
      if (text) {
        deliverable = text
        break
      }
    }

    let input = 0
    let output = 0
    let cost = 0
    let sawUsage = false
    for (const { info } of messages) {
      if (info?.role !== "assistant") continue
      if (info.tokens?.input || info.tokens?.output) {
        input += info.tokens.input ?? 0
        output += info.tokens.output ?? 0
        sawUsage = true
      }
      if (info.cost) cost += info.cost
    }
    // D-2 artifacts = the child's own tool-named writes (write/edit/create/patch),
    // read from THIS child's transcript → accurate per-child. We deliberately do
    // NOT fs-scan the workspace here: parallel members share one workspace (the
    // documented default, see team-leader-prompt), and mtime can't attribute a
    // file to a specific concurrent delegate, so a scan would cross-contaminate
    // siblings' artifacts. Bash/script side-effects are surfaced instead by the
    // desktop Leader panel's own turn-windowed scan (the member writes into the
    // Leader's workspace during the Leader's turn).
    const artifacts = extractArtifactPaths(messages)
    return {
      deliverable,
      tokens: sawUsage ? { input, output } : undefined,
      cost: cost > 0 ? cost : undefined,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
    }
  }

  private ensureHiddenParent(): Promise<string> | undefined {
    const dir = this.deps.hiddenParentWorkspace
    if (!dir) return undefined
    if (!this.hiddenParentId) {
      this.hiddenParentId = this.deps
        .connectorFor(dir)
        .createSession({ backend: "opencode", title: "[delegates]" })
        .then((ref) => ref.id)
      // A failed creation must not poison every later delegate.
      this.hiddenParentId.catch(() => {
        this.hiddenParentId = undefined
      })
    }
    return this.hiddenParentId
  }

  private prune(): void {
    const terminal = this.list().filter((r) => r.status !== "running")
    for (const record of terminal.slice(KEEP_TERMINAL)) {
      this.records.delete(record.id)
    }
  }

  private emitUpdated(record: DelegateRecord): void {
    this.emit({ type: "delegate.updated", properties: { delegate: { ...record } } })
  }

  private emit(event: DelegateEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event)
      } catch (err) {
        console.error("[delegate] event handler threw:", err)
      }
    }
  }
}

function interactionKind(type: string): DelegateInteraction["kind"] | undefined {
  if (type === "permission.asked" || type === "permission.replied") return "permission"
  if (type === "question.asked" || type === "question.replied" || type === "question.rejected") return "question"
}
