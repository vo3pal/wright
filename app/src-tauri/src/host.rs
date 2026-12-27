//! Sidecar lifecycle: spawns the Node host process (the existing agent +
//! Studio bridge, see src/host/main.ts at the repo root) and bridges its
//! newline-delimited JSON protocol to the webview.
//!
//! stdout lines  -> `host-event` Tauri events (one parsed JSON value each)
//! stdin         <- `host_send` Tauri command (one JSON string per line)
//! process exit  -> `host-exit` event; restart is explicit and bounded so
//!                  stale frames can never mutate current state.

use serde_json::Value;
use base64::Engine;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

type SharedChild = Arc<Mutex<Child>>;

/** The desktop boundary must not buffer unbounded NDJSON from a crashed or
 * compromised sidecar. Tool results can legitimately be sizable, so this
 * matches the Studio bridge's 8 MiB protocol limit. */
const MAX_HOST_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_HOST_COMMAND_BYTES: usize = 512 * 1024;
/// An attached image travels as base64 in one `stage_attachment` command.
const MAX_ATTACHMENT_COMMAND_BYTES: usize = 12 * 1024 * 1024;
/// A plan note travels whole when it is created or imported, and a paste into one can be most of a note.
const MAX_PLAN_COMMAND_BYTES: usize = 2 * 1024 * 1024;
const HOST_PROTOCOL_VERSION: u64 = 35;
const MAX_REASSEMBLED_EVENT_BYTES: usize = 128 * 1024 * 1024;
// The host can spend up to 15 seconds settling playtest cleanup, or waiting
// for a model-catalog request during preparation. Give it time to persist the
// cancelled run before falling back to a forced kill.
const HOST_SHUTDOWN_GRACE: Duration = Duration::from_secs(30);
const MAX_PENDING_HOST_COMMANDS: usize = 64;

pub struct HostState {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<SharedChild>>,
    /// True while a sidecar spawn is in flight so early frontend commands
    /// (such as `get_bootstrap`) queue instead of failing before stdin opens.
    spawning: AtomicBool,
    /// Always acquired after `stdin` so queued commands can never race the
    /// handoff from spawning to live stdin.
    pending_commands: Mutex<Vec<String>>,
    /// Monotonic spawn generation; waiters from an older generation drop
    /// their exit reports instead of disturbing a newer process.
    generation: AtomicU64,
}

impl HostState {
    pub fn new() -> Self {
        Self {
            stdin: Mutex::new(None),
            child: Mutex::new(None),
            spawning: AtomicBool::new(false),
            pending_commands: Mutex::new(Vec::new()),
            generation: AtomicU64::new(0),
        }
    }
}

static LAST_SPAWN: Mutex<Option<Instant>> = Mutex::new(None);

enum HostFrame {
    Frame,
    TooLarge,
    Eof,
}

struct HostChunks {
    id: String,
    total: usize,
    next: usize,
    bytes: Vec<u8>,
}

fn accept_host_chunk(pending: &mut Option<HostChunks>, frame: &Value) -> Result<Option<Value>, String> {
    let id = string_field(frame, "id", 128).ok_or("chunk id missing")?;
    let index = frame.get("index").and_then(Value::as_u64).ok_or("chunk index missing")? as usize;
    let total = frame.get("total").and_then(Value::as_u64).ok_or("chunk count missing")? as usize;
    let payload = string_field(frame, "payload", MAX_HOST_FRAME_BYTES).ok_or("chunk payload missing")?;
    if total == 0 || total > 512 { return Err("chunk count out of range".into()); }
    if index == 0 {
        *pending = Some(HostChunks { id: id.to_string(), total, next: 0, bytes: Vec::new() });
    }
    let chunks = pending.as_mut().ok_or("chunk sequence was not started")?;
    if chunks.id != id || chunks.total != total || chunks.next != index {
        *pending = None;
        return Err("chunk sequence is incomplete or out of order".into());
    }
    let decoded = base64::engine::general_purpose::STANDARD.decode(payload)
        .map_err(|_| "chunk payload is not base64")?;
    if chunks.bytes.len().saturating_add(decoded.len()) > MAX_REASSEMBLED_EVENT_BYTES {
        *pending = None;
        return Err("host event exceeds the 128 MiB safety limit".into());
    }
    chunks.bytes.extend_from_slice(&decoded);
    chunks.next += 1;
    if chunks.next < chunks.total { return Ok(None); }
    let finished = pending.take().expect("completed chunk sequence exists");
    serde_json::from_slice(&finished.bytes).map(Some)
        .map_err(|_| "reassembled host event is not valid JSON".into())
}

