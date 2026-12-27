//! Native PKCE sign-in for the ChatGPT subscription provider.
//!
//! The browser handles the user's password and MFA. This module receives only
//! the OAuth authorization code on a loopback callback, exchanges it over TLS,
//! and returns a small session object to the Windows Credential Manager layer.

use base64::{
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
    Engine as _,
};
use rand::RngCore;
use reqwest::blocking::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, TcpStream};
use std::thread::sleep;
use std::time::{Duration, Instant};
use url::Url;

const AUTHORIZATION_URL: &str = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL: &str = "https://auth.openai.com/oauth/token";
const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const SCOPE: &str = "openid profile email offline_access";
// OpenAI registers this exact loopback callback for the Codex OAuth client.
// The authorization server rejects dynamically chosen ports or a different
// host or path with `invalid_authorize_request` before the user can sign in,
// so the redirect must stay the literal `localhost` even though the listener
// binds `127.0.0.1`.
const CALLBACK_PORT: u16 = 1455;
const CALLBACK_PATH: &str = "/auth/callback";
const CALLBACK_REDIRECT_URI: &str = "http://localhost:1455/auth/callback";
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(5 * 60);

fn random_urlsafe(bytes: usize) -> String {
    let mut value = vec![0_u8; bytes];
    rand::thread_rng().fill_bytes(&mut value);
    URL_SAFE_NO_PAD.encode(value)
}

fn callback_page(success: bool) -> &'static str {
    if success {
        "<!doctype html><title>Wright connected</title><meta charset=utf-8><style>body{font:16px system-ui;max-width:560px;margin:15vh auto;padding:24px;background:#111;color:#eee}h1{font-size:24px}</style><h1>Wright is connected to ChatGPT</h1><p>You can close this tab and return to Wright.</p>"
    } else {
        "<!doctype html><title>Wright sign-in failed</title><meta charset=utf-8><style>body{font:16px system-ui;max-width:560px;margin:15vh auto;padding:24px;background:#111;color:#eee}h1{font-size:24px}</style><h1>Wright could not finish sign-in</h1><p>Return to Wright and try again.</p>"
    }
}

fn reply(stream: &mut TcpStream, success: bool) {
    let body = callback_page(success);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(), body
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn read_http_head(stream: &mut TcpStream) -> Result<String, String> {
    // Accepted sockets can inherit the listener's nonblocking mode on Windows.
    // Wait for the browser's HTTP headers instead of racing its first write.
    stream.set_nonblocking(false)
        .map_err(|error| format!("Could not prepare the sign-in callback: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .map_err(|error| format!("Could not prepare the sign-in callback: {error}"))?;
    let mut bytes = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 1024];
    while bytes.len() < 16 * 1024 {
        let count = stream
            .read(&mut chunk)
            .map_err(|error| format!("Could not read the sign-in callback: {error}"))?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..count]);
        if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8(bytes).map_err(|_| "OpenAI returned an invalid sign-in callback.".into())
}

fn reply_not_found(stream: &mut TcpStream) {
    let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn is_browser_asset_probe(path: &str) -> bool {
    path == "/favicon.ico"
        || path == "/robots.txt"
        || path.starts_with("/apple-touch-icon")
}

fn callback_listeners(port: u16) -> Result<Vec<TcpListener>, String> {
    let ipv4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|_| {
        format!(
            "Wright could not open the ChatGPT sign-in callback on port {port}. Close any other Codex sign-in window and try again."
        )
    })?;
    let bound_port = ipv4.local_addr().map(|addr| addr.port()).unwrap_or(port);
    let mut listeners = vec![ipv4];
    // Chrome/Edge on Windows 11 can resolve `localhost` to `::1` first.
    match TcpListener::bind((Ipv6Addr::LOCALHOST, bound_port)) {
        Ok(ipv6) => listeners.push(ipv6),
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::AddrNotAvailable | ErrorKind::Unsupported
            ) || error.raw_os_error() == Some(10047) => {}
        Err(_) => {}
    }
    Ok(listeners)
}

