//! Public client: persist only the rotating refresh grant. Access tokens stay in memory.
use crate::credentials::{delete_secret, read_secret, write_secret};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};
use url::Url;

const VAULT: &str = "Wright.Roblox.OAuth.v1";
const CALLBACK_PORT: u16 = 48762;
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const DEBUG_URL: &str = "http://localhost:48762/roblox/callback";
const APP_URL: &str = "wright-roblox://oauth/callback";
const REDIRECT: &str = if cfg!(debug_assertions) {
    DEBUG_URL
} else {
    APP_URL
};
const API: &str = "https://apis.roblox.com/oauth/v1";
// Public identifier only. The desktop app authenticates with PKCE, never a client secret.
const DEFAULT_CLIENT_ID: &str = "6638100664010011655";
const SCOPE: &str = concat!(
    "openid profile universe:read universe.analytics:read ",
    "game-pass:read game-pass:write developer-product:read developer-product:write ",
    "asset:read asset:write"
);
const RETRY: &str =
    "Roblox sign-in was not confirmed. Check the app registration and sign in again.";
static CANCEL: AtomicBool = AtomicBool::new(false);
static LOGIN: Mutex<()> = Mutex::new(());
type CachedAccess = Option<(String, String, Instant)>;
static ACCESS: Mutex<CachedAccess> = Mutex::new(None);

#[derive(Serialize, Deserialize)]
struct Grant {
    client: String,
    link: String,
    subject: String,
    name: String,
    refresh: String,
    // Refresh cannot add scopes to an older read-only sign-in.
    #[serde(default)]
    write_access: bool,
}

fn client_id() -> Option<String> {
    let id = option_env!("WRIGHT_ROBLOX_CLIENT_ID")
        .map(str::to_owned)
        .or_else(|| std::env::var("WRIGHT_ROBLOX_CLIENT_ID").ok())
        .unwrap_or_else(|| DEFAULT_CLIENT_ID.to_owned());
    (!id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}
fn grant() -> Option<Grant> {
    let grant: Grant = serde_json::from_str(&read_secret(VAULT).ok()??).ok()?;
    (client_id().as_ref() == Some(&grant.client)).then_some(grant)
}
pub fn status() -> Value {
    let g = grant();
    json!({"configured":client_id().is_some(), "link":g.as_ref().map(|v| &v.link),
        "needsReauth":g.as_ref().is_some_and(|v| !v.write_access), "name":g.map(|v| v.name)})
}
fn nonce() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}
fn http() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| RETRY.into())
}
fn response_json(response: reqwest::Result<Response>) -> Result<Value, String> {
    let response = response.map_err(|_| RETRY)?;
    if !response.status().is_success() {
        return Err(RETRY.into());
    }
    let mut bytes = Vec::new();
    response
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| RETRY)?;
    if bytes.len() > 65536 {
        return Err(RETRY.into());
    }
    serde_json::from_slice(&bytes).map_err(|_| RETRY.into())
}

// Wright also ships as a portable executable, so register the current path on
// an explicit sign-in rather than relying on an installer or requiring admin.
#[cfg(target_os = "windows")]
fn register_callback() -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    let exe = std::env::current_exe().map_err(|_| RETRY)?;
    let command = format!("\"{}\" \"%1\"", exe.to_str().ok_or(RETRY)?);
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    for (suffix, name, value) in [
        (r"\shell\open\command", "", command.as_str()),
        ("", "", "URL:Wright Roblox sign-in"),
        ("", "URL Protocol", ""),
    ] {
        let key = wide(&format!(r"Software\Classes\wright-roblox{suffix}"));
        let value = wide(value);
        let result = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                wide(name).as_ptr(),
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        };
        if result != 0 {
            return Err("Windows could not register the return link for Wright.".into());
        }
    }
    Ok(())
}
#[derive(Debug, PartialEq)]
enum CallbackError {
    Invalid,
    Denied,
}

fn parse_callback(target: &str, state: &str, expected: &str) -> Result<String, CallbackError> {
    if target.len() > 8192
        || target.split_once('?').map(|x| x.0) != Some(expected)
        || target.contains('#')
        || target.chars().any(char::is_control)
    {
        return Err(CallbackError::Invalid);
    }
    let url = Url::parse(target).map_err(|_| CallbackError::Invalid)?;
    let param = |key: &str| {
        let mut pairs = url.query_pairs().filter(|(k, _)| k == key);
        let value = pairs.next()?.1.into_owned();
        (pairs.next().is_none() && !value.is_empty() && !value.chars().any(char::is_control))
            .then_some(value)
    };
    if param("state").as_deref() != Some(state) {
        return Err(CallbackError::Invalid);
    }
    if url.query_pairs().any(|(k, _)| k == "error") {
        return Err(CallbackError::Denied);
    }
    param("code").ok_or(CallbackError::Invalid)
}
fn ipc_port_path() -> std::path::PathBuf {
    std::env::temp_dir().join("wright-roblox-oauth.port")
}

