// Team-session endpoints (017 Team 页 / 018 统一交互). Creation lives in the
// sidecar because it owns the team registry and the ACP twin binding:
//
//   POST: Leader/twin opencode session created as a ROOT in the user
//   workspace (018 A-4) — it enters the sidebar like any chat and gets the
//   opencode auto-title; Team identity comes from the registry, not from a
//   hidden parent. (Delegate CHILD sessions keep their hidden-parent
//   exclusion — that mechanism lives in orchestration.ts, untouched.)
//   For ACP leaders additionally the ACP session bound to the twin id with
//   orchestrate + systemPrompt.
//
// opencode leaders get their delegate tools from the global orchestrator MCP
// entry, which the DESKTOP silently ensures (write_mcp_config needs Tauri).

import { Hono } from "hono"
import type { Connector, SessionRef } from "@agent/connector"
import { loadTeamSessions, saveTeamSessions, type TeamSessionEntry } from "./team-store.js"

/** The slice of ACPManager the team routes need (structural, for tests). */
export interface TeamACPManager {
  createSession(
    agentId: string,
    cwd: string,
    clientSessionId?: string,
    opts?: { orchestrate?: boolean; systemPrompt?: string; scheduledMessageId?: string },
  ): Promise<string>
  deleteSession(sessionId: string): boolean
}

export interface TeamRouteDeps {
  connectorFor(workspace: string): Connector
  manager: TeamACPManager
}

interface TeamCreation {
  workspace: string
  leaderAgentId: string
  members?: string[]
  systemPrompt?: string
  title?: string
}

interface ScheduledTeamCreation {
  /** The same Connector used for validation and the first scheduled prompt. */
  connector?: Connector
  scheduledMessageId?: string
  validateSession?(session: SessionRef): void
}

export function createTeamSessions(deps: TeamRouteDeps) {
  return {
    async create(input: TeamCreation, options?: ScheduledTeamCreation): Promise<TeamSessionEntry> {
      const connector = options?.connector ?? deps.connectorFor(input.workspace)
      // Root session, no title: opencode auto-titles it from the first prompt
      // (018 A-4 — the registry title is only a legacy-display fallback).
      const ref = await connector.createSession({
        backend: "opencode",
        directory: input.workspace,
      })
      let acpCreated = false
      try {
        options?.validateSession?.(ref)
        if (input.leaderAgentId.startsWith("acp:")) {
          const rawId = input.leaderAgentId.slice("acp:".length)
          await deps.manager.createSession(rawId, input.workspace, ref.id, {
            orchestrate: true,
            systemPrompt: input.systemPrompt,
            ...(options?.scheduledMessageId && { scheduledMessageId: options.scheduledMessageId }),
          })
          acpCreated = true
        }
        const entry: TeamSessionEntry = {
          id: ref.id,
          workspace: input.workspace,
          leaderAgentId: input.leaderAgentId,
          members: input.members ?? [],
          title: input.title,
          createdAt: Date.now(),
        }
        saveTeamSessions([...loadTeamSessions(), entry])
        return entry
      } catch (error) {
        if (acpCreated) {
          try { deps.manager.deleteSession(ref.id) } catch {}
        }
        await connector.deleteSession(ref.id).catch(() => {})
        throw error
      }
    },

    list(workspace?: string): TeamSessionEntry[] {
      return loadTeamSessions()
        .filter((entry) => !workspace || entry.workspace === workspace)
        .sort((a, b) => b.createdAt - a.createdAt)
    },

    async remove(id: string, connector?: Connector): Promise<boolean> {
      const sessions = loadTeamSessions()
      const entry = sessions.find((session) => session.id === id)
      if (!entry) return false
      saveTeamSessions(sessions.filter((session) => session !== entry))
      // Best-effort cleanup of the underlying conversations; the registry
      // removal alone already hides the session from every list.
      if (entry.leaderAgentId.startsWith("acp:")) deps.manager.deleteSession(id)
      await (connector ?? deps.connectorFor(entry.workspace)).deleteSession(id).catch(() => {})
      return true
    },
  }
}

export type TeamSessions = ReturnType<typeof createTeamSessions>

export function teamRoutes(deps: TeamRouteDeps, teams = createTeamSessions(deps)): Hono {
  const app = new Hono()

  app.post("/orchestration/team/sessions", async (c) => {
    const body = await c.req.json<Partial<TeamCreation>>().catch(() => null)
    if (!body?.workspace || !body?.leaderAgentId) {
      return c.json({ error: "workspace and leaderAgentId are required" }, 400)
    }

    try {
      const session = await teams.create({ ...body, workspace: body.workspace, leaderAgentId: body.leaderAgentId })
      return c.json({ session }, 201)
    } catch (err) {
      return c.json({ error: errMsg(err) }, 502)
    }
  })

  app.get("/orchestration/team/sessions", (c) => {
    return c.json({ sessions: teams.list(c.req.query("workspace")) })
  })

  app.delete("/orchestration/team/sessions/:id", async (c) => {
    return await teams.remove(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "unknown team session" }, 404)
  })

  return app
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