fn callback_code(listeners: Vec<TcpListener>, expected_state: &str) -> Result<String, String> {
    for listener in &listeners {
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("Could not prepare the sign-in callback: {error}"))?;
    }
    let deadline = Instant::now() + CALLBACK_TIMEOUT;
    loop {
        for listener in &listeners {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let request = read_http_head(&mut stream)?;
                    let target = request
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .ok_or("OpenAI sent an invalid sign-in callback.")?;
                    let callback = Url::parse(&format!("http://127.0.0.1{target}"))
                        .map_err(|_| "OpenAI sent an invalid sign-in callback.")?;
                    if is_browser_asset_probe(callback.path()) {
                        reply_not_found(&mut stream);
                        continue;
                    }
                    if callback.path() != CALLBACK_PATH {
                        reply(&mut stream, false);
                        return Err("OpenAI sent an unexpected sign-in callback.".into());
                    }
                    let received_state = callback
                        .query_pairs()
                        .find(|(key, _)| key == "state")
                        .map(|(_, value)| value.into_owned());
                    if received_state.as_deref() != Some(expected_state) {
                        reply(&mut stream, false);
                        return Err("The OpenAI sign-in state did not match. Please try again.".into());
                    }
                    if let Some(error) = callback
                        .query_pairs()
                        .find(|(key, _)| key == "error")
                        .map(|(_, value)| value.into_owned())
                    {
                        reply(&mut stream, false);
                        return Err(if error == "access_denied" {
                            "OpenAI sign-in was cancelled.".into()
                        } else {
                            "OpenAI did not approve the sign-in.".into()
                        });
                    }
                    let code = callback
                        .query_pairs()
                        .find(|(key, _)| key == "code")
                        .map(|(_, value)| value.into_owned())
                        .filter(|value| !value.is_empty())
                        .ok_or("OpenAI did not return an authorization code.")?;
                    reply(&mut stream, true);
                    return Ok(code);
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        ErrorKind::WouldBlock
                            | ErrorKind::ConnectionAborted
                            | ErrorKind::ConnectionReset
                            | ErrorKind::Interrupted
                    ) => {}
                Err(error) => return Err(format!("The sign-in callback failed: {error}")),
            }
        }
        if Instant::now() >= deadline {
            return Err("The OpenAI sign-in timed out. Click sign in to try again.".into());
        }
        sleep(Duration::from_millis(50));
    }
}

fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| URL_SAFE.decode(payload))
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn account_id_from_token(token: &str) -> Option<String> {
    let claims = jwt_claims(token)?;
    let auth = claims
        .get("https://api.openai.com/auth")
        .and_then(Value::as_object);
    auth.and_then(|value| value.get("chatgpt_account_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            claims
                .get("chatgpt_account_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .or_else(|| {
            claims
                .get("organizations")
                .and_then(Value::as_array)
                .and_then(|items| items.first())
                .and_then(Value::as_object)
                .and_then(|item| item.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
}

fn is_fedramp(token: &str) -> bool {
    jwt_claims(token)
        .and_then(|claims| claims.get("https://api.openai.com/auth").cloned())
        .and_then(|auth| auth.get("chatgpt_account_is_fedramp").cloned())
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

fn response_detail(raw: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let object = parsed.as_object()?;
    let nested = object
        .get("error")
        .and_then(Value::as_object)
        .unwrap_or(object);
    nested
        .get("error_description")
        .or_else(|| nested.get("message"))
        .or_else(|| nested.get("detail"))
        .and_then(Value::as_str)
        .map(|value| value.chars().take(240).collect())
}

fn exchange_code(code: &str, verifier: &str, redirect_uri: &str) -> Result<String, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "Could not prepare a secure connection to OpenAI.".to_string())?;
    let response = client
        .post(TOKEN_URL)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("client_id", CLIENT_ID),
            ("code_verifier", verifier),
        ])
        .send()
        .map_err(|_| "Could not reach OpenAI to finish sign-in.".to_string())?;
    let status = response.status();
    let raw = response
        .text()
        .map_err(|_| "OpenAI returned an unreadable sign-in response.".to_string())?;
    if !status.is_success() {
        return Err(match response_detail(&raw) {
            Some(detail) => format!("OpenAI sign-in failed: {detail}"),
            None => format!("OpenAI sign-in failed (HTTP {}).", status.as_u16()),
        });
    }
    let payload: Value = serde_json::from_str(&raw)
        .map_err(|_| "OpenAI returned an invalid sign-in response.".to_string())?;
    session_from_token_response(&payload)
}

fn session_from_token_response(payload: &Value) -> Result<String, String> {
    let access_token = payload
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or("OpenAI did not return an access token.")?;
    let id_token = payload.get("id_token").and_then(Value::as_str);
    let account_id = id_token
        .and_then(account_id_from_token)
        .or_else(|| account_id_from_token(access_token))
        .ok_or("OpenAI did not return a ChatGPT account id.")?;
    let refresh_token = payload.get("refresh_token").and_then(Value::as_str);
    let fedramp = id_token.is_some_and(is_fedramp) || is_fedramp(access_token);
    Ok(serde_json::to_string(&json!({
        "accessToken": access_token,
        "accountId": account_id,
        "refreshToken": refresh_token,
        "idToken": id_token,
        "isFedRamp": fedramp,
    }))
    .map_err(|_| "Could not prepare the local ChatGPT session.".to_string())?)
}

fn authorization_url(state: &str, challenge: &str) -> Result<Url, String> {
    let mut authorization = Url::parse(AUTHORIZATION_URL)
        .map_err(|_| "Wright has an invalid OpenAI sign-in URL.".to_string())?;
    authorization
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", CLIENT_ID)
        .append_pair("redirect_uri", CALLBACK_REDIRECT_URI)
        .append_pair("scope", SCOPE)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("id_token_add_organizations", "true")
        .append_pair("codex_cli_simplified_flow", "true");
    Ok(authorization)
}

pub fn login() -> Result<String, String> {
    let listeners = callback_listeners(CALLBACK_PORT)?;
    let state = random_urlsafe(24);
    let verifier = random_urlsafe(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let authorization = authorization_url(&state, &challenge)?;

    webbrowser::open(authorization.as_str()).map_err(|_| {
        "Wright could not open your default browser for OpenAI sign-in.".to_string()
    })?;
    let code = callback_code(listeners, &state)?;
    exchange_code(&code, &verifier, CALLBACK_REDIRECT_URI)
}

// Only pre-existing direct-plan sessions have dynamic registrations to revoke.
// New sign-ins use the established Codex flow and disconnect locally as before.
pub fn revoke(session: &Value) -> bool {
    if session.get("flow").and_then(Value::as_str) != Some("direct") { return true; }
    let Some(token) = session.get("refreshToken").and_then(Value::as_str) else { return true; };
    let Some(issued) = session.get("clientId").and_then(Value::as_str) else { return false; };
    let Ok(client) = Client::builder().timeout(Duration::from_secs(20)).redirect(reqwest::redirect::Policy::none()).build() else { return false; };
    let Ok(response) = client.get("https://auth.openai.com/.well-known/openid-configuration").send().and_then(|response| response.error_for_status()) else { return false; };
    let Ok(config) = response.json::<Value>() else { return false; };
    let Some(uri) = config.get("revocation_endpoint").and_then(Value::as_str) else { return false; };
    let Ok(endpoint) = Url::parse(uri) else { return false; };
    if endpoint.scheme() != "https" || endpoint.host_str() != Some("auth.openai.com") || !endpoint.username().is_empty() || endpoint.password().is_some() || endpoint.port_or_known_default() != Some(443) { return false; }
    for attempt in 0..3 {
        match client.post(endpoint.clone()).form(&[("token", token), ("token_type_hint", "refresh_token"), ("client_id", issued)]).send() {
            Ok(response) if response.status().as_u16() == 200 => return true,
            Ok(response) if !response.status().is_server_error() => return false,
            _ => {}
        }
        if attempt < 2 { sleep(Duration::from_millis(250 * (1 << attempt))); }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(claims: Value) -> String {
        format!(
            "header.{}.signature",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).expect("claims should serialize"))
        )
    }

    #[test]
    fn account_id_comes_from_the_openai_auth_claim() {
        let value = token(json!({
            "https://api.openai.com/auth": { "chatgpt_account_id": "acct-test" }
        }));
        assert_eq!(account_id_from_token(&value).as_deref(), Some("acct-test"));
    }

    #[test]
    fn account_id_falls_back_to_an_organization() {
        let value = token(json!({ "organizations": [{ "id": "org-test" }] }));
        assert_eq!(account_id_from_token(&value).as_deref(), Some("org-test"));
    }

    #[test]
    fn fedramp_claim_is_preserved() {
        let value = token(json!({
            "https://api.openai.com/auth": { "chatgpt_account_is_fedramp": true }
        }));
        assert!(is_fedramp(&value));
    }

    #[test]
    fn uses_the_registered_openai_callback() {
        assert_eq!(CALLBACK_REDIRECT_URI, "http://localhost:1455/auth/callback");
    }

    #[test]
    fn sign_in_uses_the_working_codex_contract() {
        let url = authorization_url("test-state", "test-challenge").unwrap();
        assert_eq!(url.origin().ascii_serialization(), "https://auth.openai.com");
        assert_eq!(url.path(), "/oauth/authorize");
        let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
        for (key, expected) in [
            ("client_id", CLIENT_ID), ("redirect_uri", CALLBACK_REDIRECT_URI),
            ("scope", SCOPE), ("state", "test-state"),
            ("code_challenge", "test-challenge"), ("code_challenge_method", "S256"),
            ("id_token_add_organizations", "true"), ("codex_cli_simplified_flow", "true"),
        ] { assert_eq!(query.get(key).map(|value| value.as_ref()), Some(expected)); }
        for forbidden in ["ext_agent_host_id", "agent_name_hint", "resource"] {
            assert!(!query.contains_key(forbidden), "{forbidden} belongs to a different OAuth flow");
        }
        assert_eq!(TOKEN_URL, "https://auth.openai.com/oauth/token");
    }

    #[test]
    fn codex_disconnect_needs_no_dynamic_registration() {
        assert!(revoke(&json!({"accessToken":"fixture", "refreshToken":"fixture", "accountId":"account"})));
    }

    #[test]
    fn exchanged_tokens_preserve_the_codex_session_contract() {
        let response = json!({
            "access_token": token(json!({"https://api.openai.com/auth":{"chatgpt_account_id":"account"}})),
            "refresh_token": "fixture-refresh", "id_token": token(json!({"https://api.openai.com/auth":{"chatgpt_account_id":"account"}})),
        });
        let session: Value = serde_json::from_str(&session_from_token_response(&response).unwrap()).unwrap();
        assert_eq!(session["accountId"], "account");
        assert_eq!(session["accessToken"], response["access_token"]);
        assert_eq!(session["refreshToken"], "fixture-refresh");
        assert!(session.get("flow").is_none() && session.get("clientId").is_none());
        assert!(session_from_token_response(&json!({"access_token":"not-an-account-token"})).is_err());
    }

    #[test]
    fn loopback_callback_validates_state_and_decodes_the_code() {
        for (target, valid) in [
            ("/auth/callback?state=expected&code=fixture%2Bcode", true),
            ("/auth/callback?state=wrong&code=fixture", false),
            ("/auth/callback?state=expected&error=access_denied", false),
            ("/wrong-path?state=expected&code=fixture", false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let callback = std::thread::spawn(move || callback_code(vec![listener], "expected"));
            let mut stream = TcpStream::connect(address).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            write!(stream, "GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
            let mut response = String::new();
            if let Err(error) = stream.read_to_string(&mut response) {
                // Windows can reset a loopback socket after the server has
                // sent the complete length-delimited response and closed it.
                assert_eq!(error.kind(), ErrorKind::ConnectionReset);
            }
            assert!(response.starts_with("HTTP/1.1 200 OK") && response.contains("Wright"));
            let result = callback.join().unwrap();
            assert_eq!(result.is_ok(), valid, "{target}");
            if valid { assert_eq!(result.unwrap(), "fixture+code"); }
        }
    }

    #[test]
    fn favicon_probe_does_not_abort_chatgpt_sign_in() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let callback = std::thread::spawn(move || callback_code(vec![listener], "expected"));
        let mut probe = TcpStream::connect(address).unwrap();
        write!(probe, "GET /favicon.ico HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
        let mut probe_resp = String::new();
        let _ = probe.read_to_string(&mut probe_resp);
        assert!(probe_resp.starts_with("HTTP/1.1 404 Not Found"));
        let mut real = TcpStream::connect(address).unwrap();
        write!(real, "GET /auth/callback?state=expected&code=ok-code HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
        let mut real_resp = String::new();
        let _ = real.read_to_string(&mut real_resp);
        assert!(real_resp.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(callback.join().unwrap().unwrap(), "ok-code");
    }
}
