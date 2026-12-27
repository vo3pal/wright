//! Ask WebView2 to trim its working set while Wright is minimized and return
//! to normal when it is restored. WebView2 drops caches and compacts the
//! renderer heap at the "low" target, which matters for a window that may sit
//! in the taskbar for hours next to Roblox Studio.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, Runtime};

static LOW: AtomicBool = AtomicBool::new(false);

pub fn on_window_changed<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else { return };
    let minimized = window.is_minimized().unwrap_or(false);
    if LOW.swap(minimized, Ordering::Relaxed) == minimized {
        return;
    }
    set_low_memory(&window, minimized);
}

#[cfg(target_os = "windows")]
fn set_low_memory<R: Runtime>(window: &tauri::WebviewWindow<R>, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;
    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        // Older WebView2 runtimes lack the interface; that is not an error.
        let Ok(core) = core.cast::<ICoreWebView2_19>() else { return };
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = core.SetMemoryUsageTargetLevel(level);
    });
}

#[cfg(not(target_os = "windows"))]
fn set_low_memory<R: Runtime>(_window: &tauri::WebviewWindow<R>, _low: bool) {}
