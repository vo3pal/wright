//! Provider profiles and native OS-vault boundary.
//!
//! Profiles (names, endpoints, models) are plain local settings. API keys are
//! API keys and the ChatGPT OAuth session are stored independently in Windows
//! Credential Manager and only injected into the Node sidecar: at process
//! launch, and when the user connects ChatGPT for pictures while it runs.
//! React never receives a raw credential.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::c_void;
use std::fs::{create_dir_all, read_to_string, rename, write};
use std::path::PathBuf;
use std::ptr;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

const STORE_VERSION: u32 = 8;
/// Legacy built-in default models from earlier store versions; cleared on
/// migration when a provider is unconfigured so live catalogs choose the model.
const LEGACY_DEFAULT_MODELS: &[&str] = &[
    "gemini-3.7-flash",
    "claude-sonnet-5",
    "anthropic/claude-sonnet-5",
    "openai/gpt-5.6-luna",
    "gpt-5.6",
    "gpt-5.4-mini",
    "gpt-6.1-sol",
    "gemini-4-hydrogen",
    "glm-5.3",
    "kimi-k3",
    "deepseek-v4-pro",
];
/// Claude Code keeps its own sign-in. Wright stores no credential for this
/// kind, so the endpoint is only a fixed label for the profile.
const CLAUDE_CODE_KIND: &str = "claude-code";
const CLAUDE_CODE_ENDPOINT: &str = "https://claude.ai";
/// The Antigravity CLI keeps the Google sign-in in the system keyring. Wright
/// stores no credential for it either; the endpoint is a fixed label.
const ANTIGRAVITY_KIND: &str = "antigravity";
const ANTIGRAVITY_ENDPOINT: &str = "https://antigravity.google";
const LEGACY_OPENROUTER_TARGET: &str = "Wright.OpenRouter.ApiKey";
const CHATGPT_MANIFEST_TARGET: &str = "Wright.Provider.chatgpt.OAuth.Manifest";
const CHATGPT_CHUNK_TARGET_PREFIX: &str = "Wright.Provider.chatgpt.OAuth.Chunk";
const CHATGPT_CHUNK_BYTES: usize = 2048;
const CHATGPT_MAX_CHUNKS: usize = 64;
static CHATGPT_STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProfile {
    pub id: String,
    pub name: String,
    /// OpenAI SDK request surface. `anthropic` is Claude's documented
    /// OpenAI-compat endpoint; `compatible` is a user-supplied endpoint.
    pub kind: String,
    pub base_url: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_style: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub id: Option<String>,
    pub kind: String,
    pub base_url: String,
    pub model: String,
    /// Present only when the user is explicitly replacing a key. Empty clears it.
    pub api_key: Option<String>,
    pub name: Option<String>,
    pub api_style: Option<String>,
    #[serde(default)]
    pub reasoning_efforts: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSummary {
    #[serde(flatten)]
    pub profile: ProviderProfile,
    pub configured: bool,
    pub active: bool,
    pub account_email: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderState {
    pub active_id: Option<String>,
    pub providers: Vec<ProviderSummary>,
    pub message: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderStore {
    version: u32,
    active_id: Option<String>,
    providers: Vec<ProviderProfile>,
}

impl ProviderStore {
    fn default_store() -> Self {
        Self {
            version: STORE_VERSION,
            active_id: Some("openrouter".into()),
            providers: vec![
                profile("gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta", ""),
                profile("anthropic", "Anthropic", "https://api.anthropic.com/v1", ""),
                profile("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", ""),
                profile("openai", "OpenAI", "https://api.openai.com/v1", ""),
                profile("chatgpt", "Codex", "https://chatgpt.com/backend-api/codex", ""),
                profile(CLAUDE_CODE_KIND, "Claude Code", CLAUDE_CODE_ENDPOINT, "default"),
                profile(ANTIGRAVITY_KIND, "Antigravity", ANTIGRAVITY_ENDPOINT, ""),
                profile("zai", "Z.AI", "https://api.z.ai/api/paas/v4", ""),
                profile("kimi", "Kimi", "https://api.moonshot.ai/v1", ""),
                profile("deepseek", "DeepSeek", "https://api.deepseek.com", ""),
            ],
        }
    }
}

fn profile(id: &str, name: &str, base_url: &str, model: &str) -> ProviderProfile {
    ProviderProfile {
        id: id.into(),
        name: name.into(),
        kind: id.into(),
        base_url: base_url.into(),
        model: model.into(),
        api_style: None,
        reasoning_efforts: vec![],
    }
}

fn providers_path() -> PathBuf {
    let root = std::env::var("APPDATA")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("HOME").map(|home| PathBuf::from(home).join(".config")))
        .unwrap_or_else(|_| PathBuf::from("."));
    root.join("wright").join("providers.json")
}

fn provider_kind(profile: &ProviderProfile) -> Option<&'static str> {
    match profile.kind.as_str() {
        "gemini" => Some("gemini"),
        "anthropic" => Some("anthropic"),
        "openrouter" => Some("openrouter"),
        "openai" => Some("openai"),
        "chatgpt" => Some("chatgpt"),
        "zai" => Some("zai"),
        "kimi" => Some("kimi"),
        "deepseek" => Some("deepseek"),
        "compatible" => Some("compatible"),
        "claude-code" => Some(CLAUDE_CODE_KIND),
        "antigravity" => Some(ANTIGRAVITY_KIND),
        _ if profile.base_url.contains("generativelanguage.googleapis.com") => Some("gemini"),
        _ if profile.base_url.contains("api.anthropic.com") => Some("anthropic"),
        _ if profile.base_url.contains("openrouter.ai") => Some("openrouter"),
        _ if profile.base_url.contains("api.openai.com") => Some("openai"),
        _ if profile.base_url.contains("chatgpt.com/backend-api/codex") => Some("chatgpt"),
        _ if profile.base_url.contains("api.z.ai") || profile.base_url.contains("open.bigmodel.cn") => Some("zai"),
        _ if profile.base_url.contains("moonshot.ai") || profile.base_url.contains("moonshot.cn") => Some("kimi"),
        _ if profile.base_url.contains("api.deepseek.com") => Some("deepseek"),
        _ => None,
    }
}

fn valid_endpoint(kind: &str, value: &str) -> bool {
    if kind == "compatible" {
        let Ok(endpoint) = url::Url::parse(value) else { return false };
        let loopback = endpoint.host_str() == Some("localhost") || endpoint.host().is_some_and(|host| match host {
            url::Host::Ipv4(address) => address.is_loopback(), url::Host::Ipv6(address) => address.is_loopback(), _ => false,
        });
        return endpoint.host().is_some() && endpoint.username().is_empty() && endpoint.password().is_none()
            && endpoint.query().is_none() && endpoint.fragment().is_none()
            && (endpoint.scheme() == "https" || (endpoint.scheme() == "http" && loopback));
    }
    match kind {
        "gemini" => value == "https://generativelanguage.googleapis.com/v1beta",
        "anthropic" => value == "https://api.anthropic.com/v1",
        "openrouter" => value == "https://openrouter.ai/api/v1",
        "openai" => value == "https://api.openai.com/v1",
        "chatgpt" => matches!(value, "https://chatgpt.com/backend-api/codex" | "https://api.openai.com/v1"),
        "zai" => matches!(value, "https://api.z.ai/api/paas/v4" | "https://open.bigmodel.cn/api/paas/v4"),
        "kimi" => matches!(value, "https://api.moonshot.ai/v1" | "https://api.moonshot.cn/v1"),
        "deepseek" => value == "https://api.deepseek.com",
        "claude-code" => value == CLAUDE_CODE_ENDPOINT,
        "antigravity" => value == ANTIGRAVITY_ENDPOINT,
        _ => false,
    }
}

fn migrate_store(legacy: ProviderStore) -> ProviderStore {
    let mut migrated = ProviderStore::default_store();
    let active_kind = legacy
        .active_id
        .as_deref()
        .and_then(|id| legacy.providers.iter().find(|profile| profile.id == id))
        .and_then(|profile| if profile.kind == "compatible" { Some(profile.id.as_str()) } else { provider_kind(profile) })
        .map(str::to_owned);

    for saved in legacy.providers {
        if saved.kind == "compatible" && valid_id(&saved.id) && valid_endpoint("compatible", &saved.base_url) {
            migrated.providers.push(saved);
            continue;
        }
        let Some(kind) = provider_kind(&saved) else { continue };
        let Some(target) = migrated.providers.iter_mut().find(|profile| profile.kind == kind) else { continue };
        let trimmed_model = saved.model.trim();
        let is_legacy_default = legacy.version < 8 && LEGACY_DEFAULT_MODELS.contains(&trimmed_model);
        if !trimmed_model.is_empty() && trimmed_model.len() <= 256 && !is_legacy_default {
            target.model = trimmed_model.to_owned();
        }
        let endpoint = saved.base_url.trim().trim_end_matches('/');
        if valid_endpoint(kind, endpoint) {
            target.base_url = endpoint.to_owned();
        }
        if saved.id != target.id {
            if let Ok(Some(secret)) = provider_secret(&saved.id) {
                if provider_secret(&target.id).ok().flatten().is_none() {
                    let _ = write_secret(&vault_target(&target.id), &secret);
                }
            }
        }
    }
    if let Some(kind) = active_kind {
        migrated.active_id = Some(kind);
    }
    migrated
}

fn load_store() -> ProviderStore {
    let path = providers_path();
    let Ok(raw) = read_to_string(path) else {
        return ProviderStore::default_store();
    };
    let Ok(store) = serde_json::from_str::<ProviderStore>(&raw) else {
        return ProviderStore::default_store();
    };
    if store.version == STORE_VERSION
        && store.providers.len() >= 10
        && store.active_id.as_deref().is_some_and(|active| {
            store.providers.iter().any(|profile| profile.id == active)
        })
        && store.providers.iter().all(|profile| {
            valid_id(&profile.id) && (profile.id == profile.kind || profile.kind == "compatible") && valid_endpoint(&profile.kind, &profile.base_url)
        })
    {
        return store;
    }
    let migrated = migrate_store(store);
    let _ = save_store(&migrated);
    migrated
}

fn save_store(store: &ProviderStore) -> Result<(), String> {
    let path = providers_path();
    let parent = path.parent().ok_or("Couldn't resolve Wright's data folder.")?;
    create_dir_all(parent).map_err(|error| format!("Couldn't create Wright's data folder: {error}"))?;
    let temporary = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(store)
        .map_err(|_| "Couldn't prepare provider settings for storage.".to_string())?;
    write(&temporary, data).map_err(|error| format!("Couldn't save provider settings: {error}"))?;
    rename(&temporary, &path).map_err(|error| format!("Couldn't finalize provider settings: {error}"))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_')
}

fn valid_kind(value: &str) -> bool {
    matches!(value, "gemini" | "anthropic" | "openrouter" | "openai" | "chatgpt" | "zai" | "kimi" | "deepseek" | "compatible" | "claude-code" | "antigravity")
}

fn normalize_profile(input: ProviderInput, existing: Option<&ProviderProfile>) -> Result<ProviderProfile, String> {
    let kind = input.kind.trim().to_lowercase();
    let id = input.id.unwrap_or_else(|| format!("compatible-{:016x}", rand::random::<u64>()));
    let base_url = input.base_url.trim().trim_end_matches('/').to_owned();
    let model = input.model.trim().to_owned();
    if !valid_id(&id) || !valid_kind(&kind) || existing.is_some_and(|previous| previous.id != id || previous.kind != kind) || (existing.is_none() && kind != "compatible") {
        return Err("Provider identifiers cannot be changed.".into());
    }
    if !valid_endpoint(&kind, &base_url) {
        return Err("Use the provider's official endpoint, or HTTPS / loopback HTTP for a compatible endpoint.".into());
    }
    if (kind == "compatible" && model.is_empty()) || model.len() > 256 || model.chars().any(char::is_whitespace) {
        return Err("Enter a valid provider model ID.".into());
    }
    if input.api_style.as_deref().is_some_and(|style| !matches!(style, "chat" | "responses")) { return Err("Choose Chat Completions or Responses.".into()); }
    if input.reasoning_efforts.iter().any(|effort| !matches!(effort.as_str(), "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra")) { return Err("Unsupported reasoning effort.".into()); }
    let name = input.name.unwrap_or_else(|| existing.map(|profile| profile.name.clone()).unwrap_or_else(|| "OpenAI compatible".into()));
    if name.trim().is_empty() || name.len() > 80 { return Err("Give this connection a name of up to 80 characters.".into()); }
    Ok(ProviderProfile {
        id,
        name: name.trim().to_owned(),
        kind,
        base_url,
        model,
        api_style: input.api_style,
        reasoning_efforts: input.reasoning_efforts,
    })
}

fn vault_target(id: &str) -> String {
    format!("Wright.Provider.{id}.ApiKey")
}

#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

#[repr(C)]
struct CredentialW {
    flags: u32,
    credential_type: u32,
    target_name: *mut u16,
    comment: *mut u16,
    last_written: FileTime,
    credential_blob_size: u32,
    credential_blob: *mut u8,
    persist: u32,
    attribute_count: u32,
    attributes: *mut c_void,
    target_alias: *mut u16,
    user_name: *mut u16,
}

const CRED_TYPE_GENERIC: u32 = 1;
const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;
const CRED_MAX_CREDENTIAL_BLOB_SIZE: usize = 5 * 512;

#[link(name = "advapi32")]
extern "system" {
    fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
    fn CredReadW(target: *const u16, credential_type: u32, flags: u32, out: *mut *mut CredentialW) -> i32;
    fn CredDeleteW(target: *const u16, credential_type: u32, flags: u32) -> i32;
    fn CredFree(buffer: *mut c_void);
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_secret_bytes(target_name: &str) -> Result<Option<Vec<u8>>, String> {
    let target = wide(target_name);
    let mut credential = ptr::null_mut();
    if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) } == 0 {
        return Ok(None);
    }
    let bytes = unsafe {
        let bytes = std::slice::from_raw_parts(
            (*credential).credential_blob,
            (*credential).credential_blob_size as usize,
        );
        bytes.to_vec()
    };
    unsafe { CredFree(credential.cast()) };
    Ok(Some(bytes))
}

