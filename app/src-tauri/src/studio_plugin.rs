//! Manage the local Studio plugin using the exact artifact bundled with Wright.
//! Detection is read-only; an explicit UI action is required to install/update.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{path::BaseDirectory, AppHandle, Manager};

const PLUGIN_FILE: &str = "Wright.rbxmx";
const LEGACY_PLUGIN_FILE: &str = "AIAgentBridge.rbxmx";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStatus {
    state: String,
    version: Option<String>,
    expected_hash: String,
    installed_hash: Option<String>,
    plugin_directory: String,
    installed_path: Option<String>,
}

fn checksum(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn file_checksum(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path)
        .map_err(|error| format!("Could not read the Studio plugin: {error}"))?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("Could not check the Studio plugin: {error}"))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn plugin_version(bytes: &[u8]) -> Option<String> {
    let source = std::str::from_utf8(bytes).ok()?;
    let mut rest = source;
    while let Some((_, after_key)) = rest.split_once("PLUGIN_VERSION") {
        rest = after_key;
        let trimmed = after_key.trim_start_matches([' ', '\t']);
        let Some(after_eq) = trimmed.strip_prefix('=') else {
            continue;
        };
        let value = after_eq.trim_start_matches([' ', '\t']);
        let Some(quote) = value.chars().next() else {
            continue;
        };
        if quote != '"' && quote != '\'' {
            continue;
        }
        if let Some(version) = value[1..].split(quote).next() {
            if !version.is_empty() && version.len() <= 64 {
                return Some(version.to_string());
            }
        }
    }
    None
}

fn plugin_directory() -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .ok_or("The Windows local application data folder could not be found.")?;
        Ok(PathBuf::from(local).join("Roblox").join("Plugins"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Automatic Studio plugin installation is currently available on Windows.".into())
    }
}

fn bundled_plugin(app: &AppHandle) -> Result<Vec<u8>, String> {
    // Debug builds read the current Rojo output rather than an older resource
    // copied beside a previous executable. Release builds use packaged data.
    let path = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join(PLUGIN_FILE)
    } else {
        app.path()
            .resolve(PLUGIN_FILE, BaseDirectory::Resource)
            .map_err(|error| format!("Could not locate the bundled Studio plugin: {error}"))?
    };
    let bytes = fs::read(path).map_err(|_| {
        "The Studio plugin is missing from this Wright build. Reinstall Wright or build the plugin bundle, then check again.".to_string()
    })?;
    if bytes.is_empty() || plugin_version(&bytes).is_none() {
        return Err(
            "The bundled Studio plugin could not be verified. Reinstall Wright and check again."
                .into(),
        );
    }
    Ok(bytes)
}

fn inspect(directory: &Path, bundled: &[u8]) -> Result<PluginStatus, String> {
    let expected_hash = checksum(bundled);
    let canonical = directory.join(PLUGIN_FILE);
    let mut status = PluginStatus {
        state: "missing".into(),
        version: plugin_version(bundled),
        expected_hash,
        installed_hash: None,
        plugin_directory: directory.to_string_lossy().into_owned(),
        installed_path: None,
    };

    if canonical.exists() {
        let hash = file_checksum(&canonical)?;
        status.state = if hash == status.expected_hash {
            "installed"
        } else {
            "outdated"
        }
        .into();
        status.installed_hash = Some(hash);
        status.installed_path = Some(canonical.to_string_lossy().into_owned());
        return Ok(status);
    }

    let legacy = directory.join(LEGACY_PLUGIN_FILE);
    if legacy.exists() {
        let hash = file_checksum(&legacy)?;
        status.state = "outdated".into();
        status.installed_hash = Some(hash);
        status.installed_path = Some(legacy.to_string_lossy().into_owned());
        return Ok(status);
    }

    if !directory.exists() {
        return Ok(status);
    }
    // A correctly installed copy still counts if the user renamed the model.
    // Length first avoids hashing unrelated large plugins in the same folder.
    for entry in fs::read_dir(directory)
        .map_err(|error| format!("Could not check the Studio plugins folder: {error}"))?
    {
        let entry =
            entry.map_err(|error| format!("Could not check the Studio plugins folder: {error}"))?;
        let path = entry.path();
        let is_model = path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| {
                value.eq_ignore_ascii_case("rbxmx") || value.eq_ignore_ascii_case("rbxm")
            });
        if !is_model {
            continue;
        }
        let metadata = entry
            .metadata()
            .map_err(|error| format!("Could not check a Studio plugin: {error}"))?;
        if !metadata.is_file() || metadata.len() != bundled.len() as u64 {
            continue;
        }
        let hash = file_checksum(&path)?;
        if hash == status.expected_hash {
            status.state = "installed".into();
            status.installed_hash = Some(hash);
            status.installed_path = Some(path.to_string_lossy().into_owned());
            break;
        }
    }
    Ok(status)
}

