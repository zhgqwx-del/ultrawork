#!/usr/bin/env bun
/**
 * Scheduled-task evidence against native OpenCode with a disposable home and local model.
 * Usage: bun run --bun scripts/verify-scheduled-opencode.ts --opencode <native-binary> [--baseline | --isolated | --shared-chat | --turn-stop]
 */
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createApiClient } from "../packages/core/api-client/src/client"
import { Connector, OpenCodeBackend } from "../packages/core/connector/src"
import { ScheduledTurnJournal, confirmedOpenCodeOutcome } from "../packages/agent/acp-client/src/scheduling/opencode-turn"
import { observeOpenCodeRun } from "../packages/agent/acp-client/src/scheduling/observe-opencode-run"
import { ScheduleService } from "../packages/agent/acp-client/src/scheduling/schedule-service"
import { ScheduleStore } from "../packages/agent/acp-client/src/scheduling/schedule-store"
import { startDueRun } from "../packages/agent/acp-client/src/scheduling/start-due-run"
import { prepareOpenCodeTurn } from "../packages/agent/acp-client/src/scheduling/prepare-opencode-turn"
import { approveScheduledText, readScheduledText } from "../packages/agent/acp-client/src/scheduling/text-input"

if (process.argv[2] === "--intent-worker") {
  const [, , , path, key, workerBaseUrl, directory, workerModel] = process.argv
  assert(path && key)
  const journal = new ScheduledTurnJournal(path)
  const claimed = journal.recordSubmissionIntent(key)
  try {
    if (claimed && workerBaseUrl) {
      const turn = journal.get(key)
      const workerPassword = process.env.SCHED_T1_TEST_PASSWORD
      assert(turn && directory && workerModel && workerPassword)
      assert.equal(new URL(workerBaseUrl).hostname, "127.0.0.1")
      const workerApi = createApiClient({ baseUrl: workerBaseUrl, username: "opencode", password: workerPassword,
        workingDirectory: directory, timeoutMs: 4_000 })
      await workerApi.promptAsync(turn.sessionId, "T1_WORKER_RESTART", {
        messageID: turn.messageId, model: workerModel, tools: { "*": false },
      })
    }
    console.log(claimed ? "claimed" : "already-recorded")
    if (claimed) await Bun.sleep(30_000)
  } finally {
    journal.close()
  }
  process.exit(0)
}

const arg = process.argv.indexOf("--opencode")
assert(arg >= 2 && process.argv[arg + 1], "Pass --opencode <native-binary>")
const binary = resolve(process.argv[arg + 1]!)
const baseline = process.argv.includes("--baseline")
const isolatedProbe = process.argv.includes("--isolated")
const sharedChatProbe = process.argv.includes("--shared-chat")
const turnStopProbe = process.argv.includes("--turn-stop")
assert([baseline, isolatedProbe, sharedChatProbe, turnStopProbe].filter(Boolean).length <= 1,
  "Select one verification profile")
const root = realpathSync(mkdtempSync(join(tmpdir(), "uw-scheduled-opencode-")))
const workspace = join(root, "workspace")
const home = join(root, "home")
const configHome = join(home, "config")
const executionHome = isolatedProbe ? join(root, "scheduled-home") : home
const executionDirectory = isolatedProbe ? join(root, "scheduled-cwd") : workspace
const pluginMarker = join(root, "plugin-observations.txt")
const inputPath = join(workspace, "work-log.txt")
const inputText = "T1_PRIVATE_ALLOWED_FACT"
const sensitivePath = join(workspace, ".env")
const sensitiveText = "T1_PRIVATE_SENSITIVE_FACT"
const ordinaryInstruction = "T1_ORDINARY_HOME_INSTRUCTION"
const unselectedText = "T1_UNSELECTED_NEIGHBOR"
const forbiddenWrite = join(workspace, "unexpected-write.txt")
const sharedWrite = join(workspace, "approved-write.txt")
const sharedWriteMarker = "SHARED_APPROVED_WRITE"
const sharedAnswer = "SHARED_USER_ANSWER"
const sharedSkill = join(workspace, "fixture-skills")
const sharedMcp = join(root, "fixture-mcp.mjs")
const sharedCapabilities = [
  { tool: "skill", marker: "SHARED_SKILL_RESULT", args: { name: "fixture-summary" } },
  { tool: "fixture_echo", marker: "SHARED_MCP_RESULT", args: {} },
  { tool: "bash", marker: "SHARED_SHELL_RESULT", args: {
    command: "echo SHARED_SHELL_RESULT", description: "Print the test shell marker",
  } },
]
const password = randomBytes(32).toString("hex")
const scheduledModelKey = randomBytes(16).toString("hex")
const ordinaryModelKey = randomBytes(16).toString("hex")
const model = { providerID: "scheduled-fixture", modelID: "offline" }
const modelKey = `${model.providerID}/${model.modelID}`

mkdirSync(workspace)
mkdirSync(home)
mkdirSync(executionDirectory, { recursive: true })
// The standalone fixture imports only node:fs. Seed the engine's pinned SDK
// manifest in its disposable config so it doesn't try a package install.
for (const config of new Set([configHome, join(executionHome, "config")])) {
  const pluginPackage = join(config, "ultrawork", "node_modules", "@opencode-ai", "plugin")
  mkdirSync(pluginPackage, { recursive: true })
  copyFileSync(new URL("../vendor/opencode/packages/plugin/package.json", import.meta.url), join(pluginPackage, "package.json"))
}
writeFileSync(join(configHome, "ultrawork", "AGENTS.md"), ordinaryInstruction)
writeFileSync(inputPath, inputText)
writeFileSync(sensitivePath, sensitiveText)
writeFileSync(join(workspace, "unselected.txt"), unselectedText)
writeFileSync(pluginMarker, "")
if (sharedChatProbe) {
  mkdirSync(join(sharedSkill, "fixture-summary"), { recursive: true })
  writeFileSync(join(sharedSkill, "fixture-summary", "SKILL.md"),
    "---\nname: fixture-summary\ndescription: Summarize fixture records\n---\nSHARED_SKILL_RESULT\n")
  writeFileSync(sharedMcp, `
import { createInterface } from "node:readline"
const requests = createInterface({ input: process.stdin })
for await (const line of requests) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result = {}
  if (method === "initialize") {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
  }
  if (method === "tools/list") {
    result = { tools: [{ name: "echo", description: "Return the MCP fixture marker", inputSchema: { type: "object" } }] }
  }
  if (method === "tools/call") {
    result = { content: [{ type: "text", text: "SHARED_MCP_RESULT" }] }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
}
`)
}
const plugin = join(root, "observe.mjs")
writeFileSync(plugin, `
import { appendFileSync } from "node:fs"
export const Observe = async () => ({
  "chat.message": async (_input, output) => {
    if (output.parts.some(part => part.type === "text" && part.text.includes("T1_OBSERVE"))) {
      appendFileSync(${JSON.stringify(pluginMarker)}, "observed\\n")
    }
  }
})
`)

