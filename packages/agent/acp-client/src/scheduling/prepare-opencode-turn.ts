import { randomBytes } from "node:crypto"
import { readFileSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { ApiError, createApiClient, type ApiClient, type ProviderModel } from "@agent/api-client"
import { Connector, OPENCODE_DEFAULT_AGENT_ID, OpenCodeBackend, type PromptOptions, type SessionRef } from "@agent/connector"
import {
  resolveOpenCodeProfile, resolveOpenCodeProfileForTask, sameOpenCodeIdentity,
  type OpenCodeBackendIdentity, type ResolvedOpenCodeProfile,
} from "./opencode-profile"
import type { TaskDefinition } from "./schedule-store"
import { managedEngineGeneration } from "./managed-engine"

type PreparationFailure = "unsupported_task" | "workspace_unavailable" | "model_unavailable" |
  "trial_consent_required" | "connection_failed" | "profile_changed" | "agent_unavailable" | "team_unavailable"

const ZEN_MODEL_PREFIX = "opencode/"

export class OpenCodePreparationError extends Error {
  constructor(readonly code: PreparationFailure, message: string) {
    super(message)
    this.name = "OpenCodePreparationError"
  }
}

interface PreparedOpenCodeTurn {
  sessionId: string
  messageId: string
  backendIdentity: OpenCodeBackendIdentity
  engineDeadline?: boolean
  engineGeneration?: string
  validateBeforeSubmit(): void
  discard(): Promise<void>
  submit(): Promise<void>
}

function assertFreeTrialConsent(configRoot: string): void {
  let consented = false
  try {
    const record = JSON.parse(readFileSync(join(configRoot, "free-trial-consent.json"), "utf8"))
    consented = record?.consented === true &&
      (record.seededModel == null || typeof record.seededModel === "string") &&
      (record.seededSmallModel == null || typeof record.seededSmallModel === "string")
  } catch {
    // The native consent store treats missing or malformed data as consent off.
  }
  if (!consented) {
    throw new OpenCodePreparationError("trial_consent_required", "OpenCode free-trial consent is required for this task")
  }
}

function usesFreeOrUnknownZenModel(model: ProviderModel | undefined): boolean {
  const input = model?.cost?.input
  const output = model?.cost?.output
  return !Number.isFinite(input) || !Number.isFinite(output) || (input ?? -1) < 0 || (output ?? -1) < 0 ||
    (input === 0 && output === 0)
}

function validateTask(definition: TaskDefinition, profile: ResolvedOpenCodeProfile): void {
  if (definition.mode.kind !== "single" || definition.agentId !== OPENCODE_DEFAULT_AGENT_ID ||
      definition.attachmentIds?.length || !definition.prompt.trim()) {
    throw new OpenCodePreparationError("unsupported_task", "This scheduler currently prepares single OpenCode text turns")
  }
  if (!isAbsolute(definition.workspace)) {
    throw new OpenCodePreparationError("workspace_unavailable", "The saved OpenCode workspace must be absolute")
  }
  if (profile.identity.kind === "managed") {
    try {
      if (statSync(definition.workspace).isDirectory()) return
    } catch {
      // A saved workspace may have been moved or removed.
    }
    throw new OpenCodePreparationError("workspace_unavailable", "The saved OpenCode workspace is unavailable")
  }
}

export function sameScheduledWorkspace(returned: string | undefined, expected: string, local: boolean): boolean {
  if (!returned || !isAbsolute(returned)) return false
  if (relative(expected, returned) === "") return true
  if (local) {
    try {
      return relative(realpathSync(expected), realpathSync(returned)) === ""
    } catch {
      // Fail closed if a path disappears while validating the session.
    }
  }
  return false
}

async function preflightModel(api: ApiClient, requested: string | undefined, configRoot: string) {
  const [config, providers] = await Promise.all([api.getConfig(), api.getProviders()])
  const model = requested || config.model || undefined
  const zen = providers.find((provider) => provider.id === "opencode")
  if (model) {
    const slash = model.indexOf("/")
    const provider = providers.find((entry) => entry.id === model.slice(0, slash))
    if (slash <= 0 || !provider?.connected.includes(model.slice(slash + 1))) {
      throw new OpenCodePreparationError("model_unavailable", "The selected OpenCode model is unavailable")
    }
  } else if (!providers.some((provider) => provider.connected.length > 0)) {
    throw new OpenCodePreparationError("model_unavailable", "No OpenCode model is available")
  }

  const zenModelRequiresConsent = (id: string) =>
    id.startsWith(ZEN_MODEL_PREFIX) &&
    usesFreeOrUnknownZenModel(zen?.models.find((entry) => entry.id === id.slice(ZEN_MODEL_PREFIX.length)))
  // Without an explicit or configured model, OpenCode can use any connected
  // recent model. Require consent if one of those could be a free Zen model.
  const requiresConsent = (model
    ? zenModelRequiresConsent(model)
    : zen?.connected.some((id) => zenModelRequiresConsent(`${ZEN_MODEL_PREFIX}${id}`)) === true) ||
    (typeof config.small_model === "string" && zenModelRequiresConsent(config.small_model))
  if (requiresConsent) assertFreeTrialConsent(configRoot)
  return { model, requiresConsent }
}

/** Check the model in its actual workspace without creating or starting a conversation. */
export async function validateScheduledOpenCodeConfiguration(definition: TaskDefinition, profile: ResolvedOpenCodeProfile): Promise<void> {
  validateTask({ ...definition, mode: { kind: "single" } }, profile)
  const api = createApiClient({ ...profile.connection, workingDirectory: definition.workspace, timeoutMs: 4000 })
  try {
    await preflightModel(api, definition.model, profile.configRoot)
  } catch (error) {
    throw error instanceof OpenCodePreparationError ? error : connectionFailure(error)
  }
}

function connectionFailure(error: unknown): OpenCodePreparationError {
  // Custom endpoints can return arbitrary bodies and status labels. Keep both
  // out of the task history and logs while retaining a useful HTTP status.
  const status = error instanceof ApiError ? ` (HTTP ${error.status})` : ""
  return new OpenCodePreparationError("connection_failed", `The configured OpenCode connection failed${status}`)
}

export function validatePreparedProfile(profile: ResolvedOpenCodeProfile, readCurrent: () => ResolvedOpenCodeProfile): void {
  try {
    const current = readCurrent()
    if (sameOpenCodeIdentity(profile.identity, current.identity) && profile.configRoot === current.configRoot &&
        profile.connection.baseUrl === current.connection.baseUrl &&
        profile.connection.username === current.connection.username &&
        profile.connection.password === current.connection.password) return
  } catch {
    // An unreadable or replaced profile cannot authorize the prepared connection.
  }
  throw new OpenCodePreparationError("profile_changed", "The OpenCode profile changed before submission")
}

interface OpenCodeTeamTurn {
  createSession(connector: Connector, backend: OpenCodeBackend, messageId: string): Promise<SessionRef>
  discardSession(connector: Connector, sessionId: string): Promise<void>
  promptOptions: Pick<PromptOptions, "system" | "tools">
}

export async function prepareOpenCodeTurn(
  definition: TaskDefinition,
  initialProfile?: ResolvedOpenCodeProfile,
  revalidate?: () => ResolvedOpenCodeProfile,
  team?: OpenCodeTeamTurn,
): Promise<PreparedOpenCodeTurn> {
  const profile = initialProfile ?? resolveOpenCodeProfile()
  const readCurrent = revalidate ?? (initialProfile ? undefined : () => resolveOpenCodeProfileForTask(profile.identity))
  validateTask(team ? { ...definition, mode: { kind: "single" } } : definition, profile)
  const { workspace, title, prompt } = definition
  const backend = new OpenCodeBackend({ ...profile.connection, workingDirectory: workspace })
  const connector = new Connector()
  connector.registerBackend(backend)
  let teamSession: SessionRef | undefined

  try {
    const { model, requiresConsent } = await preflightModel(backend.api, definition.model, profile.configRoot)
    // The fresh session has no earlier turns. Keep this first message before
    // server-generated assistant IDs even when the custom server's clock differs.
    const messageId = `msg_000000000000${randomBytes(7).toString("hex")}`
    const session = team
      ? teamSession = await team.createSession(connector, backend, messageId)
      : await backend.api.createSession({ title })
    const directory = team ? session.directory : session.directory ?? workspace
    if (!sameScheduledWorkspace(directory, workspace, profile.identity.kind === "managed")) {
      throw new OpenCodePreparationError("workspace_unavailable", "OpenCode created the session in a different workspace")
    }
    const discardEmptySession = async () => {
      if (profile.identity.kind !== "managed" || !("time" in session) || !session.directory ||
          !session.slug || session.title !== title ||
          !Number.isSafeInteger(session.time?.created) || !Number.isSafeInteger(session.time?.updated)) return
      // Preserve the session if the pinned server cannot prove it is unused.
      await backend.api.discardEmptySession(session.id, {
        directory: session.directory, title: session.title, slug: session.slug,
        createdAt: session.time.created, updatedAt: session.time.updated,
      }).catch(() => {})
    }
    let state: "prepared" | "validation_failed" | "closed" = "prepared"
    const validateBeforeSubmit = () => {
      if (readCurrent) validatePreparedProfile(profile, readCurrent)
      if (requiresConsent) assertFreeTrialConsent(profile.configRoot)
    }
    return {
      sessionId: session.id,
      messageId,
      backendIdentity: profile.identity,
      engineDeadline: profile.identity.kind === "managed",
      engineGeneration: profile.identity.kind === "managed" ? managedEngineGeneration(profile.connection.baseUrl) : undefined,
      validateBeforeSubmit,
      async discard() {
        if (state === "closed") return
        state = "closed"
        if (team) {
          void team.discardSession(connector, session.id).catch(() => {}).finally(() => connector.dispose())
          return
        }
        try {
          await discardEmptySession()
        } finally {
          connector.dispose()
        }
      },
      async submit() {
        if (state !== "prepared") throw new Error("This OpenCode turn was already attempted")
        try {
          validateBeforeSubmit()
        } catch (error) {
          state = team ? "closed" : "validation_failed"
          if (team) connector.dispose()
          throw error
        }
        state = "closed"
        try {
          await connector.prompt(session.id, prompt, {
            ...team?.promptOptions, model, messageID: messageId, scheduled: profile.identity.kind === "managed",
          })
        } catch (error) {
          throw error instanceof OpenCodePreparationError ? error : connectionFailure(error)
        } finally {
          connector.dispose()
        }
      },
    }
  } catch (error) {
    if (team && teamSession) await team.discardSession(connector, teamSession.id).catch(() => {})
    connector.dispose()
    throw error instanceof OpenCodePreparationError ? error : connectionFailure(error)
  }
}