pub(crate) fn read_secret(target_name: &str) -> Result<Option<String>, String> {
    let Some(bytes) = read_secret_bytes(target_name)? else {
        return Ok(None);
    };
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "A saved credential is not valid UTF-8.".to_string())
}

fn write_secret_bytes(target_name: &str, value: &[u8]) -> Result<(), String> {
    if value.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE {
        return Err("The credential is too large for Windows Credential Manager.".into());
    }
    let mut target = wide(target_name);
    let credential = CredentialW {
        flags: 0,
        credential_type: CRED_TYPE_GENERIC,
        target_name: target.as_mut_ptr(),
        comment: ptr::null_mut(),
        last_written: FileTime { low: 0, high: 0 },
        credential_blob_size: value.len() as u32,
        credential_blob: value.as_ptr().cast_mut(),
        persist: CRED_PERSIST_LOCAL_MACHINE,
        attribute_count: 0,
        attributes: ptr::null_mut(),
        target_alias: ptr::null_mut(),
        user_name: ptr::null_mut(),
    };
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err("Windows Credential Manager could not save this credential.".into());
    }
    Ok(())
}

pub(crate) fn write_secret(target_name: &str, key: &str) -> Result<(), String> {
    write_secret_bytes(target_name, key.as_bytes())
}

pub(crate) fn delete_secret(target_name: &str) -> Result<(), String> {
    let target = wide(target_name);
    // A missing item is already the desired state. Windows provides no useful
    // distinction here without leaking system error details into the UI.
    let _ = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
    Ok(())
}

