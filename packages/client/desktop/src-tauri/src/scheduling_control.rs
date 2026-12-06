use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};

use serde::Deserialize;
use serde_json::Value;

use crate::{
    brand, listening_pids_on_port, require_ready, shutting_down, sidecar_ports, url_encode,
};

pub(crate) const BOOTSTRAP_ENV: &str = "ULTRAWORK_SCHEDULER_CONTROL";
pub(crate) const BOOTSTRAP_MODE: &str = "stdin-v1";
const CONTROL_HEADER: &str = "X-Ultrawork-Schedule-Control";
const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;
const UNAVAILABLE: &str = "The scheduling service is unavailable.";
const INVALID_RESPONSE: &str = "The scheduling service sent an invalid response.";
const RESPONSE_TOO_LARGE: &str = "The scheduling response is too large.";

pub(crate) struct Bootstrap {
    token: String,
}

impl Bootstrap {
    pub(crate) fn new() -> Result<Self, String> {
        let mut bytes = [0u8; 32];
        getrandom::getrandom(&mut bytes).map_err(|_| "Could not initialize scheduler control.")?;
        Ok(Self {
            token: bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
        })
    }

    pub(crate) fn line_with_delivery(&self, delivery: Option<&str>) -> Vec<u8> {
        control_line(Some(&self.token), delivery)
    }
}

static DELIVERY_CONTROL: OnceLock<Option<String>> = OnceLock::new();

pub(crate) fn delivery_control() -> Option<&'static str> {
    DELIVERY_CONTROL.get_or_init(|| Bootstrap::new().ok().map(|value| value.token)).as_deref()
}

pub(crate) fn control_line(scheduler: Option<&str>, delivery: Option<&str>) -> Vec<u8> {
    let mut value = serde_json::json!({"schemaVersion": 1});
    if let Some(token) = scheduler { value["schedulerControlToken"] = Value::String(token.into()); }
    if let Some(token) = delivery { value["deliveryControlToken"] = Value::String(token.into()); }
    format!("{}\n", value).into_bytes()
}

struct Access {
    control: Bootstrap,
    auth: String,
    port: u16,
    owner: brand::ProcessIdentity,
    exited: Arc<AtomicBool>,
}

enum ControlState {
    Starting,
    Ready(Arc<Access>),
    Unavailable,
}

static ACCESS: Mutex<ControlState> = Mutex::new(ControlState::Starting);

pub(crate) fn publish(
    control: Bootstrap,
    auth: &str,
    port: u16,
    pid: u32,
    exited: Arc<AtomicBool>,
) -> Result<(), String> {
    let owner = brand::process_identity(pid).ok_or(UNAVAILABLE)?;
    let mut slot = ACCESS.lock().map_err(|_| UNAVAILABLE)?;
    *slot = ControlState::Ready(Arc::new(Access { control, auth: auth.into(), port, owner, exited }));
    Ok(())
}

pub(crate) fn finish_startup() {
    if let Ok(mut slot) = ACCESS.lock() {
        if matches!(*slot, ControlState::Starting) {
            *slot = ControlState::Unavailable;
        }
    }
}

pub(crate) fn clear() {
    if let Ok(mut slot) = ACCESS.lock() {
        *slot = ControlState::Unavailable;
    }
}