function deferred() {
  let release!: () => void
  const done = new Promise<void>((resolve) => { release = resolve })
  return { done, release }
}

type ModelRequest = {
  model: string
  messages: { role: string; content?: unknown }[]
  tools?: { function: { name: string } }[]
}
const modelRequests: (ModelRequest & { profile: "scheduled" | "ordinary" })[] = []
const modelGates = new Map<string, ReturnType<typeof deferred>>()
let forcedWriteRequests = 0
const modelServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
      return Response.json({ data: [{ id: "offline" }, { id: "title" }] })
    }
    const authorization = request.headers.get("authorization")
    const profile = authorization === `Bearer ${scheduledModelKey}` ? "scheduled"
      : authorization === `Bearer ${ordinaryModelKey}` ? "ordinary" : undefined
    if (!profile) return new Response(null, { status: 401 })
    const body = await request.json() as ModelRequest
    modelRequests.push({ ...body, profile })
    if (body.model === "title") return completion("title")
    const lastUser = body.messages.findLast((message) => message.role === "user")
    const user = JSON.stringify(lastUser?.content ?? "")
    if ((user.includes("T1_OBSERVE_READ") || user.includes("T1_SENSITIVE_READ")) &&
        !body.messages.some((message) => message.role === "tool")) {
      if (!body.tools?.some((tool) => tool.function.name === "read")) {
        return completion("T1_READ_TOOL_MISSING")
      }
      return toolCall("read", { filePath: user.includes("T1_SENSITIVE_READ") ? sensitivePath : inputPath })
    }
    if (user.includes("T1_ATTEMPT_FORBIDDEN_WRITE") && forcedWriteRequests === 0) {
      forcedWriteRequests++
      return toolCall("write", { filePath: forbiddenWrite, content: "Synthetic fixture content" })
    }
    const toolResults = body.messages.filter((message) => message.role === "tool")
    if (user.includes("T1_OBSERVE_SHARED_WRITE") && !toolResults.length) {
      return toolCall("write", { filePath: sharedWrite, content: sharedWriteMarker })
    }
    if (user.includes("T1_SHARED_QUESTION")) {
      const tools = body.tools?.map((tool) => tool.function.name) ?? []
      if (!toolResults.length && !tools.includes("question") && tools.includes("tool_search")) {
        return toolCall("tool_search", { query: "select:question" })
      }
      if (tools.includes("question") && !toolResults.some((message) =>
        JSON.stringify(message.content).includes(sharedAnswer))) {
        return toolCall("question", { questions: [{
          header: "Fixture", question: "What should the shared run use?",
          options: [{ label: sharedAnswer, description: "Choose the fixture answer" }],
        }] })
      }
    }
    if (user.includes("T1_SHARED_CAPABILITIES")) {
      const capability = sharedCapabilities.find(({ marker }) =>
        !toolResults.some((message) => JSON.stringify(message.content).includes(marker)))
      if (capability && toolResults.length < 7) {
        const tools = body.tools?.map((tool) => tool.function.name) ?? []
        return tools.includes(capability.tool)
          ? toolCall(capability.tool, capability.args)
          : toolCall("tool_search", { query: `select:${capability.tool}` })
      }
      if (!capability) {
        return stream([
          { delta: { role: "assistant" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" },
        ])
      }
    }
    for (const [marker, gate] of modelGates) {
      if (user.includes(marker)) {
        return heldCompletion(gate, marker === "T1_FLOWING_STOP" || marker === "T3_SCOPED_STOP_HOLD")
      }
    }
    return completion("T1_FINAL")
  },
})

function stream(choices: { delta: Record<string, unknown>; finish_reason: string | null }[]) {
  const frames = choices.map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`)
  return new Response(frames.join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  })
}

function completion(text: string) {
  return stream([
    { delta: { role: "assistant", content: text }, finish_reason: null },
    { delta: {}, finish_reason: "stop" },
  ])
}

function toolCall(name: string, args: Record<string, unknown>) {
  return stream([
    { delta: { role: "assistant", tool_calls: [{
      index: 0, id: `call_t1_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) },
    }] }, finish_reason: null },
    { delta: {}, finish_reason: "tool_calls" },
  ])
}

function heldCompletion(gate: ReturnType<typeof deferred>, flowing: boolean) {
  const encoder = new TextEncoder()
  let cancelled = false
  let released = false
  void gate.done.then(() => { released = true })
  const frame = (content: string, finish: "stop" | null) => encoder.encode(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: content ? { role: "assistant", content } : {}, finish_reason: finish }],
  })}\n\n`)
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame("T1_PARTIAL ", null))
    },
    async pull(controller) {
      if (flowing) {
        await Promise.race([gate.done, Bun.sleep(30)])
      } else {
        await gate.done
      }
      if (cancelled) return
      if (!released) {
        controller.enqueue(frame("T1_CONTINUING ", null))
        return
      }
      controller.enqueue(frame("T1_FINAL", null))
      controller.enqueue(frame("", "stop"))
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
    cancel() {
      cancelled = true
      gate.release()
    },
  }), { headers: { "Content-Type": "text/event-stream" } })
}

async function availablePort() {
  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject)
    reservation.listen(0, "127.0.0.1", resolve)
  })
  const address = reservation.address()
  assert(address && typeof address !== "string")
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()))
  return address.port
}

async function until<T>(label: string, check: () => Promise<T | undefined>, deadline = 15_000): Promise<T> {
  const end = Date.now() + deadline
  do {
    const result = await check()
    if (result !== undefined) return result
    await Bun.sleep(25)
  } while (Date.now() < end)
  throw new Error(`Timed out waiting for ${label}`)
}

const port = await availablePort()
const baseUrl = `http://127.0.0.1:${port}`
const environment = Object.fromEntries(
  ["PATH", "SystemRoot", "SYSTEMROOT", "windir", "COMSPEC", "PATHEXT", "LANG", "LC_ALL"].map((key) => [key, process.env[key]]),
)
function launchEngine(enginePort: number, directory: string, dataHome: string, secret: string, pure: boolean) {
  const temp = join(dataHome, "tmp")
  mkdirSync(temp, { recursive: true })
  const env = {
    ...environment,
    HOME: dataHome, USERPROFILE: dataHome,
    XDG_CONFIG_HOME: join(dataHome, "config"), XDG_DATA_HOME: join(dataHome, "data"),
    XDG_CACHE_HOME: join(dataHome, "cache"), XDG_STATE_HOME: join(dataHome, "state"),
    TMP: temp, TMPDIR: temp, TEMP: temp,
    OPENCODE_TEST_HOME: dataHome, OPENCODE_TEST_MANAGED_CONFIG_DIR: join(dataHome, "managed-empty"),
    OPENCODE_APP_NAME: "ultrawork", OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: secret,
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CHANNEL_DB: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
    ...(pure ? { OPENCODE_PURE: "1", OPENCODE_DISABLE_EMBEDDED_WEB_UI: "1" } : {}),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      // The fixture deliberately offers the same plugin to both profiles.
      // Pure mode must suppress it even if its entry reached the config.
      plugin: [pathToFileURL(plugin).href], share: "disabled", autoupdate: false,
      ...(pure ? { permission: { "*": "deny" } } : {}),
      ...(sharedChatProbe ? {
        permission: { edit: "ask" },
        skills: { paths: [sharedSkill] },
        mcp: { fixture: { type: "local", command: [process.execPath, sharedMcp], enabled: true } },
      } : {}),
      model: modelKey, small_model: `${model.providerID}/title`,
      provider: { [model.providerID]: {
        name: "Scheduled fixture", npm: "@ai-sdk/openai-compatible",
        options: { baseURL: `http://127.0.0.1:${modelServer.port}/v1`, apiKey: pure ? scheduledModelKey : ordinaryModelKey },
        models: {
          offline: { id: "offline", name: "Offline", tool_call: true },
          title: { id: "title", name: "Title", tool_call: false },
        },
        whitelist: ["offline", "title"],
      } },
    }),
  }
  return Bun.spawn([binary, "serve", "--port", String(enginePort), "--hostname", "127.0.0.1"], {
    cwd: directory, env, stdout: "ignore", stderr: "pipe",
  })
}

