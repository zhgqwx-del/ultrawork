// /orchestration/* route shapes against a stubbed Orchestrator.

import { describe, it, expect } from "bun:test"
import { realpathSync } from "node:fs"
import type { Connector, ConnectorEventHandler } from "@agent/connector"
import type {
  DelegateEvent,
  DelegateManager,
  DelegateRecord,
  DelegateResult,
  Orchestrator,
  OrchestrationRun,
  OrchestratorEvent,
  SpawnOptions,
  TaskResult,
} from "@agent/orchestrator"
import {
  DelegateManager as RealDelegateManager,
  DelegateRequestError,
  GovernanceError,
  RecipeValidationError,
  RunNotCancellableError,
  RunNotFoundError,
} from "@agent/orchestrator"
import { orchestrationRoutes } from "../orchestration-routes.js"

function sampleRun(id = "run_1"): OrchestrationRun {
  return {
    version: 1,
    id,
    recipe: { name: "n", workspace: "/ws", steps: [{ id: "a", agentId: "opencode:default", taskPrompt: "t", inputs: [] }] },
    status: "running",
    steps: [{ id: "a", agentId: "opencode:default", status: "running" }],
    createdAt: 1,
    updatedAt: 2,
  }
}

interface StubBehavior {
  createRun?: (recipe: unknown) => Promise<OrchestrationRun>
  cancelRun?: (runId: string) => Promise<void>
  runs?: OrchestrationRun[]
  subscribeRun?: (runId: string, handler: (e: OrchestratorEvent) => void) => () => void
}

function stubOrchestrator(behavior: StubBehavior = {}): Orchestrator {
  const runs = behavior.runs ?? [sampleRun()]
  return {
    createRun: behavior.createRun ?? (async () => sampleRun()),
    cancelRun: behavior.cancelRun ?? (async () => {}),
    listRuns: () => runs,
    getRun: (id: string) => runs.find((r) => r.id === id),
    subscribeRun: behavior.subscribeRun ?? (() => () => {}),
  } as unknown as Orchestrator
}

function sampleDelegate(id = "dlg_1"): DelegateRecord {
  return {
    id,
    agentId: "acp:claude",
    task: "do the thing",
    workspace: "/ws",
    status: "running",
    startedAt: 1,
  }
}

interface DelegateStubBehavior {
  delegate?: (req: unknown) => Promise<DelegateResult>
  records?: DelegateRecord[]
  subscribe?: (handler: (e: DelegateEvent) => void) => () => void
}

function stubDelegates(behavior: DelegateStubBehavior = {}): DelegateManager {
  return {
    delegate:
      behavior.delegate ??
      (async () => ({ status: "completed", sessionId: "child-1", deliverable: "done" }) as DelegateResult),
    list: () => behavior.records ?? [sampleDelegate()],
    snapshot: () => ({ type: "delegate.snapshot", properties: { delegates: behavior.records ?? [sampleDelegate()], interactions: [] } }),
    subscribe: behavior.subscribe ?? (() => () => {}),
  } as unknown as DelegateManager
}

function makeApp(
  behavior: StubBehavior = {},
  delegateBehavior: DelegateStubBehavior = {},
  teamMembersForWorkspace?: (ws: string) => Set<string> | null,
) {
  return orchestrationRoutes(stubOrchestrator(behavior), stubDelegates(delegateBehavior), {
    listAgents: () => [
      { id: "opencode:default", name: "OpenCode", status: "available" },
      { id: "acp:claude", name: "Claude", status: "available" },
      { id: "acp:gemini", name: "Gemini", status: "available" },
    ],
    teamMembersForWorkspace,
  })
}

