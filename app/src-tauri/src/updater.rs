//! Signed desktop updates via `tauri-plugin-updater` and GitHub Releases (`latest.json`).
//!
//! Checks and downloads happen asynchronously without blocking the UI. Before applying
//! a verified installer on Windows, the bundled Node host is shut down cleanly so NSIS
//! can replace `wright-host.exe` without hitting a file lock.

use crate::host;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const PROGRESS_EVERY: Duration = Duration::from_millis(80);

struct PendingUpdate {
    update: Update,
    bytes: Option<Vec<u8>>,
}

pub struct UpdaterState {
    pending: Mutex<Option<PendingUpdate>>,
    downloading: AtomicBool,
}

impl UpdaterState {
    pub fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            downloading: AtomicBool::new(false),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    current_version: String,
    available: bool,
    version: Option<String>,
    body: Option<String>,
    date: Option<String>,
    ready: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgressEvent {
    version: String,
    received_bytes: u64,
    total_bytes: Option<u64>,
    percent: Option<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadResult {
    version: String,
}

pub fn progress_percent(received: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    let pct = ((received as u128 * 100) / (total as u128)).min(100) as u8;
    Some(pct)
}

#[tauri::command]
pub fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let updater = app
        .updater()
        .map_err(|e| format!("Updater is not configured: {e}"))?;
    let checked = updater
        .check()
        .await
        .map_err(|e| format!("Could not check for updates: {e}"))?;

    let mut guard = state
        .pending
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    match checked {
        Some(update) => {
            let version = update.version.clone();
            let body = update.body.clone();
            let date = update.date.map(|d| d.to_string());
            let already_ready = guard
                .as_ref()
                .is_some_and(|p| p.update.version == version && p.bytes.is_some());
            if !already_ready {
                *guard = Some(PendingUpdate {
                    update,
                    bytes: None,
                });
            }
            Ok(UpdateCheckResult {
                current_version,
                available: true,
                version: Some(version),
                body,
                date,
                ready: already_ready,
            })
        }
        None => {
            *guard = None;
            Ok(UpdateCheckResult {
                current_version,
                available: false,
                version: None,
                body: None,
                date: None,
                ready: false,
            })
        }
    }
}

#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateDownloadResult, String> {
    if state.downloading.swap(true, Ordering::SeqCst) {
        return Err("An update is already downloading.".into());
    }

    let result = download_inner(&app, &state).await;
    state.downloading.store(false, Ordering::SeqCst);
    result
}

async fn download_inner(
    app: &AppHandle,
    state: &State<'_, UpdaterState>,
) -> Result<UpdateDownloadResult, String> {
    let pending = {
        let mut guard = state
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.take() {
            Some(p) if p.bytes.is_some() => {
                let version = p.update.version.clone();
                *guard = Some(p);
                return Ok(UpdateDownloadResult { version });
            }
            Some(p) => p,
            None => return Err("No update is waiting to be downloaded.".into()),
        }
    };

    let version = pending.update.version.clone();
    let app_for_progress = app.clone();
    let version_for_progress = version.clone();
    let mut received: u64 = 0;
    let mut last_emit: Option<Instant> = None;

    let app_for_finish = app.clone();
    let version_for_finish = version.clone();

    let downloaded = pending
        .update
        .download(
            move |chunk_length, content_length| {
                received = received.saturating_add(chunk_length as u64);
                let percent = progress_percent(received, content_length);
                let done = content_length.is_some_and(|total| received >= total);
                if done || last_emit.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY) {
                    last_emit = Some(Instant::now());
                    let _ = app_for_progress.emit(
                        "wright-update-progress",
                        UpdateProgressEvent {
                            version: version_for_progress.clone(),
                            received_bytes: received,
                            total_bytes: content_length,
                            percent,
                        },
                    );
                }
            },
            move || {
                let _ = app_for_finish.emit(
                    "wright-update-progress",
                    UpdateProgressEvent {
                        version: version_for_finish.clone(),
                        received_bytes: 0,
                        total_bytes: None,
                        percent: Some(100),
                    },
                );
            },
        )
        .await;

    let mut guard = state
        .pending
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    match downloaded {
        Ok(bytes) => {
            *guard = Some(PendingUpdate {
                update: pending.update,
                bytes: Some(bytes),
            });
            Ok(UpdateDownloadResult { version })
        }
        Err(error) => {
            // Keep the pending metadata so the user can retry without re-checking.
            *guard = Some(PendingUpdate {
                update: pending.update,
                bytes: None,
            });
            Err(format!("Could not download update: {error}"))
        }
    }
}

#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<(), String> {
    let (update, bytes) = {
        let mut guard = state
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.take() {
            Some(PendingUpdate {
                update,
                bytes: Some(bytes),
            }) => (update, bytes),
            Some(other) => {
                *guard = Some(other);
                return Err("The update has not finished downloading yet.".into());
            }
            None => return Err("No downloaded update is ready to install.".into()),
        }
    };

    // Stop wright-host.exe before running the Windows installer so it doesn't lock files.
    host::shutdown_from_handle(&app);
    std::thread::sleep(Duration::from_millis(250));

    if let Err(error) = update.install(bytes) {
        // Revive the host so the still-open Wright app stays usable if the user cancels or install fails.
        host::spawn(app.clone());
        return Err(format!("Could not install update: {error}"));
    }

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::progress_percent;

    #[test]
    fn progress_percent_handles_unknown_zero_partial_and_overflow() {
        assert_eq!(progress_percent(500, None), None);
        assert_eq!(progress_percent(500, Some(0)), None);
        assert_eq!(progress_percent(0, Some(1000)), Some(0));
        assert_eq!(progress_percent(250, Some(1000)), Some(25));
        assert_eq!(progress_percent(1000, Some(1000)), Some(100));
        assert_eq!(progress_percent(1500, Some(1000)), Some(100));
    }

    #[test]
    fn updater_config_targets_official_github_releases_with_pubkey() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).expect("valid tauri.conf.json");
        let updater = &parsed["plugins"]["updater"];
        let pubkey = updater["pubkey"].as_str().unwrap_or("");
        assert!(pubkey.len() > 40, "updater pubkey must be configured");
        let endpoints = updater["endpoints"].as_array().expect("updater endpoints array");
        assert_eq!(
            endpoints.first().and_then(|v| v.as_str()),
            Some("https://github.com/vo3pal/wright/releases/latest/download/latest.json")
        );
    }
}
