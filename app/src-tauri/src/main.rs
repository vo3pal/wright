#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host;
mod credentials;
mod chatgpt_oauth;
mod roblox_oauth;
mod studio_app;
mod studio_plugin;
mod updater;
mod voice;
mod voice_engine;
mod webview_memory;
mod webview_permissions;

use tauri::Manager;

/// Open a web link from the app in the default browser. The webview itself
/// opens nothing outside the app, so every external link comes through here.
/// Only plain http and https addresses are opened.
#[tauri::command]
fn open_external_link(url: String) -> Result<(), String> {
    let parsed = external_link(&url)?;
    webbrowser::open(parsed.as_str()).map_err(|error| format!("The browser could not be opened: {error}"))
}

fn external_link(url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(url.trim()).map_err(|_| "That link is not a valid web address.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("Only http and https links can be opened.".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Links that carry a user name or password are not opened.".into());
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::external_link;

    #[test]
    fn only_plain_web_links_are_opened() {
        assert_eq!(external_link(" https://devforum.roblox.com/t/1 ").unwrap().as_str(), "https://devforum.roblox.com/t/1");
        assert!(external_link("http://example.com").is_ok());
        for refused in ["file:///C:/Windows/System32/cmd.exe", "javascript:alert(1)", "ms-settings:privacy", "roblox-studio:1", "https://user:pass@example.com", "not a link", "mailto:a@b.c"] {
            assert!(external_link(refused).is_err(), "{refused} should be refused");
        }
    }
}

/// One Wright at a time. A second launch focuses the
/// running window and exits instead of starting a second host that would fail
/// to bind the Studio bridge port.
#[cfg(target_os = "windows")]
fn ensure_single_instance() {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, FALSE, HWND, LPARAM, TRUE};
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        SetForegroundWindow, ShowWindow, GW_OWNER, SW_RESTORE,
    };

    unsafe extern "system" fn find_wright_window(handle: HWND, data: LPARAM) -> i32 {
        unsafe {
            if IsWindowVisible(handle) == 0 || !GetWindow(handle, GW_OWNER).is_null() {
                return TRUE;
            }
            let mut pid = 0u32;
            if GetWindowThreadProcessId(handle, &mut pid) == 0 || pid == 0 || pid == GetCurrentProcessId() {
                return TRUE;
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            if process.is_null() {
                return TRUE;
            }
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0;
            let _ = CloseHandle(process);
            if !ok {
                return TRUE;
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            let is_wright = path
                .rsplit(['\\', '/'])
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("wright.exe"));
            if is_wright {
                *(data as *mut HWND) = handle;
                return FALSE;
            }
            TRUE
        }
    }

    if std::env::var_os("WRIGHT_ALLOW_MULTIPLE").is_some() {
        return;
    }
    let name: Vec<u16> = "Local\\WrightDesktopSingleInstance\0".encode_utf16().collect();
    unsafe {
        // The handle is intentionally leaked: the mutex must live as long as
        // this process, and Windows releases it on exit.
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if !handle.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            roblox_oauth::forward_callback();
            let mut window: HWND = std::ptr::null_mut();
            EnumWindows(Some(find_wright_window), &mut window as *mut HWND as LPARAM);
            if !window.is_null() {
                if IsIconic(window) != 0 {
                    ShowWindow(window, SW_RESTORE);
                }
                SetForegroundWindow(window);
            }
            std::process::exit(0);
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn ensure_single_instance() {}

/// Keep the initial window inside the monitor's usable work area (e.g. 150%-scaled
/// 1080p Windows 11 laptops where logical height is 672px) so onboarding buttons
/// are never clipped behind the taskbar.
fn fit_window_to_work_area(window: &tauri::WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor().or_else(|_| window.primary_monitor()) else {
        return;
    };
    let work = monitor.work_area();
    let Ok(size) = window.outer_size() else {
        return;
    };
    let scale = monitor.scale_factor().max(1.0);
    let margin = (24.0 * scale).round() as u32;
    let max_w = work.size.width.saturating_sub(margin).max(640);
    let max_h = work.size.height.saturating_sub(margin).max(480);
    if size.width > max_w || size.height > max_h {
        let new_w = size.width.min(max_w);
        let new_h = size.height.min(max_h);
        let _ = window.set_size(tauri::PhysicalSize::new(new_w, new_h));
        let _ = window.center();
    }
}

fn main() {
    ensure_single_instance();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(host::HostState::new())
        .manage(updater::UpdaterState::new())
        .invoke_handler(tauri::generate_handler![
            open_external_link,
            updater::app_version,
            updater::update_check,
            updater::update_download,
            updater::update_install,
            roblox_oauth::roblox_account,
            host::host_send,
            host::host_restart,
            studio_app::focus_roblox_studio,
            studio_app::open_roblox_studio,
            studio_app::roblox_studio_state,
            studio_plugin::studio_plugin_status,
            studio_plugin::studio_plugin_install,
            credentials::providers_list,
            credentials::providers_save,
            credentials::providers_select,
            credentials::providers_clear_key,
            credentials::providers_chatgpt_login,
            credentials::providers_chatgpt_connect,
            credentials::providers_chatgpt_logout,
            credentials::secret_status,
            credentials::secret_set,
            credentials::secret_clear,
            voice::voice_status,
            voice::voice_download,
            voice::voice_cancel_download,
            voice::voice_warm,
            voice::voice_transcribe,
            voice::voice_remove_model,
            voice::voice_open_settings
        ])
        .setup(|app| {
            // Spawn the Node sidecar off the UI thread so WebView2 starts
            // loading the splash screen in parallel with credential reads.
            host::spawn_in_background(app.handle().clone());
            if let Some(main_window) = app.get_webview_window("main") {
                fit_window_to_work_area(&main_window);
                let _ = main_window.show();
                let _ = main_window.set_focus();
            }
            Ok(())
        })
        // Every window, pop-outs included: Wright's own pages need clipboard reads (Paste) and the microphone (dictation).
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                webview_permissions::allow_own_pages(webview);
            }
        })
        .on_window_event(|window, event| {
            match event {
                // Pop-out windows come and go; only the main window ends the session,
                // and it takes the pop-outs with it.
                tauri::WindowEvent::Destroyed if window.label() == "main" => {
                    let app = window.app_handle();
                    host::shutdown_from_handle(app);
                    for (label, other) in app.webview_windows() {
                        if label != "main" {
                            let _ = other.destroy();
                        }
                    }
                }
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(_) => {
                    webview_memory::on_window_changed(window.app_handle())
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Wright");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            host::shutdown_from_handle(app_handle);
        }
    });
}