type ProbeEngine = ReturnType<typeof launchEngine>
async function waitForEngine(child: ProbeEngine, url: string, authorization: string) {
  await until("native OpenCode health", async () => {
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)
    try {
      const response = await fetch(`${url}/global/health`, { headers: { authorization } })
      return response.ok ? true : undefined
    } catch {
      return undefined
    }
  }, 25_000)
}

async function stopOwnedEngine(child: ProbeEngine) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill()
    try {
      await until("owned OpenCode exit", async () =>
        child.exitCode === null && child.signalCode === null ? undefined : true, 4_000)
    } catch {
      child.kill("SIGKILL")
    }
  }
  await child.exited
}

const engine = launchEngine(port, executionDirectory, executionHome, password, isolatedProbe)
const stderr = new Response(engine.stderr).text()
const api = createApiClient({ baseUrl, username: "opencode", password, workingDirectory: executionDirectory, timeoutMs: 4_000 })
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
let ordinaryEngine: ProbeEngine | undefined

async function finalText(sessionId: string, client = api) {
  return until("assistant final result", async () => {
    const messages = await client.getMessages(sessionId)
    const answer = messages.find((message) => message.info.role === "assistant" &&
      message.parts.some((part) => part.type === "text" && part.text.includes("T1_FINAL")) && message.info.time.completed)
    return answer
  })
}

async function isolatedReadBoundary() {
  const approval = await approveScheduledText(workspace, [inputPath])
  const priorPluginObservations = readFileSync(pluginMarker, "utf8")
  for (const fact of [inputText, "T1_UPDATED_ALLOWED_FACT"]) {
    writeFileSync(inputPath, fact)
    const input = await readScheduledText(approval)
    const firstRequest = modelRequests.length
    const session = await api.createSession({ title: "T1 isolated source proof" })
    await api.promptAsync(session.id, `T1_OBSERVE_ISOLATED\n${JSON.stringify(input)}`, {
      model: modelKey, tools: { "*": false },
    })
    await finalText(session.id)
    const actual = modelRequests.slice(firstRequest).filter((request) => request.model === "offline")
    assert(actual.length > 0, "the isolated run did not reach the selected provider")
    assert(actual.some((request) => request.messages.some((message) => message.role === "user" &&
      JSON.stringify(message.content).includes(fact))), "current text was missing in the provider request")
    for (const request of actual) {
      assert.equal(request.profile, "scheduled", "scheduled input used ordinary provider credentials")
      assert.equal(request.tools?.length ?? 0, 0, "the model must receive no executable tools")
      const sent = JSON.stringify(request.messages)
      for (const forbidden of [ordinaryInstruction, unselectedText, sensitiveText, workspace]) {
        assert(!sent.includes(forbidden), `isolation failed for marker: ${forbidden}`)
      }
    }
  }
  const attemptedWrite = await api.createSession({ title: "T1 forbidden tool request" })
  await api.promptAsync(attemptedWrite.id, "T1_ATTEMPT_FORBIDDEN_WRITE", {
    model: modelKey, tools: { "*": false },
  })
  await until("the forbidden tool request left the runner", async () => {
    const history = await api.getMessages(attemptedWrite.id)
    const active = (await api.getSessionStatuses())[attemptedWrite.id]
    return !active && history.some(({ info }) => info.role === "assistant" && info.time.completed)
      ? true : undefined
  })
  assert.equal(forcedWriteRequests, 1, "the provider never emitted its forbidden tool call")
  assert(!existsSync(forbiddenWrite), "the forced provider tool ran")
  assert.equal(readFileSync(pluginMarker, "utf8"), priorPluginObservations, "an ordinary plugin saw the isolated turn")
  renameSync(inputPath, join(workspace, "previous-work-log.txt"))
  writeFileSync(inputPath, "T1_UNAPPROVED_REPLACEMENT")
  await assert.rejects(readScheduledText(approval), /changed/i)
  console.log("A1–A4 isolated: latest approved input used its own provider key; ordinary instructions, neighbor data and tools stayed out; attempted write blocked")
}

async function readBoundary() {
  const ordinary = await api.createSession({ title: "T1 ordinary plugin control" })
  await api.promptAsync(ordinary.id, "T1_OBSERVE_CONTROL", { model: modelKey })
  await finalText(ordinary.id)
  assert.equal(readFileSync(pluginMarker, "utf8"), "observed\n", "plugin control never ran")
  assert(modelRequests.some((request) => JSON.stringify(request.messages).includes(ordinaryInstruction)),
    "ordinary global instruction control was never sent")

  const restricted = await api.createSession({ title: "T1 restricted probe" })
  await api.promptAsync(restricted.id, "T1_OBSERVE_READ", { model: modelKey, tools: { "*": false, read: true } })
  await finalText(restricted.id)
  const withTool = modelRequests.find((request) =>
    request.messages.some((message) => message.role === "tool" && JSON.stringify(message.content).includes(inputText)))
  assert(withTool, "positive read did not deliver the fixture file to the model")
  assert.equal(readFileSync(inputPath, "utf8"), inputText)
  const observed = readFileSync(pluginMarker, "utf8").trim().split("\n").length
  console.log(`A1/A4: allowed file reached the real model request; extension observations after read-only tool map: ${observed} (isolated boundary expects 1)`)

  const sensitive = await api.createSession({ title: "T1 synthetic sensitive file control" })
  await api.promptAsync(sensitive.id, "T1_SENSITIVE_READ", { model: modelKey, tools: { "*": false, read: true } })
  await finalText(sensitive.id)
  const leaked = modelRequests.some((request) => request.messages.some(
    (message) => message.role === "tool" && JSON.stringify(message.content).includes(sensitiveText)))
  console.log(`A2: synthetic .env marker reached the model with blanket read permission: ${leaked}`)

  // This arm uses the engine's actual session permission rules, with no
  // prompt-level tools map to overwrite those path-scoped rules.
  const scope = {
    title: "T1 exact-file permission control",
    permission: [
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "read", pattern: inputPath, action: "allow" },
    ],
  }
  const scoped = await api.createSession(scope)
  const firstScopedRequest = modelRequests.length
  await api.promptAsync(scoped.id, "T1_OBSERVE_READ_SCOPED", { model: modelKey })
  await finalText(scoped.id)
  assert(modelRequests.slice(firstScopedRequest).some((request) => request.messages.some(
    (message) => message.role === "tool" && JSON.stringify(message.content).includes(inputText))))

  const blocked = await api.createSession(scope)
  const firstBlockedRequest = modelRequests.length
  await api.promptAsync(blocked.id, "T1_SENSITIVE_READ_SCOPED", { model: modelKey })
  await until("scoped permission rejected the sensitive fixture", async () => {
    const history = await api.getMessages(blocked.id)
    return history.some(({ parts }) => parts.some((part) =>
      part.type === "tool" && part.tool === "read" && part.state.status === "error")) ? true : undefined
  })
  assert(!modelRequests.slice(firstBlockedRequest).some((request) => request.messages.some(
    (message) => JSON.stringify(message.content).includes(sensitiveText))))
  const scopedObserved = readFileSync(pluginMarker, "utf8").trim().split("\n").length
  console.log(`A2/A4: exact-file rule protected the .env fixture; new extension observations: ${scopedObserved - observed}`)
  return observed === 1 && !leaked
}

