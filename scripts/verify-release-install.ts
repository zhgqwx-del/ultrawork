#!/usr/bin/env bun
/** Install and start release packages on disposable GitHub-hosted machines.
 * Linux needs an X11 display and a session bus (xvfb-run and dbus-run-session).
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { parseBrandIdentity } from "../packages/core/brand/src/index"
import { parseRuntimeBrandContext } from "../packages/core/brand/src/node"
import { packagedSidecarName } from "./brand-sidecars"
import { verifyRpmInstall } from "./verify-release-rpm"
import { createScheduledDesktopFixture, type ScheduledDesktopFixture, type ScheduledDesktopTask } from "./verify-scheduled-desktop-fixture"
import { createLinuxDesktopDriver } from "./verify-scheduled-desktop-linux"
import { assertWindowsInteractiveDesktop, verifyWindowsDesktop } from "./verify-scheduled-desktop-windows"

const [directory, ...extra] = process.argv.slice(2)
assert(directory && extra.length === 0, "Usage: verify-release-install.ts <brand artifact directory>")
assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted",
  "Package install verification requires a disposable GitHub-hosted runner")
const windows = process.platform === "win32"
assert(windows || process.platform === "linux", "Package install verification supports Windows and Linux")
if (!windows) assert(process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS, "Run under dbus-run-session and xvfb-run")

const platform = `${process.platform}-${process.arch}`
const manifestName = `manifest-${platform}.json`
const artifactDir = path.resolve(existsSync(path.join(directory, manifestName)) ? directory : path.join(directory, platform))
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"))
const manifest = readJson(path.join(artifactDir, manifestName))
const identity = parseBrandIdentity(manifest.identity)
assert.equal(manifest.schemaVersion, 1)
assert.equal(manifest.platform, platform)
assert.equal(manifest.build.mode, "release")
assert.equal(manifest.build.identifier, identity.identifier)
assert.equal(manifest.build.productName, identity.productName)
assert(process.env.RUNNER_TEMP && path.isAbsolute(process.env.RUNNER_TEMP), "The runner temporary directory is required")
const root = realpathSync(mkdtempSync(path.join(process.env.RUNNER_TEMP, "uw-install-")))
const mainName = identity.mainBinaryName ?? "ultrawork"

const roles = {
  opencode: { name: "opencode-server", health: "/global/health" },
  gateway: { name: "channel-gateway", health: "/channel/health" },
  knowledge: { name: "knowledge-sidecar", health: "/kb/health" },
  acp: { name: "acp-client", health: "/acp/health" },
} as const

interface ProcessIdentity { pid: number; executable: string; startedAt: string; parentPid: number | null }
interface RegistryEntry { pid: number; port: number; identity: ProcessIdentity }
type Registry = Record<keyof typeof roles, RegistryEntry> & {
  owner: ProcessIdentity
  schemaVersion: number
  brandId: string
  identifier: string
  instanceId: string
}

async function packageFile(pattern: RegExp, signal?: AbortSignal): Promise<string> {
  const matches = (manifest.artifacts as { file: string; bytes: number; sha256: string }[]).filter(({ file }) => pattern.test(file))
  assert.equal(matches.length, 1, `Expected one installer for ${pattern}`)
  const artifact = matches[0]
  assert(!/[\\/\r\n]/.test(artifact.file), "Installer entry must be a basename")
  const file = path.join(artifactDir, artifact.file)
  assert.equal(realpathSync(file), path.join(realpathSync(artifactDir), artifact.file), "Installer path must be an actual artifact file")
  assert.equal(statSync(file).size, artifact.bytes)
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  assert.equal(hash.digest("hex"), artifact.sha256, `Installer hash for ${artifact.file}`)
  return file
}

function run(binary: string, args: string[], capture = false): string {
  const result = spawnSync(binary, args, {
    encoding: "utf8", stdio: capture ? "pipe" : "inherit", timeout: 240_000, windowsHide: true,
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${binary} ${args.join(" ")} failed (${result.status}): ${result.stderr ?? ""}`)
  return result.stdout?.trim() ?? ""
}

function runMsi(action: "install" | "uninstall", installer: string, log: string): Promise<void> {
  const timeout = 120_000
  const child = spawn("msiexec.exe", [action === "install" ? "/i" : "/x", installer,
    "/qn", "/norestart", "/l*v!", log], { stdio: "ignore", windowsHide: true })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill() } catch (error) { console.error(error) } finally {
        child.unref()
        reject(new Error(`MSI ${action} exceeded ${timeout / 1000}s (client PID ${child.pid})`))
      }
    }, timeout)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`MSI ${action} failed (exit ${code ?? signal}, client PID ${child.pid})`))
    })
  })
}

async function waitFor<T>(description: string, timeout: number, inspect: () => Promise<T> | T): Promise<T> {
  const deadline = Date.now() + timeout
  let last: unknown
  while (Date.now() < deadline) {
    try { return await inspect() } catch (error) { last = error }
    await Bun.sleep(250)
  }
  throw new Error(`Timed out waiting for ${description}: ${last}`, { cause: last })
}

async function removeFixture(directory: string): Promise<void> {
  await waitFor(`removing the installer test directory ${directory}`, 15_000, () => {
    rmSync(directory, { recursive: true, force: true })
  })
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

function canonical(file: string): string {
  const resolved = realpathSync(file)
  return windows ? resolved.toLowerCase() : resolved
}

function isolatedEnvironment(home: string, sandbox: string): NodeJS.ProcessEnv {
  const runtimeKeys = new Set([
    "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME", "RUNNER_TRACKING_ID",
    "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR",
    "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "APPDATA", "LOCALAPPDATA",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "ALLUSERSPROFILE",
  ])
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => runtimeKeys.has(key.toUpperCase())))
  return {
    ...inherited,
    HOME: home, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox,
    XDG_CONFIG_HOME: path.join(sandbox, "config"), XDG_DATA_HOME: path.join(sandbox, "data"),
    XDG_CACHE_HOME: path.join(sandbox, "cache"), XDG_STATE_HOME: path.join(sandbox, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    ...(windows ? {} : { GDK_BACKEND: "x11", WEBKIT_DISABLE_COMPOSITING_MODE: "1" }),
  }
}

async function probeInstalledHost(executable: string, variant: string) {
  const installed = canonical(executable)
  const suffix = windows ? ".exe" : ""
  const sidecars = Object.fromEntries(Object.entries(roles).map(([role, info]) => [
    role, canonical(path.join(path.dirname(executable), packagedSidecarName(identity, info.name, platform) + suffix)),
  ]))
  const sandbox = mkdtempSync(path.join(root, `${variant}-`))
  // dirs::home_dir uses the Windows profile known folder. Only its brand root
  // is used on Windows, under the disposable runner's account.
  const home = windows ? homedir() : path.join(sandbox, "home")
  if (!windows) mkdirSync(home)
  const appRoot = path.join(home, `.${identity.namespace}`)
  assert(!existsSync(appRoot), `Refusing to use a pre-existing app root: ${appRoot}`)
  const registryFile = path.join(appRoot, "run", "ports.json")
  const env = isolatedEnvironment(home, sandbox)
  const verifyDesktop = process.env.ULTRAWORK_VERIFY_SCHEDULED_DESKTOP === "1"
  if (verifyDesktop && windows) await assertWindowsInteractiveDesktop()
  const desktop = verifyDesktop && !windows ? await createLinuxDesktopDriver(sandbox) : undefined
  const workspace = path.join(sandbox, "scheduled-workspace")
  let fixture: ScheduledDesktopFixture | undefined
  let task: ScheduledDesktopTask | undefined
  try {
    if (verifyDesktop) {
      mkdirSync(workspace)
      fixture = createScheduledDesktopFixture({
        brandId: identity.brandId, identifier: identity.identifier,
        dataRoot: path.join(env.XDG_DATA_HOME!, identity.namespace), workspace,
      })
      task = fixture.arm()
      Object.assign(env, fixture.env)
    }
  } catch (error) {
    fixture?.close()
    await desktop?.close()
    throw error
  }
  const child = spawn(executable, [], { cwd: sandbox, env, detached: !windows, stdio: ["ignore", "pipe", "pipe"] })
  let log = ""
  const append = (chunk: unknown) => { log = (log + String(chunk)).slice(-8000) }
  child.once("error", append)
  child.stdout.on("data", append)
  child.stderr.on("data", append)
  const exited = () => child.exitCode !== null || child.signalCode !== null
  const ownedPids = new Set<number>()
  const pid = child.pid
  let clean = false

  try {
    assert(pid, "The installed executable did not start")
    await waitFor(`${variant} installed host readiness`, 120_000, async () => {
      assert(!exited(), `Installed host exited with ${child.exitCode ?? child.signalCode}`)
      const registry: Registry = readJson(registryFile)
      assert.equal(registry.schemaVersion, 2)
      assert.equal(registry.brandId, identity.brandId)
      assert.equal(registry.identifier, identity.identifier)
      assert.equal(registry.owner?.pid, pid)
      assert.equal(canonical(registry.owner.executable), installed)
      const context = parseRuntimeBrandContext(readJson(path.join(appRoot, "run", "brand-context.json")))
      assert.deepEqual(context.identity, identity)
      assert.equal(context.ownerPid, pid)
      assert.equal(context.instanceId, registry.instanceId)
      assert.equal(context.portsRegistryPath, registryFile)
      assert.equal(context.configRoot, path.join(env.XDG_CONFIG_HOME!, identity.namespace))
      const registeredPids = new Set<number>()
      const missing: string[] = []
      for (const [role, { name }] of Object.entries(roles)) {
        const entry = registry[role as keyof typeof roles]
        if (Number.isInteger(entry?.pid) && entry.pid > 0 && entry.identity?.pid === entry.pid) {
          const sidecarExe = canonical(entry.identity.executable)
          const userCopy = path.join(appRoot, "sidecars", name + suffix)
          assert.equal(entry.identity.parentPid, pid, `${role} registry must record the installed host as parent`)
          if (!windows) {
            const processPath = `/proc/${entry.pid}`
            const liveExe = canonical(readlinkSync(`${processPath}/exe`))
            assert.equal(sidecarExe, liveExe, `${role} registry must record the live executable for PID ${entry.pid}`)
            const stat = readFileSync(`${processPath}/stat`, "utf8")
            const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)
            assert.equal(Number(fields[1]), pid, `${role} must be a direct child of the installed host`)
            assert.equal(entry.identity.startedAt, fields[19], `${role} registry must record the live process creation time`)
          }
          assert(sidecarExe === sidecars[role] || existsSync(userCopy) && sidecarExe === canonical(userCopy),
            `${role} PID ${entry.pid} runs ${sidecarExe}; expected ${sidecars[role]} or ${userCopy}`)
          ownedPids.add(entry.pid)
          registeredPids.add(entry.pid)
        } else missing.push(role)
      }
      assert.equal(registeredPids.size, 4, `Packaged sidecars missing verified identities: ${missing.join(", ") || "duplicate process IDs"}`)
      const credentials = readJson(path.join(context.configRoot, "sidecar-auth.json"))
      assert.equal(typeof credentials.username, "string")
      assert.match(credentials.password, /^[0-9a-f]{64}$/)
      const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`
      const get = (entry: RegistryEntry, route: string) => {
        assert(Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535)
        return fetch(`http://127.0.0.1:${entry.port}${route}`, {
          headers: { Authorization: authorization }, redirect: "error", signal: AbortSignal.timeout(2000),
        })
      }
      for (const [role, { health }] of Object.entries(roles)) {
        const entry = registry[role as keyof typeof roles]
        assert(alive(entry.pid), `${role} is the recorded live child`)
        const response = await get(entry, health)
        assert(response.ok, `${role} health returned HTTP ${response.status}`)
        const data = await response.json()
        if (role === "opencode") assert.equal(data.healthy, true)
        else {
          assert.equal(data.brandId, identity.brandId)
          assert.equal(data.instanceId, context.instanceId)
        }
      }
      const status = await get(registry.acp, "/scheduling/status")
      assert(status.ok, `Scheduling status returned HTTP ${status.status}`)
      assert.deepEqual(await status.json(), {
        state: "ready", supportedModes: ["opencode", "external", "team"], supportsCreationId: true, supportsCreationRecovery: true,
      })
      const forbidden = await get(registry.acp, "/scheduling/jobs")
      await forbidden.body?.cancel()
      assert.equal(forbidden.status, 403, "Shared Basic auth cannot read scheduled tasks")
    })
    console.log(`PASS ${variant}: installed ${identity.productName} launched all four sidecars and the scheduler`)
    if (fixture && task && desktop) await desktop.verify(pid, fixture, task, identity.productName)
    if (fixture && task && windows) {
      const databasePath = path.join(env.XDG_DATA_HOME!, identity.namespace, "scheduling", "schedules.sqlite")
      await verifyWindowsDesktop(pid, fixture, task, identity.productName, identity.identifier, databasePath)
    }
    if (windows) {
      const termination = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "inherit", timeout: 240_000, windowsHide: true,
      })
      // taskkill reports one status for the whole tree. The verified test processes still need to exit.
      if (termination.error || termination.status !== 0) {
        console.warn(`taskkill for ${variant} returned ${termination.error?.message ?? termination.status ?? termination.signal}. Checking installed host and sidecar exit.`)
      }
    } else assert(child.kill("SIGTERM"), "Could not terminate the installed host")
    await waitFor(`${variant} host and sidecar cleanup`, 15_000, () => {
      assert(exited())
      for (const sidecarPid of ownedPids) assert(!alive(sidecarPid), `Sidecar ${sidecarPid} is still alive`)
      if (!windows) assert(!existsSync(registryFile), "Graceful shutdown did not remove the runtime registry")
    })
    clean = true
    console.log(`PASS ${variant}: ${windows ? "test-owned host and all four sidecars terminated" : "SIGTERM removed the registry and all four sidecars"}`)
  } catch (error) {
    console.error(error)
    if (log) console.error(log)
    const acpLog = path.join(env.XDG_DATA_HOME!, identity.namespace, "log", "sidecar", "acp-client.log")
    if (existsSync(acpLog)) console.error(readFileSync(acpLog, "utf8").slice(-8000))
    throw error
  } finally {
    fixture?.close()
    if (!clean) {
      if (pid && windows && !exited()) spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000 })
      if (pid && !windows) {
        try { process.kill(-pid, "SIGKILL") } catch { /* the test process group already exited */ }
      }
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    }
    await desktop?.close()
    if (clean && windows) await removeFixture(appRoot)
  }
}