impl Access {
    fn owns_listener(&self) -> bool {
        !shutting_down()
            && !self.exited.load(Ordering::SeqCst)
            && self.port == sidecar_ports().acp
            && brand::same_process(&self.owner)
            && listening_pids_on_port(self.port).as_slice() == [self.owner.pid]
            && !self.exited.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Operation {
    Status,
    List,
    Job,
    Enable,
    Preview,
    DeliveryTargets,
    RetryDelivery,
    Save,
    Run,
    Stop,
    ConfirmInterruption,
    History,
    Sessions,
    WorkspaceMatch,
    Delete,
    Pause,
}

struct Route {
    method: &'static str,
    path: String,
    payload: Option<Value>,
}

impl Route {
    fn new(operation: Operation, payload: Option<Value>) -> Result<Self, String> {
        let (method, path) = match operation {
            Operation::Status => ("GET", "/scheduling/status".into()),
            Operation::List => match &payload {
                None => ("GET", "/scheduling/jobs".into()),
                Some(value) => {
                    let after = value.get("after").and_then(Value::as_u64)
                        .filter(|cursor| *cursor > 0)
                        .ok_or("A valid scheduling cursor is required.")?;
                    ("GET", format!("/scheduling/jobs?after={after}"))
                }
            },
            Operation::Job => {
                let id = payload.as_ref().and_then(|value| value.get("jobId")).and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .ok_or("A scheduling job ID is required.")?;
                let suffix = match payload.as_ref().and_then(|value| value.get("creation")) {
                    None => "",
                    Some(Value::Bool(true)) => "&creation=1",
                    _ => return Err("A valid scheduling creation lookup is required.".into()),
                };
                ("GET", format!("/scheduling/job?jobId={}{}", url_encode(id), suffix))
            }
            Operation::Enable => ("PUT", "/scheduling/enable".into()),
            Operation::Preview => ("POST", "/scheduling/preview".into()),
            Operation::DeliveryTargets => ("GET", "/scheduling/delivery-targets".into()),
            Operation::RetryDelivery => ("POST", "/scheduling/delivery/retry".into()),
            Operation::Save => ("PUT", "/scheduling/jobs".into()),
            Operation::Run => ("POST", "/scheduling/run".into()),
            Operation::Stop => ("POST", "/scheduling/stop".into()),
            Operation::ConfirmInterruption => ("POST", "/scheduling/confirm-interruption".into()),
            Operation::WorkspaceMatch => ("POST", "/scheduling/workspace-match".into()),
            Operation::Delete => ("DELETE", "/scheduling/jobs".into()),
            Operation::Pause => ("PUT", "/scheduling/pause".into()),
            Operation::Sessions => {
                let workspace = payload.as_ref().and_then(|value| value.get("workspace")).and_then(Value::as_str)
                    .filter(|path| !path.is_empty()).ok_or("A scheduling workspace is required.")?;
                ("GET", format!("/scheduling/sessions?workspace={}", url_encode(workspace)))
            }
            Operation::History => match &payload {
                None => ("GET", "/scheduling/history".into()),
                Some(value) => {
                    let job = value.get("jobId").and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .ok_or("A scheduling job ID is required.")?;
                    ("GET", format!("/scheduling/history?jobId={}", url_encode(job)))
                }
            },
        };
        if path.len() > 16_384 {
            return Err("The scheduling request path is too large.".into());
        }
        let payload = if method == "GET" {
            if payload.is_some() && !matches!(operation, Operation::History | Operation::Sessions | Operation::List | Operation::Job) {
                return Err("This scheduling operation does not take a payload.".into());
            }
            None
        } else {
            if !payload.as_ref().is_some_and(Value::is_object) {
                return Err("A scheduling request object is required.".into());
            }
            payload
        };
        Ok(Self { method, path, payload })
    }
}

fn decode_response(bytes: &[u8]) -> Result<Value, String> {
    let invalid = INVALID_RESPONSE;
    let end = bytes.windows(4).position(|part| part == b"\r\n\r\n").ok_or(invalid)?;
    let status_line = std::str::from_utf8(&bytes[..end])
        .map_err(|_| invalid)?
        .lines()
        .next()
        .ok_or(invalid)?;
    let mut fields = status_line.split_ascii_whitespace();
    if !matches!(fields.next(), Some("HTTP/1.0" | "HTTP/1.1")) {
        return Err(invalid.into());
    }
    let status = fields.next().and_then(|value| value.parse::<u16>().ok()).ok_or(invalid)?;
    let body = serde_json::from_slice::<Value>(&bytes[end + 4..]);
    if (200..300).contains(&status) {
        return body.map_err(|_| invalid.into());
    }
    let message = body
        .ok()
        .and_then(|response| response.get("error").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| "The scheduling request was rejected.".into());
    Err(message)
}

fn read_response(stream: TcpStream) -> Result<Value, String> {
    let mut reader = BufReader::new(stream).take(MAX_JSON_BYTES as u64 + 1);
    let mut response = Vec::new();
    loop {
        let start = response.len();
        if reader.read_until(b'\n', &mut response).map_err(|_| UNAVAILABLE)? == 0 {
            return Err(INVALID_RESPONSE.into());
        }
        if response.len() > MAX_JSON_BYTES {
            return Err(RESPONSE_TOO_LARGE.into());
        }
        if &response[start..] == b"\r\n" {
            break;
        }
    }

    let header = std::str::from_utf8(&response).map_err(|_| INVALID_RESPONSE)?;
    let mut lengths = header.lines().skip(1).filter_map(|line| {
        let (name, length) = line.split_once(':')?;
        name.eq_ignore_ascii_case("Content-Length").then_some(length.trim())
    });
    if let Some(length) = lengths.next() {
        if lengths.next().is_some() {
            return Err(INVALID_RESPONSE.into());
        }
        let length = length.parse::<usize>().map_err(|_| INVALID_RESPONSE)?;
        let start = response.len();
        if length > MAX_JSON_BYTES - start {
            return Err(RESPONSE_TOO_LARGE.into());
        }
        // Bun can keep the transport open even when the request asks it to close.
        response.resize(start + length, 0);
        reader.read_exact(&mut response[start..]).map_err(|_| UNAVAILABLE)?;
    } else {
        reader.read_to_end(&mut response).map_err(|_| UNAVAILABLE)?;
        if response.len() > MAX_JSON_BYTES {
            return Err(RESPONSE_TOO_LARGE.into());
        }
    }
    decode_response(&response)
}

fn exchange(
    route: Route,
    port: u16,
    auth: &str,
    control: &str,
    check_owned: impl FnOnce() -> bool,
) -> Result<Value, String> {
    let body = route.payload.as_ref().map(serde_json::to_vec).transpose()
        .map_err(|_| "Could not encode the scheduling request.")?.unwrap_or_default();
    if body.len() > MAX_JSON_BYTES {
        return Err("The scheduling request is too large.".into());
    }
    let address: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))
        .map_err(|_| UNAVAILABLE)?;
    let timeout = Some(Duration::from_secs(10));
    stream.set_read_timeout(timeout).map_err(|_| UNAVAILABLE)?;
    stream.set_write_timeout(timeout).map_err(|_| UNAVAILABLE)?;