fn chatgpt_chunk_target(index: usize) -> String {
    format!("{CHATGPT_CHUNK_TARGET_PREFIX}.{index}")
}

fn delete_chatgpt_session() -> Result<(), String> {
    let _guard = CHATGPT_STORE_LOCK.lock().map_err(|_| "Credential store lock failed.")?;
    delete_chatgpt_session_unlocked()
}
fn delete_chatgpt_session_unlocked() -> Result<(), String> {
    if let Some(manifest) = read_secret(CHATGPT_MANIFEST_TARGET)? {
        if let Some((generation, count)) = parse_v2_manifest(&manifest) {
            for index in 0..count { delete_secret(&generation_chunk_target(generation, index))?; }
        }
    }
    // Remove the old single-blob form as well as every chunk from the current
    // form. Deleting an absent Credential Manager item is intentionally safe.
    delete_secret(&vault_target("chatgpt"))?;
    delete_secret(CHATGPT_MANIFEST_TARGET)?;
    for index in 0..CHATGPT_MAX_CHUNKS {
        delete_secret(&chatgpt_chunk_target(index))?;
    }
    Ok(())
}

fn read_chatgpt_session() -> Result<Option<String>, String> {
    let _guard = CHATGPT_STORE_LOCK.lock().map_err(|_| "Credential store lock failed.")?;
    read_chatgpt_session_unlocked()
}
fn read_chatgpt_session_unlocked() -> Result<Option<String>, String> {
    let Some(manifest) = read_secret(CHATGPT_MANIFEST_TARGET)? else {
        return read_secret(&vault_target("chatgpt"));
    };
    if let Some((generation, count)) = parse_v2_manifest(&manifest) {
        let mut bytes = Vec::new();
        for index in 0..count { bytes.extend_from_slice(&read_secret_bytes(&generation_chunk_target(generation, index))?.ok_or("Incomplete saved ChatGPT session.")?); }
        return String::from_utf8(bytes).map(Some).map_err(|_| "Invalid saved ChatGPT session.".into());
    }
    let count = manifest
        .strip_prefix("v1:")
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| *value > 0 && *value <= CHATGPT_MAX_CHUNKS)
        .ok_or("The saved ChatGPT session is invalid. Sign in again.")?;
    let mut bytes = Vec::new();
    for index in 0..count {
        let chunk = read_secret_bytes(&chatgpt_chunk_target(index))?
            .ok_or("The saved ChatGPT session is incomplete. Sign in again.")?;
        if chunk.len() > CHATGPT_CHUNK_BYTES {
            return Err("The saved ChatGPT session is invalid. Sign in again.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "The saved ChatGPT session is invalid. Sign in again.".to_string())
}

fn write_chatgpt_session(session: &str) -> Result<(), String> {
    let _guard = CHATGPT_STORE_LOCK.lock().map_err(|_| "Credential store lock failed.")?;
    write_chatgpt_session_unlocked(session)
}
fn write_chatgpt_session_unlocked(session: &str) -> Result<(), String> {
    let chunks: Vec<&[u8]> = session.as_bytes().chunks(CHATGPT_CHUNK_BYTES).collect();
    if chunks.is_empty() || chunks.len() > CHATGPT_MAX_CHUNKS {
        return Err("The ChatGPT session is too large to store locally.".into());
    }

    // Commit a new generation atomically via the manifest. Storage failures
    // leave the previous complete session readable rather than deleting it.
    let previous = read_secret(CHATGPT_MANIFEST_TARGET)?;
    let generation = format!("{:032x}", rand::random::<u128>());
    for (index, chunk) in chunks.iter().enumerate() {
        if let Err(error) = write_secret_bytes(&generation_chunk_target(&generation, index), chunk) {
            for staged in 0..index { let _ = delete_secret(&generation_chunk_target(&generation, staged)); }
            return Err(error);
        }
    }
    if let Err(error) = write_secret(CHATGPT_MANIFEST_TARGET, &format!("v2:{generation}:{}", chunks.len())) {
        for staged in 0..chunks.len() { let _ = delete_secret(&generation_chunk_target(&generation, staged)); }
        return Err(error);
    }
    let _ = delete_secret(&vault_target("chatgpt"));
    if let Some((old, count)) = previous.as_deref().and_then(parse_v2_manifest) {
        for index in 0..count { let _ = delete_secret(&generation_chunk_target(old, index)); }
    } else {
        for index in 0..CHATGPT_MAX_CHUNKS { let _ = delete_secret(&chatgpt_chunk_target(index)); }
    }
    Ok(())
}

fn generation_chunk_target(generation: &str, index: usize) -> String { format!("{CHATGPT_CHUNK_TARGET_PREFIX}.{generation}.{index}") }
fn parse_v2_manifest(manifest: &str) -> Option<(&str, usize)> {
    let mut fields = manifest.strip_prefix("v2:")?.split(':');
    let generation = fields.next()?;
    let count = fields.next()?.parse::<usize>().ok()?;
    if fields.next().is_some() || generation.len() != 32 || !generation.bytes().all(|byte| byte.is_ascii_hexdigit()) || count == 0 || count > CHATGPT_MAX_CHUNKS { return None; }
    Some((generation, count))
}

/// Private sidecar→vault boundary. Never serialize these values to the webview.
pub fn persist_refreshed_chatgpt_session(session: &Value, previous_access_token: Option<&str>) -> Result<(), String> {
    let _guard = CHATGPT_STORE_LOCK.lock().map_err(|_| "Credential store lock failed.")?;
    let current = read_chatgpt_session_unlocked()?.ok_or("No saved ChatGPT account.")?;
    let old: Value = serde_json::from_str(&current).map_err(|_| "Invalid saved session.")?;
    validate_refreshed_session(&old, session, previous_access_token)?;
    let raw = serde_json::to_string(session).map_err(|_| "Invalid renewed session.")?;
    write_chatgpt_session_unlocked(&raw)
}

fn validate_refreshed_session(old: &Value, session: &Value, previous_access_token: Option<&str>) -> Result<(), String> {
    if session.get("accountId").and_then(Value::as_str).is_none()
        || session.get("accountId") != old.get("accountId")
        || session.get("clientId") != old.get("clientId")
        || !session.get("accessToken").and_then(Value::as_str).is_some_and(|token| !token.is_empty()) {
        return Err("Renewed session does not match the saved account.".into());
    }
    let saved_token = old.get("accessToken").and_then(Value::as_str);
    let renewed_token = session.get("accessToken").and_then(Value::as_str);
    // An ACK may be lost after a successful commit. Retrying that same rotation
    // is safe; a stale rotation must never overwrite a newer sign-in.
    if saved_token != renewed_token && (previous_access_token.is_none() || saved_token != previous_access_token) {
        return Err("The saved ChatGPT session changed during refresh.".into());
    }
    Ok(())
}

fn provider_secret(id: &str) -> Result<Option<String>, String> {
    if id == "chatgpt" {
        return read_chatgpt_session();
    }
    if let Some(key) = read_secret(&vault_target(id))? {
        return Ok(Some(key));
    }
    // Preserve the OpenRouter key written by the first API-only build.
    if id == "openrouter" {
        return read_secret(LEGACY_OPENROUTER_TARGET);
    }
    Ok(None)
}

/// A subscription that runs through a program on this computer, which holds the sign-in.
fn is_cli_kind(kind: &str) -> bool {
    kind == CLAUDE_CODE_KIND || kind == ANTIGRAVITY_KIND
}

fn is_configured(profile: &ProviderProfile) -> bool {
    if profile.kind == "compatible" { return valid_endpoint("compatible", &profile.base_url) && !profile.model.is_empty(); }
    // The program holds the sign-in. The host reports whether it is installed
    // and signed in; a run without a sign-in fails there with a clear message.
    if is_cli_kind(&profile.kind) { return true; }
    provider_secret(&profile.id)
        .ok()
        .flatten()
        .is_some_and(|secret| {
            if profile.kind == "chatgpt" {
                return usable_chatgpt_session(&secret);
            }
            !secret.trim().is_empty()
        })
}

/// A saved ChatGPT sign-in that names an account and carries a token.
fn usable_chatgpt_session(raw: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(raw) else { return false };
    value.get("accessToken").and_then(Value::as_str).is_some_and(|value| !value.is_empty())
        && value.get("accountId").and_then(Value::as_str).is_some_and(|value| !value.is_empty())
}

/// The saved ChatGPT sign-in for a host whose chats run on another provider,
/// where it makes pictures and nothing else. None when nothing usable is
/// saved. Private sidecar boundary: never serialize this to the webview.
pub fn chatgpt_session_for_images() -> Option<String> {
    read_chatgpt_session().ok().flatten().filter(|raw| usable_chatgpt_session(raw))
}

fn state_from(store: &ProviderStore, message: Option<String>) -> ProviderState {
    ProviderState {
        active_id: store.active_id.clone(),
        providers: store
            .providers
            .iter()
            .cloned()
            .map(|profile| ProviderSummary {
                configured: is_configured(&profile),
                active: store.active_id.as_deref() == Some(profile.id.as_str()),
                account_email: if profile.kind == "chatgpt" { provider_secret("chatgpt").ok().flatten().and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).and_then(|value| value.get("email").and_then(Value::as_str).map(str::to_owned)) } else { None },
                profile,
            })
            .collect(),
        message,
    }
}

fn emit_state(app: &AppHandle, state: ProviderState) {
    let _ = app.emit("provider-state", state);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarProviderConfig {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub model: String,
    pub api_style: Option<String>,
    pub reasoning_efforts: Vec<String>,
}

pub struct SidecarProvider {
    pub config: SidecarProviderConfig,
    pub api_key: Option<String>,
}

pub fn active_sidecar_provider() -> Option<SidecarProvider> {
    let store = load_store();
    let profile = store
        .active_id
        .as_deref()
        .and_then(|id| store.providers.iter().find(|provider| provider.id == id))?
        .clone();
    let api_key = provider_secret(&profile.id)
        .ok()
        .flatten();
    Some(SidecarProvider {
        config: SidecarProviderConfig {
            id: profile.id,
            name: profile.name,
            kind: profile.kind,
            base_url: profile.base_url,
            model: profile.model,
            api_style: profile.api_style,
            reasoning_efforts: profile.reasoning_efforts,
        },
        api_key,
    })
}

// ── Integration secrets ─────────────────────────────────────────────────────
//
// Keys for optional integrations (image generation, MCP servers).
// Values live in Windows Credential Manager under `Wright.Integration.<name>`;
// a small index file lists the names so they can be handed to the host. The
// webview can set or clear a secret and learn which names exist, never a value.

const INTEGRATION_TARGET_PREFIX: &str = "Wright.Integration.";
// Keep old entries removable in Saved keys, but never send or save one again.
const RETIRED_CLOUD_KEY: &str = "opencloud.api_key";
const MAX_INTEGRATION_SECRET_BYTES: usize = 2048;
const MAX_INTEGRATION_SECRETS: usize = 128;
static INTEGRATION_INDEX_LOCK: Mutex<()> = Mutex::new(());

fn valid_secret_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 80
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'.' | b'-'))
}

