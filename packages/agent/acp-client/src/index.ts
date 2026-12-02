import { initializeManagedBrandContext, readNativeControl, sidecarPort } from "@agent/brand/node"

// ACP Client Sidecar entry point (:4099).
//
// Subcommand dispatch runs BEFORE any server/manager construction:
// `acp-client delegate-mcp` is a stdio MCP shim whose stdout belongs to the
// MCP protocol — starting Bun.serve or logging to stdout there would corrupt
// the stream (knowledge-sidecar mcp-stdio precedent).

async function startServer(scheduleControl?: string, deliveryControl?: string): Promise<void> {
  const { createServer } = await import("./acp-server.js")
  const { ACPManager } = await import("./acp-manager.js")
  const { loadAgentConfigs, agentsConfigPath } = await import("./agents-config.js")
  const { createOrchestrator } = await import("./orchestration.js")
  const { orchestrationRoutes } = await import("./orchestration-routes.js")
  const { createTeamSessions, teamRoutes } = await import("./team-routes.js")
  const { teamMembersForWorkspace } = await import("./team-store.js")
  const { createSchedulingRoutes } = await import("./scheduling/schedule-routes.js")

  const ACP_PORT = sidecarPort("ACP_CLIENT_PORT", 4099)

  // Inbound Basic auth credentials, injected by the Tauri host (ADR-028's
  // per-install random password). Fail fast rather than start unauthenticated:
  // /orchestration/* can spawn agents, so an unprotected port is worse than not
  // starting. Not reached by `delegate-mcp`, which never opens a port.
  const password = process.env.ULTRAWORK_SIDECAR_PASSWORD
  if (!password) {
    throw new Error("ULTRAWORK_SIDECAR_PASSWORD is not set — the Tauri host must spawn acp-client with this env var")
  }
  const auth = { username: process.env.ULTRAWORK_SIDECAR_USERNAME ?? "opencode", password }

  const configs = loadAgentConfigs()
  const manager = new ACPManager(configs)
  const app = createServer(manager, auth)
  // Share the registry, session admission and delegates with regular Team chat.
  const orchestration = createOrchestrator(manager)
  const { orchestrator, delegates, connectorFor } = orchestration
  orchestrator.loadPersisted()
  const teamDeps = { connectorFor, manager }
  const teams = createTeamSessions(teamDeps)
  let scheduler: import("./scheduling/schedule-service.js").ScheduleService | undefined
  let scheduledBackends: ReturnType<typeof import("./scheduling/chat-backends.js").createScheduledChatBackends> | undefined
  if (scheduleControl) {
    try {
      const { openManagedScheduleService } = await import("./scheduling/schedule-service.js")
      const { createScheduledChatBackends } = await import("./scheduling/chat-backends.js")
      scheduledBackends = createScheduledChatBackends({ manager, orchestration, teams })
      scheduler = openManagedScheduleService(deliveryControl, scheduledBackends)
      scheduler.start()
    } catch {
      void scheduler?.close().catch(() => {})
      scheduler = undefined
      scheduledBackends?.dispose()
      scheduledBackends = undefined
      console.warn("[acp] Scheduling is unavailable")
    }
  }
  app.route("/", createSchedulingRoutes(scheduler, scheduleControl))

  // Team-session registry + leader creation (017 Team 页 / 018 leader = root).
  app.route("/", teamRoutes(teamDeps, teams))
  app.route(
    "/",
    orchestrationRoutes(orchestrator, delegates, {
      // Delegate targets offered to the shim's list_agents tool: every
      // configured ACP agent (namespaced) plus the default opencode backend.
      listAgents: () => [
        { id: "opencode:default", name: "OpenCode", status: "available" },
        ...manager.listAgents().map((agent) => ({
          id: `acp:${agent.id}`,
          name: agent.label,
          // Transport state must not leak to the LLM: "disconnected" only
          // means lazy — delegate auto-connects. A leader shown
          // "disconnected" refuses to delegate (live-observed, 2026-06-12);
          // only a real spawn error makes the target unavailable.
          status: agent.status === "error" ? "error" : "available",
          description: agent.description,
        })),
      ],
      // 018: hard-enforce Team member selection on delegate + list_agents.
      teamMembersForWorkspace,
    }),
  )

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: ACP_PORT,
    idleTimeout: 0,
    fetch: (req) => app.fetch(req),
  })

  console.log(`[acp] sidecar listening on http://127.0.0.1:${server.port}`)
  console.log(`[acp] agents config: ${agentsConfigPath()} (${configs.map((c) => c.id).join(", ") || "none"})`)

  let shuttingDown = false
  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    void Promise.allSettled([scheduler?.close(), manager.shutdown()]).finally(() => {
      scheduledBackends?.dispose()
      process.exit(0)
    })
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

async function main(): Promise<void> {
  const context = initializeManagedBrandContext()
  if (process.argv[2] === "delegate-mcp") {
    const { runDelegateMcp } = await import("./delegate-mcp.js")
    await runDelegateMcp()
  } else {
    const managedPipe = context && process.env.ULTRAWORK_SCHEDULER_CONTROL === "stdin-v1"
    delete process.env.ULTRAWORK_SCHEDULER_CONTROL
    const control = managedPipe ? await readNativeControl(Bun.stdin.stream()) : undefined
    await startServer(control?.schedulerControlToken, control?.deliveryControlToken)
  }
}

main().catch((err) => {
  console.error("[acp] sidecar failed:", err)
  process.exit(1)
})