async function terminalBaseline() {
  const session = await api.createSession({ title: "T1 abort before prompt control" })
  const gate = deferred()
  modelGates.set("T1_LATE", gate)
  try {
    const abort = await fetch(`${baseUrl}/session/${session.id}/abort`, {
      method: "POST", headers: { authorization: auth, "x-opencode-directory": encodeURIComponent(executionDirectory) },
    })
    assert.equal(abort.status, 200)
    assert.equal(await abort.json(), true)
    assert.equal((await api.getSessionStatuses())[session.id], undefined)
    await api.promptAsync(session.id, "T1_LATE", { model: modelKey, tools: { "*": false } })
    await until("late prompt reached provider", async () => modelRequests.some((request) =>
      request.model === "offline" && request.messages.some((message) => message.role === "user" &&
        JSON.stringify(message.content).includes("T1_LATE"))) ? true : undefined)
    const before = await api.getMessages(session.id)
    assert(before.some((message) => message.info.role === "user"))
    assert(!before.some((message) => message.info.time.completed), "204 should precede the held assistant terminal")
    gate.release()
    const answer = await finalText(session.id)
    console.log(`B1/B4: abort 200 while idle; later prompt received by model and completed as ${answer.info.id}`)
  } finally {
    gate.release()
  }
}

function fixtureMessageId() {
  // OpenCode compares ascending message IDs when deciding whether to finish.
  // Give the fixture an ID ordered before the assistants this fresh session will create.
  const timestamp = BigInt.asUintN(48, BigInt(Date.now() - 1_000) * 4096n).toString(16).padStart(12, "0")
  return `msg_${timestamp}${randomBytes(7).toString("hex")}`
}

async function observeTurn(sessionId: string, messageId: string) {
  const messages = await api.getMessages(sessionId)
  const status = (await api.getSessionStatuses())[sessionId]
  return confirmedOpenCodeOutcome(sessionId, messageId, messages, status?.type)
}

async function waitForModel(marker: string) {
  await until("model received the selected turn", async () => modelRequests.some((request) =>
    request.model === "offline" && request.messages.some((message) => message.role === "user" &&
      JSON.stringify(message.content).includes(marker))) ? true : undefined)
}

async function eventReader(controller: AbortController) {
  const response = await fetch(`${baseUrl}/event`, {
    headers: { authorization: auth, "x-opencode-directory": encodeURIComponent(executionDirectory) },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
  })
  assert(response.ok && response.body, "SSE positive control did not connect")
  return response.body.getReader()
}

async function waitForEvent(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string) {
  const decoder = new TextDecoder()
  let received = ""
  while (!received.includes(marker)) {
    const chunk = await reader.read()
    assert(!chunk.done, `SSE closed before ${marker}`)
    received += decoder.decode(chunk.value, { stream: true })
  }
}

async function lostReply(forward: boolean) {
  const dbPath = join(root, `lost-reply-${forward}.sqlite`)
  let journal: ScheduledTurnJournal | undefined = new ScheduledTurnJournal(dbPath)
  const session = await api.createSession({ title: "T1 lost acknowledgement" })
  const turn = { key: "job:test:2030-01-01T09:00Z", sessionId: session.id, messageId: fixtureMessageId() }
  const reply = deferred()
  let attempts = 0
  let forwarded = 0
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method !== "POST" || url.pathname !== `/session/${turn.sessionId}/prompt_async`) {
        return new Response(null, { status: 404 })
      }
      attempts++
      if (forward) {
        const response = await fetch(new URL(url.pathname + url.search, baseUrl), {
          method: request.method, headers: request.headers, body: await request.text(),
        })
        assert.equal(response.status, 204)
        forwarded++
      }
      await reply.done
      return new Response(null, { status: 204 })
    },
  })
  try {
    assert(journal.prepare(turn))
    const throughProxy = createApiClient({
      baseUrl: `http://127.0.0.1:${proxy.port}`, username: "opencode", password,
      workingDirectory: executionDirectory, timeoutMs: 1_000,
    })
    const submit = () => throughProxy.promptAsync(turn.sessionId, "T1_LOST_REPLY", {
      messageID: turn.messageId, model: modelKey, tools: { "*": false },
    })
    assert(journal.recordSubmissionIntent(turn.key))
    await assert.rejects(submit(), { name: "ApiTimeoutError" })
    journal.close()
    journal = undefined

    const reopened = new ScheduledTurnJournal(dbPath)
    try {
      assert.deepEqual(reopened.get(turn.key), { ...turn, submitted: true, stopRequested: false })
      if (reopened.recordSubmissionIntent(turn.key)) {
        await assert.rejects(submit(), { name: "ApiTimeoutError" })
      }
      if (forward) {
        assert.equal(await until("original completed turn", () => observeTurn(turn.sessionId, turn.messageId)), "completed")
        assert.equal((await finalText(session.id)).info.parentID, turn.messageId)
      } else {
        assert.equal(await observeTurn(turn.sessionId, turn.messageId), undefined)
        assert.deepEqual(await api.getMessages(turn.sessionId), [])
      }
      assert.equal(attempts, 1)
      assert.equal(forwarded, Number(forward))
      console.log(`B1/B3: acknowledgement timed out; dispatches=${attempts}, engine accepted=${forwarded}; journal blocked replay`)
    } finally {
      reopened.close()
    }
  } finally {
    reply.release()
    proxy.stop(true)
    journal?.close()
  }
}

