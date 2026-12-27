//! Roblox Studio as a program on this computer: whether it is installed and
//! running, bringing its window forward, and starting it. Nothing here talks
//! to Studio's plugin; that is the host's bridge.
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The only program this module ever starts.
const STUDIO_PROGRAM: &str = "RobloxStudioBeta.exe";

type FileVersion = (u64, u64, u64, u64);

fn parse_version_text(text: &str) -> Option<FileVersion> {
    let mut parts = text
        .split(|character: char| !character.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse::<u64>().ok());
    let major = parts.next()??;
    let minor = parts.next().unwrap_or(Some(0))?;
    let patch = parts.next().unwrap_or(Some(0))?;
    let build = parts.next().unwrap_or(Some(0))?;
    let version = (major, minor, patch, build);
    (version != (0, 0, 0, 0)).then_some(version)
}

struct StudioCandidate {
    path: PathBuf,
    version: Option<FileVersion>,
    modified: SystemTime,
    registered: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioAppState {
    installed: bool,
    running: bool,
    /// Every running Studio started before the plugin file was written, so none has loaded it.
    needs_restart: bool,
    /// Studio is open, but every titled main window is still on the Start Page (where plugins don't load).
    start_page_only: bool,
}

fn is_start_page_title(title: &str) -> bool {
    title.trim().eq_ignore_ascii_case("Roblox Studio")
}

fn is_start_page_only(titles: &[&str]) -> bool {
    let titled: Vec<&str> = titles
        .iter()
        .copied()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .collect();
    !titled.is_empty() && titled.iter().all(|title| is_start_page_title(title))
}

/// Extract the local target path from a Windows `.lnk` (MS-SHLLINK) shortcut without
/// spawning a shell or requiring COM, so custom Start Menu / Desktop Studio shortcuts
/// are discovered alongside registry and Versions folders.
fn shortcut_local_target(bytes: &[u8]) -> Option<PathBuf> {
    if bytes.len() < 76 {
        return None;
    }
    let header_size = u32::from_le_bytes(bytes[0..4].try_into().ok()?);
    if header_size != 0x4c {
        return None;
    }
    let flags = u32::from_le_bytes(bytes[20..24].try_into().ok()?);
    let has_id_list = (flags & 0x01) != 0;
    let has_link_info = (flags & 0x02) != 0;
    if !has_link_info {
        return None;
    }
    let mut offset = 76usize;
    if has_id_list {
        if offset + 2 > bytes.len() {
            return None;
        }
        let id_list_len = u16::from_le_bytes(bytes[offset..offset + 2].try_into().ok()?) as usize;
        offset = offset.checked_add(2)?.checked_add(id_list_len)?;
    }
    if offset + 28 > bytes.len() {
        return None;
    }
    let link_info_size = u32::from_le_bytes(bytes[offset..offset + 4].try_into().ok()?) as usize;
    let link_info_header_size =
        u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().ok()?) as usize;
    let link_info_flags = u32::from_le_bytes(bytes[offset + 8..offset + 12].try_into().ok()?);
    if link_info_size < 28 || offset + link_info_size > bytes.len() || (link_info_flags & 0x01) == 0 {
        return None;
    }
    let block = &bytes[offset..offset + link_info_size];
    if link_info_header_size >= 0x24 && block.len() >= 32 {
        let unicode_off = u32::from_le_bytes(block[28..32].try_into().ok()?) as usize;
        if unicode_off > 0 && unicode_off + 2 <= block.len() {
            let mut units = Vec::new();
            let mut pos = unicode_off;
            while pos + 1 < block.len() {
                let unit = u16::from_le_bytes([block[pos], block[pos + 1]]);
                if unit == 0 {
                    break;
                }
                units.push(unit);
                pos += 2;
            }
            let text = String::from_utf16_lossy(&units);
            if !text.is_empty() {
                return Some(PathBuf::from(text));
            }
        }
    }
    let ansi_off = u32::from_le_bytes(block[16..20].try_into().ok()?) as usize;
    if ansi_off == 0 || ansi_off >= block.len() {
        return None;
    }
    let end = block[ansi_off..].iter().position(|&b| b == 0)?;
    let text = String::from_utf8_lossy(&block[ansi_off..ansi_off + end]).into_owned();
    (!text.is_empty()).then(|| PathBuf::from(text))
}

fn is_studio_program(path: &Path) -> bool {
    path.is_absolute()
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(STUDIO_PROGRAM))
}

