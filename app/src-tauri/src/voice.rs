//! Dictation's desktop side: the commands the app calls, whose other half is
//! `app/src/features/voice/voiceBackend.ts`. The speech model itself is in
//! `voice_engine.rs`.
//!
//! Sound arrives as the raw body of `voice_transcribe` and is never written
//! to disk, sent anywhere, or shown to the host process.

use crate::voice_engine::{self, Engine, VoiceError};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// The model's memory (about 200 MB) is given back after this long without dictation.
const IDLE_UNLOAD: Duration = Duration::from_secs(180);
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

static ENGINE: Mutex<Engine> = Mutex::new(Engine::new());
static DOWNLOADING: AtomicBool = AtomicBool::new(false);
static STOP_DOWNLOAD: AtomicBool = AtomicBool::new(false);
static IDLE_WATCH: Once = Once::new();

fn engine() -> MutexGuard<'static, Engine> {
    ENGINE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn model_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, VoiceError> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("voice").join(voice_engine::MODEL_FOLDER))
        .map_err(|error| VoiceError::new("failed", format!("Wright's data folder could not be found: {error}")))
}

fn stopped(error: tauri::Error) -> VoiceError {
    VoiceError::new("failed", format!("Dictation stopped unexpectedly: {error}"))
}

/// One thread, started with the first use, that lets go of the model once dictation has been quiet.
fn watch_idle() {
    IDLE_WATCH.call_once(|| {
        let _ = std::thread::Builder::new().name("wright-voice-idle".into()).spawn(|| loop {
            std::thread::sleep(Duration::from_secs(30));
            engine().unload_if_idle(IDLE_UNLOAD);
        });
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    ready: bool,
    downloading: bool,
    received_bytes: u64,
    total_bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    received_bytes: u64,
    total_bytes: u64,
}

#[tauri::command]
pub fn voice_status(app: AppHandle) -> Result<VoiceStatus, VoiceError> {
    let status = voice_engine::status(&model_dir(&app)?);
    Ok(VoiceStatus {
        ready: status.ready,
        downloading: DOWNLOADING.load(Ordering::SeqCst),
        received_bytes: status.received_bytes,
        total_bytes: status.total_bytes,
    })
}

/// Resolves when the model is on disk and checked. Progress goes out as `voice-download` events.
#[tauri::command]
pub async fn voice_download(app: AppHandle) -> Result<(), VoiceError> {
    let dir = model_dir(&app)?;
    if DOWNLOADING.swap(true, Ordering::SeqCst) {
        return Err(VoiceError::new("busy", "The speech model is already being downloaded."));
    }
    STOP_DOWNLOAD.store(false, Ordering::SeqCst);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut told: Option<Instant> = None;
        let result = voice_engine::download(&dir, &STOP_DOWNLOAD, &mut |received_bytes, total_bytes| {
            if received_bytes == total_bytes || told.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY) {
                told = Some(Instant::now());
                let _ = app.emit("voice-download", DownloadProgress { received_bytes, total_bytes });
            }
        });
        // Files may have been replaced: the next use reads them afresh.
        engine().unload();
        result
    })
    .await;
    DOWNLOADING.store(false, Ordering::SeqCst);
    result.map_err(stopped)?
}

#[tauri::command]
pub fn voice_cancel_download() {
    STOP_DOWNLOAD.store(true, Ordering::SeqCst);
}

/// Load the model now, so it is in memory when the first piece of a recording arrives.
#[tauri::command]
pub async fn voice_warm(app: AppHandle) -> Result<(), VoiceError> {
    let dir = model_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        watch_idle();
        engine().load(&dir)
    })
    .await
    .map_err(stopped)?
}

/// 16 kHz mono 16-bit little-endian samples as the request's raw body; text back.
#[tauri::command]
pub async fn voice_transcribe(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, VoiceError> {
    let tauri::ipc::InvokeBody::Raw(pcm) = request.body() else {
        return Err(VoiceError::new("bad_audio", "The recording did not arrive as audio."));
    };
    let pcm = pcm.clone();
    let dir = model_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        watch_idle();
        engine().transcribe(&dir, &pcm)
    })
    .await
    .map_err(stopped)?
}

#[tauri::command]
pub async fn voice_remove_model(app: AppHandle) -> Result<(), VoiceError> {
    let dir = model_dir(&app)?;
    if DOWNLOADING.load(Ordering::SeqCst) {
        return Err(VoiceError::new("busy", "Stop the download before removing the speech model."));
    }
    tauri::async_runtime::spawn_blocking(move || {
        engine().unload();
        voice_engine::remove(&dir)
    })
    .await
    .map_err(stopped)?
}

/// The only Windows settings pages dictation may open. `open_external_link` refuses every `ms-settings:` address.
fn settings_page(page: &str) -> Option<&'static str> {
    match page {
        "microphone" => Some("ms-settings:privacy-microphone"),
        "sound" => Some("ms-settings:sound"),
        _ => None,
    }
}

#[tauri::command]
pub fn voice_open_settings(page: String) -> Result<(), VoiceError> {
    let address = settings_page(&page).ok_or_else(|| VoiceError::new("failed", "That settings page is not one Wright opens."))?;
    #[cfg(target_os = "windows")]
    {
        // Windows' own explorer.exe by its full path, never whatever the search path finds first.
        let windows = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        std::process::Command::new(windows.join("explorer.exe"))
            .arg(address)
            .spawn()
            .map(|_| ())
            .map_err(|error| VoiceError::new("failed", format!("Windows settings could not be opened: {error}")))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = address;
        Err(VoiceError::new("unsupported", "Dictation is available on Windows."))
    }
}

#[cfg(test)]
mod tests {
    use super::settings_page;

    #[test]
    fn only_two_settings_pages_can_be_opened() {
        assert_eq!(settings_page("microphone"), Some("ms-settings:privacy-microphone"));
        assert_eq!(settings_page("sound"), Some("ms-settings:sound"));
        for refused in ["", "ms-settings:privacy-microphone", "privacy", "sound ", "../sound", "cmd.exe", "https://example.com"] {
            assert_eq!(settings_page(refused), None, "{refused} should be refused");
        }
    }
}