/// Read one newline-delimited frame without ever retaining more than the
/// bounded payload. Oversized frames are drained through their newline, so a
/// single bad line cannot desynchronise every later host event.
fn read_host_frame<R: BufRead>(reader: &mut R, output: &mut Vec<u8>) -> std::io::Result<HostFrame> {
    output.clear();
    let mut too_large = false;

    loop {
        let (consumed, has_newline) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                return Ok(if output.is_empty() && !too_large {
                    HostFrame::Eof
                } else if too_large {
                    HostFrame::TooLarge
                } else {
                    HostFrame::Frame
                });
            }
            let newline = available.iter().position(|byte| *byte == b'\n');
            let body_len = newline.unwrap_or(available.len());
            if !too_large {
                if output.len().saturating_add(body_len) > MAX_HOST_FRAME_BYTES {
                    too_large = true;
                } else {
                    output.extend_from_slice(&available[..body_len]);
                }
            }
            (newline.map(|index| index + 1).unwrap_or(available.len()), newline.is_some())
        };
        reader.consume(consumed);
        if has_newline {
            return Ok(if too_large { HostFrame::TooLarge } else { HostFrame::Frame });
        }
    }
}

fn string_field<'a>(value: &'a Value, key: &str, max_len: usize) -> Option<&'a str> {
    value
        .as_object()?
        .get(key)?
        .as_str()
        .filter(|field| !field.is_empty() && field.len() <= max_len)
}

/// Cheap first-line event validation. The TypeScript host remains the source
/// of detailed schema validation, but the native process never forwards an
/// arbitrary JSON value into React or accepts frames before a compatible
/// `ready` handshake.
fn valid_host_event(value: &Value, ready_session: &mut Option<String>) -> bool {
    let event_type = match string_field(value, "type", 64) {
        Some(kind) => kind,
        None => return false,
    };
    match event_type {
        "ready" => {
            let protocol = value.get("protocolVersion").and_then(Value::as_u64);
            let session = string_field(value, "sessionId", 128);
            if protocol == Some(HOST_PROTOCOL_VERSION) {
                *ready_session = session.map(str::to_owned);
                ready_session.is_some()
            } else {
                false
            }
        }
        "bootstrap" => {
            let Some(session) = ready_session.as_deref() else { return false };
            let Some(state) = value.get("state") else { return false };
            state.get("protocolVersion").and_then(Value::as_u64) == Some(HOST_PROTOCOL_VERSION)
                && string_field(state, "sessionId", 128) == Some(session)
        }
        "ack" => ready_session.is_some()
            && string_field(value, "id", 128).is_some()
            && value.get("ok").and_then(Value::as_bool).is_some(),
        "connection" | "place_note" | "agent" | "studio" | "thread" | "thread_removed" | "turn_removed"
        | "project" | "project_removed"
        | "user_message" | "queue" | "run_state" | "replay" | "models" | "model"
        | "reasoning_effort" | "integrations" | "cli_provider" | "usage" | "plan"
        | "run_summary" | "error" => ready_session.is_some(),
        _ => false,
    }
}

/// Turn a rejected initial handshake into a visible frontend error. Without
/// this, a stale packaged sidecar is simply dropped and the app appears to be
/// connected while newer event fields (such as reasoning) never arrive.
fn protocol_mismatch_error(value: &Value) -> Option<Value> {
    if value.get("type").and_then(Value::as_str) != Some("ready") {
        return None;
    }
    let received = value
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Some(serde_json::json!({
        "type": "error",
        "message": format!(
            "Wright backend protocol mismatch: sidecar v{received}, app requires v{HOST_PROTOCOL_VERSION}. Rebuild the desktop sidecar and restart Wright."
        )
    }))
}