/// The program named by the `roblox-studio` protocol's open command, which
/// reads `"C:\...\RobloxStudioBeta.exe" %1`. Anything but Studio itself is refused.
/// When the command points to Roblox's installer/launcher inside a version folder,
/// resolve the sibling `RobloxStudioBeta.exe` if present.
fn program_from_command(command: &str) -> Option<PathBuf> {
    let command = command.trim();
    let program = if let Some(rest) = command.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        // ASCII lowercasing keeps every byte where it was.
        let end = command.to_ascii_lowercase().find(".exe")? + ".exe".len();
        &command[..end]
    };
    let program = PathBuf::from(program);
    is_studio_program(&program).then_some(program)
}

/// If a Roblox registry command or path points to `RobloxStudioInstaller.exe` or
/// `RobloxStudioLauncherBeta.exe`, return the sibling `RobloxStudioBeta.exe` path.
fn sibling_studio_from_command(command: &str) -> Option<PathBuf> {
    let command = command.trim();
    let raw = if let Some(rest) = command.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        let end = command.to_ascii_lowercase().find(".exe")? + ".exe".len();
        &command[..end]
    };
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return None;
    }
    let name = path.file_name()?.to_str()?;
    if name.eq_ignore_ascii_case("RobloxStudioInstaller.exe")
        || name.eq_ignore_ascii_case("RobloxStudioLauncherBeta.exe")
    {
        return Some(path.parent()?.join(STUDIO_PROGRAM));
    }
    None
}

/// Every installed Studio executable under a `Versions` folder (one subfolder per version).
fn versions_programs(versions: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(versions) else {
        return Vec::new();
    };
    entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path().join(STUDIO_PROGRAM))
        .filter(|program| std::fs::metadata(program).is_ok_and(|meta| meta.is_file()))
        .collect()
}

/// Choose the newest Studio installation across all discovered locations:
/// highest PE FileVersion first, then newest modification time, then the
/// registered `roblox-studio:` protocol target on an exact tie.
fn select_newest_program(candidates: Vec<StudioCandidate>) -> Option<PathBuf> {
    candidates
        .into_iter()
        .max_by_key(|candidate| (candidate.version, candidate.modified, candidate.registered))
        .map(|candidate| candidate.path)
}

fn candidate_for(path: PathBuf, registered: bool) -> Option<StudioCandidate> {
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(target_os = "windows")]
    let version = platform::file_version(&path);
    #[cfg(not(target_os = "windows"))]
    let version = None;
    Some(StudioCandidate {
        path,
        version,
        modified: metadata.modified().unwrap_or(UNIX_EPOCH),
        registered,
    })
}

/// The newest Studio under a single `Versions` folder.
#[cfg(test)]
fn newest_program(versions: &Path) -> Option<PathBuf> {
    let candidates = versions_programs(versions)
        .into_iter()
        .filter_map(|program| candidate_for(program, false))
        .collect();
    select_newest_program(candidates)
}

/// Windows counts process start times in 100 ns steps from 1601.
fn filetime_ms(low: u32, high: u32) -> Option<u64> {
    const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
    let ticks = (u64::from(high) << 32) | u64::from(low);
    ticks.checked_sub(UNIX_EPOCH_TICKS).map(|since| since / 10_000)
}

/// A Studio that was already open when the plugin file was written has not
/// loaded it. A start time that cannot be read is not held against anyone.
fn needs_restart(plugin_written_ms: Option<u64>, started_ms: &[Option<u64>]) -> bool {
    let Some(written) = plugin_written_ms else {
        return false;
    };
    !started_ms.is_empty()
        && started_ms
            .iter()
            .all(|started| started.is_some_and(|at| at < written))
}