struct IpcPortGuard(std::path::PathBuf);
impl Drop for IpcPortGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn active_ipc_port() -> u16 {
    std::fs::read_to_string(ipc_port_path())
        .ok()
        .and_then(|text| text.trim().parse::<u16>().ok())
        .filter(|&port| port >= 1024)
        .unwrap_or(CALLBACK_PORT)
}

// The second application instance forwards only a registered callback to a pending login.
pub fn forward_callback() {
    let Some(uri) = std::env::args()
        .nth(1)
        .filter(|s| s.starts_with(&format!("{APP_URL}?")))
    else {
        return;
    };
    if uri.len() > 8192 || uri.contains(['\r', '\n']) {
        return;
    }
    let port = active_ipc_port();
    if let Ok(mut socket) = TcpStream::connect((Ipv4Addr::LOCALHOST, port)) {
        let _ = writeln!(socket, "{uri}");
    }
}

fn callback_listeners(port: u16, browser: bool) -> io::Result<Vec<TcpListener>> {
    let mut listeners = vec![TcpListener::bind((Ipv4Addr::LOCALHOST, port))?];
    if browser {
        // Browsers can resolve localhost to ::1 first. Never bind a wildcard address.
        let port = listeners[0].local_addr()?.port();
        match TcpListener::bind((Ipv6Addr::LOCALHOST, port)) {
            Ok(listener) => listeners.push(listener),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::AddrNotAvailable | io::ErrorKind::Unsupported
                ) || e.raw_os_error() == Some(10047) => {} // IPv6 disabled on Windows
            Err(e) => return Err(e),
        }
    }
    for listener in &listeners {
        listener.set_nonblocking(true)?;
    }
    Ok(listeners)
}

fn read_return(socket: &mut TcpStream, browser: bool) -> Option<String> {
    socket.set_nonblocking(false).ok()?;
    socket.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut reader = BufReader::new(socket.take(16 * 1024));
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    if line.len() > 8192 || !line.ends_with('\n') {
        return None;
    }
    if !browser {
        return Some(line.trim_end().to_owned());
    }
    let (path, version) = line.strip_prefix("GET ")?.split_once(' ')?;
    if !matches!(version.trim_end(), "HTTP/1.1" | "HTTP/1.0") {
        return None;
    }
    // Consume the HTTP headers before closing so Windows doesn't reset the
    // connection while the browser is still sending the request.
    let mut header = String::new();
    loop {
        header.clear();
        if reader.read_line(&mut header).ok()? == 0 {
            return None;
        }
        if header == "\r\n" || header == "\n" {
            break;
        }
    }
    Some(format!("http://localhost:{CALLBACK_PORT}{path}"))
}