fn valid_host_command(line: &str) -> bool {
    if line.len() > MAX_ATTACHMENT_COMMAND_BYTES {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(line) else { return false };
    let Some(command_type) = string_field(&value, "type", 64) else { return false };
    // Only an upload or a plan note may be larger than an ordinary command.
    let limit = match command_type {
        "stage_attachment" => MAX_ATTACHMENT_COMMAND_BYTES,
        "plan" => MAX_PLAN_COMMAND_BYTES,
        _ => MAX_HOST_COMMAND_BYTES,
    };
    if line.len() > limit {
        return false;
    }
    if string_field(&value, "id", 128).is_none() {
        return false;
    }
    matches!(
        command_type,
        "get_bootstrap" | "run" | "get_studio_references" | "stop" | "cancel_queued"
            | "new_thread" | "move_thread" | "keep_project" | "keep_thread" | "rename_project" | "delete_project" | "rename_thread" | "delete_thread" | "delete_turn"
            | "rewind_preview" | "rewind"
            | "archive_thread" | "select_instance"
            | "stop_playtest" | "set_model" | "set_reasoning_effort" | "set_speed" | "get_models" | "check_provider"
            | "replay_thread" | "search_threads" | "shutdown"
            | "send_queued_now" | "resync_studio" | "get_diagnostics" | "set_project_rules" | "revert_change"
            | "resolve_approval" | "answer_question" | "get_media" | "get_integrations" | "set_integration" | "stage_attachment"
            | "get_skills" | "open_skills_folder" | "open_uploads_folder" | "open_logs_folder" | "get_upload_files" | "studio_mcp_status"
            | "cloud_check" | "cloud_preview"
            | "cli_provider_status" | "cli_provider_login" | "cli_provider_cancel_login" | "cli_provider_logout" | "cli_provider_update"
            | "get_usage"
            | "compact_thread" | "goal" | "get_commands" | "open_commands_folder"
            | "plan"
    )
}

/// Hand the host the current integration secrets after the user changed one,
/// so it does not have to restart. Only this process writes this frame: the
/// webview's commands pass `valid_host_command`, which does not list it.
pub fn push_integration_secrets(app: &AppHandle) -> Result<(), String> {
    write_private_frame(app, serde_json::json!({
        "type": "integration_secrets",
        "secrets": crate::credentials::integration_secrets(),
    }))
}

/// Hand the running host the saved ChatGPT sign-in after the user connected
/// it from a chat that runs on another provider. The host makes pictures with
/// it and the waiting task carries on, with no restart. Like the integration
/// secrets, only this process writes this frame: `valid_host_command` does not
/// list it, and the sign-in is never sent to the webview.
pub fn push_chatgpt_session(app: &AppHandle) -> Result<(), String> {
    write_private_frame(app, serde_json::json!({
        "type": "chatgpt_session",
        "session": crate::credentials::chatgpt_session_for_images(),
    }))
}

pub fn push_roblox_status(app: &AppHandle) -> Result<(), String> {
    write_private_frame(app, serde_json::json!({"type":"roblox_account_status","account":crate::roblox_oauth::status()}))
}

fn write_private_frame(app: &AppHandle, frame: Value) -> Result<(), String> {
    let state = app.state::<HostState>();
    let mut guard = state.stdin.lock().unwrap();
    // No running host is not an error: the next spawn's bootstrap carries them.
    let Some(stdin) = guard.as_mut() else { return Ok(()) };
    stdin
        .write_all(frame.to_string().as_bytes())
        .and_then(|_| stdin.write_all(b"\n"))
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("failed to update the host: {error}"))
}

/// Resolve the unmodified Node runtime and separately bundled host script.
/// Tauri copies the runtime beside the executable and the script to resources.
/// There is intentionally no Node/tsx/repository fallback: a release must work on a
/// machine that has only Wright installed.
fn host_command(app: &AppHandle) -> Result<(Command, String), String> {
    // A development-only escape hatch remains useful for host diagnostics and
    // never applies to a release build where untrusted environment variables
    // must not replace a signed sidecar.
    if cfg!(debug_assertions) {
        if let Ok(custom) = std::env::var("WRIGHT_HOST_CMD") {
            let mut parts = custom.split_whitespace();
            let program = parts.next().unwrap_or("wright-host").to_string();
            let mut cmd = Command::new(&program);
            cmd.args(parts.collect::<Vec<_>>());
            cmd.env("WRIGHT_DESKTOP", "1");
            if let Ok(cwd) = std::env::var("WRIGHT_HOST_CWD") {
                cmd.current_dir(cwd);
            }
            return Ok((cmd, program));
        }
    }

    let executable = std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("wright"));
    let mut sidecar = executable.parent().unwrap_or_else(|| std::path::Path::new(".")).join("wright-host");
    if cfg!(target_os = "windows") {
        sidecar.set_extension("exe");
    }
    let program = sidecar.to_string_lossy().into_owned();
    let script = app.path().resolve("wright-host.cjs", tauri::path::BaseDirectory::Resource)
        .map_err(|error| format!("could not resolve the packaged host script: {error}"))?;
    let mut cmd = packaged_host_command(&sidecar, &script)?;
    cmd.env("WRIGHT_DESKTOP", "1");
    if let Ok(cache_root) = app.path().app_cache_dir() {
        let compile_cache = cache_root.join("v8-compile-cache");
        cmd.env("NODE_COMPILE_CACHE", dunce::simplified(&compile_cache));
    }
    if std::env::var("WRIGHT_MOCK_STUDIO").is_ok() {
        cmd.env("MOCK_STUDIO", "1");
    }
    Ok((cmd, program))
}

