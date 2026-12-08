#!/usr/bin/env bun
/**
 * Run the four already-built sidecars for Ultrawork and MyWork in one disposable
 * HOME. No app/WebView, rebuild, real credentials, or port-based process cleanup.
 * Usage: bun run --bun scripts/verify-brand-sidecars.ts [--keep] [--agents] [--models] [--schedules]
 * Optional --target <native-tauri-triple> selects existing binaries.
 * --binaries-dir <dir> probes an unpacked application's actual sidecars instead
 * (without the source tree's -target suffix), including relocated/Unicode paths.
 * --rollback-acp <file> with --schedules uses the exact previous installed ACP
 * to exercise upgrade and rollback within the same isolated scheduler fixture.
 */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DEFAULT_BRAND, resolveIdentity, type BrandIdentity } from "../packages/core/brand/src/index"
import type { RuntimeBrandContext } from "../packages/core/brand/src/node"
import { brandModelFixture } from "./brand-model-fixture"

type Role = "opencode" | "gateway" | "knowledge" | "acp"
const ROLES: Role[] = ["opencode", "gateway", "knowledge", "acp"]
const NAMES: Record<Role, string> = {
  opencode: "opencode-server", gateway: "channel-gateway", knowledge: "knowledge-sidecar", acp: "acp-client",
}
const HEALTH: Record<Role, string> = {
  opencode: "/global/health", gateway: "/channel/health", knowledge: "/kb/health", acp: "/acp/health",
}
const repo = resolve(import.meta.dir, "..")
const argv = process.argv.slice(2)
const targetIndex = argv.indexOf("--target")
const target = targetIndex < 0 ? nativeTarget() : argv[targetIndex + 1]
const binaryDirectoryIndex = argv.indexOf("--binaries-dir")
const binaryDirectoryArg = binaryDirectoryIndex < 0 ? undefined : argv[binaryDirectoryIndex + 1]
if (binaryDirectoryIndex >= 0 && (!binaryDirectoryArg || binaryDirectoryArg.startsWith("--"))) throw new Error("--binaries-dir requires a directory")
const binaryDirectory = binaryDirectoryArg ? resolve(binaryDirectoryArg) : undefined
const rollbackIndex = argv.indexOf("--rollback-acp")
const rollbackBinaryArg = rollbackIndex < 0 ? undefined : argv[rollbackIndex + 1]
if (rollbackIndex >= 0 && (!rollbackBinaryArg || rollbackBinaryArg.startsWith("--"))) throw new Error("--rollback-acp requires an ACP binary")
const rollbackBinary = rollbackBinaryArg ? resolve(rollbackBinaryArg) : undefined
const keep = argv.includes("--keep")
const schedules = argv.includes("--schedules")
if (rollbackBinary) assert(schedules && existsSync(rollbackBinary), "--rollback-acp requires --schedules and an existing ACP binary")
const models = argv.includes("--models") || schedules
const agents = argv.includes("--agents") || models
if (!target || target !== nativeTarget()) throw new Error("--target must name this machine's native Tauri target")
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--target" || argv[i] === "--binaries-dir" || argv[i] === "--rollback-acp") { i++; continue }
  if (!["--keep", "--agents", "--models", "--schedules"].includes(argv[i])) throw new Error(`Unknown argument: ${argv[i]}`)
}
const binaries = Object.fromEntries(ROLES.map((role) => [role, binaryDirectory
  ? join(binaryDirectory, `${NAMES[role]}${process.platform === "win32" ? ".exe" : ""}`)
  : join(repo, "packages", "client", "desktop", "src-tauri", "binaries", `${NAMES[role]}-${target}${process.platform === "win32" ? ".exe" : ""}`),
])) as Record<Role, string>
for (const binary of Object.values(binaries)) assert(existsSync(binary), `Build the native sidecar first: ${binary}`)

function nativeTarget(): string {
  if (process.platform === "darwin") return `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`
  if (process.platform === "win32" && process.arch === "x64") return "x86_64-pc-windows-msvc"
  if (process.platform === "linux") return `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-gnu`
  throw new Error(`Unsupported native platform: ${process.platform}/${process.arch}`)
}

interface OwnedChild {
  role: Role
  brand: string
  child: ChildProcess
  log: string
  done: Promise<void>
  exited: boolean
}
interface Reservation { server: Server; port: number }
interface Instance {
  context: RuntimeBrandContext
  contextFile: string
  ports: Record<Role, number>
  children: OwnedChild[]
  workspace: string
  marker: string
  password: string
  scheduleControl?: string
  deliveryControl?: string
  opencodeStartedAt?: string
}
const root = realpathSync(mkdtempSync(join(tmpdir(), "uw-brand-sidecars-")))
const home = join(root, "home")
const temporary = join(root, "tmp")
mkdirSync(home)
mkdirSync(temporary)
const samePassword = randomBytes(32).toString("hex")
const authorization = (instance: Instance) => `Basic ${Buffer.from(`opencode:${instance.password}`).toString("base64")}`
const reservations: Reservation[] = []
const instances: Instance[] = []
const agentState = new Map<Instance, { single: string; meta: string; team: string; run: string }>()
const checks: string[] = []
let modelFixture: ReturnType<typeof brandModelFixture> | undefined
let succeeded = false
let interrupted = false

function pass(message: string) { checks.push(message); console.log(`✓ ${message}`) }
function checkNotInterrupted() { if (interrupted) throw new Error("Verification interrupted") }
function onSignal() { interrupted = true }
process.on("SIGINT", onSignal)
process.on("SIGTERM", onSignal)
const deadline = setTimeout(() => { interrupted = true }, 150_000)

async function reserve(): Promise<Reservation> {
  const server = createServer()
  await new Promise<void>((yes, no) => { server.once("error", no); server.listen(0, "127.0.0.1", yes) })
  const address = server.address()
  assert(address && typeof address !== "string")
  const reservation = { server, port: address.port }
  reservations.push(reservation)
  return reservation
}
async function release(reservation: Reservation) {
  if (reservation.server.listening) await new Promise<void>((yes) => reservation.server.close(() => yes()))
}