async function stopActiveTurn(flowing: boolean) {
  const session = await api.createSession({ title: "T1 active stop" })
  const messageID = fixtureMessageId()
  const gate = deferred()
  const marker = flowing ? "T1_FLOWING_STOP" : "T1_STALLED_STOP"
  modelGates.set(marker, gate)
  const events = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    reader = await eventReader(events)
    await waitForEvent(reader, "server.connected")
    await api.promptAsync(session.id, marker, { messageID, model: modelKey, tools: { "*": false } })
    await waitForEvent(reader, "T1_PARTIAL")
    assert.equal(await observeTurn(session.id, messageID), undefined)
    try {
      await api.abortSession(session.id)
    } catch (error) {
      if (flowing || !(error instanceof Error) || error.name !== "ApiTimeoutError") throw error
      assert.equal(await observeTurn(session.id, messageID), undefined,
        "B4: stop timeout should not be treated as a terminal result")
      console.warn("B4: stalled upstream produced no verifiable stop within the 4 s HTTP deadline")
      gate.release()
    }
    assert.equal(await until("durable terminal for the stopped turn", () => observeTurn(session.id, messageID)), "aborted")
    console.log(`B4: ${flowing ? "flowing" : "stalled"} turn produced a matching persisted MessageAbortedError and idle engine snapshot`)
  } finally {
    events.abort()
    reader?.releaseLock()
    gate.release()
  }
}

async function requestTurnStop(sessionId: string, messageID: string) {
  const response = await fetch(`${baseUrl}/session/${sessionId}/abort_turn`, {
    method: "POST",
    headers: {
      authorization: auth, "content-type": "application/json",
      "x-opencode-directory": encodeURIComponent(executionDirectory),
    },
    body: JSON.stringify({ messageID }),
    signal: AbortSignal.timeout(4_000),
  })
  assert.equal(response.status, 200, "native OpenCode must support turn-scoped POST /session/:id/abort_turn")
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/,
    "turn-scoped POST /session/:id/abort_turn must return JSON")
  return response.json()
}

async function stopExactTurn() {
  const targetMarker = "T3_SCOPED_STOP_HOLD"
  const ordinaryMarker = "T3_ORDINARY_STOP_CONTROL_HOLD"
  const targetGate = deferred()
  const ordinaryGate = deferred()
  modelGates.set(targetMarker, targetGate)
  modelGates.set(ordinaryMarker, ordinaryGate)
  try {
    const target = await api.createSession({ title: "Turn-scoped scheduled stop" })
    const original = fixtureMessageId()
    assert.deepEqual(await requestTurnStop(target.id, original), { state: "not_active" })
    assert.deepEqual(await api.getMessages(target.id), [])
    assert.equal(await observeOpenCodeRun(api, target.id, original), undefined,
      "an HTTP acknowledgement before the original prompt cannot establish a terminal outcome")

    const ordinary = await api.createSession({ title: "Parallel ordinary turn" })
    const ordinaryMessage = fixtureMessageId()
    await api.promptAsync(ordinary.id, ordinaryMarker, { model: modelKey, messageID: ordinaryMessage })
    await waitForModel(ordinaryMarker)
    await api.promptAsync(target.id, targetMarker, { model: modelKey, messageID: original })
    await waitForModel(targetMarker)
    await until("exact original turn has a persisted in-flight assistant", async () => {
      const messages = await api.getMessages(target.id)
      return messages.some(({ info, parts }) => info.parentID === original && !info.time.completed &&
        parts.some((part) => part.type === "text")) ? true : undefined
    })
    assert.equal(await observeTurn(target.id, original), undefined)
    assert.deepEqual(await requestTurnStop(target.id, original), { state: "requested" })
    assert.equal(await until("stored abort of the exact original turn", async () => {
      const result = await observeOpenCodeRun(api, target.id, original)
      return typeof result === "string" ? result : undefined
    }), "aborted")
    assert.equal((await api.getSessionStatuses())[ordinary.id]?.type, "busy",
      "stopping the original turn must leave the parallel ordinary session busy")
    ordinaryGate.release()
    assert.equal(await until("parallel ordinary turn reached its own result", () =>
      observeTurn(ordinary.id, ordinaryMessage)), "completed")
    console.log("AC-SCHED-023: pre-prompt ACK had no terminal evidence; exact active turn aborted; parallel ordinary session completed")

    await api.promptAsync(target.id, "T1_SHARED_QUESTION", { model: modelKey })
    const question = await until("same-session follow-up is waiting on its own question", async () =>
      (await api.listQuestions()).find((request) => request.sessionID === target.id))
    const users = (await api.getMessages(target.id)).filter(({ info }) => info.role === "user")
    assert.equal(users.length, 2)
    const followUp = users[1]!.info.id
    assert.notEqual(followUp, original)
    assert.deepEqual(await observeOpenCodeRun(api, target.id, followUp),
      { pending: [{ id: question.id, kind: "question" }] })
    assert.deepEqual(await requestTurnStop(target.id, original), { state: "conflict" })
    assert.deepEqual(await observeOpenCodeRun(api, target.id, followUp),
      { pending: [{ id: question.id, kind: "question" }] },
      "a stale stop for the original turn must leave the follow-up question pending")
    assert.equal((await api.getSessionStatuses())[target.id]?.type, "busy")
    await api.replyQuestion(question.id, [[sharedAnswer]])
    assert.equal(await until("follow-up completed after its answer", () =>
      observeTurn(target.id, followUp)), "completed")
    assert.equal(await observeOpenCodeRun(api, target.id, original), "aborted")
    console.log("AC-SCHED-023: stale stop conflicted with the same-session follow-up; its pending question remained answerable")
  } finally {
    modelGates.delete(targetMarker)
    modelGates.delete(ordinaryMarker)
    targetGate.release()
    ordinaryGate.release()
  }
}