describe("orchestration routes", () => {
  it("POST /orchestration/runs creates a run (201)", async () => {
    const app = makeApp()
    const res = await app.request("/orchestration/runs", {
      method: "POST",
      body: JSON.stringify({ recipe: { name: "n", workspace: "/ws", steps: [] } }),
      headers: { "Content-Type": "application/json" },
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { run: OrchestrationRun }
    expect(body.run.id).toBe("run_1")
  })

  it("POST /orchestration/runs rejects a missing recipe (400)", async () => {
    const app = makeApp()
    const res = await app.request("/orchestration/runs", { method: "POST", body: "{}" })
    expect(res.status).toBe(400)
  })

  it("POST /orchestration/runs maps RecipeValidationError to 400", async () => {
    const app = makeApp({
      createRun: async () => {
        throw new RecipeValidationError("bad workspace")
      },
    })
    const res = await app.request("/orchestration/runs", {
      method: "POST",
      body: JSON.stringify({ recipe: { name: "n" } }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe("bad workspace")
  })

  it("GET /orchestration/runs lists runs", async () => {
    const app = makeApp()
    const res = await app.request("/orchestration/runs")
    expect(res.status).toBe(200)
    expect(((await res.json()) as { runs: OrchestrationRun[] }).runs).toHaveLength(1)
  })

  it("GET /orchestration/runs/:id returns 404 for unknown runs", async () => {
    const app = makeApp()
    expect((await app.request("/orchestration/runs/run_1")).status).toBe(200)
    expect((await app.request("/orchestration/runs/run_nope")).status).toBe(404)
  })

  it("POST cancel maps domain errors to 404/409", async () => {
    const notFound = makeApp({
      cancelRun: async () => {
        throw new RunNotFoundError("run_x")
      },
    })
    expect((await notFound.request("/orchestration/runs/run_x/cancel", { method: "POST" })).status).toBe(404)

    const terminal = makeApp({
      cancelRun: async () => {
        throw new RunNotCancellableError("completed")
      },
    })
    expect((await terminal.request("/orchestration/runs/run_1/cancel", { method: "POST" })).status).toBe(409)

    const ok = makeApp()
    const res = await ok.request("/orchestration/runs/run_1/cancel", { method: "POST" })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
  })

  it("GET events streams a full snapshot first, then live events", async () => {
    let pushEvent: ((e: OrchestratorEvent) => void) | undefined
    const app = makeApp({
      subscribeRun: (_runId, handler) => {
        pushEvent = handler
        return () => {}
      },
    })
    const res = await app.request("/orchestration/runs/run_1/events")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const first = decoder.decode((await reader.read()).value)
    expect(first).toContain('"type":"run.updated"')
    expect(first).toContain('"id":"run_1"')

    // The stream callback registers subscribeRun after the snapshot write —
    // wait for it before pushing a live event.
    while (!pushEvent) await new Promise((resolve) => setTimeout(resolve, 1))
    pushEvent({ type: "step.updated", properties: { runId: "run_1", step: { id: "a", agentId: "x", status: "completed" } } })
    const second = decoder.decode((await reader.read()).value)
    expect(second).toContain('"type":"step.updated"')
    await reader.cancel()
  })

  it("GET events returns 404 for unknown runs", async () => {
    const app = makeApp()
    expect((await app.request("/orchestration/runs/run_nope/events")).status).toBe(404)
  })
})

describe("delegate routes", () => {
  it("POST /orchestration/delegate returns the D-2 contract on completion", async () => {
    let seen: unknown
    const app = makeApp(
      {},
      {
        delegate: async (req) => {
          seen = req
          return {
            status: "completed",
            sessionId: "child-1",
            deliverable: "the answer",
            tokens: { input: 10, output: 20 },
            cost: 0.01,
          }
        },
      },
    )
    const res = await app.request("/orchestration/delegate", {
      method: "POST",
      body: JSON.stringify({ agentId: "acp:claude", task: "do it", workspace: "/ws" }),
      headers: { "Content-Type": "application/json" },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result: DelegateResult }
    expect(body.result.deliverable).toBe("the answer")
    expect(body.result.sessionId).toBe("child-1")
    expect(seen).toEqual({ agentId: "acp:claude", task: "do it", workspace: "/ws" })
  })

  it("POST /orchestration/delegate maps errors: 400 request, 429 governance, 500 other", async () => {
    expect((await makeApp().request("/orchestration/delegate", { method: "POST", body: "not json{" })).status).toBe(400)

    const invalid = makeApp(
      {},
      {
        delegate: async () => {
          throw new DelegateRequestError("agentId is required")
        },
      },
    )
    expect((await invalid.request("/orchestration/delegate", { method: "POST", body: "{}" })).status).toBe(400)

    const governed = makeApp(
      {},
      {
        delegate: async () => {
          throw new GovernanceError("depth exceeded")
        },
      },
    )
    expect((await governed.request("/orchestration/delegate", { method: "POST", body: "{}" })).status).toBe(429)

    const broken = makeApp(
      {},
      {
        delegate: async () => {
          throw new Error("boom")
        },
      },
    )
    expect((await broken.request("/orchestration/delegate", { method: "POST", body: "{}" })).status).toBe(500)
  })

  it("GET /orchestration/delegates lists records", async () => {
    const res = await makeApp().request("/orchestration/delegates")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { delegates: DelegateRecord[] }
    expect(body.delegates).toHaveLength(1)
    expect(body.delegates[0].id).toBe("dlg_1")
  })

  it("GET /orchestration/delegates/events streams a snapshot first, then live events", async () => {
    let push: ((e: DelegateEvent) => void) | undefined
    const app = makeApp(
      {},
      {
        subscribe: (handler) => {
          push = handler
          return () => {}
        },
      },
    )
    const res = await app.request("/orchestration/delegates/events")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const first = decoder.decode((await reader.read()).value)
    expect(first).toContain('"type":"delegate.snapshot"')
    expect(first).toContain('"id":"dlg_1"')

    while (!push) await new Promise((resolve) => setTimeout(resolve, 1))
    push({ type: "delegate.updated", properties: { delegate: { ...sampleDelegate(), status: "completed" } } })
    const second = decoder.decode((await reader.read()).value)
    expect(second).toContain('"type":"delegate.updated"')
    await reader.cancel()
  })

  it("replays a Team member's pending asks and only answers an exact live request", async () => {
    const workspace = realpathSync(process.cwd())
    const permission = { id: "perm-live", sessionID: "child-live", permission: "edit", patterns: ["project"], metadata: {}, always: [] }
    const question = { id: "question-live", sessionID: "child-live", questions: [{ header: "Child choice", question: "Select a target?", options: [{ label: "Project", description: "Default" }] }] }
    let onChildEvent: ConnectorEventHandler | undefined
    let settle!: (result: TaskResult) => void
    const done = new Promise<TaskResult>((resolve) => { settle = resolve })
    const orchestrator = {
      spawn: async (options: SpawnOptions) => {
        onChildEvent = options.onEvent
        return { taskId: "task-fixture", sessionId: "child-live", agentId: options.agentId, done }
      },
    } as unknown as Orchestrator
    const replies: Array<[string, unknown]> = []
    const connector = {
      getBackend: () => ({
        api: {
          listPermissions: async () => [permission],
          listQuestions: async () => [question],
          replyQuestion: async (id: string, answers: string[][]) => { replies.push([id, answers]) },
        },
        replyPermission: async (sessionId: string, id: string, reply: string) => { replies.push([id, [sessionId, reply]]) },
      }),
      capabilitiesOf: () => ({ model: false }),
    } as unknown as Connector
    const delegates = new RealDelegateManager({ orchestrator, connectorFor: () => connector })
    const app = orchestrationRoutes(orchestrator, delegates, { listAgents: () => [] })
    const run = delegates.delegate({ agentId: "opencode:default", task: "Wait for the user", workspace, ownerSessionId: "team-owner" })
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    async function snapshot() {
      reader = (await app.request("/orchestration/delegates/events")).body!.getReader()
      const frame = new TextDecoder().decode((await reader.read()).value)
      await reader.cancel()
      reader = undefined
      return JSON.parse(frame.trim().replace(/^data: */, ""))
    }
    try {
      while (!delegates.list()[0]?.sessionId) await Promise.resolve()
      const [child] = delegates.list()
      onChildEvent!({ type: "permission.asked", properties: permission })
      onChildEvent!({ type: "question.asked", properties: question })
      // A backend event for another session must not enter this delegate's state.
      onChildEvent!({ type: "permission.asked", properties: { ...permission, id: "foreign", sessionID: "other-child" } })
      expect((await snapshot()).properties.interactions).toEqual([
        { delegateId: child.id, sessionId: child.sessionId, kind: "permission", request: permission },
        { delegateId: child.id, sessionId: child.sessionId, kind: "question", request: question },
      ])
      const reply = (body: Record<string, unknown>) => app.request(`/orchestration/delegates/${child.id}/interaction`, {
        method: "POST", body: JSON.stringify({ ownerSessionId: "team-owner", sessionId: child.sessionId, workspace, ...body }),
      })
      expect((await reply({ kind: "permission", requestId: permission.id, reply: "once", ownerSessionId: "other-owner" })).status).toBe(409)
      expect((await reply({ kind: "permission", requestId: permission.id, reply: "once", sessionId: "other-child" })).status).toBe(409)
      expect((await reply({ kind: "permission", requestId: question.id, reply: "once" })).status).toBe(409)
      expect(replies).toEqual([])
      expect((await reply({ kind: "permission", requestId: permission.id, reply: "once" })).status).toBe(200)
      expect((await reply({ kind: "permission", requestId: permission.id, reply: "once" })).status).toBe(409)
      expect((await snapshot()).properties.interactions).toEqual([
        { delegateId: child.id, sessionId: child.sessionId, kind: "question", request: question },
      ])
      expect((await reply({ kind: "question", requestId: question.id, answers: [["Project"]] })).status).toBe(200)
      expect(replies).toEqual([[permission.id, [child.sessionId, "once"]], [question.id, [["Project"]]]])
      expect((await snapshot()).properties.interactions).toEqual([])
    } finally {
      await reader?.cancel()
      settle({ status: "cancelled", sessionId: "child-live" })
      await run
    }
  })

  it("GET /orchestration/agents lists delegate targets", async () => {
    const res = await makeApp().request("/orchestration/agents")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { agents: Array<{ id: string }> }
    expect(body.agents[0].id).toBe("opencode:default")
  })

  it("GET /orchestration/agents scopes to Team members when ?workspace= has a Team (018)", async () => {
    const scope = (ws: string) => (ws === "/team-ws" ? new Set(["opencode:default", "acp:claude"]) : null)
    const app = makeApp({}, {}, scope)
    // No workspace → full global list (general delegate case).
    const all = (await (await app.request("/orchestration/agents")).json()) as { agents: Array<{ id: string }> }
    expect(all.agents.map((a) => a.id)).toEqual(["opencode:default", "acp:claude", "acp:gemini"])
    // Team workspace → filtered to members (gemini excluded).
    const scoped = (await (
      await app.request("/orchestration/agents?workspace=%2Fteam-ws")
    ).json()) as { agents: Array<{ id: string }> }
    expect(scoped.agents.map((a) => a.id)).toEqual(["opencode:default", "acp:claude"])
  })
})

describe("delegate member enforcement (018)", () => {
  const scope = (ws: string) => (ws === "/team-ws" ? new Set(["opencode:default", "acp:claude"]) : null)

  it("rejects delegation to a non-member with 403", async () => {
    const app = makeApp({}, {}, scope)
    const res = await app.request("/orchestration/delegate", {
      method: "POST",
      body: JSON.stringify({ agentId: "acp:gemini", task: "t", workspace: "/team-ws" }),
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toContain("acp:gemini")
  })

  it("allows delegation to a member", async () => {
    const app = makeApp({}, {}, scope)
    const res = await app.request("/orchestration/delegate", {
      method: "POST",
      body: JSON.stringify({ agentId: "acp:claude", task: "t", workspace: "/team-ws" }),
    })
    expect(res.status).toBe(200)
  })

  it("does not restrict workspaces without a Team (general delegate case)", async () => {
    const app = makeApp({}, {}, scope)
    const res = await app.request("/orchestration/delegate", {
      method: "POST",
      body: JSON.stringify({ agentId: "acp:gemini", task: "t", workspace: "/other-ws" }),
    })
    expect(res.status).toBe(200)
  })
})