fn packaged_host_command(runtime: &std::path::Path, script: &std::path::Path) -> Result<Command, String> {
    if !script.is_file() {
        return Err(format!("packaged host script is missing: {}. Rebuild Wright or restore its application files.", script.display()));
    }
    let mut cmd = Command::new(runtime);
    // Keep inherited Node flags/module paths from changing a packaged launch.
    // Pass an absolute script path as one argument, including paths with spaces.
    cmd.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
    // Tauri resource paths can use Windows' verbatim \\?\ prefix. Node's
    // CommonJS loader cannot resolve those paths on the shipped runtime.
    cmd.arg("--").arg(dunce::simplified(script));
    Ok(cmd)
}

/// Attach `wright-host.exe` to a Windows Job Object with `KILL_ON_JOB_CLOSE`.
/// If `wright.exe` crashes, is killed in Task Manager, or exits during an upgrade,
/// Windows immediately terminates the sidecar so port 48271 is never left orphaned.
#[cfg(target_os = "windows")]
fn attach_to_kill_on_close_job(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    static JOB: OnceLock<usize> = OnceLock::new();
    let job_addr = *JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            let _ = windows_sys::Win32::Foundation::CloseHandle(job);
            return 0;
        }
        job as usize
    });
    if job_addr != 0 {
        unsafe {
            let _ = AssignProcessToJobObject(job_addr as HANDLE, child.as_raw_handle() as HANDLE);
        }
    }
}

fn finish_spawn_failed(app: &AppHandle, generation: u64) {
    let state = app.state::<HostState>();
    let _stdin_guard = state.stdin.lock().unwrap();
    if state.generation.load(Ordering::SeqCst) == generation {
        state.pending_commands.lock().unwrap().clear();
        state.spawning.store(false, Ordering::SeqCst);
    }
}

/// Start the sidecar on a background thread so Tauri's `.setup()` never blocks
/// the main window on Credential Manager reads or Node startup.
pub fn spawn_in_background(app: AppHandle) {
    app.state::<HostState>().spawning.store(true, Ordering::SeqCst);
    thread::spawn(move || spawn(app));
}