fn install(directory: &Path, backups: &Path, bundled: &[u8]) -> Result<PluginStatus, String> {
    let current = inspect(directory, bundled)?;
    if current.state == "installed" {
        return Ok(current);
    }

    fs::create_dir_all(directory)
        .map_err(|error| format!("Could not create the Studio plugins folder: {error}"))?;
    let target = directory.join(PLUGIN_FILE);
    if target.exists() {
        fs::create_dir_all(backups).map_err(|error| {
            format!("Could not save a backup of the old Studio plugin: {error}")
        })?;
        let old_hash = file_checksum(&target)?;
        let backup = backups.join(format!("Wright-{old_hash}.rbxmx"));
        if !backup.exists() {
            fs::copy(&target, backup).map_err(|error| {
                format!("Could not save a backup of the old Studio plugin: {error}")
            })?;
        }
    }

    // Studio never sees a partially written .rbxmx. Only a verified temporary
    // file is renamed into place, and the previous version has a saved backup.
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "Could not prepare the Studio plugin installation.")?
        .as_nanos();
    let temporary = directory.join(format!(".wright-plugin-{}-{stamp}.tmp", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| format!("Could not write the Studio plugin: {error}"))?;
        file.write_all(bundled)
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("Could not write the Studio plugin: {error}"))?;
        drop(file);
        if file_checksum(&temporary)? != current.expected_hash {
            return Err(
                "The Studio plugin copy failed its integrity check. Try installing again.".into(),
            );
        }
        // Windows Defender can briefly lock a freshly written 3+ MB .tmp file
        // while scanning it; retry transient access/sharing errors before failing.
        let mut last_error = None;
        for attempt in 0..6 {
            match fs::rename(&temporary, &target) {
                Ok(()) => {
                    last_error = None;
                    break;
                }
                Err(error)
                    if attempt < 5
                        && (error.kind() == std::io::ErrorKind::PermissionDenied
                            || matches!(error.raw_os_error(), Some(5) | Some(32))) =>
                {
                    last_error = Some(error);
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
                Err(error) => {
                    last_error = Some(error);
                    break;
                }
            }
        }
        if let Some(error) = last_error {
            return Err(format!(
                "Could not replace the Studio plugin. Close Studio and try again: {error}"
            ));
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    let legacy = directory.join(LEGACY_PLUGIN_FILE);
    if legacy.exists() {
        let _ = fs::create_dir_all(backups);
        if let Ok(old_hash) = file_checksum(&legacy) {
            let backup = backups.join(format!("AIAgentBridge-{old_hash}.rbxmx"));
            if !backup.exists() {
                let _ = fs::copy(&legacy, &backup);
            }
        }
        let _ = fs::remove_file(&legacy);
    }
    let installed = inspect(directory, bundled)?;
    if installed.state != "installed" {
        return Err(
            "The installed Studio plugin could not be verified. Check the plugin and try again."
                .into(),
        );
    }
    Ok(installed)
}

/// When the installed plugin file was last written. A Studio that was already
/// open then has not loaded it.
pub(crate) fn installed_plugin_written() -> Option<SystemTime> {
    let path = plugin_directory().ok()?.join(PLUGIN_FILE);
    fs::metadata(path).ok()?.modified().ok()
}

#[tauri::command]
pub async fn studio_plugin_status(app: AppHandle) -> Result<PluginStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        inspect(&plugin_directory()?, &bundled_plugin(&app)?)
    })
    .await
    .map_err(|error| format!("Could not check the Studio plugin: {error}"))?
}

#[tauri::command]
pub async fn studio_plugin_install(
    app: AppHandle,
    expected_hash: String,
) -> Result<PluginStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bundled = bundled_plugin(&app)?;
        if expected_hash != checksum(&bundled) {
            return Err(
                "The bundled plugin changed. Check the plugin again before installing.".into(),
            );
        }
        let backups = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("Could not locate Wright’s backup folder: {error}"))?
            .join("plugin-backups");
        install(&plugin_directory()?, &backups, &bundled)
    })
    .await
    .map_err(|error| format!("Could not install the Studio plugin: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plugin_version_past_earlier_config_references() {
        let sample = br#"
            versionLabel.Text = "v" .. tostring(Config.PLUGIN_VERSION)
            versionLabel.Parent = brandRow
            local Config = {
                PLUGIN_VERSION = "1.0.0",
                PROTOCOL_VERSION = 7,
            }
        "#;
        assert_eq!(plugin_version(sample).as_deref(), Some("1.0.0"));
        assert_eq!(plugin_version(br#"PLUGIN_VERSION = '2.3.4'"#).as_deref(), Some("2.3.4"));
        assert_eq!(plugin_version(br#"tostring(Config.PLUGIN_VERSION)"#), None);
    }
}