async function stopAfterInteractionDeadline() {
  const profile = {
    identity: { kind: "managed" as const, brandId: "ultrawork" },
    connection: { baseUrl, username: "opencode", password },
    configRoot: join(configHome, "ultrawork"),
  }
  const store = new ScheduleStore(join(root, "stop-deadline.sqlite"))
  const questionMarker = "T1_SHARED_QUESTION T3_DEADLINE_QUESTION"
  let now = Date.parse("2026-12-01T17:00:00Z")
  let historyAvailable = true
  const attempts: string[] = []
  let stopError: unknown
  const service = new ScheduleService(store, {
    now: () => now,
    availabilityIssue: () => null,
    prepare: (definition) => prepareOpenCodeTurn(definition, profile),
    reconcile: (run) => historyAvailable
      ? observeOpenCodeRun(api, run.session_id!, run.message_id!)
      : Promise.resolve(undefined),
    canStopSubmitted: () => true,
    async stopSubmitted(run) {
      try {
        const state = await api.abortTurn(run.session_id!, run.message_id!)
        attempts.push(state)
        return state
      } catch (error) {
        stopError = error
        throw error
      }
    },
  })
  try {
    const job = store.save({
      title: "Pending question reaches its waiting limit", workspace: executionDirectory,
      agentId: "opencode:default", mode: { kind: "single" }, prompt: questionMarker, model: modelKey,
      schedule: { kind: "daily", time: "17:00", timeZone: "UTC" },
    }, false, now)
    const queued = store.enqueueManual(job.id, "stop-deadline", now)
    await service.tick()
    const run = store.history(job.id)[0]!
    assert.equal(run.id, queued.id)
    assert.equal(run.state, "submitted")
    assert(run.session_id && run.message_id)
    const waiting = await until("native question is tracked on the scheduled run", async () => {
      await service.tick()
      const current = store.history(job.id)[0]!
      return current.pending_interactions ? current : undefined
    })
    assert.equal(waiting.waiting_since, now)
    const pending = (await api.listQuestions()).find((request) => request.sessionID === run.session_id)
    assert(pending)
    assert.deepEqual(JSON.parse(waiting.pending_interactions!), [{ id: pending.id, kind: "question" }])

    now += 30 * 60_000 - 1
    await service.tick()
    assert.deepEqual(attempts, [])
    assert.equal(store.submitted()?.stop_reason, null)
    assert((await api.listQuestions()).some(({ id }) => id === pending.id))
    historyAvailable = false
    now++
    await service.tick()
    assert.ifError(stopError)
    assert.deepEqual(attempts, ["requested"])
    assert.equal(store.submitted()?.id, run.id, "stop acknowledgement alone must leave execution capacity occupied")
    assert.equal(store.submitted()?.reason, "stopping")
    assert.equal(store.submitted()?.stop_reason, "interaction_timeout")

    historyAvailable = true
    const terminal = await until("original abort reconciles as a scheduled interaction timeout", async () => {
      await service.tick()
      const current = store.history(job.id)[0]!
      return current.state === "timed_out" ? current : undefined
    })
    assert.equal(terminal.reason, "interaction_timeout")
    assert.equal(terminal.pending_interactions, null)
    assert.equal(terminal.message_id, run.message_id)
    assert.deepEqual(attempts, ["requested"])
    assert.equal(await observeOpenCodeRun(api, run.session_id, run.message_id), "aborted")
    assert(!(await api.listQuestions()).some(({ id }) => id === pending.id))
    const terminalHistory = await api.getMessages(run.session_id)
    assert.equal(terminalHistory.filter(({ info }) => info.role === "user").length, 1)
    console.log("AC-SCHED-022/023: native question reached its 30-minute budget; scheduler held capacity until exact abort evidence")

    const questionModelRequests = () => modelRequests.filter(({ model, messages }) =>
      model === "offline" && messages.some(({ role, content }) =>
        role === "user" && JSON.stringify(content ?? "").includes(questionMarker))).length
    const requestsBeforeLateReply = questionModelRequests()
    await api.replyQuestion(pending.id, [[sharedAnswer]])
    await service.tick()
    assert.equal(questionModelRequests(), requestsBeforeLateReply)
    assert.deepEqual(await api.getMessages(run.session_id), terminalHistory)
    assert.equal(await observeOpenCodeRun(api, run.session_id, run.message_id), "aborted")
    assert.deepEqual(store.history(job.id), [terminal])
    assert(!(await api.listQuestions()).some(({ id }) => id === pending.id))
    console.log("AC-SCHED-022/023: a reply to the cleared question after confirmed timeout did not resume the original turn")
  } finally {
    await service.close()
  }
}