async function linuxInstall() {
  const format = process.env.ULTRAWORK_VERIFY_LINUX_FORMAT || "deb"
  assert(format === "deb" || format === "rpm", "Expected deb or rpm for Linux installer verification")
  const executable = path.join("/usr/bin", mainName)
  if (format === "rpm") {
    await verifyRpmInstall(await packageFile(/\.rpm$/), executable, run, probeInstalledHost)
    return
  }
  const file = await packageFile(/\.deb$/)
  const name = run("dpkg-deb", ["--field", file, "Package"], true)
  assert.match(name, /^[a-z0-9][a-z0-9.+-]+$/)
  assert(!existsSync(executable), `Installer executable already present: ${executable}`)
  run("sudo", ["apt-get", "install", "-y", file])
  try {
    const files = run("dpkg-query", ["-L", name], true)
    assert(files.split("\n").includes(executable), "The DEB must own the installed executable")
    await probeInstalledHost(executable, "DEB")
  } finally {
    run("sudo", ["dpkg", "--purge", name])
    assert(!existsSync(executable), "Uninstall left the installed executable")
  }
}

async function windowsInstall() {
  const format = process.env.ULTRAWORK_VERIFY_WINDOWS_FORMAT || "all"
  assert(["all", "msi", "nsis", "nsis-offline"].includes(format), "Unknown Windows installer verification format")
  const local = process.env.LOCALAPPDATA
  const global = process.env.ProgramW6432 ?? process.env.ProgramFiles
  assert(local && global, "Windows installer destinations are required")
  const nsisDir = path.join(local, identity.productName)
  const msiDir = path.join(global, identity.productName)
  assert(!existsSync(nsisDir) && !existsSync(msiDir), "Refusing to test over an existing installation")
  const diagnostics = path.join(process.env.RUNNER_TEMP!, "uw-msi-diagnostics")
  const trace = (message: string) => {
    const line = `${new Date().toISOString()} ${identity.productName} MSI ${message}`
    appendFileSync(path.join(diagnostics, "phases.log"), `${line}\n`)
    console.log(line)
  }
  for (const [variant, pattern] of [
    ["NSIS", /(?<!-offline)-setup\.exe$/],
    ["NSIS-offline", /-offline-setup\.exe$/],
    ["MSI", /\.msi$/],
  ] as const) {
    if (format !== "all" && format !== variant.toLowerCase()) continue
    const msi = variant === "MSI"
    if (msi) {
      mkdirSync(diagnostics, { recursive: true })
      trace("verifying installer size and SHA-256")
    }
    let installer: string
    try {
      installer = await packageFile(pattern, msi ? AbortSignal.timeout(30_000) : undefined)
    } catch (error) {
      if (msi) trace(String(error))
      throw error
    }
    // WiX may reuse the user's last NSIS directory after an NSIS uninstall.
    const executables = (msi ? [msiDir, nsisDir] : [nsisDir]).map((folder) => path.join(folder, `${mainName}.exe`))
    const uninstaller = path.join(nsisDir, "uninstall.exe")
    const installLog = path.join(diagnostics, "install.log")
    console.log(`Installing ${identity.productName} using ${variant}`)
    try {
      if (msi) {
        trace(`install command started for ${path.basename(installer)}`)
        await runMsi("install", installer, installLog)
        trace("install command exited successfully")
      } else run(installer, ["/S"])
    } catch (error) {
      if (msi) trace(String(error))
      throw error
    }
    let probeFailed = false
    try {
      const installed = executables.filter(existsSync)
      if (installed.length !== 1 && msi && existsSync(installLog)) {
        console.error(readFileSync(installLog, "utf8").split(/\r?\n/).filter((line) => line.includes("INSTALLDIR")).slice(-12).join("\n"))
      }
      assert.equal(installed.length, 1, `${variant} must install exactly one executable in ${executables.join(" or ")}`)
      if (msi) trace(`launching installed host ${installed[0]}`)
      else console.log(`Launching ${installed[0]}`)
      await probeInstalledHost(installed[0]!, variant)
      if (msi) trace("host readiness and process cleanup passed")
    } catch (error) {
      probeFailed = true
      if (msi) trace(String(error))
      throw error
    } finally {
      console.log(`Uninstalling ${identity.productName} ${variant}`)
      try {
        if (msi) {
          trace("uninstall command started")
          await runMsi("uninstall", installer, path.join(diagnostics, "uninstall.log"))
        } else run(uninstaller, ["/S"])
        await waitFor(`${variant} uninstall`, 20_000, () => {
          assert(!executables.some(existsSync) && !existsSync(uninstaller), "Uninstall left installed executables")
        })
        if (msi) trace("uninstall passed and installed executables were removed")
      } catch (error) {
        if (msi) trace(String(error))
        if (!probeFailed || !msi) throw error
        console.error(error)
      }
    }
  }
}

try {
  if (windows) await windowsInstall()
  else await linuxInstall()
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  if (windows && process.exitCode) {
    // An interrupted Windows launch can leave runner-owned processes with open file handles.
    console.log(`Retained failed installation fixtures for runner cleanup: ${root}`)
  } else {
    try {
      await removeFixture(root)
    } catch (error) {
      console.error(error)
      process.exitCode = 1
    }
  }
}