fn integration_target(name: &str) -> String {
    format!("{INTEGRATION_TARGET_PREFIX}{name}")
}

fn integration_index_path() -> PathBuf {
    providers_path().with_file_name("integration-secrets.json")
}

fn load_integration_index() -> Vec<String> {
    read_to_string(integration_index_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|name| valid_secret_name(name))
        .take(MAX_INTEGRATION_SECRETS)
        .collect()
}

fn save_integration_index(names: &[String]) -> Result<(), String> {
    let path = integration_index_path();
    let parent = path.parent().ok_or("Couldn't resolve Wright's data folder.")?;
    create_dir_all(parent).map_err(|error| format!("Couldn't create Wright's data folder: {error}"))?;
    let temporary = path.with_extension("json.tmp");
    let data = serde_json::to_vec(names).map_err(|_| "Couldn't prepare the secret index for storage.".to_string())?;
    write(&temporary, data).map_err(|error| format!("Couldn't save the secret index: {error}"))?;
    rename(&temporary, &path).map_err(|error| format!("Couldn't finalize the secret index: {error}"))
}

/// Every stored integration secret, for the host process only.
pub fn integration_secrets() -> serde_json::Map<String, Value> {
    let _guard = INTEGRATION_INDEX_LOCK.lock().unwrap();
    let mut secrets = serde_json::Map::new();
    for name in load_integration_index() {
        if name == RETIRED_CLOUD_KEY {
            continue;
        }
        if let Ok(Some(value)) = read_secret(&integration_target(&name)) {
            if !value.is_empty() {
                secrets.insert(name, Value::String(value));
            }
        }
    }
    secrets
}