function isolatedEnv(instance: Instance): NodeJS.ProcessEnv {
  // A small OS environment avoids inheriting provider secrets, managed context,
  // build-lock delegation, custom directories, or the caller's OpenCode config.
  const env: NodeJS.ProcessEnv = {}
  for (const key of ["PATH", "SystemRoot", "SYSTEMROOT", "windir", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return {
    ...env, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"), XDG_STATE_HOME: join(home, ".local", "state"),
    TMPDIR: temporary, TMP: temporary, TEMP: temporary,
    OPENCODE_TEST_HOME: home, OPENCODE_TEST_MANAGED_CONFIG_DIR: join(root, "managed-empty"),
    OPENCODE_APP_NAME: instance.context.identity.namespace,
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: instance.password,
    OPENCODE_BASE_URL: `http://127.0.0.1:${instance.ports.opencode}`,
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CHANNEL_DB: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [], share: "disabled", autoupdate: false, ...(modelFixture ? {
      model: "brand-probe/offline", small_model: "brand-probe/offline", permission: { "*": "allow" },
      provider: { "brand-probe": { name: "Offline", npm: "@ai-sdk/openai-compatible",
        options: { baseURL: `http://127.0.0.1:${modelFixture.server.port}/${instance.context.identity.namespace}/v1`, apiKey: "offline-fixture" },
        models: { offline: { id: "offline", name: "Offline", tool_call: true } }, whitelist: ["offline"],
      } },
      mcp: { orchestrator: { type: "local", enabled: true, command: [binaries.acp, "delegate-mcp", "--brand-context", instance.contextFile] } },
    } : {}) }),
    ULTRAWORK_SIDECAR_USERNAME: "opencode", ULTRAWORK_SIDECAR_PASSWORD: instance.password,
    ULTRAWORK_BRAND_CONTEXT: JSON.stringify(instance.context),
    ULTRAWORK_BRAND_CONTEXT_FILE: instance.contextFile, ULTRAWORK_BRAND_MANAGED: "1",
    ULTRAWORK_APP_ROOT: instance.context.appRoot, ULTRAWORK_SKILLS_DIR: instance.context.skillsRoot,
    ACP_CLIENT_PORT: String(instance.ports.acp), KB_PORT: String(instance.ports.knowledge), GATEWAY_PORT: String(instance.ports.gateway),
  }
}

function launch(instance: Instance, role: Role, binary = binaries[role]): OwnedChild {
  const args = role === "opencode"
    ? ["serve", "--port", String(instance.ports.opencode), "--hostname", "127.0.0.1"]
    : ["--brand-context", instance.contextFile]
  const env = isolatedEnv(instance)
  // The actual host starts OpenCode before the ACP port is known. Its MCP shim
  // must therefore discover ACP through its own brand/instance registry.
  if (role === "opencode" && models) delete env.ACP_CLIENT_PORT
  const scheduleControl = role === "acp" ? instance.scheduleControl : undefined
  const deliveryControl = role === "acp" || role === "gateway" ? instance.deliveryControl : undefined
  if (scheduleControl || deliveryControl) env.ULTRAWORK_SCHEDULER_CONTROL = "stdin-v1"
  const child = spawn(binary, args, {
    cwd: instance.workspace, env, stdio: [scheduleControl || deliveryControl ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true,
  })
  const owned: OwnedChild = { role, brand: instance.context.identity.brandId, child, log: "", done: Promise.resolve(), exited: false }
  owned.done = new Promise<void>((yes) => {
    child.once("error", (error) => { owned.log += String(error); owned.exited = true; yes() })
    child.once("exit", () => { owned.exited = true; yes() })
  })
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => {
    owned.log = (owned.log + chunk.toString()).slice(-32_768)
  })
  instance.children.push(owned)
  if (scheduleControl || deliveryControl) {
    child.stdin!.on("error", () => { owned.log += "Scheduler bootstrap failed\n" })
    child.stdin!.end(JSON.stringify({ schemaVersion: 1, schedulerControlToken: scheduleControl, deliveryControlToken: deliveryControl }) + "\n")
  }
  return owned
}

function publishFixturePorts(instance: Instance) {
  const engine = instance.children.filter(({ role, exited }) => role === "opencode" && !exited).at(-1)
  writeFileSync(instance.context.portsRegistryPath, JSON.stringify({
    brandId: instance.context.identity.brandId, instanceId: instance.context.instanceId,
    acp: { port: instance.ports.acp }, gateway: { port: instance.ports.gateway },
    opencode: { port: instance.ports.opencode, pid: engine?.child.pid,
      identity: engine?.child.pid && { pid: engine.child.pid, startedAt: instance.opencodeStartedAt } },
  }))
}