pub fn spawn(app: AppHandle) {
    let generation = {
        let state = app.state::<HostState>();
        state.spawning.store(true, Ordering::SeqCst);
        state.generation.fetch_add(1, Ordering::SeqCst) + 1
    };

    stop_from_handle(&app);
    *LAST_SPAWN.lock().unwrap() = Some(Instant::now());

    let (mut cmd, program) = match host_command(&app) {
        Ok(command) => command,
        Err(error) => {
            finish_spawn_failed(&app, generation);
            let _ = app.emit("host-exit", serde_json::json!({
                "code": Value::Null, "reason": error,
            }));
            return;
        }
    };
    let provider = crate::credentials::active_sidecar_provider();
    // The host stamps this into its log and diagnostics; the version itself never carries a secret.
    cmd.env("WRIGHT_APP_VERSION", env!("CARGO_PKG_VERSION"));
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            finish_spawn_failed(&app, generation);
            let _ = app.emit(
                "host-exit",
                serde_json::json!({
                    "code": Value::Null,
                    "reason": format!("failed to spawn host ({program}): {err}"),
                }),
            );
            return;
        }
    };

    #[cfg(target_os = "windows")]
    attach_to_kill_on_close_job(&child);

    let stdout = child.stdout.take().expect("host stdout piped");
    let stderr = child.stderr.take().expect("host stderr piped");
    let mut stdin = child.stdin.take().expect("host stdin piped");
    if let Some(provider) = provider {
        // On another provider the saved ChatGPT sign-in goes along for pictures only. On ChatGPT it is the credential itself.
        let chatgpt_session = if provider.config.kind == "chatgpt" { None } else { crate::credentials::chatgpt_session_for_images() };
        let bootstrap = serde_json::json!({
            "type": "provider_bootstrap",
            "provider": provider.config,
            "apiKey": provider.api_key,
            "integrationSecrets": crate::credentials::integration_secrets(),
            "chatgptSession": chatgpt_session,
            "roblox": crate::roblox_oauth::status(),
        });
        let sent = stdin
            .write_all(bootstrap.to_string().as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush());
        if let Err(error) = sent {
            let _ = child.kill();
            finish_spawn_failed(&app, generation);
            let _ = app.emit(
                "host-exit",
                serde_json::json!({
                    "code": Value::Null,
                    "reason": format!("failed to initialize provider credentials: {error}"),
                }),
            );
            return;
        }
    }
    let child: SharedChild = Arc::new(Mutex::new(child));

    {
        let state = app.state::<HostState>();
        let mut stdin_guard = state.stdin.lock().unwrap();
        if state.generation.load(Ordering::SeqCst) != generation {
            drop(stdin_guard);
            let mut guard = child.lock().unwrap();
            let _ = guard.kill();
            let _ = guard.wait();
            return;
        }
        let queued: Vec<String> = std::mem::take(&mut *state.pending_commands.lock().unwrap());
        let mut flush_ok = true;
        for line in queued {
            if stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.write_all(b"\n"))
                .is_err()
            {
                flush_ok = false;
                break;
            }
        }
        if flush_ok {
            let _ = stdin.flush();
        }
        *stdin_guard = Some(stdin);
        *state.child.lock().unwrap() = Some(Arc::clone(&child));
        state.spawning.store(false, Ordering::SeqCst);
    }

    // stdout -> webview events. A stale reader checks its generation before
    // every emission, not merely when the process exits.
    {
        let app = app.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut frame = Vec::with_capacity(4096);
            let mut ready_session: Option<String> = None;
            let mut chunks: Option<HostChunks> = None;
            loop {
                match read_host_frame(&mut reader, &mut frame) {
                    Ok(HostFrame::Eof) => break,
                    Ok(HostFrame::TooLarge) => {
                        eprintln!("[wright] host frame exceeded the 8 MiB safety limit");
                        let _ = app.emit("host-event", serde_json::json!({
                            "type": "error", "message": "A host frame exceeded 8 MiB. Restart Wright to update the sidecar; the event was not delivered."
                        }));
                    }
                    Ok(HostFrame::Frame) => {
                        if frame.iter().all(|byte| byte.is_ascii_whitespace()) {
                            continue;
                        }
                        match serde_json::from_slice::<Value>(&frame) {
                            Ok(value) => {
                                let value = if value.get("type").and_then(Value::as_str) == Some("host_chunk") {
                                    match accept_host_chunk(&mut chunks, &value) {
                                        Ok(Some(reassembled)) => reassembled,
                                        Ok(None) => continue,
                                        Err(error) => {
                                            eprintln!("[wright] host chunk error: {error}");
                                            let _ = app.emit("host-event", serde_json::json!({
                                                "type": "error", "message": format!("Host message could not be reassembled: {error}")
                                            }));
                                            continue;
                                        }
                                    }
                                } else {
                                    value
                                };
                                if value["type"] == "roblox_access_request" {
                                    if ready_session.is_none() { continue; }
                                    if let (Some(id), Some(link)) = (string_field(&value, "id", 64), string_field(&value, "link", 64)) {
                                        let (id, link, app) = (id.to_owned(), link.to_owned(), app.clone());
                                        let stale = string_field(&value, "stale", 43).map(str::to_owned);
                                        thread::spawn(move || {
                                            let access = crate::roblox_oauth::access(&link, stale.as_deref()).ok();
                                            let state = app.state::<HostState>();
                                            if state.generation.load(Ordering::SeqCst) != generation { return; }
                                            if access.is_none() && crate::roblox_oauth::status()["link"].is_null() {
                                                let _ = push_roblox_status(&app);
                                            }
                                            let _ = write_private_frame(&app, serde_json::json!({"type":"roblox_access_result","id":id,"access":access}));
                                        });
                                    }
                                    continue;
                                }
                                if value.get("type").and_then(Value::as_str) == Some("native_oauth_refresh") {
                                    let state = app.state::<HostState>();
                                    if state.generation.load(Ordering::SeqCst) != generation { return; }
                                    let saved = ready_session.is_some() && value.get("session").is_some_and(|session| crate::credentials::persist_refreshed_chatgpt_session(session, value.get("previousAccessToken").and_then(Value::as_str)).is_ok());
                                    let ack = serde_json::json!({ "type": "native_oauth_persisted", "id": value.get("id"), "ok": saved });
                                    if let Some(stdin) = state.stdin.lock().unwrap().as_mut() {
                                        let _ = writeln!(stdin, "{}", ack);
                                        let _ = stdin.flush();
                                    }
                                    continue;
                                }
                                if valid_host_event(&value, &mut ready_session) {
                                    let state = app.state::<HostState>();
                                    if state.generation.load(Ordering::SeqCst) != generation {
                                        return;
                                    }
                                    let _ = app.emit("host-event", value);
                                } else if let Some(error) = protocol_mismatch_error(&value) {
                                    eprintln!("[wright] host protocol mismatch");
                                    let _ = app.emit("host-event", error);
                                } else {
                                    eprintln!("[wright] dropping invalid host event");
                                }
                            }
                            Err(_) => eprintln!("[wright] dropping malformed host frame"),
                        }
                    }
                    Err(err) => {
                        eprintln!("[wright] host stdout read failed: {err}");
                        break;
                    }
                }
            }
        });
    }

    // stderr -> dev console only (diagnostics are metadata-only by contract).
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            if let Ok(line) = line {
                eprintln!("[host] {line}");
            } else {
                break;
            }
        }
    });

    // Exit watcher: polls its own child so a killed/replaced process never
    // reports against a newer generation.
    {
        let app = app.clone();
        thread::spawn(move || loop {
            let outcome = {
                let mut guard = child.lock().unwrap();
                match guard.try_wait() {
                    Ok(Some(status)) => Some(Ok(status.code())),
                    Ok(None) => None,
                    Err(err) => Some(Err(err.to_string())),
                }
            };
            match outcome {
                None => thread::sleep(Duration::from_millis(120)),
                Some(result) => {
                    let state = app.state::<HostState>();
                    if state.generation.load(Ordering::SeqCst) != generation {
                        return; // superseded by a newer spawn
                    }
                    *state.stdin.lock().unwrap() = None;
                    *state.child.lock().unwrap() = None;
                    let _ = app.emit(
                        "host-exit",
                        match result {
                            Ok(code) => serde_json::json!({
                                "code": code,
                                "reason": "host process exited",
                            }),
                            Err(err) => serde_json::json!({
                                "code": Value::Null,
                                "reason": err,
                            }),
                        },
                    );
                    return;
                }
            }
        });
    }
}