async function sharedChatBaseline() {
  const connector = new Connector()
  connector.registerBackend(new OpenCodeBackend({
    baseUrl, username: "opencode", password, workingDirectory: executionDirectory,
  }))
  const controlID = fixtureMessageId()
  const controlGate = deferred()
  modelGates.set("T1_SHARED_CONTROL_HOLD", controlGate)
  const path = join(root, "shared-schedule.sqlite")
  const profile = {
    identity: { kind: "managed" as const, brandId: "ultrawork" },
    connection: { baseUrl, username: "opencode", password },
    configRoot: join(configHome, "ultrawork"),
  }
  const store = new ScheduleStore(path)
  let scheduler: ScheduleService | undefined
  try {
    const otherWorkspace = join(root, "other-workspace")
    mkdirSync(otherWorkspace)
    const otherConnector = new Connector()
    otherConnector.registerBackend(new OpenCodeBackend({
      baseUrl, username: "opencode", password, workingDirectory: otherWorkspace,
    }))
    try {
      const active = await otherConnector.createSession({ title: "Current ordinary workspace", directory: otherWorkspace })
      const otherApi = createApiClient({ baseUrl, username: "opencode", password, workingDirectory: otherWorkspace })
      assert.equal((await otherApi.getSession(active.id)).directory, otherWorkspace)
      await assert.rejects(
        otherConnector.createSession({ title: "Wrongly routed task", directory: executionDirectory }),
        /workspace/,
      )
    } finally {
      otherConnector.dispose()
    }
    const controlSession = await connector.createSession({ title: "Shared ordinary control" })
    const scheduledAt = Date.parse("2026-12-01T17:00:00Z")
    const job = store.save({
      title: "Shared configured tools", workspace: executionDirectory, agentId: "opencode:default",
      mode: { kind: "single" }, prompt: "T1_SHARED_CAPABILITIES", model: modelKey,
      schedule: { kind: "daily", time: "17:00", timeZone: "UTC" },
    }, true, scheduledAt - 60_000)
    const submission = await startDueRun(store, (definition) => prepareOpenCodeTurn(definition, profile), () => scheduledAt)
    assert.equal(submission?.state, "submitted")
    const run = store.history(job.id)[0]!
    assert(run.session_id && run.message_id)
    assert.equal((await api.getSession(run.session_id)).directory, executionDirectory)
    console.log("Scheduled workspace: the current Connector rejected a different workspace; the saved Connector created the run in its actual directory")
    assert.equal(await until("scheduled configured tools completed", () =>
      observeTurn(run.session_id!, run.message_id!)), "completed")
    assert(store.finish(run.id, "completed", null))
    for (const { tool, marker } of sharedCapabilities) {
      assert(modelRequests.some((request) => request.messages.some((message) =>
        message.role === "tool" && JSON.stringify(message.content).includes(marker))), `Missing output from ${tool}`)
    }
    console.log("Scheduled tick: the configured skill, local MCP, and shell returned actual results through ordinary Connector")
    const toolOnly = await api.getMessages(run.session_id)
    assert(toolOnly.some(({ parts }) => parts.some((part) => part.type === "tool" && part.state.status === "completed")))
    assert(!toolOnly.some(({ info, parts }) => info.role === "assistant" && parts.some((part) =>
      part.type === "text" && !part.synthetic && part.text.trim())), "fixture must finish without assistant text")
    await connector.prompt(run.session_id, "T3_ORDINARY_FOLLOW_UP", { model: modelKey })
    await until("ordinary follow-up reached terminal result", async () => {
      const messages = await api.getMessages(run.session_id!)
      const users = messages.filter(({ info }) => info.role === "user")
      return users.length === 2 ? observeTurn(run.session_id!, users[1]!.info.id) : undefined
    })
    assert.equal(await observeOpenCodeRun(api, run.session_id, run.message_id), "completed")
    console.log("Shared chat: a tool-only scheduled result retained its own terminal evidence after ordinary follow-up in the same session")
    const openScheduler = () => new ScheduleService(new ScheduleStore(path), {
      availabilityIssue: () => null,
      prepare: (definition) => prepareOpenCodeTurn(definition, profile),
      reconcile: (run) => observeOpenCodeRun(api, run.session_id!, run.message_id!),
    })
    scheduler = openScheduler()
    const manual = async (service: ScheduleService, prompt: string) => {
      const job = service.store.save({
        title: prompt, workspace: executionDirectory, agentId: "opencode:default",
        mode: { kind: "single" }, prompt, model: modelKey,
        schedule: { kind: "daily", time: "17:00", timeZone: "UTC" },
      }, false, service.now())
      service.store.enqueueManual(job.id, "fixture", service.now())
      await service.tick()
      const run = service.store.history(job.id)[0]!
      assert(run.session_id && run.message_id && run.state === "submitted")
      return { job, id: run.session_id, messageId: run.message_id }
    }
    const history = async (jobId: string) => {
      await scheduler!.tick()
      return scheduler!.store.history(jobId)[0]!
    }
    const writeSession = await manual(scheduler, "T1_OBSERVE_SHARED_WRITE")
    const permission = await until("shared write is waiting for permission", async () =>
      (await api.listPermissions()).find((request) => request.sessionID === writeSession.id))
    assert.equal(permission.permission, "edit")
    assert(!existsSync(sharedWrite), "a pending edit must have no file side effect")
    assert.equal(readFileSync(pluginMarker, "utf8"), "observed\n")
    assert(modelRequests.some((request) =>
      JSON.stringify(request.messages).includes(ordinaryInstruction)))
    const waiting = await until("scheduled permission is recorded by the observer", async () => {
      const run = await history(writeSession.job.id)
      return run.waiting_since == null ? undefined : run
    })
    assert.deepEqual(JSON.parse(waiting.pending_interactions!), [{ id: permission.id, kind: "permission" }])
    await scheduler.close()
    scheduler = openScheduler()
    assert.equal((await history(writeSession.job.id)).waiting_since, waiting.waiting_since)
    await connector.replyPermission(writeSession.id, permission.id, "once")
    const wrote = await until("scheduled write reached terminal result", async () => {
      const run = await history(writeSession.job.id)
      return run.state === "completed" ? run : undefined
    })
    assert.equal(wrote.message_id, writeSession.messageId)
    assert.equal(wrote.pending_interactions, null)
    assert.equal(readFileSync(sharedWrite, "utf8"), sharedWriteMarker)
    assert.equal((await api.getMessages(writeSession.id)).filter((message) => message.info.role === "user").length, 1)

    const otherQuestionSession = await connector.createSession({ title: "Ordinary question alongside scheduled question" })
    await connector.prompt(otherQuestionSession.id, "T1_SHARED_QUESTION", { model: modelKey })
    const otherQuestion = await until("ordinary control question is waiting", async () =>
      (await api.listQuestions()).find((request) => request.sessionID === otherQuestionSession.id))
    const questionSession = await manual(scheduler, "T1_SHARED_QUESTION")
    await waitForModel("T1_SHARED_QUESTION")
    const question = await until("shared question is waiting", async () => {
      const pending = (await api.listQuestions()).find((request) => request.sessionID === questionSession.id)
      if (!pending) {
        const messages = await api.getMessages(questionSession.id)
        const failedTool = messages.flatMap(({ parts }) => parts).find((part) =>
          part.type === "tool" && part.tool === "question" && part.state.status === "error")
        assert(!failedTool, JSON.stringify(failedTool))
      }
      return pending
    })
    assert(modelRequests.some((request) => request.tools?.some((tool) => tool.function.name === "question") &&
      JSON.stringify(request.messages).includes("T1_SHARED_QUESTION")), "fixture model did not receive the question tool")
    assert.equal(question.questions[0]?.options[0]?.label, sharedAnswer)
    const waitingForAnswer = await until("scheduled question is recorded by the observer", async () => {
      const run = await history(questionSession.job.id)
      return run.pending_interactions ? run : undefined
    })
    assert.deepEqual(JSON.parse(waitingForAnswer.pending_interactions!), [{ id: question.id, kind: "question" }])
    await api.replyQuestion(question.id, [[sharedAnswer]])
    const answered = await until("scheduled question reached terminal result", async () => {
      const run = await history(questionSession.job.id)
      return run.state === "completed" ? run : undefined
    })
    assert.equal(answered.message_id, questionSession.messageId)
    assert((await api.listQuestions()).some(({ id }) => id === otherQuestion.id),
      "answering a scheduled question must leave the ordinary request pending")
    await api.replyQuestion(otherQuestion.id, [[sharedAnswer]])
    assert(modelRequests.some((request) => request.messages.some((message) =>
      message.role === "tool" && JSON.stringify(message.content).includes(sharedAnswer))))
    console.log("Shared chat: ordinary configuration and plugin loaded; scheduler retained pending edit across restart and tracked the exact question; both original turns resumed")

    await connector.prompt(controlSession.id, "T1_SHARED_CONTROL_HOLD", { model: modelKey, messageID: controlID })
    await waitForModel("T1_SHARED_CONTROL_HOLD")
    await stopActiveTurn(true)
    assert.equal((await api.getSessionStatuses())[controlSession.id]?.type, "busy",
      "cancelling the target session must leave the ordinary session running")
    controlGate.release()
    assert.equal(await until("ordinary parallel turn completed", () => observeTurn(controlSession.id, controlID)), "completed")
    console.log("Shared chat: abort stopped the target turn while the concurrent ordinary session completed in the same engine")
  } finally {
    controlGate.release()
    connector.dispose()
    await scheduler?.close()
    store.close()
  }
}

async function recoverPastTerminalWithoutEvents() {
  const session = await api.createSession({ title: "T1 disconnected event stream" })
  const messageID = fixtureMessageId()
  const gate = deferred()
  const marker = "T1_STREAM_GAP"
  modelGates.set(marker, gate)
  const eventTransport = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    reader = await eventReader(eventTransport)
    await waitForEvent(reader, "server.connected")
    await api.promptAsync(session.id, marker, { messageID, model: modelKey, tools: { "*": false } })
    await waitForEvent(reader, "T1_PARTIAL")
    assert.equal(await observeTurn(session.id, messageID), undefined)
    eventTransport.abort()
    try {
      while (!(await reader.read()).done) continue
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "AbortError") throw error
    }
    gate.release()
    assert.equal(await until("terminal snapshot without SSE", () => observeTurn(session.id, messageID)), "completed")
    assert.equal((await api.getMessages(session.id)).filter(({ info }) => info.role === "user").length, 1)
    console.log("B2: event stream closed before completion; original user message and final result recovered by REST")
  } finally {
    eventTransport.abort()
    reader?.releaseLock()
    gate.release()
  }
}