fn stored_secret_names() -> Vec<String> {
    let mut names: Vec<String> = load_integration_index()
        .into_iter()
        .filter(|name| name == RETIRED_CLOUD_KEY || read_secret(&integration_target(name)).ok().flatten().is_some_and(|value| !value.is_empty()))
        .collect();
    names.sort();
    names
}

/// Names of the integration secrets that are set. Never their values.
#[tauri::command]
pub fn secret_status() -> Vec<String> {
    let _guard = INTEGRATION_INDEX_LOCK.lock().unwrap();
    stored_secret_names()
}

#[tauri::command]
pub fn secret_set(app: AppHandle, name: String, value: String) -> Result<Vec<String>, String> {
    if !valid_secret_name(&name) || name == RETIRED_CLOUD_KEY {
        return Err("That secret name is not valid.".into());
    }
    let value = value.trim();
    if value.is_empty() || value.len() > MAX_INTEGRATION_SECRET_BYTES {
        return Err("Enter a key of at most 2,048 characters.".into());
    }
    let names = {
        let _guard = INTEGRATION_INDEX_LOCK.lock().unwrap();
        let mut index = load_integration_index();
        if !index.contains(&name) {
            if index.len() >= MAX_INTEGRATION_SECRETS {
                return Err("Too many saved keys. Remove one you no longer use.".into());
            }
            index.push(name.clone());
        }
        // Index first: a value without an index entry could never be removed.
        save_integration_index(&index)?;
        write_secret(&integration_target(&name), value)?;
        stored_secret_names()
    };
    crate::host::push_integration_secrets(&app)?;
    Ok(names)
}