async function request(instance: Instance, role: Role, route: string, method = "GET", body?: unknown): Promise<any> {
  checkNotInterrupted()
  const response = await fetch(`http://127.0.0.1:${instance.ports[role]}${route}`, {
    method, headers: {
      Authorization: authorization(instance),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(route.startsWith("/scheduling/") && instance.scheduleControl ? {
        "X-Ultrawork-Schedule-Control": instance.scheduleControl,
      } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12_000),
  })
  const text = await response.text()
  assert(response.ok, `${instance.context.identity.brandId}/${role} ${route}: HTTP ${response.status} ${text.slice(0, 500)}`)
  return text ? JSON.parse(text) : null
}

async function healthy(instance: Instance, role: Role): Promise<void> {
  const owned = instance.children.filter((entry) => entry.role === role).at(-1)!
  const until = Date.now() + 35_000
  let last = "not listening"
  while (Date.now() < until) {
    checkNotInterrupted()
    assert(!owned.exited, `${owned.brand}/${role} exited before health: ${owned.log.slice(-2000)}`)
    try {
      const data = await request(instance, role, HEALTH[role])
      if (role === "opencode") assert.equal(data.healthy, true)
      else {
        assert.equal(data.brandId, instance.context.identity.brandId)
        assert.equal(data.identifier, instance.context.identity.identifier)
        assert.equal(data.instanceId, instance.context.instanceId)
      }
      return
    } catch (error) { last = String(error) }
    await Bun.sleep(150)
  }
  throw new Error(`${owned.brand}/${role} health timeout: ${last}\n${owned.log.slice(-2000)}`)
}

async function stop(instance: Instance): Promise<void> {
  // Handles are the only cleanup authority: never enumerate or kill a port,
  // process name, PID from disk, or somebody else's process group.
  await Promise.all(instance.children.map(async (owned) => {
    if (owned.exited) return
    owned.child.kill("SIGTERM")
    await Promise.race([owned.done, Bun.sleep(2500)])
    if (!owned.exited) { owned.child.kill("SIGKILL"); await Promise.race([owned.done, Bun.sleep(2500)]) }
    assert(owned.exited, `Could not stop owned child ${owned.brand}/${owned.role} (pid ${owned.child.pid})`)
  }))
}

async function makeInstance(identity: BrandIdentity): Promise<Instance> {
  const ns = identity.namespace
  const appRoot = join(home, `.${ns}`)
  const configRoot = join(home, ".config", ns)
  const context: RuntimeBrandContext = {
    schemaVersion: 1, identity, instanceId: randomBytes(16).toString("hex"), ownerPid: process.pid,
    actualIdentifier: identity.identifier, appRoot, configRoot, dataRoot: join(home, ".local", "share", ns),
    cacheRoot: join(home, ".cache", ns), stateRoot: join(home, ".local", "state", ns),
    skillsRoot: join(configRoot, "skills"), portsRegistryPath: join(appRoot, "run", "ports.json"),
  }
  mkdirSync(join(appRoot, "run"), { recursive: true })
  const contextFile = join(appRoot, "run", "brand-context.json")
  writeFileSync(contextFile, JSON.stringify(context), { mode: 0o600 })
  // Both backends see the same directory, so a session-list query cannot hide
  // a shared database behind different workspace filters.
  const workspace = join(root, "workspace")
  mkdirSync(workspace, { recursive: true })
  const instance: Instance = {
    context, contextFile, ports: {} as Record<Role, number>, children: [], workspace, marker: `brand_probe_${ns}`,
    password: schedules && instances.length ? randomBytes(32).toString("hex") : samePassword,
    ...(schedules ? { scheduleControl: randomBytes(32).toString("hex"), deliveryControl: randomBytes(32).toString("hex") } : {}),
  }
  if (schedules) {
    mkdirSync(configRoot, { recursive: true })
    mkdirSync(context.dataRoot, { recursive: true })
    writeFileSync(join(configRoot, "opencode-profile.json"), JSON.stringify({ schemaVersion: 1, profile: { kind: "managed" } }), { mode: 0o600 })
  }
  instances.push(instance)
  const reserved = new Map<Role, Reservation>()
  for (const role of ROLES) {
    const reservation = await reserve()
    reserved.set(role, reservation)
    instance.ports[role] = reservation.port
  }
  publishFixturePorts(instance)
  // Release only the intended reservation immediately before its child binds.
  // A competing listener is a test failure; it is never stopped or reused.
  for (const role of ROLES) { await release(reserved.get(role)!); launch(instance, role) }
  instance.opencodeStartedAt = randomBytes(16).toString("hex")
  publishFixturePorts(instance)
  return instance
}

async function verifyData(instance: Instance, foreign: Instance) {
  const marker = instance.marker
  const alien = foreign.marker
  await request(instance, "opencode", "/global/config", "PATCH", { username: marker })
  assert.equal((await request(instance, "opencode", "/global/config")).username, marker)
  const session = await request(instance, "opencode", `/session?directory=${encodeURIComponent(instance.workspace)}`, "POST", { title: marker })
  assert.equal(session.title, marker)
  const sessions = await request(instance, "opencode", `/session?directory=${encodeURIComponent(instance.workspace)}`)
  assert(sessions.some((entry: { id: string }) => entry.id === session.id))
  assert(!JSON.stringify(sessions).includes(alien), "OpenCode exposed the other brand's session")

  await request(instance, "gateway", "/channel", "POST", {
    type: "dingtalk", name: marker, workspaceDir: instance.workspace, clientId: "local-probe", clientSecret: "local-probe", autoConnect: false,
  })
  const channels = JSON.stringify(await request(instance, "gateway", "/channel"))
  assert(channels.includes(marker) && !channels.includes(alien), "Gateway records crossed brands")
  await request(instance, "acp", `/acp/agents/${marker}`, "PUT", { label: marker, command: "brand-probe-never-connect", args: [] })
  const agents = JSON.stringify(await request(instance, "acp", "/acp/agents"))
  assert(agents.includes(marker) && !agents.includes(alien), "ACP agents crossed brands")
  await request(instance, "knowledge", "/kb/sources", "POST", { type: "custom_api", name: marker, config: {} })
  const sources = JSON.stringify(await request(instance, "knowledge", "/kb/sources"))
  assert(sources.includes(marker) && !sources.includes(alien), "Knowledge records crossed brands")

  const { appRoot, configRoot, dataRoot, cacheRoot, stateRoot } = instance.context
  assert(readFileSync(join(appRoot, "channels.json"), "utf8").includes(marker))
  assert(readFileSync(join(configRoot, "agents.json"), "utf8").includes(marker))
  const configFile = ["opencode.jsonc", "opencode.json", "config.json"]
    .map((name) => join(configRoot, name)).find(existsSync)
  assert(configFile && readFileSync(configFile, "utf8").includes(marker))
  assert(existsSync(join(appRoot, "knowledge", "kb.db")))
  assert(existsSync(join(dataRoot, "opencode.db")))
  assert(existsSync(cacheRoot) && existsSync(stateRoot))
  pass(`${instance.context.identity.productName}: real HTTP writes stayed in app/config/data/cache/state roots`)
}

/** Real ACP requests, Team twin/registry, delegate MCP and worktree Pipeline,
 * with deterministic local ACP agents so no model or provider account is used. */
async function verifyAgents(instance: Instance, foreign: Instance) {
  const ns = instance.context.identity.namespace
  const probeLog = join(root, `${ns}-agents.jsonl`)
  const sidecarCopies = join(instance.context.appRoot, "sidecars")
  mkdirSync(sidecarCopies, { recursive: true })
  copyFileSync(binaries.knowledge, join(sidecarCopies, `knowledge-sidecar${process.platform === "win32" ? ".exe" : ""}`))
  const fixture = join(repo, "packages", "agent", "acp-client", "scripts", "brand-probe-acp-agent.ts")
  for (const role of ["single", "single-meta", "leader", "member"] as const) {
    await request(instance, "acp", `/acp/agents/brand-${role}`, "PUT", {
      label: `${ns}-${role}`, command: process.execPath, args: ["run", "--bun", fixture],
      // Deliberately stale user fields must not override the host context.
      env: { OPENCODE_APP_NAME: "wrongbrand", ACP_CLIENT_PORT: "1", ULTRAWORK_BRAND_CONTEXT: "invalid",
        BRAND_PROBE_LOG: probeLog, BRAND_PROBE_ROLE: role },
      knowledgeMcp: true, orchestratorMcp: true,
      ...(role === "single-meta" ? { metaSystemPrompt: true } : {}),
    })
  }
  const single = await request(instance, "acp", "/acp/session", "POST", {
    agentId: "brand-single", cwd: instance.workspace, orchestrate: false,
  })
  await request(instance, "acp", `/acp/session/${single.sessionId}/prompt`, "POST", { text: "probe:single-answer" })
  const singleHistory = JSON.stringify(await request(instance, "acp", `/acp/session/${single.sessionId}/messages`))
  assert(singleHistory.includes(instance.marker) && !singleHistory.includes(foreign.marker), "Single Agent Knowledge MCP crossed brands")
  const meta = await request(instance, "acp", "/acp/session", "POST", {
    agentId: "brand-single-meta", cwd: instance.workspace, orchestrate: false,
  })
  await request(instance, "acp", `/acp/session/${meta.sessionId}/prompt`, "POST", { text: "probe:single-meta" })
  const team = await request(instance, "acp", "/orchestration/team/sessions", "POST", {
    workspace: instance.workspace, leaderAgentId: "acp:brand-leader", members: ["acp:brand-member"],
  })
  await request(instance, "acp", `/acp/session/${team.session.id}/prompt`, "POST", { text: "probe:leader-delegate" })
  const leaderHistory = JSON.stringify(await request(instance, "acp", `/acp/session/${team.session.id}/messages`))
  assert(leaderHistory.includes("completed") && leaderHistory.includes(instance.marker) && !leaderHistory.includes(foreign.marker), "Team leader/member transcript crossed brands")
  const delegates = (await request(instance, "acp", "/orchestration/delegates")).delegates
  assert(delegates.some((entry: { status: string; ownerSessionId: string }) => entry.status === "completed" && entry.ownerSessionId === team.session.id), "Team MCP lost its owner session")
  assert(readFileSync(join(instance.context.dataRoot, "team-sessions.json"), "utf8").includes(team.session.id))
  assert(!JSON.stringify(await request(foreign, "acp", "/orchestration/team/sessions")).includes(team.session.id))
  const forbidden = await fetch(`http://127.0.0.1:${instance.ports.acp}/orchestration/delegate`, {
    method: "POST", headers: { Authorization: authorization(instance), "Content-Type": "application/json" },
    body: JSON.stringify({ workspace: instance.workspace, agentId: "acp:brand-single", task: "must be rejected" }),
  })
  assert.equal(forbidden.status, 403, "Team member allowlist stopped enforcing")
  await forbidden.body?.cancel()

  const run = (await request(instance, "acp", "/orchestration/runs", "POST", { recipe: {
    name: `${ns}-pipeline`, workspace: instance.workspace,
    steps: [{ id: "isolated", agentId: "acp:brand-member", taskPrompt: "probe:write-artifact", isolation: "worktree", timeoutMs: 15_000 }],
  } })).run
  let completed: any
  for (let i = 0; i < 100; i++) {
    completed = (await request(instance, "acp", `/orchestration/runs/${run.id}`)).run
    if (!["pending", "running"].includes(completed.status)) break
    await Bun.sleep(100)
  }
  assert.equal(completed.status, "completed", JSON.stringify(completed))
  const artifact = completed.steps[0].artifactPath
  assert(artifact.startsWith(join(instance.workspace, `.${ns}`, "runs", run.id)), "Pipeline artifact escaped its brand")
  assert(readFileSync(artifact, "utf8").includes(instance.marker))
  assert(existsSync(join(instance.context.dataRoot, "orchestrator-runs", `${run.id}.json`)))
  assert(!JSON.stringify(await request(foreign, "acp", "/orchestration/runs")).includes(run.id))
  const evidence = readFileSync(probeLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert(evidence.every((entry) => entry.brandId === ns))
  assert(evidence.some((entry) => entry.event === "turn" && entry.role === "leader" && entry.delegated))
  for (const role of ["single", "single-meta", "leader", "member"]) {
    assert(evidence.some((entry) => entry.event === "turn" && entry.role === role && entry.productName === instance.context.identity.productName), `ACP ${role} did not receive its host identity`)
  }
  assert(evidence.some((entry) => entry.event === "session" && entry.role === "single-meta" && entry.metaProductName === instance.context.identity.productName), "ACP metadata identity was not delivered through the explicit adapter configuration")
  assert(evidence.some((entry) => entry.event === "session" && entry.role === "member" && !entry.mcp.some((server: { name: string }) => server.name === "orchestrator")), "Delegate child received recursive orchestration tools")
  assert(evidence.some((entry) => entry.event === "artifact" && entry.cwd.startsWith(join(instance.context.dataRoot, "worktrees"))), "Worktree did not use this brand's data root")
  agentState.set(instance, { single: single.sessionId, meta: meta.sessionId, team: team.session.id, run: run.id })
  pass(`${instance.context.identity.productName}: single ACP + Knowledge MCP, Team leader/member delegate MCP, member guard, Pipeline/worktree/artifact persistence`)
}

async function verifyAgentRestart(instance: Instance, foreign: Instance) {
  const previous = agentState.get(instance)!
  await stop({ ...instance, children: instance.children.filter((entry) => entry.role === "acp") })
  launch(instance, "acp")
  await healthy(instance, "acp")
  const teams = JSON.stringify(await request(instance, "acp", "/orchestration/team/sessions"))
  assert(teams.includes(previous.team), "Team registry did not survive ACP restart")
  const run = (await request(instance, "acp", `/orchestration/runs/${previous.run}`)).run
  assert.equal(run.status, "completed", "Completed Pipeline state did not survive ACP restart")
  const sessions = JSON.stringify(await request(instance, "acp", "/acp/sessions"))
  assert(sessions.includes(previous.single) && sessions.includes(previous.team), "Single/Team ACP bindings did not survive restart")
  await request(instance, "acp", `/acp/session/${previous.single}/prompt`, "POST", { text: "probe:restored-single" })
  await request(instance, "acp", `/acp/session/${previous.meta}/prompt`, "POST", { text: "probe:restored-meta" })
  await request(instance, "acp", `/acp/session/${previous.team}/prompt`, "POST", { text: "probe:leader-delegate" })
  const history = JSON.stringify(await request(instance, "acp", `/acp/session/${previous.team}/messages`))
  assert(history.includes(instance.marker) && !history.includes(foreign.marker))
  const delegates = (await request(instance, "acp", "/orchestration/delegates")).delegates
  assert(delegates.some((entry: { status: string; ownerSessionId: string }) => entry.status === "completed" && entry.ownerSessionId === previous.team), "Restored leader lost delegate ownership")
  const evidence = readFileSync(join(root, `${instance.context.identity.namespace}-agents.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  assert(evidence.some((entry) => entry.event === "restored" && entry.role === "single-meta" && entry.metaProductName === instance.context.identity.productName), "ACP session/load lost its appended host identity")
  pass(`${instance.context.identity.productName}: ACP restart restores single/Team bindings, completed Pipeline and functional leader/member MCP delegation`)
}

async function verifyOpenCodeModels(instance: Instance, foreign: Instance) {
  const ns = instance.context.identity.namespace
  const single = await request(instance, "opencode", `/session?directory=${encodeURIComponent(instance.workspace)}`, "POST", {})
  const team = (await request(instance, "acp", "/orchestration/team/sessions", "POST", {
    workspace: instance.workspace, leaderAgentId: "opencode:default", members: ["acp:brand-member"],
  })).session
  for (const [id, mode] of [[single.id, "single"], [team.id, "team"]] as const) {
    await request(instance, "opencode", `/session/${id}/prompt_async?directory=${encodeURIComponent(instance.workspace)}`, "POST", {
      parts: [{ type: "text", text: `probe:opencode-${mode}` }], model: { providerID: "brand-probe", modelID: "offline" },
    })
    let history = ""
    for (let i = 0; i < 150; i++) {
      const messages = await request(instance, "opencode", `/session/${id}/message?directory=${encodeURIComponent(instance.workspace)}`)
      history = JSON.stringify(messages)
      if (messages.some((message: { info?: { error?: unknown } }) => message.info?.error)) throw new Error(`OpenCode ${ns}/${mode}: ${history}`)
      if (history.includes(`${ns}-opencode-${mode}-ok`)) break
      await Bun.sleep(150)
    }
    assert(history.includes(`${ns}-opencode-${mode}-ok`), `OpenCode ${ns}/${mode} timed out: ${history}`)
    assert(!history.includes(foreign.marker), "OpenCode transcript crossed brand namespaces")
  }
  const delegates = (await request(instance, "acp", "/orchestration/delegates")).delegates
  assert(delegates.some((entry: { status: string; ownerSessionId?: string }) => entry.status === "completed" && entry.ownerSessionId === team.id), "OpenCode MCP did not forward owner session metadata")
  assert(modelFixture!.requests.some((entry) => entry.namespace === ns && entry.called?.endsWith("_delegate")))
  pass(`${instance.context.identity.productName}: real OpenCode single turn and Team tool loop → registry-bound delegate MCP → ACP member; owner metadata preserved`)
}

interface ScheduleRun {
  id: string
  state: string
  reason: string | null
  session_id: string | null
  message_id: string | null
  scheduled_at: number | null
  workspace: string | null
}

async function waitForSchedule(
  instance: Instance, jobId: string, until: number, terminal: "completed" | "stopped" = "completed", occurrences = 1,
): Promise<ScheduleRun> {
  while (Date.now() < until) {
    const { runs } = await request(instance, "acp", `/scheduling/history?jobId=${jobId}`) as { runs: ScheduleRun[] }
    const run = runs[0]
    if (run?.state === terminal) {
      assert.equal(runs.length, occurrences, "Each occurrence must have one ledger record")
      return run
    }
    assert(!run || ["queued", "starting", "submitted"].includes(run.state), `Schedule ended as ${run?.state}: ${run?.reason}`)
    await Bun.sleep(500)
  }
  throw new Error("Scheduled run did not reach a proven terminal state")
}

async function replaceScheduler(instance: Instance, binary: string) {
  const active = instance.children.filter((entry) => entry.role === "acp").at(-1)!
  active.child.kill("SIGTERM")
  await Promise.race([active.done, Bun.sleep(4000)])
  assert(active.exited, "The owned ACP must close the isolated scheduler before another binary opens it")
  instance.scheduleControl = randomBytes(32).toString("hex")
  launch(instance, "acp", binary)
  await healthy(instance, "acp")
}

function assertLedgerV11(instance: Instance) {
  const db = new Database(join(instance.context.dataRoot, "scheduling", "schedules.sqlite"), { readonly: true })
  try { assert.deepEqual(db.query("PRAGMA user_version").get(), { user_version: 11 }) }
  finally { db.close() }
}

async function verifySchedules(instance: Instance, customServer: Instance) {
  assert.deepEqual(await request(instance, "acp", "/scheduling/status"), {
    state: "ready", supportedModes: ["opencode", "external", "team"], supportsCreationId: true, supportsCreationRecovery: true,
  })
  const bareDelivery = await fetch(`http://127.0.0.1:${instance.ports.gateway}/channel/scheduled-delivery/targets`, {
    headers: { Authorization: authorization(instance) },
  })
  assert.equal(bareDelivery.status, 403)
  await bareDelivery.body?.cancel()
  assert.deepEqual(await request(instance, "acp", "/scheduling/delivery-targets"), { targets: [] })
  for (const token of [undefined, customServer.scheduleControl]) {
    const denied = await fetch(`http://127.0.0.1:${instance.ports.acp}/scheduling/jobs`, {
      headers: {
        Authorization: authorization(instance),
        ...(token ? { "X-Ultrawork-Schedule-Control": token } : {}),
      },
    })
    assert.equal(denied.status, 403, "Shared Basic auth or another brand's control must not read task data")
    await denied.body?.cancel()
  }
  const workspace = join(root, "schedule-workspace")
  mkdirSync(workspace)
  let legacy: { id: string; version: number; definition: unknown; run: ScheduleRun } | undefined
  if (rollbackBinary) {
    await replaceScheduler(instance, rollbackBinary)
    const status = await request(instance, "acp", "/scheduling/status")
    assert.equal(status.state, "ready")
    assert.equal(status.supportsCreationId, undefined, "The rollback fixture must be a pre-creation-ID binary")
    const { id } = await request(instance, "acp", "/scheduling/jobs", "PUT", {
      enabled: false,
      definition: { title: "Legacy v0.3.16 draft", prompt: "probe:scheduled-trigger", workspace,
        agentId: "opencode:default", mode: { kind: "single" }, model: "brand-probe/offline",
        schedule: { kind: "daily", time: "08:00", timeZone: "UTC" } },
    })
    await request(instance, "acp", "/scheduling/run", "POST", { jobId: id, requestKey: "legacy-original" })
    const run = await waitForSchedule(instance, id, Date.now() + 20_000)
    const task = await request(instance, "acp", `/scheduling/job?jobId=${id}`)
    legacy = { id, version: task.version, definition: task.definition, run }
    assertLedgerV11(instance)
    await replaceScheduler(instance, binaries.acp)
    assert.deepEqual(await request(instance, "acp", `/scheduling/job?jobId=${id}`), task)
    assert.deepEqual((await request(instance, "acp", `/scheduling/history?jobId=${id}`)).runs, [run])
    pass("The candidate opened the exact v0.3.16 ledger with its existing definition and completed run intact")
  }
  const due = Math.ceil((Date.now() + 9_000) / 60_000) * 60_000
  const date = new Date(due).toISOString()
  const definition = {
    title: "Native schedule",
    prompt: "probe:scheduled-trigger",
    workspace, agentId: "opencode:default", mode: { kind: "single" },
    model: "brand-probe/offline",
    schedule: { kind: "once", date: date.slice(0, 10), time: date.slice(11, 16), timeZone: "UTC" },
  }
  const creationId = randomUUID()
  const expectedBackend = { kind: "managed", brandId: instance.context.identity.brandId }
  const create = () => request(instance, "acp", "/scheduling/jobs", "PUT", { definition, enabled: true, creationId, expectedBackend })
  const automatic = await create()
  assert.deepEqual(automatic, {
    state: "saved", id: creationId, version: 1, enabled: true, nextDue: due, autoPaused: false,
    title: definition.title, timeZone: "UTC",
  })
  assert.deepEqual(await create(), automatic)
  assert.deepEqual(await request(instance, "acp", "/scheduling/jobs", "PUT", { abandonCreationId: creationId }), automatic)
  assert.deepEqual(await request(instance, "acp", `/scheduling/job?jobId=${creationId}&creation=1`), automatic)
  assert.equal((await request(instance, "acp", "/scheduling/jobs")).jobs.length, legacy ? 2 : 1)
  assert.deepEqual((await request(instance, "acp", `/scheduling/history?jobId=${creationId}`)).runs, [])
  pass("Packaged scheduling returns the saved time and confirms the same job after retry, with no immediate run")
  const run = await waitForSchedule(instance, automatic.id, due + 20_000)
  assert.equal(run.scheduled_at, due)
  assert.equal(run.workspace, workspace)
  assert(run.session_id)
  const query = `?directory=${encodeURIComponent(workspace)}`
  const original = await request(instance, "opencode", `/session/${run.session_id}${query}`)
  assert.equal(original.directory, workspace)
  const history = await request(instance, "opencode", `/session/${run.session_id}/message${query}`)
  assert(JSON.stringify(history).includes(`${instance.context.identity.namespace}-opencode-single-ok`))
  assert.equal(history.filter((message: { info: { role: string } }) => message.info.role === "user").length, 1)
  assert.deepEqual((await request(customServer, "acp", "/scheduling/jobs")).jobs, [])
  pass("Native ACP fired a real scheduled OpenCode turn without WebView; private control and brand isolation held")

  const stoppable = await request(instance, "acp", "/scheduling/jobs", "PUT", {
    definition: { ...definition, title: "Native stop", prompt: "probe:scheduled-stop" }, enabled: false,
  })
  const stopDraft = await request(instance, "acp", "/scheduling/run", "POST", {
    jobId: stoppable.id, requestKey: "fixture-stop",
  })
  let activeRun: ScheduleRun | undefined
  for (let attempt = 0; attempt < 100; attempt++) {
    const { runs } = await request(instance, "acp", `/scheduling/history?jobId=${stoppable.id}`) as { runs: ScheduleRun[] }
    const active = runs[0]
    if (active?.state === "submitted" && active.session_id && active.message_id && modelFixture?.requests.some((entry) =>
      entry.namespace === instance.context.identity.namespace && entry.held)) {
      const messages: { info: { parentID?: string; time: { completed?: number } }; parts: { type: string }[] }[] =
        await request(instance, "opencode", `/session/${active.session_id}/message${query}`)
      if (messages.some(({ info, parts }) => info.parentID === active.message_id && !info.time.completed &&
        parts.some(({ type }) => type === "step-start"))) {
        activeRun = active
        break
      }
    }
    await Bun.sleep(100)
  }
  assert(activeRun, "Managed scheduled turn did not reach the held native model")
  assert.equal(activeRun.id, stopDraft.run.id)
  assert.deepEqual(await request(instance, "acp", "/scheduling/stop", "POST", { runId: activeRun.id }), { ok: true })
  const stopped = await waitForSchedule(instance, stoppable.id, Date.now() + 20_000, "stopped")
  const stoppedHistory = await request(instance, "opencode", `/session/${stopped.session_id}/message${query}`)
  assert.equal(stopped.reason, "user_stop")
  assert(stoppedHistory.some((entry: { info: { parentID?: string; error?: { name?: string } } }) =>
    entry.info.parentID === activeRun.message_id && entry.info.error?.name === "MessageAbortedError"))
  pass("Compiled ACP stopped the owned OpenCode message and only released it after durable abortion evidence")

  for (const fixture of [
    { agentId: "acp:brand-single", mode: { kind: "single" }, prompt: "probe:single-answer" },
    { agentId: "acp:brand-leader", mode: { kind: "team", memberIds: ["acp:brand-member"] }, prompt: "probe:leader-delegate" },
    { agentId: "opencode:default", mode: { kind: "team", memberIds: ["acp:brand-member"] }, prompt: "probe:opencode-team-scheduled" },
  ]) {
    const job = await request(instance, "acp", "/scheduling/jobs", "PUT", {
      definition: { ...definition, ...fixture, title: `Native ${fixture.agentId} ${fixture.mode.kind}` }, enabled: false,
    })
    await request(instance, "acp", "/scheduling/run", "POST", { jobId: job.id, requestKey: "fixture-backend" })
    const completed = await waitForSchedule(instance, job.id, Date.now() + 22_000)
    assert(completed.session_id)
    const route = fixture.agentId.startsWith("acp:") ? `/acp/session/${completed.session_id}/messages`
      : `/session/${completed.session_id}/message${query}`
    const response = await request(instance, fixture.agentId.startsWith("acp:") ? "acp" : "opencode", route)
    const messages = fixture.agentId.startsWith("acp:") ? response.messages : response
    assert.equal(messages.filter((message: { info: { role: string } }) => message.info.role === "user").length, 1)
    assert(JSON.stringify(messages).includes(fixture.mode.kind === "team" && fixture.agentId === "opencode:default"
      ? `${instance.context.identity.namespace}-opencode-team-ok` : instance.marker))
    if (fixture.mode.kind === "team") {
      const delegates = (await request(instance, "acp", "/orchestration/delegates")).delegates
      assert(delegates.some((entry: { status: string; ownerSessionId?: string }) =>
        entry.status === "completed" && entry.ownerSessionId === completed.session_id))
    }
    pass(`Native ${fixture.agentId} ${fixture.mode.kind} finished through the configured chat backend`)
  }

  const restartJob = await request(instance, "acp", "/scheduling/jobs", "PUT", {
    definition: { ...definition, title: "Engine restart during scheduled stream", prompt: "probe:scheduled-stop" }, enabled: false,
  })
  await request(instance, "acp", "/scheduling/run", "POST", { jobId: restartJob.id, requestKey: "fixture-engine-restart" })
  let beforeRestart: ScheduleRun | undefined
  for (let attempt = 0; attempt < 100; attempt++) {
    const { runs } = await request(instance, "acp", `/scheduling/history?jobId=${restartJob.id}`) as { runs: ScheduleRun[] }
    const active = runs[0]
    if (active?.state === "submitted" && active.session_id && active.message_id) {
      const messages: { info: { parentID?: string }; parts: { type: string }[] }[] =
        await request(instance, "opencode", `/session/${active.session_id}/message${query}`)
      if (messages.some(({ info, parts }) => info.parentID === active.message_id && parts.some(({ type }) => type === "step-start"))) {
        beforeRestart = active
        break
      }
    }
    await Bun.sleep(100)
  }
  assert(beforeRestart?.session_id)
  const previousEngine = instance.children.filter((entry) => entry.role === "opencode").at(-1)!
  previousEngine.child.kill("SIGKILL")
  await Promise.race([previousEngine.done, Bun.sleep(4_000)])
  assert(previousEngine.exited, "Owned OpenCode did not exit during interruption fixture")
  launch(instance, "opencode")
  await healthy(instance, "opencode")
  instance.opencodeStartedAt = randomBytes(16).toString("hex")
  publishFixturePorts(instance)
  let recovered: ScheduleRun | undefined
  for (let attempt = 0; attempt < 40; attempt++) {
    const { runs } = await request(instance, "acp", `/scheduling/history?jobId=${restartJob.id}`) as { runs: ScheduleRun[] }
    recovered = runs[0]
    if (recovered?.state === "interrupted") break
    await Bun.sleep(250)
  }
  assert.equal(recovered?.state, "interrupted")
  assert.equal(recovered?.reason, "engine_restarted")
  const afterEngineRestart = await request(instance, "opencode", `/session/${beforeRestart.session_id}/message${query}`)
  assert.equal(afterEngineRestart.filter((entry: { info: { role: string } }) => entry.info.role === "user").length, 1)
  pass("A verified OpenCode process restart interrupted the original scheduled turn without replaying it")

  // Explicitly select the other isolated test server as a custom endpoint. It
  // deliberately uses different credentials from the local managed server.
  writeFileSync(join(instance.context.configRoot, "opencode-profile.json"), JSON.stringify({
    schemaVersion: 1,
    profile: {
      kind: "custom", baseUrl: `http://127.0.0.1:${customServer.ports.opencode}`,
      username: "opencode", password: customServer.password,
    },
  }), { mode: 0o600 })
  const abandonedId = randomUUID()
  const pending = {
    creationId: abandonedId, enabled: true, expectedBackend,
    definition: { ...definition, schedule: { kind: "daily", time: "08:00", timeZone: "UTC" } },
  }
  await assert.rejects(request(instance, "acp", "/scheduling/jobs", "PUT", pending), /HTTP 409.*profile_changed/)
  const abandoned = { state: "deleted", id: abandonedId }
  assert.deepEqual(await request(instance, "acp", `/scheduling/job?jobId=${abandonedId}&creation=1`), { state: "missing", id: abandonedId })
  assert.deepEqual(await request(instance, "acp", "/scheduling/jobs", "PUT", { abandonCreationId: abandonedId }), abandoned)
  pass("The packaged scheduler rejects pending creation on a changed backend and fences the original ID")
  const denied = await request(instance, "acp", "/scheduling/run", "POST", {
    jobId: automatic.id, requestKey: "fixture-previous-backend",
  })
  let previousBackend: ScheduleRun | undefined
  for (let attempt = 0; attempt < 20; attempt++) {
    const { runs } = await request(instance, "acp", `/scheduling/history?jobId=${automatic.id}`) as { runs: ScheduleRun[] }
    previousBackend = runs.find((candidate) => candidate.id === denied.run.id)
    if (previousBackend?.state === "failed") break
    await Bun.sleep(200)
  }
  assert.equal(previousBackend?.state, "failed")
  assert.equal(previousBackend?.reason, "profile_changed")
  assert.equal(previousBackend?.session_id, null, "A saved task must not create a session in a different profile")
  pass("Changing OpenCode settings did not redirect an already authorized task")

  const manual = await request(instance, "acp", "/scheduling/jobs", "PUT", {
    definition: { ...definition, title: "Native custom draft" }, enabled: false,
  })
  const submitted = await request(instance, "acp", "/scheduling/run", "POST", { jobId: manual.id, requestKey: "fixture-custom" })
  const customRun = await waitForSchedule(instance, manual.id, Date.now() + 20_000)
  assert.equal(customRun.id, submitted.run.id)
  assert.equal(customRun.scheduled_at, null)
  assert(customRun.session_id)
  const customSession = await request(customServer, "opencode", `/session/${customRun.session_id}${query}`)
  assert.equal(customSession.directory, workspace)
  const customHistory = await request(customServer, "opencode", `/session/${customRun.session_id}/message${query}`)
  assert(JSON.stringify(customHistory).includes(`${customServer.context.identity.namespace}-opencode-single-ok`))
  const managedSessions = await request(instance, "opencode", `/session${query}`)
  assert(!managedSessions.some((entry: { id: string }) => entry.id === customRun.session_id))
  pass("Native ACP used the selected custom OpenCode endpoint and its own credentials without falling back locally")

  await replaceScheduler(instance, binaries.acp)
  assert.deepEqual(await request(instance, "acp", "/scheduling/jobs", "PUT", pending), abandoned)
  assert.equal((await request(instance, "acp", "/scheduling/jobs")).jobs.some(({ id }: { id: string }) => id === abandonedId), false)
  const replay = await request(instance, "acp", "/scheduling/run", "POST", {
    jobId: manual.id, requestKey: "fixture-custom",
  })
  assert.equal(replay.run.id, customRun.id)
  assert.equal(replay.run.state, "completed")
  const restored = await request(customServer, "opencode", `/session/${customRun.session_id}/message${query}`)
  assert.equal(restored.filter((message: { info: { role: string } }) => message.info.role === "user").length, 1)
  pass("Native ACP restart retained the original completed run and did not submit a second turn")

  if (legacy && rollbackBinary) {
    writeFileSync(join(instance.context.configRoot, "opencode-profile.json"),
      JSON.stringify({ schemaVersion: 1, profile: { kind: "managed" } }), { mode: 0o600 })
    assertLedgerV11(instance)
    await replaceScheduler(instance, rollbackBinary)
    const candidateTask = await request(instance, "acp", `/scheduling/job?jobId=${automatic.id}`)
    assert.equal(candidateTask.id, creationId)
    assert.equal(candidateTask.definition.prompt, definition.prompt)
    await assert.rejects(request(instance, "acp", `/scheduling/job?jobId=${abandonedId}`), /HTTP 404/)
    assert((await request(instance, "acp", `/scheduling/history?jobId=${automatic.id}`)).runs.some(
      (entry: ScheduleRun) => entry.id === run.id && entry.state === "completed"))
    assert.deepEqual((await request(instance, "acp", `/scheduling/history?jobId=${legacy.id}`)).runs, [legacy.run])
    const edit = await request(instance, "acp", "/scheduling/jobs", "PUT", {
      enabled: false, previous: { id: legacy.id, version: legacy.version },
      definition: { ...(legacy.definition as object), title: "Edited by v0.3.16 after rollback" },
    })
    assert.deepEqual(edit, { id: legacy.id, version: legacy.version + 1 })
    const queued = await request(instance, "acp", "/scheduling/run", "POST", { jobId: legacy.id, requestKey: "legacy-after-rollback" })
    const rollbackRun = await waitForSchedule(instance, legacy.id, Date.now() + 20_000, "completed", 2)
    assert.equal(rollbackRun.id, queued.run.id)
    assertLedgerV11(instance)
    pass("The exact v0.3.16 ACP reopened schema 11, read both generations of tasks/history, edited, and ran once")
  }
}

try {
  console.log(`Using ${target}; isolated HOME: ${home}`)
  if (models) modelFixture = brandModelFixture((namespace, scheduled) => {
    const instance = instances.find((candidate) => candidate.context.identity.namespace === namespace)
    assert(instance, "Unknown offline model namespace")
    return scheduled ? join(root, "schedule-workspace") : instance.workspace
  })
  const first = await makeInstance(DEFAULT_BRAND)
  const second = await makeInstance(resolveIdentity({ brandId: "mywork", productName: "MyWork" }))
  assert.equal(new Set(instances.flatMap((instance) => Object.values(instance.ports))).size, 8)
  await Promise.all(instances.flatMap((instance) => ROLES.map(async (role) => { await healthy(instance, role) })))
  pass("8 native sidecars healthy simultaneously on different dynamic ports; TS health identities match their contexts")

  // The password intentionally matches for both brands: an HTTP 200 alone
  // cannot establish process/brand ownership (OpenCode has no brand health field).
  for (const instance of instances) for (const role of ROLES) {
    const response = await fetch(`http://127.0.0.1:${instance.ports[role]}${HEALTH[role]}`, {
      headers: { Authorization: `Basic ${Buffer.from("opencode:wrong-password").toString("base64")}` }, signal: AbortSignal.timeout(2000),
    })
    assert.equal(response.status, 401, `${instance.context.identity.brandId}/${role} accepted the wrong password`)
    await response.body?.cancel()
  }
  pass(`${schedules ? "Distinct-credential control" : "Same-password control"}: both brands answer independently; all 8 services reject a wrong password`)
  await verifyData(first, second)
  await verifyData(second, first)
  // Re-read A after B writes, so brand B cannot silently overwrite A's roots.
  assert.equal((await request(first, "opencode", "/global/config")).username, first.marker)
  assert(!JSON.stringify(await request(first, "opencode", `/session?directory=${encodeURIComponent(first.workspace)}`)).includes(second.marker))
  for (const [role, route] of [["gateway", "/channel"], ["acp", "/acp/agents"], ["knowledge", "/kb/sources"]] as const) {
    assert(!JSON.stringify(await request(first, role, route)).includes(second.marker))
  }
  pass("Writing MyWork did not overwrite or expose records in Ultrawork")
  if (agents) {
    const git = (args: string[]) => {
      const result = spawnSync("git", args, { cwd: first.workspace, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
    }
    git(["init"])
    writeFileSync(join(first.workspace, "fixture.txt"), "offline brand acceptance\n")
    git(["add", "fixture.txt"])
    git(["-c", "user.name=Offline Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture"])
    await verifyAgents(first, second)
    await verifyAgents(second, first)
    await verifyAgentRestart(first, second)
    await verifyAgentRestart(second, first)
    if (models) {
      await verifyOpenCodeModels(first, second)
      await verifyOpenCodeModels(second, first)
      assert.deepEqual(modelFixture!.failures, [], "The offline model rejected one or more actual wire prompts")
      for (const instance of instances) {
        const seen = modelFixture!.requests.filter((entry) => entry.namespace === instance.context.identity.namespace)
        assert(seen.length > 0 && seen.every((entry) => entry.productName === instance.context.identity.productName))
      }
      pass("Both brands: every real OpenCode model request carries exactly its own canonical product identity")
    }
  }

  if (schedules) await verifySchedules(first, second)
  await stop(first)
  for (const role of ROLES) await healthy(second, role)
  assert.equal(second.children.filter((owned) => !owned.exited).length, ROLES.length)
  pass("Stopping all 4 Ultrawork children leaves all 4 MyWork children healthy")
  const report = {
    target, binaries, checks, ...(modelFixture ? { offlineModelRequests: modelFixture.requests } : {}), instances: instances.map((instance) => ({ brand: instance.context.identity,
      ports: instance.ports, paths: instance.context, pids: instance.children.map((owned) => ({ role: owned.role, pid: owned.child.pid })),
    })),
  }
  writeFileSync(join(root, "report.json"), JSON.stringify(report, null, 2))
  succeeded = true
} catch (error) {
  console.error(`Brand sidecar verification failed: ${error instanceof Error ? error.stack : String(error)}`)
  for (const instance of instances) for (const owned of instance.children) {
    console.error(`--- ${owned.brand}/${owned.role} pid=${owned.child.pid} ---\n${owned.log.slice(-5000)}`)
  }
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  const cleanup = await Promise.allSettled(instances.map(stop))
  for (const result of cleanup) if (result.status === "rejected") { console.error(result.reason); process.exitCode = 1 }
  await Promise.all(reservations.map(release))
  modelFixture?.server.stop(true)
  for (const instance of instances) for (const owned of instance.children) {
    writeFileSync(join(root, `${owned.brand}-${owned.role}.log`), owned.log)
  }
  process.removeListener("SIGINT", onSignal)
  process.removeListener("SIGTERM", onSignal)
  const allStopped = instances.every((instance) => instance.children.every((owned) => owned.exited))
  if (succeeded && !keep && allStopped && !process.exitCode) rmSync(root, { recursive: true, force: true })
  else console.log(`Disposable evidence retained: ${root} (${readdirSync(root).length} entries)`)
  console.log(succeeded && !process.exitCode ? "Brand sidecar verification passed; all owned children reaped." : "Brand sidecar verification did not pass.")
}