/// Ask the host to flush/stop before escalating to a bounded forced kill. The
/// Node host acknowledges and closes its bridge, which prevents a playtest or
/// persistence write being abandoned in the normal restart/window-close path.
fn stop_from_state(state: &HostState) {
    if let Some(stdin) = state.stdin.lock().unwrap().as_mut() {
        let frame = serde_json::json!({ "id": "tauri-shutdown", "type": "shutdown" });
        let _ = stdin
            .write_all(frame.to_string().as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush());
    }
    *state.stdin.lock().unwrap() = None;
    let Some(child) = state.child.lock().unwrap().take() else { return };

    let deadline = Instant::now() + HOST_SHUTDOWN_GRACE;
    loop {
        let exited = {
            let mut guard = child.lock().unwrap();
            match guard.try_wait() {
                Ok(Some(_)) => true,
                Ok(None) | Err(_) => false,
            }
        };
        if exited {
            return;
        }
        if Instant::now() >= deadline {
            let mut guard = child.lock().unwrap();
            let _ = guard.kill();
            let _ = guard.wait();
            return;
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn stop_from_handle(app: &AppHandle) {
    let state = app.state::<HostState>();
    stop_from_state(&state);
}

pub fn shutdown_from_handle(app: &AppHandle) {
    // Invalidate both the stdout reader and the exit watcher before teardown.
    let state = app.state::<HostState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    {
        let _stdin_guard = state.stdin.lock().unwrap();
        state.spawning.store(false, Ordering::SeqCst);
        state.pending_commands.lock().unwrap().clear();
    }
    stop_from_handle(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_packaged_script_reports_an_actionable_error() {
        let missing = std::env::temp_dir().join(format!("wright-missing-{}.cjs", std::process::id()));
        let error = packaged_host_command(std::path::Path::new("wright-host.exe"), &missing)
            .expect_err("a missing host script must fail before spawning Node");
        assert!(error.contains("packaged host script is missing"));
        assert!(error.contains("Rebuild Wright"));
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn packaged_node_accepts_tauri_resource_paths_with_spaces() {
        let directory = std::env::temp_dir().join(format!("wright node path test {}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let script = directory.join("entry script.cjs");
        std::fs::write(&script, "process.stdout.write('packaged-path-ok')").unwrap();
        // std::fs::canonicalize returns the same verbatim prefix as Tauri.
        let canonical = std::fs::canonicalize(&script).unwrap();
        let exe = std::env::current_exe().unwrap();
        let runtime = exe
            .ancestors()
            .skip(1)
            .map(|dir| dir.join("wright-host.exe"))
            .find(|path| path.is_file())
            .unwrap_or_else(|| {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("binaries")
                    .join("wright-host-x86_64-pc-windows-msvc.exe")
            });
        let mut command = packaged_host_command(&runtime, &canonical).unwrap();
        command.current_dir(std::env::temp_dir());
        let result = command.output().unwrap();
        std::fs::remove_file(&script).unwrap();
        std::fs::remove_dir(&directory).unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        assert_eq!(result.stdout, b"packaged-path-ok");
    }

    #[test]
    fn reassembles_large_host_events_without_losing_unicode() {
        let original = serde_json::json!({ "type": "replay", "text": "🧩".repeat(300_000) });
        let bytes = original.to_string().into_bytes();
        let pieces: Vec<_> = bytes.chunks(400_000).collect();
        let mut pending = None;
        let mut recovered = None;
        for (index, piece) in pieces.iter().enumerate() {
            let frame = serde_json::json!({
                "type": "host_chunk", "id": "event-1", "index": index,
                "total": pieces.len(),
                "payload": base64::engine::general_purpose::STANDARD.encode(piece),
            });
            recovered = accept_host_chunk(&mut pending, &frame).expect("valid chunk");
        }
        assert_eq!(recovered, Some(original));
        assert!(pending.is_none());
    }

    #[test]
    fn rejects_missing_chunk_instead_of_delivering_corrupted_event() {
        let mut pending = None;
        let first = serde_json::json!({ "id": "x", "index": 0, "total": 3, "payload": "e30=" });
        let third = serde_json::json!({ "id": "x", "index": 2, "total": 3, "payload": "e30=" });
        assert!(accept_host_chunk(&mut pending, &first).unwrap().is_none());
        assert!(accept_host_chunk(&mut pending, &third).is_err());
        assert!(pending.is_none());
    }

    #[test]
    fn reasoning_effort_command_and_event_are_allowed() {
        assert!(valid_host_command(
            r#"{"id":"ui-test","type":"set_reasoning_effort","reasoningEffort":"high"}"#
        ));
        assert!(valid_host_command(
            r#"{"id":"ui-reference","type":"get_studio_references","projectId":"place:1","query":"part"}"#
        ));
        assert!(valid_host_command(
            r#"{"id":"ui-approve","type":"resolve_approval","threadId":"t","approvalId":"a","decision":"approve"}"#
        ));
        // The answer to a question the agent asked (ask_user).
        assert!(valid_host_command(
            r#"{"id":"ui-answer","type":"answer_question","threadId":"t","questionId":"call_1","answers":[{"picked":[0]},{"text":"gems"}]}"#
        ));
        // Uploads may be large; nothing else may.
        let upload = format!(r#"{{"id":"u","type":"stage_attachment","name":"a.png","mediaType":"image/png","data":"{}"}}"#, "A".repeat(2 * 1024 * 1024));
        assert!(valid_host_command(&upload));
        let oversized_run = format!(r#"{{"id":"r","type":"run","threadId":"t","text":"{}"}}"#, "A".repeat(600 * 1024));
        assert!(!valid_host_command(&oversized_run));
        // Secrets reach the host from this process only, never from the webview.
        assert!(!valid_host_command(
            r#"{"id":"ui-secrets","type":"integration_secrets","secrets":{"opencloud.api_key":"x"}}"#
        ));
        // So does the ChatGPT sign-in for pictures: a page can never plant one or take it away.
        assert!(!valid_host_command(
            r#"{"id":"ui-session","type":"chatgpt_session","session":"{\"accessToken\":\"x\",\"accountId\":\"y\"}"}"#
        ));

        let mut ready_session = Some("session-test".to_string());
        let event = serde_json::json!({
            "type": "reasoning_effort",
            "reasoningEffort": "high"
        });
        assert!(valid_host_event(&event, &mut ready_session));
        let usage = serde_json::json!({ "type": "usage", "snapshot": { "windows": [] } });
        assert!(valid_host_event(&usage, &mut ready_session));
        assert!(valid_host_command(r#"{"id":"ui-usage","type":"get_usage","refresh":true}"#));
        // Slash commands that reach the host.
        assert!(valid_host_command(r#"{"id":"ui-compact","type":"compact_thread","threadId":"t","instructions":"keep the shop work"}"#));
        assert!(valid_host_command(r#"{"id":"ui-goal","type":"goal","threadId":"t","action":"set","objective":"Finish the shop"}"#));
        assert!(valid_host_command(r#"{"id":"ui-commands","type":"get_commands"}"#));
        assert!(valid_host_command(r#"{"id":"ui-commands-folder","type":"open_commands_folder"}"#));
        assert!(valid_host_command(r#"{"id":"ui-logs-folder","type":"open_logs_folder"}"#));
        // The game plan: one command, one event. A note may be larger than an ordinary command, within its own limit.
        assert!(valid_host_command(r#"{"id":"ui-plan","type":"plan","projectId":"place:1","action":"open"}"#));
        let note = format!(r#"{{"id":"ui-plan-note","type":"plan","projectId":"place:1","action":"note_op","op":"create","note":"Overview","text":"{}"}}"#, "A".repeat(700 * 1024));
        assert!(valid_host_command(&note));
        let oversized_note = format!(r#"{{"id":"ui-plan-big","type":"plan","projectId":"place:1","action":"import","title":"spec.md","split":true,"text":"{}"}}"#, "A".repeat(3 * 1024 * 1024));
        assert!(!valid_host_command(&oversized_note));
        let plan = serde_json::json!({ "type": "plan", "key": "uni:77", "index": { "key": "uni:77", "notes": [], "sources": [], "claims": [], "ticks": [] } });
        assert!(valid_host_event(&plan, &mut ready_session));
        // The one Studio connection, a chat's change of place, and moving a chat to another place.
        let connection = serde_json::json!({ "type": "connection", "connection": { "status": "connected" } });
        assert!(valid_host_event(&connection, &mut ready_session));
        let place_note = serde_json::json!({ "type": "place_note", "threadId": "t", "change": { "kind": "place", "reason": "published" } });
        assert!(valid_host_event(&place_note, &mut ready_session));
        let retired = serde_json::json!({ "type": "studios", "windows": [] });
        assert!(!valid_host_event(&retired, &mut ready_session));
        assert!(valid_host_command(r#"{"id":"ui-move","type":"move_thread","threadId":"t","projectId":"place:2"}"#));
        assert!(valid_host_command(r#"{"id":"ui-search","type":"search_threads","query":"spawn pad","limit":50}"#));
    }

    #[test]
    fn stale_ready_handshake_becomes_visible_protocol_error() {
        let event = serde_json::json!({
            "type": "ready",
            "protocolVersion": HOST_PROTOCOL_VERSION - 1,
            "sessionId": "stale-sidecar"
        });
        let error = protocol_mismatch_error(&event).expect("mismatch should produce an error");
        assert_eq!(error.get("type").and_then(Value::as_str), Some("error"));
        assert!(
            error
                .get("message")
                .and_then(Value::as_str)
                .is_some_and(|message| message.contains("Rebuild the desktop sidecar"))
        );
        assert!(protocol_mismatch_error(&serde_json::json!({ "type": "bootstrap" })).is_none());
    }

    #[test]
    fn startup_commands_queue_only_while_spawning() {
        let state = HostState::new();
        let command = r#"{"id":"ui-boot","type":"get_bootstrap"}"#.to_string();
        assert!(send_or_queue_command(&state, command.clone()).is_err());

        state.spawning.store(true, Ordering::SeqCst);
        assert!(send_or_queue_command(&state, command.clone()).is_ok());
        assert_eq!(state.pending_commands.lock().unwrap().as_slice(), &[command]);
    }
}

fn send_or_queue_command(state: &HostState, line: String) -> Result<(), String> {
    if !valid_host_command(&line) {
        return Err("invalid or oversized host command frame".into());
    }
    let mut guard = state.stdin.lock().unwrap();
    if let Some(stdin) = guard.as_mut() {
        return stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("failed to write to host: {e}"));
    }
    if state.spawning.load(Ordering::SeqCst) {
        let mut pending = state.pending_commands.lock().unwrap();
        if pending.len() >= MAX_PENDING_HOST_COMMANDS {
            return Err("host startup queue is full".into());
        }
        pending.push(line);
        return Ok(());
    }
    Err("host process is not running".into())
}

#[tauri::command]
pub fn host_send(state: State<'_, HostState>, line: String) -> Result<(), String> {
    send_or_queue_command(&state, line)
}

#[tauri::command]
pub fn host_restart(app: AppHandle) -> Result<(), String> {
    // Bounded restart: refuse rapid respawn loops.
    if let Some(instant) = *LAST_SPAWN.lock().unwrap() {
        if instant.elapsed() < Duration::from_millis(500) {
            return Err("host restart requested too soon after the last spawn".into());
        }
    }
    spawn(app);
    Ok(())
}