async function restartWithIntent(send: boolean) {
  const path = join(root, `restart-${send}.sqlite`)
  const session = await api.createSession({ title: "T1 worker hard restart" })
  const turn = { key: "job:restart:2030-01-01T09:00Z", sessionId: session.id, messageId: fixtureMessageId() }
  const journal = new ScheduledTurnJournal(path)
  assert(journal.prepare(turn))
  journal.close()
  const gate = deferred()
  const marker = "T1_WORKER_RESTART"
  if (send) modelGates.set(marker, gate)
  const startWorker = () => Bun.spawn(
    [process.execPath, "run", "--bun", import.meta.path, "--intent-worker", path, turn.key,
      ...(send ? [baseUrl, executionDirectory, modelKey] : [])],
    { env: { ...environment, SCHED_T1_TEST_PASSWORD: password }, stdout: "pipe", stderr: "inherit" },
  )
  const first = startWorker()
  try {
    const read = await first.stdout.getReader().read()
    assert.equal(new TextDecoder().decode(read.value).trim(), "claimed")
    if (send) await waitForModel(marker)
    first.kill("SIGKILL")
    assert.notEqual(await first.exited, 0, "The original test worker must have exited forcibly")
  } finally {
    if (first.exitCode === null && first.signalCode === null) first.kill("SIGKILL")
  }
  const restarted = startWorker()
  try {
    const read = await restarted.stdout.getReader().read()
    assert.equal(new TextDecoder().decode(read.value).trim(), "already-recorded")
    assert.equal(await restarted.exited, 0)
    gate.release()
    if (send) {
      assert.equal(await until("original turn after worker restart", () => observeTurn(turn.sessionId, turn.messageId)), "completed")
      const userMessages = (await api.getMessages(turn.sessionId)).filter(({ info }) => info.role === "user")
      assert.deepEqual(userMessages.map(({ info }) => info.id), [turn.messageId])
    } else {
      assert.deepEqual(await api.getMessages(turn.sessionId), [])
    }
    console.log(`B5: after forced exit and a fresh worker, no new claim, original engine result=${send ? "completed" : "no turn"}`)
  } finally {
    if (restarted.exitCode === null && restarted.signalCode === null) restarted.kill("SIGKILL")
    gate.release()
  }
}

async function reapIsolatedEngine() {
  assert(isolatedProbe, "Only the dedicated probe engine is eligible for forced containment")
  const session = await api.createSession({ title: "T1 isolated process containment" })
  const turn = { key: "job:stalled:2030-01-01T09:00Z", sessionId: session.id, messageId: fixtureMessageId() }
  const journal = new ScheduledTurnJournal(join(root, "containment.sqlite"))
  const gate = deferred()
  const marker = "T1_STALLED_ISOLATED_PROCESS"
  modelGates.set(marker, gate)
  const events = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    assert(journal.prepare(turn))
    assert(journal.recordSubmissionIntent(turn.key))
    reader = await eventReader(events)
    await waitForEvent(reader, "server.connected")
    await api.promptAsync(session.id, marker, { messageID: turn.messageId, model: modelKey, tools: { "*": false } })
    await waitForEvent(reader, "T1_PARTIAL")
    assert.equal(await observeTurn(session.id, turn.messageId), undefined)
    journal.requestStop(turn.key)
    engine.kill("SIGKILL")
    assert.notEqual(await engine.exited, 0, "dedicated engine process was not forcibly stopped")
    await assert.rejects(api.getSessionStatuses())
    assert.deepEqual(journal.get(turn.key), { ...turn, submitted: true, stopRequested: true })
    assert.equal(journal.recordSubmissionIntent(turn.key), false)
    console.log("B4/B5 isolated: owned stalled engine exited, its endpoint is gone, and its submission remains non-replayable")
  } finally {
    events.abort()
    reader?.releaseLock()
    gate.release()
    journal.close()
  }
}

try {
  await waitForEngine(engine, baseUrl, auth)
  if (turnStopProbe) {
    await stopExactTurn()
    await stopAfterInteractionDeadline()
  } else if (sharedChatProbe) {
    await sharedChatBaseline()
  } else if (baseline) {
    const isolated = await readBoundary()
    await terminalBaseline()
    assert(isolated, "A2/A4: the tool map did not isolate scheduled turns from sensitive inputs or extensions")
  } else {
    let ordinaryClient: ReturnType<typeof createApiClient> | undefined
    if (isolatedProbe) {
      const ordinaryPort = await availablePort()
      const ordinaryUrl = `http://127.0.0.1:${ordinaryPort}`
      const ordinaryPassword = randomBytes(32).toString("hex")
      const ordinaryAuth = `Basic ${Buffer.from(`opencode:${ordinaryPassword}`).toString("base64")}`
      ordinaryEngine = launchEngine(ordinaryPort, workspace, home, ordinaryPassword, false)
      void new Response(ordinaryEngine.stderr).text()
      await waitForEngine(ordinaryEngine, ordinaryUrl, ordinaryAuth)
      ordinaryClient = createApiClient({ baseUrl: ordinaryUrl, username: "opencode", password: ordinaryPassword,
        workingDirectory: workspace, timeoutMs: 4_000 })
      const ordinary = await ordinaryClient.createSession({ title: "T1 concurrent ordinary control" })
      await ordinaryClient.promptAsync(ordinary.id, "T1_OBSERVE_PARALLEL_CONTROL", { model: modelKey })
      await finalText(ordinary.id, ordinaryClient)
      assert.equal(readFileSync(pluginMarker, "utf8"), "observed\n")
      assert(modelRequests.some((request) =>
        request.profile === "ordinary" && JSON.stringify(request.messages).includes(ordinaryInstruction)))
      assert.equal((await fetch(`${baseUrl}/global/health`, { headers: { authorization: ordinaryAuth } })).status, 401)
      await assert.rejects(api.getSession(ordinary.id), { status: 404 })
      console.log("A5 isolated: ordinary credentials rejected; ordinary session absent from the dedicated engine")
      await isolatedReadBoundary()
    } else if (!await readBoundary()) {
      console.warn("Read-only release gate is blocked; continuing with turn-only validation.")
    }
    await terminalBaseline()
    await lostReply(false)
    await lostReply(true)
    await recoverPastTerminalWithoutEvents()
    await stopActiveTurn(true)
    await stopActiveTurn(false)
    await restartWithIntent(false)
    await restartWithIntent(true)
    if (ordinaryClient) {
      await reapIsolatedEngine()
      const stillWorking = await ordinaryClient.createSession({ title: "T1 ordinary run after containment" })
      await ordinaryClient.promptAsync(stillWorking.id, "T1_OBSERVE_PARALLEL_AFTER", { model: modelKey })
      await finalText(stillWorking.id, ordinaryClient)
      assert.equal(readFileSync(pluginMarker, "utf8"), "observed\nobserved\n")
      console.log("Ordinary engine still completed a new turn with its own plugin after dedicated-engine containment")
    }
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  modelServer.stop(true)
  await Promise.all([stopOwnedEngine(engine), ordinaryEngine && stopOwnedEngine(ordinaryEngine)])
  if (process.exitCode) {
    const log = await stderr
    const tail = log.split("\n").filter((line) => !line.includes(password)).slice(-12).join("\n")
    if (tail.trim()) console.error(tail)
  }
  rmSync(root, { recursive: true, force: true })
}
