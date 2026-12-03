// One ACP agent connection: child process + JSON-RPC stdio + session registry.
//
// Carried over from the feat/acp-support design (rewritten, ADR-027 B2):
// - Fix 1: process exit observer rejects all pending requests and surfaces
//   session.error to subscribers (no hung promises).
// - Fix 2: session/update notifications are serialized through a promise chain
//   so shaping sees them in arrival order.
// - Fix 3: every outbound request is tracked and batch-rejected on exit.

import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import type {
  AgentCapabilities,
  McpServer,
  PermissionOption,
  SessionConfigOption,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  StopReason,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from "@agentclientprotocol/sdk"
import type { ACPAgentConfig, ACPAgentStatus, UwPermissionRequest, UwSSEEvent } from "./types.js"
import { configFile } from "./config-paths.js"
import { brandPaths, brandEnvironment, managedBrandArguments } from "@agent/brand/node"
import { permissionDisplay } from "./permission-label.js"
import { TurnShaper } from "./turn-shaper.js"

// Generous: a bunx-launched adapter may download its package on first run.
const INITIALIZE_TIMEOUT_MS = 30_000
// Claude is known to stall on session/new (acpx quirk constant, W5).
const SESSION_NEW_TIMEOUT_MS = 60_000
// session/load gets the same stall defense as session/new.
const SESSION_LOAD_TIMEOUT_MS = 60_000
// Replay suppression after session/load (acpx constants, ADR-027 W4): replayed
// session/update notifications are dropped until the stream stays quiet for
// REPLAY_IDLE_MS, bounded by REPLAY_MAX_MS after the RPC resolves.
const REPLAY_IDLE_MS = 80
const REPLAY_MAX_MS = 5_000
// Unanswered permission requests deny by default (safety default, W3).
// Read lazily so tests can shrink it via env after module load.
const permissionTimeoutMs = () => Number(process.env.ACP_PERMISSION_TIMEOUT_MS ?? 300_000)
export const SCHEDULED_PERMISSION_WAIT_BUDGET_MS = 30 * 60_000
// Three-phase shutdown grace periods (acpx constants, W5).
const STDIN_GRACE_MS = 100
const SIGTERM_GRACE_MS = 1500
const SIGKILL_GRACE_MS = 1000
// Blocking delegate MCP calls run a whole child turn — keep the agent's MCP
// tool timeout above the orchestrator's default per-turn timeout (10 min).
const DELEGATE_MCP_TOOL_TIMEOUT_MS = 1_800_000
// Abort a turn if the agent goes fully silent (no session/update) for this
// long while no tool is running (gotchas §8). Mirrors the opencode-side
// llm.ts idle guard: a stalled agent leaves prompt() blocked forever and the
// desktop session spinning. Tool execution is excused — an agent's tool_call
// can legitimately run for minutes with no chunks, so the guard is disarmed
// whenever any tool_call for the session is `in_progress`.
// Read lazily so tests (and ops) can shrink them via env after module load.
// Two-tier (mirrors the opencode-side llm.ts guard): before the agent's first
// session/update a long budget tolerates its own prefill / cold start (TTFB);
// once it has spoken the gap is small, so a shorter idle catches a mid-turn
// stall quickly instead of waiting out the whole TTFB budget.
const promptTtfbTimeoutMs = () => Number(process.env.ACP_PROMPT_TTFB_TIMEOUT_MS ?? 90_000)
const promptIdleTimeoutMs = () => Number(process.env.ACP_PROMPT_IDLE_TIMEOUT_MS ?? 30_000)
const promptIdleCheckMs = () => Number(process.env.ACP_PROMPT_IDLE_CHECK_MS ?? 15_000)
// While a tool is in flight the agent may be silent for minutes, so the idle
// guard above is relaxed — but not infinite. If the agent goes *fully* silent
// (no session/update at all) for this much longer window while a tool is still
// `in_progress`, the tool itself is wedged (e.g. the documented gemini
// interactive-shell hang, §8) or its completion frame omitted a status (the
// SDK allows it) and never cleared activeTools. Either way, break the turn.
//
// ADR-049: the same relaxed window also covers a tool_call that is still
// `pending` — announced but not yet executing. That is the window in which the
// agent is STREAMING THE TOOL'S ARGUMENTS, and the claude adapter emits nothing
// at all while it does (`case "input_json_delta": break` — it only sends
// `tool_call{status:"pending"}` at content_block_start and the filled-in
// `tool_call_update` once the block closes). Writing a large file therefore goes
// minutes without a single session/update, and the 30s idle bar killed the turn
// every time — reproduced against the real claude agent: the turn died with a
// `pending` tool part whose input was still `{}`. Counting pending tools as
// "in tool" is what makes the ACP guard symmetric with the opencode one.
const promptToolSilenceMaxMs = () => Number(process.env.ACP_PROMPT_TOOL_SILENCE_MAX_MS ?? 600_000)

// GUI-launched processes (the packaged Tauri app) inherit a minimal PATH that
// misses the user bin dirs where agent CLIs live (e.g. qodercli in
// ~/.local/bin). Appended only — explicit PATH entries keep priority.
const EXTRA_PATH_DIRS = [
  join(homedir(), ".local", "bin"),
  join(homedir(), ".bun", "bin"),
  // Unix-only Homebrew / system bin dirs; meaningless on Windows.
  ...(process.platform === "win32" ? [] : ["/usr/local/bin", "/opt/homebrew/bin"]),
]

function augmentPath(path: string | undefined): string {
  const parts = path ? path.split(delimiter) : []
  for (const dir of EXTRA_PATH_DIRS) {
    if (!parts.includes(dir)) parts.push(dir)
  }
  return parts.join(delimiter)
}

/**
 * Whether the agent honors `_meta.systemPrompt` on session/new+load.
 * claude-agent-acp ≥0.44 does (object form = preset append, acp-agent.js
 * createSession); other adapters are assumed not to until the explicit
 * config flag says otherwise — their sessions fall back to prefixing the
 * system prompt onto the first prompt (ACPManager.prompt).
 */
export function supportsMetaSystemPrompt(
  config: Pick<ACPAgentConfig, "command" | "args" | "metaSystemPrompt">,
): boolean {
  if (config.metaSystemPrompt !== undefined) return config.metaSystemPrompt
  return [config.command, ...config.args].some((t) => t.includes("claude-agent-acp"))
}

/**
 * Command for the delegate MCP shim: this sidecar always runs as a compiled
 * binary in real deployments (Tauri spawns it even in dev), so
 * `process.execPath` IS the shim. When someone runs `bun src/index.ts`
 * manually, execPath is bun itself — fall back to the stable user-data copy.
 */
export function delegateShimCommand(execPath = process.execPath): string | undefined {
  const base = basename(execPath)
  if (!base.startsWith("bun")) return execPath
  const copy = join(brandPaths().appRoot, "sidecars", process.platform === "win32" ? "acp-client.exe" : "acp-client")
  return existsSync(copy) ? copy : undefined
}

// --- gemini quirks (live-tested 2026-06-11, @google/gemini-cli via bunx) ---
// 1. ACP mode + interactive shell (node-pty, default on) hangs every shell
//    tool call forever — no error, no timeout, regardless of runtime or
//    folder trust. Disable it via a managed settings file delivered through
//    GEMINI_CLI_SYSTEM_SETTINGS_PATH (no env/flag exists for the setting).
// 2. Untrusted folders abort headless tool execution; Ultrawork's own
//    permission loop is the actual gate, so trust the workspace.
// 3. The npm wrapper relaunches itself via process.execPath (lands on bun
//    under bunx, adds a process layer that the three-phase shutdown can't
//    see) — keep it single-process.
// Defaults only: an explicit value in the agent's env always wins.
const GEMINI_MANAGED_SETTINGS_PATH = configFile("gemini-acp-settings.json")
const GEMINI_MANAGED_SETTINGS = { tools: { shell: { enableInteractiveShell: false } } }

export function applyGeminiQuirks(
  config: Pick<ACPAgentConfig, "command" | "args" | "env">,
  env: Record<string, string | undefined>,
  settingsPath = GEMINI_MANAGED_SETTINGS_PATH,
): void {
  const tokens = [config.command, ...config.args]
  const isGemini = tokens.some((t) => t.includes("gemini-cli") || t === "gemini")
  if (!isGemini) return
  if (!config.env?.GEMINI_CLI_TRUST_WORKSPACE) env.GEMINI_CLI_TRUST_WORKSPACE = "true"
  if (!config.env?.GEMINI_CLI_NO_RELAUNCH) env.GEMINI_CLI_NO_RELAUNCH = "true"
  if (!config.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH) {
    try {
      if (!existsSync(settingsPath)) {
        mkdirSync(dirname(settingsPath), { recursive: true })
        writeFileSync(settingsPath, JSON.stringify(GEMINI_MANAGED_SETTINGS, null, 2) + "\n")
      }
      env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = settingsPath
    } catch (err) {
      console.error(`[acp] failed to provision gemini settings at ${settingsPath}:`, err)
    }
  }
}

interface PendingRequest {
  reject: (err: Error) => void
}

interface PendingPermission {
  request: UwPermissionRequest
  options: PermissionOption[]
  resolve: (response: RequestPermissionResponse) => void
  timer?: ReturnType<typeof setTimeout>
  deadlineAt?: number
  scheduled?: ScheduledPrompt
}

interface ScheduledPrompt {
  cancelling: boolean
  delegateDeadlineAt?: number
  pendingCount: number
  waitedMs: number
  wait?: { wall: number; monotonic: number; elapsed: number }
}

export type ScheduledPermissionTiming = {
  state: "active" | "waiting" | "expired"
  waitedMs: number
  waitingSince?: number
  deadlineAt?: number
}

function sampleScheduledWait(prompt: ScheduledPrompt): number {
  const wait = prompt.wait
  if (!wait) return prompt.waitedMs
  // Wall time covers sleep. After a clock rollback, monotonic time continues
  // from the last elapsed reading instead of restarting at this wait's origin.
  const monotonic = performance.now()
  wait.elapsed = Math.max(wait.elapsed + Math.max(0, monotonic - wait.monotonic), Date.now() - wait.wall)
  wait.monotonic = monotonic
  return Math.min(SCHEDULED_PERMISSION_WAIT_BUDGET_MS, prompt.waitedMs + wait.elapsed)
}

export type PermissionReply = "once" | "always" | "reject"

export type SessionEventCallback = (sessionId: string, event: UwSSEEvent) => void

export class ACPConnection {
  status: ACPAgentStatus = "disconnected"
  error: string | undefined
  protocolVersion: number | undefined
  agentCapabilities: AgentCapabilities | undefined

  private proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined
  private connection: ClientSideConnection | undefined
  private shapers = new Map<string, TurnShaper>()
  private emitIds = new Map<string, string>()
  /** Sessions whose session/load replay is being suppressed (W4b). */
  private replaying = new Map<string, { lastUpdateAt: number }>()
  private pendingPermissions = new Map<string, PendingPermission>()
  private activePrompts = new Set<string>()
  private scheduledPrompts = new Map<string, ScheduledPrompt>()
  /** Idle-guard state per in-flight prompt: last activity + running tools + TTFB flag. */
  private promptActivity = new Map<
    string,
    {
      last: number
      activeTools: Set<string>
      pendingTools: Set<string>
      settledTools: Set<string>
      sawFirst: boolean
    }
  >()
  private pendingRequests = new Set<PendingRequest>()
  private updateChain: Promise<void> = Promise.resolve()
  private closing = false

  constructor(
    readonly config: ACPAgentConfig,
    private readonly onEvent: SessionEventCallback,
  ) {}

  /**
   * Spawn + initialize the agent. `cwd` becomes the child's working
   * directory (first caller wins for a shared connection): some agents
   * (qoder, live-tested) run their shell tool in the process cwd instead of
   * the session cwd, and the sidecar's own cwd is meaningless to users.
   */
  async connect(cwd?: string): Promise<void> {
    if (this.status === "connected" || this.status === "connecting") return
    this.status = "connecting"
    this.error = undefined
    this.closing = false

    try {
      const env: Record<string, string | undefined> = { ...process.env, ...this.config.env, ...brandEnvironment() }
      env.PATH = augmentPath(env.PATH)
      applyGeminiQuirks(this.config, env)
      // Delegate MCP calls block for the whole child turn; Claude Code's MCP
      // tool timeout would kill them otherwise. The shim's progress
      // notifications are the primary keepalive — this is belt-and-suspenders
      // (explicit agent env always wins).
      if (!this.config.env?.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = String(DELEGATE_MCP_TOOL_TIMEOUT_MS)
      // Scrub Claude Code session markers inherited from a dev shell (e.g.
      // setup.sh run inside a Claude Code terminal): claude-code-acp refused
      // to start when CLAUDECODE is set (nested-session check; gone from
      // claude-agent-acp 0.44, kept as defense against the underlying SDK),
      // but agents we spawn are independent processes, not nested sessions.
      if (!this.config.env?.CLAUDECODE) delete env.CLAUDECODE
      if (!this.config.env?.CLAUDE_CODE_ENTRYPOINT) delete env.CLAUDE_CODE_ENTRYPOINT
      const proc = Bun.spawn([this.config.command, ...this.config.args], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env,
        cwd: cwd && existsSync(cwd) ? cwd : undefined,
      })
      this.proc = proc
      this.watchProcessExit(proc)
      this.drainStderr(proc)

      const stdin = new WritableStream<Uint8Array>({
        write: (chunk) => {
          proc.stdin.write(chunk)
          proc.stdin.flush()
        },
        close: () => {
          proc.stdin.end()
        },
      })
      const stream = ndJsonStream(stdin, proc.stdout)
      this.connection = new ClientSideConnection(() => this.createClient(), stream)

      const init = await this.runRequest(
        () =>
          this.connection!.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "ultrawork", version: "0.1.0" },
            // Spike: no client fs / terminal surface exposed to the agent
            // (minimal exposure; sandboxed fs comes with W3/W5).
            clientCapabilities: {},
          }),
        INITIALIZE_TIMEOUT_MS,
        "initialize",
      )
      this.protocolVersion = init.protocolVersion
      this.agentCapabilities = init.agentCapabilities
      this.status = "connected"
    } catch (err) {
      this.status = "error"
      this.error = err instanceof Error ? err.message : String(err)
      this.killProcess()
      throw err
    }
  }

  /**
   * Create an ACP session. `emitSessionId` is the session id stamped on every
   * shaped event (the desktop passes its own session id here, so the frontend
   * consumes the stream with zero id rewriting); defaults to the ACP id.
   * `opts.orchestrate` injects the delegate MCP for THIS session only —
   * orchestrator children never set it (recursion guard, ADR-031 D-3).
   * `opts.systemPrompt` rides `_meta.systemPrompt` when the adapter supports
   * it (no-op otherwise — the manager prefixes the first prompt instead).
   */
  async newSession(
    cwd: string,
    emitSessionId?: string,
    opts?: { orchestrate?: boolean; systemPrompt?: string },
  ): Promise<string> {
    const conn = this.requireConnection()
    const res = await this.runRequest(
      () =>
        conn.newSession({
          cwd,
          mcpServers: this.hostMcpServers(cwd, opts?.orchestrate ?? false, emitSessionId),
          ...this.sessionMeta(opts?.systemPrompt),
        }),
      SESSION_NEW_TIMEOUT_MS,
      "session/new",
    )
    const sessionId = res.sessionId
    const emitAs = emitSessionId ?? sessionId
    this.emitIds.set(sessionId, emitAs)
    this.shapers.set(
      sessionId,
      new TurnShaper(emitAs, this.config.id, (event) => this.onEvent(emitAs, event)),
    )
    await this.applyThoughtLevel(sessionId, res.configOptions)
    return sessionId
  }

  /**
   * Restore an existing agent-side session (W4b). The replayed history
   * (session/update notifications streamed during/around the RPC) is
   * suppressed — the sidecar already holds the shaped history on disk, so
   * re-emitting it would double-render on the client. Suppression ends when
   * the update stream stays quiet for REPLAY_IDLE_MS (bounded by
   * REPLAY_MAX_MS after the RPC resolves); only then is the shaper installed.
   */
  async loadSession(
    acpSessionId: string,
    cwd: string,
    emitSessionId?: string,
    opts?: { orchestrate?: boolean; systemPrompt?: string },
  ): Promise<void> {
    const conn = this.requireConnection()
    const emitAs = emitSessionId ?? acpSessionId
    this.emitIds.set(acpSessionId, emitAs)
    const replay = { lastUpdateAt: 0 }
    this.replaying.set(acpSessionId, replay)
    let configOptions: SessionConfigOption[] | null | undefined
    try {
      const res = await this.runRequest(
        () =>
          conn.loadSession({
            sessionId: acpSessionId,
            cwd,
            mcpServers: this.hostMcpServers(cwd, opts?.orchestrate ?? false, emitAs),
            ...this.sessionMeta(opts?.systemPrompt),
          }),
        SESSION_LOAD_TIMEOUT_MS,
        "session/load",
      )
      configOptions = res.configOptions
      // The idle window starts at RPC completion: agents may keep streaming
      // replay notifications after responding, so always wait out at least
      // one quiet REPLAY_IDLE_MS before trusting the stream.
      replay.lastUpdateAt = Date.now()
      const deadline = Date.now() + REPLAY_MAX_MS
      while (Date.now() < deadline) {
        const sinceLast = Date.now() - replay.lastUpdateAt
        if (sinceLast >= REPLAY_IDLE_MS) break
        await Bun.sleep(REPLAY_IDLE_MS - sinceLast)
      }
    } catch (err) {
      // Load failed → the manager falls back to a fresh session with a NEW
      // acpSessionId, so drop the emitIds mapping set for this (now-dead) id;
      // otherwise it leaks until disconnect.
      this.emitIds.delete(acpSessionId)
      throw err
    } finally {
      this.replaying.delete(acpSessionId)
    }
    this.shapers.set(
      acpSessionId,
      new TurnShaper(emitAs, this.config.id, (event) => this.onEvent(emitAs, event)),
    )
    await this.applyThoughtLevel(acpSessionId, configOptions)
  }

  hasSession(sessionId: string): boolean {
    return this.shapers.has(sessionId)
  }

  processId(): number | undefined {
    return this.proc?.pid
  }

  /**
   * `opts.systemPrefix` (fallback system-prompt delivery for agents without
   * _meta.systemPrompt) goes only onto the wire — the shaped user echo keeps
   * the clean text so the UI never renders the instructions.
   */
  async prompt(sessionId: string, text: string, opts?: {
    systemPrefix?: string; scheduledMessageId?: string; delegateDeadlineAt?: number
  }): Promise<StopReason> {
    const conn = this.requireConnection()
    const shaper = this.shapers.get(sessionId)
    if (!shaper) throw new Error(`Unknown session: ${sessionId}`)
    // ACP is single-turn-per-session. A concurrent prompt on the same session
    // would clobber the idle-guard's per-session activity entry (keyed by
    // sessionId) and cross-abort both turns, so reject it explicitly.
    if (this.activePrompts.has(sessionId)) throw new Error(`Session already has an in-flight prompt: ${sessionId}`)

    const wireText = opts?.systemPrefix ? `${opts.systemPrefix}\n\n${text}` : text
    const scheduled = opts?.scheduledMessageId
    if (scheduled) this.scheduledPrompts.set(sessionId, {
      cancelling: false, pendingCount: 0, waitedMs: 0, delegateDeadlineAt: opts?.delegateDeadlineAt,
    })
    this.activePrompts.add(sessionId)
    const activity = {
      last: Date.now(),
      activeTools: new Set<string>(),
      pendingTools: new Set<string>(),
      settledTools: new Set<string>(),
      sawFirst: false,
    }
    this.promptActivity.set(sessionId, activity)
    let idleTimer: ReturnType<typeof setInterval> | undefined
    try {
      shaper.startTurn(text, scheduled)
      const promptPromise = this.runRequest(() =>
        conn.prompt({ sessionId, prompt: [{ type: "text", text: wireText }] }),
      )
      // Avoid an unhandled rejection if the idle watchdog wins the race below;
      // the real handling stays on the awaited Promise.race.
      promptPromise.catch(() => {})
      // Two-tier idle watchdog. `activity.last` is refreshed on every
      // session/update (the handler in createClient). With no tool running the
      // bar is the idle timeout; while a tool is `in_progress` the bar relaxes
      // to the much longer tool-silence cap, so a long tool that streams
      // progress stays alive but a fully-wedged one still gets broken.
      const idleTimeoutMs = promptIdleTimeoutMs()
      const ttfbTimeoutMs = promptTtfbTimeoutMs()
      const toolSilenceMaxMs = promptToolSilenceMaxMs()
      const idlePromise = new Promise<never>((_, reject) => {
        // The scheduler owns the active and interactive budgets for these
        // turns. Wait for the adapter's RPC even after requesting scoped stop.
        if (scheduled) return
        idleTimer = setInterval(() => {
          // "In tool" spans BOTH the argument-streaming window (pending, silent
          // by design — ADR-049) and execution (in_progress).
          const inTool = activity.activeTools.size > 0 || activity.pendingTools.size > 0
          // tool running or its args still streaming → tool-silence cap;
          // else first-update-yet → TTFB; else idle.
          const limit = inTool ? toolSilenceMaxMs : activity.sawFirst ? idleTimeoutMs : ttfbTimeoutMs
          if (Date.now() - activity.last > limit) {
            if (idleTimer) clearInterval(idleTimer)
            // Best-effort: tell the agent to stop so it does not keep running.
            this.cancel(sessionId).catch(() => {})
            const what = inTool ? `tool silent for ${limit}ms` : `idle for ${limit}ms`
            reject(new Error(`ACP turn ${what} (agent ${this.config.id}); aborting`))
          }
        }, promptIdleCheckMs())
      })
      const res = await Promise.race([promptPromise, idlePromise])
      // Flush queued session/update notifications before sealing the turn so
      // the finish event is the last thing subscribers see. Guard the await:
      // a throwing handleUpdate poisons updateChain, and an unprotected await
      // here would skip endTurn/failTurn and leave the desktop spinning.
      await this.updateChain.catch(() => {})
      shaper.endTurn(res.stopReason, res.usage)
      return res.stopReason
    } catch (err) {
      await this.updateChain.catch(() => {})
      shaper.failTurn(err instanceof Error ? err.message : String(err))
      throw err
    } finally {
      if (idleTimer) clearInterval(idleTimer)
      this.promptActivity.delete(sessionId)
      this.activePrompts.delete(sessionId)
      if (scheduled) {
        this.scheduledPrompts.delete(sessionId)
        this.cancelPermissionsFor(sessionId)
      }
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const conn = this.requireConnection()
    const scheduled = this.scheduledPrompts.get(sessionId)
    if (scheduled) scheduled.cancelling = true
    // A cancelled turn must answer outstanding permission RPCs with
    // "cancelled" (ACP contract) before the agent reports its stop reason.
    this.cancelPermissionsFor(sessionId)
    await conn.cancel({ sessionId })
  }

  /** Resolve a suspended permission request. Returns false if unknown. */
  replyPermission(permissionId: string, reply: PermissionReply, sessionId?: string): boolean {
    const pending = this.pendingPermissions.get(permissionId)
    if (sessionId !== undefined && pending?.request.sessionID !== sessionId) return false
    return this.resolvePermission(permissionId, reply)
  }

  scheduledPermissionTiming(acpSessionId: string): ScheduledPermissionTiming | undefined {
    const scheduled = this.scheduledPrompts.get(acpSessionId)
    if (!scheduled) return
    const waitedMs = Math.floor(sampleScheduledWait(scheduled))
    if (waitedMs >= SCHEDULED_PERMISSION_WAIT_BUDGET_MS) return { state: "expired", waitedMs }
    if (!scheduled.wait) return { state: "active", waitedMs }
    return { state: "waiting", waitedMs, waitingSince: scheduled.wait.wall,
      deadlineAt: Date.now() + SCHEDULED_PERMISSION_WAIT_BUDGET_MS - waitedMs }
  }

  permissionsFor(sessionId: string): UwPermissionRequest[] {
    return [...this.pendingPermissions.values()]
      .map((pending) => pending.request)
      .filter((request) => request.sessionID === sessionId)
  }

  permissionDeadline(sessionId: string, permissionId: string): number | undefined {
    const pending = this.pendingPermissions.get(permissionId)
    return pending?.request.sessionID === sessionId ? pending.deadlineAt : undefined
  }

  async disconnect(): Promise<void> {
    this.closing = true
    this.cancelAllPermissions()
    this.rejectPending(new Error("Agent disconnected"))
    const proc = this.proc
    this.proc = undefined
    this.connection = undefined
    this.shapers.clear()
    this.emitIds.clear()
    this.replaying.clear()
    this.status = "disconnected"
    if (proc) await terminateProcess(proc)
  }

  // --- internals ---

  /**
   * `_meta.systemPrompt` for session/new+load. Object form keeps the agent's
   * own preset prompt and appends ours (claude-agent-acp ≥0.44 locks
   * type/preset, forwards `append`). Agents without support get nothing here —
   * the manager falls back to prefixing the first prompt.
   */
  private sessionMeta(systemPrompt: string | undefined): { _meta: Record<string, unknown> } | undefined {
    if (!systemPrompt || !supportsMetaSystemPrompt(this.config)) return undefined
    return { _meta: { systemPrompt: { append: systemPrompt } } }
  }

  /**
   * Host MCP servers forwarded into session/new and session/load.
   * - knowledge base (B4): per-agent opt-in, stable user-data binary (ADR-026).
   * - orchestrator delegate (ADR-031 ②): PER-SESSION opt-in — children spawned
   *   by the orchestrator never pass orchestrate, so they physically lack the
   *   tool (recursion guard). Command = this very sidecar binary with the
   *   delegate-mcp subcommand.
   */
  private hostMcpServers(cwd: string, orchestrate: boolean, ownerSessionId?: string): McpServer[] {
    const servers: McpServer[] = []
    if (this.config.knowledgeMcp) {
      const sidecar = join(brandPaths().appRoot, "sidecars", process.platform === "win32" ? "knowledge-sidecar.exe" : "knowledge-sidecar")
      if (existsSync(sidecar)) {
        servers.push({
          name: "knowledge-base", command: sidecar,
          args: ["mcp-stdio", ...managedBrandArguments()],
          env: Object.entries(brandEnvironment()).map(([name, value]) => ({ name, value })),
        })
      } else {
        console.error(`[acp:${this.config.id}] knowledgeMcp enabled but ${sidecar} not found — skipping`)
      }
    }
    if (orchestrate) {
      const command = delegateShimCommand()
      if (command) {
        servers.push({
          name: "orchestrator",
          command,
          args: ["delegate-mcp", ...managedBrandArguments()],
          env: [
            ...Object.entries(brandEnvironment()).map(([name, value]) => ({ name, value })),
            { name: "ACP_CLIENT_PORT", value: String(process.env.ACP_CLIENT_PORT ?? 4099) },
            // The shim authenticates back to this sidecar. This env list is passed
            // verbatim to the agent, which may not forward our own environment, so
            // name the credential explicitly rather than relying on inheritance.
            ...(process.env.ULTRAWORK_SIDECAR_PASSWORD
              ? [
                  { name: "ULTRAWORK_SIDECAR_PASSWORD", value: process.env.ULTRAWORK_SIDECAR_PASSWORD },
                  { name: "ULTRAWORK_SIDECAR_USERNAME", value: process.env.ULTRAWORK_SIDECAR_USERNAME ?? "opencode" },
                ]
              : []),
            // cwd fallback so the agent may omit `cwd` in delegate calls.
            { name: "ULTRAWORK_DELEGATE_CWD", value: cwd },
            // This (leader) session id → delegate record `ownerSessionId`, so the
            // DelegateDock scopes by originating session (discussions/022). The MCP
            // is injected per-session, so the env is correct for THIS leader.
            ...(ownerSessionId ? [{ name: "ULTRAWORK_DELEGATE_SESSION", value: ownerSessionId }] : []),
          ],
        })
      } else {
        console.error(`[acp:${this.config.id}] orchestrate requested but no shim binary found — skipping`)
      }
    }
    return servers
  }

  /**
   * Apply the configured thinking-effort level via session/set_config_option
   * when the agent advertises a thought_level select option (claude-agent-acp
   * ≥0.44, id "effort"; values depend on the current model). Best-effort:
   * missing option / unknown value / RPC failure logs and continues — effort
   * is a tuning knob, never a session blocker.
   */
  private async applyThoughtLevel(
    sessionId: string,
    configOptions: SessionConfigOption[] | null | undefined,
  ): Promise<void> {
    const desired = this.config.thoughtLevel
    if (!desired || desired === "default" || !this.connection) return
    const option = (configOptions ?? []).find(
      (o) => o.type === "select" && (o.category === "thought_level" || o.id === "effort"),
    )
    if (!option || option.type !== "select") return
    const values = option.options.flatMap((entry) =>
      "group" in entry ? entry.options.map((o) => o.value) : [entry.value],
    )
    if (!values.includes(desired)) {
      console.error(
        `[acp:${this.config.id}] thoughtLevel "${desired}" not offered by ${option.id} (${values.join(", ")}) — skipping`,
      )
      return
    }
    try {
      await this.connection.setSessionConfigOption({ sessionId, configId: option.id, value: desired })
      console.error(`[acp:${this.config.id}] session config applied: ${option.id}=${desired}`)
    } catch (err) {
      console.error(`[acp:${this.config.id}] failed to set ${option.id}=${desired}:`, err)
    }
  }

  private forgetPermission(pending: PendingPermission, repliedAtWait?: number): void {
    this.pendingPermissions.delete(pending.request.id)
    clearTimeout(pending.timer)
    const scheduled = pending.scheduled
    if (scheduled && --scheduled.pendingCount === 0) {
      scheduled.waitedMs = repliedAtWait ?? sampleScheduledWait(scheduled)
      scheduled.wait = undefined
    }
  }

  private resolvePermission(permissionId: string, reply: PermissionReply, timeout = false): boolean {
    const pending = this.pendingPermissions.get(permissionId)
    if (!pending) return false
    const scheduled = pending.scheduled
    const waitedMs = scheduled ? sampleScheduledWait(scheduled) : undefined
    if (scheduled?.cancelling || (waitedMs !== undefined && waitedMs >= SCHEDULED_PERMISSION_WAIT_BUDGET_MS)) return false
    if (!timeout && pending.deadlineAt !== undefined && Date.now() >= pending.deadlineAt) return false
    // End the wait at the same instant used to authorize the reply.
    this.forgetPermission(pending, waitedMs)

    const pick = (...kinds: PermissionOption["kind"][]): PermissionOption | undefined => {
      for (const kind of kinds) {
        const opt = pending.options.find((o) => o.kind === kind)
        if (opt) return opt
      }
      return undefined
    }
    const option =
      reply === "once"
        ? pick("allow_once", "allow_always")
        : reply === "always"
          ? pick("allow_always", "allow_once")
          : pick("reject_once", "reject_always")

    pending.resolve(
      option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } },
    )
    this.onEvent(pending.request.sessionID, {
      type: "permission.replied",
      properties: { id: permissionId, sessionID: pending.request.sessionID },
    })
    return true
  }

  /** Answer outstanding permission RPCs of one session with "cancelled". */
  private cancelPermissionsFor(acpSessionId: string): void {
    const emitSessionId = this.emitIds.get(acpSessionId) ?? acpSessionId
    for (const pending of [...this.pendingPermissions.values()]) {
      const { id, sessionID } = pending.request
      if (sessionID !== emitSessionId) continue
      this.forgetPermission(pending)
      pending.resolve({ outcome: { outcome: "cancelled" } })
      this.onEvent(sessionID, {
        type: "permission.replied",
        properties: { id, sessionID },
      })
    }
  }

  private cancelAllPermissions(): void {
    for (const pending of [...this.pendingPermissions.values()]) {
      const { id, sessionID } = pending.request
      this.forgetPermission(pending)
      pending.resolve({ outcome: { outcome: "cancelled" } })
      this.onEvent(sessionID, {
        type: "permission.replied",
        properties: { id, sessionID },
      })
    }
  }

  private createClient() {
    return {
      sessionUpdate: (params: SessionNotification): Promise<void> => {
        // W4b: drop session/load replay (history is served from the store).
        const replay = this.replaying.get(params.sessionId)
        if (replay) {
          replay.lastUpdateAt = Date.now()
          return Promise.resolve()
        }
        // Idle-guard activity: any update means the agent is alive; track
        // running tool_calls so the watchdog is disarmed during execution.
        const activity = this.promptActivity.get(params.sessionId)
        if (activity) {
          activity.last = Date.now()
          const u = params.update
          // Only *content* output flips to the shorter idle bar — `agent has
          // spoken`. A leading usage_update/plan frame is not speech and must
          // not downgrade the TTFB budget before the model produces anything.
          if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") {
            activity.sawFirst = true
          } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
            if (u.status === "in_progress") {
              // Arguments are complete; the tool is actually running now.
              activity.pendingTools.delete(u.toolCallId)
              activity.activeTools.add(u.toolCallId)
            } else if (u.status === "completed" || u.status === "failed") {
              activity.settledTools.add(u.toolCallId)
              activity.pendingTools.delete(u.toolCallId)
              activity.activeTools.delete(u.toolCallId)
              // Post-tool the agent re-enters a cold first-content window (it
              // may re-read a large context before answering), so restore the
              // longer TTFB budget until it speaks again.
              if (activity.activeTools.size === 0 && activity.pendingTools.size === 0) activity.sawFirst = false
            } else if (!activity.settledTools.has(u.toolCallId)) {
              // `pending`, or a frame with no status at all (the SDK allows
              // omitting it): the agent has announced the tool and is now
              // streaming its arguments in silence (ADR-049).
              //
              // The `settled` check is load-bearing: the claude adapter also
              // sends STATUSLESS `tool_call_update` frames *after* a tool
              // finishes (the PostToolUse Edit/Write diff, and terminal-output
              // meta for Bash). Without it, such a frame would resurrect a
              // finished tool into pendingTools, where nothing ever removes it —
              // and the watchdog would spend the rest of the turn stuck on the
              // 10-minute tool-silence bar, blind to a real mid-turn stall.
              activity.pendingTools.add(u.toolCallId)
            }
          }
        }
        // Fix 2: keep arrival order.
        this.updateChain = this.updateChain.then(() => {
          const shaper = this.shapers.get(params.sessionId)
          shaper?.handleUpdate(params.update)
        })
        return this.updateChain
      },
      // W3 permission loop: suspend the RPC, surface an opencode-shaped
      // permission.asked SSE, resolve via the reply endpoint. Unanswered
      // requests deny after PERMISSION_TIMEOUT_MS; cancel/exit deny too.
      requestPermission: async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
        const emitSessionId = this.emitIds.get(params.sessionId) ?? params.sessionId
        const id = `acp_perm_${randomUUID()}`
        const scheduled = this.scheduledPrompts.get(params.sessionId)
        // Drain queued frames first. Some agents omit kind; Codex's MCP
        // permission frame omits the structured input/title and only carries
        // execute + an opaque exec ID. The same tool_call already has them.
        await this.updateChain.catch(() => {})
        if (scheduled && (scheduled.cancelling || scheduled !== this.scheduledPrompts.get(params.sessionId) ||
            (scheduled.delegateDeadlineAt !== undefined && Date.now() >= scheduled.delegateDeadlineAt) ||
            sampleScheduledWait(scheduled) >= SCHEDULED_PERMISSION_WAIT_BUDGET_MS)) {
          return { outcome: { outcome: "cancelled" } }
        }
        const known = this.shapers.get(params.sessionId)?.toolCall(params.toolCall.toolCallId)
        const { permission, pattern, metadata } = permissionDisplay(params.toolCall, known)
        const request: UwPermissionRequest = {
          id, sessionID: emitSessionId, permission, patterns: pattern ? [pattern] : [], metadata, always: [],
        }

        return new Promise<RequestPermissionResponse>((resolve) => {
          if (scheduled && ++scheduled.pendingCount === 1) {
            scheduled.wait = { wall: Date.now(), monotonic: performance.now(), elapsed: 0 }
          }
          const nativeWait = permissionTimeoutMs()
          const deadlineAt = scheduled?.delegateDeadlineAt === undefined ? undefined
            : Math.min(scheduled.delegateDeadlineAt, Date.now() + nativeWait)
          const timer = deadlineAt !== undefined
            ? setTimeout(() => this.resolvePermission(id, "reject", true), Math.max(0, deadlineAt - Date.now()))
            : scheduled ? undefined : setTimeout(() => this.resolvePermission(id, "reject"), nativeWait)
          this.pendingPermissions.set(id, { request, options: params.options, resolve, timer, scheduled, deadlineAt })
          this.onEvent(emitSessionId, { type: "permission.asked", properties: request })
        })
      },
      // fs capabilities are not advertised; reject defensively if called anyway.
      readTextFile: async (_params: ReadTextFileRequest): Promise<ReadTextFileResponse> => {
        throw new Error("fs/read_text_file is not supported")
      },
      writeTextFile: async (_params: WriteTextFileRequest): Promise<WriteTextFileResponse> => {
        throw new Error("fs/write_text_file is not supported")
      },
    }
  }

  /** Fix 1 + Fix 3: reject in-flight work when the agent process dies. */
  private watchProcessExit(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): void {
    proc.exited.then((code) => {
      if (this.proc !== proc) return
      const unexpected = !this.closing
      if (unexpected) {
        this.status = "error"
        this.error = `Agent process exited with code ${code}`
        this.cancelAllPermissions()
        // rejectPending rejects each in-flight prompt's RPC → prompt()'s catch
        // calls shaper.failTurn, which emits session.error AND seals the turn.
        // Don't also emit a raw session.error here or subscribers get it twice.
        this.rejectPending(new Error(this.error))
      }
    })
  }

  private drainStderr(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): void {
    void (async () => {
      const decoder = new TextDecoder()
      for await (const chunk of proc.stderr) {
        const text = decoder.decode(chunk).trimEnd()
        if (text) console.error(`[acp:${this.config.id}] ${text}`)
      }
    })().catch(() => {})
  }

  private async runRequest<T>(fn: () => Promise<T>, timeoutMs?: number, label?: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const pending: PendingRequest = {
        reject: (err) => {
          if (!settled) {
            settled = true
            reject(err)
          }
        },
      }
      this.pendingRequests.add(pending)
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => pending.reject(new Error(`${label ?? "request"} timed out after ${timeoutMs}ms`)), timeoutMs)
          : undefined
      const finish = (cb: () => void) => {
        if (timer) clearTimeout(timer)
        this.pendingRequests.delete(pending)
        if (!settled) {
          settled = true
          cb()
        }
      }
      fn().then(
        (value) => finish(() => resolve(value)),
        (err) => finish(() => reject(err instanceof Error ? err : new Error(String(err)))),
      )
    })
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pendingRequests) pending.reject(error)
    this.pendingRequests.clear()
  }

  private requireConnection(): ClientSideConnection {
    if (!this.connection || this.status !== "connected") {
      throw new Error(`Agent ${this.config.id} is not connected (status: ${this.status})`)
    }
    return this.connection
  }

  /** Immediate kill for the connect-failure path (process likely broken). */
  private killProcess(): void {
    try {
      this.proc?.kill()
    } catch {
      // already dead
    }
    this.proc = undefined
    this.connection = undefined
  }
}

/**
 * Three-phase graceful shutdown (acpx constants, W5):
 * stdin.end() grace → SIGTERM → SIGKILL → detach (unref) so a wedged child
 * can never hang the sidecar.
 */
async function terminateProcess(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
  const exited = (ms: number) =>
    Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)])

  try {
    proc.stdin.end()
  } catch {
    // stdin already closed
  }
  if (await exited(STDIN_GRACE_MS)) return

  try {
    proc.kill("SIGTERM")
  } catch {
    return
  }
  if (await exited(SIGTERM_GRACE_MS)) return

  try {
    proc.kill("SIGKILL")
  } catch {
    return
  }
  if (await exited(SIGKILL_GRACE_MS)) return
  proc.unref()
}