#[cfg(target_os = "windows")]
fn find_studio_program() -> Option<PathBuf> {
    let mut by_path: std::collections::HashMap<String, StudioCandidate> =
        std::collections::HashMap::new();
    let mut consider = |program: PathBuf, registered: bool| {
        let key = program.to_string_lossy().to_ascii_lowercase();
        if let Some(existing) = by_path.get_mut(&key) {
            existing.registered |= registered;
            return;
        }
        if let Some(candidate) = candidate_for(program, registered) {
            by_path.insert(key, candidate);
        }
    };

    for command in platform::protocol_commands() {
        if let Some(program) = program_from_command(&command) {
            consider(program, true);
        } else if let Some(sibling) = sibling_studio_from_command(&command) {
            consider(sibling, true);
        }
    }
    for program in platform::environment_studio_programs() {
        if is_studio_program(&program) {
            consider(program, true);
        }
    }
    for folder in platform::uninstall_install_locations() {
        let program = folder.join(STUDIO_PROGRAM);
        if is_studio_program(&program) {
            consider(program, true);
        }
    }
    for shortcut in [
        std::env::var_os("APPDATA")
            .map(|root| PathBuf::from(root).join(r"Microsoft\Windows\Start Menu\Programs\Roblox\Roblox Studio.lnk")),
        std::env::var_os("ProgramData")
            .map(|root| PathBuf::from(root).join(r"Microsoft\Windows\Start Menu\Programs\Roblox\Roblox Studio.lnk")),
        std::env::var_os("USERPROFILE")
            .map(|root| PathBuf::from(root).join(r"Desktop\Roblox Studio.lnk")),
        std::env::var_os("PUBLIC")
            .map(|root| PathBuf::from(root).join(r"Desktop\Roblox Studio.lnk")),
    ]
    .into_iter()
    .flatten()
    {
        if let Ok(bytes) = std::fs::read(&shortcut) {
            if let Some(target) = shortcut_local_target(&bytes) {
                if is_studio_program(&target) {
                    consider(target, true);
                } else if let Some(sibling) = sibling_studio_from_command(&target.to_string_lossy()) {
                    consider(sibling, true);
                }
            }
        }
    }
    for root in ["LOCALAPPDATA", "ProgramFiles(x86)", "ProgramFiles"]
        .iter()
        .filter_map(std::env::var_os)
    {
        let root_path = PathBuf::from(root);
        for program in versions_programs(&root_path.join("Roblox").join("Versions")) {
            consider(program, false);
        }
        // Roblox Studio Mod Manager installs Studio under %LOCALAPPDATA%\Roblox Studio.
        let mod_manager = root_path.join("Roblox Studio");
        consider(mod_manager.join(STUDIO_PROGRAM), false);
        for program in versions_programs(&mod_manager.join("Versions")) {
            consider(program, false);
        }
    }
    select_newest_program(by_path.into_values().collect())
}

