import { randomBytes, randomUUID } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { isAbsolute } from "node:path"
import { createApiClient, type ApiClient } from "@agent/api-client"
import { Connector, OPENCODE_DEFAULT_AGENT_ID, OpenCodeBackend, type SessionRef } from "@agent/connector"
import type { DelegateRecord, OwnedChildTurn } from "@agent/orchestrator"
import { buildLeaderSystemPrompt } from "@agent/orchestrator/team-leader-prompt"
import { delegateShimCommand, SCHEDULED_PERMISSION_WAIT_BUDGET_MS } from "../acp-connection"
import type { ACPManager } from "../acp-manager"
import type { OrchestrationHost } from "../orchestration"
import type { TeamSessions } from "../team-routes"
import { managedEngineExited, managedEngineGeneration } from "./managed-engine"
import { observeOpenCodeRun, type RunObservation } from "./observe-opencode-run"
import type { ResolvedOpenCodeProfile } from "./opencode-profile"
import { confirmedOpenCodeOutcome } from "./opencode-turn"
import {
  OpenCodePreparationError, prepareOpenCodeTurn, sameScheduledWorkspace, validatePreparedProfile,
} from "./prepare-opencode-turn"
import type { PendingInteractionRef, ScheduledRun, ScheduledTeamChild, ScheduleStore, TaskDefinition } from "./schedule-store"
import type { PreparedTurn } from "./start-due-run"

type StopState = "requested" | "not_active" | "conflict"

interface Dependencies {
  manager: ACPManager
  orchestration: OrchestrationHost
  teams: TeamSessions
}

interface TeamTurn {
  messageId: string
  workspace: string
  agentId: string
  managedOpenCode: boolean
  stopRequested: boolean
  leaderStopAcknowledged?: true
  children: Map<string, TeamChild>
}

interface TeamChild extends ScheduledTeamChild, OwnedChildTurn {
  messageId: string
  deadlineAt: number
  attempted: boolean
  stopRequested: boolean
}

const SHIM_TIMEOUT_MS = 600_000

function localWorkspace(workspace: string): string {
  if (isAbsolute(workspace)) {
    try {
      const path = realpathSync(workspace)
      if (statSync(path).isDirectory()) return path
    } catch {
      // A saved workspace may have been moved or removed.
    }
  }
  throw new OpenCodePreparationError("workspace_unavailable", "The scheduled chat workspace is unavailable")
}

function assertTwinWorkspace(ref: SessionRef, workspace: string, profile: ResolvedOpenCodeProfile): void {
  if (!sameScheduledWorkspace(ref.directory, workspace, profile.identity.kind === "managed")) {
    throw new OpenCodePreparationError("workspace_unavailable", "The chat session was created in a different workspace")
  }
}

async function ensureLeaderMcp(api: ApiClient): Promise<void> {
  const status = (await api.getMCP()).orchestrator?.status
  if (status === "connected") return
  const shim = delegateShimCommand()
  if (status === "disabled" || !shim) {
    throw new OpenCodePreparationError("team_unavailable", "The managed Team delegate tool is unavailable")
  }
  // Runtime registration belongs to this workspace. Avoid rewriting the
  // user's config or persisting a sidecar path that can change on upgrade.
  for (let attempt = 0; attempt < 2; attempt++) {
    const statuses = await api.createMCP("orchestrator", {
      type: "local", command: [shim, "delegate-mcp"], enabled: true, timeout: SHIM_TIMEOUT_MS,
    }).catch(() => undefined)
    if (statuses?.orchestrator?.status === "connected") return
  }
  throw new OpenCodePreparationError("team_unavailable", "The managed Team delegate tool could not connect")
}

