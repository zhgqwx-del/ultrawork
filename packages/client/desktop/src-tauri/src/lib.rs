use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

mod background;
mod brand;
mod opencode_profile;
mod scheduling_control;
mod webview_runtime;
pub use webview_runtime::ensure_webview_runtime;

// Preferred ports. Today every build binds exactly these; a later phase may let
// a production build fall back to an ephemeral port when one is taken. Nothing
// outside `sidecar_ports()` should read them — the runtime registry below is the
// single source of truth for "which port is <sidecar> actually on".
const OPENCODE_PORT: u16 = 4096;
const GATEWAY_PORT: u16 = 4097;
const KNOWLEDGE_PORT: u16 = 4098;
const ACP_PORT: u16 = 4099;
const OPENCODE_APP_NAME: &str = env!("ULTRAWORK_COMPILED_NAMESPACE");

// ── Sidecar process registry ─────────────────────────────────────────

struct SidecarEntry {
    name: &'static str, // sidecar binary name — used to prove port ownership before killing
    port: u16,
    pid: Option<u32>, // None only in legacy registry test fixtures
    identity: Option<brand::ProcessIdentity>,
    child: Option<std::sync::Arc<Mutex<Option<tauri_plugin_shell::process::CommandChild>>>>,
    exited: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
}

static SIDECAR_REGISTRY: Mutex<Vec<SidecarEntry>> = Mutex::new(Vec::new());

/// Remove the entry a failed start left behind.
///
/// Matches on name **and** pid, never pid alone: a child that exited on startup has
/// already released its pid, and the OS can hand it straight to a sibling sidecar's
/// freshly-spawned child. Dropping by pid alone would then delete that live sibling's
/// entry, so `shutdown_sidecars` would never kill it — a leaked process outliving the app.
fn drop_registry_entry(reg: &mut Vec<SidecarEntry>, name: &str, pid: u32) {
    reg.retain(|e| !(e.name == name && e.pid == Some(pid)));
}

// ── Boot lifecycle ───────────────────────────────────────────────────
//
// Startup used to run inside `setup()`, on the main thread, *before* Tauri's event
// loop existed (`tauri::app::setup` builds the config windows and only then calls
// our hook). The window was therefore already on screen while the main thread sat
// in `await_sidecar_ready`'s sleep loop — with the runloop stopped the webview
// cannot paint a single frame, which is what the startup "white screen" was.
//
// The work now runs on a boot coordinator thread (`boot_sidecars`) in exactly the
// same order, so `setup()` returns immediately and the webview can paint the splash.
// Three consequences have to be handled explicitly — see below.

/// Stages the coordinator broadcasts to the splash. `ready`/`failed` are terminal.
///
/// Deliberately coarse and honest: the splash names the stage it is in rather than
/// animating a percentage. The genuinely slow launch is the first one after an
/// install (copying ~124MB of sidecars, unpacking skills), and a fake bar stuck at
/// 90% reads worse there than "正在准备组件".
const BOOT_PROGRESS_EVENT: &str = "boot-progress";
const BOOT_STAGE_PREPARING: &str = "preparing";
const BOOT_STAGE_SKILLS: &str = "skills";
const BOOT_STAGE_ENGINE: &str = "engine";
const BOOT_STAGE_READY: &str = "ready";
const BOOT_STAGE_FAILED: &str = "failed";

static BOOT_STAGE: Mutex<&'static str> = Mutex::new(BOOT_STAGE_PREPARING);

fn boot_stage() -> &'static str {
    match BOOT_STAGE.lock() {
        Ok(s) => *s,
        Err(poisoned) => *poisoned.into_inner(),
    }
}

/// Broadcast a stage, and record it so a renderer that attached its listener *after*
/// the event fired can still catch up (`get_boot_status`). A fast path — opencode
/// reusing a healthy port — can reach `ready` before the bundle has even parsed.
fn set_boot_stage<T: tauri::Emitter<tauri::Wry>>(emitter: &T, stage: &'static str) {
    if let Ok(mut s) = BOOT_STAGE.lock() {
        *s = stage;
    }
    let _ = emitter.emit(BOOT_PROGRESS_EVENT, serde_json::json!({ "stage": stage }));
}

/// Current stage, for a renderer that missed the event.
#[tauri::command]
fn get_boot_status() -> &'static str {
    boot_stage()
}

/// Set the moment shutdown begins, and never cleared.
///
/// `shutdown_sidecars` drains the registry (`mem::take`) and then deletes
/// `ports.json`. While startup was synchronous the user had no way to quit
/// mid-boot, so nothing could spawn after that drain. Now they can: without this
/// flag the coordinator would happily `reg.push` a sidecar *after* the registry was
/// emptied, leaving a process nobody will ever kill — and invisible to the next
/// launch's `reap_orphaned_sidecars`, which only knows what `ports.json` records.
static SHUTTING_DOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn shutting_down() -> bool {
    SHUTTING_DOWN.load(std::sync::atomic::Ordering::SeqCst)
}

/// Held across "check the barrier → spawn → register", and by `shutdown_sidecars`
/// across "raise the barrier → drain the registry".
///
/// The barrier alone settles *ownership* but not *timing*, and timing is what kills
/// us here: both shutdown paths destroy the process the moment they are done — the
/// signal handler calls `std::process::exit` outright, and `RunEvent::Exit` returns
/// into tao, which terminates. Nothing waits for the boot threads. So a spawner
/// sitting inside `spawn_sidecar` — child already forked, not yet pushed to the
/// registry — is not merely late: it is about to be destroyed, and the debt it owed
/// (killing that child) dies with it. The child is then in neither the drained
/// registry nor `ports.json`, which shutdown has already deleted, so the next
/// launch's `reap_orphaned_sidecars` cannot see it either. A permanent orphan.
///
/// This is not the narrow "quit during boot" window it sounds like: gateway,
/// knowledge and acp only start spawning *after* opencode is healthy, i.e. right
/// around the time the UI first appears. Quitting a second after the window shows is
/// completely ordinary.
///
/// Taking the lock makes the two sequences mutually exclusive, so the barrier check
/// and the spawn can no longer be torn apart. Lock order is always
/// `SPAWN_LOCK → SIDECAR_REGISTRY`.
static SPAWN_LOCK: Mutex<()> = Mutex::new(());

fn spawn_guard() -> std::sync::MutexGuard<'static, ()> {
    SPAWN_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The renderer's startup gate.
///
/// `main.tsx` awaits `get_sidecar_ports()` before the first render, so that every
/// base-URL helper downstream can stay synchronous and no provider has to model a
/// "backend not up yet" state. Both halves of that contract used to hold for free:
/// setup had picked the port *and* waited out opencode's health check before the
/// webview existed. Now the webview and the coordinator run concurrently, so the
/// command parks here until the coordinator opens the gate — which it does only once
/// opencode is healthy (or has definitively failed).
///
/// Opening it earlier (as soon as the port was merely *chosen*) would render the UI
/// against a port nobody is listening on yet, and every provider's first fetch would
/// fail. The parallelism this change buys does not depend on that: the webview parses
/// its bundle while opencode boots simply because the main thread is no longer blocked.
static BOOT_PORTS_READY: (Mutex<bool>, std::sync::Condvar) =
    (Mutex::new(false), std::sync::Condvar::new());

/// Last-resort bound on the renderer's wait. It must sit *above* the slowest boot the
/// coordinator can legitimately produce, or it stops being a backstop and becomes a
/// bug: firing it mid-boot renders the UI against a backend that is not up, which is
/// precisely the state the gate exists to prevent. (An earlier 20s was below the
/// coordinator's own worst case — `MAX_START_ATTEMPTS` × the 15s health timeout is 45s
/// on its own, before the first-launch file work.)
///
/// The coordinator always signals — every exit path does, including a panic
/// (`catch_unwind` in `run()`) — so in practice this never fires at all.
const BOOT_PORTS_WAIT: Duration = Duration::from_secs(90);

fn signal_boot_ports_ready() {
    let (lock, cvar) = &BOOT_PORTS_READY;
    if let Ok(mut ready) = lock.lock() {
        *ready = true;
    }
    cvar.notify_all();
}

fn await_boot_ports_ready(timeout: Duration) {
    let (lock, cvar) = &BOOT_PORTS_READY;
    let Ok(ready) = lock.lock() else { return };
    let _ = cvar.wait_timeout_while(ready, timeout, |ready| !*ready);
}

#[derive(Clone, Copy)]
enum GatewayStartup {
    Pending,
    Ready(u16),
    Failed,
}

static GATEWAY_STARTUP: (Mutex<GatewayStartup>, std::sync::Condvar) =
    (Mutex::new(GatewayStartup::Pending), std::sync::Condvar::new());

fn finish_gateway_startup(state: GatewayStartup) {
    let (lock, cvar) = &GATEWAY_STARTUP;
    if let Ok(mut startup) = lock.lock() {
        *startup = state;
        cvar.notify_all();
    }
}

/// The sidebar can wait independently of the OpenCode-gated desktop startup.
#[tauri::command]
async fn wait_for_channel_gateway() -> Option<u16> {
    tauri::async_runtime::spawn_blocking(|| {
        let (lock, cvar) = &GATEWAY_STARTUP;
        let startup = lock.lock().ok()?;
        let (startup, _) = cvar
            .wait_timeout_while(startup, BOOT_PORTS_WAIT, |state| matches!(state, GatewayStartup::Pending))
            .ok()?;
        match *startup {
            GatewayStartup::Ready(port) => Some(port),
            _ => None,
        }
    }).await.ok().flatten()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupStatus {
    state: &'static str,
    brand: brand::Identity,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paths: Option<brand::Paths>,
}

static STARTUP_ERROR: Mutex<Option<String>> = Mutex::new(None);
static BOOT_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn startup_status() -> StartupStatus {
    let reason = STARTUP_ERROR.lock().unwrap_or_else(|e| e.into_inner()).clone();
    StartupStatus {
        state: if reason.is_none() && boot_stage() == BOOT_STAGE_READY { "ready" } else { "blocked" },
        brand: brand::identity().clone(),
        reason: reason.or_else(|| (boot_stage() != BOOT_STAGE_READY).then(|| "Application startup did not complete. Close the application and retry.".into())),
        paths: brand::resolve_paths().ok(),
    }
}

fn block_startup(app: &tauri::AppHandle, reason: String) {
    eprintln!("[startup] blocked ({}): {}", brand::identity().brand_id, reason);
    *STARTUP_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason);
    set_boot_stage(app, BOOT_STAGE_FAILED);
    signal_boot_ports_ready();
}

#[tauri::command]
async fn get_startup_status() -> StartupStatus {
    let _ = tauri::async_runtime::spawn_blocking(|| await_boot_ports_ready(BOOT_PORTS_WAIT)).await;
    startup_status()
}

#[tauri::command]
async fn retry_startup(app: tauri::AppHandle) -> StartupStatus {
    if startup_status().state == "ready" { return startup_status(); }
    if brand::owns_data() {
        let mut status = startup_status();
        status.reason = Some(format!("{} Close the application and restart to retry service initialization.", status.reason.unwrap_or_default()));
        return status;
    }
    start_boot_coordinator(app);
    get_startup_status().await
}

#[tauri::command]
fn exit_startup_blocked(app: tauri::AppHandle) -> Result<(), String> {
    if startup_status().state == "ready" { return Err("Application startup is not blocked".into()); }
    app.exit(0);
    Ok(())
}

fn require_ready() -> Result<(), String> {
    if brand::owns_data() && startup_status().state == "ready" { Ok(()) }
    else { Err("Application startup is blocked; app commands are unavailable until namespace and engine initialization succeed".into()) }
}

fn bootstrap_command(command: &str) -> bool {
    matches!(command, "get_startup_status" | "retry_startup" | "exit_startup_blocked" | "get_boot_status" | "probe_log")
}

/// One gate covers every app IPC command, including commands added later.
/// Tauri plugin IPC (events/windows/dialogs) uses its separate plugin dispatcher.
fn guarded_app_handler<R: tauri::Runtime>(
    dispatch: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
    ready: impl Fn() -> Result<(), String> + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if !bootstrap_command(invoke.message.command()) {
            if let Err(error) = ready() {
                invoke.resolver.reject(error);
                return true;
            }
        }
        dispatch(invoke)
    }
}

#[cfg(test)]
mod startup_ipc_guard_tests {
    use super::*;

    #[test]
    fn blocked_ipc_rejects_a_real_attachment_write_and_ready_ipc_can_write() {
        let root = std::env::temp_dir().join(format!("uw-ipc-guard-{}-{}", std::process::id(), now_millis()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("source.txt");
        std::fs::write(&source, "fixture").unwrap();
        for ready in [false, true] {
            let app = tauri::test::mock_builder().invoke_handler(guarded_app_handler::<tauri::test::MockRuntime>(tauri::generate_handler![copy_attachment_into_workspace, get_boot_status], move || {
                if ready { Ok(()) } else { Err("Application startup is blocked".into()) }
            })).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
            let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
            let call = |command: &str, body: serde_json::Value| tauri::test::get_ipc_response(&webview, tauri::webview::InvokeRequest {
                cmd: command.into(), callback: tauri::ipc::CallbackFn(0), error: tauri::ipc::CallbackFn(1),
                url: "http://tauri.localhost".parse().unwrap(), body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(), invoke_key: tauri::test::INVOKE_KEY.into(),
            });
            assert!(call("get_boot_status", serde_json::json!({})).is_ok(), "bootstrap reads must stay usable");
            let response = call("copy_attachment_into_workspace", serde_json::json!({"workspace":root,"sessionId":"guard_probe","src":source}));
            let attachment = root.join(format!(".{}", OPENCODE_APP_NAME)).join("attachments").join("guard_probe").join("source.txt");
            if ready {
                assert!(response.is_ok(), "ready app commands must reach their normal implementation");
                assert_eq!(std::fs::read_to_string(&attachment).unwrap(), "fixture");
            } else {
                assert!(response.is_err());
                assert!(!attachment.exists(), "a blocked invoke must not create workspace data");
                let blocked = call("ensure_default_workspace", serde_json::json!({})).unwrap_err();
                assert!(format!("{blocked:?}").contains("startup is blocked"), "the guard must reject even before dispatch: {blocked:?}");
            }
        }
        let _ = std::fs::remove_dir_all(root);
    }
}

fn start_boot_coordinator(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    if BOOT_RUNNING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() { return; }
    *STARTUP_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = None;
    if let Ok(mut ready) = BOOT_PORTS_READY.0.lock() { *ready = false; }
    set_boot_stage(&app, BOOT_STAGE_PREPARING);
    std::thread::spawn(move || {
        let boot = std::panic::AssertUnwindSafe(|| boot_sidecars(app.clone()));
        if std::panic::catch_unwind(boot).is_err() {
            block_startup(&app, "Startup coordinator failed. No other application's services were adopted.".into());
        }
        BOOT_RUNNING.store(false, Ordering::SeqCst);
    });
}

// ── Sidecar port registry (runtime source of truth) ──────────────────
//
// Ports are decided once at startup and handed to every consumer from here:
// direct children get them via env, the renderer via `get_sidecar_ports()`, and
// grandchildren (opencode's stdio MCP shims) inherit their parent's env. The
// on-disk `ports.json` is read by two parties: `delegate-mcp` (an opencode-spawned
// grandchild, which cannot be told the ACP port via env) and the next launch's
// `reap_orphaned_sidecars`. It is never a channel the renderer reads.
//
// Persisted config (opencode.json) must never contain a port: it outlives the
// process that chose it. See `strip_persisted_sidecar_ports`.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct SidecarPorts {
    opencode: u16,
    gateway: u16,
    knowledge: u16,
    acp: u16,
}

impl SidecarPorts {
    const PREFERRED: Self = Self {
        opencode: OPENCODE_PORT,
        gateway: GATEWAY_PORT,
        knowledge: KNOWLEDGE_PORT,
        acp: ACP_PORT,
    };
}

static SIDECAR_PORTS: Mutex<SidecarPorts> = Mutex::new(SidecarPorts::PREFERRED);

/// Snapshot of the ports the sidecars are (or will be) listening on.
fn sidecar_ports() -> SidecarPorts {
    match SIDECAR_PORTS.lock() {
        Ok(p) => *p,
        Err(poisoned) => *poisoned.into_inner(),
    }
}

/// Record the port a sidecar actually got. Returns false for an unknown name so a
/// typo surfaces instead of silently writing nowhere.
fn set_sidecar_port(name: &str, port: u16) -> bool {
    let Ok(mut p) = SIDECAR_PORTS.lock() else { return false };
    match name {
        "opencode-server" => p.opencode = port,
        "channel-gateway" => p.gateway = port,
        "knowledge-sidecar" => p.knowledge = port,
        "acp-client" => p.acp = port,
        _ => return false,
    }
    true
}

fn env_flag(key: &str) -> bool {
    std::env::var(key).map(|v| v == "1").unwrap_or(false)
}

/// Pure core of `fixed_ports`, so the precedence is testable without mutating the
/// process environment (racy across parallel tests).
fn fixed_ports_from(force_dynamic: bool, force_fixed: bool, debug_build: bool) -> bool {
    if force_dynamic {
        return false;
    }
    if force_fixed {
        return true;
    }
    debug_build
}

/// Dev builds pin 4096-4099. Two hard constraints, not just convenience: the Vite
/// proxy targets are compile-time (`vite.config.ts`) and Vite starts before we pick
/// a port, and the sidecars' CORS whitelists name `http://localhost:1420`.
///
/// `ULTRAWORK_DYNAMIC_PORTS=1` forces the production path — without it the dynamic
/// branch would never execute on a developer machine (discussions/029 §5.3).
/// `ULTRAWORK_FIXED_PORTS=1` pins a production build, for local debugging.
fn fixed_ports() -> bool {
    fixed_ports_from(
        env_flag("ULTRAWORK_DYNAMIC_PORTS"),
        env_flag("ULTRAWORK_FIXED_PORTS"),
        cfg!(debug_assertions),
    )
}

/// Ask the kernel for a free ephemeral port, then let it go.
///
/// The gap between this and the child's own `bind` is a genuine TOCTOU window, not
/// a theoretical one: while writing the phase-① tests, a sibling test's `bind(0)`
/// stole the port 5 times out of 6. The caller must therefore be able to retry with
/// a fresh port — see `start_sidecar`.
fn ephemeral_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to reserve an ephemeral port: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read the reserved port: {}", e))?
        .port();
    drop(listener);
    Ok(port)
}

/// Async on purpose: a *sync* command body runs on the main thread, so blocking in
/// one would re-create the very stall this whole change removes. `spawn_blocking`
/// parks the wait on a pool thread instead.
#[tauri::command]
async fn get_sidecar_ports() -> Result<SidecarPorts, String> {
    let _ = tauri::async_runtime::spawn_blocking(|| await_boot_ports_ready(BOOT_PORTS_WAIT)).await;
    require_ready()?;
    Ok(sidecar_ports())
}

/// Runtime-transient state, sibling of `~/.ultrawork/sidecars/`. Deliberately
/// NOT `~/.config/ultrawork/` — that dir is shared with opencode's xdg-basedir
/// lookup and holds durable config, and a stale port file there would look like
/// configuration rather than the leftover of a crashed process.
fn run_dir() -> PathBuf {
    ultrawork_dir().join("run")
}

fn ports_json_path() -> PathBuf {
    run_dir().join("ports.json")
}

/// Pure core of `write_ports_json`: pair each port with the pid we spawned for it,
/// so a later launch can tell "our own crashed sidecar" from "a stranger".
fn ports_json_doc(ports: &SidecarPorts, pid_of: impl Fn(&str) -> Option<u32>) -> serde_json::Value {
    let entry = |port: u16, name: &str| serde_json::json!({ "port": port, "pid": pid_of(name) });
    serde_json::json!({
        "opencode": entry(ports.opencode, "opencode-server"),
        "gateway": entry(ports.gateway, "channel-gateway"),
        "knowledge": entry(ports.knowledge, "knowledge-sidecar"),
        "acp": entry(ports.acp, "acp-client"),
    })
}

/// Serializes writers so the last one to finish leaves a complete document, and so
/// the (port, pid) snapshot below cannot interleave with another writer's.
static PORTS_JSON_LOCK: Mutex<()> = Mutex::new(());
/// Makes each writer's temp filename unique without consulting a clock.
static PORTS_JSON_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Write `json` to `path` atomically, 0600 from creation.
///
/// Atomic because three sidecar threads race to publish. An in-place
/// `truncate`+`write` lets one writer blank the file while another is mid-write,
/// and the damage is permanent for the session — nothing rewrites `ports.json`
/// after startup. The reader that matters is `delegate-mcp`, which resolves the ACP
/// port from here: on a `JSON.parse` failure it silently falls back to the preferred
/// port, and in dynamic-port mode that port belongs to nobody, so every delegation
/// for the rest of the session fails. `rename(2)` is atomic on one filesystem and
/// both files live in `run_dir()`. Same shape as `write_global_opencode_json`.
fn write_ports_json_at(path: &std::path::Path, json: &str) -> std::io::Result<()> {
    use std::sync::atomic::Ordering;
    let seq = PORTS_JSON_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));

    // 0600 from creation, same reasoning as sidecar-auth.json: no window where a
    // freshly-created file sits at the umask default. The mode survives the rename.
    let write_tmp = || -> std::io::Result<()> {
        if cfg!(unix) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                let mut f = std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .mode(0o600)
                    .open(&tmp)?;
                f.write_all(json.as_bytes())?;
                return Ok(());
            }
        }
        // Windows: inherit the user-only ACL of the parent profile dir.
        std::fs::write(&tmp, json)
    };
    if let Err(e) = write_tmp() {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // Rust's fs::rename replaces an existing destination on Windows too.
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// Mirror the port registry to `~/.ultrawork/run/ports.json` (0600). Best-effort:
/// a failure here degrades self-heal, never startup.
fn write_ports_json() {
    let _guard = PORTS_JSON_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    // A sidecar that goes ready just as the user quits must not re-create the file
    // `shutdown_sidecars` has already deleted: the leftover would name ports nobody
    // is listening on, and the next launch's `reap_orphaned_sidecars` would take it
    // for a crashed instance.
    //
    // Checked *inside* the lock, not before it. `remove_ports_json` takes the same
    // lock, so holding it here is what makes "is the app shutting down?" and "write
    // the file" a single atomic step — outside the lock, the delete could slip
    // between the two and the file would be resurrected.
    if shutting_down() {
        return;
    }

    // One snapshot of each source, taken together: pairing a port read now against a
    // pid read later can attribute a pid to a port it never owned (a sidecar mid-retry
    // changes both).
    let ports = sidecar_ports();
    let pids: Vec<(&'static str, Option<u32>)> = match SIDECAR_REGISTRY.lock() {
        Ok(reg) => reg.iter().map(|e| (e.name, e.pid)).collect(),
        Err(poisoned) => poisoned.into_inner().iter().map(|e| (e.name, e.pid)).collect(),
    };
    let mut doc = ports_json_doc(&ports, |name| {
        pids.iter().find(|(n, _)| *n == name).and_then(|(_, pid)| *pid)
    });

    if let Some(ctx) = brand::context() {
        doc["schemaVersion"] = serde_json::json!(2);
        doc["brandId"] = serde_json::json!(ctx.identity.brand_id);
        doc["identifier"] = serde_json::json!(ctx.actual_identifier);
        doc["instanceId"] = serde_json::json!(ctx.instance_id);
        doc["owner"] = serde_json::to_value(brand::process_identity(std::process::id())).unwrap_or(serde_json::Value::Null);
        if let Ok(reg) = SIDECAR_REGISTRY.lock() {
            for entry in reg.iter() {
                if let Some((key, _)) = PORTS_JSON_SIDECARS.iter().find(|(_, name)| *name == entry.name) {
                    doc[*key]["identity"] = serde_json::to_value(&entry.identity).unwrap_or(serde_json::Value::Null);
                }
            }
        }
    }
    let dir = run_dir();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[ports] failed to create {}: {}", dir.display(), e);
        return;
    }
    let path = ports_json_path();
    let json = match serde_json::to_string_pretty(&doc) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[ports] failed to serialize: {}", e);
            return;
        }
    };
    if let Err(e) = write_ports_json_at(&path, &json) {
        eprintln!("[ports] failed to write {}: {}", path.display(), e);
    }
}

/// Event emitted when a sidecar lands on a port the renderer has not seen. Only
/// fires when a port actually changes, so a listener can reconnect unconditionally.
const PORTS_CHANGED_EVENT: &str = "sidecar-ports-changed";

/// Record a sidecar's port and, if it moved, tell the renderer.
///
/// The startup gate reads the ports once before first paint. The three background
/// sidecars normally settle before the window exists, but a lost bind race can move
/// one afterwards — the event is what keeps the renderer from talking to a port
/// nobody is listening on.
fn publish_sidecar_port<T: tauri::Emitter<tauri::Wry>>(emitter: &T, name: &str, port: u16) {
    let before = sidecar_ports();
    if !set_sidecar_port(name, port) {
        eprintln!("[ports] unknown sidecar name {:?} — port {} not recorded", name, port);
        return;
    }
    let after = sidecar_ports();
    if before != after {
        let _ = emitter.emit(PORTS_CHANGED_EVENT, after);
    }
}

/// `ports.json` key → sidecar binary name.
const PORTS_JSON_SIDECARS: &[(&str, &str)] = &[
    ("opencode", "opencode-server"),
    ("gateway", "channel-gateway"),
    ("knowledge", "knowledge-sidecar"),
    ("acp", "acp-client"),
];

/// Legacy registry parser retained for malformed-record and port-reaper tests.
/// Production recovery uses creation-verified process identities instead.
#[cfg(test)]
fn ports_json_listeners(doc: &serde_json::Value) -> Vec<(&'static str, u16)> {
    PORTS_JSON_SIDECARS
        .iter()
        .filter_map(|(key, name)| {
            let port = doc.get(key)?.get("port")?.as_u64()?;
            if port == 0 || port > u16::MAX as u64 {
                return None;
            }
            Some((*name, port as u16))
        })
        .collect()
}

/// Kill sidecars left behind by an instance that died without cleaning up.
///
/// `prepare_port` only ever probes the *preferred* port, so it heals an orphan on
/// 4096-4099 but is blind to one that took a dynamic port. Without this, a prod
/// instance that fell back to an ephemeral port and was then SIGKILLed would leave a
/// live `channel-gateway` (fighting the next launch over the same IM long-connection)
/// and a live `knowledge-sidecar` (a second writer on a single-writer SQLite file) —
/// exactly the harm single-instance exists to prevent, which single-instance cannot
/// see because the rival is not another *instance*, it is an orphan.
///
/// The file's mere existence is the signal: a clean exit removes it. Each kill is
/// ownership-gated by `kill_port_listeners(.., Some(name))`, which spares anything it
/// cannot prove is ours — a stranger may well have taken the recorded port since.
fn reap_orphaned_sidecars() -> Result<(), String> {
    let Some(ctx) = brand::context() else { return Ok(()) };
    let path = ports_json_path();
    let Ok(content) = std::fs::read_to_string(&path) else { return Ok(()) };
    let doc = serde_json::from_str::<serde_json::Value>(&content).map_err(|_| format!("{} is unreadable; no recorded process was touched", path.display()))?;
    // A legacy registry with no live listener has already passed preflight.
    if doc.get("schemaVersion").and_then(|v| v.as_u64()) != Some(2) { return Ok(()); }
    if doc.get("brandId").and_then(|v| v.as_str()) != Some(ctx.identity.brand_id.as_str()) {
        return Err("The runtime registry belongs to another brand; no process was touched".into());
    }
    let Some(owner) = doc.get("owner").and_then(|v| serde_json::from_value::<brand::ProcessIdentity>(v.clone()).ok()) else {
        return Err("The previous runtime has no verifiable host identity; close its processes before restarting".into());
    };
    #[cfg(target_os = "windows")]
    let owner_is_live = brand::compare_process(&owner).ok_or_else(||
        format!("Cannot verify previous host PID {}; close it before restarting. No process or data was changed", owner.pid))?;
    #[cfg(not(target_os = "windows"))]
    let owner_is_live = brand::same_process(&owner);
    if owner_is_live { return Err("Another live host owns this runtime registry".into()); }
    let mut owned = Vec::new();
    for (key, _) in PORTS_JSON_SIDECARS {
        let entry = &doc[*key];
        let expected = entry.get("identity").and_then(|v| serde_json::from_value::<brand::ProcessIdentity>(v.clone()).ok());
        let Some(expected) = expected else {
            if let Some(pid) = entry.get("pid").and_then(|v| v.as_u64()).and_then(|v| u32::try_from(v).ok()) {
                if brand::process_present(pid) != Some(false) { return Err(format!("Previous service PID {pid} has no verifiable creation identity. Close it before restarting; no process or data was changed.")); }
            }
            continue;
        };
        #[cfg(not(target_os = "windows"))]
        if brand::process_identity(expected.pid).is_none() && brand::process_present(expected.pid) != Some(false) {
            return Err(format!("Cannot verify previous service PID {}; no process or data was changed", expected.pid));
        }
        #[cfg(target_os = "windows")]
        let is_owned = brand::compare_process(&expected).ok_or_else(||
            format!("Cannot verify previous service PID {}; close it before restarting. No process or data was changed", expected.pid))?;
        #[cfg(not(target_os = "windows"))]
        let is_owned = brand::same_process(&expected);
        if is_owned { owned.push(expected); }
    }
    for expected in owned {
        if !terminate_verified_process(&expected) {
            return Err(format!("Owned residual service {} could not be stopped; no files were replaced", expected.pid));
        }
    }
    Ok(())
}

/// Old registries have no host creation identity. Do not adopt them, and do not
/// let a newer brand silently compete with a visible legacy sidecar. This only
/// detects already-running legacy processes; old binaries started later cannot
/// be constrained by this application's lease.
fn reject_active_legacy_registry(path: &std::path::Path) -> Result<(), String> {
    let Ok(content) = std::fs::read_to_string(path) else { return Ok(()) };
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(&content) else { return Ok(()) };
    if doc.get("schemaVersion").and_then(|v| v.as_u64()) == Some(2) { return Ok(()); }
    for (key, _) in PORTS_JSON_SIDECARS {
        let Some(port) = doc.get(key).and_then(|v| v.get("port")).and_then(|v| v.as_u64()).and_then(|v| u16::try_from(v).ok()) else { continue };
        let Some(pid) = doc.get(key).and_then(|v| v.get("pid")).and_then(|v| v.as_u64()).and_then(|v| u32::try_from(v).ok()) else { continue };
        if listening_pids_on_port(port).contains(&pid) {
            return Err(format!("An older application still owns a recorded service at {} (PID {}). Close or upgrade the older application before continuing; its data was not changed.", path.display(), pid));
        }
    }
    Ok(())
}

/// Test-only port-reaper fixture; production recovery uses `reap_orphaned_sidecars`
/// and creation-verified process identities. Returns the sidecars actually reclaimed.
///
/// Never kills a port nobody is listening on, and `kill` is expected to be
/// ownership-gated (`kill_port_listeners(.., Some(name))`) — the port a dead instance
/// recorded may since have been taken by an unrelated program.
#[cfg(test)]
fn reap_recorded_listeners(
    doc: &serde_json::Value,
    in_use: impl Fn(u16) -> bool,
    kill: impl Fn(&str, u16) -> usize,
) -> Vec<(&'static str, u16)> {
    let mut reaped = Vec::new();
    for (name, port) in ports_json_listeners(doc) {
        if !in_use(port) {
            continue;
        }
        if kill(name, port) > 0 {
            println!("[ports] reaped orphaned {} on port {}", name, port);
            reaped.push((name, port));
        } else {
            println!("[ports] port {} is held by something that is not an Ultrawork {} — left alone", port, name);
        }
    }
    reaped
}

/// Drop the port mirror on clean exit. Its absence is what tells the next launch
/// "the previous instance shut down properly".
///
/// Takes `PORTS_JSON_LOCK` for the same reason the writers do — and it is not
/// theoretical. A sidecar that goes healthy just as the user quits calls
/// `write_ports_json`, and without the lock this delete could land *between* that
/// writer's barrier check and its `rename(2)`, so the file would come back from the
/// dead naming ports we had just killed.
fn remove_ports_json() {
    let _guard = PORTS_JSON_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Some(ctx) = brand::context() else { return };
    let path = ports_json_path();
    if path.exists() {
        let own = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .is_some_and(|doc| doc.get("instanceId").and_then(|v| v.as_str()) == Some(ctx.instance_id.as_str()));
        if !own { return; }
        if let Err(e) = std::fs::remove_file(&path) {
            eprintln!("[ports] failed to remove {}: {}", path.display(), e);
        }
    }
}

fn is_port_in_use(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok()
}

/// HTTP health check with optional Authorization header.
fn check_health(port: u16, path: &str, auth: Option<&str>) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let auth_line = match auth {
        Some(a) => format!("Authorization: {}\r\n", a),
        None => String::new(),
    };
    let request = format!(
        "GET {} HTTP/1.0\r\nHost: 127.0.0.1:{}\r\n{}\r\n",
        path, port, auth_line
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    stream
        .set_read_timeout(Some(Duration::from_millis(500)))
        .ok();
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response.contains("200")
}

/// OS PATH-list separator (";" on Windows, ":" on Unix).
const PATH_LIST_SEP: &str = if cfg!(windows) { ";" } else { ":" };

/// Parse `lsof -t` output (one PID per line).
fn parse_lsof_pids(stdout: &str) -> Vec<u32> {
    let mut pids = Vec::new();
    for line in stdout.lines() {
        if let Ok(pid) = line.trim().parse::<u32>() {
            if pid != 0 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

/// Parse `netstat -ano -p tcp` output, keeping only *listening* rows whose
/// local address ends with `:port`.
///
/// The listening filter matters: without it a row whose local endpoint merely
/// happens to be the ephemeral port `port` (an unrelated process's *outbound*
/// connection) would be reported — and later killed.
///
/// A row counts as listening if the state reads `LISTENING` **or** the foreign
/// address is the wildcard `0.0.0.0:0`. The second test is the locale-proof
/// one: it is unclear whether every localized Windows build translates the
/// state column, but only a listening IPv4 socket has no peer. (`-p tcp` keeps
/// this to IPv4, so `[::]:0` never appears.)
fn parse_netstat_listening_pids(stdout: &str, port: u16) -> Vec<u32> {
    let needle = format!(":{}", port);
    let mut pids = Vec::new();
    for line in stdout.lines() {
        // Columns: Proto  LocalAddress  ForeignAddress  State  PID
        let cols: Vec<&str> = line.split_whitespace().collect();
        let listening =
            cols.len() >= 5 && (cols[3].eq_ignore_ascii_case("LISTENING") || cols[2] == "0.0.0.0:0");
        if listening && cols[0].eq_ignore_ascii_case("TCP") && cols[1].ends_with(&needle) {
            if let Ok(pid) = cols[4].parse::<u32>() {
                if pid != 0 && !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
    }
    pids
}

/// PIDs *listening* on `port`. Unix uses `lsof`, Windows parses `netstat -ano`.
/// Returns empty on any failure (tool missing, no match).
///
/// Deliberately LISTEN-scoped. `lsof -i :PORT` matches a socket whose **local
/// or remote** endpoint is `port`, so the old `lsof -ti :PORT` also returned
/// processes that had merely *connected to* that port, plus any process whose
/// outbound connection happened to draw `port` as its ephemeral local port.
/// Killing those is killing bystanders.
fn listening_pids_on_port(port: u16) -> Vec<u32> {
    if cfg!(target_os = "windows") {
        // `-p tcp` lists IPv4 TCP only — consistent with is_port_in_use/check_health,
        // which connect to 127.0.0.1 (IPv4); sidecars must bind IPv4 to be detected
        // either way, and this conveniently avoids parsing `[::]:port` IPv6 rows.
        let Ok(output) = sys_cmd("netstat").args(["-ano", "-p", "tcp"]).output() else {
            return Vec::new();
        };
        parse_netstat_listening_pids(&String::from_utf8_lossy(&output.stdout), port)
    } else {
        let Ok(output) = sys_cmd("lsof")
            .args(["-nP", &format!("-iTCP:{}", port), "-sTCP:LISTEN", "-t"])
            .output()
        else {
            return Vec::new();
        };
        parse_lsof_pids(&String::from_utf8_lossy(&output.stdout))
    }
}

/// True if `exe` (a bare executable file name) is the sidecar binary `name`.
///
/// Tolerates both shapes the same sidecar takes on disk:
///   - bundled app: `opencode-server`
///   - `tauri dev` : `opencode-server-aarch64-apple-darwin` (target-triple suffix)
/// and a trailing `.exe` on Windows.
/// Used only by lifecycle test fixtures, never as production ownership evidence.
#[cfg(test)]
fn exe_matches_sidecar(exe: &str, name: &str) -> bool {
    let stem = exe.strip_suffix(".exe").unwrap_or(exe);
    stem == name || stem.starts_with(&format!("{}-", name))
}

/// Image name from `tasklist /NH /FO CSV` output — the first quoted CSV field.
///
/// A no-match answers `INFO: No tasks are running which match ...` (localized,
/// and never quoted), which yields `None` — the fail-closed answer. The memory
/// column carries a comma (`"12,345 K"`), so split on the quote, not the comma.
#[cfg(test)]
fn parse_tasklist_image_name(stdout: &str) -> Option<String> {
    let first = stdout.lines().next()?.trim();
    let name = first.strip_prefix('"')?.split('"').next()?;
    (!name.is_empty()).then(|| name.to_string())
}

/// Bare executable file name from a `/proc/<pid>/exe` link target.
///
/// The kernel appends `" (deleted)"` once the on-disk file is replaced or
/// removed — precisely what an app update or a `tauri dev` rebuild does to a
/// sidecar that is still running and still holding its port. Strip it, or we
/// fail to recognise our own process at the very moment we need to reclaim
/// its port. (`exe_matches_sidecar` cannot rescue the bare-name shape: the
/// suffix starts with a space, not the `-` a target-triple would bring.)
#[cfg(test)]
fn exe_name_from_proc_link(link: &str) -> Option<String> {
    let path = link.strip_suffix(" (deleted)").unwrap_or(link);
    let name = std::path::Path::new(path).file_name()?.to_string_lossy().into_owned();
    (!name.is_empty()).then_some(name)
}

/// Bare executable file name of `pid`, if resolvable.
///
/// Three platforms, three sources — none of them interchangeable:
///   - Windows: `tasklist` CSV, first column is the image name.
///   - Linux:   `/proc/<pid>/exe`. **Not** `ps -o comm=`, which truncates to 15
///              chars (`TASK_COMM_LEN`) and would mangle `knowledge-sidecar`
///              (17) — we would then fail to recognise our own stale sidecar
///              and never reclaim its port.
///   - macOS:   `ps -o comm=` prints the full executable path (untruncated);
///              there is no `/proc`.
///
/// Unresolvable (dead pid, other user's process) answers `None` — callers must
/// treat that as "not ours".
#[cfg(test)]
fn process_exe_name(pid: u32) -> Option<String> {
    if cfg!(target_os = "windows") {
        let output = sys_cmd("tasklist")
            .args(["/FI", &format!("PID eq {}", pid), "/NH", "/FO", "CSV"])
            .output()
            .ok()?;
        parse_tasklist_image_name(&String::from_utf8_lossy(&output.stdout))
    } else if cfg!(target_os = "linux") {
        let link = std::fs::read_link(format!("/proc/{}/exe", pid)).ok()?;
        exe_name_from_proc_link(&link.to_string_lossy())
    } else {
        let output = sys_cmd("ps").args(["-o", "comm=", "-p", &pid.to_string()]).output().ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        let path = text.trim();
        (!path.is_empty()).then(|| path.rsplit('/').next().unwrap_or(path).to_string())
    }
}

/// True only when `pid` is provably one of *our* sidecar processes. Unresolvable
/// PIDs answer `false` — we would rather leak a port than kill a stranger.
#[cfg(test)]
fn process_is_sidecar(pid: u32, name: &str) -> bool {
    process_exe_name(pid).is_some_and(|exe| exe_matches_sidecar(&exe, name))
}

/// Terminate a process by PID using the platform-native killer
/// (`taskkill /F` on Windows, `kill` on Unix).
#[cfg(any(not(target_os = "windows"), test))]
fn kill_pid(pid: u32) {
    if cfg!(target_os = "windows") {
        sys_cmd("taskkill").args(["/F", "/PID", &pid.to_string()]).output().ok();
    } else {
        sys_cmd("kill").arg(pid.to_string()).output().ok();
    }
}

#[cfg(target_os = "windows")]
fn terminate_verified_process(expected: &brand::ProcessIdentity) -> bool {
    brand::terminate_windows_process(expected)
}

#[cfg(not(target_os = "windows"))]
fn terminate_verified_process(expected: &brand::ProcessIdentity) -> bool {
    if !brand::same_process(expected) { return true; }
    kill_pid(expected.pid);
    let deadline = std::time::Instant::now() + Duration::from_millis(400);
    while brand::same_process(expected) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    if brand::same_process(expected) {
        sys_cmd("kill").args(["-KILL", &expected.pid.to_string()]).output().ok();
    }
    !brand::same_process(expected)
}

/// Kill the process(es) *listening* on `port`, returning how many were killed.
///
/// `owner`:
///   - `Some(name)` — kill only if the listener is provably the sidecar `name`.
///     A process we cannot attribute is left alone: it belongs to the user, not
///     to us, and reclaiming a port is never worth killing a bystander.
///   - `None` — ownership was already established by other means (the listener
///     answered *our* health endpoint), so skip the exe-name probe.
#[cfg(test)]
fn kill_port_listeners(port: u16, owner: Option<&str>) -> usize {
    let mut killed = 0;
    for pid in listening_pids_on_port(port) {
        if let Some(name) = owner {
            if !process_is_sidecar(pid, name) {
                // Second `process_exe_name` call, only on the rare decline path.
                println!(
                    "Port {} is held by pid {} ({}), which is not an Ultrawork {} — leaving it alone",
                    port,
                    pid,
                    process_exe_name(pid).unwrap_or_else(|| "unknown".into()),
                    name
                );
                continue;
            }
        }
        println!("Killing stale process {} on port {}", pid, port);
        kill_pid(pid);
        killed += 1;
    }
    if killed > 0 {
        std::thread::sleep(Duration::from_millis(200));
    }
    killed
}

/// Read a process's parent PID via `ps` (Unix). Orphan detection is a Unix
/// concept (launchd reparenting), so this returns None on Windows.
#[cfg(test)]
fn process_ppid(pid: u32) -> Option<u32> {
    if cfg!(target_os = "windows") {
        return None;
    }
    let output = sys_cmd("ps")
        .args(["-o", "ppid=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout).trim().parse::<u32>().ok()
}

/// True if a process *listening* on `port` has been reparented to launchd
/// (ppid == 1) — i.e. it is an orphan left behind by a previous Ultrawork
/// instance that died without running `shutdown_sidecars` (crash / SIGKILL /
/// force-quit). Such a process is healthy but stale: reusing it would silently
/// bind us to a leftover (possibly old-version) sidecar. We detect it here so
/// `prepare_port` can reclaim the port instead of reusing it.
///
/// Windows has no launchd-style reparenting, so there is nothing to detect —
/// a healthy listener is always treated as a live owner there.
#[cfg(test)]
fn port_listener_orphaned(port: u16) -> bool {
    if cfg!(target_os = "windows") {
        return false;
    }
    listening_pids_on_port(port).into_iter().any(|pid| process_ppid(pid) == Some(1))
}

/// Kill all registered sidecar processes on app exit.
/// Stop original child handles first, retry only creation-verified survivors,
/// and retain the registry until every owned child has a confirmed exit.
fn shutdown_sidecars() {
    if !brand::owns_data() {
        SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
        signal_boot_ports_ready();
        return;
    }
    println!("[shutdown] Cleaning up sidecar processes...");

    // Raise the barrier and drain the registry as one step, under `SPAWN_LOCK`.
    //
    // The barrier alone is not enough. Both exit paths destroy the process as soon as
    // this function returns (the signal handler calls `std::process::exit`;
    // `RunEvent::Exit` returns into tao), so nothing ever waits for the boot threads:
    // a spawner caught mid-`spawn_sidecar` would be killed still owing us a `kill_pid`,
    // and its child — in neither the registry nor the about-to-be-deleted `ports.json`
    // — would outlive the app with nothing able to find it again. Taking the lock means
    // any spawner is either finished (so its child is in the drained set) or has not
    // started (so it sees the barrier and refuses).
    //
    // Also releases the renderer's startup gate: quitting mid-boot must not leave
    // `get_sidecar_ports` parked.
    let entries = {
        let _spawn = spawn_guard();
        SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
        scheduling_control::clear();
        match SIDECAR_REGISTRY.lock() {
            Ok(mut reg) => std::mem::take(&mut *reg),
            Err(poisoned) => std::mem::take(&mut *poisoned.into_inner()),
        }
    };
    signal_boot_ports_ready();

    // Pending office-CLI children (lark `config init`, dws `auth login`) are
    // not in the sidecar registry — kill them here so they can't survive app
    // quit and race a next-launch flow on the same CLI config/token store.
    // Idempotent (slots drained).
    if let Ok(mut slots) = cli_child_slots().lock() {
        for (_, mut pending) in slots.drain() {
            let _ = pending.child.kill();
            let _ = pending.child.wait();
        }
    }

    // Browser MCP ancestry is still intact before terminating its sidecar parents.
    kill_browser_mcp_processes();

    // Preserve Unix SIGTERM/flush semantics when creation identity is available.
    // An unknown OS probe uses only the original child handle, never a PID guess.
    for entry in &entries { request_sidecar_stop(entry); }

    // Grace period for processes to terminate
    std::thread::sleep(Duration::from_millis(200));

    // Retry only the original child handle or a verified creation identity.
    // Never infer ownership from a basename or port.
    for entry in &entries {
        if !sidecar_exit_confirmed(entry) {
            if let Some(expected) = &entry.identity { let _ = terminate_verified_process(expected); }
            if !sidecar_exit_confirmed(entry) {
                if let Some(child) = &entry.child { let _ = kill_spawned_handle(child); }
            }
        }
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while entries.iter().any(|entry| !sidecar_exit_confirmed(entry)) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let survivors = entries.iter().any(|entry| !sidecar_exit_confirmed(entry));
    if !survivors { remove_ports_json(); }
    else { eprintln!("[shutdown] Keeping the runtime registry for owned services whose exit is not confirmed"); }

    println!("[shutdown] Sidecar cleanup complete.");
}

/// Catch SIGINT/SIGTERM/SIGHUP and clean up sidecars before exiting. These are
/// exit paths Tauri's `RunEvent::Exit` does NOT cover (terminal Ctrl+C in dev,
/// `kill <pid>` without -9, some force-quit flows). SIGKILL is uncatchable, so
/// that crash path relies on `prepare_port`'s startup self-heal instead.
///
/// `signal-hook`'s `Signals` iterator delivers on a dedicated thread (not in an
/// async-signal context), so calling `shutdown_sidecars` here — which locks a
/// Mutex and spawns `kill` — is safe. `shutdown_sidecars` is idempotent (it
/// drains the registry), so a later `RunEvent::Exit` is a harmless no-op.
#[cfg(unix)]
fn install_signal_handlers() {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
    use signal_hook::iterator::Signals;

    std::thread::spawn(|| {
        let mut signals = match Signals::new([SIGINT, SIGTERM, SIGHUP]) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[signal] failed to install handlers: {}", e);
                return;
            }
        };
        if let Some(sig) = signals.forever().next() {
            println!("[signal] received signal {}, cleaning up sidecars", sig);
            shutdown_sidecars();
            std::process::exit(128 + sig);
        }
    });
}

/// Windows has no POSIX signals; the only catchable cleanup path is Tauri's
/// `RunEvent::Exit` (wired in `run()`). Console Ctrl+C / taskkill termination
/// falls back to `prepare_port`'s startup self-heal on the next launch.
#[cfg(not(unix))]
fn install_signal_handlers() {}

/// Prepare a port: reuse healthy process, reclaim our own stale process, or
/// confirm free. Returns Ok(true) if a healthy process is already running (skip
/// spawn), Ok(false) if port is free and ready for a new spawn.
///
/// Never kills a process it cannot attribute to Ultrawork. Ports 4096-4099 are
/// not IANA-reserved, so an occupant may well be an unrelated user program;
/// failing to start is bad, killing the user's editor/db/tunnel is worse.
fn prepare_port(
    name: &str,
    port: u16,
    _health_path: &str,
    _health_auth: Option<&str>,
) -> Result<bool, String> {
    if is_port_in_use(port) {
        Err(format!("Port {} is in use by another application; no verified ownership of the incumbent {}. The incumbent was left running.", port, name))
    } else { Ok(false) }
}

/// A spawned sidecar, as the startup loop sees it.
struct SpawnedSidecar {
    pid: u32,
    // The creation identity can already be visible when /proc still reports
    // the inherited executable image. Keep it for the post-readiness probe.
    #[cfg(any(target_os = "linux", test))]
    linux_launch_identity: Option<brand::ProcessIdentity>,
    /// Set once the process has exited. Lets us tell "died on startup" (almost
    /// always a lost bind race) from "still booting" without waiting out the
    /// 15s health timeout.
    exited: std::sync::Arc<std::sync::atomic::AtomicBool>,
    child: std::sync::Arc<Mutex<Option<tauri_plugin_shell::process::CommandChild>>>,
}

fn kill_spawned_handle(child: &Mutex<Option<tauri_plugin_shell::process::CommandChild>>) -> Result<(), String> {
    if let Some(child) = child.lock().map_err(|_| "Child handle lock is unavailable")?.take() {
        child.kill().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn sidecar_exit_confirmed(entry: &SidecarEntry) -> bool {
    entry.exited.as_ref().is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst)) || entry.pid.is_none()
}

fn request_sidecar_stop(entry: &SidecarEntry) {
    if sidecar_exit_confirmed(entry) { return; }
    #[cfg(not(target_os = "windows"))]
    if let Some(expected) = &entry.identity {
        if brand::same_process(expected) {
            println!("[shutdown] Signalling owned sidecar pid {} (port {})", expected.pid, entry.port);
            kill_pid(expected.pid);
            return;
        }
    }
    if let Some(child) = &entry.child {
        if let Err(error) = kill_spawned_handle(child) { eprintln!("[shutdown] Owned child {} could not be stopped: {error}", entry.name); }
    }
}

fn stop_spawned_child(child: &SpawnedSidecar) -> bool {
    if !child.exited.load(std::sync::atomic::Ordering::SeqCst) {
        if let Err(error) = kill_spawned_handle(&child.child) { eprintln!("[sidecar] Failed to stop owned child {}: {error}", child.pid); }
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while !child.exited.load(std::sync::atomic::Ordering::SeqCst) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    child.exited.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(test)]
mod spawned_handle_tests {
    use super::*;
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

    struct ChildCleanup(Arc<Mutex<Option<tauri_plugin_shell::process::CommandChild>>>);
    impl Drop for ChildCleanup { fn drop(&mut self) { let _ = kill_spawned_handle(&self.0); } }

    #[test]
    fn exit_confirmation_never_treats_a_missing_identity_as_death() {
        let flag = Arc::new(AtomicBool::new(false));
        let entry = SidecarEntry { name: "acp-client", port: 4099, pid: Some(123), identity: None, child: None, exited: Some(flag.clone()) };
        assert!(!sidecar_exit_confirmed(&entry));
        flag.store(true, Ordering::SeqCst);
        assert!(sidecar_exit_confirmed(&entry));
        let unknown = SidecarEntry { name: "acp-client", port: 4099, pid: Some(123), identity: None, child: None, exited: None };
        assert!(!sidecar_exit_confirmed(&unknown));
    }

    #[test]
    fn child_wait_probe() {
        let Ok(root) = std::env::var("ULTRAWORK_HANDLE_PROBE_ROOT") else { return };
        std::fs::write(PathBuf::from(root).join("ready"), "ready").unwrap();
        std::thread::sleep(Duration::from_secs(30));
    }

    fn waiting_child(label: &str) -> (PathBuf, SpawnedSidecar, ChildCleanup) {
        use tauri_plugin_shell::ShellExt;
        let root = std::env::temp_dir().join(format!("{label}-{}-{}", std::process::id(), now_millis()));
        std::fs::create_dir_all(&root).unwrap();
        let app = tauri::test::mock_builder().plugin(tauri_plugin_shell::init())
            .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let (rx, handle) = app.shell().command(std::env::current_exe().unwrap())
            .args(["--exact", "spawned_handle_tests::child_wait_probe", "--nocapture"])
            .env("ULTRAWORK_HANDLE_PROBE_ROOT", root.to_string_lossy().to_string()).spawn().unwrap();
        let pid = handle.pid();
        let exited = watch_sidecar_exit_with("acp-client", rx, SidecarLog::open_in(root.clone(), "probe"));
        let child = SpawnedSidecar { pid, linux_launch_identity: None, exited, child: Arc::new(Mutex::new(Some(handle))) };
        let cleanup = ChildCleanup(child.child.clone());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !root.join("ready").exists() && std::time::Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
        assert!(root.join("ready").exists(), "owned fixture did not start");
        (root, child, cleanup)
    }

    #[test]
    fn a_real_child_handle_is_reaped_without_any_os_identity_probe() {
        let (root, child, _cleanup) = waiting_child("uw-handle-test");
        let entry = SidecarEntry { name: "acp-client", port: 4099, pid: Some(child.pid), identity: None, child: Some(child.child.clone()), exited: Some(child.exited.clone()) };
        assert!(!sidecar_exit_confirmed(&entry));
        assert!(stop_spawned_child(&child), "the original child handle must terminate it without a PID/name fallback");
        assert!(sidecar_exit_confirmed(&entry));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn linux_ready_identity_updates_only_the_original_live_registration() {
        let (root, mut child, _cleanup) = waiting_child("uw-linux-identity-test");
        let initial = brand::ProcessIdentity {
            pid: child.pid,
            executable: PathBuf::from("/usr/bin/mywork"),
            parent_pid: Some(std::process::id()),
            started_at: "101".into(),
        };
        child.linux_launch_identity = Some(initial.clone());
        let sidecar = brand::ProcessIdentity {
            executable: PathBuf::from("/usr/bin").join(packaged_sidecar_name("acp-client")),
            ..initial
        };
        let entry = |name, handle| SidecarEntry { name, port: 4099, pid: Some(child.pid), identity: None, child: Some(handle), exited: Some(child.exited.clone()) };
        let mut registry = [
            entry("acp-client", Arc::new(Mutex::new(None))),
            entry("channel-gateway", child.child.clone()),
            entry("acp-client", child.child.clone()),
        ];
        let unrelated_birth = brand::ProcessIdentity { started_at: "102".into(), ..sidecar.clone() };
        refresh_linux_sidecar_identity(&mut registry, "acp-client", &child, |_| Some(unrelated_birth));
        assert!(registry.iter().all(|entry| entry.identity.is_none()), "a reused PID cannot adopt a newer process");

        refresh_linux_sidecar_identity(&mut registry, "acp-client", &child, |pid| {
            assert_eq!(pid, child.pid);
            Some(sidecar.clone())
        });
        assert!(registry[0].identity.is_none(), "a different handle must not be updated");
        assert!(registry[1].identity.is_none(), "a different sidecar must not be updated");
        assert_eq!(registry[2].identity, Some(sidecar));

        assert!(stop_spawned_child(&child));
        refresh_linux_sidecar_identity(&mut registry, "acp-client", &child, |_| panic!("a stopped child must not be probed"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn child_sigterm_probe() {
        #[cfg(unix)]
        if let Ok(root) = std::env::var("ULTRAWORK_SIGTERM_PROBE_ROOT") {
            use signal_hook::{consts::SIGTERM, iterator::Signals};
            let mut signals = Signals::new([SIGTERM]).unwrap();
            let root = PathBuf::from(root);
            std::fs::write(root.join("ready"), "ready").unwrap();
            if signals.forever().next().is_some() { std::fs::write(root.join("flushed"), "cleanly flushed on SIGTERM").unwrap(); }
        }
    }

    #[test]
    fn a_verified_unix_child_can_flush_before_the_handle_fallback() {
        #[cfg(unix)]
        {
            use tauri_plugin_shell::ShellExt;
            let root = std::env::temp_dir().join(format!("uw-sigterm-test-{}-{}", std::process::id(), now_millis()));
            std::fs::create_dir_all(&root).unwrap();
            let app = tauri::test::mock_builder().plugin(tauri_plugin_shell::init())
                .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
            let (rx, handle) = app.shell().command(std::env::current_exe().unwrap())
                .args(["--exact", "spawned_handle_tests::child_sigterm_probe", "--nocapture"])
                .env("ULTRAWORK_SIGTERM_PROBE_ROOT", root.to_string_lossy().to_string()).spawn().unwrap();
            let pid = handle.pid();
            let child = Arc::new(Mutex::new(Some(handle)));
            let _cleanup = ChildCleanup(child.clone());
            let exited = watch_sidecar_exit_with("acp-client", rx, SidecarLog::open_in(root.clone(), "probe"));
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !root.join("ready").exists() && std::time::Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
            assert!(root.join("ready").exists(), "SIGTERM handler did not initialize");
            let entry = SidecarEntry { name: "acp-client", port: 4099, pid: Some(pid), identity: Some(brand::process_identity(pid).expect("probe identity")), child: Some(child), exited: Some(exited) };
            request_sidecar_stop(&entry);
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !sidecar_exit_confirmed(&entry) && std::time::Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
            assert!(sidecar_exit_confirmed(&entry), "verified child must have a graceful exit");
            assert_eq!(std::fs::read_to_string(root.join("flushed")).unwrap(), "cleanly flushed on SIGTERM");
            let _ = std::fs::remove_dir_all(root);
        }
    }
}

const BUILD_ONLY_ENV_KEYS: &[&str] = &[
    "ULTRAWORK_BUILD_LOCK_TOKEN", "ULTRAWORK_BUILD_BRAND_FILE", "ULTRAWORK_BRAND_JSON",
    "ULTRAWORK_BRAND_UI_LOGO", "ULTRAWORK_BRAND_TRAY_ICON", "ULTRAWORK_BRAND_DIGEST",
    "ULTRAWORK_BUILTIN_SKILLS_SOURCE", "ULTRAWORK_BUILTIN_SKILLS_OUTPUT",
    "ULTRAWORK_BUILTIN_SKILLS_VERSION_SEED", "ULTRAWORK_BUILD_CONFIG_FILE", "ULTRAWORK_BUILD_TARGET_DIR",
    "TAURI_CONFIG", "APPLE_SIGNING_IDENTITY", "APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID", "APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_API_KEY_PATH",
];

fn runtime_parent_environment() -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    let build_target = std::env::var_os("ULTRAWORK_BUILD_TARGET_DIR");
    std::env::vars_os().filter(|(key, value)| {
        let key = key.to_string_lossy();
        !BUILD_ONLY_ENV_KEYS.contains(&key.as_ref())
            && key != scheduling_control::BOOTSTRAP_ENV
            && !(key == "CARGO_TARGET_DIR" && build_target.as_ref() == Some(value))
    }).collect()
}

fn packaged_sidecar_name_for(name: &str, namespace: &str, is_default: bool, linux: bool) -> String {
    if linux && !is_default { format!("{namespace}-{name}") } else { name.into() }
}

/// Linux package managers install externalBin in shared /usr/bin; custom brands
/// use their own binary names there. Logical roles and per-brand MCP copies stay stable.
fn packaged_sidecar_name(name: &str) -> String {
    let identity = brand::identity();
    packaged_sidecar_name_for(name, &identity.namespace, identity.is_default, cfg!(target_os = "linux"))
}

#[cfg(any(target_os = "linux", test))]
fn linux_packaged_process_identity(
    identity: brand::ProcessIdentity,
    pid: u32,
    expected_image: &str,
) -> Option<brand::ProcessIdentity> {
    (identity.pid == pid
        && identity.parent_pid == Some(std::process::id())
        && identity.executable.file_name() == Some(std::ffi::OsStr::new(expected_image)))
        .then_some(identity)
}

#[cfg(any(target_os = "linux", test))]
fn refresh_linux_sidecar_identity(
    registry: &mut [SidecarEntry],
    name: &str,
    child: &SpawnedSidecar,
    probe: impl FnOnce(u32) -> Option<brand::ProcessIdentity>,
) {
    let Some(launch) = &child.linux_launch_identity else { return };
    if launch.pid != child.pid || launch.parent_pid != Some(std::process::id()) { return; }
    let Some(entry) = registry.iter_mut().find(|entry| {
        entry.name == name && entry.pid == Some(child.pid)
            && entry.child.as_ref().is_some_and(|handle| std::sync::Arc::ptr_eq(handle, &child.child))
            && entry.exited.as_ref().is_some_and(|exited| std::sync::Arc::ptr_eq(exited, &child.exited))
    }) else { return };
    let Ok(handle) = child.child.lock() else { return };
    if handle.as_ref().is_none_or(|handle| handle.pid() != child.pid) || sidecar_exit_confirmed(entry) { return; }
    let expected_image = packaged_sidecar_name(name);
    let candidate = probe(child.pid)
        .filter(|identity| identity.started_at == launch.started_at)
        .and_then(|identity| linux_packaged_process_identity(identity, child.pid, &expected_image));
    if let Some(candidate) = candidate {
        if !sidecar_exit_confirmed(entry) {
            entry.identity = Some(candidate);
        }
    }
}

#[cfg(test)]
mod packaged_sidecar_tests {
    use super::*;

    #[test]
    fn custom_linux_packages_own_distinct_sidecar_paths() {
        for role in ["opencode-server", "channel-gateway", "knowledge-sidecar", "acp-client"] {
            assert_eq!(packaged_sidecar_name_for(role, "ultrawork", true, true), role);
            assert_eq!(packaged_sidecar_name_for(role, "mywork", false, true), format!("mywork-{role}"));
            assert_ne!(packaged_sidecar_name_for(role, "mywork", false, true), packaged_sidecar_name_for(role, "secondwork", false, true));
            assert_eq!(packaged_sidecar_name_for(role, "mywork", false, false), role, "macOS and Windows retain their app-local names");
        }
    }

    #[test]
    fn linux_spawn_identity_requires_the_exact_exec_image_and_original_child() {
        let expected = packaged_sidecar_name_for("acp-client", "mywork", false, true);
        let pid = 100;
        let probe = |executable: &str, candidate_pid, parent_pid| brand::ProcessIdentity {
            pid: candidate_pid,
            executable: PathBuf::from(executable),
            started_at: "101".into(),
            parent_pid,
        };
        let host = Some(std::process::id());
        let packaged = format!("/usr/bin/{expected}");
        assert!(linux_packaged_process_identity(probe(&packaged, pid, host), pid, &expected).is_some());
        assert!(linux_packaged_process_identity(probe("/usr/bin/mywork", pid, host), pid, &expected).is_none(),
            "Linux can report the inherited host image before this child executes the sidecar");
        assert!(linux_packaged_process_identity(probe("/usr/bin/acp-client", pid, host), pid, &expected).is_none());
        assert!(linux_packaged_process_identity(probe(&format!("{packaged}-different"), pid, host), pid, &expected).is_none());
        assert!(linux_packaged_process_identity(probe(&packaged, pid + 1, host), pid, &expected).is_none());
        assert!(linux_packaged_process_identity(probe(&packaged, pid, None), pid, &expected).is_none());
    }
}

/// Spawn a sidecar binary using ShellExt (works with App or AppHandle).
fn spawn_sidecar<T: tauri_plugin_shell::ShellExt<tauri::Wry>>(
    shell_host: &T,
    name: &'static str,
    args: &[String],
    env_vars: &[(String, String)],
) -> Result<SpawnedSidecar, String> {
    let sidecar = shell_host
        .shell()
        .sidecar(packaged_sidecar_name(name))
        .map_err(|e| format!("Failed to create sidecar command: {}", e))?;

    let mut actual_args = args.to_vec();
    if name != "opencode-server" { actual_args.extend(brand::managed_args()?); }
    let mut cmd = sidecar.args(actual_args).env_clear().envs(runtime_parent_environment());
    for (key, value) in env_vars { cmd = cmd.env(key, value); }
    for (key, value) in brand::runtime_env()? { cmd = cmd.env(key, value); }

    let (rx, child) = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {}", name, e))?;
    let pid = child.pid();
    // Dropping CommandChild does not kill the OS process — it continues running.
    Ok(SpawnedSidecar {
        pid,
        #[cfg(any(target_os = "linux", test))]
        linux_launch_identity: if cfg!(target_os = "linux") { brand::process_identity(pid) } else { None },
        exited: watch_sidecar_exit(name, rx),
        child: std::sync::Arc::new(Mutex::new(Some(child))),
    })
}

// ── Sidecar log capture ────────────────────────────────────────────
//
// The three in-house sidecars (channel-gateway / knowledge-sidecar / acp-client)
// print their diagnostics to stdout/stderr and nowhere else, and this process is
// their only reader. Discarding that — which is what we did — meant a failure in
// any of them left no trace at all on a user's machine. Everything they print now
// lands in a per-sidecar file next to the data those sidecars already write.
// (opencode keeps its own log dir; capturing it here too is still worth it, since
// a panic or a failed boot never reaches its logger.)

/// Where the sidecars already keep their state (acp-sessions, orchestrator-runs).
/// Mirrors the JS derivation in `acp-client/src/session-store.ts` so the logs sit
/// beside the state they explain — same path on all three platforms.
fn global_data_dir() -> PathBuf { brand::paths().data_root }

fn sidecar_log_dir() -> PathBuf {
    global_data_dir().join("log").join("sidecar")
}

/// Rotate at this size, keeping one previous generation — so a sidecar costs at
/// most 2x this on disk no matter how long the app runs or how chatty it gets.
const SIDECAR_LOG_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Format epoch millis as `YYYY-MM-DDTHH:MM:SS.mmmZ`. Hand-rolled (days-from-civil,
/// Howard Hinnant's algorithm) rather than pulling a date crate in for one line of
/// output. A log whose timestamps can't be correlated with a user's report is only
/// half a log, so this is not optional detail.
fn format_utc_millis(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60,
        millis
    )
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Append-only, size-capped log file for one sidecar's output.
struct SidecarLog {
    dir: PathBuf,
    name: String,
    file: Option<std::fs::File>,
    written: u64,
    /// A full or read-only disk must never stall the child: the plugin's event
    /// channel has capacity 1 and its stdout readers block on send, so a logger
    /// that retried a failing write would back-pressure straight into the sidecar.
    /// The first error disables logging for the rest of this process instead.
    disabled: bool,
}

impl SidecarLog {
    fn open_in(dir: PathBuf, name: &str) -> Self {
        let mut log = Self {
            dir,
            name: name.to_string(),
            file: None,
            written: 0,
            disabled: false,
        };
        if std::fs::create_dir_all(&log.dir).is_err() {
            log.disabled = true;
            return log;
        }
        log.reopen();
        log
    }

    fn open(name: &str) -> Self {
        Self::open_in(sidecar_log_dir(), name)
    }

    fn path(&self) -> PathBuf {
        self.dir.join(format!("{}.log", self.name))
    }

    fn previous_path(&self) -> PathBuf {
        self.dir.join(format!("{}.1.log", self.name))
    }

    fn reopen(&mut self) {
        let path = self.path();
        self.written = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        match std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            Ok(f) => self.file = Some(f),
            Err(_) => self.disabled = true,
        }
    }

    fn rotate_if_needed(&mut self) {
        if self.written < SIDECAR_LOG_MAX_BYTES {
            return;
        }
        // Close before renaming: Windows refuses to rename a file with an open handle.
        self.file = None;
        let prev = self.previous_path();
        let _ = std::fs::remove_file(&prev);
        if std::fs::rename(self.path(), &prev).is_err() {
            // Rotation failed — drop the current file rather than let it grow
            // unbounded, which is the one outcome this cap exists to prevent.
            let _ = std::fs::remove_file(self.path());
        }
        self.reopen();
    }

    /// `stream` tags the origin: `out` / `err` from the child, `app` for our own
    /// lifecycle lines. `text` may hold several lines; each gets its own record so
    /// the file stays greppable.
    fn write(&mut self, stream: &str, text: &str) {
        if self.disabled {
            return;
        }
        self.rotate_if_needed();
        let ts = format_utc_millis(now_millis());
        let Some(file) = self.file.as_mut() else { return };
        for line in text.lines() {
            let record = format!("{} [{}] {}\n", ts, stream, line);
            if std::io::Write::write_all(file, record.as_bytes()).is_err() {
                self.disabled = true;
                self.file = None;
                return;
            }
            self.written += record.len() as u64;
        }
    }
}

/// Drain the command's event stream on a dedicated thread, flipping a flag when the
/// child exits, and mirroring everything the child prints into its log file.
///
/// The draining is not optional. The plugin's channel has capacity 1 and its
/// stdout/stderr readers `block_on(tx.send(..))`, so a receiver that is held but
/// not read would stall the child's writes — which is exactly why the previous code
/// dropped the receiver outright. A plain `std::thread` is not inside the async
/// runtime, so `blocking_recv` here is safe.
fn watch_sidecar_exit(
    name: &'static str,
    rx: tauri::async_runtime::Receiver<tauri_plugin_shell::process::CommandEvent>,
) -> std::sync::Arc<std::sync::atomic::AtomicBool> {
    watch_sidecar_exit_with(name, rx, SidecarLog::open(name))
}

/// Log sink injected so tests never touch the real home directory (ADR-051);
/// `app` is None there too, since emitting needs a live Tauri app.
fn watch_sidecar_exit_with(
    name: &'static str,
    mut rx: tauri::async_runtime::Receiver<tauri_plugin_shell::process::CommandEvent>,
    mut log: SidecarLog,
) -> std::sync::Arc<std::sync::atomic::AtomicBool> {
    use std::sync::atomic::Ordering;
    use tauri_plugin_shell::process::CommandEvent;

    let exited = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = exited.clone();
    std::thread::spawn(move || {
        log.write("app", &format!("=== {} started ===", name));
        while let Some(event) = rx.blocking_recv() {
            match event {
                CommandEvent::Terminated(payload) => {
                    println!("[sidecar] {} exited with {:?}", name, payload.code);
                    log.write(
                        "app",
                        &format!(
                            "=== {} exited (code {:?}, signal {:?}) ===",
                            name, payload.code, payload.signal
                        ),
                    );
                    flag.store(true, Ordering::SeqCst);
                    break;
                }
                CommandEvent::Error(e) => {
                    eprintln!("[sidecar] {} error: {}", name, e);
                    log.write("app", &format!("stream error: {}", e));
                }
                CommandEvent::Stdout(bytes) => log.write("out", &String::from_utf8_lossy(&bytes)),
                CommandEvent::Stderr(bytes) => log.write("err", &String::from_utf8_lossy(&bytes)),
                _ => {}
            }
        }
        // An IO/wait error can close the channel while the OS child is still
        // alive. Only Terminated is exit evidence; unknown status keeps its
        // handle/registry so a retry cannot silently lose a running writer.
        log.write("app", &format!("=== {} event stream ended; exit confirmed={} ===", name, flag.load(Ordering::SeqCst)));
    });
    exited
}

/// How many ports a sidecar may burn through before we give up. Attempt 1 uses the
/// preferred port (or the first ephemeral one if that is taken); each retry draws a
/// fresh ephemeral port.
const MAX_START_ATTEMPTS: u32 = 3;

/// Outcome of waiting for a freshly-spawned sidecar.
#[derive(Debug, PartialEq, Eq)]
enum ReadyOutcome {
    Ready,
    /// The child exited before answering. On startup this is nearly always a lost
    /// bind race, so the caller retries on a different port.
    Exited,
    Timeout,
}

/// Poll for health, bailing out early if the child dies.
fn await_sidecar_ready(
    port: u16,
    health_path: &str,
    health_auth: Option<&str>,
    exited: &std::sync::atomic::AtomicBool,
    max_wait: Duration,
) -> ReadyOutcome {
    use std::sync::atomic::Ordering;
    let poll_interval = Duration::from_millis(200);
    let start = std::time::Instant::now();
    loop {
        if check_health(port, health_path, health_auth) {
            return ReadyOutcome::Ready;
        }
        // Ordering matters: a child can bind, answer, and exit. Health is checked
        // first so a racing exit flag cannot mask a sidecar that did come up.
        if exited.load(Ordering::SeqCst) {
            return ReadyOutcome::Exited;
        }
        if start.elapsed() > max_wait {
            return ReadyOutcome::Timeout;
        }
        std::thread::sleep(poll_interval);
    }
}

/// Decide which port to try. `Reuse` means a healthy instance of ours already owns
/// it and no spawn is needed.
#[derive(Debug)]
enum PortPlan {
    Reuse(u16),
    Bind(u16),
}

/// Pick the port for attempt 1.
///
/// dev pins the preferred port and reports a conflict rather than dodging it — a
/// dev build that silently moved would break the Vite proxy in a way that looks
/// like a bug in whatever you were working on. Production steps aside instead:
/// 4096-4099 are not IANA-reserved, and the occupant is the user's program.
fn plan_port(
    name: &str,
    preferred: u16,
    health_path: &str,
    health_auth: Option<&str>,
    fixed: bool,
) -> Result<PortPlan, String> {
    match prepare_port(name, preferred, health_path, health_auth) {
        Ok(true) => Ok(PortPlan::Reuse(preferred)),
        Ok(false) => Ok(PortPlan::Bind(preferred)),
        Err(e) if fixed => Err(e),
        Err(e) => {
            println!("[ports] {} cannot use preferred port {} ({}); falling back to a dynamic port", name, preferred, e);
            Ok(PortPlan::Bind(ephemeral_port()?))
        }
    }
}

/// Retry only when the child exited *and* we are free to move. A timeout means the
/// process is alive but not answering — a new port would not help. A dev build must
/// not move at all: the Vite proxy targets a compile-time port.
fn should_retry_on_new_port(outcome: &ReadyOutcome, fixed: bool, attempt: u32) -> bool {
    *outcome == ReadyOutcome::Exited && !fixed && attempt < MAX_START_ATTEMPTS
}

/// Generic sidecar launcher with port probe, stale cleanup, health reuse, and — in
/// production — dynamic port fallback with retry.
///
/// `args_for` / `env_for` take the chosen port because a retry changes it: the port
/// has to be rebuilt into the child's argv and environment, not captured up front.
fn start_sidecar<T: tauri_plugin_shell::ShellExt<tauri::Wry> + tauri::Emitter<tauri::Wry>>(
    shell_host: &T,
    name: &'static str,
    preferred_port: u16,
    health_path: &str,
    health_auth: Option<&str>,
    args_for: &dyn Fn(u16) -> Vec<String>,
    env_for: &dyn Fn(u16) -> Vec<(String, String)>,
) -> Result<(), String> {
    let max_wait = Duration::from_secs(15);
    let fixed = fixed_ports();
    let mut last_error = String::new();
    for attempt in 1..=MAX_START_ATTEMPTS {
        // Quitting mid-boot is reachable now that startup does not block the event
        // loop. Bail before spawning anything the shutdown pass can no longer see.
        if shutting_down() {
            return Err(format!("{} not started: app is shutting down", name));
        }

        // Attempt 1 may reuse or take the preferred port; a retry always moves.
        let port = if attempt == 1 {
            match plan_port(name, preferred_port, health_path, health_auth, fixed)? {
                PortPlan::Reuse(port) => {
                    println!("{} already running on port {} (healthy), reusing", name, port);

                    // Adopting an incumbent is a registry write like any other, so it
                    // takes the same lock. `plan_port` health-checks the incumbent and
                    // can therefore run long, which is exactly when shutdown lands.
                    let _spawn = spawn_guard();
                    if shutting_down() {
                        // Nothing was adopted, so nothing is ours to kill: this process
                        // belongs to whoever started it, and we are on our way out.
                        return Err(format!("{} not started: app is shutting down", name));
                    }
                    set_sidecar_port(name, port);
                    if let Ok(mut reg) = SIDECAR_REGISTRY.lock() {
                        reg.push(SidecarEntry { name, port, pid: None, identity: None, child: None, exited: None });
                    }
                    write_ports_json();
                    return Ok(());
                }
                PortPlan::Bind(port) => port,
            }
        } else {
            ephemeral_port()?
        };

        // Spawn and register as one indivisible step. Holding `SPAWN_LOCK` across both
        // is what closes the orphan window: shutdown cannot drain the registry between
        // the fork and the push, so every child we create is either in the set shutdown
        // drains, or refused before it exists. Re-check the barrier *inside* the lock —
        // the check above is only a cheap early-out, and shutdown may have started since.
        let mut scheduler_control = if name == "acp-client" && health_auth.is_some() {
            match scheduling_control::Bootstrap::new() {
                Ok(bootstrap) => Some(bootstrap),
                Err(error) => {
                    eprintln!("[scheduler] {error}");
                    None
                }
            }
        } else { None };
        let delivery = if matches!(name, "acp-client" | "channel-gateway") && health_auth.is_some() {
            scheduling_control::delivery_control()
        } else { None };
        let control_frame = if let Some(bootstrap) = &scheduler_control {
            Some(bootstrap.line_with_delivery(delivery))
        } else if name == "channel-gateway" {
            delivery.map(|token| scheduling_control::control_line(None, Some(token)))
        } else { None };
        let child = {
            let _spawn = spawn_guard();
            if shutting_down() {
                return Err(format!("{} not started: app is shutting down", name));
            }
            publish_sidecar_port(shell_host, name, port);
            let mut env = env_for(port);
            if control_frame.is_some() {
                env.push((scheduling_control::BOOTSTRAP_ENV.into(), scheduling_control::BOOTSTRAP_MODE.into()));
            }
            let child = spawn_sidecar(shell_host, name, &args_for(port), &env)?;
            if let Ok(mut reg) = SIDECAR_REGISTRY.lock() {
                #[cfg(target_os = "linux")]
                let identity = child.linux_launch_identity.clone().and_then(|identity| {
                    linux_packaged_process_identity(identity, child.pid, &packaged_sidecar_name(name))
                });
                #[cfg(not(target_os = "linux"))]
                let identity = brand::process_identity(child.pid);
                reg.push(SidecarEntry { name, port, pid: Some(child.pid), identity, child: Some(child.child.clone()), exited: Some(child.exited.clone()) });
            }
            if let Some(frame) = &control_frame {
                let sent = child.child.lock().ok().and_then(|mut handle| {
                    handle.as_mut().map(|process| process.write(frame).is_ok())
                }).unwrap_or(false);
                if !sent {
                    eprintln!("[scheduler] Could not send scheduled control to the owned {name} child.");
                    scheduler_control = None;
                }
            }
            child
        };
        // Lock released. The health wait below is long, and shutdown must not be made
        // to wait it out — by now the child is registered, so shutdown owns it.

        match await_sidecar_ready(port, health_path, health_auth, &child.exited, max_wait) {
            ReadyOutcome::Ready => {
                // Shared passwords are allowed in tests; HTTP success alone is
                // therefore not ownership. The listener must be our spawned PID.
                if !listening_pids_on_port(port).contains(&child.pid) {
                    if !stop_spawned_child(&child) { write_ports_json(); return Err(format!("Cannot confirm owned {} child {} has exited; its registry was retained", name, child.pid)); }
                    if let Ok(mut reg) = SIDECAR_REGISTRY.lock() { drop_registry_entry(&mut reg, name, child.pid); }
                    last_error = format!("{} health response belongs to another process on port {}", name, port);
                    if fixed { return Err(last_error); }
                    continue;
                }
                #[cfg(target_os = "linux")]
                {
                    let _spawn = spawn_guard();
                    if !shutting_down() {
                        if let Ok(mut reg) = SIDECAR_REGISTRY.lock() {
                            refresh_linux_sidecar_identity(&mut reg, name, &child, brand::process_identity);
                        }
                    }
                }
                if let (Some(bootstrap), Some(auth)) = (scheduler_control, health_auth) {
                    let _spawn = spawn_guard();
                    if !shutting_down() {
                        if let Err(error) = scheduling_control::publish(bootstrap, auth, port, child.pid, child.exited.clone()) {
                            eprintln!("[scheduler] {error}");
                        }
                    }
                }
                println!("{} ready on port {} (pid {})", name, port, child.pid);
                write_ports_json();
                return Ok(());
            }
            outcome => {
                // Drop the dead/hung child from the registry — otherwise it leaks as a
                // zombie entry until app shutdown. Timeout also kills the process.
                if outcome == ReadyOutcome::Timeout {
                    if !stop_spawned_child(&child) { write_ports_json(); return Err(format!("Cannot confirm owned {} child {} has exited; its registry was retained", name, child.pid)); }
                }
                if let Ok(mut reg) = SIDECAR_REGISTRY.lock() {
                    drop_registry_entry(&mut reg, name, child.pid);
                }
                last_error = match outcome {
                    ReadyOutcome::Timeout => format!(
                        "{} spawned (pid {}) on port {} but did not pass health check at {} within {}s",
                        name, child.pid, port, health_path, max_wait.as_secs()
                    ),
                    _ => format!("{} exited immediately on port {} (port taken?)", name, port),
                };

                if !should_retry_on_new_port(&outcome, fixed, attempt) {
                    return Err(last_error);
                }
                println!("[ports] {}; retrying on a fresh port ({}/{})", last_error, attempt, MAX_START_ATTEMPTS);
            }
        }
    }
    Err(last_error)
}

// ── Default workspace ──────────────────────────────────────────────

/// Ensure the default workspace directory exists (~/.ultrawork/workspace/).
/// Returns the absolute path. Idempotent — safe to call every startup.
#[tauri::command]
fn ensure_default_workspace() -> Result<String, String> {
    let dir = ultrawork_dir().join("workspace");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create default workspace: {}", e))?;
    Ok(dir.to_string_lossy().to_string())
}

/// Open a file with the system default application (e.g. browser for .html, Keynote for .pptx).
/// Delegates to tauri-plugin-opener, which uses the platform-native opener
/// (macOS `open` / Windows ShellExecute / Linux xdg-open) — no shell, so no
/// cmd-metacharacter escaping concerns with agent-generated artifact names.
#[tauri::command]
fn open_file_with_system(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("File not found: {}", path));
    }
    app.opener()
        .open_path(path.clone(), None::<&str>)
        .map_err(|e| format!("Failed to open {}: {}", path, e))
}

/// Whether `url` is the app's own document — the only thing the webview is ever
/// allowed to navigate to.
///
/// Prod serves the bundle from `tauri://localhost` (macOS/Linux) or
/// `http://tauri.localhost` (Windows); dev serves it from the Vite devUrl. React
/// Router uses the History API, which is not a document navigation and so never
/// reaches this check — an SPA that is behaving has no legitimate reason to
/// navigate at all after the initial load.
/// `is_app_navigation` with `is_dev` injected.
///
/// The seam exists purely so the dev gate is testable. `tauri::is_dev()` is
/// `!cfg!(feature = "custom-protocol")`, and the feature is only ever passed by
/// `tauri build` — so under `cargo test` it is always `true`, and an assertion
/// written as `assert_eq!(is_app_navigation(u), tauri::is_dev())` compares the gate
/// to itself. It passes just as happily with the gate deleted, which is to say it
/// guards nothing: the one branch whose failure mode is "the packaged app follows
/// any localhost origin" would ship untested.
fn is_app_navigation_with(url: &tauri::Url, is_dev: bool) -> bool {
    if url.scheme() == "tauri" || url.scheme() == "about" {
        return true;
    }
    match url.host_str() {
        // Windows prod (WebView2 cannot use a custom scheme for the app origin).
        // Matched on host alone: the scheme may be http or https depending on
        // `useHttpsScheme`. `tauri.localhost` does not resolve publicly, so this
        // cannot be pointed anywhere real.
        Some("tauri.localhost") => true,
        // Vite devUrl. Gated on `is_dev` so a packaged build cannot be talked into
        // navigating to a localhost origin — e.g. a page the agent just spun up.
        Some("localhost") | Some("127.0.0.1") => is_dev,
        _ => false,
    }
}

/// Whether `url` is the app's own document — the only thing the webview is ever
/// allowed to navigate to.
///
/// Prod serves the bundle from `tauri://localhost` (macOS/Linux — webkit2gtk takes
/// the same branch as WKWebView) or `http(s)://tauri.localhost` (Windows); dev
/// serves it from the Vite devUrl. React Router uses the History API, which is not a
/// document navigation and so never reaches this check — an SPA that is behaving has
/// no legitimate reason to navigate at all after the initial load.
fn is_app_navigation(url: &tauri::Url) -> bool {
    is_app_navigation_with(url, tauri::is_dev())
}

/// Fail-closed navigation guard.
///
/// A plain `<a href>` in a Tauri WebView navigates *in place*: the whole app is
/// replaced by the page, with no back button. We route every link through
/// `openExternal` on the JS side, but that is a convention, and conventions rot —
/// the transcript renders model-authored markdown and the artifact preview renders
/// model-authored files, so one missed plain `<a>` in either is enough to black-hole
/// the app. The last word lives here instead: nothing but the app's own document may
/// navigate, and an external URL is handed to the system browser (matching the JS
/// protocol whitelist) rather than followed.
///
/// ⚠️ It does NOT cover `target="_blank"` / `window.open`, and cannot: Tauri only
/// exposes a plugin hook for wry's *navigation* handler. A new-window request takes
/// a different path — `NewWindowRequested` on Windows, `NEW_WINDOW_ACTION` on Linux
/// — which wry drops on the floor when no per-webview handler is registered, and our
/// window is built from `tauri.conf.json`, so none is. There the request simply
/// vanishes; the guard never sees it. So this backstops the *dangerous* failure
/// (in-place navigation), not the *inert* one (a swallowed `_blank`). The JS side
/// must still never emit `target="_blank"`.
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            if is_app_navigation(url) {
                return true;
            }
            // Same whitelist as `lib/external-url.ts`: these are the schemes we are
            // willing to hand to the OS handler. Everything else (`file:`, custom
            // app schemes) is dropped — model output must not be able to launch
            // arbitrary local apps.
            if matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
                let _ = webview.app_handle().opener().open_url(url.as_str(), None::<&str>);
            } else {
                eprintln!("[navigation-guard] blocked navigation to {}", url);
            }
            false
        })
        .build()
}

/// Read a file's raw bytes for in-app preview (e.g. pdf.js). Returns the bytes
/// as an IPC binary response (efficient, no base64). Uses std::fs so it can read
/// any workspace path the user opens — no plugin scope to configure, which is the
/// whole reason for preferring this over tauri-plugin-fs for arbitrary roots.
// async so Tauri runs it off the main/UI thread — a multi-MB PDF read must not
// block the webview while `std::fs::read` slurps the whole file.
#[tauri::command]
async fn read_file_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let p = std::path::Path::new(&path);
    if !p.is_file() {
        return Err(format!("File not found: {}", path));
    }
    let bytes = std::fs::read(p).map_err(|e| format!("Failed to read {}: {}", path, e))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Size of a file in bytes, for the composer's attachment cap.
///
/// Needed because the PDF/text/document attachment paths never read the file (the server
/// reads it off disk itself) — without this the per-kind byte caps would only ever apply to
/// images and pasted bytes, and an 800 MB log could be handed to the server's Read tool.
// async only so Tauri runs it off the UI thread; the work itself is sync (and unit-tested
// through the impl fn — the command wrapper adds nothing to test).
#[tauri::command]
async fn file_size(path: String) -> Result<u64, String> {
    file_size_impl(&path)
}

fn file_size_impl(path: &str) -> Result<u64, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to stat {}: {}", path, e))?;
    // A DIRECTORY must be an error, not a size. On macOS a .key/.pages/.app is a bundle —
    // a directory — and reporting its inode size (~96 bytes) let it sail through every cap,
    // sit in the composer looking attached, and only fail at send time when the copy found no
    // regular file. Refuse it at the door instead.
    if !meta.is_file() {
        return Err(format!("Not a regular file: {}", path));
    }
    Ok(meta.len())
}

/// Copy a user-attached document (docx/xlsx/zip/…) into the session's attachment folder
/// inside the workspace, returning the absolute destination path.
///
/// OpenCode cannot inline these — it has no extractor, so a real-mime file part gets
/// base64'd straight to the provider and a text/plain one throws "cannot read binary
/// file". Instead we drop the file where the agent's own tools (Office CLI connectors,
/// bash, read) can open it and hand it the path.
///
/// Destination is `<workspace>/.ultrawork/attachments/<session>/` — a DOT-directory on
/// purpose: `collect_changed_files` skips dotted entries, so the copy is not mistaken for
/// a file the agent produced (ADR-033 artifact capture).
// async: a large copy must not block the webview.
#[tauri::command]
async fn copy_attachment_into_workspace(
    workspace: String,
    session_id: String,
    src: String,
) -> Result<String, String> {
    copy_attachment_impl(&workspace, &session_id, &src)
}

fn copy_attachment_impl(workspace: &str, session_id: &str, src: &str) -> Result<String, String> {
    let src_path = std::path::Path::new(src);
    if !src_path.is_file() {
        return Err(format!("File not found: {}", src));
    }
    // session_id comes from our own code, but it lands in a path — so validate it as if it
    // did not. A blocklist was the wrong shape: on Windows, `Path::join("C:")` does not append
    // at all, it REPLACES the whole path (a prefix without a root), so `session_id = "C:"`
    // contains no `/`, no `\` and no `..` yet would relocate the file to the C: drive — out of
    // the workspace and out of the dot-directory that keeps user attachments from being
    // mistaken for agent artifacts. Allowlist the characters a session id actually uses.
    if session_id.is_empty() || !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err(format!("Invalid session id: {}", session_id));
    }
    let ws = std::path::Path::new(workspace);
    if !ws.is_dir() {
        return Err(format!("Workspace not found: {}", workspace));
    }

    let dir = ws.join(format!(".{}", OPENCODE_APP_NAME)).join("attachments").join(session_id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;

    let name = src_path
        .file_name()
        .ok_or_else(|| format!("Not a file: {}", src))?
        .to_string_lossy()
        .to_string();

    // Attaching the same file twice must not clobber the first copy (the agent may still
    // be reading it), so uniquify rather than overwrite.
    let mut dest = dir.join(&name);
    if dest.exists() {
        let stem = src_path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let ext = src_path.extension().map(|s| s.to_string_lossy().to_string());
        let mut found = false;
        for n in 1..1000 {
            let candidate = match &ext {
                Some(e) => format!("{}-{}.{}", stem, n, e),
                None => format!("{}-{}", stem, n),
            };
            dest = dir.join(candidate);
            if !dest.exists() {
                found = true;
                break;
            }
        }
        // Running out of candidates must fail loudly: falling through would copy over the
        // last candidate, which is exactly the overwrite this branch exists to prevent
        // (the agent may still be reading it).
        if !found {
            return Err(format!("Too many copies of {} already attached", name));
        }
    }

    // Copy to a temp name, then rename into place. `std::fs::copy` failing part-way (ENOSPC is
    // the realistic one) leaves the DESTINATION created and partially written — a truncated
    // .docx sitting in the workspace under the real filename, which the agent would then read
    // as if it were the user's file. Rename is atomic within a filesystem, so the final name
    // only ever appears once the bytes are all there.
    let tmp = dest.with_extension("uw-partial");
    let _ = std::fs::remove_file(&tmp);
    if let Err(e) = std::fs::copy(src_path, &tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Failed to copy {} -> {}: {}", src, dest.display(), e));
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Failed to place {}: {}", dest.display(), e));
    }
    Ok(dest.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// In-app screenshot button (discussions/039 §4 P2, ADR-056)
//
// Design split, deliberate: the platform CAPTURE bodies below are `#[cfg]`-gated
// because they call OS binaries / crates that do not exist off-target
// (screencapture / ms-screenclip / gnome-screenshot; the `png` crate is a
// Windows-only dep) — the FFI/exec exception ADR-037 itself carves out. The
// BUSINESS logic that decides *whether* to capture (the macOS permission gate,
// the Linux tool-presence check, the outcome mapping) lives in `capture_screenshot`
// as runtime `if cfg!` branches, so a local `cargo check` on macOS still compiles
// and type-checks it. Only the leaf system calls escape that.
// ---------------------------------------------------------------------------

/// macOS Screen Recording (TCC) gate. The CoreGraphics symbols only exist in that
/// framework, so this shim is compile-gated; the runtime `if cfg!(target_os="macos")`
/// in the command is what stays testable.
///
/// Probe 2 (discussions/039 §5) proved this gate is MANDATORY: an unauthorized
/// `screencapture` still exits 0 and still writes a file — of the wallpaper, with
/// the target window silently stripped. Preflighting is the ONLY reliable success
/// signal, because the exit code always lies.
#[cfg(target_os = "macos")]
mod screen_access {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    /// True iff this app already holds Screen Recording permission. Never spawns a
    /// dialog — safe to consult before every capture.
    pub fn authorized() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() }
    }
    /// Ask the system to surface the Screen Recording permission dialog. Probe 2b
    /// confirmed this DOES pop the system prompt; it returns immediately (the dialog
    /// is async) and macOS only honours the grant after an app restart, so
    /// `authorized()` keeps returning false for the rest of this run.
    pub fn request() -> bool {
        unsafe { CGRequestScreenCaptureAccess() }
    }
}

#[cfg(not(target_os = "macos"))]
mod screen_access {
    /// No TCC gate off macOS: Windows/Linux capture tools carry their own permission
    /// model (or none), so the runtime branch that consults this is a no-op there.
    pub fn authorized() -> bool {
        true
    }
    pub fn request() -> bool {
        false
    }
}

/// Directory holding transient screenshot PNGs, created on demand. A dedicated
/// subdir (not bare `temp_dir`) is what makes `discard_temp_file`'s "only delete
/// under here" guard meaningful.
fn screenshot_temp_dir() -> PathBuf {
    std::env::temp_dir().join(format!("{}-screenshots", OPENCODE_APP_NAME))
}

/// A fresh, unique PNG path under the screenshot temp dir. pid + a monotonic
/// counter, not a clock: two rapid captures must not collide and this needs no time
/// source.
fn next_screenshot_path() -> PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    screenshot_temp_dir().join(format!("shot-{}-{}.png", std::process::id(), n))
}

/// The outcome of a capture attempt. Serialized tagged so the frontend can switch on
/// `outcome` without guessing.
#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
enum CaptureOutcome {
    /// A real capture landed at `path` (a PNG the frontend reads, inlines, then asks
    /// us to discard).
    Captured { path: String },
    /// User dismissed the selector (Esc / clicked away). NOT an error.
    Cancelled,
    /// macOS only: Screen Recording permission is missing. The frontend offers to
    /// request it, then falls back to the paste path.
    NeedsPermission,
    /// Linux only: no known screenshot tool on PATH. The button degrades to "use your
    /// system shortcut, then paste".
    Unavailable,
}

/// A Linux screenshot helper we know how to drive, resolved off PATH (a pure scan —
/// no `which` subprocess). Ordered by how likely each is to be present for the
/// purpose. `import` (ImageMagick) is last: rarely installed just for screenshots.
///
/// NOT `#[cfg]`-gated: it uses only cross-platform APIs, so leaving it un-gated lets
/// the dev's macOS `cargo check` compile and type-check the real body (ADR-037). It
/// is only *called* on Linux (the runtime `if cfg!` in `screenshot_capability` and
/// the `#[cfg]` dispatch in `capture_platform`); on other targets the PATH scan
/// simply finds nothing.
fn linux_screenshot_tool() -> Option<&'static str> {
    for tool in ["gnome-screenshot", "spectacle", "grim", "import"] {
        let Some(path) = std::env::var_os("PATH") else { return None };
        if std::env::split_paths(&path).any(|dir| dir.join(tool).is_file()) {
            return Some(tool);
        }
    }
    None
}

#[derive(Serialize)]
struct ScreenshotCapability {
    /// False only on Linux with no known tool installed — the one case where the
    /// button is disabled rather than click-to-fallback. mac/Windows always have a
    /// route (screencapture / ms-screenclip ship with the OS).
    available: bool,
}

#[tauri::command]
async fn screenshot_capability() -> ScreenshotCapability {
    let available = if cfg!(target_os = "linux") {
        linux_screenshot_tool().is_some()
    } else {
        true
    };
    ScreenshotCapability { available }
}

/// macOS only: ask the system to show the Screen Recording permission dialog.
/// Returns whether preflight passed synchronously (it won't, the first time — the
/// dialog is async and the grant needs a restart), so the frontend uses this purely
/// as "the request was made".
#[tauri::command]
async fn request_screen_capture_access() -> bool {
    screen_access::request()
}

/// macOS deep link to System Settings › Privacy & Security › Screen Recording.
/// Verified against this pane on macOS 15 — Apple reorganised System Settings in
/// Ventura, so this is the form that actually lands on the right row rather than the
/// Settings root.
const MACOS_SCREEN_RECORDING_PANE: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

/// Open the Screen Recording settings pane, so a user stuck behind the TCC gate can
/// reach the switch (and the `−` button that clears a stale approval) in one click.
///
/// Deliberately a Rust command instead of the frontend's `openUrl`: the opener
/// plugin's *frontend* scope is `opener:default` → `allow-default-urls`, which allows
/// only `mailto:` / `tel:` / `http://` / `https://`. A webview-side `openUrl` of this
/// scheme is rejected outright (`Error::ForbiddenUrl`, commands.rs), and the failure
/// is invisible in any harness that shims the Tauri bridge — the capability layer is
/// exactly what a shim replaces. Widening the scope instead would hand the renderer
/// the ability to open arbitrary system panes; here the URL is a constant and the
/// command takes no arguments.
///
/// Runtime `if cfg!` rather than `#[cfg]` (ADR-037): the opener API exists on every
/// platform, so this way a local `cargo check` still type-checks the real body.
#[tauri::command]
async fn open_screen_recording_settings(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !cfg!(target_os = "macos") {
        // Never reached from the UI — the caller only exists in the macOS-only
        // `needs_permission` branch — but an explicit error beats opening a macOS URL
        // scheme on a platform where it means nothing.
        return Err("the Screen Recording pane is macOS-only".to_string());
    }
    app.opener()
        .open_url(MACOS_SCREEN_RECORDING_PANE, None::<&str>)
        .map_err(|e| format!("open settings: {}", e))
}

/// Take an interactive screenshot and return the outcome.
///
/// `hide_window` (user-toggled, default on): hide our own window before capturing so
/// it is not in the shot. Safe here — this is a runtime command with the event loop
/// long since running; the ADR-055 deadlock was about blocking the main thread
/// *before* `app.run()`, which this is not.
#[tauri::command]
async fn capture_screenshot(
    app: tauri::AppHandle,
    hide_window: bool,
) -> Result<CaptureOutcome, String> {
    use tauri::Manager;

    // Bail to the permission flow BEFORE hiding or spawning anything: an unauthorized
    // macOS capture would silently return wallpaper (probe 2), and no exit code would
    // reveal it.
    if cfg!(target_os = "macos") && !screen_access::authorized() {
        return Ok(CaptureOutcome::NeedsPermission);
    }
    // Nothing to drive on Linux → let the frontend degrade to the paste hint.
    if cfg!(target_os = "linux") && linux_screenshot_tool().is_none() {
        return Ok(CaptureOutcome::Unavailable);
    }

    let window = app.get_webview_window("main");
    let hid = hide_window && window.as_ref().map(|w| w.hide().is_ok()).unwrap_or(false);

    // The capture blocks on an interactive selector the user drives for seconds —
    // keep it off the async executor.
    let app2 = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || capture_platform(&app2, hid)).await;

    // Restore the window whatever happened — including a PANIC in the capture task.
    // This must run before we inspect `joined`: an early `?` here would leave a hidden
    // task-panicked app permanently invisible, with no way back short of a quit.
    if hid {
        if let Some(w) = &window {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }

    match joined {
        Ok(out) => out,
        Err(e) => Err(format!("capture task panicked: {}", e)),
    }
}

/// Dispatch to the compiled-in platform capture. `#[cfg]` here (not runtime `if cfg!`)
/// because each body references APIs/crates absent off-target — see the module header.
#[allow(unused_variables)]
fn capture_platform(app: &tauri::AppHandle, hidden: bool) -> Result<CaptureOutcome, String> {
    #[cfg(target_os = "macos")]
    {
        return capture_macos();
    }
    #[cfg(target_os = "windows")]
    {
        return capture_windows(app, hidden);
    }
    #[cfg(target_os = "linux")]
    {
        return capture_linux();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(CaptureOutcome::Unavailable)
    }
}

#[cfg(target_os = "macos")]
fn capture_macos() -> Result<CaptureOutcome, String> {
    std::fs::create_dir_all(screenshot_temp_dir()).map_err(|e| format!("temp dir: {}", e))?;
    let path = next_screenshot_path();
    // Unlink any leftover at this exact path FIRST. The counter resets to 0 each launch
    // and the OS reuses pids, so a crash that skipped `discard_temp_file` could leave
    // `shot-<pid>-0.png` behind — and since success is "file exists & non-empty" (the
    // exit code is untrustworthy), a subsequent CANCEL would otherwise read that stale
    // file as a fresh capture and hand the user last time's screenshot.
    let _ = std::fs::remove_file(&path);
    // -i interactive region select (system crosshair / space-to-window / Esc cancel),
    // -x silent. Writes a FILE (not the clipboard), so no clipboard plugin is needed.
    // Absolute path: a Finder-launched .app has a minimal PATH that may omit /usr/sbin.
    let status = sys_cmd("/usr/sbin/screencapture")
        .args(["-i", "-x"])
        .arg(&path)
        .status()
        .map_err(|e| format!("screencapture: {}", e))?;
    // The exit code LIES (probe 2) — 0 on a silent wallpaper capture, non-zero on
    // cancel. Ignore it entirely. Authorization was preflighted, so a non-empty file
    // is real content; cancel writes nothing.
    let _ = status;
    match std::fs::metadata(&path) {
        Ok(m) if m.len() > 0 => Ok(CaptureOutcome::Captured {
            path: path.to_string_lossy().into_owned(),
        }),
        _ => Ok(CaptureOutcome::Cancelled),
    }
}

// Un-gated (compiles on the dev's macOS box so `cargo check` type-checks it — ADR-037);
// only *called* on Linux via the `#[cfg]` dispatch in `capture_platform`, hence dead on
// other targets.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn capture_linux() -> Result<CaptureOutcome, String> {
    let Some(tool) = linux_screenshot_tool() else {
        return Ok(CaptureOutcome::Unavailable);
    };
    std::fs::create_dir_all(screenshot_temp_dir()).map_err(|e| format!("temp dir: {}", e))?;
    let path = next_screenshot_path();
    // See capture_macos: unlink first so a leftover PNG can't be misread as a fresh
    // capture on cancel (these tools write nothing on cancel).
    let _ = std::fs::remove_file(&path);
    let out = path.to_string_lossy().to_string();
    match tool {
        "gnome-screenshot" => {
            let _ = sys_cmd("gnome-screenshot").args(["-a", "-f", &out]).status();
        }
        "spectacle" => {
            let _ = sys_cmd("spectacle")
                .args(["-r", "-b", "-n", "-o", &out])
                .status();
        }
        "grim" => {
            // grim has no region UI of its own — slurp draws the selection and prints a
            // geometry string grim crops to. slurp exits non-zero on Esc.
            if let Ok(sel) = sys_cmd("slurp").output() {
                let geom = String::from_utf8_lossy(&sel.stdout).trim().to_string();
                if sel.status.success() && !geom.is_empty() {
                    let _ = sys_cmd("grim").args(["-g", &geom, &out]).status();
                }
            }
        }
        "import" => {
            let _ = sys_cmd("import").arg(&out).status();
        }
        _ => {}
    }
    // Same as macOS: trust file-exists over the exit code. Cancel leaves no file.
    match std::fs::metadata(&path) {
        Ok(m) if m.len() > 0 => Ok(CaptureOutcome::Captured { path: out }),
        _ => Ok(CaptureOutcome::Cancelled),
    }
}

#[cfg(target_os = "windows")]
fn capture_windows(app: &tauri::AppHandle, hidden: bool) -> Result<CaptureOutcome, String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;

    // Fingerprint whatever image is on the clipboard now, so a NEW snip is
    // distinguishable from one that was already there.
    let before = clipboard_image_fingerprint(app);

    // Launch the modern Snip overlay through the opener plugin's Rust API. NOT
    // `cmd /c start ms-screenclip:` — that would flash a console window even on a GUI
    // build (ADR-054) and run the URI through cmd's metacharacter parsing.
    app.opener()
        .open_url("ms-screenclip:", None::<&str>)
        .map_err(|e| format!("ms-screenclip: {}", e))?;

    // Restore our window once the overlay has grabbed its frozen snapshot. Windows'
    // ONLY cancel signal is the 60s timeout below, so leaving the window hidden until
    // the poll ends would make the app INVISIBLE for a full minute on every cancelled
    // snip — indistinguishable from a hang. ms-screenclip snapshots the screen at
    // launch, so a brief hide is enough to keep our window out of the shot; show it
    // (without stealing focus from the overlay) and let the poll run with the window
    // back. (Timing/behaviour here is UNVERIFIED without a real Windows box — probe 4.)
    if hidden {
        std::thread::sleep(std::time::Duration::from_millis(400));
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
        }
    }

    // ms-screenclip writes ONLY to the clipboard — no file, no callback — so poll for
    // a changed image, bounded so a user who wanders off never hangs the button.
    // Cancel detection here is UNVERIFIED without a real Windows box (probe 4,
    // Windows 欠账 batch): a timeout is the only signal we can trust blind.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        std::thread::sleep(std::time::Duration::from_millis(250));
        if let Some((w, h, rgba)) = read_clipboard_rgba(app) {
            let fp = Some((w, h, fnv1a(&rgba)));
            if fp != before {
                return write_rgba_png(w, h, &rgba).map(|path| CaptureOutcome::Captured { path });
            }
        }
        if std::time::Instant::now() >= deadline {
            return Ok(CaptureOutcome::Cancelled);
        }
    }
}

#[cfg(target_os = "windows")]
fn read_clipboard_rgba(app: &tauri::AppHandle) -> Option<(u32, u32, Vec<u8>)> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    let img = app.clipboard().read_image().ok()?;
    Some((img.width(), img.height(), img.rgba().to_vec()))
}

#[cfg(target_os = "windows")]
fn clipboard_image_fingerprint(app: &tauri::AppHandle) -> Option<(u32, u32, u64)> {
    let (w, h, rgba) = read_clipboard_rgba(app)?;
    Some((w, h, fnv1a(&rgba)))
}

#[cfg(target_os = "windows")]
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(target_os = "windows")]
fn write_rgba_png(w: u32, h: u32, rgba: &[u8]) -> Result<String, String> {
    std::fs::create_dir_all(screenshot_temp_dir()).map_err(|e| format!("temp dir: {}", e))?;
    let path = next_screenshot_path();
    let file = std::fs::File::create(&path).map_err(|e| format!("create png: {}", e))?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut writer = enc.write_header().map_err(|e| format!("png header: {}", e))?;
    writer
        .write_image_data(rgba)
        .map_err(|e| format!("png data: {}", e))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Delete a screenshot temp file after the frontend has inlined it. Guarded to our
/// own screenshot temp dir so a stray/hostile path can never make this an
/// arbitrary-delete primitive.
#[tauri::command]
async fn discard_temp_file(path: String) -> Result<(), String> {
    discard_temp_file_impl(&path)
}

fn discard_temp_file_impl(path: &str) -> Result<(), String> {
    let p = std::path::Path::new(path);
    // Its parent must be EXACTLY our screenshot dir. next_screenshot_path builds files
    // directly under it, so a legitimate path always matches; anything else is refused.
    if p.parent() != Some(screenshot_temp_dir().as_path()) {
        return Err(format!(
            "refusing to delete outside the screenshot temp dir: {}",
            path
        ));
    }
    match std::fs::remove_file(p) {
        Ok(()) => Ok(()),
        // Already gone is success, not a failure to report.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("delete {}: {}", path, e)),
    }
}

#[derive(Serialize)]
struct ProviderTestResult {
    ok: bool,
    status: u16,
    /// Classification consumed by the frontend to pick a localized message:
    /// "ok" | "auth" | "notfound" | "network" | "http".
    message: String,
}

/// Build the model-list URL used to probe a custom provider. OpenAI-compatible
/// base URLs already include the version segment (…/v1) → `{base}/models`.
/// Anthropic base URLs may or may not include `/v1`.
fn build_provider_test_url(base_url: &str, protocol: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if protocol == "anthropic" {
        if base.ends_with("/v1") {
            format!("{}/models", base)
        } else {
            format!("{}/v1/models", base)
        }
    } else {
        format!("{}/models", base)
    }
}

/// The **only** place in this crate allowed to call `Command::new` — enforced by
/// `no_bare_command_new` below. Every child process must go through here.
///
/// A release build is a GUI-subsystem binary (`windows_subsystem = "windows"` in
/// `main.rs`) and therefore owns no console. Spawning a *console* program from it
/// without `CREATE_NO_WINDOW` makes Windows allocate a fresh console window for
/// the child, which flashes on screen for the child's lifetime and vanishes when
/// it exits. `shutdown_sidecars` alone spawns up to a dozen such children
/// (taskkill / netstat / tasklist / powershell), so quitting the app used to
/// strobe a row of console windows (discussions/037).
///
/// macOS `ps` probes use a fixed UTF-8 locale: LaunchServices often supplies no
/// locale, and BSD ps otherwise escapes Unicode executable/command paths. This
/// also keeps lstart output stable across GUI and terminal launches. Other
/// commands, including external agents, retain the caller's locale.
///
/// On Unix the console flag does not exist. On a Windows
/// *dev* build it does still apply — the child gets no console instead of inheriting
/// the parent's — but nothing observable changes, because every child here has its
/// stdio redirected, and CREATE_NO_WINDOW suppresses only the console *window*: the
/// inherited stdin/stdout/stderr handles keep working.
fn sys_cmd(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let program = program.as_ref();
    #[allow(unused_mut)]
    let mut cmd = Command::new(program); // allow-bare-command: the one sanctioned call
    if cfg!(target_os = "macos") && (program == "ps" || program == "/bin/ps") {
        cmd.env("LC_ALL", "en_US.UTF-8").env("LANG", "en_US.UTF-8");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Run a `curl` probe. Console-window suppression comes from `sys_cmd`.
fn run_curl_probe(args: &[String]) -> std::io::Result<std::process::Output> {
    let mut cmd = sys_cmd("curl");
    cmd.args(args);
    cmd.output()
}

/// Map an HTTP status to the frontend message key. status 0 = couldn't connect.
fn classify_provider_status(status: u16) -> &'static str {
    match status {
        0 => "network",
        200..=299 => "ok",
        401 | 403 => "auth",
        404 => "notfound",
        _ => "http",
    }
}

/// Best-effort connectivity + auth check for a custom model provider. Shells out
/// to `curl` (same pattern as download_node — no extra HTTP dependency, no
/// webview CORS) and hits the provider's model-list endpoint. The API key only
/// ever travels to the provider's own host. Returns the HTTP status + a class.
#[tauri::command(async)]
async fn test_provider_connection(
    base_url: String,
    api_key: String,
    protocol: String,
) -> Result<ProviderTestResult, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Base URL is empty".into());
    }
    let url = build_provider_test_url(base, &protocol);
    let key = api_key.trim();

    let mut args: Vec<String> = vec![
        "-sS".into(),
        // Follow redirects so a model-list endpoint behind a 301/302 (common for
        // gateways that normalize trailing slashes) reports the final status, not
        // a bogus "3xx → http error".
        "-L".into(),
        "-o".into(),
        if cfg!(target_os = "windows") { "nul".into() } else { "/dev/null".into() },
        "-w".into(),
        "%{http_code}".into(),
        "-m".into(),
        "15".into(),
    ];
    if !key.is_empty() {
        args.push("-H".into());
        if protocol == "anthropic" {
            args.push(format!("x-api-key: {}", key));
        } else {
            args.push(format!("Authorization: Bearer {}", key));
        }
    }
    if protocol == "anthropic" {
        args.push("-H".into());
        args.push("anthropic-version: 2023-06-01".into());
    }
    args.push(url);

    let output = run_curl_probe(&args).map_err(|e| format!("Failed to run curl: {}", e))?;

    let status: u16 = String::from_utf8_lossy(&output.stdout).trim().parse().unwrap_or(0);
    Ok(ProviderTestResult {
        ok: (200..=299).contains(&status),
        status,
        message: classify_provider_status(status).to_string(),
    })
}

/// Probe URL + JSON body for a BYOK search provider (ADR-042). A minimal real
/// search (1 result, cheapest tier) is the only meaningful auth check — neither
/// Tavily nor Aliyun IQS has a free list/ping endpoint, so one test click costs
/// one search credit (the UI says so).
/// Pure w.r.t. the base URL so tests can't be tripped by ULTRAWORK_* shell env.
fn build_search_probe_with(provider: &str, base_override: Option<String>) -> Result<(String, String), String> {
    match provider {
        "tavily" => {
            let base = base_override.unwrap_or_else(|| "https://api.tavily.com".into());
            Ok((
                format!("{}/search", base.trim_end_matches('/')),
                r#"{"query":"ping","search_depth":"basic","max_results":1}"#.into(),
            ))
        }
        "aliyun-iqs" => {
            let base = base_override.unwrap_or_else(|| "https://cloud-iqs.aliyuncs.com".into());
            Ok((
                format!("{}/search/unified", base.trim_end_matches('/')),
                // Mirror the vendor searchIqs body shape (incl. `contents`) so the
                // probe can't get a spurious 400 from a body the real search never
                // sends — a valid key must not read as broken. summary=false keeps
                // it on the free tier.
                r#"{"query":"ping","engineType":"LiteAdvanced","timeRange":"NoLimit","contents":{"summary":false,"rerankScore":true},"advancedParams":{"numResults":1}}"#.into(),
            ))
        }
        other => Err(format!("Unknown search provider: {}", other)),
    }
}

/// Env-aware wrapper: base URLs are overridable so e2e runs can point the probe
/// at a local stub, mirroring the vendor websearch tool.
fn build_search_probe(provider: &str) -> Result<(String, String), String> {
    let base = match provider {
        "tavily" => std::env::var("ULTRAWORK_TAVILY_BASE_URL").ok(),
        "aliyun-iqs" => std::env::var("ULTRAWORK_ALIYUN_IQS_BASE_URL").ok(),
        _ => None,
    };
    build_search_probe_with(provider, base)
}

/// Connectivity + auth check for a BYOK web-search provider (Tavily/Aliyun IQS).
/// Same curl-out pattern as `test_provider_connection`: no webview CORS, and the
/// key never enters the renderer's network log — it only travels to the
/// provider's own host. Returns the HTTP status + a message class.
#[tauri::command(async)]
async fn test_search_provider(provider: String, api_key: String) -> Result<ProviderTestResult, String> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err("API key is empty".into());
    }
    let (url, body) = build_search_probe(&provider)?;

    let curl_args: Vec<String> = vec![
        "-sS".into(),
        "-o".into(),
        if cfg!(target_os = "windows") { "nul".into() } else { "/dev/null".into() },
        "-w".into(),
        "%{http_code}".into(),
        "-m".into(),
        "15".into(),
        "-X".into(),
        "POST".into(),
        "-H".into(),
        "content-type: application/json".into(),
        "-H".into(),
        format!("Authorization: Bearer {}", key),
        "-d".into(),
        body,
        url,
    ];

    let output = run_curl_probe(&curl_args).map_err(|e| format!("Failed to run curl: {}", e))?;

    let status: u16 = String::from_utf8_lossy(&output.stdout).trim().parse().unwrap_or(0);
    Ok(ProviderTestResult {
        ok: (200..=299).contains(&status),
        status,
        message: classify_provider_status(status).to_string(),
    })
}

/// Reveal a file in the system file manager, highlighting it where supported.
/// Delegates to tauri-plugin-opener (macOS Finder `open -R` / Windows
/// `explorer /select,` / Linux opens the parent folder).
#[tauri::command]
fn reveal_file_in_finder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("File not found: {}", path));
    }
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| format!("Failed to reveal {}: {}", path, e))
}

/// Check whether a directory exists on disk.
#[tauri::command]
fn check_directory_exists(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

// ── Browser MCP types ──────────────────────────────────────────────

#[derive(Debug, Serialize)]
pub struct NodeInfo {
    path: String,
    version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum BrowserMode {
    Playwright,
    Devtools,
}

#[derive(Debug, Serialize)]
pub struct BrowserEnvInfo {
    /// Path to the Node.js binary (embedded or system fallback)
    node_path: String,
    /// Node.js version string (e.g. "v22.16.0")
    node_version: String,
    /// Whether this is the embedded Node.js (true) or system fallback (false)
    node_embedded: bool,
    /// Path to system Chrome, if found
    chrome_path: Option<String>,
    /// Whether Playwright MCP is installed
    playwright_installed: bool,
    /// Whether DevTools MCP is installed
    devtools_installed: bool,
    /// Current browser mode preference
    mode: BrowserMode,
    /// MCP install directory
    mcp_dir: String,
    chrome_profile: String,
}

// ── Paths ──────────────────────────────────────────────────────────

fn ultrawork_dir() -> PathBuf { brand::paths().app_root }

fn mcp_dir() -> PathBuf {
    ultrawork_dir().join("mcp")
}

fn embedded_node_dir() -> PathBuf {
    ultrawork_dir().join("node")
}

fn embedded_node_bin() -> PathBuf {
    // Windows Node ships node.exe at the dist root; Unix uses bin/node.
    if cfg!(target_os = "windows") {
        embedded_node_dir().join("node.exe")
    } else {
        embedded_node_dir().join("bin").join("node")
    }
}

fn mode_file() -> PathBuf {
    ultrawork_dir().join("browser-mode.json")
}

const PLAYWRIGHT_MCP_DIR: &str = "playwright";
const DEVTOOLS_MCP_DIR: &str = "chrome-devtools";
const PLAYWRIGHT_MCP_ENTRY: &str = "node_modules/@playwright/mcp/cli.js";
const DEVTOOLS_MCP_ENTRY: &str =
    "node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js";

// ── Node.js download (on-demand) ───────────────────────────────────

const NODE_VERSION: &str = "v22.16.0";

/// Download Node.js from nodejs.org to ~/.ultrawork/node/ on first use.
/// Idempotent — returns immediately if already downloaded.
/// Runs on async thread to avoid blocking the UI during download.
#[tauri::command(async)]
fn download_node() -> Result<NodeInfo, String> {
    let target_node = embedded_node_bin();

    // Already downloaded — just return version
    if target_node.exists() {
        return get_embedded_node_info();
    }

    let node_dir = embedded_node_dir();
    let tmp_dir = ultrawork_dir().join(".node-tmp");

    // Determine platform + arch. Windows uses a .zip with node.exe + node_modules/npm
    // at the dist root; Unix uses a .tar.gz with bin/node + lib/node_modules/npm.
    let (platform, arch) = get_platform_arch()?;
    let is_win = cfg!(target_os = "windows");
    let ext = if is_win { "zip" } else { "tar.gz" };
    let archive_name = format!("node-{}-{}-{}.{}", NODE_VERSION, platform, arch, ext);
    let url = format!("https://nodejs.org/dist/{}/{}", NODE_VERSION, archive_name);
    let extracted_dir = format!("node-{}-{}-{}", NODE_VERSION, platform, arch);

    // Clean up any previous temp
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir)
        .map_err(|e| format!("Failed to create temp dir: {}", e))?;

    // Download archive via curl (present on macOS, modern Windows 10+, and Linux runners)
    let archive_path = tmp_dir.join(&archive_name);
    let output = sys_cmd("curl")
        .args(["-fSL", "-o", &archive_path.to_string_lossy(), &url])
        .output()
        .map_err(|e| format!("Failed to run curl: {}", e))?;
    if !output.status.success() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Download failed: {}", stderr));
    }

    // Extract. bsdtar (Windows 10+ `tar.exe`) auto-detects .zip — pull the whole
    // tree and copy what we need below; Unix extracts only the needed members.
    let extract = if is_win {
        sys_cmd("tar")
            .args(["-xf", &archive_path.to_string_lossy(), "-C", &tmp_dir.to_string_lossy()])
            .output()
    } else {
        sys_cmd("tar")
            .args([
                "-xzf", &archive_path.to_string_lossy(),
                "-C", &tmp_dir.to_string_lossy(),
                &format!("{}/bin/node", extracted_dir),
                &format!("{}/bin/npm", extracted_dir),
                &format!("{}/lib/node_modules/npm", extracted_dir),
            ])
            .output()
    };
    let output = extract.map_err(|e| format!("Failed to extract: {}", e))?;
    if !output.status.success() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err("Failed to extract Node.js archive".to_string());
    }

    // Per-platform source (in the extracted tree) + target (in the embedded dir).
    let src_root = tmp_dir.join(&extracted_dir);
    let (src_node, src_npm, target_npm) = if is_win {
        (
            src_root.join("node.exe"),
            src_root.join("node_modules").join("npm"),
            node_dir.join("node_modules").join("npm"),
        )
    } else {
        (
            src_root.join("bin").join("node"),
            src_root.join("lib").join("node_modules").join("npm"),
            node_dir.join("lib").join("node_modules").join("npm"),
        )
    };

    // Create target parents (target_node parent: <dir> on win, <dir>/bin on unix).
    if let Some(p) = target_node.parent() {
        std::fs::create_dir_all(p)
            .map_err(|e| format!("Failed to create {}: {}", p.display(), e))?;
    }
    if let Some(p) = target_npm.parent() {
        std::fs::create_dir_all(p)
            .map_err(|e| format!("Failed to create {}: {}", p.display(), e))?;
    }

    // Copy node binary
    std::fs::copy(&src_node, &target_node)
        .map_err(|e| format!("Failed to copy node: {}", e))?;
    set_executable(&target_node)?;

    // Strip debug symbols (Unix; ~105MB → ~84MB). Re-sign on macOS (Apple Silicon
    // requires a valid signature). Both are no-ops / unavailable on Windows.
    if !is_win {
        let _ = sys_cmd("strip").arg(&target_node).output();
    }
    if cfg!(target_os = "macos") {
        let _ = sys_cmd("codesign")
            .args(["--remove-signature", &target_node.to_string_lossy()])
            .output();
        let _ = sys_cmd("codesign")
            .args(["-s", "-", &target_node.to_string_lossy()])
            .output();
    }

    // Copy npm package
    if src_npm.exists() {
        if target_npm.exists() {
            std::fs::remove_dir_all(&target_npm).ok();
        }
        copy_dir_recursive(&src_npm, &target_npm)?;
    }

    // Clean up temp
    let _ = std::fs::remove_dir_all(&tmp_dir);

    get_embedded_node_info()
}

fn get_platform_arch() -> Result<(&'static str, &'static str), String> {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "windows") {
        "win"
    } else {
        return Err("Unsupported platform".to_string());
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        return Err("Unsupported architecture".to_string());
    };
    Ok((platform, arch))
}

fn get_embedded_node_info() -> Result<NodeInfo, String> {
    let node = embedded_node_bin();
    if !node.exists() {
        return Err("Embedded Node.js not set up".to_string());
    }
    let output = sys_cmd(&node)
        .arg("--version")
        .output()
        .map_err(|e| format!("Failed to run node: {}", e))?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(NodeInfo {
        path: node.to_string_lossy().to_string(),
        version,
    })
}

#[cfg(unix)]
fn set_executable(path: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let perms = std::fs::Permissions::from_mode(0o755);
    std::fs::set_permissions(path, perms)
        .map_err(|e| format!("Failed to set executable: {}", e))
}

#[cfg(not(unix))]
fn set_executable(_path: &std::path::Path) -> Result<(), String> {
    Ok(())
}

fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dst)
        .map_err(|e| format!("Failed to create dir {}: {}", dst.display(), e))?;
    let entries = std::fs::read_dir(src)
        .map_err(|e| format!("Failed to read dir {}: {}", src.display(), e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Dir entry error: {}", e))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed to copy {}: {}", src_path.display(), e))?;
        }
    }
    Ok(())
}

// ── Workspace artifact scanning (mtime-based) ──────────────────────
// Surfaces files actually produced during a session — including bash/script
// side-effects the tool-call transcript never names — by walking the session
// directory for entries modified at/after a baseline timestamp. Pairs with the
// desktop artifacts panel's tool-call detection (filesystem truth, not intent).

/// Directory names skipped wholesale during artifact scanning (dotdirs are
/// already excluded by the leading-dot check, listed here only when relevant).
const SCAN_IGNORE_DIRS: &[&str] = &[
    "node_modules",
    "__pycache__",
    "venv",
    "env",
    "dist",
    "build",
    "target",
];

/// File extensions skipped (compiler/runtime scratch, never deliverables).
const SCAN_IGNORE_EXTS: &[&str] = &["pyc", "pyo", "class", "o", "lock"];

const SCAN_MAX_DEPTH: usize = 8;
/// How many matches we keep/return (newest-first). Enforced by a bounded heap
/// DURING the walk, so this also caps memory — there is no intermediate "collect
/// everything, then sort" step to blow up.
const SCAN_MAX_FILES: usize = 500;
/// Hard cap on directory entries examined, so a huge workspace (where few files
/// match the baseline, forcing a full traversal) can't make the walk run
/// unbounded. Each entry costs a `metadata()` stat; this bounds worst-case time.
///
/// Measured on this tree shape: ~80k entries walk in ~150ms (debug build), so the
/// old 50k was far more conservative than the cost warranted — and being cheap
/// there was not free, because hitting the cap silently drops whatever the walk
/// had not reached yet.
const SCAN_MAX_ENTRIES: usize = 200_000;

/// Read one entry's mtime as epoch millis.
fn entry_mtime_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as u64)
}

/// Walk `root` collecting (absolute path, mtime_ms) for files modified at/after
/// `since_ms`. Skips dotfiles/dotdirs, ignore dirs, ignore exts, symlinks.
/// Returns the newest SCAN_MAX_FILES, newest first.
///
/// Two properties the previous version claimed but did not have:
///
/// 1. **The newest match is never dropped for running out of room.** It used to
///    stop the walk after 5000 matches and only then sort, so in a busy
///    workspace the file the agent had just written could be missed entirely
///    while 500 older ones were reported. Matches now go through a bounded
///    min-heap keyed on mtime, so "the newest 500" is global over everything the
///    walk saw, and memory is capped without ever cutting the walk short.
///
/// 2. **Which files get seen does not depend on directory ordering luck.** The
///    walk is a LIFO DFS, so with a hard entry budget it could exhaust the
///    budget in unrelated subtrees before reaching the one that changed —
///    measurably: the same fresh file was found or missed purely by which
///    directory it sat in. Subdirectories are now visited newest-mtime-first,
///    and a directory's mtime bumps when an entry is created in it, so the
///    subtree the agent just wrote to is walked first.
///    (Only a heuristic for ORDER, never for pruning: editing a file in place
///    leaves its parent's mtime untouched, so no directory can be skipped on
///    this basis.)
fn collect_changed_files(root: &std::path::Path, since_ms: u64) -> Vec<(String, u64)> {
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;

    // Min-heap on mtime: the oldest kept match is always on top, so once full we
    // evict it in favour of anything newer.
    let mut best: BinaryHeap<Reverse<(u64, String)>> = BinaryHeap::new();
    let mut visited: usize = 0;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if visited >= SCAN_MAX_ENTRIES {
            break;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        // Subdirs are collected with their mtimes and pushed in one batch so the
        // newest lands on top of the stack (= popped first).
        let mut subdirs: Vec<(PathBuf, u64)> = Vec::new();

        for entry in entries.flatten() {
            visited += 1;
            if visited >= SCAN_MAX_ENTRIES {
                break;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // Hidden entries (dotfiles/dotdirs) are noise for artifacts.
            if name.starts_with('.') {
                continue;
            }
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            let path = entry.path();
            if file_type.is_dir() {
                if SCAN_IGNORE_DIRS.contains(&name.as_ref()) {
                    continue;
                }
                if depth + 1 <= SCAN_MAX_DEPTH {
                    let mtime = entry.metadata().ok().and_then(|m| entry_mtime_ms(&m)).unwrap_or(0);
                    subdirs.push((path, mtime));
                }
                continue;
            }
            // Skip symlinks and non-regular files.
            if !file_type.is_file() {
                continue;
            }
            if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                if SCAN_IGNORE_EXTS.contains(&ext.to_lowercase().as_str()) {
                    continue;
                }
            }
            let mtime_ms = match entry.metadata().ok().and_then(|m| entry_mtime_ms(&m)) {
                Some(t) => t,
                None => continue,
            };
            if mtime_ms < since_ms {
                continue;
            }
            if best.len() < SCAN_MAX_FILES {
                best.push(Reverse((mtime_ms, path.to_string_lossy().to_string())));
            } else if best.peek().map(|Reverse((oldest, _))| mtime_ms > *oldest).unwrap_or(false) {
                best.pop();
                best.push(Reverse((mtime_ms, path.to_string_lossy().to_string())));
            }
        }

        // Oldest pushed first → newest ends up on top of the LIFO stack.
        subdirs.sort_by_key(|(_, mtime)| *mtime);
        for (path, _) in subdirs {
            stack.push((path, depth + 1));
        }
    }

    let mut out: Vec<(String, u64)> =
        best.into_iter().map(|Reverse((mtime, path))| (path, mtime)).collect();
    out.sort_by(|a, b| b.1.cmp(&a.1));
    out
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ScannedFile {
    path: String,
    mtime_ms: u64,
}

/// Scan a session workspace for files created/modified at/after `since_ms`
/// (epoch millis). Returns absolute paths + mtime, newest first. Lets the
/// artifacts panel catch outputs produced by bash/script side-effects, not just
/// by write/edit tool calls. The caller filters by per-turn time windows so that
/// sessions sharing a workspace don't show each other's files (mtime alone can't
/// attribute a file to a session). An unset/invalid dir yields an empty list
/// (not an error) so the panel degrades gracefully.
/// async so Tauri runs the (potentially large) filesystem walk off the main/UI
/// thread.
#[tauri::command]
async fn scan_workspace_changes(dir: String, since_ms: u64) -> Result<Vec<ScannedFile>, String> {
    let root = std::path::Path::new(&dir);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    Ok(collect_changed_files(root, since_ms)
        .into_iter()
        .map(|(path, mtime_ms)| ScannedFile { path, mtime_ms })
        .collect())
}

// ── Node.js resolution (embedded first, system fallback) ───────────

/// Get the best available Node.js path — embedded preferred, system as fallback.
#[tauri::command]
fn get_node_path() -> Result<NodeInfo, String> {
    // 1. Try embedded
    if let Ok(info) = get_embedded_node_info() {
        return Ok(info);
    }
    // 2. Fallback to system Node.js
    detect_system_node().ok_or_else(|| "No Node.js available (embedded not set up, system not found)".to_string())
}

/// Extract the PATH captured between our sentinel markers in shell output.
/// The login shell may print rc-file banners/echoes; the sentinel isolates
/// the real `$PATH` from that noise. Returns None if markers are absent.
fn extract_sentinel(out: &str) -> Option<String> {
    let start = out.find("___UWPATH[")? + "___UWPATH[".len();
    let rest = &out[start..];
    let end = rest.find("]UWPATH___")?;
    let inner = rest[..end].trim();
    if inner.is_empty() { None } else { Some(inner.to_string()) }
}

/// Merge two PATH strings (`:`-separated), preserving order and de-duplicating.
/// Entries from `primary` win placement (login shell PATH first), then any new
/// entries from `secondary`. Empty segments are skipped.
fn merge_paths(primary: &str, secondary: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut parts: Vec<&str> = Vec::new();
    for seg in primary.split(PATH_LIST_SEP).chain(secondary.split(PATH_LIST_SEP)) {
        if seg.is_empty() {
            continue;
        }
        if seen.insert(seg) {
            parts.push(seg);
        }
    }
    parts.join(PATH_LIST_SEP)
}

/// Capture the full PATH from the user's real login shell.
///
/// GUI-launched (Finder/launchd) apps inherit a minimal PATH that does not
/// source shell rc files, so tools installed in custom bundle dirs
/// (`~/.hermes-bundle/wrapper`, `~/.qoder/bin`, …) are invisible. We run the
/// login+interactive shell, which sources `.zprofile`/`.zshrc` (where users
/// export PATH), and read its `$PATH` back. Wrapped in a sentinel to survive
/// rc-file noise; hard 5s timeout so a hanging/interactive rc can never block
/// startup (on failure `rich_path` falls back to `rich_path_base`, never worse).
#[cfg(unix)]
fn login_shell_path() -> Option<String> {
    if std::env::var("ULTRAWORK_SKIP_LOGIN_SHELL_PATH").is_ok() {
        return None;
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    // -l: login (source .zprofile), -i: interactive (source .zshrc), -c: run.
    let mut child = sys_cmd(&shell)
        .args(["-lic", "printf '___UWPATH[%s]UWPATH___' \"$PATH\""])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    let out = rx.recv_timeout(Duration::from_secs(5)).ok();
    // Best-effort: don't let a slow/hung shell linger.
    let _ = child.kill();
    let _ = child.wait();
    extract_sentinel(&out?)
}

#[cfg(not(unix))]
fn login_shell_path() -> Option<String> {
    None
}

/// Build a rich PATH for spawning sidecars / external agents.
///
/// GUI-launched apps get a minimal PATH (see [`login_shell_path`]). The
/// app-managed office-cli dir leads (pinned CLIs must beat stale user
/// installs), then the user's real login-shell PATH (covers arbitrary custom
/// install dirs), then hard-coded Node.js locations as a fallback for
/// environments where the login shell is unavailable or doesn't export those.
/// Memoized — the login shell is invoked at most once per process.
fn rich_path() -> String {
    static CACHE: OnceLock<String> = OnceLock::new();
    CACHE.get_or_init(compute_rich_path).clone()
}

/// Hard-coded portion of [`rich_path`]: common Node.js install locations plus
/// the inherited PATH. Used directly when the login shell is unavailable.
fn rich_path_base() -> String {
    let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
    let home = home.to_string_lossy();
    let current = std::env::var("PATH").unwrap_or_default();
    // Common Node install dirs. On Windows there's no login-shell PATH enrichment
    // (login_shell_path() is None), so add the standard installer / nvm-windows
    // symlink / Volta locations explicitly so `where node` finds a system Node even
    // when it isn't on the GUI-inherited PATH.
    let extras: Vec<String> = if cfg!(target_os = "windows") {
        let pf = std::env::var("ProgramFiles").unwrap_or_default();
        let pf86 = std::env::var("ProgramFiles(x86)").unwrap_or_default();
        let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let appdata = std::env::var("APPDATA").unwrap_or_default();
        [
            format!(r"{pf}\nodejs"),       // standard installer + nvm-windows active symlink
            format!(r"{pf86}\nodejs"),
            format!(r"{local}\Volta\bin"), // Volta for Windows
            format!(r"{appdata}\npm"),     // npm global bin
        ]
        .into_iter()
        .filter(|p| !p.starts_with('\\')) // drop entries whose env var was empty
        .collect()
    } else {
        vec![
            format!("{home}/.volta/bin"),
            format!("{home}/.local/bin"),
            "/opt/homebrew/bin".to_string(),
            "/usr/local/bin".to_string(),
        ]
    };
    let version_dirs = [
        format!("{home}/.nvm/versions/node"),
        format!("{home}/.local/share/fnm/node-versions"),
        format!("{home}/.fnm/node-versions"),
    ];
    let mut versioned_paths: Vec<(u32, String)> = Vec::new();
    for base in &version_dirs {
        if let Ok(entries) = std::fs::read_dir(base) {
            for entry in entries.filter_map(|e| e.ok()) {
                if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let major: u32 = name.strip_prefix('v')
                    .and_then(|v| v.split('.').next())
                    .and_then(|m| m.parse().ok())
                    .unwrap_or(0);
                let direct = format!("{base}/{name}/bin");
                let nested = format!("{base}/{name}/installation/bin");
                if std::path::Path::new(&nested).join("node").exists() {
                    versioned_paths.push((major, nested));
                } else if std::path::Path::new(&direct).join("node").exists() {
                    versioned_paths.push((major, direct));
                }
            }
        }
    }
    let fnm_default = format!("{home}/.local/share/fnm/aliases/default/bin");
    if std::path::Path::new(&fnm_default).join("node").exists() {
        versioned_paths.push((999, fnm_default));
    }
    versioned_paths.sort_by(|a, b| b.0.cmp(&a.0));

    let mut parts: Vec<String> = versioned_paths.into_iter().map(|(_, p)| p).collect();
    parts.extend(extras);
    parts.push(current);
    parts.join(PATH_LIST_SEP)
}

fn compute_rich_path() -> String {
    let base = rich_path_base();
    let merged = match login_shell_path() {
        Some(login) => merge_paths(&login, &base),
        None => base,
    };
    // App-managed office CLI installs (~/.ultrawork/office-cli/bin) go FIRST:
    // the dir only ever holds pinned, checksum-verified CLIs, and it must beat
    // any stale user install (brew / npm -g) so the agent's bash resolves the
    // same binary the connector card manages. Unconditional — a nonexistent
    // dir on PATH is harmless, and because rich_path() is memoized (and
    // sidecars inherit it at spawn), a mid-session install becomes visible
    // without an app restart.
    merge_paths(&office_cli_bin_dir().to_string_lossy(), &merged)
}

/// Detect system Node.js ≥v18 (fallback when embedded is unavailable).
fn detect_system_node() -> Option<NodeInfo> {
    let path_env = rich_path();
    // Windows `where` (may return several lines — take the first); Unix `which`.
    let which = if cfg!(target_os = "windows") { "where" } else { "/usr/bin/which" };
    let node_path = sys_cmd(which)
        .arg("node")
        .env("PATH", &path_env)
        .output()
        .ok()
        .and_then(|o| {
            let p = String::from_utf8_lossy(&o.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            if p.is_empty() { None } else { Some(p) }
        })?;
    let output = sys_cmd(&node_path).arg("--version").output().ok()?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let major: u32 = version
        .strip_prefix('v')
        .and_then(|v| v.split('.').next())
        .and_then(|m| m.parse().ok())
        .unwrap_or(0);
    if major >= 18 {
        Some(NodeInfo { path: node_path, version })
    } else {
        None
    }
}

// ── Chrome detection ───────────────────────────────────────────────

/// Detect a system Chrome/Chromium browser path for the current platform.
#[tauri::command]
fn detect_chrome() -> Option<String> {
    let candidates: &[&str] = if cfg!(target_os = "macos") {
        &[
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
    } else if cfg!(target_os = "windows") {
        // Per-user installs live under %LOCALAPPDATA%; checked first since Chrome
        // increasingly installs without admin rights.
        let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let user_chrome = format!(r"{}\Google\Chrome\Application\chrome.exe", local);
        return [
            user_chrome,
            r"C:\Program Files\Google\Chrome\Application\chrome.exe".to_string(),
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe".to_string(),
            r"C:\Program Files\Chromium\Application\chrome.exe".to_string(),
        ]
        .into_iter()
        .find(|p| !p.is_empty() && std::path::Path::new(p).exists());
    } else {
        &[
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
        ]
    };
    candidates
        .iter()
        .find(|p| std::path::Path::new(p).exists())
        .map(|p| p.to_string())
}

/// Headless-export browser for the deckcraft skill: any Chromium engine works,
/// so fall back to Microsoft Edge when Chrome is absent (every Windows machine
/// with WebView2 has Edge). Kept separate from `detect_chrome()` — the browser
/// MCP feature intentionally targets Chrome only (Playwright channel `chrome`).
///
/// SYNC OBLIGATION: every path probed here (incl. detect_chrome's list) must
/// also appear in the skill's runtime probe
/// `skills/builtin/deckcraft/scripts/find_chrome.py` — the badge this feeds
/// must never show green on a machine where that script then fails.
fn detect_export_browser() -> Option<String> {
    if let Some(chrome) = detect_chrome() {
        return Some(chrome);
    }
    let edges: Vec<&str> = if cfg!(target_os = "macos") {
        vec!["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
    } else if cfg!(target_os = "windows") {
        vec![
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        ]
    } else {
        vec!["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"]
    };
    edges
        .into_iter()
        .find(|p| std::path::Path::new(p).exists())
        .map(|p| p.to_string())
}

// ── Browser process cleanup ────────────────────────────────────────

/// Enumerate command lines without interpolating user paths into shell/WQL.
/// Namespace filtering happens in Rust, after the one process-table query.
fn browser_mcp_enum_command() -> String {
    brand::powershell_utf8("Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress")
}

fn browser_command_owned(command: &str, mcp_root: &std::path::Path, profile: &std::path::Path) -> bool {
    let normalize = |s: &str| if cfg!(target_os = "windows") { s.replace('\\', "/").to_lowercase() } else { s.to_string() };
    let text = normalize(command);
    let mcp = normalize(&mcp_root.to_string_lossy());
    let profile = normalize(&profile.to_string_lossy());
    let under_mcp = text.contains(&(mcp.trim_end_matches('/') .to_string() + "/"))
        && ["chrome-devtools-mcp", "@playwright/mcp"].iter().any(|name| text.contains(name));
    let own_profile = text.match_indices(&profile).any(|(at, _)| {
        let end = at + profile.len();
        text.get(end..).and_then(|tail| tail.chars().next()).is_none_or(|ch| ch.is_whitespace() || ch == '\'' || ch == '"')
    });
    under_mcp || own_profile
}

fn browser_process_role_owned(identity: &brand::ProcessIdentity, command: &str, mcp_root: &std::path::Path, profile: &std::path::Path) -> bool {
    let filename = identity.executable.file_name().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
    let normalized = command.replace('\\', "/");
    if matches!(filename.as_str(), "node" | "node.exe") {
        if normalized.contains(" -e ") || normalized.contains(" --eval ") || normalized.contains(" --print ") || normalized.contains(" -p ") { return false; }
        for suffix in ["playwright/node_modules/@playwright/mcp/cli.js", "chrome-devtools/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js"] {
            let entry = format!("{}/{}", mcp_root.to_string_lossy().replace('\\', "/").trim_end_matches('/'), suffix);
            if let Some(at) = normalized.find(&entry) {
                let prefix = normalized[..at].trim().trim_matches('"').trim();
                let program = prefix.trim_end_matches('"');
                let tail = &normalized[at + entry.len()..];
                let boundary = tail.chars().next().is_none_or(|ch| ch.is_whitespace() || ch == '"');
                if boundary && (program == "node" || program.ends_with("/node") || program.ends_with("/node.exe")) { return true; }
            }
        }
        return false;
    }
    if ["google chrome", "chrome", "chrome.exe", "chromium", "chromium-browser", "msedge.exe", "microsoft edge"].contains(&filename.as_str()) {
        let path = profile.to_string_lossy().replace('\\', "/");
        return browser_command_owned(command, mcp_root, profile)
            && [format!("--user-data-dir={path}"), format!("--user-data-dir=\"{path}\""), format!("--user-data-dir {path}"), format!("--user-data-dir \"{path}\"")].iter().any(|flag| normalized.contains(flag));
    }
    false
}

fn process_command_lines() -> Vec<(u32, String)> {
    if cfg!(target_os = "windows") {
        let Ok(output) = sys_cmd("powershell").args(["-NoProfile", "-NonInteractive", "-Command"]).arg(browser_mcp_enum_command()).output() else { return Vec::new() };
        let Ok(rows) = serde_json::from_slice::<Vec<serde_json::Value>>(&output.stdout) else { return Vec::new() };
        return rows.into_iter().filter_map(|v| Some((v.get("ProcessId")?.as_u64()? as u32, v.get("CommandLine")?.as_str()?.to_string()))).collect();
    }
    if cfg!(target_os = "linux") {
        return std::fs::read_dir("/proc").into_iter().flatten().filter_map(Result::ok).filter_map(|entry| {
            let pid = entry.file_name().to_string_lossy().parse::<u32>().ok()?;
            let bytes = std::fs::read(entry.path().join("cmdline")).ok()?;
            Some((pid, String::from_utf8_lossy(&bytes).replace('\0', " ")))
        }).collect();
    }
    let Ok(output) = sys_cmd("ps").args(["-axo", "pid=,command="]).output() else { return Vec::new() };
    String::from_utf8_lossy(&output.stdout).lines().filter_map(|line| {
        let text = line.trim_start();
        let split = text.find(char::is_whitespace)?;
        Some((text[..split].parse().ok()?, text[split..].trim_start().to_string()))
    }).collect()
}

/// PIDs from newline-separated stdout. Non-numeric lines (banners, warnings) drop out.
#[cfg(test)]
fn parse_pid_lines(stdout: &str) -> Vec<u32> {
    stdout
        .lines()
        .filter_map(|l| l.trim().parse::<u32>().ok())
        .filter(|p| *p != 0)
        .collect()
}

/// Force-kill `pid` *and its descendants* — unlike `kill_pid`, which spares them.
/// Used for browser-MCP servers, whose Chrome children would otherwise survive and
/// keep holding the profile lock.
fn kill_process_tree(pid: u32) {
    if cfg!(target_os = "windows") {
        sys_cmd("taskkill").args(["/F", "/T", "/PID", &pid.to_string()]).output().ok();
    } else {
        sys_cmd("kill").arg(pid.to_string()).output().ok();
    }
}

/// Kill browser MCP child processes (Chrome instances spawned by chrome-devtools-mcp
/// or Playwright). Called before disconnect to prevent "session locked" errors.
#[tauri::command]
fn kill_browser_mcp_processes() {
    if !brand::owns_data() { return; }
    let graph = brand::current_processes();
    let mut descendants = std::collections::HashSet::from([std::process::id()]);
    loop {
        let next = graph.iter().filter_map(|(pid, parent)| (parent.is_some_and(|p| descendants.contains(&p)) && !descendants.contains(pid)).then_some(*pid)).collect::<Vec<_>>();
        if next.is_empty() { break; }
        descendants.extend(next);
    }
    let root = mcp_dir();
    let profile = ultrawork_dir().join("chrome-profile");
    let mut selected = process_command_lines().into_iter()
        .filter(|(pid, _)| *pid != std::process::id() && descendants.contains(pid))
        .filter_map(|(pid, command)| {
            let identity = brand::process_identity(pid)?;
            browser_process_role_owned(&identity, &command, &root, &profile).then_some(identity)
        })
        .collect::<Vec<_>>();
    let mut parents = selected.iter().map(|p| p.pid).collect::<std::collections::HashSet<_>>();
    loop {
        let next = graph.iter().filter_map(|(pid, parent)| {
            (parent.is_some_and(|p| parents.contains(&p)) && !parents.contains(pid)).then_some(*pid)
        }).collect::<Vec<_>>();
        if next.is_empty() { break; }
        for pid in next {
            parents.insert(pid);
            if let Some(identity) = brand::process_identity(pid) { selected.push(identity); }
        }
    }
    // Descendants first. Every PID is checked again against its creation identity.
    for identity in selected.into_iter().rev() {
        if brand::same_process(&identity) { kill_process_tree(identity.pid); }
    }
}

// ── Browser mode persistence ───────────────────────────────────────

fn read_browser_mode() -> BrowserMode {
    let path = mode_file();
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<BrowserMode>(&s).ok())
        .unwrap_or(BrowserMode::Playwright)
}

#[tauri::command]
fn get_browser_mode() -> String {
    match read_browser_mode() {
        BrowserMode::Playwright => "playwright".to_string(),
        BrowserMode::Devtools => "devtools".to_string(),
    }
}

#[tauri::command]
fn set_browser_mode(mode: String) -> Result<(), String> {
    let m: BrowserMode = serde_json::from_str(&format!("\"{}\"", mode))
        .map_err(|_| format!("Invalid mode: {} (expected 'playwright' or 'devtools')", mode))?;
    let path = mode_file();
    std::fs::create_dir_all(path.parent().unwrap())
        .map_err(|e| format!("Failed to create dir: {}", e))?;
    let json = serde_json::to_string(&m).unwrap();
    std::fs::write(&path, json)
        .map_err(|e| format!("Failed to write mode: {}", e))
}

// ── MCP installation ───────────────────────────────────────────────

/// Resolve the npm-cli.js entry point for a given node binary.
/// Handles both embedded layout (sibling ../lib/node_modules/npm/)
/// and system npm (sibling npm script → follow to find cli.js).
fn resolve_npm_cli(node_path: &str) -> Result<PathBuf, String> {
    let node = std::path::Path::new(node_path);
    let mut candidates: Vec<PathBuf> = Vec::new();

    if cfg!(target_os = "windows") {
        // Windows Node (embedded or system): node.exe sits at <base>, with npm at
        // <base>/node_modules/npm/bin/npm-cli.js (no lib/ segment).
        if let Some(base) = node.parent() {
            candidates.push(base.join("node_modules/npm/bin/npm-cli.js"));
        }
    } else {
        // Embedded layout: <base>/bin/node → <base>/lib/node_modules/npm/...
        if let Some(base) = node.parent().and_then(|p| p.parent()) {
            candidates.push(base.join("lib/node_modules/npm/bin/npm-cli.js"));
        }
        // System layout: <bin_dir>/node → <bin_dir>/../lib/node_modules/npm/...
        if let Some(prefix) = node.parent().and_then(|p| p.parent()) {
            candidates.push(prefix.join("lib/node_modules/npm/bin/npm-cli.js"));
        }
    }

    candidates
        .into_iter()
        .find(|c| c.exists())
        .ok_or_else(|| "Cannot find npm-cli.js".to_string())
}

/// Run npm install in a given MCP subdirectory.
/// Uses `node npm-cli.js install ...` instead of calling npm directly,
/// which avoids broken symlink/relative-path issues.
fn npm_install_in(node_path: &str, sub_dir: &str, package: &str) -> Result<(), String> {
    let dir = mcp_dir().join(sub_dir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;

    let pkg_json = dir.join("package.json");
    if !pkg_json.exists() {
        std::fs::write(&pkg_json, r#"{"private":true}"#)
            .map_err(|e| format!("Failed to write package.json: {}", e))?;
    }

    let npm_cli = resolve_npm_cli(node_path)?;

    let node = std::path::Path::new(node_path);
    let node_bin_dir = node.parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let current_path = std::env::var("PATH").unwrap_or_default();
    let enriched_path = format!("{}{}{}", node_bin_dir, PATH_LIST_SEP, current_path);

    let output = sys_cmd(node_path)
        .args([npm_cli.to_string_lossy().as_ref(), "install", package])
        .current_dir(&dir)
        .env("PATH", &enriched_path)
        .output()
        .map_err(|e| format!("Failed to run npm: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("npm install failed: {}", stderr));
    }
    Ok(())
}

/// Install Playwright MCP (@playwright/mcp).
#[tauri::command(async)]
fn install_playwright_mcp() -> Result<String, String> {
    let node_info = get_node_path_internal()?;
    npm_install_in(&node_info.path, PLAYWRIGHT_MCP_DIR, "@playwright/mcp@latest")?;

    let entry = mcp_dir().join(PLAYWRIGHT_MCP_DIR).join(PLAYWRIGHT_MCP_ENTRY);
    if !entry.exists() {
        return Err("Installation completed but entry point not found".to_string());
    }
    Ok(entry.to_string_lossy().to_string())
}

/// Install chrome-devtools-mcp.
#[tauri::command(async)]
fn install_devtools_mcp() -> Result<String, String> {
    let node_info = get_node_path_internal()?;
    npm_install_in(&node_info.path, DEVTOOLS_MCP_DIR, "chrome-devtools-mcp@latest")?;

    let entry = mcp_dir().join(DEVTOOLS_MCP_DIR).join(DEVTOOLS_MCP_ENTRY);
    if !entry.exists() {
        return Err("Installation completed but entry point not found".to_string());
    }
    Ok(entry.to_string_lossy().to_string())
}

/// Internal helper — same as get_node_path but returns Result for Rust callers.
fn get_node_path_internal() -> Result<NodeInfo, String> {
    if let Ok(info) = get_embedded_node_info() {
        return Ok(info);
    }
    detect_system_node().ok_or_else(|| "No Node.js available".to_string())
}

// ── Environment detection (single call from frontend) ──────────────

/// Returns full browser environment info in one call.
#[tauri::command]
fn detect_browser_env() -> BrowserEnvInfo {
    let (node_path, node_version, node_embedded) =
        if let Ok(info) = get_embedded_node_info() {
            (info.path, info.version, true)
        } else if let Some(info) = detect_system_node() {
            (info.path, info.version, false)
        } else {
            (String::new(), String::new(), false)
        };

    let chrome_path = detect_chrome();
    let playwright_installed = mcp_dir()
        .join(PLAYWRIGHT_MCP_DIR)
        .join(PLAYWRIGHT_MCP_ENTRY)
        .exists();
    let devtools_installed = mcp_dir()
        .join(DEVTOOLS_MCP_DIR)
        .join(DEVTOOLS_MCP_ENTRY)
        .exists();
    let mode = read_browser_mode();

    BrowserEnvInfo {
        node_path,
        node_version,
        node_embedded,
        chrome_path,
        playwright_installed,
        devtools_installed,
        mode,
        mcp_dir: mcp_dir().to_string_lossy().to_string(),
        chrome_profile: ultrawork_dir().join("chrome-profile").to_string_lossy().to_string(),
    }
}

// ---------------------------------------------------------------------------
// MCP config persistence — read/write global opencode.json `mcp` field
// All MCP configs are stored in ~/.config/ultrawork/opencode.json (global only).
// No workspace-level opencode.json is used for MCP configuration.
// ---------------------------------------------------------------------------

fn global_config_dir() -> PathBuf { brand::paths().config_root }

fn global_opencode_json_path() -> PathBuf {
    global_config_dir().join("opencode.json")
}

#[tauri::command]
fn get_global_config_dir() -> String {
    global_config_dir().to_string_lossy().to_string()
}

// ---------------------------------------------------------------------------
// Free-trial consent (ADR-057)
//
// Records whether the user explicitly opted into the free OpenCode Zen "trial"
// default model, plus which `provider/model` values we seeded. The seeded values
// let a later revoke clear the default ONLY if the user hasn't since chosen their
// own model — the actual model/small_model live in opencode.json, written by the
// sidecar (frontend `patchGlobalConfig`); this file only remembers what WE put there.
//
// Deliberately a plain JSON file, separate from opencode.json:
//  - it must not pollute opencode's config schema, and
//  - the sidecar never touches it, so (unlike opencode.json) there is no
//    cross-process writer to race with — a plain read-modify-write is safe.
// Not sensitive, so no 0600 requirement (contrast sidecar-auth.json).
// ---------------------------------------------------------------------------

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FreeTrialConsent {
    /// True once the user explicitly enabled the free trial.
    consented: bool,
    /// The `provider/model` we seeded as `model`, or None if not seeded.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    seeded_model: Option<String>,
    /// The `provider/model` we seeded as `small_model`, or None.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    seeded_small_model: Option<String>,
}

fn free_trial_consent_path() -> PathBuf {
    global_config_dir().join("free-trial-consent.json")
}

// Path-parameterized core (testable without touching the real config dir).
fn read_free_trial_consent_at(path: &std::path::Path) -> FreeTrialConsent {
    // Missing or corrupt file → treat as "never consented" (the safe default:
    // privacy-off). A parse error must never read as "consented".
    match std::fs::read_to_string(path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => FreeTrialConsent::default(),
    }
}

fn write_free_trial_consent_at(
    path: &std::path::Path,
    consent: &FreeTrialConsent,
) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        if !dir.exists() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
        }
    }
    let mut json = serde_json::to_string_pretty(consent)
        .map_err(|e| format!("Failed to serialize free-trial consent: {}", e))?;
    json.push('\n');
    std::fs::write(path, json).map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

#[tauri::command]
fn get_free_trial_consent() -> FreeTrialConsent {
    read_free_trial_consent_at(&free_trial_consent_path())
}

/// Persist consent + the seeded model values. The frontend calls this AFTER it has
/// seeded `model`/`small_model` via `patchGlobalConfig`, passing the same values so
/// revoke can later verify they are still ours.
#[tauri::command]
fn set_free_trial_consent(
    seeded_model: Option<String>,
    seeded_small_model: Option<String>,
) -> Result<(), String> {
    write_free_trial_consent_at(
        &free_trial_consent_path(),
        &FreeTrialConsent {
            consented: true,
            seeded_model,
            seeded_small_model,
        },
    )
}

/// Reset to the privacy-off default (consented:false, no seeded values). The
/// frontend is responsible for clearing `model`/`small_model` in opencode.json
/// first — but only when they still equal the seeded values (revoke-with-protection).
#[tauri::command]
fn clear_free_trial_consent() -> Result<(), String> {
    write_free_trial_consent_at(&free_trial_consent_path(), &FreeTrialConsent::default())
}

// ---------------------------------------------------------------------------
// Sidecar credentials — random per-install password persisted to
// ~/.config/ultrawork/sidecar-auth.json with 0600 perms.
//
// Env var override: ULTRAWORK_SIDECAR_PASSWORD (used for CI/scripted tests;
// not persisted).
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct SidecarCredentials {
    username: String,
    password: String,
}

fn sidecar_credentials_path() -> PathBuf {
    global_config_dir().join("sidecar-auth.json")
}

/// Serializes the exists-then-generate sequence below.
///
/// Two callers now race on first launch — the boot coordinator (which hands the
/// password to every sidecar via env) and the renderer's `get_sidecar_credentials`.
/// Unserialized, both would find no file, both would generate a *different* random
/// password, and the one the renderer signs its requests with would not be the one
/// the sidecars accept. Under the lock the loser simply reads the winner's file.
/// (While startup was synchronous this could not happen: the file always existed
/// before the webview did.)
static SIDECAR_CREDENTIALS_LOCK: Mutex<()> = Mutex::new(());

fn load_or_create_sidecar_credentials() -> Result<SidecarCredentials, String> {
    let _guard = SIDECAR_CREDENTIALS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    // Env var escape hatch for tests / scripted access
    if let Ok(pass) = std::env::var("ULTRAWORK_SIDECAR_PASSWORD") {
        if !pass.is_empty() {
            return Ok(SidecarCredentials {
                username: std::env::var("ULTRAWORK_SIDECAR_USERNAME")
                    .unwrap_or_else(|_| "opencode".to_string()),
                password: pass,
            });
        }
    }

    let path = sidecar_credentials_path();
    if path.exists() {
        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
        let creds: SidecarCredentials = serde_json::from_str(&content)
            .map_err(|e| format!("Invalid sidecar credentials in {}: {}", path.display(), e))?;
        return Ok(creds);
    }

    // First run: generate random password
    let dir = global_config_dir();
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    }
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("getrandom failed: {}", e))?;
    let password = bytes.iter().map(|b| format!("{:02x}", b)).collect();
    let creds = SidecarCredentials {
        username: "opencode".to_string(),
        password,
    };
    let json = serde_json::to_string_pretty(&creds)
        .map_err(|e| format!("Failed to serialize credentials: {}", e))?;

    // Restrict to owner-read/write on Unix from the moment the file is created,
    // not after the fact — std::fs::write would create with the umask (often 0644)
    // and leave a microsecond window where another process can read the credential.
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("Failed to create {}: {}", path.display(), e))?;
        f.write_all(json.as_bytes())
            .map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    }
    #[cfg(not(unix))]
    {
        // Windows: rely on default ACL (user-only) inherited from %APPDATA% parent.
        std::fs::write(&path, json)
            .map_err(|e| format!("Failed to write {}: {}", path.display(), e))?;
    }

    Ok(creds)
}

/// Async for the same reason as `get_sidecar_ports`: it can contend with the boot
/// coordinator on `SIDECAR_CREDENTIALS_LOCK`, and a sync command body would do that
/// waiting on the main thread.
#[tauri::command]
async fn get_sidecar_credentials() -> Result<SidecarCredentials, String> {
    require_ready()?;
    tauri::async_runtime::spawn_blocking(load_or_create_sidecar_credentials)
        .await
        .map_err(|e| format!("credential lookup failed: {}", e))?
}

// Tauri target triple for the currently-running build. Used to construct sidecar
// binary names of the form `<base>-<target>` (no .exe suffix on non-windows).
const fn current_target_triple() -> &'static str {
    if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") { "aarch64-apple-darwin" } else { "x86_64-apple-darwin" }
    } else if cfg!(target_os = "windows") {
        "x86_64-pc-windows-msvc"
    } else if cfg!(target_arch = "aarch64") {
        "aarch64-unknown-linux-gnu"
    } else {
        "x86_64-unknown-linux-gnu"
    }
}

fn sidecar_binary_name(name: &str) -> String {
    let suffix = if cfg!(target_os = "windows") { ".exe" } else { "" };
    format!("{}-{}{}", name, current_target_triple(), suffix)
}

// Sidecars that Ultrawork copies into ~/.ultrawork/sidecars/ at startup and
// registers as MCPs in opencode.json. Anchoring the MCP command path in the
// user data dir (instead of the .app or dev tree) keeps it stable across .app
// moves, dev→DMG migration, and cross-machine config copies.
const KNOWN_SIDECAR_NAMES: &[&str] = &["knowledge-sidecar", "acp-client"];

fn user_sidecars_dir() -> PathBuf {
    ultrawork_dir().join("sidecars")
}

fn user_sidecar_path(name: &str) -> PathBuf {
    let suffix = if cfg!(target_os = "windows") { ".exe" } else { "" };
    user_sidecars_dir().join(format!("{}{}", name, suffix))
}

/// Locate the bundled source binary for a sidecar. Production sources live at
/// <App>/Contents/MacOS/<name> (Tauri strips the arch suffix when bundling);
/// development sources live at src-tauri/binaries/<name>-<target>.
fn source_sidecar_path(name: &str) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let suffix = if cfg!(target_os = "windows") { ".exe" } else { "" };
            let prod = dir.join(format!("{}{}", packaged_sidecar_name(name), suffix));
            if prod.exists() {
                return Some(prod);
            }
        }
    }
    // A release must never rely on a developer's checkout being present. Tauri
    // dev can still use its source binaries before the CLI copies them beside the host.
    if cfg!(debug_assertions) {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(sidecar_binary_name(name));
        if dev.exists() { return Some(dev); }
    }
    None
}

/// Copy each known sidecar from its bundled source into ~/.ultrawork/sidecars/.
/// Idempotent — skips when the target exists and matches the source by size +
/// mtime. Runs at app startup before any MCP command path is resolved.
fn ensure_sidecar_copies() {
    let dir = user_sidecars_dir();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[sidecar-copy] failed to create {}: {}", dir.display(), e);
        return;
    }

    for &name in KNOWN_SIDECAR_NAMES {
        let Some(source) = source_sidecar_path(name) else {
            eprintln!("[sidecar-copy] no source found for {}; skipping", name);
            continue;
        };
        let target = user_sidecar_path(name);
        let marker = dir.join(format!(".{}.source", name));

        // Idempotence: store "<size>:<mtime-nanos>" of the source on each copy
        // and skip when the source still matches.
        let source_token: Option<String> = std::fs::metadata(&source).ok().and_then(|m| {
            let mtime = m.modified().ok()?
                .duration_since(std::time::UNIX_EPOCH).ok()?
                .as_nanos();
            Some(format!("{}:{}", m.len(), mtime))
        });
        let stored = std::fs::read_to_string(&marker).ok();
        if target.exists() && source_token.is_some() && stored.as_deref() == source_token.as_deref() {
            continue;
        }

        match std::fs::copy(&source, &target) {
            Ok(bytes) => {
                println!(
                    "[sidecar-copy] {} -> {} ({:.1} MB)",
                    source.display(),
                    target.display(),
                    bytes as f64 / 1_048_576.0,
                );
                if let Some(token) = source_token {
                    let _ = std::fs::write(&marker, token);
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if let Ok(meta) = std::fs::metadata(&target) {
                        let mut perms = meta.permissions();
                        perms.set_mode(0o755);
                        let _ = std::fs::set_permissions(&target, perms);
                    }
                }
            }
            Err(e) => {
                eprintln!(
                    "[sidecar-copy] failed to copy {} -> {}: {}",
                    source.display(),
                    target.display(),
                    e,
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Built-in skills — bundled under <resource_dir>/skills/builtin (Tauri
// bundle.resources) as a single skills-builtin.zip + a `.builtin-version`
// sentinel beside it (built by scripts/pack-builtin-skills.ts from the loose
// git tree), and extracted at startup into ~/.config/ultrawork/skills/builtin
// so the OpenCode sidecar auto-discovers them ({skill,skills}/**/SKILL.md over
// the config dir). The zip deliberately does NOT contain the sentinel — the
// installer writes it into the staged tree only after a full extraction, so a
// visible sentinel always means a complete tree. vendor untouched, no
// opencode.json mutation. See skills/builtin/README.md + ADR-032/040.
// ---------------------------------------------------------------------------

/// Target dir for built-in skills. Sits *inside* the config skills dir so it is
/// scanned, but namespaced under `builtin/` so the sentinel refresh only ever
/// wipes built-ins — never user-installed skills (which live at the skills root).
fn builtin_skills_target() -> PathBuf {
    global_config_dir().join("skills").join("builtin")
}

/// Bounded DFS for the bundled built-in skills dir, identified by its
/// `.builtin-version` sentinel. Robust to Tauri's resource layout (map dest vs
/// `_up_`-mangled `..` segments). Prefers a `skills/builtin` match when several
/// exist. Returns the directory containing `.builtin-version`.
fn find_builtin_source(root: &std::path::Path, max_depth: usize) -> Option<PathBuf> {
    let mut best: Option<PathBuf> = None;
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if dir.join(".builtin-version").is_file() {
            let prefers = dir.ends_with("skills/builtin") || dir.ends_with("builtin");
            if prefers {
                return Some(dir);
            }
            best.get_or_insert(dir);
            continue;
        }
        if depth >= max_depth {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.filter_map(|e| e.ok()) {
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    stack.push((entry.path(), depth + 1));
                }
            }
        }
    }
    best
}

/// Serializes every builtin-skills install/reconcile/override mutation.
/// refresh_builtin_skills and remove_user_skill_override are `async` commands
/// (thread pool) reachable concurrently from several renderer paths; without
/// exclusion two reconciles race on the SHARED staging dirs (.builtin.staging /
/// .builtin.restore) and a rename can land a partial tree as the live builtin.
static BUILTIN_SKILLS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Idempotently copy bundled built-in skills into the config skills dir,
/// gated by a content-hash sentinel (`.builtin-version`). On an app upgrade the
/// version changes and we wipe-and-recopy `builtin/` only. Afterwards (and on
/// every call, even when up to date) same-name shadowing is reconciled — a
/// user-installed skill deterministically wins over its builtin twin (see
/// reconcile_builtin_shadowing). Non-fatal at startup: the caller ignores Err
/// (skills simply won't appear).
fn ensure_builtin_skills(app: &tauri::AppHandle) -> Result<BuiltinSkillsStatus, String> {
    let _guard = BUILTIN_SKILLS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    ensure_builtin_skills_locked(app)
}

/// Body of ensure_builtin_skills; caller must hold BUILTIN_SKILLS_LOCK.
fn ensure_builtin_skills_locked(app: &tauri::AppHandle) -> Result<BuiltinSkillsStatus, String> {
    use tauri::Manager;
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("no resource dir: {}", e))?;
    // Tauri can place a `..`-sourced resource at different depths (map form puts
    // it at the mapped destination; glob/array form mangles `..` into `_up_`
    // segments). Rather than guess, search the resource dir for the directory
    // holding our `.builtin-version` sentinel (bounded depth, cheap).
    let Some(src) = find_builtin_source(&resource_dir, 8) else {
        return Err(format!(
            "bundled source (.builtin-version) not found under {}",
            resource_dir.display()
        ));
    };
    let bundle_zip = src.join("skills-builtin.zip");
    if !bundle_zip.is_file() {
        return Err(format!(
            "bundled skills zip missing beside sentinel: {} (run scripts/pack-builtin-skills.ts)",
            bundle_zip.display()
        ));
    }
    let version = std::fs::read_to_string(src.join(".builtin-version"))
        .unwrap_or_default()
        .trim()
        .to_string();
    if version.is_empty() {
        // An empty/unreadable sentinel would make builtin_needs_refresh true on
        // EVERY call (installed "" never matches) — a full 12k-file reinstall
        // per startup/workspace-switch. Fail cleanly like a missing zip instead.
        return Err(format!(
            "bundled sentinel empty/unreadable: {}",
            src.join(".builtin-version").display()
        ));
    }
    let target = builtin_skills_target();
    // Dot-dir staging siblings: excluded from opencode's {skill,skills}/** scan
    // (no `dot` option), so a leftover from an interrupted run is never picked
    // up as duplicate skills. Cleared on every call (lock held).
    let staging = target
        .parent()
        .map(|p| p.join(".builtin.staging"))
        .unwrap_or_else(|| target.with_extension("staging"));
    clear_staging(&staging);
    if let Some(parent) = target.parent() {
        clear_staging(&parent.join(".builtin.restore"));
    }
    let sentinel = target.join(".builtin-version");
    let stored = std::fs::read_to_string(&sentinel).ok().map(|s| s.trim().to_string());
    let mut installed_now = false;
    if builtin_needs_refresh(&version, stored.as_deref(), target.exists()) {
        // Refresh: extract-to-staging then rename so an interrupted extraction
        // (quit/disk-full mid-way through 12k files) can never leave a half tree
        // with a valid sentinel; the swap removes ONLY builtin/ — siblings under
        // skills/ are user-installed.
        let t0 = std::time::Instant::now();
        let files = install_builtin_tree(&bundle_zip, &version, &target, &staging).map_err(|e| {
            format!("install failed ({} -> {}): {}", bundle_zip.display(), target.display(), e)
        })?;
        println!(
            "[builtin-skills] installed {} files -> {} (version {}) in {}ms",
            files,
            target.display(),
            version,
            t0.elapsed().as_millis()
        );
        installed_now = true;
    }
    // Shadowing runs after install: on an upgrade-while-shadowed the fresh copy
    // of a shadowed skill is pruned right back (wasted extraction, but rare +
    // correct).
    let mut status = reconcile_builtin_shadowing(&bundle_zip, &target, &global_config_dir());
    status.changed |= installed_now;
    Ok(status)
}

/// Status of the bundled built-in skills vs user-installed same-name skills.
/// `bundled` = frontmatter names shipped in the app bundle; `shadowed` = the
/// subset currently overridden by a user install (builtin disk copy pruned);
/// `changed` = this call mutated disk (install/prune/restore) — the frontend
/// follows a changed reconcile with a soft refresh so opencode's cached scan
/// matches disk truth again.
#[derive(Debug, Clone, Serialize)]
struct BuiltinSkillsStatus {
    bundled: Vec<String>,
    shadowed: Vec<String>,
    changed: bool,
}

/// Parse the skill identity from SKILL.md the way opencode's registration does
/// (gray-matter + js-yaml + fallbackSanitization + zod `{name, description}`
/// pick, vendor skill/index.ts + config/markdown.ts): returns the frontmatter
/// `name` only when the WHOLE frontmatter block looks like YAML js-yaml would
/// accept AND a real `description` value is present — opencode silently SKIPS
/// files failing either, so a None here means "opencode will not register this
/// file". Callers must never prune a builtin based on a None/mismatch (that
/// would delete the builtin with no live replacement).
///
/// The validation is a conservative line-oriented approximation. Divergence
/// policy: when unsure return None — that fails OPEN (no prune; worst case the
/// duplicate race persists). Concretely: BOM stripped; the opening `---` must
/// be at column 0 and the fence must CLOSE; tab indentation rejected (js-yaml
/// errors); every unindented line must be a clean `key: value` (space after
/// the colon required — `key:x` is not a YAML mapping), keys must not repeat
/// (js-yaml throws on duplicates), and every value must be a shape we can
/// vouch for (plain/balanced-quoted scalar, `>`/`|` block header, single-line
/// balanced flow collection, or empty for nested blocks).
fn skill_registration_name(skill_md: &std::path::Path) -> Option<String> {
    let raw_text = std::fs::read_to_string(skill_md).ok()?;
    skill_registration_name_from_str(&raw_text)
}

/// Same predicate over in-memory content (SKILL.md read out of the bundled
/// zip); `skill_registration_name` is the on-disk wrapper.
fn skill_registration_name_from_str(raw_text: &str) -> Option<String> {
    let text = raw_text.strip_prefix('\u{feff}').unwrap_or(raw_text);
    let mut lines = text.lines();
    // gray-matter requires the file to START with the fence (column 0).
    let first = lines.next()?.strip_prefix("---")?;
    if !first.trim().is_empty() {
        return None;
    }
    let mut name: Option<String> = None;
    let mut has_description = false;
    let mut seen_keys: std::collections::HashSet<String> = Default::default();
    let mut closed = false;
    for line in lines {
        if line.starts_with('\t') {
            return None; // tab indentation is a js-yaml error
        }
        if line.starts_with(' ') {
            continue; // nested mapping / block-scalar continuation
        }
        let t = line.trim_end();
        if t == "---" {
            closed = true;
            break;
        }
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let colon = t.find(':')?;
        let (key, rest) = t.split_at(colon);
        let rest = &rest[1..];
        // `key:value` without a space is a plain scalar to YAML, not a mapping
        // entry — inside a block mapping js-yaml throws and opencode skips.
        if !rest.is_empty() && !rest.starts_with(' ') {
            return None;
        }
        let key = key.trim_end();
        if key.is_empty()
            || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return None; // quoted/complex keys — can't vouch, fail open
        }
        if !seen_keys.insert(key.to_string()) {
            return None; // js-yaml throws on duplicate mapping keys
        }
        let value = rest.trim();
        match key {
            "name" => {
                // Block-scalar names fold to a value we can't compute (fail
                // open via None from the scalar parser).
                name = parse_yaml_name_scalar(value);
            }
            "description" => {
                if value.is_empty() {
                    has_description = false; // null -> zod rejects
                } else if matches!(value.chars().next(), Some('>' | '|')) {
                    has_description = true; // folded block scalar
                } else if parse_yaml_name_scalar(value).is_some() {
                    has_description = true;
                } else {
                    return None; // comment-only / unterminated quote etc.
                }
            }
            _ => {
                if !yaml_line_value_ok(value) {
                    return None; // a throwing line anywhere skips the whole file
                }
            }
        }
    }
    if closed && has_description { name } else { None }
}

/// Can we vouch that js-yaml (plus opencode's fallbackSanitization) accepts
/// this single-line value? Empty = null/nested block; `>`/`|` = block scalar;
/// balanced single-line flow collections; otherwise a clean scalar.
fn yaml_line_value_ok(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    match value.chars().next() {
        Some('>' | '|') => true,
        Some('[') => value.ends_with(']'),
        Some('{') => value.ends_with('}'),
        _ => parse_yaml_name_scalar(value).is_some(),
    }
}

/// Conservative single-line YAML scalar for a `key: value` line. None on any
/// shape js-yaml would treat differently from a plain literal (see caller).
fn parse_yaml_name_scalar(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.starts_with('#') {
        return None; // empty / comment-only value = null
    }
    for q in ['"', '\''] {
        if let Some(body) = raw.strip_prefix(q) {
            // Unterminated quote makes js-yaml throw -> opencode skips the skill.
            let v = body.strip_suffix(q)?;
            return if v.is_empty() { None } else { Some(v.to_string()) };
        }
    }
    if matches!(raw.chars().next(), Some('>' | '|' | '&' | '*')) {
        return None; // block scalar / anchor — js-yaml resolves these; fail open
    }
    // YAML comments start at whitespace + '#' in plain scalars.
    let end = [" #", "\t#"]
        .iter()
        .filter_map(|m| raw.find(m))
        .min()
        .unwrap_or(raw.len());
    let v = raw[..end].trim();
    if v.is_empty() { None } else { Some(v.to_string()) }
}

/// Case-SENSITIVE lookup of a `SKILL.md` file in `dir`. `dir.join("SKILL.md")
/// .is_file()` would also match `skill.md` on case-insensitive filesystems
/// (macOS/Windows) which opencode's glob does not — pruning on such a match
/// would delete the builtin without a live replacement.
fn exact_skill_md(dir: &std::path::Path) -> Option<PathBuf> {
    for entry in std::fs::read_dir(dir).ok()?.filter_map(|e| e.ok()) {
        if entry.file_name() == "SKILL.md" {
            let p = entry.path();
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// A user-installed skill discovered under the config skill roots.
/// `dir` is the directory containing its SKILL.md.
struct UserSkill {
    name: String,
    dir: PathBuf,
}

/// Bounded scan for user-installed skills under the CONFIG-DIR skill roots
/// (`skill/` and `skills/` — where skill-installer and the builtin pipeline
/// write). Deliberately narrower than opencode's full scan surface (which also
/// covers ~/.claude/skills, ~/.agents/skills, project dirs and cfg.skills.paths
/// — same-name skills there still race; out of scope per ADR-040) and than the
/// `**` glob (bounded depth, no descent past a skill dir — nested SKILL.md are
/// reference templates, not installs). Skips the managed builtin dir and
/// dot-dirs (staging leftovers), never reports a root itself (a stray SKILL.md
/// at the root would otherwise make the override-removal path delete the whole
/// roots tree), and only reports dirs opencode would actually register
/// (skill_registration_name — see fail-open policy there). Symlinked dirs are
/// followed (opencode's glob follows symlinks; depth bound caps cycles).
fn collect_user_skills(config_dir: &std::path::Path, builtin_dir: &std::path::Path, max_depth: usize) -> Vec<UserSkill> {
    let mut out = Vec::new();
    for root in ["skill", "skills"] {
        let root_path = config_dir.join(root);
        let mut stack = vec![(root_path, 0usize)];
        while let Some((dir, depth)) = stack.pop() {
            if dir == builtin_dir {
                continue;
            }
            let fname = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if depth > 0 && fname.starts_with('.') {
                continue;
            }
            if depth > 0 {
                if let Some(skill_md) = exact_skill_md(&dir) {
                    if let Some(name) = skill_registration_name(&skill_md) {
                        out.push(UserSkill { name, dir });
                    }
                    // Registered or not, don't descend past a skill-shaped dir.
                    continue;
                }
            }
            if depth >= max_depth {
                continue;
            }
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.filter_map(|e| e.ok()) {
                    let Ok(ft) = entry.file_type() else { continue };
                    if ft.is_dir() || (ft.is_symlink() && entry.path().is_dir()) {
                        stack.push((entry.path(), depth + 1));
                    }
                }
            }
        }
    }
    out
}

/// Deterministic same-name shadowing between bundled built-ins and user
/// installs (discussions/025 §5). opencode registers all skills from ONE glob
/// scan with unbounded concurrency — two same-name SKILL.md files race and the
/// winner is arbitrary. Resolved at the filesystem layer so the scan only ever
/// sees one copy:
///   prune   — a user skill with the same frontmatter name exists → delete the
///             builtin disk copy (user version PERMANENTLY wins, even across
///             app upgrades, until the user removes it);
///   restore — no user twin and the builtin dir is missing (previously pruned,
///             or hand-deleted) → recopy from the bundle via stage+rename, so
///             "remove user version → builtin returns" works without waiting
///             for an app upgrade to rotate the sentinel.
/// Errors are logged, not fatal: worst case the race window stays open until
/// the next reconcile.
fn reconcile_builtin_shadowing(
    bundle_zip: &std::path::Path,
    target: &std::path::Path,
    config_dir: &std::path::Path,
) -> BuiltinSkillsStatus {
    let user = collect_user_skills(config_dir, target, 6);
    let user_names: std::collections::HashSet<&str> =
        user.iter().map(|u| u.name.as_str()).collect();
    let mut bundled = Vec::new();
    let mut shadowed = Vec::new();
    let mut changed = false;
    // Enumerate bundled skills straight from the zip central directory: every
    // entry exactly at `<dir>/SKILL.md` marks a skill dir (mirrors the loose
    // tree's read_dir + SKILL.md gate; the root README.md has no dir and the
    // sentinel is not in the zip at all). A broken/missing zip fails OPEN —
    // empty bundled list means no prunes and no restores, logged, never fatal.
    let mut archive = match open_builtin_zip(bundle_zip) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("[builtin-skills] reconcile: {}", e);
            return BuiltinSkillsStatus { bundled, shadowed, changed };
        }
    };
    let mut skill_dirs: Vec<(String, usize)> = Vec::new();
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index_raw(i) else { continue };
        let mut parts = entry.name().split('/');
        if let (Some(dir), Some("SKILL.md"), None) = (parts.next(), parts.next(), parts.next()) {
            // Mirror extract_builtin_zip's tamper-rejection on the derived dir
            // name: it keys `target.join` + `remove_dir_all` below, so a
            // hostile "../SKILL.md" entry (dir "..") would otherwise aim the
            // prune at the skills ROOT. Dot-prefixed names ("."/".."/
            // ".builtin-version" — deleting the live sentinel would thrash-
            // reinstall forever) are rejected wholesale: opencode's glob never
            // scans dot-dirs and the pack script never emits such names.
            let safe = !dir.is_empty()
                && !dir.starts_with('.')
                && !dir.contains('\\')
                && !dir.contains(':');
            if safe {
                skill_dirs.push((dir.to_string(), i));
            } else {
                eprintln!("[builtin-skills] ignoring unsafe zip skill dir: {}", entry.name());
            }
        }
    }
    skill_dirs.sort();
    for (dir_name, idx) in skill_dirs {
        // Bundle content is controlled (fetch script guarantees frontmatter);
        // the dirname fallback here can never mis-key a prune — pruning keys on
        // USER names, which have no fallback (see collect_user_skills).
        let name = archive
            .by_index(idx)
            .ok()
            .and_then(|mut f| {
                use std::io::Read;
                let mut s = String::new();
                f.read_to_string(&mut s).ok()?;
                skill_registration_name_from_str(&s)
            })
            .unwrap_or_else(|| dir_name.clone());
        bundled.push(name.clone());
        let installed = target.join(&dir_name);
        if user_names.contains(name.as_str()) {
            if installed.exists() {
                match std::fs::remove_dir_all(&installed) {
                    Ok(()) => {
                        changed = true;
                        println!(
                            "[builtin-skills] pruned builtin '{}' (shadowed by user install)",
                            name
                        );
                    }
                    Err(e) => {
                        eprintln!("[builtin-skills] prune {} failed: {}", installed.display(), e);
                        continue; // both copies still on disk — do not report as shadowed
                    }
                }
            }
            shadowed.push(name);
        } else if exact_skill_md(&installed).is_none() {
            // Missing OR partial (no SKILL.md — e.g. an interrupted earlier
            // restore): re-extract this skill's subtree from the bundled zip
            // (prefix-selective) so the tree self-heals without waiting for an
            // app upgrade to rotate the sentinel.
            let staging = target
                .parent()
                .map(|p| p.join(".builtin.restore"))
                .unwrap_or_else(|| target.with_extension("restore"));
            clear_staging(&staging);
            let _ = std::fs::create_dir_all(target);
            let t0 = std::time::Instant::now();
            let result = extract_builtin_zip(bundle_zip, Some(&dir_name), &staging).and_then(|n| {
                // A partial tree (or a stray plain FILE, which remove_dir_all
                // can't remove) at `installed` would make the rename fail.
                let _ = std::fs::remove_dir_all(&installed);
                let _ = std::fs::remove_file(&installed);
                std::fs::rename(&staging, &installed)
                    .map(|_| n)
                    .map_err(|e| format!("rename {} -> {}: {}", staging.display(), installed.display(), e))
            });
            match result {
                Ok(n) => {
                    changed = true;
                    println!(
                        "[builtin-skills] restored builtin '{}' from bundle ({} files in {}ms)",
                        name,
                        n,
                        t0.elapsed().as_millis()
                    );
                }
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&staging);
                    eprintln!("[builtin-skills] restore '{}' failed: {}", name, e);
                }
            }
        }
    }
    BuiltinSkillsStatus { bundled, shadowed, changed }
}

/// Re-run the builtin-skills install/shadowing reconcile on demand. The skills
/// settings page calls this before soft-refreshing opencode so a skill just
/// installed by skill-installer (mid-session, same name as a builtin) never
/// coexists with the builtin copy in a scan (`async`: real fs work off the UI
/// thread).
#[tauri::command(async)]
fn refresh_builtin_skills(app: tauri::AppHandle) -> Result<BuiltinSkillsStatus, String> {
    ensure_builtin_skills(&app)
}

/// Delete the user-installed override(s) of a BUILTIN skill and restore the
/// bundled copy. Refuses names that are not currently-shadowed builtins, so
/// this can never delete an unrelated user skill.
#[tauri::command(async)]
fn remove_user_skill_override(
    app: tauri::AppHandle,
    name: String,
) -> Result<BuiltinSkillsStatus, String> {
    // Hold the lock across verify → delete → restore so a concurrent
    // refresh_builtin_skills can't interleave with the mutation.
    let _guard = BUILTIN_SKILLS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let status = ensure_builtin_skills_locked(&app)?;
    if !status.shadowed.contains(&name) {
        return Err(format!("'{}' is not a shadowed builtin skill", name));
    }
    let config_dir = global_config_dir();
    let builtin = builtin_skills_target();
    let candidates = collect_user_skills(&config_dir, &builtin, 6);
    let mut removed = 0usize;
    for u in candidates.iter().filter(|u| u.name == name) {
        // Belt-and-suspenders: collect_user_skills already excludes builtin/ and
        // the roots themselves; verify anyway before a recursive delete.
        let under_root = ["skill", "skills"].iter().any(|r| {
            let root = config_dir.join(r);
            u.dir.starts_with(&root) && u.dir != root
        });
        if !under_root || u.dir.starts_with(&builtin) {
            return Err(format!("refusing to delete unexpected path {}", u.dir.display()));
        }
        // Never delete THROUGH a symlinked ancestor: `u.dir` may sit lexically
        // under the skills root while its contents physically live elsewhere
        // (skills/group -> ~/dev/my-skills); remove_dir_all would then destroy
        // the user's real source files. Refuse — manual removal is the safe out.
        let linked_ancestor = u
            .dir
            .ancestors()
            .skip(1)
            .take_while(|a| a.starts_with(&config_dir) && *a != config_dir.as_path())
            .any(|a| {
                std::fs::symlink_metadata(a)
                    .map(|m| m.file_type().is_symlink())
                    .unwrap_or(false)
            });
        if linked_ancestor {
            return Err(format!(
                "refusing to delete {} through a symlinked parent directory — remove it manually",
                u.dir.display()
            ));
        }
        // A symlinked install (skill dev workflow): remove only the link, never
        // the target it points to. Windows directory symlinks/junctions must be
        // removed with remove_dir — remove_file fails on them (unix symlinks
        // are files).
        let is_link = std::fs::symlink_metadata(&u.dir)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        let result = if is_link {
            if cfg!(target_os = "windows") {
                std::fs::remove_dir(&u.dir).or_else(|_| std::fs::remove_file(&u.dir))
            } else {
                std::fs::remove_file(&u.dir)
            }
        } else {
            std::fs::remove_dir_all(&u.dir)
        };
        result.map_err(|e| format!("remove {}: {}", u.dir.display(), e))?;
        println!("[builtin-skills] removed user override {} ('{}')", u.dir.display(), name);
        removed += 1;
    }
    if removed == 0 {
        return Err(format!("no user install of '{}' found to remove", name));
    }
    // Reconcile again: restores the builtin copy now that the override is gone.
    let mut fresh = ensure_builtin_skills_locked(&app)?;
    fresh.changed = true; // the delete itself mutated disk
    Ok(fresh)
}

/// Clear a staging path before use, robust to a SYMLINK planted there:
/// `remove_dir_all` errors on a top-level symlink (an error the `let _ =`
/// call sites swallow), after which extraction would write THROUGH the link
/// into whatever it points at. Kill links/files with remove_file/remove_dir
/// (Windows dir-symlinks need remove_dir), trees with remove_dir_all.
fn clear_staging(path: &std::path::Path) {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return };
    if meta.file_type().is_symlink() || meta.file_type().is_file() {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir(path);
    } else {
        let _ = std::fs::remove_dir_all(path);
    }
}

/// Open the bundled skills zip (built by scripts/pack-builtin-skills.ts,
/// shipped beside the `.builtin-version` sentinel in bundle.resources).
fn open_builtin_zip(
    zip_path: &std::path::Path,
) -> Result<zip::ZipArchive<std::io::BufReader<std::fs::File>>, String> {
    let file = std::fs::File::open(zip_path)
        .map_err(|e| format!("open {}: {}", zip_path.display(), e))?;
    zip::ZipArchive::new(std::io::BufReader::new(file))
        .map_err(|e| format!("read zip {}: {}", zip_path.display(), e))
}

/// Extract the bundled skills zip into `dest` — all entries, or (for the
/// shadowing restore path) only those under `prefix/` with the prefix
/// stripped. Returns the number of files written; 0 matches is an error (a
/// rename of an empty staging dir would land a hollow tree that the SKILL.md
/// self-heal gate re-restores forever).
///
/// Security (zip-slip): every entry path must be "enclosed" — no absolute
/// paths, no `..` traversal (`enclosed_name`). Symlink entries are refused
/// outright: the pack script never emits them, and extracting one could
/// redirect later writes outside `dest`. Unix mode bits are restored so
/// bundled scripts keep their executable bit.
fn extract_builtin_zip(
    zip_path: &std::path::Path,
    prefix: Option<&str>,
    dest: &std::path::Path,
) -> Result<usize, String> {
    let mut archive = open_builtin_zip(zip_path)?;
    std::fs::create_dir_all(dest).map_err(|e| format!("mkdir {}: {}", dest.display(), e))?;
    let mut written = 0usize;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("zip entry #{}: {}", i, e))?;
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                return Err(format!("refusing symlink zip entry: {}", entry.name()));
            }
        }
        // enclosed_name() SANITIZES an absolute name (strips the leading '/')
        // instead of rejecting it. Our own pack script never emits absolute
        // names, '\' separators or drive letters — any of those means a
        // tampered bundle, so refuse outright rather than guess.
        let raw = entry.name();
        if raw.starts_with('/') || raw.contains('\\') || raw.contains(':') {
            return Err(format!("unsafe zip entry path: {}", raw));
        }
        let Some(path) = entry.enclosed_name() else {
            return Err(format!("unsafe zip entry path: {}", entry.name()));
        };
        let rel = match prefix {
            Some(p) => match path.strip_prefix(p) {
                Ok(r) => r.to_path_buf(),
                Err(_) => continue, // other skills' entries
            },
            None => path,
        };
        if rel.as_os_str().is_empty() || entry.is_dir() {
            let _ = std::fs::create_dir_all(dest.join(&rel));
            continue;
        }
        let out_path = dest.join(&rel);
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
        }
        let mut out = std::fs::File::create(&out_path)
            .map_err(|e| format!("create {}: {}", out_path.display(), e))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|e| format!("write {}: {}", out_path.display(), e))?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(mode & 0o777));
        }
        written += 1;
    }
    if written == 0 {
        return Err(format!(
            "no zip entries matched{} in {}",
            prefix.map(|p| format!(" prefix '{}'", p)).unwrap_or_default(),
            zip_path.display()
        ));
    }
    Ok(written)
}

/// Extract-to-staging-then-rename install of the builtin skills tree. The
/// sentinel is written into the staged tree only AFTER the full extraction
/// succeeded and becomes visible at `target` atomically with the rename
/// (same-volume); interruption leaves either the old consistent target or no
/// target at all — never "sentinel says done, tree is partial".
fn install_builtin_tree(
    zip_path: &std::path::Path,
    version: &str,
    target: &std::path::Path,
    staging: &std::path::Path,
) -> Result<usize, String> {
    clear_staging(staging);
    let written = extract_builtin_zip(zip_path, None, staging).inspect_err(|_| {
        let _ = std::fs::remove_dir_all(staging);
    })?;
    std::fs::write(staging.join(".builtin-version"), format!("{}\n", version)).map_err(|e| {
        let _ = std::fs::remove_dir_all(staging);
        format!("write staged sentinel: {}", e)
    })?;
    let _ = std::fs::remove_dir_all(target);
    // A stray plain FILE at the target path (remove_dir_all can't remove it)
    // would fail the rename on every call — same belt-and-suspenders as restore.
    let _ = std::fs::remove_file(target);
    std::fs::rename(staging, target).map_err(|e| {
        let _ = std::fs::remove_dir_all(staging);
        format!("rename staging -> {}: {}", target.display(), e)
    })?;
    Ok(written)
}

/// Pure refresh decision: copy is needed unless the target exists AND the source
/// version is non-empty AND the stored sentinel already matches it.
fn builtin_needs_refresh(src_version: &str, stored: Option<&str>, target_exists: bool) -> bool {
    !(target_exists && !src_version.is_empty() && stored == Some(src_version))
}

/// One probed external tool required by a built-in skill.
#[derive(Debug, Serialize)]
struct DepStatus {
    name: String,
    available: bool,
    path: Option<String>,
}

const SKILL_DEP_BINS: &[&str] = &[
    "python3", "node", "pandoc", "soffice", "pdftoppm", "git", "markdown-exporter",
    "lark-cli", "dws", "wecom-cli",
];

/// Probe a PATH-list (platform separator) for each bin (pure; testable).
fn probe_bins(path: &str, bins: &[&str]) -> Vec<DepStatus> {
    let dirs: Vec<&str> = path.split(PATH_LIST_SEP).filter(|s| !s.is_empty()).collect();
    // On Windows an executable on PATH carries an extension (PATHEXT).
    let exts: &[&str] = if cfg!(target_os = "windows") {
        &["", ".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    bins
        .iter()
        .map(|bin| {
            let found = dirs
                .iter()
                .flat_map(|d| {
                    exts.iter()
                        .map(move |ext| std::path::Path::new(d).join(format!("{}{}", bin, ext)))
                })
                .find(|p| p.is_file());
            DepStatus {
                name: bin.to_string(),
                available: found.is_some(),
                path: found.map(|p| p.to_string_lossy().to_string()),
            }
        })
        .collect()
}

/// PATH used to probe skill dependencies. rich_path() is node-centric (volta/nvm/
/// brew) — extend it with the standard system bin dirs so plain system tools like
/// python3/git (in /usr/bin) are found regardless of how the app was launched
/// (Finder vs terminal give different inherited PATHs).
fn skill_dep_path() -> String {
    if cfg!(target_os = "windows") {
        // System dirs (System32, …) are already part of the inherited PATH.
        rich_path()
    } else {
        format!(
            "{p}{s}/usr/bin{s}/bin{s}/usr/sbin{s}/sbin",
            p = rich_path(),
            s = PATH_LIST_SEP
        )
    }
}

/// Run a probe command with output capture, a hard deadline, and no console
/// window on Windows. Returns None on spawn failure, timeout, or non-zero exit —
/// probes must never hang the caller (a stuck interpreter would otherwise pin
/// the skills page in "checking" forever).
fn run_probe(cmd: &mut Command, timeout: Duration) -> Option<std::process::Output> {
    let out = run_probe_capture(cmd, timeout)?;
    if out.status.success() { Some(out) } else { None }
}

/// Like [`run_probe`] but returns the output regardless of exit status. Needed
/// for CLIs that report state via typed exit codes with structured stdout
/// (lark-cli exits 3 for "not configured" while printing a JSON error object).
/// stdout/stderr drain on reader threads, so even a chatty or long-running
/// child (device-flow token polling) can never stall on a full pipe.
fn run_probe_capture(cmd: &mut Command, timeout: Duration) -> Option<std::process::Output> {
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    let out_h = child.stdout.take().map(spawn_drain);
    let err_h = child.stderr.take().map(spawn_drain);
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return None,
        }
    };
    let stdout = out_h.and_then(|h| h.join().ok()).unwrap_or_default();
    let stderr = err_h.and_then(|h| h.join().ok()).unwrap_or_default();
    Some(std::process::Output { status, stdout, stderr })
}

/// Reader thread draining a child stream to bytes (see run_probe_capture).
fn spawn_drain(
    stream: impl std::io::Read + Send + 'static,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut s = stream;
        let mut buf = Vec::new();
        let _ = s.read_to_end(&mut buf);
        buf
    })
}

/// macOS ships /usr/bin/python3 as an Xcode CLT shim; EXECUTING it without CLT
/// installed pops the system "install developer tools" dialog. Only run it when
/// CLT is actually present (`xcode-select -p` succeeds, cheap and dialog-free).
fn python_probe_allowed(python: &str) -> bool {
    if cfg!(target_os = "macos") && python == "/usr/bin/python3" {
        return sys_cmd("/usr/bin/xcode-select")
            .arg("-p")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
    }
    true
}

/// Python libraries built-in skills import, as (dep-name shown in the UI, module
/// name to probe). The dep-name side must match `BUILTIN_DEP_MAP` in
/// use-skill-deps.ts — that pairing is what turns a skill card's badge on.
///
/// Kept as data rather than one boolean per library (discussions/059 §5·补.3):
/// the hard-coded pair this replaced meant every new skill needed a Rust change,
/// and the pdf skill was the first to prove it — its badge would otherwise have
/// reported on python-pptx while the skill imports something else entirely. It
/// then proved it a second time by swapping one library for four (059 §5·补.8c,
/// moving off AGPL PyMuPDF), which cost nothing but this list.
/// The badge name on the left is what the UI shows; the import name on the right
/// is what actually gets probed. They differ often enough that assuming them equal
/// is a bug waiting to happen — `pillow` imports as `PIL`, `beautifulsoup4` as
/// `bs4`, `python-pptx` as `pptx`.
const PY_MODULES: &[(&str, &str)] = &[
    // Required by deckcraft (image-type .pptx export) AND by `pptx-edit`, whose two
    // remaining scripts import it unconditionally (059 S6).
    ("python-pptx", "pptx"),
    ("pypdfium2", "pypdfium2"),
    ("pypdf", "pypdf"),
    ("pdfplumber", "pdfplumber"),
    ("reportlab", "reportlab"),
    ("openpyxl", "openpyxl"),
    ("lxml", "lxml"),
    // deckcraft: `pillow` sits on the core export path (export_deck.py imports
    // PIL) and was undeclared until 059 S3.5; the rest are its per-format source
    // readers, declared so the badge can name the missing format but kept
    // optional in OPTIONAL_DEPS so they do not gate the skill.
    ("pillow", "PIL"),
    ("mammoth", "mammoth"),
    ("ebooklib", "ebooklib"),
    ("nbconvert", "nbconvert"),
    ("markdownify", "markdownify"),
    ("beautifulsoup4", "bs4"),
    ("requests", "requests"),
    ("curl_cffi", "curl_cffi"),
];

/// One-shot feature probe inside a python interpreter: (version >= 3.10, one flag
/// per entry of `modules` in order). `find_spec` avoids actually importing the
/// package (fast, no side effects). Returns None when the interpreter can't run
/// the probe at all (spawn failure / timeout / non-zero exit, e.g. a Windows Store
/// alias stub) so the caller can try the next candidate — and also when it prints
/// fewer lines than asked for, since a short read would otherwise silently become
/// "that library is missing".
fn run_python_feature_probe(
    python: &str,
    modules: &[(&str, &str)],
    timeout: Duration,
) -> Option<(bool, Vec<bool>)> {
    let mut code = String::from(
        "import sys, importlib.util\nprint(1 if sys.version_info >= (3, 10) else 0)\n",
    );
    for (_, module) in modules {
        // Module names come from the const above, never from user input.
        code.push_str(&format!("print(1 if importlib.util.find_spec('{module}') else 0)\n"));
    }
    let out = run_probe(sys_cmd(python).args(["-c", &code]), timeout)?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let ver = lines.next().map(|l| l.trim() == "1")?;
    let mut found = Vec::with_capacity(modules.len());
    for _ in modules {
        found.push(lines.next().map(|l| l.trim() == "1")?);
    }
    Some((ver, found))
}

/// Probe the PATH for the external tools built-in skills shell out to, plus
/// python feature probes (interpreter version / pip libraries — invisible to
/// PATH probing, gotchas §10). The frontend maps each skill to its required
/// tools (BUILTIN_DEP_MAP) and renders readiness badges.
/// `async`: runs off the UI thread — the python probes spawn real processes.
#[tauri::command(async)]
fn check_skill_dependencies() -> Vec<DepStatus> {
    let mut deps = probe_bins(&skill_dep_path(), SKILL_DEP_BINS);

    // Candidate interpreters, in order. On Windows the python.org installer
    // provides only `python.exe` (no python3) and `python3.exe` may be a Store
    // App-Execution-Alias stub — the execution-based probe rejects stubs
    // (non-zero exit) and falls through to the next candidate.
    let mut candidates: Vec<String> = deps
        .iter()
        .filter(|d| d.name == "python3" && d.available)
        .filter_map(|d| d.path.clone())
        .collect();
    if cfg!(target_os = "windows") {
        candidates.extend(
            probe_bins(&skill_dep_path(), &["python"])
                .into_iter()
                .filter(|d| d.available)
                .filter_map(|d| d.path),
        );
    }

    // deckcraft hard-requires Python >= 3.10 (its source_to_md converters use
    // module-level `X | None` unions) and python-pptx for the PPTX export step;
    // the pdf skill needs its four permissive libraries and xlsx needs two more.
    // They all come out of one probe process.
    let mut ver = false;
    let mut modules: Vec<bool> = vec![false; PY_MODULES.len()];
    // The interpreter the verdict is about — surfaced in the badge tooltip so a
    // "still missing after install" case is self-explanatory (e.g. the user
    // installed a versioned `python3.11` while `python3` still resolves to 3.9).
    let mut probed: Option<String> = None;
    for c in &candidates {
        if !python_probe_allowed(c) {
            continue;
        }
        if let Some((v, found)) = run_python_feature_probe(c, PY_MODULES, Duration::from_secs(5)) {
            ver = v;
            modules = found;
            probed = Some(c.clone());
            break;
        }
    }
    deps.push(DepStatus { name: "python3.10+".into(), available: ver, path: probed.clone() });
    for (i, (dep_name, _)) in PY_MODULES.iter().enumerate() {
        deps.push(DepStatus {
            name: (*dep_name).into(),
            available: modules.get(i).copied().unwrap_or(false),
            path: probed.clone(),
        });
    }

    // deckcraft exports via a headless Chromium engine (Chrome or Edge) — not
    // PATH-probeable on macOS/Windows, so probe the known install locations.
    let browser = detect_export_browser();
    deps.push(DepStatus {
        name: "chrome-or-edge".into(),
        available: browser.is_some(),
        path: browser,
    });

    // deckcraft's editable-pptx export (P2b, --pptx-editable) needs a Node
    // runtime for the pptxgenjs assembler. OPTIONAL: absence must NOT mark the
    // skill "not ready" — HTML/PDF/image-pptx work without it (see
    // OPTIONAL_DEPS in use-skill-deps.ts). Prefers the embedded Node, falls
    // back to a system node >= 18 (mirrors find_node.py).
    let node = get_node_path_internal().ok();
    deps.push(DepStatus {
        name: "node".into(),
        available: node.is_some(),
        path: node.map(|n| n.path),
    });
    deps
}

// ── Office CLI connectors (lark-cli; discussions/027) ──────────────
//
// A "CLI connector" is an official, agent-native vendor CLI (Feishu/Lark
// today; DingTalk / WeCom in later phases) that the Settings page installs,
// health-checks and authorizes. The CLI keeps its own credentials (OS
// keychain) — the app never touches tokens. Usage happens through the
// agent's bash tool (a built-in skill routes to `lark-cli skills read …`),
// NOT through MCP, so nothing here writes OpenCode `mcp` config.

const LARK_CLI_VERSION: &str = "1.0.65";

/// sha256 digests of the official release archives, copied from the npm
/// package's checksums.txt for the pinned version (the darwin-arm64 entry was
/// additionally verified against a live GitHub download on 2026-07-06).
/// Update together with LARK_CLI_VERSION.
const LARK_CLI_CHECKSUMS: &[(&str, &str)] = &[
    ("lark-cli-1.0.65-darwin-amd64.tar.gz", "7d8a4539ade2b1bda46936ceae2a73e42a414e444a75b9e2e0f39294b8e61b07"),
    ("lark-cli-1.0.65-darwin-arm64.tar.gz", "9135e0412cf6bcb0ce6e6de3308ba878f6f16a887af46c806bdaa17d7d86e768"),
    ("lark-cli-1.0.65-linux-amd64.tar.gz", "2d8fbd33e79d06efcd7243971d3a4e1a049ad91d04f0ca97214c6730e10c24c8"),
    ("lark-cli-1.0.65-linux-arm64.tar.gz", "f3f11a2e163b2ea9698ae4c5f923a4fbca28274f44cd0a4689bf7588f229242e"),
    ("lark-cli-1.0.65-windows-amd64.zip", "6175f8a45fa0039467e785397745665f46a02f6260d36c6cf46f67b597f157d8"),
    ("lark-cli-1.0.65-windows-arm64.zip", "249bb01c366d64080d91e39cecb79dcd0a47a0fd46b9eab0e16fff17d2068ed2"),
];

// ── DingTalk dws (Phase 2) ──
//
// dws ships as a Go binary on the pinned GitHub release PLUS a separate
// dws-skills.zip (its official agent docs — dws has no lark-style embedded
// `skills read`, so we materialize the mono skill on disk for the
// dingtalk-assistant thin router). Never resolve "latest": the repo publishes
// feature-branch releases marked latest (seen live 2026-07-07).
const DWS_CLI_VERSION: &str = "1.0.47";

/// sha256 digests from the GitHub release's checksums.txt. Valid ONLY for the
/// GitHub source: the npm package bundles darwin archives with the same
/// version string but different bytes/digests (different signing run,
/// real-download verified 2026-07-07) — the npm fallback is therefore pinned
/// by the whole-tarball digest below instead. Update together with
/// DWS_CLI_VERSION.
const DWS_CLI_CHECKSUMS: &[(&str, &str)] = &[
    ("dws-darwin-amd64.tar.gz", "82269afb36aaf85ff33b8f228794cca9327c38b6034541fdd708eefcf73055d8"),
    ("dws-darwin-arm64.tar.gz", "3405bf83f6c8be3d236ac06a02bc2c6376e46f4a4a13ba29e307499c82fb7e41"),
    ("dws-linux-amd64.tar.gz", "9dcd8dd448da05f5844f3777452d95c39730def59943ee01dd38680c020ad23a"),
    ("dws-linux-arm64.tar.gz", "adb20ee895e54b6d036548d745be88798c7065c34afaef477b82a7ce27af55a5"),
    ("dws-windows-amd64.zip", "98f36db005fdbac9699e509820678b23e0f26acea7ecb58b74ec4531db0d8c9b"),
    ("dws-windows-arm64.zip", "fc7afbc00ad6b48fcfff0d98c8a4fa1dc818d8421cfa732be77375057b43a74b"),
];

/// dws-skills.zip digest — byte-identical on the GitHub release and inside the
/// npm tarball (verified 2026-07-07), so one pin covers both sources.
const DWS_SKILLS_ZIP_SHA256: &str =
    "cc8c8c73d386aa05142a18c0567ba31f915d2702e441f1a05cf40bfdee76bdeb";

/// npm tarball digest (registry.npmjs.org and registry.npmmirror.com serve the
/// same bytes). The tarball embeds all six platform archives + dws-skills.zip,
/// so verifying it transitively verifies everything extracted from it.
/// npmmirror does NOT mirror this repo's release binaries (`/-/binary/` 404,
/// verified 2026-07-07) — the tarball IS the mainland-China fallback.
const DWS_NPM_TARBALL_SHA256: &str =
    "7462a2534c1959c801c5873a21a3dbea33d3572be681949c8d9be8abfd571339";

/// DingTalk admin console page with the "允许成员通过 CLI 访问个人数据" switch.
/// The CLI's own not-enabled error points here (the OLD developer-settings
/// page — the new console home may not show the menu at all, real-device
/// finding 2026-07-07).
const DWS_ADMIN_CONSOLE_URL: &str = "https://open-dev.dingtalk.com/fe/old#/developerSettings";

// ── WeCom wecom-cli (Phase 3) ──
//
// wecom-cli is a THIRD install shape (real-download verified 2026-07-07): its
// GitHub repo publishes NO releases at all — the Rust binary ships as npm
// per-platform packages (@wecom/cli-<platform>, esbuild style), with the
// binary at package/bin/wecom-cli inside the tarball. registry.npmjs.org and
// registry.npmmirror.com serve byte-identical tarballs (sha256 verified), so
// ONE digest per platform covers both sources — unlike dws, whose two sources
// differ. Its official skills have no versioned artifact either (upstream
// installs them from repo HEAD) — we vendor a snapshot of the npm gitHead in
// skills/builtin/wecom-assistant/references/official/ instead (see _ORIGIN.md
// there; refresh it when bumping this pin).
const WECOM_CLI_VERSION: &str = "0.1.9";

/// sha256 of the npm platform-package tarballs for the pinned version
/// (computed from live registry.npmjs.org downloads 2026-07-07 and verified
/// byte-identical on npmmirror). Keyed by npm platform suffix. wecom-cli has
/// no Windows arm64 build. Update together with WECOM_CLI_VERSION.
const WECOM_CLI_TARBALL_CHECKSUMS: &[(&str, &str)] = &[
    ("darwin-arm64", "050d251cf0bb55591569af467f9d90292edd5538431b9c5572d55cbc71aa2f33"),
    ("darwin-x64", "031bab15f91ae19b4e741de1918bd5f166a71397424b2ec9b8d2965e62692b57"),
    ("linux-x64", "c8bfe1d3211b1387e8d9eb1ce6a873551bfe62b6dd6e2706532a4df8934e60b1"),
    ("linux-arm64", "8d41fa973daca2a55b376ecd8849744a681a4a486090c312bf83ff79137f11a0"),
    ("win32-x64", "9803e8deab1e5ad6877fc21679a07c562fda0d3b389c4839dfdaf0ea49ef549c"),
];

fn office_cli_dir() -> PathBuf {
    ultrawork_dir().join("office-cli")
}

fn office_cli_bin_dir() -> PathBuf {
    office_cli_dir().join("bin")
}

/// PATH for locating office CLIs: the app-managed dir first, then everything
/// the skill probes see (rich login-shell PATH + system dirs) so a
/// user-installed lark-cli (brew / npm -g) is honored too.
fn office_cli_probe_path() -> String {
    merge_paths(&office_cli_bin_dir().to_string_lossy(), &skill_dep_path())
}

fn find_lark_cli() -> Option<String> {
    probe_bins(&office_cli_probe_path(), &["lark-cli"])
        .into_iter()
        .find(|d| d.available)
        .and_then(|d| d.path)
}

/// Base lark-cli invocation: notifier `_notice` noise suppressed so JSON
/// output stays machine-readable (documented in the CLI's lark-shared skill).
fn lark_cmd(bin: &str, args: &[&str]) -> Command {
    let mut cmd = sys_cmd(bin);
    cmd.args(args)
        .env("LARKSUITE_CLI_NO_UPDATE_NOTIFIER", "1")
        .env("LARKSUITE_CLI_NO_SKILLS_NOTIFIER", "1");
    cmd
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum CliConnectorState {
    NotInstalled,
    NotConfigured,
    NotAuthorized,
    /// The vendor org hasn't enabled CLI access (dws: enterprise admin must
    /// flip "CLI 访问管理" — a GUIDED state with an admin-console deep link,
    /// not an error).
    NotEnabled,
    Connected,
    Error,
}

#[derive(Debug, Serialize)]
struct CliConnectorStatus {
    id: String,
    state: CliConnectorState,
    path: Option<String>,
    version: Option<String>,
    /// User-facing detail: identity name when connected, error hint otherwise.
    detail: Option<String>,
    /// Deep link for the state's guided fix (e.g. the DingTalk admin console
    /// for not_enabled). None → the UI renders no link.
    #[serde(skip_serializing_if = "Option::is_none")]
    action_url: Option<String>,
}

/// Pure classifier for `lark-cli auth status --json` output. Two real shapes
/// (device-verified 2026-07-06, v1.0.65):
/// - typed error document `{ok:false, error:{type,subtype,message,hint}}` on
///   stderr with a nonzero exit (e.g. not_configured, exit 3);
/// - status document on stdout with exit 0 once configured — **no `ok` field
///   at all**: `{appId, brand, identities:{bot:{status,available,…},
///   user:{status:"missing"|…, available:bool, …}}, identity, note}`.
///   `identities.user.available` is the authorization verdict.
fn classify_lark_auth_status(stdout: &str) -> (CliConnectorState, Option<String>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(stdout.trim()) else {
        // Error verdicts must always carry a non-empty detail: the UI banner
        // renders off it and "" is falsy in JS (real-device lesson — an empty
        // detail shows a red badge with no explanation to act on).
        let tail: String = stdout.trim().chars().take(200).collect();
        let detail = if tail.is_empty() { "empty output from lark-cli".to_string() } else { tail };
        return (CliConnectorState::Error, Some(detail));
    };
    // Typed error document (`"error": null` from a Go struct counts too —
    // it still means "not a status document").
    if v.get("error").is_some() {
        let etype = v.pointer("/error/type").and_then(|s| s.as_str()).unwrap_or("");
        let esub = v.pointer("/error/subtype").and_then(|s| s.as_str()).unwrap_or("");
        if esub == "not_configured" {
            return (CliConnectorState::NotConfigured, None);
        }
        if etype == "auth" {
            return (CliConnectorState::NotAuthorized, None);
        }
        let msg = v
            .pointer("/error/message")
            .and_then(|s| s.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| "lark-cli reported an unrecognized error".to_string());
        return (CliConnectorState::Error, Some(msg));
    }
    // Status document: configured; the user identity decides authorization.
    if let Some(user) = v.pointer("/identities/user") {
        let available = user.get("available").and_then(|b| b.as_bool()).unwrap_or(false);
        // Defensive: a dead token must never render a green card even if the
        // CLI still reports the identity as available.
        let token_status = user.get("tokenStatus").and_then(|s| s.as_str()).unwrap_or("");
        if !available || matches!(token_status, "expired" | "invalid" | "revoked") {
            return (CliConnectorState::NotAuthorized, None);
        }
        let name = user
            .get("userName")
            .or_else(|| user.get("name"))
            .and_then(|s| s.as_str())
            .map(str::to_string);
        return (CliConnectorState::Connected, name);
    }
    // Bare ok:true without identities (shape from the CLI's lark-shared doc).
    if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
        return (CliConnectorState::Connected, None);
    }
    (CliConnectorState::Error, Some("unrecognized auth status output".into()))
}

/// Office CLIs (lark-cli AND dws) print structured *error* JSON to stderr
/// (unix convention: errors → stderr even when structured) and success JSON
/// to stdout. Real-device finding 2026-07-06: probing stdout alone reads ""
/// for lark's not_configured state and misclassifies it as Error. Prefer
/// stdout, fall back to stderr.
fn cli_json_output(out: &std::process::Output) -> String {
    let stdout = String::from_utf8_lossy(&out.stdout);
    if stdout.trim().is_empty() {
        String::from_utf8_lossy(&out.stderr).into_owned()
    } else {
        stdout.into_owned()
    }
}

/// "lark-cli version 1.0.65" → "1.0.65".
fn parse_lark_cli_version(s: &str) -> Option<String> {
    s.split_whitespace()
        .last()
        .filter(|t| t.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .map(str::to_string)
}

/// Version strings keyed by resolved binary path. The UI polls
/// check_cli_connectors every 3s during the hosted-config flow; the binary's
/// version can't change under a stable path except through install_office_cli
/// (which invalidates the entry), so cache it instead of spawning
/// `lark-cli --version` on every poll. A user upgrading an external install
/// mid-session shows a stale version label until restart — cosmetic only.
static CLI_VERSION_CACHE: OnceLock<Mutex<std::collections::HashMap<String, String>>> =
    OnceLock::new();

fn cli_version_cache() -> &'static Mutex<std::collections::HashMap<String, String>> {
    CLI_VERSION_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// Everything the shared probe skeleton needs for one connector (Phase 3
/// generalization — rule of three: the lark/dws probe bodies were copies).
/// The moving parts are data/fn pointers so specs can live in consts and slot
/// into the CLI_CONNECTORS registry as plain `fn()` wrappers.
struct CliProbeSpec {
    id: &'static str,
    bin: &'static str,
    /// Base invocation (env noise-suppression etc. lives in the vendor fn).
    cmd: fn(&str, &[&str]) -> Command,
    parse_version: fn(&str) -> Option<String>,
    auth_args: &'static [&'static str],
    classify: fn(&str) -> (CliConnectorState, Option<String>),
    /// Deep link for guided states (dws not_enabled → admin console).
    action_url: fn(CliConnectorState) -> Option<String>,
}

fn no_action_url(_: CliConnectorState) -> Option<String> {
    None
}

/// Shared probe skeleton: locate binary (app-managed dir first), resolve the
/// version through the per-path cache, run the vendor's auth probe, classify.
fn probe_office_cli(spec: &CliProbeSpec) -> CliConnectorStatus {
    let Some(bin) = probe_bins(&office_cli_probe_path(), &[spec.bin])
        .into_iter()
        .find(|d| d.available)
        .and_then(|d| d.path)
    else {
        return CliConnectorStatus {
            id: spec.id.into(),
            state: CliConnectorState::NotInstalled,
            path: None,
            version: None,
            detail: None,
            action_url: None,
        };
    };
    let cached = cli_version_cache().lock().ok().and_then(|m| m.get(&bin).cloned());
    let version = cached.or_else(|| {
        let v = run_probe(&mut (spec.cmd)(&bin, &["--version"]), Duration::from_secs(5))
            .and_then(|o| (spec.parse_version)(&String::from_utf8_lossy(&o.stdout)));
        if let (Some(v), Ok(mut m)) = (&v, cli_version_cache().lock()) {
            m.insert(bin.clone(), v.clone());
        }
        v
    });
    let (state, detail) = match run_probe_capture(
        &mut (spec.cmd)(&bin, spec.auth_args),
        Duration::from_secs(5),
    ) {
        Some(out) => (spec.classify)(&cli_json_output(&out)),
        None => (
            CliConnectorState::Error,
            Some(format!("{} auth status timed out", spec.bin)),
        ),
    };
    let action_url = (spec.action_url)(state);
    CliConnectorStatus { id: spec.id.into(), state, path: Some(bin), version, detail, action_url }
}

const LARK_PROBE_SPEC: CliProbeSpec = CliProbeSpec {
    id: "lark",
    bin: "lark-cli",
    cmd: lark_cmd,
    parse_version: parse_lark_cli_version,
    auth_args: &["auth", "status", "--json"],
    classify: classify_lark_auth_status,
    action_url: no_action_url,
};

fn probe_lark_status() -> CliConnectorStatus {
    probe_office_cli(&LARK_PROBE_SPEC)
}

// ── dws (DingTalk) probe ──

fn find_dws_cli() -> Option<String> {
    probe_bins(&office_cli_probe_path(), &["dws"])
        .into_iter()
        .find(|d| d.available)
        .and_then(|d| d.path)
}

/// Base dws invocation. No noise-suppression env needed (unlike lark-cli's
/// `_notice` notifiers — dws `config list` shows no equivalent knob and probes
/// showed clean JSON, real-device 2026-07-07).
fn dws_cmd(bin: &str, args: &[&str]) -> Command {
    let mut cmd = sys_cmd(bin);
    cmd.args(args);
    cmd
}

/// "dws version v1.0.47 (b63e1b4, 2026-07-05T16:50:11Z)" → "1.0.47".
fn parse_dws_version(s: &str) -> Option<String> {
    s.split_whitespace()
        .map(|t| t.strip_prefix('v').unwrap_or(t))
        .find(|t| t.contains('.') && t.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .map(str::to_string)
}

fn dws_is_not_enabled_message(msg: &str) -> bool {
    msg.contains("CLI data access is not enabled")
}

/// Pure classifier for `dws auth status` output (`-f` defaults to json).
/// Real shapes (device-verified 2026-07-06/07, v1.0.47) — NOTE they are the
/// opposite of lark-cli's on several axes:
/// - logged out is a SUCCESS envelope, exit 0, stdout:
///   `{"success":true,"authenticated":false,"message":"未登录"}`;
/// - logged in: `{"success":true,"authenticated":true,"token_valid":true,
///   "refresh_token_valid":true,"corp_name":…,"user_name":…,…}` —
///   **`authenticated` is the authorization verdict**;
/// - failures use `{"success":false,"code":…,"message":…}` (official
///   error-codes.md) or the stderr shape `{"error":{category,code,message}}`.
fn classify_dws_auth_status(raw: &str) -> (CliConnectorState, Option<String>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw.trim()) else {
        // Error verdicts must carry a non-empty detail — the UI banner renders
        // off it and "" is falsy in JS (Phase 1 real-device lesson).
        let tail: String = raw.trim().chars().take(200).collect();
        let detail = if tail.is_empty() { "empty output from dws".to_string() } else { tail };
        return (CliConnectorState::Error, Some(detail));
    };
    // stderr error document (login/doctor emit this shape; fed through the
    // same path because cli_json_output falls back to stderr).
    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
        let msg = err
            .get("message")
            .and_then(|s| s.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| "dws reported an unrecognized error".to_string());
        if dws_is_not_enabled_message(&msg) {
            return (CliConnectorState::NotEnabled, Some(msg));
        }
        if err.get("category").and_then(|s| s.as_str()) == Some("auth") {
            return (CliConnectorState::NotAuthorized, None);
        }
        return (CliConnectorState::Error, Some(msg));
    }
    if v.get("success").and_then(|b| b.as_bool()) == Some(false) {
        let msg = v
            .get("message")
            .and_then(|s| s.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("dws reported an error")
            .to_string();
        if dws_is_not_enabled_message(&msg) {
            return (CliConnectorState::NotEnabled, Some(msg));
        }
        return (CliConnectorState::Error, Some(msg));
    }
    match v.get("authenticated").and_then(|b| b.as_bool()) {
        Some(true) => {
            // Defensive: both tokens dead must never render a green card even
            // if `authenticated` still says true (refresh-valid alone is fine
            // — the CLI refreshes on next use).
            let token = v.get("token_valid").and_then(|b| b.as_bool());
            let refresh = v.get("refresh_token_valid").and_then(|b| b.as_bool());
            if token == Some(false) && refresh == Some(false) {
                return (CliConnectorState::NotAuthorized, None);
            }
            let name = v.get("user_name").and_then(|s| s.as_str()).unwrap_or("");
            let corp = v.get("corp_name").and_then(|s| s.as_str()).unwrap_or("");
            let detail = match (name.is_empty(), corp.is_empty()) {
                (false, false) => Some(format!("{name} · {corp}")),
                (false, true) => Some(name.to_string()),
                (true, false) => Some(corp.to_string()),
                (true, true) => None,
            };
            (CliConnectorState::Connected, detail)
        }
        Some(false) => (CliConnectorState::NotAuthorized, None),
        None => (
            CliConnectorState::Error,
            Some("unrecognized auth status output".into()),
        ),
    }
}

fn dws_action_url(state: CliConnectorState) -> Option<String> {
    matches!(state, CliConnectorState::NotEnabled).then(|| DWS_ADMIN_CONSOLE_URL.to_string())
}

const DINGTALK_PROBE_SPEC: CliProbeSpec = CliProbeSpec {
    id: "dingtalk",
    bin: "dws",
    cmd: dws_cmd,
    parse_version: parse_dws_version,
    auth_args: &["auth", "status"],
    classify: classify_dws_auth_status,
    action_url: dws_action_url,
};

/// dws never has a "not configured" state: the OAuth client is built into the
/// binary (no lark-style app binding), so the machine is
/// not_installed → not_authorized → connected (+ not_enabled / error).
fn probe_dingtalk_status() -> CliConnectorStatus {
    probe_office_cli(&DINGTALK_PROBE_SPEC)
}

// ── wecom-cli (WeCom) probe ──

fn find_wecom_cli() -> Option<String> {
    probe_bins(&office_cli_probe_path(), &["wecom-cli"])
        .into_iter()
        .find(|d| d.available)
        .and_then(|d| d.path)
}

/// Base wecom-cli invocation. No update notifier in the source, but logging
/// is opt-in via inherited env (upstream docs: WECOM_CLI_LOG_LEVEL enables
/// stderr logs) — strip it so probe classification never has to fight log
/// noise (the unauthorized verdict is an exact-match stdout sentinel).
fn wecom_cmd(bin: &str, args: &[&str]) -> Command {
    let mut cmd = sys_cmd(bin);
    cmd.args(args).env_remove("WECOM_CLI_LOG_LEVEL");
    cmd
}

/// "wecom-cli 0.1.9" → "0.1.9".
fn parse_wecom_version(s: &str) -> Option<String> {
    s.split_whitespace()
        .find(|t| t.contains('.') && t.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .map(str::to_string)
}

/// Pure classifier for `wecom-cli auth show` output — a THIRD contract shape
/// (real-device 2026-07-07, v0.1.9; source-confirmed, do NOT infer from
/// lark/dws): the unauthorized verdict is the PLAIN TEXT `unauthorized` on
/// stdout with exit 0 (not JSON, not stderr, not nonzero); the authorized
/// verdict is a pretty JSON `{id, create_time}` (id = bound bot). `auth show`
/// only checks the local encrypted credential file — fast, zero network.
fn classify_wecom_auth_show(raw: &str) -> (CliConnectorState, Option<String>) {
    let trimmed = raw.trim();
    if trimmed == "unauthorized" {
        return (CliConnectorState::NotAuthorized, None);
    }
    if trimmed == "authorized" {
        // `auth show --auth-status` variant; tolerated for forward-compat.
        return (CliConnectorState::Connected, None);
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        // Error verdicts must carry a non-empty detail — the UI banner renders
        // off it and "" is falsy in JS (Phase 1 real-device lesson).
        let tail: String = trimmed.chars().take(200).collect();
        let detail = if tail.is_empty() { "empty output from wecom-cli".to_string() } else { tail };
        return (CliConnectorState::Error, Some(detail));
    };
    // `id` is a string in the v0.1.9 source; tolerate a number too — the
    // authorized shape is source-derived and only real-device-anchored at
    // acceptance (sibling `create_time` IS a number).
    let id = match v.get("id") {
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        Some(serde_json::Value::Number(n)) => Some(n.to_string()),
        _ => None,
    };
    match id {
        Some(id) => (CliConnectorState::Connected, Some(format!("Bot {id}"))),
        None => (
            CliConnectorState::Error,
            Some("unrecognized auth show output".into()),
        ),
    }
}

const WECOM_PROBE_SPEC: CliProbeSpec = CliProbeSpec {
    id: "wecom",
    bin: "wecom-cli",
    cmd: wecom_cmd,
    parse_version: parse_wecom_version,
    auth_args: &["auth", "show"],
    classify: classify_wecom_auth_show,
    action_url: no_action_url,
};

/// wecom has neither a config step (QR-scan init auto-provisions the bot) nor
/// a not_enabled gate (no org allowlist; capability tiering by company size is
/// server-side and surfaces per-category at call time, a skill-layer concern):
/// not_installed → not_authorized → connected (+ error).
fn probe_wecom_status() -> CliConnectorStatus {
    probe_office_cli(&WECOM_PROBE_SPEC)
}

/// Probe every registered office CLI connector (lark + dingtalk + wecom).
/// `async`: spawns real probe processes off the UI thread. The probes run in
/// parallel — the UI polls this every 3s during flows, and one hung CLI must
/// not stall the other connectors' cards (each probe is up to 2×5s cold).
#[tauri::command(async)]
fn check_cli_connectors() -> Vec<CliConnectorStatus> {
    reap_finished_cli_children();
    let handles: Vec<(&'static str, std::thread::JoinHandle<CliConnectorStatus>)> =
        CLI_CONNECTORS
            .iter()
            .map(|def| (def.id, std::thread::spawn(def.probe)))
            .collect();
    handles
        .into_iter()
        .map(|(id, h)| {
            h.join().unwrap_or_else(|_| CliConnectorStatus {
                id: id.into(),
                state: CliConnectorState::Error,
                path: None,
                version: None,
                detail: Some("probe thread panicked".into()),
                action_url: None,
            })
        })
        .collect()
}

fn lark_cli_archive_name() -> Result<String, String> {
    // lark-cli uses Go release naming (darwin/linux/windows + amd64/arm64) —
    // distinct from Node's darwin/win + x64 naming in get_platform_arch().
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        return Err("Unsupported platform for lark-cli".to_string());
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "amd64"
    } else {
        return Err("Unsupported architecture for lark-cli".to_string());
    };
    let ext = if cfg!(target_os = "windows") { "zip" } else { "tar.gz" };
    Ok(format!("lark-cli-{LARK_CLI_VERSION}-{platform}-{arch}.{ext}"))
}

/// Download chain mirroring the official npm installer: GitHub Releases
/// first, the public npmmirror binary proxy as the mainland-China fallback.
fn lark_cli_download_urls(archive: &str) -> Vec<String> {
    vec![
        format!("https://github.com/larksuite/cli/releases/download/v{LARK_CLI_VERSION}/{archive}"),
        format!("https://registry.npmmirror.com/-/binary/lark-cli/v{LARK_CLI_VERSION}/{archive}"),
    ]
}

fn expected_lark_checksum(archive: &str) -> Option<&'static str> {
    LARK_CLI_CHECKSUMS
        .iter()
        .find(|(name, _)| *name == archive)
        .map(|(_, hash)| *hash)
}

/// Streamed sha256 of a file as lowercase hex (archives are ~12MB).
fn sha256_file(path: &std::path::Path) -> Result<String, String> {
    use sha2::Digest;
    let mut file = std::fs::File::open(path).map_err(|e| format!("open {}: {}", path.display(), e))?;
    let mut hasher = sha2::Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("read {}: {}", path.display(), e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Everything the generic install pipeline needs for one connector. Phase 2/3
/// (dingtalk / wecom) add a spec, not a copy of the pipeline (dws opted out —
/// its dual-artifact + per-source pin model doesn't fit; it shares the helpers).
struct CliInstallSpec {
    archive: String,
    urls: Vec<String>,
    expected_sha256: &'static str,
    /// Directory of the binary inside the extracted archive, as path segments
    /// relative to the extraction root. lark: flat root (`&[]`); wecom: npm
    /// platform-package layout (`&["package", "bin"]`).
    bin_subdir: &'static [&'static str],
    bin_name: &'static str,
}

fn lark_install_spec() -> Result<CliInstallSpec, String> {
    let archive = lark_cli_archive_name()?;
    let expected_sha256 = expected_lark_checksum(&archive)
        .ok_or_else(|| format!("no pinned checksum for {archive}"))?;
    let urls = lark_cli_download_urls(&archive);
    let bin_name = if cfg!(target_os = "windows") { "lark-cli.exe" } else { "lark-cli" };
    Ok(CliInstallSpec { archive, urls, expected_sha256, bin_subdir: &[], bin_name })
}

/// npm platform suffix for @wecom/cli-<key> (npm os/cpu naming — "win32"/"x64",
/// unlike the Go "windows"/"amd64" scheme lark/dws use).
fn wecom_platform_key() -> Result<&'static str, String> {
    // Explicit arch gate like lark/dws — a silent x64 fallback on an exotic
    // arch would download a checksum-valid but unrunnable binary.
    if !cfg!(target_arch = "aarch64") && !cfg!(target_arch = "x86_64") {
        return Err("Unsupported architecture for wecom-cli".to_string());
    }
    let key = if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "darwin-arm64"
        } else {
            "darwin-x64"
        }
    } else if cfg!(target_os = "linux") {
        if cfg!(target_arch = "aarch64") {
            "linux-arm64"
        } else {
            "linux-x64"
        }
    } else if cfg!(target_os = "windows") {
        if cfg!(target_arch = "aarch64") {
            // Upstream publishes no win32-arm64 package (v0.1.9).
            return Err("wecom-cli has no Windows arm64 build".to_string());
        }
        "win32-x64"
    } else {
        return Err("Unsupported platform for wecom-cli".to_string());
    };
    Ok(key)
}

/// wecom-cli install source = the npm platform package itself (no GitHub
/// releases exist). npmmirror serves byte-identical tarballs (verified
/// 2026-07-07) and is a plain registry mirror — mainland fallback needs no
/// `/-/binary/` special-casing. npmmirror first (same order as dws's npm leg).
fn wecom_install_spec() -> Result<CliInstallSpec, String> {
    let key = wecom_platform_key()?;
    let archive = format!("cli-{key}-{WECOM_CLI_VERSION}.tgz");
    let urls = vec![
        format!("https://registry.npmmirror.com/@wecom/cli-{key}/-/{archive}"),
        format!("https://registry.npmjs.org/@wecom/cli-{key}/-/{archive}"),
    ];
    let expected_sha256 = WECOM_CLI_TARBALL_CHECKSUMS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, hash)| *hash)
        .ok_or_else(|| format!("no pinned checksum for wecom-cli {key}"))?;
    let bin_name = if cfg!(target_os = "windows") { "wecom-cli.exe" } else { "wecom-cli" };
    Ok(CliInstallSpec { archive, urls, expected_sha256, bin_subdir: &["package", "bin"], bin_name })
}

/// curl one URL to `dest` (10s connect / 180s total). Ok(()) on HTTP success.
fn download_to(url: &str, dest: &std::path::Path) -> Result<(), String> {
    let args: Vec<String> = [
        "-fSL",
        "--connect-timeout", "10",
        "--max-time", "180",
        "-o", &dest.to_string_lossy(),
        url,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    match run_curl_probe(&args) {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
        Err(e) => Err(format!("failed to run curl: {e}")),
    }
}

fn verify_sha256(path: &std::path::Path, expected: &str) -> Result<(), String> {
    let actual = sha256_file(path)?;
    if !actual.eq_ignore_ascii_case(expected) {
        return Err(format!(
            "[security] checksum mismatch for {}: expected {expected}, got {actual}",
            path.file_name().and_then(|s| s.to_str()).unwrap_or("archive"),
        ));
    }
    Ok(())
}

/// Extract a tar archive (.tar.gz / .tgz; on Windows bsdtar auto-detects .zip
/// too) into `dest`.
fn extract_tar(archive: &std::path::Path, dest: &std::path::Path) -> Result<(), String> {
    let tar_flag = if cfg!(target_os = "windows") { "-xf" } else { "-xzf" };
    let mut tar = sys_cmd("tar");
    tar.args([
        tar_flag,
        &archive.to_string_lossy(),
        "-C",
        &dest.to_string_lossy(),
    ]);
    let out = tar.output().map_err(|e| format!("failed to run tar: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "Failed to extract {}",
            archive.file_name().and_then(|s| s.to_str()).unwrap_or("archive")
        ));
    }
    Ok(())
}

/// Download → sha256-verify → extract → install one pinned CLI binary into
/// ~/.ultrawork/office-cli/bin. Returns the installed binary path.
fn install_pinned_cli(spec: &CliInstallSpec) -> Result<PathBuf, String> {
    let bin_dir = office_cli_bin_dir();
    std::fs::create_dir_all(&bin_dir).map_err(|e| format!("create {}: {}", bin_dir.display(), e))?;
    // Per-connector temp dir: two install commands may run concurrently (one
    // card each) and must not clobber each other's extraction (review finding).
    let tmp = office_cli_dir().join(format!(".install-tmp-{}", spec.bin_name));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| format!("create {}: {}", tmp.display(), e))?;
    // Everything below cleans up tmp on both success and failure.
    let result = (|| {
        let archive_path = tmp.join(&spec.archive);

        let mut last_err = String::from("no download source succeeded");
        let mut downloaded = false;
        for url in &spec.urls {
            match download_to(url, &archive_path) {
                Ok(()) => {
                    downloaded = true;
                    break;
                }
                Err(e) => last_err = e,
            }
        }
        if !downloaded {
            return Err(format!("Download failed: {last_err}"));
        }

        verify_sha256(&archive_path, spec.expected_sha256)?;
        extract_tar(&archive_path, &tmp)?;

        let mut src = tmp.clone();
        for seg in spec.bin_subdir {
            src = src.join(seg);
        }
        let src = src.join(spec.bin_name);
        let dest = bin_dir.join(spec.bin_name);
        std::fs::copy(&src, &dest).map_err(|e| format!("failed to install binary: {e}"))?;
        set_executable(&dest)?;
        Ok(dest)
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

fn dws_archive_name() -> Result<String, String> {
    // Same Go release naming scheme as lark-cli, without a version prefix.
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        return Err("Unsupported platform for dws".to_string());
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "amd64"
    } else {
        return Err("Unsupported architecture for dws".to_string());
    };
    let ext = if cfg!(target_os = "windows") { "zip" } else { "tar.gz" };
    Ok(format!("dws-{platform}-{arch}.{ext}"))
}

fn expected_dws_checksum(archive: &str) -> Result<&'static str, String> {
    DWS_CLI_CHECKSUMS
        .iter()
        .find(|(name, _)| *name == archive)
        .map(|(_, hash)| *hash)
        .ok_or_else(|| format!("no pinned checksum for {archive}"))
}

/// Install dws + materialize its official mono skill. dws doesn't fit
/// `CliInstallSpec` (deliberately — the shared abstraction is the helpers, not
/// the struct): the pinned release carries TWO artifacts (binary archive +
/// dws-skills.zip), and the mainland-China fallback is the npm tarball whose
/// darwin archives are different bytes from GitHub's — so the GitHub source
/// pins per-file digests and the npm source pins the whole-tarball digest
/// (everything inside is then transitively verified).
fn install_dingtalk_cli() -> Result<PathBuf, String> {
    let bin_dir = office_cli_bin_dir();
    std::fs::create_dir_all(&bin_dir).map_err(|e| format!("create {}: {}", bin_dir.display(), e))?;
    // Per-connector temp dir — see install_pinned_cli.
    let tmp = office_cli_dir().join(".install-tmp-dws");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| format!("create {}: {}", tmp.display(), e))?;
    let result = (|| {
        let archive_name = dws_archive_name()?;
        let bin_name = if cfg!(target_os = "windows") { "dws.exe" } else { "dws" };
        let archive_path = tmp.join(&archive_name);
        let skills_zip = tmp.join("dws-skills.zip");

        // Source 1: pinned GitHub release, per-file digests from checksums.txt.
        let github = (|| -> Result<(), String> {
            let base = format!(
                "https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/v{DWS_CLI_VERSION}"
            );
            download_to(&format!("{base}/{archive_name}"), &archive_path)?;
            verify_sha256(&archive_path, expected_dws_checksum(&archive_name)?)?;
            download_to(&format!("{base}/dws-skills.zip"), &skills_zip)?;
            verify_sha256(&skills_zip, DWS_SKILLS_ZIP_SHA256)?;
            Ok(())
        })();

        if let Err(gh_err) = github {
            // Source 2: npm tarball (npmmirror first for mainland China; the
            // `/-/binary/` proxy does NOT mirror this repo). One download
            // carries the platform archive AND the skills zip.
            let tarball = tmp.join("dws-npm.tgz");
            let mut npm_err = String::from("no npm source succeeded");
            let mut downloaded = false;
            for registry in [
                "https://registry.npmmirror.com",
                "https://registry.npmjs.org",
            ] {
                let url = format!(
                    "{registry}/dingtalk-workspace-cli/-/dingtalk-workspace-cli-{DWS_CLI_VERSION}.tgz"
                );
                match download_to(&url, &tarball) {
                    Ok(()) => {
                        downloaded = true;
                        break;
                    }
                    Err(e) => npm_err = e,
                }
            }
            if !downloaded {
                return Err(format!("Download failed — GitHub: {gh_err}; npm: {npm_err}"));
            }
            verify_sha256(&tarball, DWS_NPM_TARBALL_SHA256)?;
            extract_tar(&tarball, &tmp)?;
            let assets = tmp.join("package").join("assets");
            std::fs::rename(assets.join(&archive_name), &archive_path)
                .map_err(|e| format!("npm tarball missing {archive_name}: {e}"))?;
            std::fs::rename(assets.join("dws-skills.zip"), &skills_zip)
                .map_err(|e| format!("npm tarball missing dws-skills.zip: {e}"))?;
        }

        extract_tar(&archive_path, &tmp)?;
        let dest = bin_dir.join(bin_name);
        std::fs::copy(tmp.join(bin_name), &dest)
            .map_err(|e| format!("failed to install binary: {e}"))?;
        set_executable(&dest)?;

        // Materialize the official mono skill for the dingtalk-assistant thin
        // router: dws has no lark-style embedded `skills read`, and its
        // `skill setup --target` only accepts known agent-home names (the
        // documented `.` is rejected — upstream bug, verified v1.0.47), so we
        // extract the release's dws-skills.zip ourselves. The zip's mono/
        // subdir is the canonical copy (root duplicates it for backcompat).
        let skills_root = office_cli_dir().join("skills");
        let skills_dest = skills_root.join("dws");
        let staging = skills_root.join(".dws-staging");
        let _ = std::fs::remove_dir_all(&staging);
        extract_builtin_zip(&skills_zip, Some("mono"), &staging)?;
        let _ = std::fs::remove_dir_all(&skills_dest);
        std::fs::rename(&staging, &skills_dest)
            .map_err(|e| format!("failed to place dws skill docs: {e}"))?;

        Ok(dest)
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

/// Connector ids with an install currently in flight. A benign double-click
/// must not run two installers against the same per-connector temp dir (the
/// second remove_dir_all would corrupt the first mid-download and surface a
/// scary checksum-mismatch error) — the UI disables the button, but the
/// command stays reentrant at the API level.
static INSTALLS_IN_FLIGHT: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();

/// RAII marker: removes the id from INSTALLS_IN_FLIGHT on drop (any exit path).
struct InstallGuard(String);
impl Drop for InstallGuard {
    fn drop(&mut self) {
        if let Some(m) = INSTALLS_IN_FLIGHT.get() {
            if let Ok(mut s) = m.lock() {
                s.remove(&self.0);
            }
        }
    }
}

fn begin_install(id: &str) -> Result<InstallGuard, String> {
    let m = INSTALLS_IN_FLIGHT.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    let mut s = m.lock().map_err(|_| "install state lock poisoned".to_string())?;
    if !s.insert(id.to_string()) {
        return Err("install already in progress".into());
    }
    Ok(InstallGuard(id.to_string()))
}

fn install_lark_cli() -> Result<PathBuf, String> {
    install_pinned_cli(&lark_install_spec()?)
}

fn install_wecom_cli() -> Result<PathBuf, String> {
    install_pinned_cli(&wecom_install_spec()?)
}

/// One registered office CLI connector: every per-id capability in one row
/// (Phase 3 generalization — the former per-command `match id` dispatch sites
/// each grew a copy of the id list; a new connector now adds a row here and
/// can't compile with a mismatched probe/installer pair).
struct CliConnectorDef {
    id: &'static str,
    probe: fn() -> CliConnectorStatus,
    install: fn() -> Result<PathBuf, String>,
    /// Some(_) only for connectors with an app-binding step (lark's hosted
    /// `config init --new`); dws/wecom bind during their auth flows.
    start_config: Option<fn(Option<String>) -> Result<String, String>>,
    start_auth: fn() -> Result<CliDeviceLogin, String>,
    complete_auth: fn(Option<String>, Option<u64>) -> Result<CliConnectorStatus, String>,
}

/// Registry order = Settings card order (OFFICE_CLI_CONNECTORS mirrors it).
const CLI_CONNECTORS: &[CliConnectorDef] = &[
    CliConnectorDef {
        id: "lark",
        probe: probe_lark_status,
        install: install_lark_cli,
        start_config: Some(start_lark_config),
        start_auth: start_lark_auth,
        complete_auth: complete_lark_auth,
    },
    CliConnectorDef {
        id: "dingtalk",
        probe: probe_dingtalk_status,
        install: install_dingtalk_cli,
        start_config: None,
        start_auth: start_dingtalk_auth,
        complete_auth: complete_dingtalk_auth,
    },
    CliConnectorDef {
        id: "wecom",
        probe: probe_wecom_status,
        install: install_wecom_cli,
        start_config: None,
        start_auth: start_wecom_auth,
        complete_auth: complete_wecom_auth,
    },
];

fn connector_def(id: &str) -> Result<&'static CliConnectorDef, String> {
    CLI_CONNECTORS
        .iter()
        .find(|c| c.id == id)
        .ok_or_else(|| format!("unknown CLI connector: {id}"))
}

/// Install (or repair) an office CLI into ~/.ultrawork/office-cli/bin.
/// Pinned version + pinned sha256; vendor-specific download chains.
#[tauri::command(async)]
fn install_office_cli(id: String) -> Result<CliConnectorStatus, String> {
    let _guard = begin_install(&id)?;
    let def = connector_def(&id)?;
    let dest = (def.install)()?;
    // The binary under this path just changed — drop the cached version label.
    if let Ok(mut m) = cli_version_cache().lock() {
        m.remove(&dest.to_string_lossy().to_string());
    }
    Ok((def.probe)())
}

/// A pending long-lived office-CLI child, keyed by connector id (one per
/// connector): lark `config init --new` and dws `auth login --device` both
/// complete only when the user finishes in the browser, so the child outlives
/// the invoke that spawned it.
struct PendingCliChild {
    child: std::process::Child,
    /// Merged stdout+stderr line channel — Some for flows whose completion
    /// verdict needs the child's output (dws login: the not-enabled error JSON
    /// only exists there); None when completion is observed via the status
    /// probe instead (lark config init).
    lines: Option<std::sync::mpsc::Receiver<String>>,
    /// First time the reaper saw this child exited. Line-carrying children are
    /// normally claimed by complete_office_cli_auth within 500ms of exit; this
    /// grace stamp lets the reaper eventually collect one whose completion
    /// call never came (e.g. openUrl threw between start and complete).
    exited_at: Option<std::time::Instant>,
}

static CLI_CHILD_SLOTS: OnceLock<Mutex<std::collections::HashMap<String, PendingCliChild>>> =
    OnceLock::new();

fn cli_child_slots() -> &'static Mutex<std::collections::HashMap<String, PendingCliChild>> {
    CLI_CHILD_SLOTS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// Park a child in its connector slot, killing (and reaping) any predecessor:
/// two concurrent flows would race on the same CLI config/token store.
fn park_cli_child(id: &str, pending: PendingCliChild) {
    if let Ok(mut slots) = cli_child_slots().lock() {
        if let Some(mut old) = slots.insert(id.to_string(), pending) {
            let _ = old.child.kill();
            let _ = old.child.wait();
        }
    }
}

/// Kill the parked child iff it's still the one with `pid` — never a
/// successor started by a newer invoke.
fn kill_parked_cli_child_if_pid(id: &str, pid: u32) {
    if let Ok(mut slots) = cli_child_slots().lock() {
        if slots.get(id).map(|p| p.child.id()) == Some(pid) {
            if let Some(mut ours) = slots.remove(id) {
                let _ = ours.child.kill();
                let _ = ours.child.wait();
            }
        }
    }
}

/// Hand the line channel to the slot entry iff it's still the child with
/// `pid`. Returns false when superseded (our child was already killed).
fn attach_cli_child_lines(id: &str, pid: u32, rx: std::sync::mpsc::Receiver<String>) -> bool {
    if let Ok(mut slots) = cli_child_slots().lock() {
        if let Some(p) = slots.get_mut(id) {
            if p.child.id() == pid {
                p.lines = Some(rx);
                return true;
            }
        }
    }
    false
}

/// Reap completed children (called from the status probe, which the UI polls
/// while waiting for flows — a natural reap point). Probe-observed entries
/// (lines: None, lark config init) are reaped as soon as they exit. Entries
/// WITH a line channel belong to a pending `complete_office_cli_auth` call
/// that claims them within 500ms of exit — but if that call never comes (the
/// hook's openUrl threw between start and complete), the child would linger
/// forever; a 60s post-exit grace lets the legit claim win while still
/// collecting abandoned ones.
fn reap_finished_cli_children() {
    if let Ok(mut slots) = cli_child_slots().lock() {
        slots.retain(|_, p| {
            let exited = matches!(p.child.try_wait(), Ok(Some(_)) | Err(_));
            if !exited {
                return true;
            }
            if p.lines.is_none() {
                return false; // try_wait already reaped it
            }
            match p.exited_at {
                None => {
                    p.exited_at = Some(std::time::Instant::now());
                    true
                }
                Some(t) => t.elapsed() < Duration::from_secs(60),
            }
        });
    }
}

/// First `https://` token in an output line that carries `marker` as a query
/// param — the hosted pairing/verification URL. Pure. Serves lark `config
/// init` + the dws device-flow box (`user_code=`) and the wecom QR page
/// (`scode=`).
fn find_marked_url(line: &str, marker: &str) -> Option<String> {
    let start = line.find("https://")?;
    // URLs are pure ASCII — stopping at any non-ASCII char keeps a
    // box-drawing border glyph (`│`) out of the token even if the CLI ever
    // renders it flush against the URL.
    let token: String = line[start..]
        .chars()
        .take_while(|c| !c.is_whitespace() && c.is_ascii())
        .collect();
    if token.contains(marker) { Some(token) } else { None }
}

fn find_user_code_url(line: &str) -> Option<String> {
    find_marked_url(line, "user_code=")
}

fn spawn_line_reader(
    stream: impl std::io::Read + Send + 'static,
    tx: std::sync::mpsc::Sender<String>,
) {
    std::thread::spawn(move || {
        use std::io::BufRead;
        let reader = std::io::BufReader::new(stream);
        // Keep draining to EOF even after the receiver is gone — a blocked
        // pipe would stall the long-lived child mid-flow.
        for line in reader.lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
}

/// Kick off the connector's app-binding flow and return the hosted setup URL.
/// Only lark has one; dws/wecom bind during their auth flows (built-in OAuth
/// client / QR-scan init) — the UI never shows not_configured for them, so
/// reaching the None arm is a wiring bug.
#[tauri::command(async)]
fn start_office_cli_config(id: String, lang: Option<String>) -> Result<String, String> {
    let def = connector_def(&id)?;
    let Some(start) = def.start_config else {
        return Err(format!("{id} needs no app configuration"));
    };
    start(lang)
}

/// `lark-cli config init --new`: returns the hosted setup URL from its output.
/// The child keeps running (it completes the local config write only when the
/// user finishes in the browser); the UI polls `check_cli_connectors` to
/// observe completion.
fn start_lark_config(lang: Option<String>) -> Result<String, String> {
    let bin = find_lark_cli().ok_or("lark-cli is not installed")?;

    let mut cmd = lark_cmd(&bin, &["config", "init", "--new"]);
    if let Some(l) = lang.as_deref().filter(|l| !l.is_empty()) {
        cmd.args(["--lang", l]);
    }
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to start lark-cli: {e}"))?;

    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Some(out) = child.stdout.take() {
        spawn_line_reader(out, tx.clone());
    }
    if let Some(err) = child.stderr.take() {
        spawn_line_reader(err, tx.clone());
    }
    drop(tx);

    // Park the child in the slot IMMEDIATELY (pipes already taken): storing
    // early means a second invoke always finds (and kills) this child rather
    // than both slipping past an empty slot (double-click race). Completion is
    // observed via the status probe, so no line channel is attached.
    let child_pid = child.id();
    park_cli_child("lark", PendingCliChild { child, lines: None, exited_at: None });
    // From here on, the child is owned by the slot; clean up via the slot with
    // a pid guard so we never kill a successor started by a newer invoke.
    let kill_ours = || kill_parked_cli_child_if_pid("lark", child_pid);

    let deadline = std::time::Instant::now() + Duration::from_secs(25);
    let mut tail: Vec<String> = Vec::new();
    loop {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        match rx.recv_timeout(deadline - now) {
            Ok(line) => {
                if let Some(url) = find_user_code_url(&line) {
                    // Child stays parked in the slot: it completes the local
                    // config write only when the user finishes in the browser.
                    return Ok(url);
                }
                // Keep a short non-QR tail for the error message.
                if !line.trim().is_empty() && !line.contains('█') {
                    tail.push(line.trim().to_string());
                    if tail.len() > 5 {
                        tail.remove(0);
                    }
                }
            }
            // Disconnected = both streams hit EOF (process exited early).
            Err(_) => break,
        }
    }
    kill_ours();
    Err(format!(
        "config init did not produce a setup URL: {}",
        tail.join(" / ")
    ))
}

#[derive(Debug, Serialize)]
struct CliDeviceLogin {
    /// lark: required resume handle for `auth login --device-code …`.
    /// dingtalk: None — the single blocking `auth login --device` child parked
    /// in the slot IS the flow; completion waits on it instead.
    device_code: Option<String>,
    user_code: Option<String>,
    verification_uri: Option<String>,
    verification_uri_complete: Option<String>,
    expires_in: Option<u64>,
    interval: Option<u64>,
}

/// Pure parser for `lark-cli auth login --no-wait --json`. Top-level OAuth
/// device-flow fields (json tags confirmed in the binary); if real-device
/// acceptance reveals a different nesting, the missing-device_code error below
/// fails loudly and the fix is local.
fn parse_lark_device_login(stdout: &str) -> Result<CliDeviceLogin, String> {
    let v: serde_json::Value = serde_json::from_str(stdout.trim())
        .map_err(|_| format!("unparseable auth login output: {}", stdout.trim().chars().take(200).collect::<String>()))?;
    if v.get("ok").and_then(|b| b.as_bool()) == Some(false) {
        let msg = v
            .pointer("/error/message")
            .and_then(|s| s.as_str())
            .unwrap_or("auth login failed");
        return Err(msg.to_string());
    }
    let s = |k: &str| -> Option<String> { v.get(k).and_then(|x| x.as_str()).map(str::to_string) };
    let n = |k: &str| -> Option<u64> { v.get(k).and_then(|x| x.as_u64()) };
    Ok(CliDeviceLogin {
        device_code: Some(s("device_code").ok_or("missing device_code in auth login output")?),
        user_code: s("user_code"),
        // Real shape (device-verified 2026-07-06, v1.0.65): the field is
        // `verification_url` and it already embeds the user_code — the
        // `verification_uri`/`_complete` spellings (json tags of another
        // struct in the binary) are kept as fallbacks.
        verification_uri: s("verification_url").or_else(|| s("verification_uri")),
        verification_uri_complete: s("verification_uri_complete"),
        expires_in: n("expires_in"),
        interval: n("interval"),
    })
}

/// Initiate the OAuth device flow. Returns the verification URL (+ resume
/// data); the UI opens the URL, then calls `complete_office_cli_auth`.
#[tauri::command(async)]
fn start_office_cli_auth(id: String) -> Result<CliDeviceLogin, String> {
    (connector_def(&id)?.start_auth)()
}

/// Parameters for one hosted blocking-child flow (Phase 3 generalization —
/// the dws and wecom starters are the same skeleton around different CLIs).
struct ParkedFlowSpec {
    /// Connector id — the child slot key.
    id: &'static str,
    /// Program label for error messages ("dws" / "wecom-cli").
    bin_label: &'static str,
    /// Marker query param that distinguishes the hosted verification URL from
    /// any other URL in the output (dws: `user_code=`; wecom: `scode=`).
    url_marker: &'static str,
    /// Whether the marker's value is a human pairing code worth surfacing
    /// (dws user_code) or an opaque session token (wecom scode).
    marker_is_user_code: bool,
    expires_in: u64,
    interval: u64,
}

/// Shared skeleton for CLIs whose auth is ONE blocking child (no
/// `--no-wait`/resume machinery): spawn, park in the slot (double-click race:
/// park first, scrape later), scrape the marker URL from merged stdout+stderr,
/// and hand the line channel to the slot for `complete_parked_cli_auth`.
fn start_parked_device_flow(mut cmd: Command, spec: &ParkedFlowSpec) -> Result<CliDeviceLogin, String> {
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to start {}: {e}", spec.bin_label))?;

    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Some(out) = child.stdout.take() {
        spawn_line_reader(out, tx.clone());
    }
    if let Some(err) = child.stderr.take() {
        spawn_line_reader(err, tx.clone());
    }
    drop(tx);

    let child_pid = child.id();
    park_cli_child(spec.id, PendingCliChild { child, lines: None, exited_at: None });

    let deadline = std::time::Instant::now() + Duration::from_secs(25);
    let mut tail: Vec<String> = Vec::new();
    loop {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        match rx.recv_timeout(deadline - now) {
            Ok(line) => {
                if let Some(url) = find_marked_url(&line, spec.url_marker) {
                    let user_code = if spec.marker_is_user_code {
                        url.split(spec.url_marker)
                            .nth(1)
                            .map(|s| s.split('&').next().unwrap_or(s).to_string())
                    } else {
                        None
                    };
                    // Hand the channel over for completion parsing — unless a
                    // newer flow superseded us (it killed our child already).
                    if !attach_cli_child_lines(spec.id, child_pid, rx) {
                        return Err("authorization flow superseded".into());
                    }
                    return Ok(CliDeviceLogin {
                        device_code: None,
                        user_code,
                        verification_uri: Some(url),
                        verification_uri_complete: None,
                        // The child re-bounds completion itself, so constants
                        // are fine here (dws box: 900s; wecom QR: 300s).
                        expires_in: Some(spec.expires_in),
                        interval: Some(spec.interval),
                    });
                }
                // Keep a short non-QR tail for the error message (wecom's
                // Dense1x2 QR rows can be pure ▀/▄ without any █).
                if !line.trim().is_empty()
                    && !line.chars().any(|c| matches!(c, '█' | '▀' | '▄'))
                {
                    tail.push(line.trim().to_string());
                    if tail.len() > 5 {
                        tail.remove(0);
                    }
                }
            }
            Err(_) => break, // both streams EOF (process exited early)
        }
    }
    kill_parked_cli_child_if_pid(spec.id, child_pid);
    Err(format!(
        "device flow did not produce a verification URL: {}",
        tail.join(" / ")
    ))
}

/// dws device flow. Contract is nothing like lark's (real-device 2026-07-06):
/// no `--no-wait` — `auth login --device` is ONE blocking child that prints a
/// human box to STDERR (`-f json` does NOT apply to this flow), polls the
/// token endpoint every 5s, exchanges the token, and only then checks the
/// org's CLI-access switch.
fn start_dingtalk_auth() -> Result<CliDeviceLogin, String> {
    let bin = find_dws_cli().ok_or("dws is not installed")?;
    start_parked_device_flow(
        dws_cmd(&bin, &["auth", "login", "--device", "--no-browser"]),
        &ParkedFlowSpec {
            id: "dingtalk",
            bin_label: "dws",
            url_marker: "user_code=",
            marker_is_user_code: true,
            // Real-device: the stderr box says 900s / 5s poll.
            expires_in: 900,
            interval: 5,
        },
    )
}

/// wecom "auth" = QR-scan bot binding: `init --noninteractive --no-open` is
/// ONE blocking child that prints the QR-page URL to STDOUT (cliclack frame
/// noise on stderr — opposite stream from dws, real-device 2026-07-07), polls
/// every 3s for 300s, then exchanges + verifies + persists the credentials
/// itself. Scanning auto-provisions the bot — the app never sees a secret.
fn start_wecom_auth() -> Result<CliDeviceLogin, String> {
    let bin = find_wecom_cli().ok_or("wecom-cli is not installed")?;
    start_parked_device_flow(
        wecom_cmd(&bin, &["init", "--noninteractive", "--no-open"]),
        &ParkedFlowSpec {
            id: "wecom",
            bin_label: "wecom-cli",
            url_marker: "scode=",
            marker_is_user_code: false,
            // Source-pinned: QR_POLL 3s / timeout 300s (v0.1.9 qrcode.rs).
            expires_in: 300,
            interval: 3,
        },
    )
}

fn start_lark_auth() -> Result<CliDeviceLogin, String> {
    let bin = find_lark_cli().ok_or("lark-cli is not installed")?;
    // --recommend requests only auto-approve scopes. Real-device finding
    // 2026-07-06: `--domain all` routes the hosted page into a scope-
    // enablement REVIEW application on re-auth (audit flow, human approval,
    // no token issued) instead of a plain confirm — connector-level auth must
    // stay friction-free; missing domains are granted incrementally at task
    // time by the skill (`auth login --domain <x>`, lark-shared guidance).
    let out = run_probe_capture(
        &mut lark_cmd(&bin, &["auth", "login", "--recommend", "--no-wait", "--json"]),
        Duration::from_secs(30),
    )
    .ok_or("lark-cli auth login timed out")?;
    parse_lark_device_login(&cli_json_output(&out))
}

/// String-typed convenience over [`run_probe_capture`] for long-running calls
/// whose output the caller inspects on failure (device-flow token polling).
fn run_streaming(cmd: &mut Command, timeout: Duration) -> Option<(bool, String, String)> {
    let out = run_probe_capture(cmd, timeout)?;
    Some((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// Complete the device flow: blocks until authorization finishes, bounded by
/// the device code's own expiry. lark resumes via `--device-code`; dingtalk
/// and wecom wait on their parked children.
#[tauri::command(async)]
fn complete_office_cli_auth(
    id: String,
    device_code: Option<String>,
    expires_in: Option<u64>,
) -> Result<CliConnectorStatus, String> {
    (connector_def(&id)?.complete_auth)(device_code, expires_in)
}

fn complete_lark_auth(
    device_code: Option<String>,
    expires_in: Option<u64>,
) -> Result<CliConnectorStatus, String> {
    let device_code = device_code.ok_or("missing device code")?;
    let bin = find_lark_cli().ok_or("lark-cli is not installed")?;
    let timeout = Duration::from_secs(expires_in.unwrap_or(300).min(900) + 30);
    let (ok, stdout, stderr) = run_streaming(
        &mut lark_cmd(&bin, &["auth", "login", "--device-code", &device_code, "--json"]),
        timeout,
    )
    .ok_or("authorization polling timed out")?;
    classify_complete_auth(ok, &stdout, &stderr)?;
    Ok(probe_lark_status())
}

/// Parameters for waiting out one parked blocking-child auth flow.
struct ParkedCompleteSpec {
    id: &'static str,
    /// Brand name for user-facing error messages ("DingTalk" / "WeCom").
    display: &'static str,
    /// Cap on the caller-provided expiry (mirror of the CLI's own timeout).
    max_expires: u64,
    /// Post-success hook (dws: warm the schema cache; wecom: nothing).
    on_success: fn(),
    /// Failure verdict over the child's captured output lines. A Some(state)
    /// verdict becomes a GUIDED status card (not an Err) — return Some ONLY
    /// for guided states like NotEnabled, never for Error.
    classify_failure: fn(&[String]) -> (Option<CliConnectorState>, String),
    /// Deep link attached to a guided verdict (dws: admin console).
    guided_action_url: Option<&'static str>,
    probe: fn() -> CliConnectorStatus,
}

/// Wait for the parked child. Success = exit 0; failure is classified from
/// the captured output.
///
/// The child stays IN the slot for the whole wait (polled through the lock,
/// pid-guarded) and is only claimed once it exits: app shutdown drains the
/// slots and must be able to kill a still-polling login (review finding — an
/// owned child would survive quit and race the next launch's flow).
fn complete_parked_cli_auth(
    spec: &ParkedCompleteSpec,
    expires_in: Option<u64>,
) -> Result<CliConnectorStatus, String> {
    let pid = cli_child_slots()
        .lock()
        .ok()
        .and_then(|slots| slots.get(spec.id).map(|p| p.child.id()))
        .ok_or_else(|| {
            format!("no pending {} authorization — click Authorize again", spec.display)
        })?;
    let deadline = std::time::Instant::now()
        + Duration::from_secs(expires_in.unwrap_or(spec.max_expires).min(spec.max_expires) + 30);
    let (status, mut pending) = loop {
        {
            let mut slots = cli_child_slots()
                .lock()
                .map_err(|_| "connector state lock poisoned".to_string())?;
            let Some(p) = slots.get_mut(spec.id) else {
                // Drained by shutdown or killed by a superseding flow.
                return Err("authorization was cancelled".into());
            };
            if p.child.id() != pid {
                return Err("authorization flow superseded".into());
            }
            match p.child.try_wait() {
                Ok(Some(st)) => {
                    let pending = slots.remove(spec.id).expect("entry checked above");
                    break (st, pending);
                }
                Ok(None) => {}
                Err(e) => return Err(format!("wait on {} auth child: {e}", spec.display)),
            }
        }
        if std::time::Instant::now() >= deadline {
            kill_parked_cli_child_if_pid(spec.id, pid);
            return Err("authorization polling timed out".into());
        }
        std::thread::sleep(Duration::from_millis(500));
    };
    // Drain what the line readers captured. They hit EOF and drop their
    // senders once the child dies, so recv keeps yielding until Disconnected;
    // the generous per-recv timeout only bounds a stalled reader thread
    // (a 300ms gap once truncated the tail error JSON in review analysis).
    let mut lines: Vec<String> = Vec::new();
    if let Some(rx) = pending.lines.take() {
        while let Ok(line) = rx.recv_timeout(Duration::from_secs(2)) {
            lines.push(line);
        }
    }
    if status.success() {
        (spec.on_success)();
        return Ok((spec.probe)());
    }
    match (spec.classify_failure)(&lines) {
        (Some(guided), detail) => {
            let mut st = (spec.probe)();
            st.state = guided;
            st.detail = Some(detail);
            st.action_url = spec.guided_action_url.map(str::to_string);
            Ok(st)
        }
        (None, msg) => Err(msg),
    }
}

/// Warm the dws tool cache off-thread so `dws schema` self-introspection is
/// populated (real-device: 3 stub entries before refresh, 24 products after).
/// Best-effort, single-flight — repeated re-auth must not pile up 120s
/// subprocesses.
fn dws_warm_schema_cache() {
    static REFRESH_IN_FLIGHT: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if let Some(bin) = find_dws_cli() {
        if !REFRESH_IN_FLIGHT.swap(true, std::sync::atomic::Ordering::SeqCst) {
            std::thread::spawn(move || {
                let _ = run_probe(&mut dws_cmd(&bin, &["cache", "refresh"]), Duration::from_secs(120));
                REFRESH_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
            });
        }
    }
}

fn no_post_auth() {}

/// Wait for the parked `dws auth login --device` child. Success = exit 0
/// (stdout JSON `{"success":true,"message":"登录成功",…}`); failure surfaces on
/// stderr as a human block + pretty-printed error JSON, whose one special case
/// — the org's CLI-access switch being off — becomes the GUIDED not_enabled
/// state instead of an error (real-device 2026-07-07).
fn complete_dingtalk_auth(
    _device_code: Option<String>,
    expires_in: Option<u64>,
) -> Result<CliConnectorStatus, String> {
    complete_parked_cli_auth(
        &ParkedCompleteSpec {
            id: "dingtalk",
            display: "DingTalk",
            max_expires: 900,
            on_success: dws_warm_schema_cache,
            classify_failure: classify_dws_login_failure,
            guided_action_url: Some(DWS_ADMIN_CONSOLE_URL),
            probe: probe_dingtalk_status,
        },
        expires_in,
    )
}

/// Wait for the parked `wecom-cli init --noninteractive` child. Success =
/// exit 0 (the CLI verified the credentials against the server and persisted
/// them itself); failure = anyhow `Error: <中文>` on stderr + exit 1 (QR
/// expiry after 300s, credential verification failure — both plain errors,
/// no guided state: wecom has no org allowlist gate).
fn complete_wecom_auth(
    _device_code: Option<String>,
    expires_in: Option<u64>,
) -> Result<CliConnectorStatus, String> {
    complete_parked_cli_auth(
        &ParkedCompleteSpec {
            id: "wecom",
            display: "WeCom",
            max_expires: 300,
            on_success: no_post_auth,
            classify_failure: classify_wecom_init_failure,
            guided_action_url: None,
            probe: probe_wecom_status,
        },
        expires_in,
    )
}

/// Failure verdict for the wecom init child: prefer the terminal anyhow
/// `Error: <msg>` line; otherwise the last non-noise lines (QR block glyphs
/// █▀▄ and cliclack frame glyphs filtered out). Never a guided state.
fn classify_wecom_init_failure(lines: &[String]) -> (Option<CliConnectorState>, String) {
    let kept: Vec<&str> = lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| {
            !l.is_empty()
                && !l.chars().any(|c| matches!(c, '█' | '▀' | '▄'))
                && !l.starts_with(['┌', '│', '└', '├', '╰', '◆', '◇', '●', '○'])
        })
        .collect();
    let msg = kept
        .iter()
        .rev()
        .find_map(|l| l.strip_prefix("Error:").map(|m| m.trim().to_string()))
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| {
            let tail = kept[kept.len().saturating_sub(3)..].join(" / ");
            if tail.is_empty() { "wecom-cli init failed without output".to_string() } else { tail }
        });
    (None, msg)
}

/// Last parseable JSON object in a line-buffered output blob: the dws error
/// JSON is pretty-printed across multiple lines at the TAIL of stderr, after
/// the human progress/warning block — try each suffix that starts at a
/// `{`-opening line, last first.
fn last_json_object(lines: &[String]) -> Option<serde_json::Value> {
    for (i, l) in lines.iter().enumerate().rev() {
        if l.trim_start().starts_with('{') {
            let cand = lines[i..].join("\n");
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&cand) {
                return Some(v);
            }
        }
    }
    None
}

/// Verdict for a failed `dws auth login --device` child (real-device shapes,
/// v1.0.47): the cli_not_enabled case exits 2 with
/// `{"error":{"category":"auth","code":2,"message":"device authorization
/// failed: CLI data access is not enabled for this organization, …"}}`,
/// preceded by a human block naming the org's super admin (worth surfacing —
/// the user must know WHO to ask). Anything else is a plain error message.
fn classify_dws_login_failure(lines: &[String]) -> (Option<CliConnectorState>, String) {
    let msg = last_json_object(lines)
        .as_ref()
        .and_then(|v| v.pointer("/error/message"))
        .and_then(|s| s.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            // Last 3 non-noise lines, original order.
            let kept: Vec<&str> = lines
                .iter()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty() && !l.contains('█'))
                .collect();
            let joined = kept[kept.len().saturating_sub(3)..].join(" / ");
            if joined.is_empty() { "dws login failed without output".to_string() } else { joined }
        });
    if dws_is_not_enabled_message(&msg) {
        let admin = lines
            .iter()
            .map(|l| l.trim())
            .find(|l| l.contains("组织主管理员") || l.to_lowercase().contains("super admin"));
        let detail = match admin {
            Some(a) => format!("{msg}\n{a}"),
            None => msg,
        };
        return (Some(CliConnectorState::NotEnabled), detail);
    }
    (None, msg)
}

/// Pure verdict for `auth login --device-code` output: Ok when the flow
/// completed, Err(message) otherwise. Real-device finding 2026-07-06: when
/// some requested scopes aren't enabled on the app (we ask --domain all; a
/// fresh hosted app only has the basics), the CLI COMPLETES the authorization,
/// reports event:"authorization_complete" with granted/missing lists on
/// stderr, and still exits nonzero — that's a success for the connector; the
/// status probe is the truth, and missing domains are granted incrementally at
/// runtime by the skill (lark-shared guidance).
fn classify_complete_auth(exit_ok: bool, stdout: &str, stderr: &str) -> Result<(), String> {
    if exit_ok {
        return Ok(());
    }
    // Error JSON arrives on stderr (see cli_json_output) — pick the
    // populated stream first.
    let raw = if stdout.trim().is_empty() { stderr } else { stdout };
    let v = serde_json::from_str::<serde_json::Value>(raw.trim()).ok();
    let auth_complete = v
        .as_ref()
        .and_then(|v| v.get("event"))
        .and_then(|s| s.as_str())
        == Some("authorization_complete");
    if auth_complete {
        return Ok(());
    }
    Err(v
        .and_then(|v| {
            v.pointer("/error/message")
                .and_then(|s| s.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| raw.trim().chars().take(300).collect()))
}

/// Resolve the canonical (user-local) path of a sidecar. After
/// ensure_sidecar_copies has run, every known sidecar lives at
/// ~/.ultrawork/sidecars/<name>. The bundled source is a fallback for the
/// edge case where the copy hasn't happened yet (e.g. install-time race).
fn resolve_sidecar_path(name: &str) -> Result<String, String> {
    let canonical = user_sidecar_path(name);
    if canonical.exists() {
        return Ok(canonical.to_string_lossy().to_string());
    }
    if let Some(source) = source_sidecar_path(name) {
        return Ok(source.to_string_lossy().to_string());
    }
    Err(format!("Sidecar binary not found for: {}", name))
}

#[tauri::command]
fn get_sidecar_path(name: String) -> Result<String, String> {
    resolve_sidecar_path(&name)
}

const MANAGED_MCP_ENV_KEYS: &[&str] = &[
    "ULTRAWORK_BRAND_CONTEXT", "ULTRAWORK_BRAND_CONTEXT_FILE", "ULTRAWORK_BRAND_MANAGED",
    "ULTRAWORK_APP_ROOT", "ULTRAWORK_SKILLS_DIR", "OPENCODE_APP_NAME",
    "ACP_CLIENT_PORT", "KB_PORT", "GATEWAY_PORT", "OPENCODE_BASE_URL",
    "ULTRAWORK_SIDECAR_USERNAME", "ULTRAWORK_SIDECAR_PASSWORD", "OPENCODE_SERVER_PASSWORD",
    "ACP_DATA_DIR", "TEAM_SESSIONS_FILE", "ORCHESTRATOR_DATA_DIR", "ULTRAWORK_WORKTREES_DIR",
];

/// Only the application's two MCP subcommands are managed. User-defined MCP
/// servers keep their environment and commands untouched.
fn normalize_managed_mcp_entry(
    config: &mut serde_json::Value,
    canonical: &std::collections::HashMap<&str, String>,
    context_file: &std::path::Path,
) -> bool {
    let Some(object) = config.as_object_mut() else { return false };
    let Some(command) = object.get("command").and_then(|v| v.as_array()) else { return false };
    let Some(executable) = command.first().and_then(|v| v.as_str()) else { return false };
    let basename = executable.rsplit(['/', '\\']).next().unwrap_or("");
    let basename = basename.strip_suffix(".exe").unwrap_or(basename);
    let known = [("knowledge-sidecar", "mcp-stdio"), ("acp-client", "delegate-mcp")];
    let Some((name, subcommand)) = known.into_iter().find(|(name, sub)| {
        (basename == *name || basename.starts_with(&format!("{name}-")))
            && command.get(1).and_then(|v| v.as_str()) == Some(*sub)
    }) else { return false };
    let Some(path) = canonical.get(name) else { return false };
    let mut rebuilt = vec![serde_json::Value::String(path.clone()), serde_json::Value::String(subcommand.into())];
    let mut iter = command.iter().skip(2);
    while let Some(arg) = iter.next() {
        if arg.as_str() == Some("--brand-context") { let _ = iter.next(); }
        else { rebuilt.push(arg.clone()); }
    }
    rebuilt.push(serde_json::Value::String("--brand-context".into()));
    rebuilt.push(serde_json::Value::String(context_file.to_string_lossy().into_owned()));
    object.insert("command".into(), serde_json::Value::Array(rebuilt));
    if let Some(environment) = object.get_mut("environment").and_then(|v| v.as_object_mut()) {
        for key in MANAGED_MCP_ENV_KEYS { environment.remove(*key); }
        if environment.is_empty() { object.remove("environment"); }
    }
    true
}

fn managed_mcp_canonical_paths() -> std::collections::HashMap<&'static str, String> {
    KNOWN_SIDECAR_NAMES.iter().map(|&name| (name, user_sidecar_path(name).to_string_lossy().into_owned())).collect()
}

/// Migrate any pre-existing MCP entries to the canonical ~/.ultrawork/sidecars/<name>
/// path. Recognises both the dev-tree basename (`<name>-<target>`) and the
/// production basename Tauri uses (`<name>`). Anything not recognisable as a
/// managed sidecar is left alone.
fn canonicalize_sidecar_mcp_paths() -> Result<(), String> {
    let canonical = managed_mcp_canonical_paths();
    let context_file = brand::context_file().ok_or("Managed MCP context is unavailable")?;
    modify_global_opencode_json(|root| {
        if let Some(mcp) = root.get_mut("mcp").and_then(|v| v.as_object_mut()) {
            for cfg in mcp.values_mut() { normalize_managed_mcp_entry(cfg, &canonical, &context_file); }
        }
        Ok(())
    })
}

/// Port env vars that older builds baked into `opencode.json`'s MCP entries.
/// opencode merges `{...process.env, ...mcp.environment}` when spawning a local
/// MCP (vendor `mcp/index.ts`), so `mcp.environment` *overrides* the env we hand
/// the parent — a stale `"4099"` here would outrank the port we actually chose.
const PERSISTED_PORT_ENV_KEYS: &[&str] = &["ACP_CLIENT_PORT"];

/// Pure core of `strip_persisted_sidecar_ports`. Returns how many keys it dropped.
///
/// Only the keys in `PERSISTED_PORT_ENV_KEYS` are touched; any other user-set
/// environment entry is left alone, and an `environment` map emptied by this
/// migration is dropped entirely so the config reads clean.
fn strip_persisted_ports_from(root: &mut serde_json::Value) -> usize {
    let Some(mcp) = root.get_mut("mcp").and_then(|m| m.as_object_mut()) else {
        return 0;
    };
    let mut dropped = 0;
    for (name, cfg) in mcp.iter_mut() {
        let Some(cfg_obj) = cfg.as_object_mut() else { continue };
        let Some(env) = cfg_obj.get_mut("environment").and_then(|e| e.as_object_mut()) else {
            continue;
        };
        for &key in PERSISTED_PORT_ENV_KEYS {
            if env.remove(key).is_some() {
                println!("[sidecar-mcp] migrate: dropped stale {} from mcp.{}", key, name);
                dropped += 1;
            }
        }
        if env.is_empty() {
            cfg_obj.remove("environment");
        }
    }
    dropped
}

/// Remove baked-in ports from persisted MCP entries. The shim inherits the
/// correct port from its opencode parent's env, so dropping the key is the fix
/// (not rewriting it to today's value — that would just re-stale tomorrow).
fn strip_persisted_sidecar_ports() -> Result<(), String> {
    modify_global_opencode_json(|root| {
        strip_persisted_ports_from(root);
        Ok(())
    })
}

/// OpenCode writes JSONC (including trailing commas) when PATCH updates this
/// file. Replace comments with whitespace, never text deletion: `1/*x*/2` must
/// remain invalid rather than silently becoming `12`. Strings and their escapes
/// are opaque, so URLs, Windows paths and literal comment markers survive.
fn parse_opencode_jsonc(content: &str) -> Result<serde_json::Value, String> {
    let source = content.as_bytes();
    let mut json = source.to_vec();
    let mut i = if source.starts_with(&[0xef, 0xbb, 0xbf]) {
        json[..3].fill(b' ');
        3
    } else { 0 };
    let mut in_string = false;
    let mut escaped = false;
    while i < source.len() {
        let byte = source[i];
        if in_string {
            if escaped { escaped = false; }
            else if byte == b'\\' { escaped = true; }
            else if byte == b'"' { in_string = false; }
            i += 1;
        } else if byte == b'"' {
            in_string = true;
            i += 1;
        } else if byte == b'/' && source.get(i + 1) == Some(&b'/') {
            while i < source.len() && source[i] != b'\n' && source[i] != b'\r' {
                json[i] = b' ';
                i += 1;
            }
        } else if byte == b'/' && source.get(i + 1) == Some(&b'*') {
            let start = i;
            json[i..i + 2].fill(b' ');
            i += 2;
            while i + 1 < source.len() && !(source[i] == b'*' && source[i + 1] == b'/') {
                if source[i] != b'\n' && source[i] != b'\r' { json[i] = b' '; }
                i += 1;
            }
            if i + 1 >= source.len() {
                return Err(format!("Unterminated JSONC block comment at byte {start}"));
            }
            json[i..i + 2].fill(b' ');
            i += 2;
        } else {
            i += 1;
        }
    }
    if in_string { return Err("Unterminated JSONC string".into()); }

    // Comments are now whitespace. Only a comma after a value may be trailing;
    // retaining commas after openers/commas/colons lets serde reject `{,}`,
    // `[1,,]` and similar malformed documents instead of repairing them.
    in_string = false;
    escaped = false;
    let mut previous = None;
    for i in 0..json.len() {
        let byte = json[i];
        if in_string {
            if escaped { escaped = false; }
            else if byte == b'\\' { escaped = true; }
            else if byte == b'"' { in_string = false; previous = Some(byte); }
        } else if byte == b'"' {
            in_string = true;
        } else if !byte.is_ascii_whitespace() {
            if byte == b',' && previous.is_some_and(|b| ![b'{', b'[', b',', b':'].contains(&b)) {
                let next = json[i + 1..].iter().copied().find(|b| !b.is_ascii_whitespace());
                if matches!(next, Some(b'}' | b']')) { json[i] = b' '; }
            }
            previous = Some(byte);
        }
    }
    serde_json::from_slice(&json).map_err(|error| error.to_string())
}

fn read_opencode_json_at(path: &std::path::Path) -> Result<serde_json::Value, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({})),
        Err(error) => return Err(format!("Failed to read {}: {error}", path.display())),
    };
    let root = parse_opencode_jsonc(&content)
        .map_err(|error| format!("Invalid JSONC in {}: {error}", path.display()))?;
    if !root.is_object() { return Err(format!("{} root is not an object", path.display())); }
    Ok(root)
}

fn read_global_opencode_json() -> Result<serde_json::Value, String> {
    read_opencode_json_at(&global_opencode_json_path())
}

// Atomic write: serialize to a per-writer .tmp file, then rename over the target.
// rename(2) is atomic on the same filesystem, so readers never see a partial file.
// Including pid + nanos in the tmp filename means two writers (e.g. Ultrawork and
// the OpenCode sidecar updating the same file) never clobber each other's tmp.
fn write_opencode_json_at(path: &std::path::Path, root: &serde_json::Value) -> Result<(), String> {
    let dir = path.parent().ok_or("Config file has no parent directory")?;
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create config dir {}: {}", dir.display(), e))?;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), nanos));

    let mut json = serde_json::to_string_pretty(root)
        .map_err(|e| format!("Failed to serialize JSON: {}", e))?;
    json.push('\n');

    if let Err(error) = std::fs::write(&tmp_path, json) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to write {}: {error}", tmp_path.display()));
    }
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        // Best-effort cleanup of the orphan tmp file
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to rename {} -> {}: {}", tmp_path.display(), path.display(), e));
    }
    Ok(())
}

// Serialize all read-modify-write cycles against opencode.json so two Tauri
// commands cannot interleave (e.g. add-MCP racing with remove-MCP). Cross-process
// races (Ultrawork ↔ OpenCode sidecar both writing) still rely on the atomic
// rename above: last writer wins, but the file is never corrupt.
static OPENCODE_JSON_LOCK: Mutex<()> = Mutex::new(());

fn modify_global_opencode_json<F>(modifier: F) -> Result<(), String>
where
    F: FnOnce(&mut serde_json::Value) -> Result<(), String>,
{
    let _guard = OPENCODE_JSON_LOCK.lock().map_err(|e| format!("Lock poisoned: {}", e))?;
    modify_opencode_json_at(&global_opencode_json_path(), modifier)
}

fn modify_opencode_json_at<F>(path: &std::path::Path, modifier: F) -> Result<(), String>
where
    F: FnOnce(&mut serde_json::Value) -> Result<(), String>,
{
    let mut root = read_opencode_json_at(path)?;
    modifier(&mut root)?;
    write_opencode_json_at(path, &root)
}

#[tauri::command]
fn read_mcp_config() -> Result<serde_json::Value, String> {
    let _guard = OPENCODE_JSON_LOCK.lock().map_err(|e| format!("Lock poisoned: {}", e))?;
    let root = read_global_opencode_json()?;
    Ok(root.get("mcp").cloned().unwrap_or(serde_json::json!({})))
}

#[tauri::command]
fn write_mcp_config(name: String, mut config: serde_json::Value) -> Result<(), String> {
    require_ready()?;
    if let Some(context_file) = brand::context_file() {
        normalize_managed_mcp_entry(&mut config, &managed_mcp_canonical_paths(), &context_file);
    }
    modify_global_opencode_json(|root| {
        let obj = root.as_object_mut()
            .ok_or("opencode.json root is not an object")?;
        let mcp = obj.entry("mcp")
            .or_insert_with(|| serde_json::json!({}));
        let mcp_obj = mcp.as_object_mut()
            .ok_or("opencode.json mcp field is not an object")?;
        mcp_obj.insert(name, config);
        Ok(())
    })
}

#[tauri::command]
fn remove_mcp_config(name: String) -> Result<(), String> {
    modify_global_opencode_json(|root| {
        let obj = root.as_object_mut()
            .ok_or("opencode.json root is not an object")?;
        if let Some(mcp) = obj.get_mut("mcp") {
            if let Some(mcp_obj) = mcp.as_object_mut() {
                mcp_obj.remove(&name);
                if mcp_obj.is_empty() {
                    obj.remove("mcp");
                }
            }
        }
        Ok(())
    })
}

/// Percent-encode a string for use in HTTP headers (matches the encoding
/// the frontend's api-client uses for x-opencode-directory).
fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Trigger OpenCode's lazy MCP InstanceState init so the first user prompt
/// doesn't pay the per-MCP spawn/connect cost. OpenCode constructs its MCP
/// state on first access (via GET /mcp or POST /session/{id}/prompt_async),
/// and that build awaits every MCP server's handshake (now capped to 5s by
/// the vendor patch). Firing this in the background once OpenCode is healthy
/// means by the time the React UI is up and the user hits send, the init has
/// already completed (or is close to done).
///
/// Fire-and-forget. Failures are non-fatal.
fn warm_opencode_mcp(port: u16, auth_header: String) {
    std::thread::spawn(move || {
        // Small delay to let OpenCode finish any post-health bookkeeping
        // before we ask it to do heavy work.
        std::thread::sleep(Duration::from_millis(500));

        // OpenCode caches MCP state per-workspace (keyed by directory in
        // InstanceState), so we have to warm the directory the user is
        // actually about to open. Use ~/.ultrawork/workspace/ — that's the
        // default workspace for fresh installs and a stable fallback for
        // existing users when no last-used workspace is known. Returning
        // users on a custom workspace get a separate init when their
        // frontend's getMCP fires, but our patch B caps that at ~5s.
        let dir = ultrawork_dir().join("workspace");
        // Ensure the directory exists (frontend's ensure_default_workspace
        // runs later on React mount; we'd race with that on first launch).
        let _ = std::fs::create_dir_all(&dir);
        let encoded_dir = url_encode(&dir.to_string_lossy());

        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
            eprintln!("[mcp-warm] failed to connect to OpenCode :{}", port);
            return;
        };
        let request = format!(
            "GET /mcp HTTP/1.0\r\nHost: 127.0.0.1:{}\r\nAuthorization: {}\r\nx-opencode-directory: {}\r\nConnection: close\r\n\r\n",
            port, auth_header, encoded_dir,
        );
        if stream.write_all(request.as_bytes()).is_err() {
            return;
        }
        // Read the first byte of the response to confirm the request reached
        // the handler — that's enough to guarantee MCP.status() ran server-side
        // and the lazy InstanceState init kicked off. After that we drop.
        let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
        let mut first = [0u8; 1];
        let _ = stream.read(&mut first);
        let _ = stream.shutdown(std::net::Shutdown::Both);
    });
}

/// Diagnostic sink for the renderer.
///
/// The webview console is invisible in `tauri dev` (gotchas §7 — Tauri does not forward
/// it), and the notification effects are unobservable by construction (a banner, a chime,
/// a bouncing dock). Under `VITE_NOTIFY_TRACE=1` the notification layer narrates its
/// decisions through here — the only thing that makes a packaged-app run auditable
/// (ADR-053). Inert unless something calls it.
#[tauri::command]
fn probe_log(msg: String) {
    println!("[PROBE][web] {msg}");
}

/// Startup, off the main thread.
///
/// Same order as before — it encodes real dependencies (skills must land before
/// opencode's first scan; orphans must be reaped before ports are picked; the
/// credential must exist before any sidecar is handed it) — but nothing here blocks
/// the event loop any more. Progress is narrated to the splash via `boot-progress`.
fn boot_sidecars(app: tauri::AppHandle) {
    set_boot_stage(&app, BOOT_STAGE_PREPARING);
    let preflight = (|| -> Result<(), String> {
        let paths = brand::resolve_paths()?;
        // Validate persisted JSONC before copying sidecars/skills or creating
        // credentials. An unreadable config must never become an empty config.
        read_opencode_json_at(&paths.config_root.join("opencode.json"))?;
        reject_active_legacy_registry(&paths.ports_registry_path)?;
        if !brand::identity().is_default {
            if let Some(home) = dirs::home_dir() { reject_active_legacy_registry(&home.join(".ultrawork").join("run").join("ports.json"))?; }
        }
        brand::initialize(&app.config().identifier)?;
        Ok(())
    })();
    if let Err(error) = preflight { block_startup(&app, error); return; }
    if let Err(error) = reap_orphaned_sidecars() { block_startup(&app, error); return; }

    // Stage 1: copy bundled sidecars into ~/.ultrawork/sidecars/ so MCPs
    // and any external tooling can use a stable user-local path.
    ensure_sidecar_copies();

    set_boot_stage(&app, BOOT_STAGE_SKILLS);

    // Stage 1b: copy bundled built-in skills into the config skills dir
    // (before OpenCode starts, so the first /skill scan sees them) and
    // reconcile same-name shadowing (user installs win, gotchas §10).
    if let Err(e) = ensure_builtin_skills(&app) {
        eprintln!("[builtin-skills] {}", e);
    }

    // Stage 2: migrate any pre-existing MCP entries in opencode.json to
    // point at the canonical user-local path (handles dev → DMG and old
    // app-bundle paths in pre-existing configs).
    if let Err(error) = canonicalize_sidecar_mcp_paths() {
        block_startup(&app, format!("Failed to normalize managed MCP context: {error}"));
        return;
    }

    // Stage 2b: drop ports that older builds baked into opencode.json.
    // Must run before opencode starts: it reads the file at boot, and a
    // stale mcp.environment port would override the one we inject.
    if let Err(error) = strip_persisted_sidecar_ports() {
        block_startup(&app, format!("Failed to strip persisted MCP ports: {error}"));
        return;
    }

    // Load (or first-time generate) the per-install sidecar credentials before
    // spawning any sidecar — Channel Gateway needs OPENCODE_SERVER_PASSWORD to
    // call the OpenCode HTTP API, and OpenCode itself reads it from env.
    let creds = match load_or_create_sidecar_credentials() {
        Ok(c) => c,
        Err(e) => {
            block_startup(&app, format!("Failed to initialize sidecar credentials: {e}"));
            return;
        }
    };
    let auth_header = {
        use base64::Engine;
        let token = base64::engine::general_purpose::STANDARD
            .encode(format!("{}:{}", creds.username, creds.password));
        format!("Basic {}", token)
    };

    // OpenCode goes first (critical — blocks until ready). The other three
    // are started afterwards because two of them need opencode's *final*
    // port in their env, and with dynamic ports that is not known until it
    // is actually listening.
    //
    // The reverse dependency — opencode's delegate-mcp shim needing the ACP
    // port — is deliberately NOT resolved through env: it would be a cycle.
    // The shim reads ~/.ultrawork/run/ports.json at spawn time instead
    // (delegate-mcp.ts), by which point the ACP sidecar has settled.
    //
    // PATH: rich (login-shell) PATH, same as acp-client — skills shell out
    // to python3/pandoc/… and a Finder-launched app only inherits the
    // minimal GUI PATH. This also keeps the skill-dependency probes
    // (skill_dep_path, rich-based) consistent with what skill bash
    // actually resolves at runtime.
    set_boot_stage(&app, BOOT_STAGE_ENGINE);

    let oc_path = rich_path();
    let oc_password = creds.password.clone();
    let oc_username = creds.username.clone();
    let engine_ok = start_sidecar(
        &app,
        "opencode-server",
        OPENCODE_PORT,
        "/global/health",
        Some(&auth_header),
        &|port| vec!["serve".into(), "--port".into(), port.to_string()],
        &|_port| {
            vec![
                ("OPENCODE_SERVER_PASSWORD".into(), oc_password.clone()),
                ("OPENCODE_APP_NAME".into(), OPENCODE_APP_NAME.into()),
                ("PATH".into(), oc_path.clone()),
                // Not for opencode itself — inherited by the delegate-mcp stdio
                // shims it spawns, which must authenticate to the ACP sidecar.
                ("ULTRAWORK_SIDECAR_USERNAME".into(), oc_username.clone()),
                ("ULTRAWORK_SIDECAR_PASSWORD".into(), oc_password.clone()),
            ]
        },
    );

    if let Err(error) = &engine_ok {
        block_startup(&app, format!("Failed to start OpenCode Server: {error}"));
        return;
    }
    if let Err(error) = brand::restore_cache_identity() {
        block_startup(&app, format!("Cannot record this brand's cache ownership: {error}"));
        return;
    }
    set_boot_stage(&app, BOOT_STAGE_READY);
    signal_boot_ports_ready();
    warm_opencode_mcp(sidecar_ports().opencode, auth_header.clone());

    // opencode's port is settled now (even a failed start leaves the
    // registry consistent), so the two sidecars that call it can be told
    // where it is.
    let opencode_url = format!("http://127.0.0.1:{}", sidecar_ports().opencode);

    // Start Channel Gateway sidecar in background (non-critical, don't block UI)
    let gw_handle = app.clone();
    let gw_password = creds.password.clone();
    let gw_opencode_url = opencode_url.clone();
    let gw_username = creds.username.clone();
    let gw_auth_header = auth_header.clone();
    std::thread::spawn(move || {
        if let Err(e) = start_sidecar(
            &gw_handle,
            "channel-gateway",
            GATEWAY_PORT,
            "/channel/health",
            Some(&gw_auth_header),
            &|_port| vec![],
            &|port| {
                vec![
                    ("OPENCODE_SERVER_PASSWORD".into(), gw_password.clone()),
                    ("ULTRAWORK_SIDECAR_USERNAME".into(), gw_username.clone()),
                    ("ULTRAWORK_SIDECAR_PASSWORD".into(), gw_password.clone()),
                    ("GATEWAY_PORT".into(), port.to_string()),
                    ("OPENCODE_BASE_URL".into(), gw_opencode_url.clone()),
                ]
            },
        ) {
            finish_gateway_startup(GatewayStartup::Failed);
            eprintln!("Channel Gateway startup failed: {}", e);
            use tauri::Emitter;
            let _ = gw_handle.emit(
                "sidecar-startup-failed",
                serde_json::json!({ "name": "channel-gateway", "error": e }),
            );
        } else {
            finish_gateway_startup(GatewayStartup::Ready(sidecar_ports().gateway));
        }
    });

    // Start Knowledge Sidecar in background (non-critical, don't block UI)
    let kb_handle = app.clone();
    let kb_username = creds.username.clone();
    let kb_password = creds.password.clone();
    let kb_auth_header = auth_header.clone();
    std::thread::spawn(move || {
        if let Err(e) = start_sidecar(
            &kb_handle,
            "knowledge-sidecar",
            KNOWLEDGE_PORT,
            "/kb/health",
            Some(&kb_auth_header),
            &|_port| vec![],
            &|port| {
                vec![
                    ("KB_PORT".into(), port.to_string()),
                    ("ULTRAWORK_SIDECAR_USERNAME".into(), kb_username.clone()),
                    ("ULTRAWORK_SIDECAR_PASSWORD".into(), kb_password.clone()),
                ]
            },
        ) {
            eprintln!("Knowledge Sidecar startup failed: {}", e);
            use tauri::Emitter;
            let _ = kb_handle.emit(
                "sidecar-startup-failed",
                serde_json::json!({ "name": "knowledge-sidecar", "error": e }),
            );
        }
    });

    // Start ACP Client sidecar in background (non-critical, don't block
    // UI). It spawns external agent commands (bunx / claude), which are
    // not on the minimal Finder-launch PATH — pass the enriched one.
    let acp_handle = app.clone();
    let acp_password = creds.password.clone();
    let acp_opencode_url = opencode_url;
    let acp_username = creds.username.clone();
    let acp_auth_header = auth_header.clone();
    std::thread::spawn(move || {
        let acp_path = rich_path();
        let started = start_sidecar(
            &acp_handle,
            "acp-client",
            ACP_PORT,
            "/acp/health",
            Some(&acp_auth_header),
            &|_port| vec![],
            &|port| {
                vec![
                    ("PATH".into(), acp_path.clone()),
                    // In-sidecar orchestrator calls the OpenCode REST API
                    // (same credential channel as channel-gateway).
                    ("OPENCODE_SERVER_PASSWORD".into(), acp_password.clone()),
                    // Inbound auth for /acp/* and /orchestration/*, and inherited
                    // by the delegate-mcp shims this sidecar spawns.
                    ("ULTRAWORK_SIDECAR_USERNAME".into(), acp_username.clone()),
                    ("ULTRAWORK_SIDECAR_PASSWORD".into(), acp_password.clone()),
                    ("ACP_CLIENT_PORT".into(), port.to_string()),
                    ("OPENCODE_BASE_URL".into(), acp_opencode_url.clone()),
                ]
            },
        );
        scheduling_control::finish_startup();
        if let Err(e) = started {
            eprintln!("ACP Client startup failed: {}", e);
            use tauri::Emitter;
            let _ = acp_handle.emit(
                "sidecar-startup-failed",
                serde_json::json!({ "name": "acp-client", "error": e }),
            );
        }
    });

    // Terminal, and always reached: the splash dismisses on `ready` *or* `failed`, so
    // a coordinator that returned without saying either would strand the user behind
    // it. The other three sidecars are non-critical and still starting in their own
    // threads — the UI is usable without them, as it always has been.
    set_boot_stage(
        &app,
        if engine_ok.is_ok() { BOOT_STAGE_READY } else { BOOT_STAGE_FAILED },
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be registered first (plugin's own requirement).
        //
        // Until now the fixed ports were an accidental single-instance lock: a second
        // launch found healthy sidecars on 4096-4099 and reused them. Dynamic ports
        // remove that side effect, and a second instance would start its own gateway
        // (IM long-connections fight over the same account) and its own knowledge
        // sidecar (two writers on a single-writer SQLite file). Make it explicit
        // rather than emergent — discussions/029 §6.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // Also the zero-tray way back once the window is hidden (discussions/061).
            background::restore_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(navigation_guard())
        // Close-to-background (discussions/061): the close button hides; quitting is
        // Cmd+Q / tray "Quit" / OS shutdown, none of which pass through here.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if background::on_close_requested(window) == background::CloseAction::Hide {
                    api.prevent_close();
                }
            }
        })
        .on_menu_event(|app, event| background::on_menu_event(app, event.id().as_ref()))
        .invoke_handler(guarded_app_handler::<tauri::Wry>(tauri::generate_handler![
            background::set_tray_labels,
            ensure_default_workspace,
            open_file_with_system,
            reveal_file_in_finder,
            check_directory_exists,
            download_node,
            get_node_path,
            detect_chrome,
            kill_browser_mcp_processes,
            detect_browser_env,
            get_browser_mode,
            set_browser_mode,
            install_playwright_mcp,
            install_devtools_mcp,
            read_mcp_config,
            write_mcp_config,
            remove_mcp_config,
            get_global_config_dir,
            get_free_trial_consent,
            set_free_trial_consent,
            clear_free_trial_consent,
            get_sidecar_path,
            get_sidecar_credentials,
            get_sidecar_ports,
            wait_for_channel_gateway,
            opencode_profile::get_opencode_profile,
            opencode_profile::save_opencode_profile,
            opencode_profile::import_opencode_profile,
            scheduling_control::scheduling_request,
            get_boot_status,
            get_startup_status,
            retry_startup,
            exit_startup_blocked,
            check_skill_dependencies,
            check_cli_connectors,
            install_office_cli,
            start_office_cli_config,
            start_office_cli_auth,
            complete_office_cli_auth,
            refresh_builtin_skills,
            remove_user_skill_override,
            scan_workspace_changes,
            read_file_bytes,
            copy_attachment_into_workspace,
            file_size,
            capture_screenshot,
            screenshot_capability,
            request_screen_capture_access,
            open_screen_recording_settings,
            discard_temp_file,
            test_provider_connection,
            test_search_provider,
            probe_log,
        ], require_ready))
        .setup(|app| {
            // Stage 0 stays on the main thread: it is instantaneous, and the earlier
            // the handlers exist the smaller the window in which a Ctrl+C leaks sidecars.
            install_signal_handlers();
            // Tray / menu-bar icon: also instantaneous, and GTK/AppKit want it on the
            // main thread. Its outcome gates the close button (background.rs).
            background::install_tray(app.handle());

            // Everything else runs on the boot coordinator. `setup()` is called
            // *before* Tauri's event loop starts, and Tauri has already put the
            // config window on screen by then — so anything slow here is a frozen,
            // unpaintable white window, which is exactly what the startup white
            // screen was (discussions/038). Returning immediately lets the webview
            // paint the splash while the coordinator does the work behind it.
            start_boot_coordinator(app.handle().clone());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            tauri::RunEvent::Exit => {
                // Only the macOS arm reads `app_handle`; keep other targets warning-free.
                let _ = &app_handle;
                shutdown_sidecars()
            }
            // Dock click with no visible window (hidden or minimized): AppKit does
            // nothing by itself here — tao answered NO to applicationShouldHandleReopen.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows, ..
            } => {
                if !has_visible_windows {
                    background::restore_main_window(app_handle);
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod search_probe_tests {
    use super::*;

    // Test the pure variant: build_search_probe reads ULTRAWORK_* env overrides,
    // which a developer shell (pointing at an e2e stub) could have exported.
    #[test]
    fn tavily_probe_defaults() {
        let (url, body) = build_search_probe_with("tavily", None).unwrap();
        assert_eq!(url, "https://api.tavily.com/search");
        assert!(body.contains("\"max_results\":1"));
        assert!(body.contains("\"search_depth\":\"basic\""));
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["query"], "ping");
    }

    #[test]
    fn iqs_probe_uses_cheapest_engine() {
        let (url, body) = build_search_probe_with("aliyun-iqs", None).unwrap();
        assert_eq!(url, "https://cloud-iqs.aliyuncs.com/search/unified");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["engineType"], "LiteAdvanced");
        assert_eq!(v["advancedParams"]["numResults"], 1);
    }

    #[test]
    fn base_override_trims_trailing_slash() {
        let (url, _) = build_search_probe_with("tavily", Some("http://127.0.0.1:8093/".into())).unwrap();
        assert_eq!(url, "http://127.0.0.1:8093/search");
    }

    #[test]
    fn unknown_provider_rejected() {
        assert!(build_search_probe_with("exa", None).is_err());
        assert!(build_search_probe_with("", None).is_err());
    }
}

#[cfg(test)]
mod free_trial_consent_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_tmp(tag: &str) -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("uw-consent-{}-{}", tag, n)).join("free-trial-consent.json")
    }

    #[test]
    fn missing_file_reads_as_not_consented() {
        let path = unique_tmp("missing");
        let c = read_free_trial_consent_at(&path);
        assert!(!c.consented);
        assert_eq!(c.seeded_model, None);
        assert_eq!(c.seeded_small_model, None);
    }

    #[test]
    fn corrupt_file_reads_as_not_consented() {
        // A parse error must never be mistaken for consent (privacy-off default).
        let path = unique_tmp("corrupt");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{ not valid json").unwrap();
        assert!(!read_free_trial_consent_at(&path).consented);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn write_then_read_roundtrips_seeded_values() {
        let path = unique_tmp("roundtrip");
        let written = FreeTrialConsent {
            consented: true,
            seeded_model: Some("opencode/big-pickle".into()),
            seeded_small_model: Some("opencode/big-pickle".into()),
        };
        write_free_trial_consent_at(&path, &written).unwrap();
        let read = read_free_trial_consent_at(&path);
        assert!(read.consented);
        assert_eq!(read.seeded_model.as_deref(), Some("opencode/big-pickle"));
        assert_eq!(read.seeded_small_model.as_deref(), Some("opencode/big-pickle"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn default_write_clears_consent() {
        let path = unique_tmp("clear");
        write_free_trial_consent_at(
            &path,
            &FreeTrialConsent {
                consented: true,
                seeded_model: Some("opencode/big-pickle".into()),
                seeded_small_model: None,
            },
        )
        .unwrap();
        // Simulate clear_free_trial_consent()
        write_free_trial_consent_at(&path, &FreeTrialConsent::default()).unwrap();
        let read = read_free_trial_consent_at(&path);
        assert!(!read.consented);
        assert_eq!(read.seeded_model, None);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn serializes_camel_case_for_frontend() {
        // Frontend expects camelCase keys (project convention).
        let path = unique_tmp("camel");
        write_free_trial_consent_at(
            &path,
            &FreeTrialConsent {
                consented: true,
                seeded_model: Some("opencode/big-pickle".into()),
                seeded_small_model: Some("opencode/big-pickle".into()),
            },
        )
        .unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"seededModel\""), "expected camelCase key, got: {raw}");
        assert!(raw.contains("\"seededSmallModel\""));
        assert!(!raw.contains("seeded_model"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

#[cfg(test)]
mod sidecar_log_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_dir(tag: &str) -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("uw-log-{}-{}", tag, n))
    }

    #[test]
    fn formats_epoch_millis_as_utc() {
        assert_eq!(format_utc_millis(0), "1970-01-01T00:00:00.000Z");
        // Cross-checked against `date -u -r 1785328496`.
        assert_eq!(format_utc_millis(1_785_328_496_789), "2026-07-29T12:34:56.789Z");
        // Leap day must not slide a day (the whole point of civil-from-days).
        assert_eq!(format_utc_millis(1_709_164_800_000), "2024-02-29T00:00:00.000Z");
    }

    #[test]
    fn writes_one_record_per_line_with_stream_tag() {
        let dir = tmp_dir("write");
        let mut log = SidecarLog::open_in(dir.clone(), "gw");
        log.write("out", "hello\nworld\n");
        log.write("err", "boom");

        let body = std::fs::read_to_string(dir.join("gw.log")).unwrap();
        let lines: Vec<&str> = body.lines().collect();
        assert_eq!(lines.len(), 3, "one record per input line: {:?}", lines);
        assert!(lines[0].ends_with(" [out] hello"), "{}", lines[0]);
        assert!(lines[1].ends_with(" [out] world"), "{}", lines[1]);
        assert!(lines[2].ends_with(" [err] boom"), "{}", lines[2]);
        // Timestamp prefix must be parseable, not decorative.
        assert!(lines[0].starts_with("20"), "{}", lines[0]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotates_at_the_cap_and_keeps_exactly_one_generation() {
        let dir = tmp_dir("rotate");
        let mut log = SidecarLog::open_in(dir.clone(), "kb");
        // Pretend we are already at the cap so the test doesn't write 4 MB.
        log.written = SIDECAR_LOG_MAX_BYTES;
        log.write("out", "first-after-rotate");
        assert!(dir.join("kb.1.log").exists(), "previous generation kept");

        // Force a second rotation: the older generation must be replaced, not stacked.
        log.written = SIDECAR_LOG_MAX_BYTES;
        log.write("out", "second-after-rotate");
        let files: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), 2, "at most two files on disk: {:?}", files);
        assert!(std::fs::read_to_string(dir.join("kb.log"))
            .unwrap()
            .contains("second-after-rotate"));
        assert!(std::fs::read_to_string(dir.join("kb.1.log"))
            .unwrap()
            .contains("first-after-rotate"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_failure_disables_the_logger_instead_of_retrying() {
        // An unwritable directory must not turn into a per-line error storm — and
        // above all must not back-pressure into the sidecar (see SidecarLog docs).
        //
        // A FILE sitting where the directory should be fails create_dir_all
        // identically on all three platforms (an interior NUL in the path would
        // be a Unix-shaped assumption).
        let base = tmp_dir("nodir");
        std::fs::create_dir_all(&base).unwrap();
        let blocked = base.join("not-a-dir");
        std::fs::write(&blocked, "occupied").unwrap();

        let mut log = SidecarLog::open_in(blocked.join("logs"), "bad");
        assert!(log.disabled, "unusable log dir disables the logger");
        log.write("out", "must not panic");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn appends_across_reopen_so_a_restart_keeps_history() {
        let dir = tmp_dir("append");
        let mut a = SidecarLog::open_in(dir.clone(), "acp");
        a.write("app", "run-one");
        drop(a);
        let mut b = SidecarLog::open_in(dir.clone(), "acp");
        b.write("app", "run-two");

        let body = std::fs::read_to_string(dir.join("acp.log")).unwrap();
        assert!(body.contains("run-one") && body.contains("run-two"), "{}", body);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod scan_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_tmp(tag: &str) -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("uw-scan-{}-{}", tag, n))
    }

    #[test]
    fn collects_eligible_and_skips_noise() {
        let root = unique_tmp("root");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(root.join("report.pdf"), "x").unwrap();
        std::fs::write(root.join("script.py"), "x").unwrap();
        std::fs::write(root.join("cache.pyc"), "x").unwrap();
        std::fs::write(root.join(".secret"), "x").unwrap();
        std::fs::write(root.join("sub/data.csv"), "x").unwrap();
        std::fs::write(root.join("node_modules/dep.js"), "x").unwrap();
        std::fs::write(root.join(".hidden/h.txt"), "x").unwrap();

        let names: Vec<String> = collect_changed_files(&root, 0)
            .into_iter()
            .map(|(p, _)| {
                std::path::Path::new(&p).file_name().unwrap().to_string_lossy().to_string()
            })
            .collect();

        assert!(names.contains(&"report.pdf".to_string()));
        assert!(names.contains(&"script.py".to_string()));
        assert!(names.contains(&"data.csv".to_string())); // nested dir walked
        assert!(!names.contains(&"cache.pyc".to_string())); // ignored ext
        assert!(!names.contains(&".secret".to_string())); // dotfile
        assert!(!names.contains(&"dep.js".to_string())); // node_modules dir
        assert!(!names.contains(&"h.txt".to_string())); // .hidden dir

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn since_filter_excludes_older() {
        let root = unique_tmp("since");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), "x").unwrap();
        // Baseline far in the future → nothing qualifies.
        let future =
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 + 1_000_000;
        assert!(collect_changed_files(&root, future).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn invalid_dir_yields_empty() {
        // scan_workspace_changes is async (runs off the UI thread); its dir guard
        // mirrors the helper's read_dir-failure path, tested here synchronously.
        assert!(collect_changed_files(std::path::Path::new("/no/such/dir/xyz"), 0).is_empty());
    }

    /// Build `dirs` directories of `per_dir` files each. Returns the root.
    fn wide_tree(tag: &str, dirs: usize, per_dir: usize) -> PathBuf {
        let root = unique_tmp(tag);
        for d in 0..dirs {
            let dir = root.join(format!("d{:03}", d));
            std::fs::create_dir_all(&dir).unwrap();
            for f in 0..per_dir {
                std::fs::write(dir.join(format!("f{:03}.txt", f)), "x").unwrap();
            }
        }
        root
    }

    /// The defect this replaces: the walk was a LIFO DFS with a hard entry
    /// budget, so in a large tree the same freshly-written file was FOUND when it
    /// sat in the last directory and MISSED when it sat in the first — pure
    /// traversal luck deciding whether the artifacts panel saw the deliverable.
    #[test]
    fn finds_a_fresh_file_wherever_it_sits_in_a_large_tree() {
        let root = wide_tree("wherever", 120, 300); // 36k entries
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let baseline =
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        std::thread::sleep(std::time::Duration::from_millis(1100));

        for dir in ["d000", "d060", "d119"] {
            let fresh = root.join(dir).join("fresh.pdf");
            std::fs::write(&fresh, "x").unwrap();
            let hits = collect_changed_files(&root, baseline);
            assert!(
                hits.iter().any(|(p, _)| p.ends_with("fresh.pdf")),
                "fresh file in {dir} must be found regardless of walk order (got {} hits)",
                hits.len()
            );
            std::fs::remove_file(&fresh).unwrap();
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The other half: a recent file reached LATE in the walk must still survive.
    /// The old code filled a flat 5000-match buffer and only sorted afterwards,
    /// so once a busy workspace had filled it, everything the walk had not yet
    /// reached was dropped — including, in this shape, the deliverable.
    ///
    /// The directory ordering fix alone does NOT cover this, so the tree is built
    /// to defeat it: `.touch` bumps every other directory's mtime AFTER the
    /// deliverable is written, which sends them to the front of the walk and
    /// leaves d000 for last. (A dotfile is skipped as an entry but still bumps
    /// its parent's mtime — exactly the lever needed here.)
    #[test]
    fn keeps_a_recent_file_reached_late_in_a_busy_tree() {
        let root = wide_tree("late", 40, 200); // 8k matching files, > any flat buffer
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let deliverable = root.join("d000").join("zzz-deliverable.pdf");
        std::fs::write(&deliverable, "x").unwrap();

        // Make every OTHER directory look more recently touched than d000.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        for d in 1..40 {
            std::fs::write(root.join(format!("d{:03}", d)).join(".touch"), "x").unwrap();
        }

        let hits = collect_changed_files(&root, 0);
        assert_eq!(hits.len(), SCAN_MAX_FILES, "returns exactly the cap");
        assert!(
            hits.iter().any(|(p, _)| p.ends_with("zzz-deliverable.pdf")),
            "a file this recent must make the cut even when walked last ({} hits, oldest kept {})",
            hits.len(),
            hits.last().map(|(_, m)| *m).unwrap_or(0),
        );
        // Sorted newest-first throughout, not just at the head.
        assert!(hits.windows(2).all(|w| w[0].1 >= w[1].1));
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod builtin_skills_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_tmp(tag: &str) -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("uw-builtin-{}-{}", tag, n))
    }

    #[test]
    fn needs_refresh_logic() {
        // up to date -> no refresh
        assert!(!builtin_needs_refresh("abc", Some("abc"), true));
        // version bumped -> refresh
        assert!(builtin_needs_refresh("def", Some("abc"), true));
        // target missing -> refresh
        assert!(builtin_needs_refresh("abc", Some("abc"), false));
        // no sentinel yet -> refresh
        assert!(builtin_needs_refresh("abc", None, true));
        // empty source version -> always refresh (defensive)
        assert!(builtin_needs_refresh("", Some(""), true));
    }

    #[test]
    fn copy_dir_recursive_copies_tree() {
        let src = unique_tmp("src");
        let dst = unique_tmp("dst");
        std::fs::create_dir_all(src.join("a/b")).unwrap();
        std::fs::write(src.join("top.txt"), "1").unwrap();
        std::fs::write(src.join("a/b/deep.txt"), "2").unwrap();

        copy_dir_recursive(&src, &dst).unwrap();

        assert_eq!(std::fs::read_to_string(dst.join("top.txt")).unwrap(), "1");
        assert_eq!(std::fs::read_to_string(dst.join("a/b/deep.txt")).unwrap(), "2");

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dst);
    }

    #[test]
    fn refresh_only_wipes_builtin_not_siblings() {
        // Simulate the skills dir: builtin/ + a user-installed sibling. The
        // refresh removes only builtin/.
        let skills = unique_tmp("skills");
        let builtin = skills.join("builtin");
        let user = skills.join("my-skill");
        std::fs::create_dir_all(builtin.join("old")).unwrap();
        std::fs::create_dir_all(&user).unwrap();
        std::fs::write(user.join("SKILL.md"), "keep me").unwrap();

        let _ = std::fs::remove_dir_all(&builtin); // == the refresh step

        assert!(!builtin.exists(), "builtin wiped");
        assert!(user.join("SKILL.md").exists(), "user skill untouched");

        let _ = std::fs::remove_dir_all(&skills);
    }

    #[test]
    fn find_builtin_source_handles_layouts() {
        // map form: <root>/skills/builtin/.builtin-version
        let root = unique_tmp("res-map");
        let m = root.join("skills/builtin");
        std::fs::create_dir_all(&m).unwrap();
        std::fs::write(m.join(".builtin-version"), "v1").unwrap();
        assert_eq!(find_builtin_source(&root, 8).as_deref(), Some(m.as_path()));
        let _ = std::fs::remove_dir_all(&root);

        // _up_ mangled form: <root>/_up_/_up_/skills/builtin/.builtin-version
        let root2 = unique_tmp("res-up");
        let u = root2.join("_up_/_up_/skills/builtin");
        std::fs::create_dir_all(&u).unwrap();
        std::fs::write(u.join(".builtin-version"), "v1").unwrap();
        assert_eq!(find_builtin_source(&root2, 8).as_deref(), Some(u.as_path()));
        let _ = std::fs::remove_dir_all(&root2);

        // absent: returns None
        let root3 = unique_tmp("res-none");
        std::fs::create_dir_all(root3.join("a/b")).unwrap();
        assert!(find_builtin_source(&root3, 8).is_none());
        let _ = std::fs::remove_dir_all(&root3);
    }

    #[test]
    #[cfg(unix)] // asserts POSIX system dirs / sh; skill_dep_path() differs on Windows
    fn skill_dep_path_includes_system_dirs() {
        let p = skill_dep_path();
        assert!(p.contains("/usr/bin"), "skill dep path must include /usr/bin: {p}");
        // /bin/sh exists on every unix → probe must find it via the dep path.
        let res = probe_bins(&p, &["sh"]);
        assert!(res[0].available, "sh should be found via skill_dep_path");
    }

    #[test]
    fn extract_sentinel_handles_normal_noise_and_missing() {
        // normal
        assert_eq!(
            extract_sentinel("___UWPATH[/a/bin:/b/bin]UWPATH___").as_deref(),
            Some("/a/bin:/b/bin")
        );
        // surrounded by rc-file banner noise
        assert_eq!(
            extract_sentinel("Welcome!\nfoo\n___UWPATH[/x:/y]UWPATH___\ntrailing").as_deref(),
            Some("/x:/y")
        );
        // whitespace inside is trimmed
        assert_eq!(
            extract_sentinel("___UWPATH[  /p:/q  ]UWPATH___").as_deref(),
            Some("/p:/q")
        );
        // markers absent → None
        assert!(extract_sentinel("no markers here").is_none());
        // empty content → None
        assert!(extract_sentinel("___UWPATH[]UWPATH___").is_none());
        assert!(extract_sentinel("___UWPATH[   ]UWPATH___").is_none());
    }

    #[test]
    #[cfg(unix)] // hardcodes ":" PATH separator; PATH_LIST_SEP is ";" on Windows
    fn merge_paths_dedups_preserves_order_and_prefers_primary() {
        // primary entries come first, in order
        assert_eq!(merge_paths("/a:/b", "/c:/d"), "/a:/b:/c:/d");
        // duplicates from secondary are dropped, primary placement wins
        assert_eq!(merge_paths("/a:/b", "/b:/c:/a"), "/a:/b:/c");
        // empty segments skipped (trailing colon, double colon)
        assert_eq!(merge_paths("/a::/b:", ":/c::"), "/a:/b:/c");
        // empty primary falls through to secondary
        assert_eq!(merge_paths("", "/c:/d"), "/c:/d");
        // intra-primary dedup
        assert_eq!(merge_paths("/a:/a:/b", ""), "/a:/b");
    }

    #[test]
    #[cfg(unix)] // uses ":" PATH separator + POSIX dirs; PATH_LIST_SEP differs on Windows
    fn probe_bins_detects_present_and_missing() {
        let dir = unique_tmp("bin");
        std::fs::create_dir_all(&dir).unwrap();
        let tool = dir.join("faketool");
        std::fs::write(&tool, "#!/bin/sh\n").unwrap();

        let path = format!("{}:/no/such/dir", dir.display());
        let res = probe_bins(&path, &["faketool", "definitely-missing-xyz"]);

        assert_eq!(res.len(), 2);
        let found = res.iter().find(|d| d.name == "faketool").unwrap();
        assert!(found.available);
        assert!(found.path.is_some());
        let missing = res.iter().find(|d| d.name == "definitely-missing-xyz").unwrap();
        assert!(!missing.available);
        assert!(missing.path.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)] // fake interpreters are shell scripts
    fn run_python_feature_probe_parses_and_rejects() {
        use std::os::unix::fs::PermissionsExt;
        let dir = unique_tmp("pylib");
        std::fs::create_dir_all(&dir).unwrap();
        let mk = |name: &str, body: &str| {
            let p = dir.join(name);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };

        let two: &[(&str, &str)] = &[("python-pptx", "pptx"), ("pypdf", "pypdf")];
        let probe = |p: &std::path::Path, m: &'static [(&'static str, &'static str)]| {
            run_python_feature_probe(p.to_str().unwrap(), m, Duration::from_secs(5))
        };

        // modern python with both libraries
        let both = mk("py-both", "#!/bin/sh\necho 1\necho 1\necho 1\n");
        assert_eq!(probe(&both, two), Some((true, vec![true, true])));
        // modern python, second library missing — the flags must stay in declared
        // order, not collapse into "some library was found"
        let one = mk("py-one", "#!/bin/sh\necho 1\necho 1\necho 0\n");
        assert_eq!(probe(&one, two), Some((true, vec![true, false])));
        let other = mk("py-other", "#!/bin/sh\necho 1\necho 0\necho 1\n");
        assert_eq!(probe(&other, two), Some((true, vec![false, true])));
        // old interpreter, libraries present
        let old = mk("py-old", "#!/bin/sh\necho 0\necho 1\necho 1\n");
        assert_eq!(probe(&old, two), Some((false, vec![true, true])));
        // Truncated output must be None, NOT a short vec: silently treating the
        // missing lines as `false` would report every library as absent on an
        // interpreter that merely printed less than it was asked to.
        let short = mk("py-short", "#!/bin/sh\necho 1\necho 1\n");
        assert_eq!(probe(&short, two), None);
        // broken interpreter / Store alias stub (non-zero exit) -> None (try next candidate)
        let stub = mk("py-stub", "#!/bin/sh\nexit 9\n");
        assert_eq!(probe(&stub, two), None);
        // missing binary -> None, no panic
        assert_eq!(probe(&dir.join("nope"), two), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The dep names the Rust probe publishes must be exactly the python-library
    /// names the frontend asks about; a typo on either side is a badge that is
    /// permanently red with nothing to install. use-skill-deps.ts is the other half.
    #[test]
    fn py_modules_cover_the_frontend_dep_names() {
        let dep_map = include_str!("../../src/lib/use-skill-deps.ts");
        for (dep_name, _) in PY_MODULES {
            assert!(
                dep_map.contains(&format!("\"{dep_name}\"")),
                "{dep_name} is probed in Rust but never required in BUILTIN_DEP_MAP"
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn run_probe_kills_hung_process_on_timeout() {
        use std::os::unix::fs::PermissionsExt;
        let dir = unique_tmp("probe-hang");
        std::fs::create_dir_all(&dir).unwrap();
        let hang = dir.join("hang");
        std::fs::write(&hang, "#!/bin/sh\nsleep 30\n").unwrap();
        std::fs::set_permissions(&hang, std::fs::Permissions::from_mode(0o755)).unwrap();

        let start = std::time::Instant::now();
        let out = run_probe(&mut sys_cmd(hang.to_str().unwrap()), Duration::from_millis(300));
        assert!(out.is_none());
        assert!(start.elapsed() < Duration::from_secs(5), "timeout did not bound the probe");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Build a small test zip mirroring the pack script's output shape
    /// (file entries only, '/' separators, no sentinel inside).
    fn write_test_zip(path: &std::path::Path, entries: &[(&str, &str)]) {
        use std::io::Write;
        let file = std::fs::File::create(path).unwrap();
        let mut w = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, content) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(content.as_bytes()).unwrap();
        }
        w.finish().unwrap();
    }

    #[test]
    fn install_builtin_tree_stages_then_swaps() {
        let root = unique_tmp("ibt");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("skills-builtin.zip");
        write_test_zip(&zip, &[("ppt-master/SKILL.md", "---\nname: x\n---\n")]);
        let target = root.join("target");
        let staging = root.join("staging");

        // Pre-existing garbage in staging (interrupted previous run) must not leak.
        std::fs::create_dir_all(staging.join("stale")).unwrap();
        // Old target content must be fully replaced.
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("old-file"), "x").unwrap();

        let n = install_builtin_tree(&zip, "v1", &target, &staging).unwrap();

        assert_eq!(n, 1);
        // Sentinel is written by the installer from the OUTSIDE version (the
        // zip itself has none) and must be visible only in the final tree.
        assert_eq!(
            std::fs::read_to_string(target.join(".builtin-version")).unwrap().trim(),
            "v1"
        );
        assert!(target.join("ppt-master/SKILL.md").is_file());
        assert!(!target.join("old-file").exists(), "old target content not wiped");
        assert!(!target.join("stale").exists(), "stale staging content must not leak");
        assert!(!staging.exists(), "staging must be consumed by the rename");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn failed_refresh_preserves_old_consistent_tree() {
        // Extraction happens INTO STAGING before the old target is touched — a
        // corrupt bundle zip must leave the previously installed tree (and its
        // sentinel) fully intact. Anchors the code ordering: reordering
        // remove_dir_all(target) before the extract would break this.
        let root = unique_tmp("keepold");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("skills-builtin.zip");
        write_test_zip(&zip, &[("ppt-master/SKILL.md", "old")]);
        let target = root.join("target");
        let staging = root.join("staging");
        install_builtin_tree(&zip, "v1", &target, &staging).unwrap();

        std::fs::write(&zip, b"this is not a zip").unwrap();
        assert!(install_builtin_tree(&zip, "v2", &target, &staging).is_err());

        assert_eq!(
            std::fs::read_to_string(target.join(".builtin-version")).unwrap().trim(),
            "v1",
            "old sentinel must survive a failed refresh"
        );
        assert!(target.join("ppt-master/SKILL.md").is_file(), "old tree must survive");
        assert!(!staging.exists(), "failed staging must be cleaned");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn extract_rejects_zip_slip_and_absolute_paths() {
        let root = unique_tmp("zipslip");
        std::fs::create_dir_all(&root).unwrap();
        for evil in ["../evil.txt", "a/../../evil.txt"] {
            let zip = root.join("z.zip");
            write_test_zip(&zip, &[("ok/SKILL.md", "x"), (evil, "boom")]);
            let dest = root.join("out");
            let _ = std::fs::remove_dir_all(&dest);
            assert!(
                extract_builtin_zip(&zip, None, &dest).is_err(),
                "entry {} must be rejected",
                evil
            );
            assert!(!root.join("evil.txt").exists(), "{} escaped the dest dir", evil);
        }

        // ZipWriter itself normalizes a leading '/', so a genuinely absolute
        // entry (what a hostile zip would carry) is forged by byte-patching an
        // equal-length name in both the local header and central directory.
        let zip = root.join("abs.zip");
        write_test_zip(&zip, &[("aa/evil.txt", "boom")]);
        let bytes = std::fs::read(&zip).unwrap();
        let patched: Vec<u8> = {
            let from = b"aa/evil.txt";
            let to = b"/a/evil.txt";
            let mut out = bytes.clone();
            let mut i = 0;
            while i + from.len() <= out.len() {
                if &out[i..i + from.len()] == from {
                    out[i..i + to.len()].copy_from_slice(to);
                }
                i += 1;
            }
            out
        };
        std::fs::write(&zip, patched).unwrap();
        assert!(
            extract_builtin_zip(&zip, None, &root.join("out-abs")).is_err(),
            "absolute entry path must be rejected"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn extract_rejects_symlink_entries() {
        let root = unique_tmp("ziplink");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("z.zip");
        {
            use std::io::Write;
            let f = std::fs::File::create(&zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("ok/SKILL.md", opts).unwrap();
            w.write_all(b"x").unwrap();
            w.add_symlink("ok/link", "/etc/passwd", opts).unwrap();
            w.finish().unwrap();
        }
        let dest = root.join("out");
        assert!(extract_builtin_zip(&zip, None, &dest).is_err());
        assert!(!dest.join("ok/link").exists(), "symlink entry must not materialize");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn extract_prefix_selects_single_skill_and_strips_prefix() {
        let root = unique_tmp("zipprefix");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("z.zip");
        write_test_zip(
            &zip,
            &[
                ("ppt-master/SKILL.md", "a"),
                ("ppt-master/scripts/tool.py", "b"),
                // Same string prefix but a different dir — must NOT match
                // (component-wise strip_prefix, not starts_with on the string).
                ("ppt-master-extra/SKILL.md", "c"),
                ("pptx-edit/SKILL.md", "d"),
            ],
        );
        let dest = root.join("out");
        let n = extract_builtin_zip(&zip, Some("ppt-master"), &dest).unwrap();
        assert_eq!(n, 2);
        assert!(dest.join("SKILL.md").is_file(), "prefix must be stripped");
        assert!(dest.join("scripts/tool.py").is_file());
        assert!(!dest.join("pptx-edit").exists());
        assert!(!dest.join("ppt-master-extra").exists());

        // Zero matches is an error — a rename of a hollow staging dir would
        // otherwise land a tree the SKILL.md self-heal gate re-restores forever.
        assert!(extract_builtin_zip(&zip, Some("nope"), &root.join("out2")).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reconcile_ignores_hostile_traversal_skill_dirs() {
        // A tampered bundle carrying "../SKILL.md" (dir "..") must never key a
        // prune/restore: target.join("..") is the skills ROOT and a prune there
        // would remove_dir_all every user skill.
        let (config, _src, target) = shadow_fixture("shadow-hostile");
        let zip = config.join("bundle-src").join("hostile.zip");
        write_test_zip(
            &zip,
            &[
                ("../SKILL.md", "---\nname: alpha\ndescription: x\n---\n"),
                ("./SKILL.md", "---\nname: alpha\ndescription: x\n---\n"),
                // Deleting target/.builtin-version via a restore would
                // thrash-reinstall forever — dot-prefixed dirs are rejected.
                (".builtin-version/SKILL.md", "---\nname: alpha\ndescription: x\n---\n"),
                ("pptx-edit/SKILL.md", "---\nname: pptx-edit\ndescription: bundled\n---\n"),
            ],
        );
        // A user skill whose name the hostile entry claims — the bait.
        let user = config.join("skills").join("alpha");
        std::fs::create_dir_all(&user).unwrap();
        std::fs::write(user.join("SKILL.md"), "---\nname: alpha\ndescription: x\n---\n").unwrap();

        let status = reconcile_builtin_shadowing(&zip, &target, &config);

        assert!(config.join("skills").exists(), "skills root must survive");
        assert!(user.join("SKILL.md").is_file(), "user skill must survive");
        assert!(target.join("pptx-edit/SKILL.md").is_file(), "builtin must survive");
        assert!(
            !status.bundled.iter().any(|n| n == "alpha"),
            "hostile entries must not enter the bundled list: {:?}",
            status.bundled
        );
        let _ = std::fs::remove_dir_all(&config);
    }

    #[cfg(unix)]
    #[test]
    fn install_replaces_symlinked_staging_instead_of_writing_through() {
        // A symlink planted at the staging path must be REPLACED, not followed:
        // remove_dir_all errors on a top-level symlink (swallowed by `let _ =`),
        // after which extraction would write through it into the victim dir.
        let root = unique_tmp("stg-link");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("skills-builtin.zip");
        write_test_zip(&zip, &[("ppt-master/SKILL.md", "x")]);
        let victim = root.join("victim");
        std::fs::create_dir_all(&victim).unwrap();
        let staging = root.join("staging");
        std::os::unix::fs::symlink(&victim, &staging).unwrap();
        let target = root.join("target");

        install_builtin_tree(&zip, "v1", &target, &staging).unwrap();

        assert!(
            !victim.join("ppt-master").exists(),
            "extraction must not write through the planted symlink"
        );
        assert!(target.join("ppt-master/SKILL.md").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn extract_restores_exec_bits() {
        use std::os::unix::fs::PermissionsExt;
        let root = unique_tmp("zipmode");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("z.zip");
        {
            use std::io::Write;
            let f = std::fs::File::create(&zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let x = zip::write::SimpleFileOptions::default().unix_permissions(0o755);
            w.start_file("s/run.py", x).unwrap();
            w.write_all(b"#!/usr/bin/env python3\n").unwrap();
            w.finish().unwrap();
        }
        let dest = root.join("out");
        extract_builtin_zip(&zip, None, &dest).unwrap();
        let mode = std::fs::metadata(dest.join("s/run.py")).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111, "exec bits must survive extraction: {:o}", mode);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn skill_registration_name_mirrors_opencode_predicate() {
        let dir = unique_tmp("fm");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("SKILL.md");

        std::fs::write(&f, "---\nname: ppt-master\ndescription: x\n---\nbody").unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("ppt-master"));

        // Block-scalar description (ppt-master upstream shape) counts as present.
        std::fs::write(&f, "---\nname: ppt-master\ndescription: >\n  folded text\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("ppt-master"));

        std::fs::write(&f, "---\nname: \"quoted-name\"\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("quoted-name"));

        // Trailing comment on an unquoted scalar is stripped (js-yaml semantics).
        std::fs::write(&f, "---\nname: ppt-master # my fork\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("ppt-master"));

        // BOM before the frontmatter fence must not break parsing.
        std::fs::write(&f, "\u{feff}---\nname: ppt-master\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("ppt-master"));

        // CRLF (Windows checkout) parses identically.
        std::fs::write(&f, "---\r\nname: ppt-master\r\ndescription: x\r\n---\r\n").unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("ppt-master"));

        // opencode requires name AND description — either missing means the
        // file is never registered, so it must never key a prune.
        std::fs::write(&f, "---\nname: ppt-master\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Unterminated quote makes js-yaml throw -> opencode skips.
        std::fs::write(&f, "---\nname: \"ppt-master\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Block-scalar NAME is resolved by js-yaml to a folded value we don't
        // implement — fail open.
        std::fs::write(&f, "---\nname: >\n  ppt-master\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Indented `name:` is nested under another key (e.g. metadata:) — not
        // the skill name.
        std::fs::write(&f, "---\nmetadata:\n   name: nested\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // No frontmatter fence at all.
        std::fs::write(&f, "# just markdown\nname: not-frontmatter\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Comment-valued description = null to js-yaml -> zod rejects -> skip.
        std::fs::write(&f, "---\nname: ppt-master\ndescription: # TODO write\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // `key:value` without a space is NOT a YAML mapping entry — js-yaml
        // throws inside a block mapping and opencode skips the file.
        std::fs::write(&f, "---\nname:ppt-master\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);
        std::fs::write(&f, "---\nname: ppt-master\ndescription:x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // A throwing line ANYWHERE in the block skips the whole file.
        std::fs::write(&f, "---\nname: ppt-master\ndescription: x\nlicense: \"MIT\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);
        std::fs::write(&f, "---\nname: ppt-master\ntags: [a, b\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Duplicate mapping keys make js-yaml throw.
        std::fs::write(&f, "---\nname: a\nname: ppt-master\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // gray-matter requires the opening fence at column 0.
        std::fs::write(&f, "   ---\nname: ppt-master\ndescription: x\n---\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Unclosed frontmatter never yields data.
        std::fs::write(&f, "---\nname: ppt-master\ndescription: x\n").unwrap();
        assert_eq!(skill_registration_name(&f), None);

        // Benign shapes real skills use must PASS: single-line flow sequence,
        // nested mappings (indented), empty-valued parent keys.
        std::fs::write(
            &f,
            "---\nname: ppt-master\ndescription: x\nx-requires: [python3.10+, python-pptx]\nmetadata:\n   author: someone\n---\n",
        ).unwrap();
        assert_eq!(skill_registration_name(&f).as_deref(), Some("ppt-master"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn all_real_bundled_skill_md_parse_as_registrable() {
        // The whole-block validator must never reject our own shipped skills —
        // a false negative here would break shadowing for that skill (and a
        // regression would only surface at runtime).
        let bundled = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../skills/builtin");
        let mut checked = 0;
        for entry in std::fs::read_dir(&bundled).expect("skills/builtin missing") {
            let entry = entry.unwrap();
            let skill_md = entry.path().join("SKILL.md");
            if !skill_md.is_file() {
                continue;
            }
            let name = skill_registration_name(&skill_md);
            assert!(
                name.is_some(),
                "bundled skill {} failed the registration parser",
                skill_md.display()
            );
            checked += 1;
        }
        assert!(checked >= 6, "expected >= 6 bundled skills, found {}", checked);
    }

    /// Lay out a fake config dir with a bundled zip (two skills, plus a root
    /// README.md that must never count as a skill) and an installed builtin
    /// tree, returning (config_dir, bundle_zip, builtin_target).
    fn shadow_fixture(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let config = unique_tmp(tag);
        std::fs::create_dir_all(config.join("bundle-src")).unwrap();
        let src = config.join("bundle-src").join("skills-builtin.zip");
        write_test_zip(
            &src,
            &[
                ("ppt-master/SKILL.md", "---\nname: ppt-master\ndescription: bundled\n---\n"),
                ("ppt-master/scripts/tool.py", "print('hi')\n"),
                ("pptx-edit/SKILL.md", "---\nname: pptx-edit\ndescription: bundled\n---\n"),
                ("pptx-edit/scripts/tool.py", "print('hi')\n"),
                ("README.md", "not a skill\n"),
            ],
        );
        let target = config.join("skills").join("builtin");
        extract_builtin_zip(&src, None, &target).unwrap();
        (config, src, target)
    }

    #[test]
    fn reconcile_prunes_builtin_when_user_installs_same_name() {
        let (config, src, target) = shadow_fixture("shadow-prune");
        // User install under a DIFFERENT dir name but same frontmatter name —
        // shadowing must key on the frontmatter name (opencode's index key).
        let user = config.join("skills").join("my-ppt");
        std::fs::create_dir_all(&user).unwrap();
        std::fs::write(user.join("SKILL.md"), "---\nname: ppt-master\ndescription: mine\n---\nuser version").unwrap();

        let status = reconcile_builtin_shadowing(&src, &target, &config);

        assert_eq!(status.shadowed, vec!["ppt-master"]);
        assert!(status.changed, "prune must report changed");
        assert!(status.bundled.contains(&"ppt-master".to_string()));
        assert!(status.bundled.contains(&"pptx-edit".to_string()));
        assert!(!target.join("ppt-master").exists(), "builtin copy must be pruned");
        assert!(target.join("pptx-edit/SKILL.md").is_file(), "unrelated builtin untouched");
        assert!(user.join("SKILL.md").is_file(), "user install untouched");

        // Idempotent: a second run keeps the exact same state and reports no change.
        let again = reconcile_builtin_shadowing(&src, &target, &config);
        assert_eq!(again.shadowed, vec!["ppt-master"]);
        assert!(!again.changed, "steady state must not report changed");
        assert!(!target.join("ppt-master").exists());

        let _ = std::fs::remove_dir_all(&config);
    }

    #[test]
    fn reconcile_never_prunes_for_dirs_opencode_would_not_register() {
        let (config, src, target) = shadow_fixture("shadow-junk");
        // A junk dir named like the builtin but with frontmatter opencode
        // rejects (no description / no name): opencode registers NEITHER it nor
        // a replacement — pruning would make the skill vanish entirely.
        let junk = config.join("skills").join("ppt-master");
        std::fs::create_dir_all(&junk).unwrap();
        std::fs::write(junk.join("SKILL.md"), "just some notes, no frontmatter").unwrap();

        let status = reconcile_builtin_shadowing(&src, &target, &config);
        assert!(status.shadowed.is_empty(), "junk dir must not shadow");
        assert!(target.join("ppt-master/SKILL.md").is_file(), "builtin must survive");

        // Same for name-without-description (zod pick requires both).
        std::fs::write(junk.join("SKILL.md"), "---\nname: ppt-master\n---\n").unwrap();
        let status = reconcile_builtin_shadowing(&src, &target, &config);
        assert!(status.shadowed.is_empty(), "name-only frontmatter must not shadow");
        assert!(target.join("ppt-master/SKILL.md").is_file());

        let _ = std::fs::remove_dir_all(&config);
    }

    #[test]
    fn reconcile_restores_builtin_after_user_removed() {
        let (config, src, target) = shadow_fixture("shadow-restore");
        let user = config.join("skills").join("ppt-master");
        std::fs::create_dir_all(&user).unwrap();
        std::fs::write(user.join("SKILL.md"), "---\nname: ppt-master\ndescription: mine\n---\n").unwrap();
        reconcile_builtin_shadowing(&src, &target, &config);
        assert!(!target.join("ppt-master").exists());

        // User removes their copy → builtin restored from bundle (full tree).
        std::fs::remove_dir_all(&user).unwrap();
        let status = reconcile_builtin_shadowing(&src, &target, &config);

        assert!(status.shadowed.is_empty());
        assert!(status.changed, "restore must report changed");
        assert!(target.join("ppt-master/SKILL.md").is_file());
        assert!(target.join("ppt-master/scripts/tool.py").is_file());
        assert!(
            !config.join("skills").join(".builtin.restore").exists(),
            "restore staging must be consumed"
        );

        let _ = std::fs::remove_dir_all(&config);
    }

    #[test]
    fn reconcile_heals_partial_builtin_tree() {
        let (config, src, target) = shadow_fixture("shadow-heal");
        // Simulate an interrupted earlier restore: builtin dir exists but has
        // no SKILL.md (partial tree). The old `.exists()` gate would keep this
        // corpse forever (sentinel still valid); the SKILL.md gate self-heals.
        std::fs::remove_dir_all(target.join("ppt-master")).unwrap();
        std::fs::create_dir_all(target.join("ppt-master/scripts")).unwrap();
        std::fs::write(target.join("ppt-master/scripts/leftover.py"), "x").unwrap();

        let status = reconcile_builtin_shadowing(&src, &target, &config);
        assert!(status.changed);
        assert!(target.join("ppt-master/SKILL.md").is_file(), "partial tree must be re-restored");
        assert!(target.join("ppt-master/scripts/tool.py").is_file());
        assert!(!target.join("ppt-master/scripts/leftover.py").exists(), "partial content replaced wholesale");

        let _ = std::fs::remove_dir_all(&config);
    }

    #[test]
    fn collect_user_skills_skips_builtin_dotdirs_and_roots() {
        let (config, _src, target) = shadow_fixture("shadow-collect");
        // builtin/ content must never count as a user skill.
        // Dot-dir (staging leftover) must be skipped.
        let stg = config.join("skills").join(".builtin.staging").join("deckcraft");
        std::fs::create_dir_all(&stg).unwrap();
        std::fs::write(stg.join("SKILL.md"), "---\nname: deckcraft\ndescription: x\n---\n").unwrap();
        // A stray SKILL.md at the skills ROOT must not be reported (deleting a
        // "skill" that is the root itself would nuke every user skill).
        std::fs::write(config.join("skills").join("SKILL.md"), "---\nname: root\ndescription: x\n---\n").unwrap();
        // Legit skills under both roots, one nested.
        let a = config.join("skill").join("alpha");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(a.join("SKILL.md"), "---\nname: alpha\ndescription: x\n---\n").unwrap();
        let b = config.join("skills").join("group").join("beta");
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(b.join("SKILL.md"), "---\nname: beta\ndescription: x\n---\n").unwrap();
        // A lowercase `skill.md` is not what opencode's case-sensitive glob
        // matches — must not be reported even on case-insensitive filesystems.
        let c = config.join("skills").join("lowercase");
        std::fs::create_dir_all(&c).unwrap();
        std::fs::write(c.join("skill.md"), "---\nname: lower\ndescription: x\n---\n").unwrap();

        let found = collect_user_skills(&config, &target, 6);
        let names: Vec<&str> = found.iter().map(|u| u.name.as_str()).collect();
        assert!(names.contains(&"alpha"));
        assert!(names.contains(&"beta"));
        assert!(!names.contains(&"root"), "root SKILL.md must not be reported");
        assert!(!names.contains(&"lower"), "lowercase skill.md must not be reported");
        assert!(
            !names.contains(&"deckcraft") && !names.contains(&"pptx-edit"),
            "builtin/ and dot-dir content leaked into user skills: {:?}",
            names
        );

        let _ = std::fs::remove_dir_all(&config);
    }

    #[cfg(unix)]
    #[test]
    fn collect_user_skills_follows_symlinked_installs() {
        let (config, _src, target) = shadow_fixture("shadow-link");
        // Skill-dev workflow: skills/ppt-master -> ~/dev/my-ppt (opencode's
        // glob follows symlinks, so shadowing must see it too).
        let real = config.join("elsewhere").join("my-ppt");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(real.join("SKILL.md"), "---\nname: ppt-master\ndescription: dev\n---\n").unwrap();
        std::os::unix::fs::symlink(&real, config.join("skills").join("ppt-master")).unwrap();

        let found = collect_user_skills(&config, &target, 6);
        assert!(
            found.iter().any(|u| u.name == "ppt-master"),
            "symlinked install must be collected"
        );

        let _ = std::fs::remove_dir_all(&config);
    }

    #[test]
    fn check_skill_dependencies_includes_python_probes() {
        // The command must always report the python probe entries + the
        // export-browser probe (all consumed by deckcraft) — regardless of host state.
        let deps = check_skill_dependencies();
        // "node" is deckcraft's optional P2b dep (editable pptx) — always reported
        // so the badge can show it, but OPTIONAL_DEPS keeps it from gating readiness.
        for name in ["python3", "python3.10+", "python-pptx", "chrome-or-edge", "node"] {
            assert!(
                deps.iter().any(|d| d.name == name),
                "missing dep entry: {}",
                name
            );
        }
    }

    #[test]
    fn feature_probe_code_runs_on_any_real_python() {
        // The probe snippet must be valid syntax even on old interpreters (it
        // GATES 3.10+, so it has to run on 3.9 and just print 0). Tolerant of
        // hosts without python (fake-interpreter tests cover parsing).
        let found = probe_bins(&skill_dep_path(), &["python3"]);
        let Some(py) = found.iter().find(|d| d.available).and_then(|d| d.path.clone()) else {
            return;
        };
        if !python_probe_allowed(&py) {
            return; // macOS CLT shim without CLT — executing it would pop a dialog
        }
        // Runs the REAL module list: a name that is not a valid python identifier
        // would make find_spec raise and the whole probe come back None, which the
        // fake-interpreter tests cannot see.
        let Some((ver, found)) = run_python_feature_probe(&py, PY_MODULES, Duration::from_secs(10))
        else {
            return; // interpreter present but not runnable (stub) — probe correctly rejected it
        };
        assert_eq!(found.len(), PY_MODULES.len());
        let Ok(out) = sys_cmd(&py)
            .args(["-c", "import sys; print(sys.version_info >= (3, 10))"])
            .output()
        else {
            return;
        };
        let expect = String::from_utf8_lossy(&out.stdout).trim() == "True";
        assert_eq!(ver, expect);
    }
}

/// Port lifecycle. Two paths are deliberately left to real-machine e2e:
///   - `prepare_port`'s healthy-**orphan** branch, which needs a listener
///     reparented to pid 1 (double-fork) and then kills it.
///   - `shutdown_sidecars` phase 2, which mutates the global registry and
///     kills browser MCP processes.
/// Everything else below runs against real sockets and real child processes.
#[cfg(test)]
mod boot_gate_tests {
    use super::*;

    /// The renderer's startup gate, both halves in one test on purpose: `BOOT_PORTS_READY`
    /// is process-global and latches, so "blocks before the signal" and "passes after it"
    /// cannot be separate tests — the second would decide the first's outcome.
    ///
    /// What this pins down is the property the white-screen fix rests on: the gate is a
    /// *wait*, not a poll of some already-true default. If `await_boot_ports_ready`
    /// returned immediately before the coordinator had chosen a port, the renderer would
    /// silently build every base URL from the preferred ports and talk to nobody.
    #[test]
    fn ports_gate_blocks_until_the_coordinator_signals() {
        // Before the signal: the wait must actually park.
        let started = std::time::Instant::now();
        await_boot_ports_ready(Duration::from_millis(150));
        assert!(
            started.elapsed() >= Duration::from_millis(140),
            "gate returned early ({:?}) — a renderer would race the port decision",
            started.elapsed()
        );

        // A late signal must wake a waiter already parked on the condvar, not just
        // callers that arrive afterwards.
        let waiter = std::thread::spawn(|| {
            let started = std::time::Instant::now();
            await_boot_ports_ready(Duration::from_secs(10));
            started.elapsed()
        });
        std::thread::sleep(Duration::from_millis(50));
        signal_boot_ports_ready();
        let waited = waiter.join().expect("waiter panicked");
        assert!(
            waited < Duration::from_secs(5),
            "waiter was not woken by the signal (waited {:?}) — it timed out instead",
            waited
        );

        // Latched: every later caller passes straight through.
        let started = std::time::Instant::now();
        await_boot_ports_ready(Duration::from_secs(10));
        assert!(started.elapsed() < Duration::from_millis(100), "gate did not latch open");
    }

    /// `shutdown_sidecars` raises this before it drains the registry; `start_sidecar`
    /// re-reads it *after* registering a freshly-spawned child. That order is what makes
    /// the handoff total: if the drain already happened, the spawner sees the barrier and
    /// kills its own child; if the drain happens later, it sees the entry and kills it.
    /// Neither side can leave a sidecar that nobody owns.
    #[test]
    fn shutdown_barrier_is_visible_to_a_spawner_that_registered_after_the_drain() {
        assert!(!shutting_down(), "barrier must start down");

        // Simulate the drain half of `shutdown_sidecars` (without killing anything).
        SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
        let drained: Vec<SidecarEntry> = match SIDECAR_REGISTRY.lock() {
            Ok(mut reg) => std::mem::take(&mut *reg),
            Err(poisoned) => std::mem::take(&mut *poisoned.into_inner()),
        };
        assert!(drained.is_empty(), "no test spawns real sidecars");

        // The spawner's half: register, then re-check. It must find the barrier up.
        if let Ok(mut reg) = SIDECAR_REGISTRY.lock() {
            reg.push(SidecarEntry { name: "opencode-server", port: 65535, pid: Some(u32::MAX), identity: None, child: None, exited: None });
        }
        assert!(
            shutting_down(),
            "a sidecar registered after the drain would never be killed by anyone"
        );

        // A sidecar that goes ready now must not re-create the `ports.json` that
        // shutdown already deleted — the leftover would name dead ports, and the next
        // launch's `reap_orphaned_sidecars` would read it as a crashed instance.
        //
        // `write_ports_json` writes to the real run dir, so this compares the file
        // before and after rather than asserting on a return value: were the guard ever
        // removed, this test would be the thing that catches it (a bare call would just
        // clobber the file and still pass).
        let before = std::fs::read_to_string(ports_json_path()).ok();
        write_ports_json();
        let after = std::fs::read_to_string(ports_json_path()).ok();
        assert_eq!(before, after, "write_ports_json wrote while shutting down");

        // Leave the process as we found it: this static is global to the test binary.
        if let Ok(mut reg) = SIDECAR_REGISTRY.lock() {
            drop_registry_entry(&mut reg, "opencode-server", u32::MAX);
        }
        SHUTTING_DOWN.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use std::net::TcpListener;

    /// Re-entry point for the child process spawned by `spawn_fake_sidecar`.
    /// A no-op during a normal test run (the env var is unset).
    ///
    /// Being the test binary itself is the trick: we copy it to a file *named*
    /// like a sidecar, so the child's executable name is what `process_exe_name`
    /// reads back. That gives the positive path (recognise and reclaim our own
    /// process) real coverage on all three platforms, with no built sidecar.
    #[test]
    fn fake_sidecar_listener() {
        let Ok(port) = std::env::var("ULTRAWORK_TEST_FAKE_SIDECAR_PORT") else {
            return;
        };
        let port: u16 = port.parse().expect("port");
        let _listener = TcpListener::bind(("127.0.0.1", port)).expect("fake sidecar bind");
        // Hold the port, answer nothing: an Ultrawork sidecar that has hung.
        std::thread::sleep(Duration::from_secs(60));
    }

    struct FakeSidecar {
        child: std::process::Child,
        port: u16,
        _dir: PathBuf,
    }

    impl Drop for FakeSidecar {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = std::fs::remove_dir_all(&self._dir);
        }
    }

    /// Fixed ports for the tests that need a child process to bind one. All sit
    /// *below* the ephemeral range (49152+) so a sibling test's `bind(0)` can
    /// never be handed the same number — see `prepare_port_accepts_a_free_port`
    /// for what happens otherwise. One port per test, no sharing.
    const PORT_RECLAIM: u16 = 45_991;
    const PORT_KILL_NO_OWNER: u16 = 45_992;
    const PORT_SPARE_STRANGER: u16 = 45_993;

    /// Spawn a live process whose executable file name is `exe_name`, listening
    /// on `port` and answering no HTTP at all.
    fn spawn_fake_sidecar(exe_name: &str, port: u16) -> FakeSidecar {
        assert!(!is_port_in_use(port), "test port {port} unexpectedly occupied");

        let dir = std::env::temp_dir().join(format!("ultrawork-porttest-{}-{}", std::process::id(), port));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join(if cfg!(windows) { format!("{exe_name}.exe") } else { exe_name.to_string() });
        std::fs::copy(std::env::current_exe().unwrap(), &exe).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        // Retry ETXTBSY. `fs::copy` above has closed its write handle by the time it
        // returns, but that is not enough on Linux: cargo test runs these lifecycle
        // tests in parallel, and a sibling thread that forks while our copy is still
        // open inherits that write fd. The child then execs a file the kernel still
        // considers open-for-write and the spawn fails with ETXTBSY (26) — which is
        // why this only ever failed on ubuntu, never on macOS or Windows (neither
        // enforces ETXTBSY). The inherited fd is closed as soon as the sibling's
        // exec completes, so the window is milliseconds; retrying rides it out
        // without serialising the tests.
        let spawn_deadline = std::time::Instant::now();
        let mut child = loop {
            match sys_cmd(&exe)
                .args(["lifecycle_tests::fake_sidecar_listener", "--exact", "--nocapture"])
                .env("ULTRAWORK_TEST_FAKE_SIDECAR_PORT", port.to_string())
                .spawn()
            {
                Ok(child) => break child,
                // raw_os_error, not ErrorKind: ErrorKind::ExecutableFileBusy is still
                // unstable. Gated on unix because 26 is ETXTBSY only there — on
                // Windows that number is an unrelated Win32 code, and retrying it
                // would just delay a real failure by 5s.
                Err(e)
                    if cfg!(unix)
                        && e.raw_os_error() == Some(26)
                        && spawn_deadline.elapsed() < Duration::from_secs(5) =>
                {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => panic!("spawn fake sidecar: {e:?}"),
            }
        };

        // Wait for it to actually hold the port — and notice a child that died
        // (e.g. failed to bind) instead of blocking for the full timeout. Timed
        // from here, not from the spawn attempt: retries above must not eat into
        // the bind window.
        let start = std::time::Instant::now();
        while !is_port_in_use(port) {
            if let Ok(Some(status)) = child.try_wait() {
                panic!("fake sidecar exited before binding {port}: {status}");
            }
            assert!(start.elapsed() < Duration::from_secs(10), "fake sidecar never bound {port}");
            std::thread::sleep(Duration::from_millis(50));
        }
        FakeSidecar { child, port, _dir: dir }
    }

    #[test]
    #[cfg(unix)] // process_ppid uses `ps` and is intentionally None on Windows
    fn process_ppid_resolves_self_and_misses_dead_pid() {
        // The current test process always has a live parent.
        let ppid = process_ppid(std::process::id());
        assert!(ppid.is_some(), "current process must have a parent pid");

        // A PID that cannot exist (max u32) has no ppid.
        assert_eq!(process_ppid(u32::MAX), None);
    }

    #[test]
    fn free_port_has_no_orphaned_listener() {
        // Nothing listens on this port in the test environment, so there is no
        // orphan to report. (We pick a high, unlikely-bound port.)
        assert!(!port_listener_orphaned(59_237));
    }

    #[test]
    fn netstat_parse_keeps_only_listeners_on_the_port() {
        // Row 2 is the bug this fix exists for: an unrelated process whose
        // *outbound* connection drew 4098 as its ephemeral local port. It must
        // never be reported — `kill_port_listeners` would kill it.
        let out = "\
  TCP    127.0.0.1:4098         0.0.0.0:0              LISTENING       111
  TCP    127.0.0.1:4098         93.184.216.34:443      ESTABLISHED     222
  TCP    127.0.0.1:5000         127.0.0.1:4098         ESTABLISHED     333
  TCP    127.0.0.1:14098        0.0.0.0:0              LISTENING       444
  TCP    127.0.0.1:4098         0.0.0.0:0              LISTENING       0
";
        assert_eq!(parse_netstat_listening_pids(out, 4098), vec![111]);
    }

    #[test]
    fn netstat_parse_survives_a_localized_state_column() {
        // Should a localized Windows translate the state column, the wildcard
        // foreign address `0.0.0.0:0` still identifies the listener — and the
        // innocent outbound connection (row 2) still has a real peer, so it
        // stays excluded.
        let out = "\
  TCP    127.0.0.1:4098         0.0.0.0:0              正在侦听        111
  TCP    127.0.0.1:4098         93.184.216.34:443      已建立          222
";
        assert_eq!(parse_netstat_listening_pids(out, 4098), vec![111]);
    }

    #[test]
    fn linux_proc_exe_deleted_suffix_is_stripped() {
        // `/proc/<pid>/exe` gains " (deleted)" the moment an update overwrites
        // the binary of a still-running sidecar. That is exactly when we need
        // to recognise it, so the suffix must never reach the name matcher.
        assert_eq!(
            exe_name_from_proc_link("/opt/ultrawork/opencode-server (deleted)").as_deref(),
            Some("opencode-server")
        );
        assert_eq!(
            exe_name_from_proc_link("/opt/ul/knowledge-sidecar-x86_64-unknown-linux-gnu (deleted)").as_deref(),
            Some("knowledge-sidecar-x86_64-unknown-linux-gnu")
        );
        assert_eq!(exe_name_from_proc_link("/opt/ultrawork/acp-client").as_deref(), Some("acp-client"));
        assert_eq!(exe_name_from_proc_link("/").as_deref(), None);

        // Round-trip through the real matcher: a deleted-on-disk sidecar is ours.
        let name = exe_name_from_proc_link("/opt/ultrawork/opencode-server (deleted)").unwrap();
        assert!(exe_matches_sidecar(&name, "opencode-server"));

        // The bare-name shape is the one that silently broke: `starts_with`
        // cannot rescue it, because " (deleted)" begins with a space, not '-'.
        assert!(!exe_matches_sidecar("opencode-server (deleted)", "opencode-server"));
        assert!(exe_matches_sidecar("opencode-server", "opencode-server"));
    }

    #[test]
    fn lsof_parse_dedupes_and_ignores_junk() {
        assert_eq!(parse_lsof_pids("812\n812\n\n  913 \nnot-a-pid\n0\n"), vec![812, 913]);
    }

    #[test]
    fn exe_matches_sidecar_covers_bundle_dev_and_windows_shapes() {
        // Bundled app, `tauri dev` (target-triple suffix), and Windows.
        assert!(exe_matches_sidecar("opencode-server", "opencode-server"));
        assert!(exe_matches_sidecar("opencode-server-aarch64-apple-darwin", "opencode-server"));
        assert!(exe_matches_sidecar("channel-gateway-universal-apple-darwin", "channel-gateway"));
        assert!(exe_matches_sidecar("knowledge-sidecar.exe", "knowledge-sidecar"));

        // Windows release build: target-triple suffix *and* `.exe`.
        assert!(exe_matches_sidecar("opencode-server-x86_64-pc-windows-msvc.exe", "opencode-server"));

        // Strangers — killing any of these would be the bug.
        assert!(!exe_matches_sidecar("node", "acp-client"));
        assert!(!exe_matches_sidecar("postgres", "knowledge-sidecar"));
        assert!(!exe_matches_sidecar("opencode-serverx", "opencode-server"));
        assert!(!exe_matches_sidecar("", "opencode-server"));
    }

    #[test]
    fn tasklist_parse_handles_the_comma_in_the_memory_column_and_no_match() {
        assert_eq!(
            parse_tasklist_image_name("\"knowledge-sidecar.exe\",\"1234\",\"Console\",\"1\",\"12,345 K\"\r\n")
                .as_deref(),
            Some("knowledge-sidecar.exe")
        );
        // No match → unquoted INFO line (localized) → fail closed.
        assert_eq!(parse_tasklist_image_name("INFO: No tasks are running which match.\r\n"), None);
        assert_eq!(parse_tasklist_image_name(""), None);
        assert_eq!(parse_tasklist_image_name("\"\",\"1234\""), None);
    }

    #[test]
    fn prepare_port_accepts_a_free_port() {
        // Happy path: nothing listening → spawn away.
        //
        // Deliberately NOT `bind(0)`-then-drop to find a free port: the sibling
        // tests in this module bind ephemeral ports concurrently, and the kernel
        // hands the port we just released straight to one of them (observed: 5
        // failures in 6 runs). Pick a fixed port *below* the ephemeral range
        // (49152-65535 on macOS/Linux, 49152+ on Windows) so no `bind(0)`
        // anywhere can collide with it.
        //
        // That flake is worth remembering: it is the same bind→close→spawn
        // TOCTOU window that phase ③ of discussions/029 has to retry around.
        const PORT: u16 = 45_997;
        assert!(!is_port_in_use(PORT), "test port {PORT} unexpectedly occupied");
        assert_eq!(prepare_port("opencode-server", PORT, "/global/health", None), Ok(false));
    }

    #[test]
    fn a_real_listener_is_found_but_never_attributed_to_a_sidecar() {
        // Bind an ephemeral port from *this* test process. It is a genuine
        // listener, so it must be discoverable...
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        let me = std::process::id();

        let pids = listening_pids_on_port(port);
        assert!(pids.contains(&me), "listening pid {} not found on port {}: {:?}", me, port, pids);

        // ...yet it is emphatically not one of our sidecars, so the kill path
        // must refuse to claim it. This is the whole point of the fix.
        assert!(!process_is_sidecar(me, "knowledge-sidecar"));
        assert!(!process_is_sidecar(me, "opencode-server"));
    }

    #[test]
    fn process_exe_name_is_exact_for_names_past_linux_comm_truncation() {
        // The test binary is `ultrawork_lib-<16 hex>` — far past Linux's 15-char
        // `comm` limit (TASK_COMM_LEN). If `process_exe_name` ever regresses to
        // `ps -o comm=` on Linux this fails there, and only there: a truncated
        // name means we stop recognising `knowledge-sidecar` (17 chars) as ours
        // and can never reclaim its port.
        let expected = std::env::current_exe()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(expected.len() > 15, "test binary name too short to expose truncation: {expected}");

        let actual = process_exe_name(std::process::id()).expect("own exe name must resolve");
        assert!(
            actual.eq_ignore_ascii_case(&expected),
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn unresolvable_pid_is_never_treated_as_ours() {
        // Fail closed: if we cannot name the process, we do not kill it.
        assert_eq!(process_exe_name(u32::MAX), None);
        assert!(!process_is_sidecar(u32::MAX, "opencode-server"));
    }

    #[test]
    fn prepare_port_never_reclaims_a_same_named_sidecar_without_creation_identity() {
        let fake = spawn_fake_sidecar("knowledge-sidecar", PORT_RECLAIM);
        assert!(prepare_port("knowledge-sidecar", fake.port, "/kb/health", None).is_err());
        assert!(is_port_in_use(fake.port), "same basename is not ownership evidence");
    }

    #[test]
    fn kill_port_listeners_with_no_owner_kills_the_listener() {
        // The orphan branch passes owner=None (ownership already proven by the
        // health check). It must still kill exactly the listener.
        let fake = spawn_fake_sidecar("acp-client", PORT_KILL_NO_OWNER);
        assert_eq!(kill_port_listeners(fake.port, None), 1);
        assert!(!is_port_in_use(fake.port));
    }

    #[test]
    fn kill_port_listeners_spares_a_listener_it_cannot_attribute() {
        // Same live listener, wrong owner name → untouched.
        let fake = spawn_fake_sidecar("knowledge-sidecar", PORT_SPARE_STRANGER);
        assert_eq!(kill_port_listeners(fake.port, Some("opencode-server")), 0);
        assert!(is_port_in_use(fake.port), "a listener we cannot attribute must survive");
    }

    #[test]
    fn prepare_port_does_not_reuse_a_healthy_listener_without_ownership() {
        // A prior instance's sidecar that is alive and healthy is reused, not killed.
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().unwrap().port();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_rx = stop.clone();

        let server = std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_rx.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok");
            }
        });

        assert!(prepare_port("knowledge-sidecar", port, "/kb/health", None).is_err());
        assert!(is_port_in_use(port), "a healthy foreign listener must survive");

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = TcpStream::connect(("127.0.0.1", port)); // unblock accept()
        let _ = server.join();
    }

    #[test]
    fn prepare_port_errors_out_rather_than_killing_a_stranger() {
        // This test process plays the stranger: it holds the port and never
        // answers /kb/health. Before this fix, `prepare_port` would have killed
        // it — i.e. cargo test would have killed itself.
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();

        let err = prepare_port("knowledge-sidecar", port, "/kb/health", None)
            .expect_err("an unhealthy stranger on the port must not yield a usable port");
        assert!(
            err.contains("another application"),
            "error should name the real cause, got: {err}"
        );

        // The stranger survived, and still holds its port.
        assert!(listening_pids_on_port(port).contains(&std::process::id()));
    }
}

#[cfg(test)]
mod provider_test_tests {
    use super::*;

    #[test]
    fn openai_url_appends_models() {
        assert_eq!(
            build_provider_test_url("https://api.example.com/v1", "openai"),
            "https://api.example.com/v1/models"
        );
        // Trailing slash is trimmed (no double slash).
        assert_eq!(
            build_provider_test_url("https://api.example.com/v1/", "openai"),
            "https://api.example.com/v1/models"
        );
    }

    #[test]
    fn anthropic_url_inserts_v1_when_missing() {
        assert_eq!(
            build_provider_test_url("https://api.anthropic.com", "anthropic"),
            "https://api.anthropic.com/v1/models"
        );
        // …but does not double it when already present.
        assert_eq!(
            build_provider_test_url("https://gw.example.com/v1", "anthropic"),
            "https://gw.example.com/v1/models"
        );
    }

    #[test]
    fn status_classification() {
        assert_eq!(classify_provider_status(0), "network");
        assert_eq!(classify_provider_status(200), "ok");
        assert_eq!(classify_provider_status(204), "ok");
        assert_eq!(classify_provider_status(401), "auth");
        assert_eq!(classify_provider_status(403), "auth");
        assert_eq!(classify_provider_status(404), "notfound");
        assert_eq!(classify_provider_status(500), "http");
    }

    // ── Office CLI connectors (lark-cli) ────────────────────────────

    #[test]
    fn lark_archive_name_has_pinned_checksum() {
        // Whatever platform this test runs on, the derived archive name must
        // resolve to a pinned digest — otherwise install_office_cli can never
        // succeed on that platform (riscv64 is deliberately unsupported).
        let archive = lark_cli_archive_name().expect("supported platform");
        assert!(
            expected_lark_checksum(&archive).is_some(),
            "no pinned checksum for {}",
            archive
        );
        assert!(archive.starts_with(&format!("lark-cli-{}-", LARK_CLI_VERSION)));
    }

    #[test]
    fn lark_download_urls_pin_version_and_order() {
        let urls = lark_cli_download_urls("lark-cli-1.0.65-darwin-arm64.tar.gz");
        assert_eq!(urls.len(), 2);
        assert!(urls[0].starts_with("https://github.com/larksuite/cli/releases/download/v1.0.65/"));
        assert!(urls[1].starts_with("https://registry.npmmirror.com/-/binary/lark-cli/v1.0.65/"));
    }

    #[test]
    fn lark_config_url_extraction() {
        // Real output line (2026-07-06 live run): bare URL on its own line.
        assert_eq!(
            find_user_code_url("  https://open.feishu.cn/page/cli?user_code=PTHH-PBKL&lpv=1.0.65&ocv=1.0.65&from=cli"),
            Some("https://open.feishu.cn/page/cli?user_code=PTHH-PBKL&lpv=1.0.65&ocv=1.0.65&from=cli".to_string())
        );
        // Prose around the URL must not leak into the token.
        assert_eq!(
            find_user_code_url("open https://x.cn/cli?user_code=AB-CD now"),
            Some("https://x.cn/cli?user_code=AB-CD".to_string())
        );
        // URLs without the pairing parameter are not the setup URL.
        assert_eq!(find_user_code_url("see https://open.feishu.cn/document"), None);
        // QR-code noise and plain text yield nothing.
        assert_eq!(find_user_code_url("████ ▄▄▄▄▄ ████"), None);
        assert_eq!(find_user_code_url("等待配置应用..."), None);
    }

    #[test]
    fn lark_auth_status_classification() {
        // Real not-configured output (2026-07-06 live run, stderr, exit 3).
        let (state, _) = classify_lark_auth_status(
            r#"{"ok":false,"error":{"type":"config","subtype":"not_configured","message":"not configured","hint":"run config init"}}"#,
        );
        assert_eq!(state, CliConnectorState::NotConfigured);

        let (state, _) = classify_lark_auth_status(
            r#"{"ok":false,"error":{"type":"auth","subtype":"user_unauthorized","message":"not logged in"}}"#,
        );
        assert_eq!(state, CliConnectorState::NotAuthorized);

        // Real configured-but-not-logged-in status document (2026-07-06 live
        // run, stdout, exit 0 — note: NO `ok` field at all).
        let (state, _) = classify_lark_auth_status(
            r#"{"appId":"cli_aac1ebcc423adbc6","brand":"feishu","defaultAs":"auto","identities":{"bot":{"status":"ready","available":true,"message":"Bot identity: ready"},"user":{"status":"missing","available":false,"message":"User identity: missing (no user logged in)","hint":"run: lark-cli auth login --help"}},"identity":"bot","note":"User identity is missing"}"#,
        );
        assert_eq!(state, CliConnectorState::NotAuthorized);

        // Authorized status document (user identity available).
        let (state, name) = classify_lark_auth_status(
            r#"{"appId":"cli_x","brand":"feishu","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true,"userName":"张三"}},"identity":"user"}"#,
        );
        assert_eq!(state, CliConnectorState::Connected);
        assert_eq!(name.as_deref(), Some("张三"));

        // Available user but dead token — never paint the card green.
        let (state, _) = classify_lark_auth_status(
            r#"{"identities":{"user":{"status":"ready","available":true,"tokenStatus":"expired"}}}"#,
        );
        assert_eq!(state, CliConnectorState::NotAuthorized);

        // Bare ok:true (lark-shared doc shape, no identities).
        let (state, _) = classify_lark_auth_status(r#"{"ok":true}"#);
        assert_eq!(state, CliConnectorState::Connected);

        let (state, detail) = classify_lark_auth_status("segfault: not json");
        assert_eq!(state, CliConnectorState::Error);
        assert!(detail.unwrap().contains("segfault"));

        let (state, detail) = classify_lark_auth_status(
            r#"{"ok":false,"error":{"type":"network","message":"dial timeout"}}"#,
        );
        assert_eq!(state, CliConnectorState::Error);
        assert_eq!(detail.as_deref(), Some("dial timeout"));

        // Unrecognized-but-valid JSON is an explicit error with a detail (an
        // empty detail would suppress the UI banner — real-device lesson).
        let (state, detail) = classify_lark_auth_status(r#"{"something":"else"}"#);
        assert_eq!(state, CliConnectorState::Error);
        assert!(detail.is_some());

        // Every Error verdict must carry a NON-EMPTY detail ("" is falsy in
        // JS and hides the banner): null error object, message-less error,
        // and fully empty output all get a generic explanation.
        for raw in [r#"{"ok":false,"error":null}"#, r#"{"ok":false,"error":{"type":"weird"}}"#, ""] {
            let (state, detail) = classify_lark_auth_status(raw);
            assert_eq!(state, CliConnectorState::Error, "raw={raw}");
            assert!(
                detail.as_deref().is_some_and(|d| !d.trim().is_empty()),
                "empty detail for raw={raw}"
            );
        }
    }

    #[test]
    #[cfg(unix)] // ExitStatus::from_raw is unix-only; the fn under test is pure
    fn cli_json_output_prefers_stdout_falls_back_to_stderr() {
        use std::os::unix::process::ExitStatusExt as _;
        let mk = |stdout: &str, stderr: &str| std::process::Output {
            status: std::process::ExitStatus::from_raw(0),
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
        };
        // Success JSON on stdout wins even when stderr has noise.
        assert_eq!(cli_json_output(&mk(r#"{"ok":true}"#, "notice")), r#"{"ok":true}"#);
        // Typed error JSON on stderr (real-device finding: not_configured
        // arrives there with empty stdout) is picked up.
        assert_eq!(
            cli_json_output(&mk("  \n", r#"{"ok":false}"#)),
            r#"{"ok":false}"#
        );
        assert_eq!(cli_json_output(&mk("", "")), "");
    }

    #[test]
    fn complete_auth_classification() {
        // exit 0 → success regardless of output.
        assert!(classify_complete_auth(true, "", "").is_ok());
        // Real partial-grant payload (2026-07-06 live run): nonzero exit +
        // authorization_complete on stderr with granted/missing lists — this
        // IS success (the status probe decides the final state).
        assert!(classify_complete_auth(
            false,
            "",
            r#"{"already_granted":[],"event":"authorization_complete","granted":["im:message:recall","contact:user.basic_profile:readonly","auth:user.id:read","offline_access"],"missing":["approval:approval:read","attendance:attendance:read"]}"#,
        )
        .is_ok());
        // Same event on stdout also counts.
        assert!(classify_complete_auth(false, r#"{"event":"authorization_complete","granted":[]}"#, "").is_ok());
        // Typed error surfaces its message.
        let err = classify_complete_auth(
            false,
            "",
            r#"{"ok":false,"error":{"type":"auth","subtype":"expired","message":"device code expired"}}"#,
        )
        .unwrap_err();
        assert_eq!(err, "device code expired");
        // Garbage output → raw tail, capped.
        let err = classify_complete_auth(false, "boom not json", "").unwrap_err();
        assert!(err.contains("boom"));
    }

    #[test]
    fn lark_version_parse() {
        assert_eq!(parse_lark_cli_version("lark-cli version 1.0.65\n"), Some("1.0.65".to_string()));
        assert_eq!(parse_lark_cli_version(""), None);
        assert_eq!(parse_lark_cli_version("command not found"), None);
    }

    #[test]
    fn lark_device_login_parse() {
        // Real shape (2026-07-06 live run, v1.0.65): verification_url with the
        // user_code embedded; no separate user_code/interval fields.
        let login = parse_lark_device_login(
            r#"{"device_code":"O_sB.xyz","expires_in":600,"hint":"**MUST generate QR code**","verification_url":"https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=F1&user_code=UEJ9-TT8C"}"#,
        )
        .expect("parses real shape");
        assert_eq!(login.device_code.as_deref(), Some("O_sB.xyz"));
        assert_eq!(
            login.verification_uri.as_deref(),
            Some("https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=F1&user_code=UEJ9-TT8C")
        );
        assert_eq!(login.expires_in, Some(600));

        // Doc-derived spelling still accepted as fallback.
        let login = parse_lark_device_login(
            r#"{"ok":true,"device_code":"dc123","user_code":"AB-CD","verification_uri":"https://v","verification_uri_complete":"https://v?u=AB-CD","expires_in":300,"interval":5}"#,
        )
        .expect("parses");
        assert_eq!(login.device_code.as_deref(), Some("dc123"));
        assert_eq!(login.verification_uri.as_deref(), Some("https://v"));
        assert_eq!(login.verification_uri_complete.as_deref(), Some("https://v?u=AB-CD"));
        assert_eq!(login.expires_in, Some(300));

        // Typed error surfaces its message.
        let err = parse_lark_device_login(
            r#"{"ok":false,"error":{"type":"config","subtype":"not_configured","message":"not configured"}}"#,
        )
        .unwrap_err();
        assert!(err.contains("not configured"));

        // Missing device_code is an error, not a panic.
        assert!(parse_lark_device_login(r#"{"ok":true}"#).is_err());
        assert!(parse_lark_device_login("garbage").is_err());
    }

    // ── Office CLI connectors (dws / DingTalk) ──────────────────────
    //
    // All payloads below are REAL captures (device-verified 2026-07-06/07,
    // dws v1.0.47) — the contracts differ from lark-cli on several axes
    // (gotchas §14); re-verify on every pin bump.

    #[test]
    fn dws_archive_name_has_pinned_checksum() {
        let archive = dws_archive_name().expect("supported platform");
        assert!(expected_dws_checksum(&archive).is_ok(), "no pinned checksum for {archive}");
        assert!(archive.starts_with("dws-"));
    }

    #[test]
    fn dws_version_parse() {
        // Real output: version is the 3rd token with a leading 'v' and a
        // trailing build tuple — lark's "last token" rule would grab junk.
        assert_eq!(
            parse_dws_version("dws version v1.0.47 (b63e1b4, 2026-07-05T16:50:11Z)\n"),
            Some("1.0.47".to_string())
        );
        assert_eq!(parse_dws_version(""), None);
        assert_eq!(parse_dws_version("command not found"), None);
    }

    #[test]
    fn dws_auth_status_classification() {
        // Logged OUT is a SUCCESS envelope on stdout with exit 0 (real
        // capture) — the opposite of lark's typed-error-on-stderr.
        let (state, _) = classify_dws_auth_status(
            r#"{"success":true,"authenticated":false,"message":"未登录"}"#,
        );
        assert_eq!(state, CliConnectorState::NotAuthorized);

        // Logged in (real capture shape, identifiers anonymized):
        // `authenticated` is the verdict.
        let (state, detail) = classify_dws_auth_status(
            r#"{"success":true,"authenticated":true,"token_valid":true,"refresh_token_valid":true,"expires_at":"2026-07-07T12:56:08.754604+08:00","refresh_expires_at":"2026-08-06T10:56:08.754604+08:00","corp_id":"ding0000000000000000000000000000","corp_name":"某某科技有限公司","user_id":"10000000000000000000","user_name":"张三"}"#,
        );
        assert_eq!(state, CliConnectorState::Connected);
        assert_eq!(detail.as_deref(), Some("张三 · 某某科技有限公司"));

        // Both tokens dead must not render green even if authenticated:true.
        let (state, _) = classify_dws_auth_status(
            r#"{"success":true,"authenticated":true,"token_valid":false,"refresh_token_valid":false}"#,
        );
        assert_eq!(state, CliConnectorState::NotAuthorized);

        // Official error envelope (error-codes.md shape).
        let (state, detail) = classify_dws_auth_status(
            r#"{"success":false,"code":"AUTH_TOKEN_EXPIRED","message":"Token验证失败"}"#,
        );
        assert_eq!(state, CliConnectorState::Error);
        assert_eq!(detail.as_deref(), Some("Token验证失败"));

        // stderr error document (doctor/login shape) fed through the same
        // path: auth category maps to NotAuthorized.
        let (state, _) = classify_dws_auth_status(
            r#"{"error":{"category":"auth","code":2,"message":"token expired"}}"#,
        );
        assert_eq!(state, CliConnectorState::NotAuthorized);

        // Garbage / empty keep a non-empty detail (UI banner contract).
        let (state, detail) = classify_dws_auth_status("segfault: not json");
        assert_eq!(state, CliConnectorState::Error);
        assert!(detail.is_some_and(|d| !d.is_empty()));
        let (state, detail) = classify_dws_auth_status("   ");
        assert_eq!(state, CliConnectorState::Error);
        assert_eq!(detail.as_deref(), Some("empty output from dws"));
    }

    #[test]
    fn dws_device_box_url_extraction() {
        // Real stderr box line (2026-07-06 live run) — border glyphs around.
        assert_eq!(
            find_user_code_url("  │    https://login.dingtalk.com/oauth2/device/verify.htm?user_code=BRPX-DJXX         │"),
            Some("https://login.dingtalk.com/oauth2/device/verify.htm?user_code=BRPX-DJXX".to_string())
        );
        // The bare `link:` line has no user_code and must NOT match.
        assert_eq!(
            find_user_code_url("  │    link: https://login.dingtalk.com/oauth2/device/verify.htm                       │"),
            None
        );
    }

    #[test]
    fn dws_login_failure_classification() {
        // Real capture shape (2026-07-07, admin name anonymized): human
        // warning block + pretty-printed error JSON on stderr, exit 2 — the
        // not-enabled case is a GUIDED state carrying the super-admin line
        // the CLI already extracted.
        let lines: Vec<String> = r#"● Step 4: Checking organization CLI auth status...

⚠️  CLI data access is not enabled for this organization
   The organization admin has not enabled "Allow members to access their personal data via CLI".

   组织主管理员：张三
   Please contact the organization super admin to enable it and re-login.

   Admin settings: https://open-dev.dingtalk.com/fe/old#/developerSettings

{
  "error": {
    "category": "auth",
    "code": 2,
    "message": "device authorization failed: CLI data access is not enabled for this organization, please contact admin to enable it"
  }
}"#
        .lines()
        .map(str::to_string)
        .collect();
        let (state, detail) = classify_dws_login_failure(&lines);
        assert_eq!(state, Some(CliConnectorState::NotEnabled));
        assert!(detail.contains("CLI data access is not enabled"));
        assert!(detail.contains("组织主管理员：张三"));

        // Any other structured failure is a plain error with the message.
        let lines: Vec<String> = "{\n  \"error\": {\n    \"category\": \"network\",\n    \"code\": 4,\n    \"message\": \"connect timeout\"\n  }\n}"
            .lines()
            .map(str::to_string)
            .collect();
        let (state, detail) = classify_dws_login_failure(&lines);
        assert_eq!(state, None);
        assert_eq!(detail, "connect timeout");

        // No JSON at all → last non-noise lines, never empty.
        let lines: Vec<String> =
            vec!["".into(), "polling ...".into(), "boom".into()];
        let (state, detail) = classify_dws_login_failure(&lines);
        assert_eq!(state, None);
        assert!(detail.contains("boom"));
        let (_, detail) = classify_dws_login_failure(&[]);
        assert!(!detail.is_empty());
    }

    #[test]
    fn dws_last_json_object_picks_tail_json() {
        let lines: Vec<String> = vec![
            "● [1] polling ...".into(),
            "{ not json".into(),
            "{".into(),
            "  \"error\": { \"code\": 2 }".into(),
            "}".into(),
        ];
        let v = last_json_object(&lines).expect("finds the tail JSON");
        assert_eq!(v.pointer("/error/code").and_then(|n| n.as_u64()), Some(2));
        assert!(last_json_object(&["nope".to_string()]).is_none());
    }

    // ── wecom-cli (Phase 3) — real-device payloads, v0.1.9 2026-07-07 ──

    #[test]
    fn wecom_install_spec_pins_platform_tarball() {
        let spec = match wecom_install_spec() {
            Ok(spec) => spec,
            // Upstream publishes no win-arm64 package — on a native
            // aarch64-windows toolchain the Err path IS the contract.
            Err(e) => {
                assert!(e.contains("arm64") || e.contains("Unsupported"), "{e}");
                return;
            }
        };
        // Both sources serve the same bytes — one digest, npmmirror first.
        assert_eq!(spec.urls.len(), 2);
        assert!(spec.urls[0].starts_with("https://registry.npmmirror.com/@wecom/cli-"));
        assert!(spec.urls[1].starts_with("https://registry.npmjs.org/@wecom/cli-"));
        for url in &spec.urls {
            assert!(url.ends_with(&format!("-{WECOM_CLI_VERSION}.tgz")), "unpinned url: {url}");
        }
        assert_eq!(spec.expected_sha256.len(), 64);
        // npm platform-package layout: binary under package/bin/.
        assert_eq!(spec.bin_subdir, &["package", "bin"]);
        assert!(spec.bin_name.starts_with("wecom-cli"));
    }

    #[test]
    fn wecom_version_parse() {
        // Real shape: `wecom-cli --version` → "wecom-cli 0.1.9".
        assert_eq!(parse_wecom_version("wecom-cli 0.1.9\n"), Some("0.1.9".to_string()));
        assert_eq!(parse_wecom_version(""), None);
        assert_eq!(parse_wecom_version("command not found"), None);
    }

    #[test]
    fn wecom_auth_show_classification() {
        // Real unauthorized shape: PLAIN TEXT on stdout, exit 0 — not JSON.
        let (state, detail) = classify_wecom_auth_show("unauthorized\n");
        assert_eq!(state, CliConnectorState::NotAuthorized);
        assert!(detail.is_none());

        // --auth-status variant tolerated.
        let (state, _) = classify_wecom_auth_show("authorized\n");
        assert_eq!(state, CliConnectorState::Connected);

        // Authorized shape (source v0.1.9): pretty JSON {id, create_time}.
        let (state, detail) = classify_wecom_auth_show(
            "{\n  \"id\": \"BOT-e2e-mock\",\n  \"create_time\": 1779874762\n}\n",
        );
        assert_eq!(state, CliConnectorState::Connected);
        assert_eq!(detail.as_deref(), Some("Bot BOT-e2e-mock"));

        // A numeric id is tolerated (authorized shape is source-derived until
        // real-device acceptance; sibling create_time IS a number).
        let (state, detail) = classify_wecom_auth_show(r#"{"id": 42, "create_time": 1}"#);
        assert_eq!(state, CliConnectorState::Connected);
        assert_eq!(detail.as_deref(), Some("Bot 42"));

        // JSON without an id — never a green card.
        let (state, detail) = classify_wecom_auth_show(r#"{"create_time": 1}"#);
        assert_eq!(state, CliConnectorState::Error);
        assert!(detail.is_some());

        // Garbage / empty: Error with a NON-EMPTY detail (UI banner contract).
        let (state, detail) = classify_wecom_auth_show("zsh: killed wecom-cli");
        assert_eq!(state, CliConnectorState::Error);
        assert!(!detail.unwrap().is_empty());
        let (state, detail) = classify_wecom_auth_show("   ");
        assert_eq!(state, CliConnectorState::Error);
        assert_eq!(detail.as_deref(), Some("empty output from wecom-cli"));
    }

    #[test]
    fn wecom_qr_url_extraction() {
        // Real init stdout line (v0.1.9): bare URL on its own line, scode param.
        assert_eq!(
            find_marked_url(
                "https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=SotEunMmCAFouE-K",
                "scode=",
            ),
            Some(
                "https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=SotEunMmCAFouE-K"
                    .to_string()
            )
        );
        // Non-marker URLs and QR/noise lines don't match.
        assert_eq!(find_marked_url("请打开二维码链接扫码: ", "scode="), None);
        assert_eq!(find_marked_url("https://work.weixin.qq.com/ai", "scode="), None);
        assert_eq!(find_marked_url("▀▄█▀▄█▀▄█", "scode="), None);
        // The dws marker still routes through the same helper.
        assert_eq!(
            find_user_code_url("see https://x.cn/verify.htm?user_code=AB-CD ok"),
            Some("https://x.cn/verify.htm?user_code=AB-CD".to_string())
        );
    }

    #[test]
    fn wecom_init_failure_classification() {
        // anyhow terminal verdict wins over earlier progress lines.
        let lines: Vec<String> = vec![
            "正在获取二维码...".into(),
            "请打开二维码链接扫码: ".into(),
            "https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=X".into(),
            "▀▄█ ▄▀█ █▄▀".into(),
            "等待扫码中...".into(),
            "Error: 扫码超时（5 分钟），请重试。".into(),
        ];
        let (state, msg) = classify_wecom_init_failure(&lines);
        assert!(state.is_none(), "wecom has no guided failure state");
        assert_eq!(msg, "扫码超时（5 分钟），请重试。");

        // No Error: line → last non-noise lines; QR glyphs AND cliclack frame
        // lines both filtered out of the user-facing message.
        let lines: Vec<String> =
            vec!["┌  企业微信机器人初始化".into(), "▀▄█▀▄█".into(), "初始化失败 ❌".into()];
        let (_, msg) = classify_wecom_init_failure(&lines);
        assert_eq!(msg, "初始化失败 ❌");

        // Empty output still yields a non-empty message.
        let (_, msg) = classify_wecom_init_failure(&[]);
        assert!(!msg.is_empty());
    }

    #[test]
    fn cli_connector_registry_integrity() {
        // Ids unique, non-empty, and aligned with the UI card list.
        let ids: Vec<&str> = CLI_CONNECTORS.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["lark", "dingtalk", "wecom"]);
        let unique: std::collections::HashSet<&&str> = ids.iter().collect();
        assert_eq!(unique.len(), ids.len());
        // Only lark has an app-binding step.
        for def in CLI_CONNECTORS {
            assert_eq!(def.start_config.is_some(), def.id == "lark", "{}", def.id);
        }
        // Row wiring: every probe fn must report ITS row's id (all five fields
        // share a signature, so a swapped fn pointer compiles fine — this and
        // the never-panics smoke are what actually catch it).
        for def in CLI_CONNECTORS {
            assert_eq!((def.probe)().id, def.id, "swapped probe pointer");
        }
        assert!(connector_def("wecom").is_ok());
        let err = connector_def("nope").err().expect("unknown id must be rejected");
        assert!(err.contains("unknown CLI connector"));
    }

    #[test]
    fn cli_checksum_tables_complete_and_wellformed() {
        // Platform-key coverage can't be exercised across targets at runtime
        // (cfg! is compile-time) — lock the tables themselves instead: exact
        // expected key/file sets (wecom deliberately has NO win32-arm64),
        // 64-char lowercase hex digests, no duplicates.
        fn assert_digests(table: &[(&str, &str)]) {
            let mut seen = std::collections::HashSet::new();
            for (key, digest) in table {
                assert_eq!(digest.len(), 64, "{key}");
                assert!(
                    digest.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
                    "{key}"
                );
                assert!(seen.insert(*key), "duplicate key {key}");
            }
        }
        assert_digests(WECOM_CLI_TARBALL_CHECKSUMS);
        let wecom_keys: Vec<&str> = WECOM_CLI_TARBALL_CHECKSUMS.iter().map(|(k, _)| *k).collect();
        assert_eq!(
            wecom_keys,
            vec!["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"],
        );
        assert_digests(LARK_CLI_CHECKSUMS);
        assert_eq!(LARK_CLI_CHECKSUMS.len(), 6);
        assert_digests(DWS_CLI_CHECKSUMS);
        assert_eq!(DWS_CLI_CHECKSUMS.len(), 6);
    }

    #[test]
    fn find_marked_url_ascii_boundary() {
        // Contract from the fn's own comment: a box-drawing glyph rendered
        // FLUSH against the URL must not be swallowed into the token.
        assert_eq!(
            find_marked_url("│https://x.cn/v?user_code=AB-CD│", "user_code="),
            Some("https://x.cn/v?user_code=AB-CD".to_string())
        );
        // Empty-string id in auth show JSON is never a green card.
        let (state, _) = classify_wecom_auth_show(r#"{"id": "", "create_time": 1}"#);
        assert_eq!(state, CliConnectorState::Error);
    }

    #[test]
    fn dws_action_url_only_on_not_enabled() {
        assert_eq!(
            dws_action_url(CliConnectorState::NotEnabled).as_deref(),
            Some(DWS_ADMIN_CONSOLE_URL)
        );
        assert_eq!(dws_action_url(CliConnectorState::Connected), None);
        assert_eq!(dws_action_url(CliConnectorState::Error), None);
    }

    #[test]
    fn complete_parked_auth_without_pending_child_errors() {
        // No parked child in the slot → an immediate, user-actionable error
        // (brand-cased), not a hang or a probe.
        let err = complete_wecom_auth(None, Some(1)).err().expect("must fail fast");
        assert!(err.contains("no pending WeCom authorization"), "{err}");
    }

    #[test]
    fn sha256_file_matches_known_digest() {
        let dir = std::env::temp_dir().join(format!("uw-sha-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("abc.txt");
        std::fs::write(&f, "abc").unwrap();
        assert_eq!(
            sha256_file(&f).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn office_cli_bin_dir_leads_rich_path() {
        // The managed install dir must be the FIRST PATH segment sidecars and
        // probes inherit: it only holds pinned checksum-verified CLIs and has
        // to beat any stale user install (brew / npm -g) so the agent's bash
        // resolves the same binary the connector card manages.
        let path = compute_rich_path();
        let dir = office_cli_bin_dir().to_string_lossy().to_string();
        assert_eq!(
            path.split(PATH_LIST_SEP).next(),
            Some(dir.as_str()),
            "office-cli bin dir must lead the rich PATH"
        );
    }

    #[test]
    fn probe_lark_status_never_panics() {
        // Whatever the host state (installed or not), probing must return a
        // stable id and some state — the settings card renders directly off it.
        let status = probe_lark_status();
        assert_eq!(status.id, "lark");
    }
}

#[cfg(test)]
mod sidecar_port_registry_tests {
    use super::*;

    struct ConfigFixture(PathBuf);
    impl ConfigFixture {
        fn new() -> Self {
            let mut random = [0u8; 8];
            getrandom::getrandom(&mut random).unwrap();
            let suffix = random.iter().map(|b| format!("{b:02x}")).collect::<String>();
            let root = std::env::temp_dir().join(format!("brand-jsonc-{}-{suffix}", std::process::id()));
            std::fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn config(&self) -> PathBuf { self.0.join("客户 配置").join("opencode.json") }
    }
    impl Drop for ConfigFixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn jsonc_parser_preserves_urls_unicode_paths_escapes_and_string_markers() {
        let content = concat!("\u{feff}", r###"{
            // OpenCode's PATCH writer emits JSONC.
            "url": "https://example.test/a//b?x=/*literal*/",
            "path": "C:\\客户\\folder\\",
            "escaped": "quoted: \" // literal \\",
            "markers": ",] ,} /* not a comment */",
            /* 注释 may span
               lines without merging tokens. */
            "nested": [true, {"value": 3,},],
        } // EOF line comment"###);
        let parsed = parse_opencode_jsonc(content).unwrap();
        assert_eq!(parsed["url"], "https://example.test/a//b?x=/*literal*/");
        assert_eq!(parsed["path"], "C:\\客户\\folder\\");
        assert_eq!(parsed["escaped"], "quoted: \" // literal \\");
        assert_eq!(parsed["markers"], ",] ,} /* not a comment */");
        assert_eq!(parsed["nested"], serde_json::json!([true, {"value": 3}]));
    }

    #[test]
    fn jsonc_parser_rejects_missing_values_unclosed_tokens_and_merged_literals() {
        for content in [
            "[,]", "[/* comment */,]", "[1,,]", "{,}", "{\"a\":,}",
            "{\"a\":1,,}", "{\"a\":1/* comment */2}", "{\"a\":tru/*x*/e}",
            "{/* unclosed", "{\"a\":\"unclosed}", "{\"a\":\"bad\\q\"}",
            "{\"a\":1,", "// only a comment", "{\"a\": NaN}",
        ] {
            assert!(parse_opencode_jsonc(content).is_err(), "must reject {content:?}");
        }
    }

    #[test]
    fn jsonc_managed_mcp_restart_uses_current_context_and_preserves_user_fields() {
        let fixture = ConfigFixture::new();
        let path = fixture.config();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, r#"{
            "$schema": "https://opencode.ai/config.json",
            "username": "客户", // user-owned fields remain intact
            "provider": {"custom": {"options": {"baseURL": "https://example.test/a//b",},},},
            "mcp": {
                "knowledge-base": {"type":"local", "command":["/old/knowledge-sidecar", "mcp-stdio", "--brand-context", "/old/context.json",],
                    "environment":{"ULTRAWORK_BRAND_CONTEXT":"old-instance", "ULTRAWORK_BRAND_CONTEXT_FILE":"/old/context.json", "KEEP":"knowledge"},},
                "orchestrator": {"type":"local", "command":["C:\\old\\acp-client.exe", "delegate-mcp",],
                    "environment":{"ULTRAWORK_BRAND_CONTEXT":"old-instance", "ACP_CLIENT_PORT":"4099", "TEAM_SESSIONS_FILE":"/old/team.json", "KEEP":"delegate"},},
                "custom": {"type":"local", "command":["node", "user-script.js"], "environment":{"USER_VALUE":"//keep/*me*/"},},
            },
        }"#).unwrap();
        let before = read_opencode_json_at(&path).unwrap();
        let context_file = fixture.0.join("run").join("brand-context.json");
        std::fs::create_dir_all(context_file.parent().unwrap()).unwrap();
        std::fs::write(&context_file, r#"{"instanceId":"current-instance"}"#).unwrap();
        let canonical = std::collections::HashMap::from([
            ("knowledge-sidecar", fixture.0.join("sidecars").join("knowledge-sidecar").to_string_lossy().into_owned()),
            ("acp-client", fixture.0.join("sidecars").join("acp-client").to_string_lossy().into_owned()),
        ]);
        modify_opencode_json_at(&path, |root| {
            for config in root["mcp"].as_object_mut().unwrap().values_mut() {
                normalize_managed_mcp_entry(config, &canonical, &context_file);
            }
            strip_persisted_ports_from(root);
            Ok(())
        }).unwrap();
        let after = read_opencode_json_at(&path).unwrap();
        for key in ["$schema", "username", "provider"] { assert_eq!(after[key], before[key]); }
        assert_eq!(after["mcp"]["custom"], before["mcp"]["custom"]);
        for (entry, executable, subcommand, keep) in [
            ("knowledge-base", "knowledge-sidecar", "mcp-stdio", "knowledge"),
            ("orchestrator", "acp-client", "delegate-mcp", "delegate"),
        ] {
            assert_eq!(after["mcp"][entry]["command"], serde_json::json!([
                canonical[executable], subcommand, "--brand-context", context_file,
            ]));
            assert_eq!(after["mcp"][entry]["environment"], serde_json::json!({"KEEP":keep}));
        }
        let current: serde_json::Value = serde_json::from_slice(&std::fs::read(&context_file).unwrap()).unwrap();
        assert_eq!(current["instanceId"], "current-instance");
        // A second startup reads the normalized file without losing user data.
        modify_opencode_json_at(&path, |root| {
            for config in root["mcp"].as_object_mut().unwrap().values_mut() {
                normalize_managed_mcp_entry(config, &canonical, &context_file);
            }
            Ok(())
        }).unwrap();
        assert_eq!(read_opencode_json_at(&path).unwrap(), after);
    }

    #[test]
    fn config_read_errors_and_invalid_jsonc_never_overwrite_existing_data() {
        let fixture = ConfigFixture::new();
        let path = fixture.config();
        assert_eq!(read_opencode_json_at(&path).unwrap(), serde_json::json!({}));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        for invalid in ["{/* unclosed", "{\"user\":,}", "[]", "null"] {
            std::fs::write(&path, invalid).unwrap();
            assert!(modify_opencode_json_at(&path, |_| panic!("must fail before mutation")).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
        }
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(read_opencode_json_at(&path).is_err(), "a directory is not a missing config");
        assert!(modify_opencode_json_at(&path, |_| panic!("must fail before mutation")).is_err());
        assert!(write_opencode_json_at(&path, &serde_json::json!({"user":"keep"})).is_err());
        assert!(path.is_dir());
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1, "failed rename cleans its temporary file");
    }

    // ── ports.json mirror ────────────────────────────────────────────

    #[test]
    fn ports_json_pairs_each_port_with_the_pid_we_spawned() {
        let ports = SidecarPorts { opencode: 51234, gateway: 51235, knowledge: 51236, acp: 51237 };
        let doc = ports_json_doc(&ports, |name| match name {
            "opencode-server" => Some(101),
            "channel-gateway" => Some(102),
            "knowledge-sidecar" => Some(103),
            "acp-client" => Some(104),
            _ => None,
        });

        assert_eq!(doc["opencode"]["port"], 51234);
        assert_eq!(doc["opencode"]["pid"], 101);
        assert_eq!(doc["gateway"]["port"], 51235);
        assert_eq!(doc["gateway"]["pid"], 102);
        assert_eq!(doc["knowledge"]["port"], 51236);
        assert_eq!(doc["knowledge"]["pid"], 103);
        assert_eq!(doc["acp"]["port"], 51237);
        assert_eq!(doc["acp"]["pid"], 104);
    }

    /// A reused (not spawned) sidecar has no pid of ours. It must serialize as an
    /// explicit null rather than borrow a sibling's pid — a wrong pid here would
    /// make the next launch's ownership check point at an unrelated process.
    #[test]
    fn ports_json_records_a_null_pid_for_a_reused_sidecar() {
        let doc = ports_json_doc(&SidecarPorts::PREFERRED, |name| {
            (name == "opencode-server").then_some(999)
        });
        assert_eq!(doc["opencode"]["pid"], 999);
        assert!(doc["gateway"]["pid"].is_null());
        assert!(doc["knowledge"]["pid"].is_null());
        assert!(doc["acp"]["pid"].is_null());
    }

    #[test]
    fn managed_mcp_normalization_replaces_stale_context_and_preserves_custom_servers() {
        let canonical = std::collections::HashMap::from([
            ("acp-client", "/home/.mywork/sidecars/acp-client".to_string()),
            ("knowledge-sidecar", "/home/.mywork/sidecars/knowledge-sidecar".to_string()),
        ]);
        let mut config = serde_json::json!({
            "type": "local", "command": ["C:\\old\\acp-client.exe", "delegate-mcp", "--brand-context", "C:\\old.json"],
            "environment": {"ULTRAWORK_BRAND_CONTEXT": "old", "OPENCODE_APP_NAME":"ultrawork", "ACP_CLIENT_PORT":"4099", "KEEP":"value"}
        });
        let context = std::path::Path::new("/home/.mywork/run/brand-context.json");
        assert!(normalize_managed_mcp_entry(&mut config, &canonical, context));
        assert_eq!(config["command"], serde_json::json!(["/home/.mywork/sidecars/acp-client", "delegate-mcp", "--brand-context", "/home/.mywork/run/brand-context.json"]));
        assert_eq!(config["environment"], serde_json::json!({"KEEP":"value"}));
        let once = config.clone();
        normalize_managed_mcp_entry(&mut config, &canonical, context);
        assert_eq!(config, once);
        let mut custom = serde_json::json!({"command":["node","custom.js"],"environment":{"OPENCODE_APP_NAME":"user-choice"}});
        let original = custom.clone();
        assert!(!normalize_managed_mcp_entry(&mut custom, &canonical, context));
        assert_eq!(custom, original);
    }

    #[test]
    fn preferred_ports_are_the_historical_4096_4099() {
        // The renderer mirrors these in sidecar-ports.ts; drifting apart would make
        // a non-Tauri fallback point at the wrong sidecar.
        let p = SidecarPorts::PREFERRED;
        assert_eq!((p.opencode, p.gateway, p.knowledge, p.acp), (4096, 4097, 4098, 4099));
    }

    #[test]
    fn sidecar_ports_serialize_with_the_field_names_the_renderer_reads() {
        let json = serde_json::to_value(SidecarPorts::PREFERRED).unwrap();
        assert_eq!(json["opencode"], 4096);
        assert_eq!(json["gateway"], 4097);
        assert_eq!(json["knowledge"], 4098);
        assert_eq!(json["acp"], 4099);
    }

    // ── opencode.json port migration ─────────────────────────────────

    fn json(s: &str) -> serde_json::Value {
        serde_json::from_str(s).unwrap()
    }

    #[test]
    fn migration_drops_a_stale_acp_port_and_the_emptied_environment_map() {
        let mut root = json(
            r#"{"mcp":{"orchestrator":{"type":"local","enabled":true,
                "environment":{"ACP_CLIENT_PORT":"4099"}}}}"#,
        );
        assert_eq!(strip_persisted_ports_from(&mut root), 1);

        let entry = &root["mcp"]["orchestrator"];
        assert!(entry.get("environment").is_none(), "emptied environment map should be removed");
        // Everything else about the entry survives.
        assert_eq!(entry["type"], "local");
        assert_eq!(entry["enabled"], true);
    }

    /// The positive direction alone would pass for a migration that nuked every
    /// `environment` map. User-set vars must survive, and the map with them.
    #[test]
    fn migration_preserves_unrelated_environment_vars() {
        let mut root = json(
            r#"{"mcp":{"orchestrator":{"environment":{
                "ACP_CLIENT_PORT":"4099","ULTRAWORK_DELEGATE_CWD":"/tmp/x","MY_TOKEN":"abc"}}}}"#,
        );
        assert_eq!(strip_persisted_ports_from(&mut root), 1);

        let env = &root["mcp"]["orchestrator"]["environment"];
        assert!(env.get("ACP_CLIENT_PORT").is_none());
        assert_eq!(env["ULTRAWORK_DELEGATE_CWD"], "/tmp/x");
        assert_eq!(env["MY_TOKEN"], "abc");
    }

    #[test]
    fn migration_is_idempotent_and_reports_nothing_dropped_on_a_clean_config() {
        let mut root = json(
            r#"{"mcp":{"orchestrator":{"type":"local","environment":{"ACP_CLIENT_PORT":"4099"}},
                "knowledge-base":{"type":"local"}}}"#,
        );
        assert_eq!(strip_persisted_ports_from(&mut root), 1);
        let after_first = root.clone();
        assert_eq!(strip_persisted_ports_from(&mut root), 0, "second pass must be a no-op");
        assert_eq!(root, after_first);
    }

    #[test]
    fn migration_tolerates_configs_without_mcp_or_environment() {
        let mut empty = json("{}");
        assert_eq!(strip_persisted_ports_from(&mut empty), 0);

        let mut no_env = json(r#"{"mcp":{"knowledge-base":{"type":"local","command":["kb"]}}}"#);
        assert_eq!(strip_persisted_ports_from(&mut no_env), 0);
        assert_eq!(no_env["mcp"]["knowledge-base"]["command"][0], "kb");

        // `mcp` present but not an object, and an entry that is not an object.
        let mut odd = json(r#"{"mcp":[1,2]}"#);
        assert_eq!(strip_persisted_ports_from(&mut odd), 0);
        let mut odd2 = json(r#"{"mcp":{"x":"not-an-object"}}"#);
        assert_eq!(strip_persisted_ports_from(&mut odd2), 0);
    }

    #[test]
    fn migration_strips_the_port_from_every_entry_that_carries_it() {
        let mut root = json(
            r#"{"mcp":{"orchestrator":{"environment":{"ACP_CLIENT_PORT":"4099"}},
                "custom":{"environment":{"ACP_CLIENT_PORT":"5000","KEEP":"1"}}}}"#,
        );
        assert_eq!(strip_persisted_ports_from(&mut root), 2);
        assert!(root["mcp"]["orchestrator"].get("environment").is_none());
        assert_eq!(root["mcp"]["custom"]["environment"]["KEEP"], "1");
    }
}

/// Dynamic port allocation (discussions/029 阶段 ③). This whole branch is dead code
/// on a developer machine — `fixed_ports()` pins 4096-4099 in a debug build — so it
/// gets unit coverage here and a forced e2e (`ULTRAWORK_DYNAMIC_PORTS=1`).
///
/// `fixed_ports()` itself reads the environment, which is process-global and would
/// race across parallel tests; the policy functions therefore take `fixed` as an
/// argument and only `fixed_ports_from` is tested for precedence.
#[cfg(test)]
mod dynamic_port_tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Ephemeral ports are a shared, kernel-recycled resource: once a test releases
    /// one, a sibling's `bind(0)` can be handed the same number — the very TOCTOU
    /// the product code retries around. Tests that need "the port I was just given
    /// is still free" must not run concurrently with each other.
    static EPHEMERAL_PORT_TESTS: Mutex<()> = Mutex::new(());

    fn lock_ephemeral() -> std::sync::MutexGuard<'static, ()> {
        EPHEMERAL_PORT_TESTS.lock().unwrap_or_else(|e| e.into_inner())
    }

    // Fixed ports, below the ephemeral range (49152+), so a sibling test's `bind(0)`
    // can never be handed the same number. One per test, no sharing.
    const PORT_STRANGER_DYNAMIC: u16 = 45_981;
    const PORT_STRANGER_FIXED: u16 = 45_982;
    const PORT_FREE_PREFERRED: u16 = 45_983;
    const PORT_READY: u16 = 45_984;
    const PORT_EXITED: u16 = 45_985;
    const PORT_TIMEOUT: u16 = 45_986;

    // ── fixed_ports precedence ───────────────────────────────────────

    #[test]
    fn a_debug_build_pins_the_preferred_ports() {
        assert!(fixed_ports_from(false, false, true));
    }

    #[test]
    fn a_release_build_allows_dynamic_ports() {
        assert!(!fixed_ports_from(false, false, false));
    }

    #[test]
    fn ultrawork_fixed_ports_pins_a_release_build() {
        assert!(fixed_ports_from(false, true, false));
    }

    /// Without this the dynamic branch could never be exercised from a dev build,
    /// which is the whole reason the forced-dynamic e2e can exist.
    #[test]
    fn ultrawork_dynamic_ports_overrides_everything() {
        assert!(!fixed_ports_from(true, false, true));
        assert!(!fixed_ports_from(true, true, true));
    }

    // ── ephemeral_port ───────────────────────────────────────────────

    #[test]
    fn ephemeral_port_hands_back_a_free_port_we_can_bind() {
        let _guard = lock_ephemeral();
        let port = ephemeral_port().expect("ephemeral port");
        assert!(port >= 1024, "port {port} is privileged");
        // It was released, so we must be able to take it ourselves.
        let listener = TcpListener::bind(("127.0.0.1", port)).expect("rebind ephemeral port");
        drop(listener);
    }

    #[test]
    fn ephemeral_port_does_not_keep_handing_out_the_same_port() {
        let _guard = lock_ephemeral();
        // Held open, so the kernel cannot re-offer this one.
        let first = ephemeral_port().unwrap();
        let _hold = TcpListener::bind(("127.0.0.1", first)).unwrap();
        let second = ephemeral_port().unwrap();
        assert_ne!(first, second);
    }

    // ── plan_port ────────────────────────────────────────────────────

    #[test]
    fn plan_port_takes_the_preferred_port_when_it_is_free() {
        assert!(!is_port_in_use(PORT_FREE_PREFERRED));
        let plan = plan_port("opencode-server", PORT_FREE_PREFERRED, "/global/health", None, false)
            .expect("free preferred port");
        assert!(matches!(plan, PortPlan::Bind(p) if p == PORT_FREE_PREFERRED));
    }

    /// Production steps aside from a stranger rather than killing it (phase ①) or
    /// failing to boot.
    #[test]
    fn plan_port_falls_back_to_a_dynamic_port_when_a_stranger_holds_the_preferred_one() {
        let _guard = lock_ephemeral(); // asserts the fallback port is still free
        let _stranger = TcpListener::bind(("127.0.0.1", PORT_STRANGER_DYNAMIC)).unwrap();

        let plan = plan_port("opencode-server", PORT_STRANGER_DYNAMIC, "/global/health", None, false)
            .expect("must fall back, not fail");
        match plan {
            PortPlan::Bind(port) => {
                assert_ne!(port, PORT_STRANGER_DYNAMIC, "must not reuse the occupied port");
                assert!(!is_port_in_use(port), "fallback port should be free");
            }
            PortPlan::Reuse(_) => panic!("a stranger's port must never be reused"),
        }
        // And the stranger is still alive — phase ①'s guarantee, restated here
        // because the dynamic path must not quietly regain a licence to kill.
        assert!(is_port_in_use(PORT_STRANGER_DYNAMIC));
    }

    /// The opposite direction: a dev build must NOT dodge. Silently moving would
    /// break the Vite proxy in a way that looks like a bug elsewhere.
    #[test]
    fn plan_port_reports_a_conflict_instead_of_dodging_when_ports_are_fixed() {
        let _stranger = TcpListener::bind(("127.0.0.1", PORT_STRANGER_FIXED)).unwrap();

        let err = plan_port("opencode-server", PORT_STRANGER_FIXED, "/global/health", None, true)
            .expect_err("fixed ports must surface the conflict");
        assert!(err.contains(&PORT_STRANGER_FIXED.to_string()), "error should name the port: {err}");
        assert!(is_port_in_use(PORT_STRANGER_FIXED));
    }

    // ── await_sidecar_ready ──────────────────────────────────────────

    /// Serve exactly enough HTTP for `check_health` to succeed.
    fn spawn_health_listener(port: u16) -> std::sync::Arc<AtomicBool> {
        let listener = TcpListener::bind(("127.0.0.1", port)).expect("health listener");
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let stop_rx = stop.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_rx.load(Ordering::Relaxed) {
                    return;
                }
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
            }
        });
        stop
    }

    #[test]
    fn await_ready_returns_ready_once_the_health_endpoint_answers() {
        let stop = spawn_health_listener(PORT_READY);
        let exited = AtomicBool::new(false);

        let outcome = await_sidecar_ready(PORT_READY, "/health", None, &exited, Duration::from_secs(5));
        stop.store(true, Ordering::Relaxed);
        assert_eq!(outcome, ReadyOutcome::Ready);
    }

    /// The point of holding the command receiver: a child that dies on startup is
    /// detected in ~200ms rather than after the 15s health timeout.
    #[test]
    fn await_ready_reports_exited_without_waiting_out_the_timeout() {
        assert!(!is_port_in_use(PORT_EXITED));
        let exited = AtomicBool::new(true); // child already gone

        let started = std::time::Instant::now();
        let outcome = await_sidecar_ready(PORT_EXITED, "/health", None, &exited, Duration::from_secs(15));

        assert_eq!(outcome, ReadyOutcome::Exited);
        assert!(started.elapsed() < Duration::from_secs(2), "should not wait out the 15s timeout");
    }

    /// A live-but-silent child times out; it must never be reported as Exited, or
    /// the retry loop would move it to a new port for no reason.
    #[test]
    fn await_ready_reports_timeout_for_a_live_child_that_never_answers() {
        let _silent = TcpListener::bind(("127.0.0.1", PORT_TIMEOUT)).unwrap();
        let exited = AtomicBool::new(false);

        let outcome = await_sidecar_ready(PORT_TIMEOUT, "/health", None, &exited, Duration::from_millis(400));
        assert_eq!(outcome, ReadyOutcome::Timeout);
    }

    // ── retry policy ─────────────────────────────────────────────────

    #[test]
    fn retry_only_on_an_immediate_exit_and_only_when_free_to_move() {
        // The one retriable combination.
        assert!(should_retry_on_new_port(&ReadyOutcome::Exited, false, 1));
        assert!(should_retry_on_new_port(&ReadyOutcome::Exited, false, MAX_START_ATTEMPTS - 1));

        // A live-but-broken child: a fresh port cannot help.
        assert!(!should_retry_on_new_port(&ReadyOutcome::Timeout, false, 1));
        // Dev pins its ports; moving would break the Vite proxy.
        assert!(!should_retry_on_new_port(&ReadyOutcome::Exited, true, 1));
        // Bounded: never loop forever burning ports.
        assert!(!should_retry_on_new_port(&ReadyOutcome::Exited, false, MAX_START_ATTEMPTS));
        // Ready never retries.
        assert!(!should_retry_on_new_port(&ReadyOutcome::Ready, false, 1));
    }
}

/// Defects found by adversarial review of the phase-③ diff. Each test here fails
/// against the pre-fix implementation (see the A/B notes in the commit message).
#[cfg(test)]
mod ports_json_durability_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("uw-portsjson-{}-{}", std::process::id(), tag));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Three sidecar threads publish concurrently. An in-place truncate+write lets one
    /// blank the file while another is mid-write; nothing rewrites ports.json after
    /// startup, so a reader (delegate-mcp) is left with permanently invalid JSON.
    #[test]
    fn concurrent_writers_never_expose_a_partial_document() {
        let dir = temp_dir("concurrent");
        let path = dir.join("ports.json");

        // Documents of very different lengths, so a torn write is easy to spot.
        let docs: Vec<String> = (0..3)
            .map(|i| {
                let filler = "x".repeat(4096 * (i + 1));
                serde_json::to_string_pretty(&serde_json::json!({ "n": i, "filler": filler })).unwrap()
            })
            .collect();
        // Seed so the reader always has something to read.
        write_ports_json_at(&path, &docs[0]).unwrap();

        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let bad = std::sync::Arc::new(AtomicBool::new(false));

        let reader = {
            let (path, stop, bad) = (path.clone(), stop.clone(), bad.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    if let Ok(text) = std::fs::read_to_string(&path) {
                        if serde_json::from_str::<serde_json::Value>(&text).is_err() {
                            bad.store(true, Ordering::Relaxed);
                            return;
                        }
                    }
                }
            })
        };

        let writers: Vec<_> = docs
            .iter()
            .cloned()
            .map(|doc| {
                let path = path.clone();
                std::thread::spawn(move || {
                    for _ in 0..200 {
                        write_ports_json_at(&path, &doc).unwrap();
                    }
                })
            })
            .collect();
        for w in writers {
            w.join().unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        reader.join().unwrap();

        assert!(!bad.load(Ordering::Relaxed), "a reader saw a partially-written ports.json");
        // And no temp files leaked.
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leaked temp files: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_replaces_an_existing_file_and_keeps_it_owner_only() {
        let dir = temp_dir("replace");
        let path = dir.join("ports.json");
        write_ports_json_at(&path, "{\"a\":1}").unwrap();
        write_ports_json_at(&path, "{\"b\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"b\":2}");

        if cfg!(unix) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "ports.json must stay owner-only across the rename");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── ports.json → orphan reaping ──────────────────────────────────

    #[test]
    fn ports_json_listeners_reads_every_sidecar() {
        let doc = serde_json::json!({
            "opencode": { "port": 51234, "pid": 1 },
            "gateway": { "port": 51235, "pid": null },
            "knowledge": { "port": 51236, "pid": 3 },
            "acp": { "port": 51237, "pid": 4 },
        });
        assert_eq!(
            ports_json_listeners(&doc),
            vec![
                ("opencode-server", 51234),
                ("channel-gateway", 51235),
                ("knowledge-sidecar", 51236),
                ("acp-client", 51237),
            ]
        );
    }

    /// The negative direction: a parser that guessed a default on bad input would
    /// hand `kill_port_listeners` a port the previous instance never owned.
    #[test]
    fn ports_json_listeners_skips_garbage_rather_than_guessing() {
        assert!(ports_json_listeners(&serde_json::json!({})).is_empty());
        assert!(ports_json_listeners(&serde_json::json!({ "acp": {} })).is_empty());
        assert!(ports_json_listeners(&serde_json::json!({ "acp": { "port": "4099" } })).is_empty());
        assert!(ports_json_listeners(&serde_json::json!({ "acp": { "port": 0 } })).is_empty());
        assert!(ports_json_listeners(&serde_json::json!({ "acp": { "port": 70000 } })).is_empty());

        // A partially-valid document yields exactly the valid entries.
        let doc = serde_json::json!({ "opencode": { "port": 51234 }, "acp": { "port": 0 } });
        assert_eq!(ports_json_listeners(&doc), vec![("opencode-server", 51234)]);
    }
}

#[cfg(test)]
mod registry_cleanup_tests {
    use super::*;

    fn entry(name: &'static str, port: u16, pid: u32) -> SidecarEntry {
        SidecarEntry { name, port, pid: Some(pid), identity: None, child: None, exited: None }
    }

    #[test]
    fn drops_the_failed_child_of_this_sidecar() {
        let mut reg = vec![entry("acp-client", 4099, 100)];
        drop_registry_entry(&mut reg, "acp-client", 100);
        assert!(reg.is_empty());
    }

    /// The defect this exists for: the exited child's pid is free, so the OS may have
    /// reissued it to a sibling's live child. Dropping by pid alone would delete that
    /// sibling's entry and leak its process past `shutdown_sidecars`.
    #[test]
    fn spares_a_live_sibling_that_reused_the_dead_childs_pid() {
        let mut reg = vec![entry("channel-gateway", 4097, 100)];
        drop_registry_entry(&mut reg, "acp-client", 100); // acp's child died with pid 100
        assert_eq!(reg.len(), 1, "the gateway's live entry must survive");
        assert_eq!(reg[0].name, "channel-gateway");
    }

    #[test]
    fn leaves_the_same_sidecars_other_attempt_alone() {
        // A retry pushed a new entry; only the failed pid is removed.
        let mut reg = vec![entry("acp-client", 4099, 100), entry("acp-client", 51234, 101)];
        drop_registry_entry(&mut reg, "acp-client", 100);
        assert_eq!(reg.len(), 1);
        assert_eq!(reg[0].pid, Some(101));
    }

    #[test]
    fn ignores_reused_entries_which_have_no_pid_of_ours() {
        let mut reg = vec![SidecarEntry { name: "acp-client", port: 4099, pid: None, identity: None, child: None, exited: None }];
        drop_registry_entry(&mut reg, "acp-client", 100);
        assert_eq!(reg.len(), 1);
    }
}

#[cfg(test)]
mod orphan_reap_tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    fn doc() -> serde_json::Value {
        serde_json::json!({
            "opencode":  { "port": 51234, "pid": 1 },
            "gateway":   { "port": 51235, "pid": 2 },
            "knowledge": { "port": 51236, "pid": 3 },
            "acp":       { "port": 51237, "pid": 4 },
        })
    }

    #[test]
    fn reaps_every_recorded_port_that_is_still_held() {
        let killed: StdMutex<Vec<(String, u16)>> = StdMutex::new(Vec::new());
        let reaped = reap_recorded_listeners(&doc(), |_| true, |name, port| {
            killed.lock().unwrap().push((name.to_string(), port));
            1
        });
        assert_eq!(reaped.len(), 4);
        assert_eq!(killed.lock().unwrap().len(), 4);
        // Each sidecar is reclaimed under its OWN name — passing the wrong name to the
        // ownership check would make it spare our process and kill nothing.
        assert_eq!(
            killed.lock().unwrap().as_slice(),
            &[
                ("opencode-server".to_string(), 51234),
                ("channel-gateway".to_string(), 51235),
                ("knowledge-sidecar".to_string(), 51236),
                ("acp-client".to_string(), 51237),
            ]
        );
    }

    /// The most important negative: a recorded port that nobody holds must not even be
    /// probed for killing. The previous instance's ports are freely reusable by now.
    #[test]
    fn never_kills_a_port_that_is_free() {
        let calls = StdMutex::new(0usize);
        let reaped = reap_recorded_listeners(&doc(), |_| false, |_, _| {
            *calls.lock().unwrap() += 1;
            1
        });
        assert!(reaped.is_empty());
        assert_eq!(*calls.lock().unwrap(), 0, "kill must never be attempted on a free port");
    }

    /// The port is held, but by a stranger: `kill_port_listeners` reports 0 killed
    /// (fail-closed) and we must record nothing.
    #[test]
    fn reports_nothing_reaped_when_the_holder_is_not_ours() {
        let reaped = reap_recorded_listeners(&doc(), |_| true, |_, _| 0);
        assert!(reaped.is_empty());
    }

    #[test]
    fn skips_garbage_entries_without_killing() {
        let bad = serde_json::json!({ "acp": { "port": 0 }, "gateway": { "port": "x" } });
        let calls = StdMutex::new(0usize);
        let reaped = reap_recorded_listeners(&bad, |_| true, |_, _| {
            *calls.lock().unwrap() += 1;
            1
        });
        assert!(reaped.is_empty());
        assert_eq!(*calls.lock().unwrap(), 0);
    }
}

/// `watch_sidecar_exit` is the mechanism the whole retry path hangs on: it flips the
/// flag that lets `await_sidecar_ready` return `Exited` in ~200ms instead of waiting
/// out the 15s health timeout. Without these, degrading it to "never set the flag"
/// leaves every other test green while the retry silently dies.
#[cfg(test)]
mod sidecar_exit_watch_tests {
    use super::*;
    use std::sync::atomic::Ordering;
    use tauri_plugin_shell::process::{CommandEvent, TerminatedPayload};

    fn tmp_log_dir(tag: &str) -> PathBuf {
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("uw-watch-{}-{}", tag, n))
    }

    fn log_into(dir: &PathBuf) -> SidecarLog {
        SidecarLog::open_in(dir.clone(), "sidecar")
    }

    fn wait_for(flag: &std::sync::atomic::AtomicBool, want: bool) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if flag.load(Ordering::SeqCst) == want {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        flag.load(Ordering::SeqCst) == want
    }

    #[test]
    fn flags_exit_on_terminated() {
        let (tx, rx) = tauri::async_runtime::channel(1);
        let exited = watch_sidecar_exit_with("acp-client", rx, log_into(&tmp_log_dir("terminated")));
        assert!(!exited.load(Ordering::SeqCst));

        tauri::async_runtime::block_on(async {
            tx.send(CommandEvent::Terminated(TerminatedPayload { code: Some(1), signal: None }))
                .await
                .unwrap();
        });
        assert!(wait_for(&exited, true), "Terminated must flip the exit flag");
    }

    /// Closing an output channel, including after a wait/IO error, proves nothing
    /// about the OS child. Such a child must retain its cleanup authority.
    #[test]
    fn event_stream_close_or_error_never_confirms_a_child_exit() {
        for error in [false, true] {
            let dir = tmp_log_dir(if error { "stream-error" } else { "stream-end" });
            let (tx, rx) = tauri::async_runtime::channel::<CommandEvent>(1);
            let exited = watch_sidecar_exit_with("channel-gateway", rx, log_into(&dir));
            if error { tauri::async_runtime::block_on(tx.send(CommandEvent::Error("wait failed".into()))).unwrap(); }
            drop(tx);
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            loop {
                if std::fs::read_to_string(dir.join("sidecar.log")).unwrap_or_default().contains("event stream ended") { break; }
                assert!(std::time::Instant::now() < deadline, "watcher did not observe channel close");
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!exited.load(Ordering::SeqCst), "channel close is not process death");
            let entry = SidecarEntry { name: "channel-gateway", port: 4097, pid: Some(123), identity: None, child: None, exited: Some(exited) };
            assert!(!sidecar_exit_confirmed(&entry), "unknown child must retain its registry");
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// The negative direction: ordinary output must NOT be mistaken for an exit, or
    /// every chatty sidecar would be retried onto a new port on its first log line.
    #[test]
    fn stdout_and_stderr_do_not_flag_an_exit() {
        let dir = tmp_log_dir("output");
        let (tx, rx) = tauri::async_runtime::channel(1);
        let exited = watch_sidecar_exit_with("knowledge-sidecar", rx, log_into(&dir));

        tauri::async_runtime::block_on(async {
            tx.send(CommandEvent::Stdout(b"listening on 127.0.0.1:4098\n".to_vec())).await.unwrap();
            tx.send(CommandEvent::Stderr(b"a warning\n".to_vec())).await.unwrap();
            tx.send(CommandEvent::Error("transient".into())).await.unwrap();
        });
        std::thread::sleep(Duration::from_millis(150));
        assert!(!exited.load(Ordering::SeqCst), "output must not be read as an exit");

        // ...and the watcher is still live: a real exit afterwards is still seen.
        tauri::async_runtime::block_on(async {
            tx.send(CommandEvent::Terminated(TerminatedPayload { code: Some(0), signal: None }))
                .await
                .unwrap();
        });
        assert!(wait_for(&exited, true));

        // The whole point of draining: what the child said must be recoverable
        // afterwards. Before this capture existed all of it went to /dev/null,
        // so a field failure in gateway/knowledge/acp left no trace at all.
        let body = std::fs::read_to_string(dir.join("sidecar.log")).expect("log file written");
        assert!(body.contains("[out] listening on 127.0.0.1:4098"), "stdout captured: {body}");
        assert!(body.contains("[err] a warning"), "stderr captured: {body}");
        assert!(body.contains("stream error: transient"), "stream errors captured: {body}");
        assert!(body.contains("exited (code Some(0)"), "exit code recorded: {body}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A held-but-undrained receiver stalls the child (plugin channel capacity is 1 and
    /// its readers `block_on(tx.send(..))`). Prove the watcher keeps draining: many more
    /// events than the channel can hold must all be accepted without deadlock.
    #[test]
    fn keeps_draining_so_a_chatty_child_never_blocks() {
        let (tx, rx) = tauri::async_runtime::channel(1);
        let exited = watch_sidecar_exit_with("opencode-server", rx, log_into(&tmp_log_dir("chatty")));

        tauri::async_runtime::block_on(async {
            for i in 0..200 {
                tx.send(CommandEvent::Stdout(format!("line {i}\n").into_bytes()))
                    .await
                    .expect("watcher must keep draining");
            }
        });
        assert!(!exited.load(Ordering::SeqCst));
        tauri::async_runtime::block_on(tx.send(CommandEvent::Terminated(TerminatedPayload { code: Some(0), signal: None }))).unwrap();
        drop(tx);
        assert!(wait_for(&exited, true));
    }
}

#[cfg(test)]
mod navigation_guard_tests {
    use super::{is_app_navigation, is_app_navigation_with};
    use tauri::Url;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn allows_the_apps_own_document() {
        // Prod origin on macOS/Linux.
        assert!(is_app_navigation(&u("tauri://localhost/index.html")));
        // Prod origin on Windows — WebView2 cannot use a custom scheme for the app.
        assert!(is_app_navigation(&u("http://tauri.localhost/index.html")));
        assert!(is_app_navigation(&u("about:blank")));
    }

    #[test]
    fn blocks_external_urls() {
        // These are the ones that would black-hole the app: a bare `<a href>` in
        // model-authored markdown navigates the webview in place.
        assert!(!is_app_navigation(&u("https://example.com")));
        assert!(!is_app_navigation(&u("http://example.com")));
        assert!(!is_app_navigation(&u("file:///etc/passwd")));
    }

    // Drives the injected seam with BOTH values rather than comparing the gate to
    // itself. `cargo test` never sets `custom-protocol`, so `tauri::is_dev()` is
    // always true here — an assertion phrased against it would pass with the gate
    // deleted, leaving the one branch that matters in a packaged build untested.
    #[test]
    fn the_vite_dev_server_loads_in_dev() {
        assert!(is_app_navigation_with(&u("http://localhost:1420/"), true));
        assert!(is_app_navigation_with(&u("http://127.0.0.1:1420/"), true));
    }

    #[test]
    fn a_packaged_build_refuses_localhost() {
        // The failure this guards: a packaged app that follows any localhost origin
        // would happily navigate to a page the agent just spun up on a local port,
        // replacing the whole app with content the model chose.
        assert!(!is_app_navigation_with(&u("http://localhost:1420/"), false));
        assert!(!is_app_navigation_with(&u("http://127.0.0.1:4096/"), false));
        // …while the app's own origins still load, dev or not.
        for dev in [true, false] {
            assert!(is_app_navigation_with(&u("tauri://localhost/index.html"), dev));
            assert!(is_app_navigation_with(&u("http://tauri.localhost/index.html"), dev));
            assert!(is_app_navigation_with(&u("https://tauri.localhost/index.html"), dev));
        }
    }

    #[test]
    fn a_lookalike_host_is_not_the_app() {
        // `host_str()` is the whole host, so a suffix attack does not match.
        assert!(!is_app_navigation_with(&u("https://tauri.localhost.evil.com/"), true));
        assert!(!is_app_navigation_with(&u("https://evil.com/#tauri.localhost"), true));
    }
}

// ── Console-window suppression (Windows) ───────────────────────────
//
// A release build is GUI-subsystem (`windows_subsystem = "windows"`), so every
// console child it spawns without CREATE_NO_WINDOW gets a *visible* console
// window. Quitting the app used to strobe a row of them (discussions/037).
//
// These are source-level guards on purpose: nothing in CI can *see* a window
// flash — the three-platform matrix runs compile + unit tests, and no e2e harness
// reaches a native window. The source is the only layer we can hold.
#[cfg(test)]
mod console_window_tests {
    use super::*;

    /// Every child process must be built by `sys_cmd`, which sets CREATE_NO_WINDOW.
    /// A bare `Command::new` reintroduces the flash — and would do it silently,
    /// since it is invisible to every other check we run.
    ///
    /// Escape hatch: put `allow-bare-command` on the line, with a reason.
    ///
    /// Walks **every** `.rs` under `src/` rather than an explicit file list: this
    /// bug was born from an incomplete list (a `no_window()` helper existed and was
    /// applied to 5 of 35 call sites), and a guard that has to be told about each
    /// new module would reproduce exactly that failure.
    #[test]
    fn no_bare_command_new() {
        // Built at runtime: a literal would match itself in this very file.
        let needle = format!("Command::{}(", "new");

        // Compile-time crate root, so this does not depend on the test's CWD.
        let src_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");

        fn rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let entries = std::fs::read_dir(dir)
                .unwrap_or_else(|e| panic!("cannot read {}: {e}", dir.display()));
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    rs_files(&path, out);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    out.push(path);
                }
            }
        }

        let mut files = Vec::new();
        rs_files(&src_dir, &mut files);
        files.sort();

        // Fail closed: a walk that silently finds nothing would pass vacuously and
        // leave the whole guard doing nothing at all.
        let names: Vec<_> =
            files.iter().filter_map(|p| p.file_name()?.to_str()).map(str::to_string).collect();
        for expected in ["lib.rs", "main.rs", "webview_runtime.rs"] {
            assert!(names.contains(&expected.to_string()), "source walk missed {expected}: {names:?}");
        }

        let mut offenders = Vec::new();
        for path in &files {
            let src = std::fs::read_to_string(path).expect("read source");
            // `lines()` strips a trailing \r, so a CRLF checkout scans identically.
            for (i, line) in src.lines().enumerate() {
                let code = line.trim_start();
                // Prose mentioning the call spawns nothing. Skipping comment lines keeps
                // a docs-only edit from reddening CI — and, more to the point, keeps the
                // obvious "fix" for that (slapping `allow-bare-command` on the comment)
                // from quietly blunting the guard.
                if code.starts_with("//") || code.starts_with('*') {
                    continue;
                }
                if line.contains(&needle) && !line.contains("allow-bare-command") {
                    let name = path.file_name().unwrap_or_default().to_string_lossy();
                    offenders.push(format!("{}:{}: {}", name, i + 1, line.trim()));
                }
            }
        }

        assert!(
            offenders.is_empty(),
            "bare `Command::new` — use `sys_cmd`, which sets CREATE_NO_WINDOW so the \
             child does not flash a console window on Windows (discussions/037). \
             If the child is a GUI program, annotate the line `allow-bare-command: <why>`.\n{}",
            offenders.join("\n")
        );
    }

    #[test]
    fn browser_cleanup_requires_the_full_brand_path() {
        let mcp = std::path::Path::new("/home/user/.mywork/mcp");
        let profile = std::path::Path::new("/home/user/.mywork/chrome-profile");
        assert!(browser_command_owned("node /home/user/.mywork/mcp/chrome-devtools/node_modules/chrome-devtools-mcp/index.js", mcp, profile));
        assert!(browser_command_owned("chrome --user-data-dir=/home/user/.mywork/chrome-profile", mcp, profile));
        assert!(!browser_command_owned("node /home/user/.ultrawork/mcp/chrome-devtools/node_modules/chrome-devtools-mcp/index.js", mcp, profile));
        assert!(!browser_command_owned("chrome --user-data-dir=/home/user/.mywork/chrome-profile-other", mcp, profile));
        assert!(!browser_command_owned("node /unrelated/node_modules/@playwright/mcp/cli.js", mcp, profile));
    }

    #[test]
    fn browser_cleanup_rejects_unrelated_interpreters_and_eval_text() {
        let mcp = std::path::Path::new("/home/user/.mywork/mcp");
        let profile = std::path::Path::new("/home/user/.mywork/chrome-profile");
        let process = |name: &str| brand::ProcessIdentity { pid: 123, executable: PathBuf::from(name), started_at: "one".into(), parent_pid: Some(1) };
        let python = process("/bin/python3");
        assert!(!browser_process_role_owned(&python, "python3 -c 'print(\"/home/user/.mywork/chrome-profile\")'", mcp, profile));
        let node = process("/bin/node");
        assert!(!browser_process_role_owned(&node, "node -e 'console.log(\"/home/user/.mywork/mcp/playwright/node_modules/@playwright/mcp/cli.js\")'", mcp, profile));
        assert!(browser_process_role_owned(&node, "node /home/user/.mywork/mcp/playwright/node_modules/@playwright/mcp/cli.js", mcp, profile));
        let chrome = process("/bin/Google Chrome");
        assert!(browser_process_role_owned(&chrome, "Google Chrome --user-data-dir=/home/user/.mywork/chrome-profile", mcp, profile));
        assert!(!browser_process_role_owned(&chrome, "Google Chrome --user-data-dir=/home/user/.ultrawork/chrome-profile", mcp, profile));
    }

    #[test]
    fn browser_enumerator_never_spawns_or_contains_brand_paths() {
        let script = browser_mcp_enum_command();
        for unsafe_text in ["taskkill", "Stop-Process", "Start-Process", "Invoke-Expression", "chrome-profile", "playwright"] {
            assert!(!script.contains(unsafe_text), "enumeration unexpectedly contains {unsafe_text}");
        }
    }

    #[test]
    fn parse_pid_lines_ignores_noise() {
        assert_eq!(parse_pid_lines("1234\r\n5678\n"), vec![1234, 5678]);
        assert_eq!(parse_pid_lines(""), Vec::<u32>::new());
        // A banner or warning on stdout must not become a PID — 0 is never a target.
        assert_eq!(parse_pid_lines("WARNING: blah\n0\n\n42\n"), vec![42]);
    }

    // ── composer attachments (discussions/039) ───────────────────────

    fn tmp_ws(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("uw-attach-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copy_attachment_lands_in_a_dot_dir_the_artifact_scan_ignores() {
        // THE load-bearing property: a document the USER attached must never be reported as a
        // file the AGENT produced. That holds only because the destination is a dot-directory
        // and collect_changed_files skips dotted entries — so assert the two together, not
        // just the path string.
        let ws = tmp_ws("scan");
        let src = ws.join("report.docx");
        std::fs::write(&src, b"fake docx").unwrap();
        // A file the agent really did write, as a control.
        std::fs::write(ws.join("agent-output.md"), b"# out").unwrap();

        let dest = copy_attachment_impl(&ws.to_string_lossy(), "ses_abc", &src.to_string_lossy())
        .expect("copy should succeed");

        assert!(dest.contains(".ultrawork"), "dest must live under the dot-dir: {dest}");
        assert!(std::path::Path::new(&dest).is_file());
        assert_eq!(std::fs::read(&dest).unwrap(), b"fake docx");

        let seen = collect_changed_files(&ws, 0);
        let names: Vec<String> = seen.iter().map(|(p, _)| p.clone()).collect();
        assert!(
            names.iter().any(|p| p.ends_with("agent-output.md")),
            "control: a real agent artifact must still be picked up"
        );
        assert!(
            !names.iter().any(|p| p.contains(".ultrawork")),
            "the user's attachment must be invisible to the artifact scan, got {names:?}"
        );
    }

    #[test]
    fn copy_attachment_uniquifies_instead_of_overwriting() {
        // The agent may still be reading the first copy.
        let ws = tmp_ws("dup");
        let src = ws.join("a.docx");
        std::fs::write(&src, b"one").unwrap();
        let first = copy_attachment_impl(&ws.to_string_lossy(), "s", &src.to_string_lossy())
        .unwrap();
        std::fs::write(&src, b"two").unwrap();
        let second = copy_attachment_impl(&ws.to_string_lossy(), "s", &src.to_string_lossy())
        .unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read(&first).unwrap(), b"one", "first copy must survive");
        assert_eq!(std::fs::read(&second).unwrap(), b"two");
    }

    #[test]
    fn copy_attachment_refuses_a_session_id_that_escapes_the_dir() {
        let ws = tmp_ws("escape");
        let src = ws.join("a.docx");
        std::fs::write(&src, b"x").unwrap();
        // "C:" is the one that a blocklist misses: no slash, no dots, but on Windows
        // Path::join REPLACES the whole path with it.
        for evil in ["../../etc", "a/b", "a\\b", "..", "C:", "C:foo", "a b", "a.b"] {
            let r = copy_attachment_impl(&ws.to_string_lossy(), evil, &src.to_string_lossy());
            assert!(r.is_err(), "session id {evil:?} must be rejected");
        }
    }

    #[test]
    fn file_size_refuses_a_directory() {
        // A macOS .key/.app bundle IS a directory. Reporting its inode size let it through
        // every cap and into the composer, only to fail at send time.
        let ws = tmp_ws("dir");
        let bundle = ws.join("deck.key");
        std::fs::create_dir_all(&bundle).unwrap();
        assert!(file_size_impl(&bundle.to_string_lossy()).is_err());
    }

    #[test]
    fn discard_temp_file_refuses_paths_outside_the_screenshot_dir() {
        // The guard is the only thing standing between this command and an arbitrary
        // file delete. A path in bare temp_dir (one level up from our subdir) must be
        // refused, and — critically — the file must survive the refusal.
        let victim = std::env::temp_dir().join(format!("uw-discard-victim-{}", std::process::id()));
        std::fs::write(&victim, b"do not delete").unwrap();
        let r = discard_temp_file_impl(&victim.to_string_lossy());
        assert!(r.is_err(), "a path outside the screenshot dir must be refused");
        assert!(victim.exists(), "refused path must NOT be deleted");
        std::fs::remove_file(&victim).ok();
    }

    #[test]
    fn discard_temp_file_deletes_inside_and_is_ok_when_already_gone() {
        // A real screenshot path deletes; a second discard of the same path is success,
        // not an error (the frontend may retry, or the OS may have reaped it).
        let path = next_screenshot_path();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"png").unwrap();
        assert!(discard_temp_file_impl(&path.to_string_lossy()).is_ok());
        assert!(!path.exists());
        // Idempotent: already-gone is Ok, not Err.
        assert!(discard_temp_file_impl(&path.to_string_lossy()).is_ok());
    }

    #[test]
    fn copy_attachment_leaves_no_partial_file_behind_on_failure() {
        // The destination must never exist under its real name unless it is complete: a
        // truncated .docx would be read by the agent as if it were the user's file.
        let ws = tmp_ws("partial");
        let src = ws.join("a.docx");
        std::fs::write(&src, b"payload").unwrap();
        // Force the copy to fail by pointing at a workspace that is not a directory.
        let not_a_dir = ws.join("file-not-dir");
        std::fs::write(&not_a_dir, b"x").unwrap();
        let r = copy_attachment_impl(&not_a_dir.to_string_lossy(), "s", &src.to_string_lossy());
        assert!(r.is_err());
        assert!(!ws.join(".ultrawork").exists() || {
            let leftovers = collect_changed_files(&ws, 0);
            !leftovers.iter().any(|(p, _)| p.contains("uw-partial"))
        });
    }

    #[test]
    fn file_size_reports_bytes_and_errors_on_missing() {
        // The pdf/text/document attachment paths never read the file, so this stat is the
        // ONLY thing standing between an 800 MB log and the server's Read tool.
        let ws = tmp_ws("size");
        let f = ws.join("x.bin");
        std::fs::write(&f, vec![7u8; 1234]).unwrap();
        assert_eq!(file_size_impl(&f.to_string_lossy()).unwrap(), 1234);
        assert!(file_size_impl(&ws.join("nope").to_string_lossy()).is_err());
    }
}