#[tauri::command]
pub fn secret_clear(app: AppHandle, name: String) -> Result<Vec<String>, String> {
    if !valid_secret_name(&name) {
        return Err("That secret name is not valid.".into());
    }
    let names = {
        let _guard = INTEGRATION_INDEX_LOCK.lock().unwrap();
        delete_secret(&integration_target(&name))?;
        let index: Vec<String> = load_integration_index().into_iter().filter(|saved| saved != &name).collect();
        save_integration_index(&index)?;
        stored_secret_names()
    };
    crate::host::push_integration_secrets(&app)?;
    Ok(names)
}

#[tauri::command]
pub fn providers_list() -> ProviderState {
    state_from(&load_store(), None)
}

#[tauri::command]
pub fn providers_save(app: AppHandle, provider: ProviderInput) -> Result<ProviderState, String> {
    let mut store = load_store();
    let existing_index = provider
        .id
        .as_deref()
        .and_then(|id| store.providers.iter().position(|saved| saved.id == id));
    let profile = normalize_profile(provider.clone(), existing_index.map(|index| &store.providers[index]))?;
    if profile.kind == "chatgpt" && provider.api_key.as_deref().is_some_and(|value| !value.trim().is_empty()) {
        return Err("Use Sign in with ChatGPT to connect this provider.".into());
    }
    if profile.kind == CLAUDE_CODE_KIND && provider.api_key.as_deref().is_some_and(|value| !value.trim().is_empty()) {
        return Err("Claude signs in through Claude Code. Wright does not take a key for it.".into());
    }
    if profile.kind == ANTIGRAVITY_KIND && provider.api_key.as_deref().is_some_and(|value| !value.trim().is_empty()) {
        return Err("Gemini signs in through the Antigravity CLI. Wright does not take a key for it; use the Google Gemini provider for an API key.".into());
    }
    if profile.kind != "chatgpt" && !is_cli_kind(&profile.kind) {
      if let Some(api_key) = provider.api_key.as_deref() {
        let key = api_key.trim();
        if key.is_empty() {
            delete_secret(&vault_target(&profile.id))?;
        } else if (key.len() < 8 && profile.kind != "compatible") || key.len() > 1024 {
            return Err("Enter a valid API key, or leave the key field unchanged.".into());
        } else {
            write_secret(&vault_target(&profile.id), key)?;
        }
      }
    }
    if profile.kind != "chatgpt" && !is_configured(&profile) {
        return Err("Add an API key before connecting this provider.".into());
    }
    if let Some(index) = existing_index {
        store.providers[index] = profile.clone();
    } else {
        store.providers.push(profile.clone());
    }
    store.active_id = Some(profile.id);
    save_store(&store)?;
    let state = state_from(&store, None);
    emit_state(&app, state.clone());
    crate::host::spawn(app);
    Ok(state)
}

#[tauri::command]
pub fn providers_select(app: AppHandle, id: String) -> Result<ProviderState, String> {
    let mut store = load_store();
    let provider = store
        .providers
        .iter()
        .find(|provider| provider.id == id)
        .ok_or("That provider no longer exists.")?;
    if !is_configured(provider) {
        return Err(if provider.kind == "chatgpt" {
            "Sign in with ChatGPT before selecting this provider.".into()
        } else {
            "Add an API key before connecting this provider.".into()
        });
    }
    store.active_id = Some(id);
    save_store(&store)?;
    let state = state_from(&store, None);
    emit_state(&app, state.clone());
    crate::host::spawn(app);
    Ok(state)
}

#[tauri::command]
pub fn providers_clear_key(app: AppHandle, id: String) -> Result<ProviderState, String> {
    let store = load_store();
    if !store.providers.iter().any(|provider| provider.id == id) {
        return Err("That provider no longer exists.".into());
    }
    if id == "chatgpt" {
        delete_chatgpt_session()?;
    } else if !is_cli_kind(&id) {
        delete_secret(&vault_target(&id))?;
    }
    if id == "openrouter" {
        delete_secret(LEGACY_OPENROUTER_TARGET)?;
    }
    let state = state_from(&store, None);
    emit_state(&app, state.clone());
    crate::host::spawn(app);
    Ok(state)
}