/// Skip non-activatable overlays, floating tool palettes (without APPWINDOW),
/// and zero-area helper windows that Qt/CEF keep visible behind Studio.
fn is_focusable_window(ex_style: u32, iconic: bool, width: i32, height: i32) -> bool {
    const EX_TOOLWINDOW: u32 = 0x0000_0080;
    const EX_APPWINDOW: u32 = 0x0004_0000;
    const EX_NOACTIVATE: u32 = 0x0800_0000;
    if (ex_style & EX_NOACTIVATE) != 0 {
        return false;
    }
    if (ex_style & EX_TOOLWINDOW) != 0 && (ex_style & EX_APPWINDOW) == 0 {
        return false;
    }
    iconic || (width > 0 && height > 0)
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{filetime_ms, is_focusable_window, parse_version_text, FileVersion, STUDIO_PROGRAM};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_SUCCESS, FALSE, FILETIME, HWND, LPARAM, RECT, TRUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
    };
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ,
        RRF_RT_REG_SZ,
    };
    use windows_sys::Win32::System::Threading::{
        AttachThreadInput, GetCurrentThreadId, GetProcessTimes, OpenProcess,
        QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, EnumWindows, FlashWindowEx,
        GetForegroundWindow, GetLastActivePopup, GetWindow, GetWindowLongW, GetWindowRect,
        GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        SetForegroundWindow, ShowWindow, SwitchToThisWindow, FLASHWINFO, FLASHW_TIMERNOFG,
        FLASHW_TRAY, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, SW_RESTORE, SW_SHOW, WS_CAPTION,
    };

    pub struct StudioWindow {
        handle: HWND,
        pub process_id: u32,
        primary: bool,
        pub title: String,
    }

    fn is_studio_process(process_id: u32) -> bool {
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, process_id);
            if process.is_null() {
                return false;
            }

            let mut image_path = [0u16; 32_768];
            let mut length = image_path.len() as u32;
            let queried =
                QueryFullProcessImageNameW(process, 0, image_path.as_mut_ptr(), &mut length) != 0;
            let _ = CloseHandle(process);
            if !queried {
                return false;
            }

            String::from_utf16_lossy(&image_path[..length as usize])
                .rsplit(|character| character == '\\' || character == '/')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case(STUDIO_PROGRAM))
        }
    }

    unsafe extern "system" fn collect_studio_window(handle: HWND, data: LPARAM) -> i32 {
        unsafe {
            if IsWindowVisible(handle) == 0 || !GetWindow(handle, GW_OWNER).is_null() {
                return TRUE;
            }

            let iconic = IsIconic(handle) != 0;
            let ex_style = GetWindowLongW(handle, GWL_EXSTYLE) as u32;
            let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            let _ = GetWindowRect(handle, &mut rect);
            if !is_focusable_window(ex_style, iconic, rect.right - rect.left, rect.bottom - rect.top) {
                return TRUE;
            }

            let mut process_id = 0;
            if GetWindowThreadProcessId(handle, &mut process_id) == 0
                || process_id == 0
                || !is_studio_process(process_id)
            {
                return TRUE;
            }

            let style = GetWindowLongW(handle, GWL_STYLE) as u32;
            let title_len = GetWindowTextLengthW(handle);
            let title = if title_len > 0 {
                let mut buf = vec![0u16; (title_len as usize).min(512) + 1];
                let copied = GetWindowTextW(handle, buf.as_mut_ptr(), buf.len() as i32);
                if copied > 0 {
                    String::from_utf16_lossy(&buf[..copied as usize])
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            let primary = (style & WS_CAPTION) != 0 && !title.is_empty();
            (*(data as *mut Vec<StudioWindow>)).push(StudioWindow {
                handle,
                process_id,
                primary,
                title,
            });
            TRUE
        }
    }

    /// Studio's visible, activatable top-level windows: titled main windows first,
    /// then any fallback windows, preserving front-to-back Z-order in each group.
    pub fn studio_windows() -> Vec<StudioWindow> {
        let mut windows: Vec<StudioWindow> = Vec::new();
        unsafe {
            EnumWindows(
                Some(collect_studio_window),
                &mut windows as *mut Vec<StudioWindow> as LPARAM,
            );
        }
        windows.sort_by_key(|window| !window.primary);
        windows
    }

    fn is_foreground_process(process_id: u32) -> bool {
        unsafe {
            let foreground = GetForegroundWindow();
            let mut foreground_process_id = 0;
            !foreground.is_null()
                && GetWindowThreadProcessId(foreground, &mut foreground_process_id) != 0
                && foreground_process_id == process_id
        }
    }

    fn focus_target(handle: HWND) -> HWND {
        unsafe {
            let popup = GetLastActivePopup(handle);
            if !popup.is_null() && popup != handle && IsWindowVisible(popup) != 0 {
                popup
            } else {
                handle
            }
        }
    }

    fn flash_taskbar(handle: HWND) {
        unsafe {
            let mut info = FLASHWINFO {
                cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                hwnd: handle,
                dwFlags: FLASHW_TRAY | FLASHW_TIMERNOFG,
                uCount: 3,
                dwTimeout: 0,
            };
            let _ = FlashWindowEx(&mut info);
        }
    }

    pub fn focus(window: &StudioWindow) -> Result<(), String> {
        unsafe {
            let target = focus_target(window.handle);
            let _ = AllowSetForegroundWindow(window.process_id);
            if IsIconic(window.handle) != 0 {
                ShowWindow(window.handle, SW_RESTORE);
            }
            if target != window.handle && IsIconic(target) != 0 {
                ShowWindow(target, SW_RESTORE);
            }
            if SetForegroundWindow(target) != 0 || is_foreground_process(window.process_id) {
                return Ok(());
            }

            // Commands from WebView2 run on a background thread; temporarily attaching
            // to the foreground and target input queues lets Windows hand off focus.
            let current_thread = GetCurrentThreadId();
            let foreground = GetForegroundWindow();
            let foreground_thread = if !foreground.is_null() {
                GetWindowThreadProcessId(foreground, null_mut())
            } else {
                0
            };
            let target_thread = GetWindowThreadProcessId(target, null_mut());
            let attached_fg = foreground_thread != 0
                && foreground_thread != current_thread
                && AttachThreadInput(current_thread, foreground_thread, TRUE) != 0;
            let attached_target = target_thread != 0
                && target_thread != current_thread
                && target_thread != foreground_thread
                && AttachThreadInput(current_thread, target_thread, TRUE) != 0;

            let _ = BringWindowToTop(target);
            if IsIconic(target) != 0 {
                ShowWindow(target, SW_RESTORE);
            } else {
                ShowWindow(target, SW_SHOW);
            }
            let focused = SetForegroundWindow(target) != 0;

            if attached_target {
                let _ = AttachThreadInput(current_thread, target_thread, FALSE);
            }
            if attached_fg {
                let _ = AttachThreadInput(current_thread, foreground_thread, FALSE);
            }
            if focused || is_foreground_process(window.process_id) {
                return Ok(());
            }

            // Last-resort Alt+Tab style switch; if UIPI (e.g. elevated Studio) still
            // blocks activation, flash Studio on the taskbar so the user can click it.
            SwitchToThisWindow(target, TRUE);
            if is_foreground_process(window.process_id) {
                return Ok(());
            }
            flash_taskbar(window.handle);
        }

        Err("Roblox Studio is open, but Windows didn’t bring it forward. Click Roblox Studio on your taskbar to switch to it.".into())
    }

    pub fn focus_any(windows: &[StudioWindow]) -> Result<(), String> {
        let mut last_error = None;
        for window in windows {
            match focus(window) {
                Ok(()) => return Ok(()),
                Err(error) => last_error = Some(error),
            }
        }
        Err(last_error.unwrap_or_else(|| {
            "Roblox Studio is not open, or its window could not be found.".into()
        }))
    }

    /// When a process started, in Unix milliseconds.
    pub fn started_ms(process_id: u32) -> Option<u64> {
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, process_id);
            if process.is_null() {
                return None;
            }
            let empty = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut created, mut exited, mut kernel, mut user) = (empty, empty, empty, empty);
            let read = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) != 0;
            let _ = CloseHandle(process);
            if !read {
                return None;
            }
            filetime_ms(created.dwLowDateTime, created.dwHighDateTime)
        }
    }

    fn query_version_string(data: &[u8], sub_block: &str) -> Option<String> {
        let wide: Vec<u16> = sub_block.encode_utf16().chain(Some(0)).collect();
        let mut ptr = null_mut();
        let mut len = 0u32;
        if unsafe { VerQueryValueW(data.as_ptr().cast(), wide.as_ptr(), &mut ptr, &mut len) } == 0
            || ptr.is_null()
            || len == 0
        {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u16, len as usize) };
        let text = String::from_utf16_lossy(slice);
        let trimmed = text.trim_end_matches('\0').trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    /// PE file version of an executable. Prefers StringFileInfo `FileVersion` (which keeps
    /// Studio's full 32-bit build number, e.g. `0, 749, 0, 7491426`) and falls back to
    /// `VS_FIXEDFILEINFO` (whose 4th field wraps at 16 bits).
    pub fn file_version(path: &Path) -> Option<FileVersion> {
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut handle = 0u32;
        let size = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), &mut handle) };
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if unsafe { GetFileVersionInfoW(wide.as_ptr(), 0, size, data.as_mut_ptr().cast()) } == 0 {
            return None;
        }

        // Try StringFileInfo FileVersion using the binary's translation table first.
        let trans_key: Vec<u16> = "\\VarFileInfo\\Translation\0".encode_utf16().collect();
        let mut trans_ptr = null_mut();
        let mut trans_len = 0u32;
        if unsafe { VerQueryValueW(data.as_ptr().cast(), trans_key.as_ptr(), &mut trans_ptr, &mut trans_len) } != 0
            && !trans_ptr.is_null()
            && (trans_len as usize) >= 4
        {
            let pair = unsafe { std::slice::from_raw_parts(trans_ptr as *const u16, 2) };
            let sub = format!("\\StringFileInfo\\{:04x}{:04x}\\FileVersion", pair[0], pair[1]);
            if let Some(version) = query_version_string(&data, &sub).and_then(|text| parse_version_text(&text)) {
                return Some(version);
            }
        }
        if let Some(version) = query_version_string(&data, "\\StringFileInfo\\040904b0\\FileVersion")
            .and_then(|text| parse_version_text(&text))
        {
            return Some(version);
        }

        let sub_block: [u16; 2] = [b'\\' as u16, 0];
        let mut info_ptr = null_mut();
        let mut info_len = 0u32;
        if unsafe { VerQueryValueW(data.as_ptr().cast(), sub_block.as_ptr(), &mut info_ptr, &mut info_len) } == 0
            || info_ptr.is_null()
            || (info_len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        let info = unsafe { &*(info_ptr as *const VS_FIXEDFILEINFO) };
        if info.dwSignature != 0xFEEF_04BD {
            return None;
        }
        let version = (
            u64::from(info.dwFileVersionMS >> 16),
            u64::from(info.dwFileVersionMS & 0xFFFF),
            u64::from(info.dwFileVersionLS >> 16),
            u64::from(info.dwFileVersionLS & 0xFFFF),
        );
        (version != (0, 0, 0, 0)).then_some(version)
    }

    fn read_registry_string(hive: HKEY, subkey: &str, value_name: Option<&str>) -> Option<String> {
        let key: Vec<u16> = subkey.encode_utf16().chain(Some(0)).collect();
        let value_wide: Option<Vec<u16>> =
            value_name.map(|name| name.encode_utf16().chain(Some(0)).collect());
        let mut buffer = [0u16; 2_048];
        let mut bytes = std::mem::size_of_val(&buffer) as u32;
        let status = unsafe {
            RegGetValueW(
                hive,
                key.as_ptr(),
                value_wide.as_ref().map_or(null(), |wide| wide.as_ptr()),
                RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
                null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut bytes,
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let length = (bytes as usize / 2).min(buffer.len());
        let text = String::from_utf16_lossy(&buffer[..length]);
        let trimmed = text.trim_end_matches('\0').trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    /// What Windows runs for a `roblox-studio:` link across current-user and machine registrations.
    pub fn protocol_commands() -> Vec<String> {
        [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
            .into_iter()
            .filter_map(|hive| {
                read_registry_string(hive, "Software\\Classes\\roblox-studio\\shell\\open\\command", None)
            })
            .collect()
    }

    /// Studio's registered `InstallLocation` folders from Windows Uninstall entries.
    pub fn uninstall_install_locations() -> Vec<PathBuf> {
        [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
            .into_iter()
            .filter_map(|hive| {
                read_registry_string(
                    hive,
                    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\roblox-studio",
                    Some("InstallLocation"),
                )
            })
            .map(PathBuf::from)
            .collect()
    }

    /// Studio executables recorded in Roblox's own Environments registry key
    /// (`clientExe` and the folder containing the default `RobloxStudioInstaller.exe`).
    pub fn environment_studio_programs() -> Vec<PathBuf> {
        let mut results = Vec::new();
        for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            let subkey = "Software\\ROBLOX Corporation\\Environments\\roblox-studio";
            if let Some(client) = read_registry_string(hive, subkey, Some("clientExe")) {
                results.push(PathBuf::from(client));
            }
            if let Some(installer) = read_registry_string(hive, subkey, None) {
                if let Some(parent) = Path::new(&installer).parent() {
                    results.push(parent.join(STUDIO_PROGRAM));
                }
            }
        }
        results
    }
}

/// Bring the connected Roblox Studio process to the foreground after its
/// plugin has selected an instance.
#[tauri::command]
pub fn focus_roblox_studio() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let windows = platform::studio_windows();
        if windows.is_empty() {
            return Err("Roblox Studio is not open, or its window could not be found.".into());
        }
        platform::focus_any(&windows)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("Bringing Roblox Studio to the foreground is currently supported on Windows only.".into())
    }
}

/// A Studio that was just started shows no window for a few seconds. A second
/// press in that time must not start a second one.
#[cfg(target_os = "windows")]
static LAST_LAUNCH: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
#[cfg(target_os = "windows")]
const LAUNCH_GRACE: std::time::Duration = std::time::Duration::from_secs(20);

/// Bring an open Studio forward, or start it. Takes nothing from the webview:
/// the program is looked up here, must be Studio itself, and is started
/// directly with no shell and no arguments. Answers "focused", "started" or
/// "starting".
#[tauri::command(async)]
pub fn open_roblox_studio() -> Result<&'static str, String> {
    #[cfg(target_os = "windows")]
    {
        let windows = platform::studio_windows();
        if !windows.is_empty() {
            return platform::focus_any(&windows).map(|_| "focused");
        }
        let mut last_launch = LAST_LAUNCH.lock().unwrap();
        if last_launch.is_some_and(|at| at.elapsed() < LAUNCH_GRACE) {
            return Ok("starting");
        }
        let program = find_studio_program()
            .ok_or("Roblox Studio isn’t installed on this computer.")?;
        let mut command = std::process::Command::new(&program);
        if let Some(folder) = program.parent() {
            command.current_dir(folder);
        }
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|error| format!("Roblox Studio could not be started: {error}"))?;
        *last_launch = Some(std::time::Instant::now());
        Ok("started")
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("Starting Roblox Studio is currently supported on Windows only.".into())
    }
}