    // Check ownership after connecting and before sending anything. Once
    // connected, replacement of the listening port cannot redirect this socket.
    if !check_owned() {
        return Err(UNAVAILABLE.into());
    }
    let head = format!(
        "{} {} HTTP/1.0\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAuthorization: {}\r\n{}: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        route.method, route.path, port, auth, CONTROL_HEADER, control, body.len(),
    );
    stream.write_all(head.as_bytes()).map_err(|_| UNAVAILABLE)?;
    stream.write_all(&body).map_err(|_| UNAVAILABLE)?;
    read_response(stream)
}

fn require_main(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err("Scheduling controls are only available in the main window.".into())
    }
}

#[tauri::command]
pub(crate) async fn scheduling_request(
    window: tauri::WebviewWindow,
    operation: Operation,
    payload: Option<Value>,
) -> Result<Value, String> {
    require_main(window.label())?;
    require_ready()?;
    let route = Route::new(operation, payload)?;
    let access = match &*ACCESS.lock().map_err(|_| UNAVAILABLE)? {
        ControlState::Ready(access) => Arc::clone(access),
        ControlState::Starting if matches!(operation, Operation::Status) => {
            return Ok(serde_json::json!({"state": "starting"}));
        }
        _ => return Err(UNAVAILABLE.into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        exchange(route, access.port, &access.auth, &access.control.token, || access.owns_listener())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ac_sched_013_bootstrap_is_one_versioned_line_with_a_random_token() {
        let first = Bootstrap::new().unwrap();
        let second = Bootstrap::new().unwrap();
        let bytes = first.line_with_delivery(None);
        assert_eq!(bytes.iter().filter(|&&byte| byte == b'\n').count(), 1);
        assert_eq!(bytes.last(), Some(&b'\n'));
        assert!(bytes.len() <= 256);
        let record: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(record["schemaVersion"], 1);
        let token = record["schedulerControlToken"].as_str().unwrap();
        assert_eq!(token.len(), 64);
        assert!(token.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
        assert_ne!(token, second.token);
    }

    #[test]
    fn ac_sched_009_ipc_targets_only_named_scheduler_routes() {
        for (op, method, path, body) in [
            (Operation::Status, "GET", "/scheduling/status", None),
            (Operation::List, "GET", "/scheduling/jobs", None),
            (Operation::History, "GET", "/scheduling/history", None),
            (Operation::Save, "PUT", "/scheduling/jobs", Some(json!({"enabled": true}))),
            (Operation::Run, "POST", "/scheduling/run", Some(json!({"jobId": "job-1"}))),
            (
                Operation::WorkspaceMatch,
                "POST",
                "/scheduling/workspace-match",
                Some(json!({"runId": "672e5a59-564d-42d1-91aa-f5357b58deba", "workspace": "/example"})),
            ),
            (
                Operation::ConfirmInterruption,
                "POST",
                "/scheduling/confirm-interruption",
                Some(json!({"runId": "672e5a59-564d-42d1-91aa-f5357b58deba", "confirmed": true})),
            ),
            (Operation::Delete, "DELETE", "/scheduling/jobs", Some(json!({"id": "job-1"}))),
            (Operation::Pause, "PUT", "/scheduling/pause", Some(json!({"paused": true}))),
        ] {
            let expected = body.clone();
            let request = Route::new(op, body).unwrap();
            assert_eq!(request.method, method);
            assert_eq!(request.path, path);
            assert_eq!(request.payload, expected);
        }
        let request = Route::new(Operation::History, Some(json!({"jobId": "id?a=b\r\nX-Evil: z"}))).unwrap();
        assert!(request.path.starts_with("/scheduling/history?jobId="));
        assert!(!request.path.contains(['\r', '\n', '&']));
        assert!(request.path.contains("%3F"));
        let page = Route::new(Operation::List, Some(json!({"after": 40}))).unwrap();
        assert_eq!(page.method, "GET");
        assert_eq!(page.path, "/scheduling/jobs?after=40");
        assert!(page.payload.is_none());
        assert!(Route::new(Operation::List, Some(json!({"after": -40}))).is_err());
        let job = Route::new(Operation::Job, Some(json!({"jobId": "id/?x=1"}))).unwrap();
        assert_eq!(job.method, "GET");
        assert_eq!(job.path, "/scheduling/job?jobId=id/%3Fx%3D1");
        assert!(job.payload.is_none());
        assert!(Route::new(Operation::Job, None).is_err());
        assert!(Route::new(Operation::History, Some(json!({}))).is_err());
        assert!(Route::new(Operation::Status, Some(json!({"url":"https://example.org"}))).is_err());
        assert!(Route::new(Operation::ConfirmInterruption, None).is_err());
        assert!(serde_json::from_value::<Operation>(json!("https://example.org")).is_err());
        assert!(require_main("main").is_ok());
        assert!(require_main("child").is_err());
    }

    #[test]
    fn ac_sched_023_manual_stop_routes_only_to_the_scheduler_with_a_json_object() {
        let operation = serde_json::from_value::<Operation>(json!("stop")).unwrap();
        let payload = json!({"runId": "672e5a59-564d-42d1-91aa-f5357b58deba"});
        let route = Route::new(operation, Some(payload.clone())).unwrap();
        assert_eq!(route.method, "POST");
        assert_eq!(route.path, "/scheduling/stop");
        assert_eq!(route.payload, Some(payload));
        assert!(Route::new(operation, None).is_err());
        assert!(Route::new(operation, Some(json!("run-id"))).is_err());
    }

    #[test]
    fn ac_sched_031_job_creation_receipt_uses_the_named_scheduler_lookup() {
        let id = "672e5a59-564d-42d1-91aa-f5357b58deba";
        let request = Route::new(Operation::Job, Some(json!({"jobId": id, "creation": true}))).unwrap();
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, format!("/scheduling/job?jobId={id}&creation=1"));
        assert!(request.payload.is_none());
        assert!(Route::new(Operation::Job, Some(json!({"jobId": id, "creation": "1"}))).is_err());
        let ordinary = Route::new(Operation::Job, Some(json!({"jobId": id}))).unwrap();
        assert_eq!(ordinary.path, format!("/scheduling/job?jobId={id}"));
        let foreign = Route::new(Operation::Job, Some(json!({"jobId": "id&creation=0\r\n", "creation": true}))).unwrap();
        assert_eq!(foreign.path, "/scheduling/job?jobId=id%26creation%3D0%0D%0A&creation=1");
    }

    #[test]
    fn ac_sched_030_preserves_creation_receipt_and_schedule_error_over_ipc() {
        let job = json!({"state": "saved", "enabled": true, "autoPaused": true, "nextDue": 1_814_455_800_000i64});
        let receipt = format!("HTTP/1.0 200 OK\r\n\r\n{job}");
        assert_eq!(decode_response(receipt.as_bytes()).unwrap(), job);
        let invalid_schedule = b"HTTP/1.0 422 Unprocessable Entity\r\n\r\n{\"error\":\"invalid_schedule\"}";
        assert_eq!(decode_response(invalid_schedule).unwrap_err(), "invalid_schedule");
    }

    #[test]
    fn ac_sched_015_http_errors_never_expose_non_json_response_content() {
        assert_eq!(
            decode_response(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}").unwrap(),
            json!({"ok": true}),
        );
        let error = decode_response(b"HTTP/1.1 409 Conflict\r\n\r\n{\"error\":\"Version conflict\"}").unwrap_err();
        assert!(error.contains("Version conflict"));
        for response in [
            b"invalid data with private content".as_slice(),
            b"HTTP/1.1 500 Error\r\n\r\nprivate content".as_slice(),
        ] {
            assert!(!decode_response(response).unwrap_err().contains("private content"));
        }
    }

    #[test]
    fn ac_sched_015_reads_a_complete_json_response_while_the_peer_stays_open() {
        use std::{net::TcpListener, sync::mpsc};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (done, received) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut peer, _) = listener.accept().unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut request = BufReader::new(&mut peer);
            loop {
                let mut line = String::new();
                assert_ne!(request.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 17\r\n\r\n{\"state\":\"ready\"}").unwrap();
            received.recv_timeout(Duration::from_secs(2)).expect("the response is complete before EOF");
        });

        let response = exchange(Route::new(Operation::Status, None).unwrap(), port, "Basic fixture", "control", || true);
        let _ = done.send(());
        server.join().unwrap();
        assert_eq!(response.unwrap(), json!({"state": "ready"}));
    }

    #[test]
    fn ac_sched_013_control_credentials_stay_off_an_unowned_loopback_connection() {
        use std::{io::BufRead, net::TcpListener};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut unrelated, _) = listener.accept().unwrap();
            unrelated.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = [0; 1];
            assert_eq!(unrelated.read(&mut bytes).unwrap(), 0);

            let (mut owned, _) = listener.accept().unwrap();
            owned.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut reader = std::io::BufReader::new(&mut owned);
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" { break; }
                headers.push_str(&line);
            }
            assert!(headers.starts_with("PUT /scheduling/pause HTTP/1.0\r\n"));
            assert!(headers.contains("\r\nAuthorization: Basic fixture-auth\r\n"));
            assert!(headers.contains("\r\nX-Ultrawork-Schedule-Control: fixture-control\r\n"));
            let mut body = [0u8; 15];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"paused": true}));
            owned.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}").unwrap();
        });
        assert!(exchange(
            Route::new(Operation::Status, None).unwrap(),
            port,
            "Basic fixture-auth",
            "fixture-control",
            || false,
        ).is_err());
        assert_eq!(
            exchange(
                Route::new(Operation::Pause, Some(json!({"paused": true}))).unwrap(),
                port,
                "Basic fixture-auth",
                "fixture-control",
                || true,
            ).unwrap(),
            json!({"ok": true})
        );
        server.join().unwrap();
    }
}