#[tauri::command]
pub async fn providers_chatgpt_login(app: AppHandle) -> Result<ProviderState, String> {
    tauri::async_runtime::spawn_blocking(move || chatgpt_sign_in(app, true)).await.map_err(|_| "ChatGPT sign-in could not finish.")?
}

/// Sign in to ChatGPT from a chat that runs on another provider, so that chat
/// can make pictures. Unlike `providers_chatgpt_login`, the active provider
/// stays as it is and the host keeps running: a task is waiting on this.
#[tauri::command]
pub async fn providers_chatgpt_connect(app: AppHandle) -> Result<ProviderState, String> {
    tauri::async_runtime::spawn_blocking(move || chatgpt_sign_in(app, false)).await.map_err(|_| "ChatGPT sign-in could not finish.")?
}

fn chatgpt_sign_in(app: AppHandle, activate: bool) -> Result<ProviderState, String> {
    let session = crate::chatgpt_oauth::login()?;
    write_chatgpt_session(&session)?;
    let mut store = load_store();
    let provider = store
        .providers
        .iter_mut()
        .find(|provider| provider.kind == "chatgpt")
        .ok_or("Codex provider is unavailable.")?;
    provider.base_url = "https://chatgpt.com/backend-api/codex".into();
    let id = provider.id.clone();
    // A host whose chats run on ChatGPT must start again on the new sign-in.
    let restart = activate || store.active_id.as_deref() == Some(id.as_str());
    if activate {
        store.active_id = Some(id);
    }
    save_store(&store)?;
    let state = state_from(&store, None);
    emit_state(&app, state.clone());
    if restart {
        crate::host::spawn(app);
    } else {
        crate::host::push_chatgpt_session(&app)?;
    }
    Ok(state)
}