/// Whether Studio is installed, open, and has had the chance to load the
/// installed plugin. Read-only.
#[tauri::command(async)]
pub fn roblox_studio_state() -> Result<StudioAppState, String> {
    #[cfg(target_os = "windows")]
    {
        let windows = platform::studio_windows();
        let mut processes: Vec<u32> = windows.iter().map(|window| window.process_id).collect();
        processes.sort_unstable();
        processes.dedup();
        let running = !processes.is_empty();
        let titles: Vec<&str> = windows.iter().map(|window| window.title.as_str()).collect();
        let start_page_only = running && is_start_page_only(&titles);
        let started: Vec<Option<u64>> = processes.iter().map(|id| platform::started_ms(*id)).collect();
        let plugin_written = crate::studio_plugin::installed_plugin_written()
            .and_then(|written| written.duration_since(UNIX_EPOCH).ok())
            .map(|since| since.as_millis() as u64);
        Ok(StudioAppState {
            installed: running || find_studio_program().is_some(),
            running,
            needs_restart: needs_restart(plugin_written, &started),
            start_page_only,
        })
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("Roblox Studio can only be looked for on Windows.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn only_studio_itself_is_read_out_of_the_protocol_command() {
        let studio = r#"C:\Users\me\AppData\Local\Roblox\Versions\version-7f4f\RobloxStudioBeta.exe"#;
        assert_eq!(
            program_from_command(&format!(r#""{studio}" %1"#)),
            Some(PathBuf::from(studio))
        );
        assert_eq!(
            program_from_command(&format!("  {studio} %1")),
            Some(PathBuf::from(studio)),
            "an unquoted command ends at .exe"
        );
        assert_eq!(
            program_from_command(r#""C:\Roblox\robloxstudiobeta.EXE""#),
            Some(PathBuf::from(r#"C:\Roblox\robloxstudiobeta.EXE"#)),
            "Windows file names ignore case"
        );
        for refused in [
            r#""C:\Windows\System32\cmd.exe" /c "C:\Roblox\RobloxStudioBeta.exe""#,
            r#""C:\Roblox\Versions\version-1\RobloxStudioInstaller.exe" %1"#,
            r#""RobloxStudioBeta.exe" %1"#,
            r#"cmd /c C:\Roblox\RobloxStudioBeta.exe"#,
            r#"C:\Roblox\RobloxStudioBeta"#,
            "",
        ] {
            assert_eq!(program_from_command(refused), None, "{refused} should be refused");
        }
    }

    #[test]
    fn the_newest_installed_studio_is_chosen() {
        let versions = std::env::temp_dir().join(format!(
            "wright-studio-app-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let write = |folder: &str, file: &str, age_secs: u64| {
            let directory = versions.join(folder);
            std::fs::create_dir_all(&directory).unwrap();
            let path = directory.join(file);
            std::fs::write(&path, b"studio").unwrap();
            let written = std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs);
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(written)
                .unwrap();
        };
        assert_eq!(newest_program(&versions), None, "a missing folder holds no Studio");
        write("version-old", STUDIO_PROGRAM, 9_000);
        write("version-new", STUDIO_PROGRAM, 60);
        write("version-older", STUDIO_PROGRAM, 90_000);
        write("version-player", "RobloxPlayerBeta.exe", 1);
        std::fs::write(versions.join("version-zipped.zip"), b"zip").unwrap();
        // A folder that only looks like the program is not one.
        std::fs::create_dir_all(versions.join("version-folder").join(STUDIO_PROGRAM)).unwrap();

        let chosen = newest_program(&versions);
        let _ = std::fs::remove_dir_all(&versions);
        assert_eq!(chosen, Some(versions.join("version-new").join(STUDIO_PROGRAM)));
    }

    #[test]
    fn a_studio_opened_before_the_plugin_was_written_needs_a_restart() {
        assert!(needs_restart(Some(2_000), &[Some(1_000)]));
        assert!(needs_restart(Some(2_000), &[Some(1_000), Some(1_500)]));
        assert!(!needs_restart(Some(2_000), &[Some(1_000), Some(3_000)]), "one window opened since is enough");
        assert!(!needs_restart(Some(2_000), &[Some(3_000)]));
        assert!(!needs_restart(Some(2_000), &[]), "a closed Studio needs no restart");
        assert!(!needs_restart(None, &[Some(1_000)]), "no plugin file, nothing to load");
        assert!(!needs_restart(Some(2_000), &[None]), "an unreadable start time is not held against Studio");
    }

    #[test]
    fn process_times_convert_to_unix_milliseconds() {
        let ticks = |value: u64| (value as u32, (value >> 32) as u32);
        let (low, high) = ticks(116_444_736_000_000_000);
        assert_eq!(filetime_ms(low, high), Some(0));
        let (low, high) = ticks(116_444_736_000_000_000 + 10_000_000);
        assert_eq!(filetime_ms(low, high), Some(1_000));
        assert_eq!(filetime_ms(0, 0), None, "a time before 1970 is no start time");
    }

    #[test]
    fn non_activatable_tool_and_empty_helper_windows_are_skipped() {
        assert!(is_focusable_window(0x0000_0100, false, 1280, 720));
        assert!(is_focusable_window(0x0000_0100, true, 0, 0), "minimized main windows stay focusable");
        assert!(!is_focusable_window(0x0800_0180, false, 640, 480), "WS_EX_NOACTIVATE helpers are skipped");
        assert!(!is_focusable_window(0x0000_0080, false, 300, 200), "floating tool windows are skipped");
        assert!(is_focusable_window(0x0004_0080, false, 300, 200), "explicit APPWINDOW windows remain focusable");
        assert!(!is_focusable_window(0x0000_0100, false, 0, 0), "zero-area helper windows are skipped");
    }

    #[test]
    fn higher_file_version_beats_stale_registry_and_newer_mtime() {
        let older_time = UNIX_EPOCH + std::time::Duration::from_secs(1_000);
        let newer_time = UNIX_EPOCH + std::time::Duration::from_secs(2_000);
        let chosen = select_newest_program(vec![
            StudioCandidate {
                path: PathBuf::from(r#"C:\old\RobloxStudioBeta.exe"#),
                version: Some((0, 620, 0, 6200100)),
                modified: newer_time,
                registered: true,
            },
            StudioCandidate {
                path: PathBuf::from(r#"C:\new\RobloxStudioBeta.exe"#),
                version: Some((0, 749, 0, 7491426)),
                modified: older_time,
                registered: false,
            },
        ]);
        assert_eq!(chosen, Some(PathBuf::from(r#"C:\new\RobloxStudioBeta.exe"#)));

        let tie = select_newest_program(vec![
            StudioCandidate {
                path: PathBuf::from(r#"C:\unregistered\RobloxStudioBeta.exe"#),
                version: Some((0, 749, 0, 7491426)),
                modified: newer_time,
                registered: false,
            },
            StudioCandidate {
                path: PathBuf::from(r#"C:\registered\RobloxStudioBeta.exe"#),
                version: Some((0, 749, 0, 7491426)),
                modified: newer_time,
                registered: true,
            },
        ]);
        assert_eq!(tie, Some(PathBuf::from(r#"C:\registered\RobloxStudioBeta.exe"#)));
    }

    #[test]
    fn parses_studio_file_version_strings() {
        assert_eq!(parse_version_text("0, 749, 0, 7491426"), Some((0, 749, 0, 7491426)));
        assert_eq!(parse_version_text("0.751.0.7511598"), Some((0, 751, 0, 7511598)));
        assert_eq!(parse_version_text("0, 0, 0, 0"), None);
        assert_eq!(parse_version_text(""), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn reads_pe_file_version_from_windows_binary() {
        let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let kernel32 = PathBuf::from(system_root).join("System32").join("kernel32.dll");
        assert!(platform::file_version(&kernel32).is_some(), "kernel32.dll has a PE file version");
    }

    #[test]
    fn start_page_detection_distinguishes_start_page_from_open_places() {
        assert!(is_start_page_only(&["Roblox Studio"]));
        assert!(is_start_page_only(&["Roblox Studio", ""]));
        assert!(!is_start_page_only(&["MyGame - Roblox Studio"]));
        assert!(!is_start_page_only(&["Roblox Studio", "Baseplate - Roblox Studio"]));
        assert!(!is_start_page_only(&[]));
    }

    #[test]
    fn parses_local_target_from_windows_shortcut() {
        let target = br#"C:\Users\me\AppData\Local\Roblox\Versions\version-abc\RobloxStudioBeta.exe"#;
        let mut link = vec![0u8; 76];
        link[0..4].copy_from_slice(&0x4cu32.to_le_bytes());
        link[20..24].copy_from_slice(&0x02u32.to_le_bytes()); // HasLinkInfo only
        let mut info = vec![0u8; 28];
        let local_off = info.len() as u32;
        info.extend_from_slice(target);
        info.push(0);
        let info_len = info.len() as u32;
        info[0..4].copy_from_slice(&info_len.to_le_bytes());
        info[4..8].copy_from_slice(&28u32.to_le_bytes());
        info[8..12].copy_from_slice(&1u32.to_le_bytes()); // VolumeIDAndLocalBasePath
        info[16..20].copy_from_slice(&local_off.to_le_bytes());
        link.extend_from_slice(&info);
        assert_eq!(
            shortcut_local_target(&link),
            Some(PathBuf::from(String::from_utf8_lossy(target).as_ref()))
        );
    }
}