export function createScheduledChatBackends({ manager, orchestration, teams }: Dependencies) {
  const teamTurns = new Map<string, TeamTurn>()
  const childInteractions = new Map<string, Map<string, PendingInteractionRef>>()
  let recoveryStore: ScheduleStore | undefined
  let unsubscribeAdmission: (() => void) | undefined
  const unsubscribe = orchestration.delegates.subscribe((update) => {
    if (update.type === "delegate.updated") {
      const child = update.properties.delegate
      if (child.status !== "running") childInteractions.delete(child.id)
    } else if (update.type === "delegate.permission" || update.type === "delegate.question") {
      const { delegateId, sessionId, event } = update.properties
      if (![...teamTurns.values()].some(({ children }) => children.get(delegateId)?.sessionId === sessionId)) return
      const kind = update.type === "delegate.permission" ? "permission" : "question"
      if (event.type === "permission.asked" || event.type === "question.asked") {
        let requests = childInteractions.get(delegateId)
        if (!requests) childInteractions.set(delegateId, requests = new Map())
        const { id } = event.properties
        requests.set(`${kind}:${id}`, { kind, id, sessionId })
      } else if (event.type === "permission.replied" || event.type === "question.replied" || event.type === "question.rejected") {
        const { requestID, id } = event.properties as { requestID?: string; id?: string }
        childInteractions.get(delegateId)?.delete(`${kind}:${requestID ?? id}`)
      }
    }
  })

  function establishedTeam(run: ScheduledRun): TeamTurn | undefined {
    if (!run.session_id || !run.message_id || !run.workspace) return
    const turn = teamTurns.get(run.session_id)
    return turn?.messageId === run.message_id && sameScheduledWorkspace(turn.workspace, run.workspace, true) ? turn : undefined
  }

  function trackTeamTurn(turn: PreparedTurn, workspace: string, agentId: string, managedOpenCode: boolean): PreparedTurn {
    return {
      ...turn,
      async submit() {
        if (!teamTurns.has(turn.sessionId)) {
          recoveryStore?.beginTeamRecovery(turn.sessionId, turn.messageId)
          teamTurns.clear()
          childInteractions.clear()
          teamTurns.set(turn.sessionId, {
            messageId: turn.messageId, workspace, agentId, managedOpenCode, stopRequested: false, children: new Map(),
          })
        }
        await turn.submit()
      },
    }
  }

  async function confirmedChild(child: TeamChild, workspace: string): Promise<boolean> {
    if (!child.attempted && child.stopRequested) return true
    if (child.agentId.startsWith("acp:")) {
      return manager.isScheduledDelegateSettled(child.sessionId, child.messageId)
    }
    return confirmedOpenCodeChild(child, workspace)
  }

  function childApi(workspace: string): ApiClient | undefined {
    return orchestration.connectorFor(workspace).getBackend<OpenCodeBackend>("opencode")?.api
  }

  async function confirmedOpenCodeChild(child: ScheduledTeamChild, workspace: string): Promise<boolean> {
    try {
      const api = childApi(workspace)
      if (!api) return false
      const statuses = await api.getSessionStatuses()
      const currentGeneration = managedEngineGeneration(api.getBaseUrl())
      if (child.engineGeneration && currentGeneration && child.engineGeneration !== currentGeneration &&
          managedEngineExited(child.engineGeneration)) return true
      const history = await api.getMessages(child.sessionId)
      const users = history.filter(({ info }) => info.sessionID === child.sessionId && info.role === "user")
      const messageId = child.messageId ?? (users.length === 1 ? users[0]?.info.id : undefined)
      return !!messageId && !!confirmedOpenCodeOutcome(child.sessionId, messageId, history, statuses[child.sessionId]?.type)
    } catch {
      return false
    }
  }

  async function admitChild(store: ScheduleStore, child: DelegateRecord & { sessionId: string }, deadlineAt: number): Promise<OwnedChildTurn | undefined> {
    const ownerSessionId = child.ownerSessionId
    if (!ownerSessionId) return
    const run = store.teamRunForSession(ownerSessionId)
    if (!run) return
    if (!run.workspace || !sameScheduledWorkspace(child.workspace, run.workspace, true)) {
      throw new Error("The scheduled Team cannot admit a delegate in another workspace")
    }
    if (run.state !== "submitted") {
      // Calls from an already settled schedule cannot fall through as ordinary
      // delegates. A later manual chat in the same Team can still delegate.
      if (run.agent_id?.startsWith("acp:") && manager.hasActiveOrdinaryTurn(ownerSessionId)) return
      if (run.agent_id === OPENCODE_DEFAULT_AGENT_ID && await hasOpenCodeFollowUp(run, ownerSessionId)) return
      throw new Error("The original scheduled Team turn has already ended")
    }
    const team = establishedTeam(run)
    if (!team || !sameScheduledWorkspace(child.workspace, team.workspace, true)) {
      throw new Error("The scheduled Team cannot admit this delegate")
    }
    const leaderActive = team.agentId.startsWith("acp:")
      ? manager.isScheduledTurnActive(ownerSessionId, team.messageId)
      : await childApi(team.workspace)?.getScheduledTurn(ownerSessionId, team.messageId).then(
        ({ state }) => state === "active" || state === "waiting", () => false,
      )
    const canBegin = () => {
      const current = store.submitted()
      return current?.id === run.id && current.stop_requested === 0 && !team.stopRequested && Date.now() < deadlineAt
    }
    if (!leaderActive || !canBegin()) throw new Error("The original scheduled Team turn is no longer accepting delegates")
    const acp = child.agentId.startsWith("acp:")
    const api = acp || !team.managedOpenCode ? undefined : childApi(team.workspace)
    if (!acp && !api) throw new Error("An OpenCode scheduled delegate requires the managed schedule endpoints")
    const messageId = acp ? `acp_usr_sched_${randomUUID()}` : `msg_000000000000${randomBytes(7).toString("hex")}`
    const binding = {
      sessionId: child.sessionId, agentId: child.agentId, messageId,
      engineGeneration: api && managedEngineGeneration(api.getBaseUrl()),
    }
    const control: TeamChild = {
      ...binding, deadlineAt, attempted: false, stopRequested: false,
      begin() {
        if (control.stopRequested || !canBegin()) return false
        control.attempted = true
        return true
      },
      acceptsInteractions() {
        if (!control.attempted || control.stopRequested || team.stopRequested || Date.now() >= deadlineAt) return false
        const current = store.submitted()
        if (current?.id !== run.id || current.stop_requested !== 0) return false
        const elapsedWait = current.waiting_since === null ? 0 : Math.max(0, Date.now() - current.waiting_since)
        return current.waiting_ms + elapsedWait < SCHEDULED_PERMISSION_WAIT_BUDGET_MS
      },
      async stop() {
        control.stopRequested = true
        if (acp) await manager.stopFirstDelegateTurn(child.sessionId, messageId)
        else if (control.attempted) await api!.abortTurn(child.sessionId, messageId)
      },
    }
    if (acp) manager.beginScheduledDelegate(child.sessionId, messageId, deadlineAt, control.acceptsInteractions)
    store.recordTeamChild(run.id, binding)
    team.children.set(child.id, control)
    return control
  }

  async function hasOpenCodeFollowUp(run: ScheduledRun, ownerSessionId: string): Promise<boolean> {
    const api = run.workspace && childApi(run.workspace)
    if (!api) return false
    try {
      const status = (await api.getSessionStatuses())[ownerSessionId]?.type
      if (status !== "busy" && status !== "retry") return false
      const messages = await api.getMessages(ownerSessionId)
      const latest = messages.filter(({ info }) => info.sessionID === ownerSessionId && info.role === "user").at(-1)
      return !!latest && latest.info.id !== run.message_id
    } catch {
      return false
    }
  }

  async function recoveredChildrenSettled(run: ScheduledRun): Promise<boolean> {
    const children = recoveryStore?.teamChildren(run.id)
    if (!children || !run.workspace) return false
    const workspace = run.workspace
    const settled = await Promise.all(children.map((child) => child.agentId.startsWith("acp:")
      ? manager.isScheduledDelegateSettled(child.sessionId, child.messageId)
      : confirmedOpenCodeChild(child, workspace)))
    return settled.every(Boolean)
  }

  async function unsettledChildren(turn: TeamTurn): Promise<[string, TeamChild][]> {
    const candidates = [...turn.children]
    const confirmed = await Promise.all(candidates.map(([, child]) => confirmedChild(child, turn.workspace)))
    for (const [index, [id, child]] of candidates.entries()) {
      if (confirmed[index] && turn.children.get(id) === child) {
        turn.children.delete(id)
        childInteractions.delete(id)
      }
    }
    return [...turn.children]
  }

  async function pendingForChild(id: string, child: TeamChild, workspace: string): Promise<PendingInteractionRef[]> {
    const requests = [...(childInteractions.get(id)?.values() ?? [])]
    if (!requests.length || child.stopRequested || Date.now() >= child.deadlineAt) return []
    if (child.agentId.startsWith("acp:")) {
      return requests.flatMap((request) => {
        const deadlineAt = manager.scheduledDelegatePermissionDeadline(child.sessionId, child.messageId, request.id)
        return deadlineAt !== undefined && Date.now() < deadlineAt ? [{ ...request, deadlineAt }] : []
      })
    }
    const engine = await childApi(workspace)?.getScheduledTurn(child.sessionId, child.messageId).catch(() => undefined)
    if (child.stopRequested || engine?.state === "expired" || engine?.state === "finished") return []
    const deadlineAt = Math.min(child.deadlineAt, engine?.deadlineAt ?? Infinity)
    return requests.map((request) => ({ ...request, deadlineAt }))
  }

  const acpBinding = (run: ScheduledRun) => {
    if (!run.agent_id?.startsWith("acp:") || !run.session_id || !run.message_id || !run.workspace) return
    const session = manager.getSession(run.session_id)
    if (session?.agentId === run.agent_id.slice(4) && sameScheduledWorkspace(session.cwd, run.workspace, true)) {
      return { sessionId: run.session_id, messageId: run.message_id }
    }
  }

  async function stopOriginalLeader(run: ScheduledRun, profile?: ResolvedOpenCodeProfile, stopLeader?: () => Promise<StopState>): Promise<StopState> {
    const acp = acpBinding(run)
    if (acp) return manager.stopScheduledTurn(acp.sessionId, acp.messageId)
    if (run.agent_id === OPENCODE_DEFAULT_AGENT_ID && run.session_id && run.message_id && run.workspace) {
      if (stopLeader) return stopLeader()
      if (profile?.identity.kind === "managed") {
        const api = createApiClient({ ...profile.connection, workingDirectory: run.workspace, timeoutMs: 4_000 })
        return api.abortTurn(run.session_id, run.message_id)
      }
    }
    return "not_active"
  }

  function leaderPrompt(definition: TaskDefinition, workspace: string): string | undefined {
    if (definition.mode.kind !== "team") return
    const members = definition.mode.memberIds.map((id) => {
      if (id === OPENCODE_DEFAULT_AGENT_ID) return { id, name: "OpenCode" }
      const member = id.startsWith("acp:") ? manager.getAgentConfig(id.slice(4)) : undefined
      if (!member) throw new OpenCodePreparationError("agent_unavailable", "A configured Team member is unavailable")
      return { id, name: member.label, description: member.description }
    })
    if (members.length === 0) throw new OpenCodePreparationError("team_unavailable", "The Team has no available members")
    return buildLeaderSystemPrompt({ workspace, members })
  }

  return {
    hasConfiguredAgent(id: string) {
      return id.startsWith("acp:") && Boolean(manager.getAgentConfig(id.slice(4)))
    },
    attachRecoveryStore(store: ScheduleStore) {
      unsubscribeAdmission?.()
      recoveryStore = store
      unsubscribeAdmission = orchestration.delegates.subscribeBeforePrompt((child, deadlineAt) => admitChild(store, child, deadlineAt))
    },
    dispose() {
      unsubscribe()
      unsubscribeAdmission?.()
      teamTurns.clear()
      childInteractions.clear()
    },
    async prepare(
      definition: TaskDefinition,
      profile: ResolvedOpenCodeProfile,
      revalidate?: () => ResolvedOpenCodeProfile,
    ): Promise<PreparedTurn> {
      if (!definition.prompt.trim() || definition.attachmentIds?.length) {
        throw new OpenCodePreparationError("unsupported_task", "This chat mode requires a text prompt")
      }
      const workspace = localWorkspace(definition.workspace)
      const systemPrompt = leaderPrompt(definition, workspace)
      const members = definition.mode.kind === "team" ? definition.mode.memberIds : []
      const managedOpenCode = profile.identity.kind === "managed"
      if (!managedOpenCode && members.includes(OPENCODE_DEFAULT_AGENT_ID)) {
        throw new OpenCodePreparationError("team_unavailable", "Scheduled OpenCode Team members require the managed schedule endpoints")
      }
      if (definition.agentId === OPENCODE_DEFAULT_AGENT_ID) {
        if (definition.mode.kind !== "team") return prepareOpenCodeTurn(definition, profile, revalidate)
        if (profile.identity.kind !== "managed") {
          throw new OpenCodePreparationError("team_unavailable", "OpenCode Team scheduling requires the managed delegate tool")
        }
        const prepared = await prepareOpenCodeTurn(definition, profile, revalidate, {
          async createSession(connector, backend) {
            await ensureLeaderMcp(backend.api)
            const entry = await teams.create({
              workspace: definition.workspace, leaderAgentId: definition.agentId, members, systemPrompt, title: definition.title,
            }, {
              connector,
              validateSession: (ref) => assertTwinWorkspace(ref, definition.workspace, profile),
            })
            return { id: entry.id, backend: "opencode", directory: entry.workspace }
          },
          async discardSession(connector, sessionId) { await teams.remove(sessionId, connector) },
          promptOptions: { system: systemPrompt, tools: { task: false } },
        })
        return trackTeamTurn(prepared, workspace, definition.agentId, managedOpenCode)
      }

      const agentId = definition.agentId.startsWith("acp:") ? definition.agentId.slice(4) : ""
      const config = manager.getAgentConfig(agentId)
      if (!config) throw new OpenCodePreparationError("agent_unavailable", "The selected ACP agent is unavailable")
      const connector = new Connector()
      connector.registerBackend(new OpenCodeBackend({ ...profile.connection, workingDirectory: definition.workspace }))
      const messageId = `acp_usr_sched_${randomUUID()}`
      let sessionId: string | undefined
      const discardSession = async () => {
        if (!sessionId) return
        if (definition.mode.kind === "team") await teams.remove(sessionId, connector)
        else {
          try { manager.deleteSession(sessionId) } finally { await connector.deleteSession(sessionId) }
        }
      }
      try {
        if (definition.mode.kind === "team") {
          const entry = await teams.create({
            workspace: definition.workspace, leaderAgentId: definition.agentId, members, systemPrompt, title: definition.title,
          }, {
            connector,
            scheduledMessageId: messageId,
            validateSession: (ref) => assertTwinWorkspace(ref, definition.workspace, profile),
          })
          sessionId = entry.id
        } else {
          const ref = await connector.createSession({ title: definition.title, directory: definition.workspace, backend: "opencode" })
          sessionId = ref.id
          assertTwinWorkspace(ref, definition.workspace, profile)
          await manager.createSession(agentId, workspace, ref.id, { scheduledMessageId: messageId })
        }
        let attempted = false
        const validateBeforeSubmit = () => {
          if (revalidate) validatePreparedProfile(profile, revalidate)
          if (manager.getAgentConfig(agentId) !== config) {
            throw new OpenCodePreparationError("profile_changed", "The ACP configuration changed before submission")
          }
        }
        const preparedId = sessionId
        const prepared: PreparedTurn = {
          sessionId: preparedId, messageId, backendIdentity: profile.identity, validateBeforeSubmit,
          discard() {
            if (attempted) return
            attempted = true
            void discardSession().catch(() => {}).finally(() => connector.dispose())
          },
          async submit() {
            if (attempted) throw new Error("The scheduled ACP turn was already attempted")
            attempted = true
            try {
              validateBeforeSubmit()
            } catch (error) {
              await discardSession().catch(() => {})
              throw error
            } finally {
              connector.dispose()
            }
            manager.startScheduledTurn(preparedId, messageId, definition.prompt)
          },
        }
        return definition.mode.kind === "team" ? trackTeamTurn(prepared, workspace, definition.agentId, managedOpenCode) : prepared
      } catch (error) {
        await discardSession().catch(() => {})
        connector.dispose()
        if (error instanceof OpenCodePreparationError) throw error
        throw new OpenCodePreparationError("connection_failed", "Could not create the scheduled chat session")
      }
    },

    async observe(
      run: ScheduledRun,
      profile?: ResolvedOpenCodeProfile,
      observeLeader?: () => Promise<RunObservation | undefined>,
    ): Promise<RunObservation | undefined> {
      const team = run.mode_kind === "team" ? establishedTeam(run) : undefined
      let leader: RunObservation | undefined
      const acp = acpBinding(run)
      if (acp) {
        leader = manager.observeScheduledTurn(acp.sessionId, acp.messageId)
        if (leader === undefined && manager.isScheduledTurnInterrupted(acp.sessionId, acp.messageId)) leader = "engine_interrupted"
      }
      else if (run.agent_id === OPENCODE_DEFAULT_AGENT_ID && run.session_id && run.message_id && run.workspace) {
        if (observeLeader) leader = await observeLeader()
        else if (profile) {
          const api = createApiClient({ ...profile.connection, workingDirectory: run.workspace, timeoutMs: 4_000 })
          leader = await observeOpenCodeRun(api, run.session_id, run.message_id)
        }
      }
      if (!team) return run.mode_kind !== "team" || await recoveredChildrenSettled(run) ? leader : undefined
      const children = await unsettledChildren(team)
      if (children.length === 0 && (leader === undefined || typeof leader === "string")) return leader
      // A delegate timeout may arrive before its prompt has acknowledged. Keep
      // reconciling the guarded stop until the original child actually settles.
      await Promise.allSettled(children.filter(([, child]) => child.stopRequested).map(([, child]) => child.stop()))
      const pending = (await Promise.all(children.map(([id, child]) => pendingForChild(id, child, team.workspace)))).flat()
      if (typeof leader === "object" && leader.pending && !team.stopRequested) {
        const deadlineAt = leader.engine?.deadlineAt
        pending.push(...leader.pending.map((request) => deadlineAt === undefined ? request : { ...request, deadlineAt }))
      }
      // Keep the combined Team wait budget independent of each member's timer.
      return { pending }
    },

    async canConfirmInterruption(run: ScheduledRun, isLeaderBusy: () => Promise<boolean>): Promise<boolean> {
      if (establishedTeam(run)) return false
      const acp = acpBinding(run)
      if (acp && manager.isScheduledWorkerPresent(acp.sessionId, acp.messageId)) return false
      if (run.agent_id === OPENCODE_DEFAULT_AGENT_ID && await isLeaderBusy().catch(() => false)) return false
      const children = recoveryStore?.teamChildren(run.id)
      if (!children?.length || !run.workspace) return true
      const workspace = run.workspace
      const active = await Promise.all(children.map(async (child) => {
        if (child.agentId.startsWith("acp:")) return manager.isScheduledWorkerPresent(child.sessionId)
        if (child.engineGeneration && managedEngineExited(child.engineGeneration)) return false
        const statuses = await childApi(workspace)?.getSessionStatuses().catch(() => undefined)
        if (!statuses) return true
        const status = statuses[child.sessionId]
        return status?.type === "busy" || status?.type === "retry"
      }))
      return !active.some(Boolean)
    },

    canStop(run: ScheduledRun): boolean {
      if (run.mode_kind === "team" && !establishedTeam(run)) return false
      return acpBinding(run) !== undefined ||
        (run.agent_id === OPENCODE_DEFAULT_AGENT_ID && run.backend_identity !== null &&
          JSON.parse(run.backend_identity).kind === "managed")
    },

    async stop(run: ScheduledRun, profile?: ResolvedOpenCodeProfile, stopLeader?: () => Promise<StopState>): Promise<StopState> {
      if (run.mode_kind !== "team") return stopOriginalLeader(run, profile, stopLeader)
      const team = establishedTeam(run)
      if (!team) return "conflict"
      team.stopRequested = true
      const children = await unsettledChildren(team)
      const leader = team.leaderStopAcknowledged ? Promise.resolve("requested" as const)
        : stopOriginalLeader(run, profile, stopLeader).then((outcome) => {
          if (outcome === "requested") team.leaderStopAcknowledged = true
          return outcome
        })
      if (!children.length) return leader
      // Interrupt the leader alongside its children so completion of the MCP
      // call cannot start more work. Acknowledgements alone release nothing.
      await Promise.allSettled([leader, ...children.map(([, child]) => child.stop())])
      return "conflict"
    },

    readResult(run: ScheduledRun): string | undefined {
      const acp = acpBinding(run)
      if (!acp || manager.observeScheduledTurn(acp.sessionId, acp.messageId) !== "completed") return
      return manager.getMessages(acp.sessionId)?.filter(({ info }) => info.parentID === acp.messageId)
        .flatMap(({ parts }) => parts.filter((part) => part.type === "text").map((part) => part.text))
        .join("\n").trim()
    },
  }
}
