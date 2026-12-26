//! WebView2 permissions for Wright's own pages.
//!
//! WebView2 asks its host before a page may read the clipboard (right-click
//! Paste) or use the microphone (dictation). `wry` leaves clipboard access off
//! unless opted in, and without an answer WebView2 shows a browser-style
//! `http://tauri.localhost wants to ...` prompt or refuses.
//!
//! This answers yes for Wright's own pages only and leaves every other origin
//! and permission kind as it was. It also writes those grants into the WebView2
//! profile once per run so a user who previously clicked Block on WebView2's
//! prompt is unblocked automatically.

use tauri::{Runtime, Webview};

/// Whether a page asking for a permission is Wright's own: the app's pages
/// in a build, or the development server under `tauri dev`.
fn own_page(uri: &str, dev: Option<&url::Url>) -> bool {
    let Ok(page) = url::Url::parse(uri) else { return false };
    if matches!(page.scheme(), "http" | "https") && page.host_str() == Some("tauri.localhost") {
        return true;
    }
    dev.is_some_and(|dev| page.origin() == dev.origin())
}

/// Origins belonging to Wright's own pages, formatted as `scheme://host[:port]`
/// for `ICoreWebView2Profile4::SetPermissionState`.
#[cfg(any(target_os = "windows", test))]
fn own_origins(dev: Option<&url::Url>) -> Vec<String> {
    let mut origins = vec![
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ];
    if let Some(dev) = dev {
        let origin = dev.origin().ascii_serialization();
        if origin != "null" && !origins.iter().any(|existing| existing == &origin) {
            origins.push(origin);
        }
    }
    origins
}

/// Allow clipboard reads and microphone access on Wright's own pages.
/// Called as each webview loads; a webview is registered once (window labels
/// are never reused in one run).
pub fn allow_own_pages<R: Runtime>(webview: &Webview<R>) {
    #[cfg(target_os = "windows")]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Mutex;
        use tauri::Manager;

        static REGISTERED: Mutex<Vec<String>> = Mutex::new(Vec::new());
        static PROFILE_SEEDED: AtomicBool = AtomicBool::new(false);
        {
            let mut registered = REGISTERED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if registered.iter().any(|label| label == webview.label()) {
                return;
            }
            registered.push(webview.label().to_string());
        }
        let dev = if tauri::is_dev() {
            webview.app_handle().config().build.dev_url.clone()
        } else {
            None
        };
        let _ = webview.with_webview(move |platform| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2PermissionRequestedEventArgs2, ICoreWebView2Profile4, ICoreWebView2_13,
                COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            };
            use windows::core::{Interface, PCWSTR, PWSTR};

            const OWN_PAGE_PERMISSIONS: [COREWEBVIEW2_PERMISSION_KIND; 2] = [
                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
            ];

            let Ok(core) = platform.controller().CoreWebView2() else { return };

            // Pre-grant in the shared WebView2 profile once per run so a prior
            // "Block" click in WebView2's prompt (which suppresses future
            // PermissionRequested events) cannot leave Paste permanently broken.
            if !PROFILE_SEEDED.swap(true, Ordering::Relaxed) {
                if let Ok(profile) = core
                    .cast::<ICoreWebView2_13>()
                    .and_then(|c| c.Profile())
                    .and_then(|p| p.cast::<ICoreWebView2Profile4>())
                {
                    for origin in own_origins(dev.as_ref()) {
                        let wide: Vec<u16> = origin.encode_utf16().chain(std::iter::once(0)).collect();
                        for kind in OWN_PAGE_PERMISSIONS {
                            let done = webview2_com::SetPermissionStateCompletedHandler::create(Box::new(|_| Ok(())));
                            let _ = profile.SetPermissionState(
                                kind,
                                PCWSTR(wide.as_ptr()),
                                COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                                &done,
                            );
                        }
                    }
                }
            }

            let handler = webview2_com::PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if !OWN_PAGE_PERMISSIONS.contains(&kind) {
                    return Ok(());
                }
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                if own_page(&webview2_com::take_pwstr(uri), dev.as_ref()) {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                    if let Ok(args2) = args.cast::<ICoreWebView2PermissionRequestedEventArgs2>() {
                        let _ = args2.SetHandled(true);
                    }
                }
                Ok(())
            }));
            let mut token = 0_i64;
            let _ = core.add_PermissionRequested(&handler, &mut token);
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = webview;
    }
}

#[cfg(test)]
mod tests {
    use super::{own_origins, own_page};

    #[test]
    fn permissions_are_only_for_wrights_own_pages() {
        let dev = url::Url::parse("http://localhost:1420").unwrap();
        assert!(own_page("http://tauri.localhost/index.html?window=pane-1", None));
        assert!(own_page("https://tauri.localhost/", None));
        assert!(own_page("http://localhost:1420/?demo=1", Some(&dev)));
        // The development server is trusted only under `tauri dev`.
        assert!(!own_page("http://localhost:1420/", None));
        for refused in [
            "https://example.com/",
            "http://tauri.localhost.example.com/",
            "http://localhost:1421/",
            "https://localhost:1420/",
            "file:///C:/page.html",
            "tauri://localhost/",
            "not a url",
            "",
        ] {
            assert!(!own_page(refused, Some(&dev)), "{refused} should be refused");
        }
    }

    #[test]
    fn own_origins_include_tauri_and_dev_origin_without_paths() {
        assert_eq!(own_origins(None), vec!["http://tauri.localhost", "https://tauri.localhost"]);
        let dev = url::Url::parse("http://localhost:1420/index.html?demo=1").unwrap();
        assert_eq!(
            own_origins(Some(&dev)),
            vec!["http://tauri.localhost", "https://tauri.localhost", "http://localhost:1420"]
        );
        let opaque = url::Url::parse("file:///C:/index.html").unwrap();
        assert_eq!(own_origins(Some(&opaque)), vec!["http://tauri.localhost", "https://tauri.localhost"]);
    }
}