#[tauri::command]
pub async fn providers_chatgpt_logout(app: AppHandle) -> Result<ProviderState, String> {
    tauri::async_runtime::spawn_blocking(move || chatgpt_logout_impl(app)).await.map_err(|_| "ChatGPT disconnect could not finish.")?
}
fn chatgpt_logout_impl(app: AppHandle) -> Result<ProviderState, String> {
    let store = load_store();
    if !store.providers.iter().any(|provider| provider.kind == "chatgpt") {
        return Err("Codex provider is unavailable.".into());
    }
    let saved = provider_secret("chatgpt")?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    if store.active_id.as_deref() == Some("chatgpt") { crate::host::shutdown_from_handle(&app); }
    let revoked = saved.as_ref().map_or(true, crate::chatgpt_oauth::revoke);
    delete_chatgpt_session()?;
    let state = state_from(&store, if revoked { None } else { Some("Disconnected locally. Remote revocation was not confirmed; disconnect Wright in ChatGPT Settings to end remote access.".into()) });
    emit_state(&app, state.clone());
    crate::host::spawn(app);
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_is_bound_to_the_saved_token_and_retries_are_idempotent() {
        let old = serde_json::json!({"accountId":"account", "clientId":"issued", "accessToken":"old"});
        let new = serde_json::json!({"accountId":"account", "clientId":"issued", "accessToken":"rotated"});
        assert!(validate_refreshed_session(&old, &new, Some("old")).is_ok());
        assert!(validate_refreshed_session(&new, &new, Some("old")).is_ok());
        assert!(validate_refreshed_session(&old, &new, None).is_err());
        assert!(validate_refreshed_session(&old, &new, Some("stale")).is_err());
        assert!(validate_refreshed_session(&old, &serde_json::json!({"accountId":"other", "clientId":"issued", "accessToken":"rotated"}), Some("old")).is_err());
    }

    #[test]
    fn only_a_sign_in_with_a_token_and_an_account_is_handed_to_the_host() {
        assert!(usable_chatgpt_session(r#"{"accessToken":"token","accountId":"account","refreshToken":"refresh"}"#));
        for refused in [r#"{"accessToken":"","accountId":"account"}"#, r#"{"accessToken":"token"}"#, r#"{"accountId":"account"}"#, "not json", "[]", ""] {
            assert!(!usable_chatgpt_session(refused), "{refused} should not count as a sign-in");
        }
    }

    #[test]
    fn integration_secret_names_are_confined_to_their_own_namespace() {
        assert!(valid_secret_name("opencloud.api_key"));
        assert!(valid_secret_name("mcp.github-token"));
        for bad in ["", "Provider.openai.ApiKey", "../x", "a b", "1abc", "name/other", "name:other", &"a".repeat(81)] {
            assert!(!valid_secret_name(bad), "{bad}");
        }
        // A valid name can only ever address a Wright.Integration.* credential,
        // so it cannot read or replace a provider key or the ChatGPT session.
        assert_eq!(integration_target("opencloud.api_key"), "Wright.Integration.opencloud.api_key");
        assert!(!integration_target("x").starts_with("Wright.Provider."));
    }

    #[test]
    fn default_store_contains_exactly_the_supported_providers() {
        let store = ProviderStore::default_store();
        let ids = store
            .providers
            .iter()
            .map(|profile| profile.id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            ids,
            vec![
                "gemini",
                "anthropic",
                "openrouter",
                "openai",
                "chatgpt",
                "claude-code",
                "antigravity",
                "zai",
                "kimi",
                "deepseek"
            ]
        );
        assert!(store
            .providers
            .iter()
            .all(|profile| profile.id == profile.kind && valid_endpoint(&profile.kind, &profile.base_url)));
        assert!(store
            .providers
            .iter()
            .all(|profile| if profile.kind == CLAUDE_CODE_KIND { profile.model == "default" } else { profile.model.is_empty() }));
    }

    #[test]
    fn claude_code_needs_no_stored_credential_and_takes_no_key() {
        let claude = ProviderStore::default_store()
            .providers
            .into_iter()
            .find(|profile| profile.kind == CLAUDE_CODE_KIND)
            .expect("the Claude Code profile exists");
        // The program holds the sign-in, so the profile can always be selected.
        assert!(is_configured(&claude));
        assert!(valid_endpoint(CLAUDE_CODE_KIND, CLAUDE_CODE_ENDPOINT));
        assert!(!valid_endpoint(CLAUDE_CODE_KIND, "https://example.com"));
        let input = ProviderInput {
            id: Some(CLAUDE_CODE_KIND.into()),
            kind: CLAUDE_CODE_KIND.into(),
            base_url: CLAUDE_CODE_ENDPOINT.into(),
            model: "opus[1m]".into(),
            api_key: None,
            name: None,
            api_style: None,
            reasoning_efforts: vec![],
        };
        assert_eq!(normalize_profile(input.clone(), Some(&claude)).expect("a model choice is accepted").model, "opus[1m]");
        assert!(normalize_profile(ProviderInput { base_url: "https://openrouter.ai/api/v1".into(), ..input }, Some(&claude)).is_err());
    }

    #[test]
    fn antigravity_needs_no_stored_credential_and_takes_no_key() {
        let gemini = ProviderStore::default_store()
            .providers
            .into_iter()
            .find(|profile| profile.kind == ANTIGRAVITY_KIND)
            .expect("the Antigravity profile exists");
        assert!(is_configured(&gemini));
        assert!(valid_endpoint(ANTIGRAVITY_KIND, ANTIGRAVITY_ENDPOINT));
        assert!(!valid_endpoint(ANTIGRAVITY_KIND, "https://cloudcode-pa.googleapis.com"));
        let input = ProviderInput {
            id: Some(ANTIGRAVITY_KIND.into()),
            kind: ANTIGRAVITY_KIND.into(),
            base_url: ANTIGRAVITY_ENDPOINT.into(),
            model: "gemini-4-neon".into(),
            api_key: None,
            name: None,
            api_style: None,
            reasoning_efforts: vec![],
        };
        assert_eq!(normalize_profile(input.clone(), Some(&gemini)).expect("a model choice is accepted").model, "gemini-4-neon");
        assert!(normalize_profile(ProviderInput { base_url: "https://generativelanguage.googleapis.com/v1beta".into(), ..input }, Some(&gemini)).is_err());
    }

    #[test]
    fn a_store_from_before_antigravity_gains_the_profile_and_keeps_its_choices() {
        let mut legacy = ProviderStore::default_store();
        legacy.version = 5;
        legacy.providers.retain(|profile| profile.kind != ANTIGRAVITY_KIND);
        legacy.active_id = Some(CLAUDE_CODE_KIND.into());
        legacy.providers.iter_mut().find(|profile| profile.id == CLAUDE_CODE_KIND).unwrap().model = "opus[1m]".into();
        let migrated = migrate_store(legacy);
        assert_eq!(migrated.version, STORE_VERSION);
        assert!(migrated.providers.iter().any(|profile| profile.kind == ANTIGRAVITY_KIND));
        assert_eq!(migrated.active_id.as_deref(), Some(CLAUDE_CODE_KIND));
        assert_eq!(migrated.providers.iter().find(|profile| profile.id == CLAUDE_CODE_KIND).unwrap().model, "opus[1m]");
    }

    #[test]
    fn a_store_from_before_claude_code_gains_the_profile_and_keeps_its_choices() {
        let mut legacy = ProviderStore::default_store();
        legacy.version = 4;
        legacy.providers.retain(|profile| profile.kind != CLAUDE_CODE_KIND);
        legacy.active_id = Some("deepseek".into());
        legacy.providers.iter_mut().find(|profile| profile.id == "deepseek").unwrap().model = "deepseek-v4-flash".into();
        let migrated = migrate_store(legacy);
        assert_eq!(migrated.version, STORE_VERSION);
        assert!(migrated.providers.iter().any(|profile| profile.kind == CLAUDE_CODE_KIND));
        assert_eq!(migrated.active_id.as_deref(), Some("deepseek"));
        assert_eq!(migrated.providers.iter().find(|profile| profile.id == "deepseek").unwrap().model, "deepseek-v4-flash");
    }

    #[test]
    fn endpoints_are_limited_to_official_hosts_and_regions() {
        assert!(valid_endpoint("zai", "https://api.z.ai/api/paas/v4"));
        assert!(valid_endpoint("zai", "https://open.bigmodel.cn/api/paas/v4"));
        assert!(valid_endpoint("kimi", "https://api.moonshot.ai/v1"));
        assert!(valid_endpoint("kimi", "https://api.moonshot.cn/v1"));
        assert!(!valid_endpoint("openai", "http://localhost:11434/v1"));
        assert!(!valid_endpoint("gemini", "https://example.com/v1beta"));
    }

    #[test]
    fn profile_normalization_rejects_identity_and_endpoint_changes() {
        let existing = profile("openai", "OpenAI", "https://api.openai.com/v1", "gpt-5.6");
        let valid = ProviderInput {
            id: Some("openai".into()),
            kind: "openai".into(),
            base_url: "https://api.openai.com/v1".into(),
            model: "gpt-5.6".into(),
            api_key: None,
            name: None,
            api_style: None,
            reasoning_efforts: vec![],
        };
        assert!(normalize_profile(valid.clone(), Some(&existing)).is_ok());
        assert!(normalize_profile(ProviderInput { model: "".into(), ..valid.clone() }, Some(&existing)).is_ok());
        assert!(normalize_profile(
            ProviderInput {
                base_url: "https://example.com/v1".into(),
                ..valid.clone()
            },
            Some(&existing)
        )
        .is_err());
        assert!(normalize_profile(
            ProviderInput {
                kind: "deepseek".into(),
                ..valid
            },
            Some(&existing)
        )
        .is_err());
    }
}