fn receive(
    listeners: Vec<TcpListener>,
    state: &str,
    expected: &str,
    timeout: Duration,
) -> Result<String, String> {
    let browser = expected == DEBUG_URL;
    let end = Instant::now() + timeout;
    while Instant::now() < end {
        if CANCEL.load(Ordering::SeqCst) {
            return Err("Roblox sign-in cancelled.".into());
        }
        for listener in &listeners {
            let mut socket = match listener.accept() {
                Ok((socket, _)) => socket,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock
                            | io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                Err(_) => {
                    return Err(
                        "The Roblox sign-in listener stopped. Start sign-in again in Wright."
                            .into(),
                    )
                }
            };
            let Some(target) = read_return(&mut socket, browser) else {
                continue;
            };
            let result = parse_callback(&target, state, expected);
            if browser {
                let (status, body) = match &result {
                    Ok(_) => ("200 OK", "Roblox responded. Return to Wright to check your connection."),
                    Err(CallbackError::Denied) => ("200 OK", "Access was not granted. Return to Wright."),
                    Err(CallbackError::Invalid) => ("400 Bad Request", "This tab does not match the current sign-in. Use the newest tab opened by Wright."),
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes());
            }
            match result {
                Ok(code) => return Ok(code),
                Err(CallbackError::Denied) => {
                    return Err(
                        "Roblox did not grant access. You can keep using Studio without linking."
                            .into(),
                    )
                }
                // An old browser tab must not consume the current sign-in.
                Err(CallbackError::Invalid) => continue,
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err("Roblox sign-in expired. Select Sign in with Roblox again and finish in the new tab within 10 minutes.".into())
}
// Roblox compresses paired permissions in the token response: a grant of both
// asset:read and asset:write comes back as the single scope "asset:read,write".
fn granted_scopes(granted: &str) -> impl Iterator<Item = String> + '_ {
    granted.split_whitespace().flat_map(|token| match token.split_once(':') {
        Some((service, actions)) if actions.contains(',') => actions
            .split(',')
            .map(move |action| format!("{service}:{action}"))
            .collect::<Vec<_>>(),
        _ => vec![token.to_owned()],
    })
}
fn exchange(client: &Client, fields: &[(&str, &str)]) -> Result<(String, String, Instant), String> {
    let data = response_json(client.post(format!("{API}/token")).form(fields).send())?;
    // A refresh keeps the original grant. On a new sign-in, a smaller grant
    // must not replace it and silently leave uploads unavailable.
    if fields.contains(&("grant_type", "authorization_code")) {
        if let Some(granted) = data["scope"].as_str() {
            if !SCOPE.split_whitespace().all(|scope| granted_scopes(granted).any(|s| s == scope)) {
                return Err("Roblox did not grant all requested permissions. Check the app's shop and asset permissions and sign in again.".into());
            }
        }
    }
    let token = |key: &str| {
        data[key]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 16384)
            .map(str::to_owned)
            .ok_or(RETRY)
    };
    let ttl = data["expires_in"]
        .as_u64()
        .unwrap_or(900)
        .min(900)
        .saturating_sub(60);
    Ok((
        token("access_token")?,
        token("refresh_token")?,
        Instant::now() + Duration::from_secs(ttl),
    ))
}
fn identity(client: &Client, token: &str) -> Result<(String, String), String> {
    let data = response_json(
        client
            .get(format!("{API}/userinfo"))
            .bearer_auth(token)
            .send(),
    )?;
    let sub = data["sub"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 32 && v.bytes().all(|b| b.is_ascii_digit()))
        .ok_or(RETRY)?;
    let name = data["preferred_username"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 80)
        .ok_or(RETRY)?;
    Ok((sub.to_owned(), name.to_owned()))
}
fn save(g: &Grant) -> Result<(), String> {
    write_secret(VAULT, &serde_json::to_string(g).map_err(|_| RETRY)?)
}
// Only called by the sidecar's private pipe. Concurrent reads share one rotation.
pub fn access(link: &str, stale: Option<&str>) -> Result<String, String> {
    cached_access(&ACCESS, link, stale, grant, |g| {
        let client = http()?;
        let (token, refresh, expiry) = exchange(
            &client,
            &[
                ("client_id", &g.client),
                ("grant_type", "refresh_token"),
                ("refresh_token", &g.refresh),
            ],
        )?;
        g.refresh = refresh;
        if save(g).is_err() {
            delete_secret(VAULT)?;
            return Err(RETRY.into());
        }
        let (subject, _) = identity(&client, &token)?;
        if subject != g.subject {
            delete_secret(VAULT)?;
            return Err(RETRY.into());
        }
        Ok((token, expiry))
    })
}
fn cached_access(
    access: &Mutex<CachedAccess>,
    link: &str,
    stale: Option<&str>,
    load: impl FnOnce() -> Option<Grant>,
    rotate: impl FnOnce(&mut Grant) -> Result<(String, Instant), String>,
) -> Result<String, String> {
    let mut cache = access.lock().map_err(|_| RETRY)?;
    let mut g = load().filter(|g| g.link == link).ok_or(RETRY)?;
    if let Some((key, token, expiry)) = cache.as_ref() {
        let rejected = stale
            .is_some_and(|hash| URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes())) == hash);
        if key == link && *expiry > Instant::now() && !rejected {
            return Ok(token.clone());
        }
    }
    *cache = None;
    let (token, expiry) = rotate(&mut g)?;
    *cache = Some((link.to_string(), token.clone(), expiry));
    Ok(token)
}
fn login() -> Result<(), String> {
    let _login = LOGIN
        .try_lock()
        .map_err(|_| "Roblox sign-in is already in progress.")?;
    CANCEL.store(false, Ordering::SeqCst);
    // Keep the existing grant usable if the new consent dialog is cancelled.
    let previous = grant();
    let client_id = client_id().ok_or("Wright has no registered Roblox client ID.")?;
    // In release mode, the callback arrives via `wright-roblox://` and local IPC only
    // needs an ephemeral loopback port (avoiding Windows 11 Hyper-V/WSL2 reserved ranges).
    let bind_port = if cfg!(debug_assertions) { CALLBACK_PORT } else { 0 };
    let listeners = callback_listeners(bind_port, cfg!(debug_assertions)).map_err(|_| {
        "Wright could not open a local sign-in callback listener. Close other sign-in attempts and try again."
    })?;
    let _port_guard = if !cfg!(debug_assertions) {
        let bound_port = listeners[0].local_addr().map_err(|_| RETRY)?.port();
        let path = ipc_port_path();
        let _ = std::fs::write(&path, bound_port.to_string());
        Some(IpcPortGuard(path))
    } else {
        None
    };
    #[cfg(target_os = "windows")]
    if !cfg!(debug_assertions) {
        register_callback()?;
    }
    let verifier = nonce();
    let state = nonce();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse(&format!("{API}/authorize")).map_err(|_| RETRY)?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", REDIRECT)
        .append_pair("scope", SCOPE)
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    webbrowser::open(url.as_str()).map_err(|_| "Could not open the browser.")?;
    let code = receive(listeners, &state, REDIRECT, CALLBACK_TIMEOUT)?;
    if CANCEL.load(Ordering::SeqCst) {
        return Err("Roblox sign-in cancelled.".into());
    }
    let client = http()?;
    let (token, refresh, expiry) = exchange(
        &client,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", &client_id),
            ("redirect_uri", REDIRECT),
            ("code_verifier", &verifier),
            ("code", &code),
        ],
    )?;
    let (subject, name) = identity(&client, &token)?;
    if previous.is_some_and(|old| old.subject != subject) {
        return Err("Sign in with the linked Roblox account, or disconnect it before switching accounts.".into());
    }
    let mut cache = ACCESS.lock().map_err(|_| RETRY)?;
    if CANCEL.load(Ordering::SeqCst) {
        return Err(RETRY.into());
    }
    let g = Grant {
        client: client_id,
        link: nonce(),
        subject,
        name,
        refresh,
        write_access: true,
    };
    save(&g)?;
    *cache = Some((g.link, token, expiry));
    Ok(())
}
#[tauri::command]
pub async fn roblox_account(app: tauri::AppHandle, action: String) -> Result<Value, String> {
    if action == "cancel" {
        CANCEL.store(true, Ordering::SeqCst);
        return Ok(status());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut revoked = true;
        match action.as_str() {
            "login" => login()?,
            "logout" => {
                CANCEL.store(true, Ordering::SeqCst);
                let old = {
                    let mut cache = ACCESS.lock().map_err(|_| RETRY)?;
                    let old = grant();
                    delete_secret(VAULT)?;
                    if grant().is_some() {
                        return Err("Could not clear the Roblox connection.".to_string());
                    }
                    *cache = None;
                    old
                };
                crate::host::push_roblox_status(&app)?;
                if let Some(g) = old {
                    revoked = http()?
                        .post(format!("{API}/token/revoke"))
                        .form(&[("client_id", g.client), ("token", g.refresh)])
                        .send()
                        .is_ok_and(|r| r.status().is_success());
                }
            }
            _ => return Err("Unknown account action.".into()),
        }
        crate::host::push_roblox_status(&app)?;
        Ok(json!({"revoked":revoked}))
    })
    .await
    .map_err(|_| RETRY)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn old_sign_ins_require_new_consent_for_shop_and_asset_writes() {
        let old: Grant = serde_json::from_value(json!({
            "client":"42", "link":"old", "subject":"7", "name":"Example", "refresh":"stand-in"
        })).unwrap();
        assert!(!old.write_access);
        let scopes: Vec<_> = SCOPE.split_whitespace().collect();
        for scope in ["game-pass:write", "developer-product:write", "asset:read", "asset:write"] {
            assert!(scopes.contains(&scope));
        }
        assert!(!scopes.contains(&"universe:write"));
    }

    #[test]
    fn compressed_grants_cover_the_requested_scopes() {
        // What Roblox really returned on 2026-12-18 for a full grant.
        let granted = "asset:read,write developer-product:read,write game-pass:read,write openid profile universe:read universe.analytics:read";
        assert!(SCOPE
            .split_whitespace()
            .all(|scope| granted_scopes(granted).any(|s| s == scope)));
        for partial in ["asset:read openid", "asset:write,read"] {
            assert!(!SCOPE
                .split_whitespace()
                .all(|scope| granted_scopes(partial).any(|s| s == scope)));
        }
    }

    #[test]
    fn browser_returns_over_both_localhost_addresses_after_a_stale_tab() {
        for ipv6 in [false, true] {
            let listeners = callback_listeners(0, true).unwrap();
            let Some(listener) = listeners.get(usize::from(ipv6)) else {
                continue; // IPv6 disabled
            };
            let address = listener.local_addr().unwrap();
            assert!(address.ip().is_loopback());
            assert_eq!(address.is_ipv6(), ipv6);
            let worker = std::thread::spawn(move || {
                receive(listeners, "current", DEBUG_URL, Duration::from_secs(5))
            });
            let request = |state: &str| {
                let mut socket = TcpStream::connect(address).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                write!(
                    socket,
                    "GET /roblox/callback?code=fixture%2Bcode&state={state} HTTP/1.1\r\n"
                )
                .unwrap();
                // A browser can send the headers in a later packet.
                std::thread::sleep(Duration::from_millis(75));
                write!(
                    socket,
                    "Host: localhost:{}\r\nAccept: */*\r\n\r\n",
                    address.port()
                )
                .unwrap();
                let mut response = String::new();
                socket.read_to_string(&mut response).unwrap();
                assert!(response.contains("Cache-Control: no-store"));
                assert!(!response.contains("fixture"));
                response
            };
            assert!(request("stale").starts_with("HTTP/1.1 400"));
            assert!(request("current").starts_with("HTTP/1.1 200"));
            assert_eq!(worker.join().unwrap().unwrap(), "fixture+code");
        }
    }

    #[test]
    fn forwarded_denial_and_expiry_release_the_listener() {
        let listeners = callback_listeners(0, false).unwrap();
        assert_eq!(listeners.len(), 1);
        let address = listeners[0].local_addr().unwrap();
        let mut socket = TcpStream::connect(address).unwrap();
        writeln!(socket, "{APP_URL}?state=current&error=access_denied").unwrap();
        let result = receive(listeners, "current", APP_URL, Duration::from_secs(2));
        assert!(result.unwrap_err().contains("did not grant"));
        let listeners = callback_listeners(0, true).unwrap();
        let port = listeners[0].local_addr().unwrap().port();
        let result = receive(listeners, "current", DEBUG_URL, Duration::ZERO);
        assert!(result.unwrap_err().contains("expired"));
        assert!(callback_listeners(port, true).is_ok());
    }

    #[test]
    fn concurrent_reads_rotate_once_and_logout_cannot_reuse_access() {
        let rotations = AtomicUsize::new(0);
        let cache = Mutex::new(Some(("same".into(), "expired".into(), Instant::now())));
        let load = || {
            Some(Grant {
                link: "same".into(),
                client: "42".into(),
                subject: "7".into(),
                name: "Example".into(),
                refresh: "stand-in".into(),
                write_access: true,
            })
        };
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    let result = cached_access(&cache, "same", None, load, |_| {
                        rotations.fetch_add(1, Ordering::SeqCst);
                        Ok(("fresh".into(), Instant::now() + Duration::from_secs(60)))
                    });
                    assert_eq!(result.unwrap(), "fresh");
                });
            }
        });
        assert_eq!(rotations.load(Ordering::SeqCst), 1);
        let stale = URL_SAFE_NO_PAD.encode(Sha256::digest(b"fresh"));
        for _ in 0..2 {
            let result = cached_access(&cache, "same", Some(&stale), load, |_| {
                rotations.fetch_add(1, Ordering::SeqCst);
                Ok(("rotated".into(), Instant::now() + Duration::from_secs(60)))
            });
            assert_eq!(result.unwrap(), "rotated");
        }
        assert_eq!(rotations.load(Ordering::SeqCst), 2);
        assert!(cached_access(&cache, "other", None, load, |_| unreachable!()).is_err());
        assert!(cached_access(&cache, "same", None, || None, |_| unreachable!()).is_err());
    }
    #[test]
    fn only_expected_single_callback_is_accepted() {
        for url in [APP_URL, DEBUG_URL] {
            let good = format!("{url}?state=expected&code=abc%2B123");
            assert_eq!(parse_callback(&good, "expected", url).unwrap(), "abc+123");
            assert!(parse_callback(&good, "other", url).is_err());
            for bad in [
                good.replace("callback", "another"),
                format!("{good}&code=extra"),
                format!("{good}&state=expected"),
                format!("{good}#fragment"),
                format!("{good}%0d"),
                format!("{good}{}", "x".repeat(8192)),
                format!("{good}&error=access_denied"),
            ] {
                assert!(parse_callback(&bad, "expected", url).is_err());
            }
        }
    }
}
