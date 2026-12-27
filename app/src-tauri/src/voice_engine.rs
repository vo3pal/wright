//! The speech model behind dictation: where its files come from, how they are
//! checked, and text for a piece of sound. Nothing here knows about Tauri, so
//! it is tested on its own.
//!
//! The model is Moonshine v2 Small Streaming (English, MIT), in the single-file
//! frontend layout that `transcribe-rs` 0.3.12 loads. It is fetched from the
//! author's server only, never through a redirect, and every file must match
//! the SHA-256 pinned here before it is given its real name.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use transcribe_rs::onnx::moonshine::{MoonshineStreamingParams, StreamingModel};
use transcribe_rs::onnx::Quantization;

/// The folder under Wright's local data that holds the model.
pub const MODEL_FOLDER: &str = "moonshine-small-streaming-en";
const MODEL_SOURCE: &str = "https://download.moonshine.ai/model/small-streaming-en/quantized/";

pub struct ModelFile {
    pub name: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

/// Read from the server on 2026-12-13 (its files are dated 2026-08-01).
pub const MODEL_FILES: [ModelFile; 7] = [
    ModelFile { name: "adapter.ort", bytes: 2_867_424, sha256: "d8493e0ac76a198b309a8be6f74b3101e235f773ffe5d6b378278cd7e4177992" },
    ModelFile { name: "cross_kv.ort", bytes: 5_298_736, sha256: "6e57d1361717e00d73336a0c3beafedae784b1e537905ad253dee33db4007466" },
    ModelFile { name: "decoder_kv.ort", bytes: 81_435_904, sha256: "d5adfcfaa6e582144791f1568bd0f683852c7bfbb8c79acad97499da05e4ffcf" },
    ModelFile { name: "encoder.ort", bytes: 43_853_224, sha256: "3b21d02eff6aa5651524ada4271d37c1d7bba4eb3d256415074f2cfdbaeb526a" },
    ModelFile { name: "frontend.ort", bytes: 30_984_200, sha256: "e086451043c1c8652a9614e4a4a81d5807221b611584a3cf31f73779d5900003" },
    ModelFile { name: "streaming_config.json", bytes: 512, sha256: "26f02b6afb22d60871a5efd85c3d38e569cc0ddb6c5eb6e93d3260152ae8a47a" },
    ModelFile { name: "tokenizer.bin", bytes: 249_974, sha256: "6884b35fd6377d4c4d32336a0bc152f36b64d1e45b6503683cdc238250a8472d" },
];

pub const SAMPLE_RATE: usize = 16_000;
/// The app sends pieces of 12 s or less; longer than this is refused.
pub const MAX_PIECE_SECONDS: usize = 30;
/// Sound shorter than this comes back as a made-up word ("you"), so it is answered with nothing.
const MIN_PIECE_SAMPLES: usize = SAMPLE_RATE / 2;
/// Room left on the drive after the download, beyond the files themselves.
const DISK_MARGIN: u64 = 64 * 1024 * 1024;
/// More threads barely help (measured: 2 threads 6.3x real time, 6 threads 7.2x) and Studio wants the rest.
const MAX_THREADS: usize = 4;

/// What the app's side reads: a code to act on and a sentence to show.
#[derive(Debug, Clone, Serialize)]
pub struct VoiceError {
    pub code: &'static str,
    pub message: String,
}

impl VoiceError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

fn disk(error: io::Error) -> VoiceError {
    // ERROR_HANDLE_DISK_FULL and ERROR_DISK_FULL.
    if matches!(error.raw_os_error(), Some(39) | Some(112)) {
        VoiceError::new("disk_full", "The drive filled up while the speech model was being saved.")
    } else {
        VoiceError::new("failed", format!("The speech model's files could not be written: {error}"))
    }
}

fn network(error: impl std::fmt::Display) -> VoiceError {
    VoiceError::new("network", format!("The speech model could not be downloaded: {error}. What was downloaded is kept."))
}

pub fn total_bytes() -> u64 {
    MODEL_FILES.iter().map(|file| file.bytes).sum()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelStatus {
    /// Every file is there with the size it should have. Their contents were checked when they were downloaded.
    pub ready: bool,
    pub received_bytes: u64,
    pub total_bytes: u64,
}

fn length(path: &Path) -> Option<u64> {
    fs::metadata(path).ok().filter(|meta| meta.is_file()).map(|meta| meta.len())
}

fn part_path(dir: &Path, file: &ModelFile) -> std::path::PathBuf {
    dir.join(format!("{}.part", file.name))
}

pub fn status(dir: &Path) -> ModelStatus {
    let mut ready = true;
    let mut received_bytes = 0;
    for file in &MODEL_FILES {
        if length(&dir.join(file.name)) == Some(file.bytes) {
            received_bytes += file.bytes;
        } else {
            ready = false;
            received_bytes += length(&part_path(dir, file)).unwrap_or(0).min(file.bytes);
        }
    }
    ModelStatus { ready, received_bytes, total_bytes: total_bytes() }
}

fn sha256_of(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0_u8; 256 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn verified(path: &Path, file: &ModelFile) -> bool {
    length(path) == Some(file.bytes) && sha256_of(path).map(|hash| hash == file.sha256).unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut free = 0_u64;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(free)
}

#[cfg(not(target_os = "windows"))]
fn free_bytes(_dir: &Path) -> Option<u64> {
    None
}

/// Fetch one file into `<name>.part`, carrying on from what is already there,
/// then check it and give it its name. `progress` hears this file's bytes so far.
fn fetch(
    client: &reqwest::blocking::Client,
    source: &str,
    dir: &Path,
    file: &ModelFile,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64),
) -> Result<(), VoiceError> {
    let part = part_path(dir, file);
    let mut have = length(&part).unwrap_or(0);
    if have > file.bytes {
        fs::remove_file(&part).map_err(disk)?;
        have = 0;
    }
    if have < file.bytes {
        let mut request = client.get(format!("{source}{}", file.name));
        if have > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let mut response = request.send().map_err(network)?;
        let status = response.status();
        let mut out = if have > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT {
            OpenOptions::new().append(true).open(&part).map_err(disk)?
        } else if status == reqwest::StatusCode::OK {
            // The server sent the whole file again: start it over.
            have = 0;
            File::create(&part).map_err(disk)?
        } else if status.is_redirection() {
            return Err(network("the server answered with a redirect, which Wright does not follow"));
        } else {
            return Err(network(format!("the server answered {status} for {}", file.name)));
        };
        let mut buffer = vec![0_u8; 64 * 1024];
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(VoiceError::new("cancelled", "The download was stopped. What was downloaded is kept."));
            }
            let count = response.read(&mut buffer).map_err(network)?;
            if count == 0 {
                break;
            }
            have += count as u64;
            if have > file.bytes {
                drop(out);
                let _ = fs::remove_file(&part);
                return Err(VoiceError::new("download", format!("The server sent more of {} than it should hold, so it was thrown away.", file.name)));
            }
            out.write_all(&buffer[..count]).map_err(disk)?;
            progress(have);
        }
        out.sync_all().map_err(disk)?;
        if have != file.bytes {
            return Err(network("the connection ended early"));
        }
    }
    progress(file.bytes);
    if sha256_of(&part).map_err(disk)? != file.sha256 {
        let _ = fs::remove_file(&part);
        return Err(VoiceError::new("download", format!("{} did not match its checksum, so it was thrown away. Download again.", file.name)));
    }
    fs::rename(&part, dir.join(file.name)).map_err(disk)
}

fn download_from(
    client: &reqwest::blocking::Client,
    source: &str,
    files: &[ModelFile],
    dir: &Path,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), VoiceError> {
    fs::create_dir_all(dir).map_err(disk)?;
    let total: u64 = files.iter().map(|file| file.bytes).sum();
    // A file that is whole and matches needs no network; one that does not match is not kept.
    let mut done = 0;
    let mut missing = Vec::new();
    for file in files {
        let path = dir.join(file.name);
        if verified(&path, file) {
            done += file.bytes;
        } else {
            if path.exists() {
                fs::remove_file(&path).map_err(disk)?;
            }
            missing.push(file);
        }
    }
    let needed: u64 = missing.iter().map(|file| file.bytes.saturating_sub(length(&part_path(dir, file)).unwrap_or(0))).sum();
    if let Some(free) = free_bytes(dir) {
        if free < needed + DISK_MARGIN {
            return Err(VoiceError::new("disk_full", format!(
                "The speech model needs {} MB more on this drive, which has {} MB free.",
                needed / 1_000_000 + 1, free / 1_000_000,
            )));
        }
    }
    progress(done, total);
    for file in missing {
        fetch(client, source, dir, file, cancel, &mut |bytes| progress(done + bytes, total))?;
        done += file.bytes;
    }
    Ok(())
}

/// Bring the model's files to `dir`, checked. Carries on from an earlier,
/// unfinished download. `progress` hears (bytes so far, bytes in all).
pub fn download(dir: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64)) -> Result<(), VoiceError> {
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        // For one file; the largest is 81 MB.
        .timeout(Duration::from_secs(20 * 60))
        .user_agent(concat!("Wright/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(network)?;
    download_from(&client, MODEL_SOURCE, &MODEL_FILES, dir, cancel, progress)
}

/// Delete the model's files, and a half-finished download with them.
pub fn remove(dir: &Path) -> Result<(), VoiceError> {
    for file in &MODEL_FILES {
        for path in [dir.join(file.name), part_path(dir, file)] {
            if path.exists() {
                fs::remove_file(&path).map_err(disk)?;
            }
        }
    }
    // Only if nothing else is in it.
    let _ = fs::remove_dir(dir);
    Ok(())
}

/// 16-bit little-endian mono samples at 16 kHz, as the model takes them.
pub fn samples_from_pcm(pcm: &[u8]) -> Result<Vec<f32>, VoiceError> {
    if pcm.len() % 2 != 0 {
        return Err(VoiceError::new("bad_audio", "The recording is not 16-bit audio."));
    }
    if pcm.len() > MAX_PIECE_SECONDS * SAMPLE_RATE * 2 {
        return Err(VoiceError::new("too_long", format!("One piece of a recording can be {MAX_PIECE_SECONDS} seconds at most.")));
    }
    Ok(pcm.chunks_exact(2).map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0).collect())
}

/// The model in memory. Loaded on first use and dropped again once it has sat idle.
pub struct Engine {
    model: Option<StreamingModel>,
    used: Option<Instant>,
}

impl Engine {
    pub const fn new() -> Self {
        Self { model: None, used: None }
    }

    #[cfg(test)]
    pub fn loaded(&self) -> bool {
        self.model.is_some()
    }

    pub fn load(&mut self, dir: &Path) -> Result<(), VoiceError> {
        self.used = Some(Instant::now());
        if self.model.is_some() {
            return Ok(());
        }
        if !status(dir).ready {
            return Err(VoiceError::new("model_missing", "The speech model is not downloaded."));
        }
        let threads = std::thread::available_parallelism().map(|count| count.get()).unwrap_or(2).min(MAX_THREADS);
        let model = StreamingModel::load(dir, threads, &Quantization::FP32)
            .map_err(|error| VoiceError::new("model_broken", format!("The speech model's files could not be read ({error}).")))?;
        self.model = Some(model);
        Ok(())
    }

    pub fn transcribe(&mut self, dir: &Path, pcm: &[u8]) -> Result<String, VoiceError> {
        let samples = samples_from_pcm(pcm)?;
        if samples.len() < MIN_PIECE_SAMPLES {
            return Ok(String::new());
        }
        self.load(dir)?;
        let model = self.model.as_mut().expect("the model was just loaded");
        let result = model
            .transcribe_with(&samples, &MoonshineStreamingParams::default())
            .map_err(|error| VoiceError::new("failed", format!("The speech model stopped on this recording ({error}).")))?;
        self.used = Some(Instant::now());
        Ok(result.text.trim().to_string())
    }

    pub fn unload(&mut self) {
        self.model = None;
    }

    /// Free the model's memory when nothing has used it for `idle`. Says whether it did.
    pub fn unload_if_idle(&mut self, idle: Duration) -> bool {
        let stale = self.model.is_some() && self.used.is_none_or(|at| at.elapsed() >= idle);
        if stale {
            self.model = None;
        }
        stale
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::Arc;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wright-voice-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_model_is_seven_plain_files_from_one_folder_on_the_authors_server() {
        assert_eq!(total_bytes(), 164_689_974);
        assert!(MODEL_SOURCE.starts_with("https://download.moonshine.ai/model/") && MODEL_SOURCE.ends_with('/'));
        for file in &MODEL_FILES {
            assert!(!file.name.contains(['/', '\\', ':']) && !file.name.starts_with('.'), "{}", file.name);
            assert!(file.sha256.len() == 64 && file.sha256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{}", file.name);
        }
        // The names transcribe-rs looks for.
        for name in ["frontend.ort", "encoder.ort", "adapter.ort", "cross_kv.ort", "decoder_kv.ort", "tokenizer.bin", "streaming_config.json"] {
            assert!(MODEL_FILES.iter().any(|file| file.name == name), "{name}");
        }
    }

    #[test]
    fn status_counts_whole_files_and_unfinished_ones() {
        let dir = scratch("status");
        assert_eq!(status(&dir), ModelStatus { ready: false, received_bytes: 0, total_bytes: total_bytes() });
        fs::write(dir.join("streaming_config.json"), vec![0_u8; 512]).unwrap();
        fs::write(dir.join("tokenizer.bin.part"), vec![0_u8; 1000]).unwrap();
        // The wrong size under the real name counts for nothing.
        fs::write(dir.join("adapter.ort"), vec![0_u8; 10]).unwrap();
        assert_eq!(status(&dir).received_bytes, 1512);
        assert!(!status(&dir).ready);
        for file in &MODEL_FILES {
            let handle = File::create(dir.join(file.name)).unwrap();
            handle.set_len(file.bytes).unwrap();
        }
        assert!(status(&dir).ready);
        remove(&dir).unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn audio_is_read_as_16_bit_and_bounded() {
        let samples = samples_from_pcm(&[0, 0, 0xff, 0x7f, 0x00, 0x80, 0x00, 0x40]).unwrap();
        assert_eq!(samples, vec![0.0, 32767.0 / 32768.0, -1.0, 0.5]);
        assert_eq!(samples_from_pcm(&[0, 0, 0]).unwrap_err().code, "bad_audio");
        assert!(samples_from_pcm(&vec![0_u8; MAX_PIECE_SECONDS * SAMPLE_RATE * 2]).is_ok());
        assert_eq!(samples_from_pcm(&vec![0_u8; MAX_PIECE_SECONDS * SAMPLE_RATE * 2 + 2]).unwrap_err().code, "too_long");
    }

    #[test]
    fn a_blip_is_answered_with_nothing_and_needs_no_model() {
        let mut engine = Engine::new();
        assert_eq!(engine.transcribe(Path::new("nowhere"), &vec![0_u8; 3200 * 2]).unwrap(), "");
        assert!(!engine.loaded());
        assert_eq!(engine.transcribe(Path::new("nowhere"), &vec![0_u8; SAMPLE_RATE * 2]).unwrap_err().code, "model_missing");
        assert!(!engine.unload_if_idle(Duration::ZERO));
    }

    #[test]
    fn a_full_drive_is_named() {
        assert_eq!(disk(io::Error::from_raw_os_error(112)).code, "disk_full");
        assert_eq!(disk(io::Error::from_raw_os_error(5)).code, "failed");
    }

    /// A one-file server on this machine. `cut` ends each answer after that many bytes, as a dropped connection would.
    fn serve(body: Arc<Vec<u8>>, cut: Option<usize>, redirect: bool) -> (String, Arc<std::sync::Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/", listener.local_addr().unwrap());
        let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = ranges.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut range = None;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("range: bytes=") {
                        range = value.trim().trim_end_matches('-').parse::<usize>().ok();
                    }
                }
                seen.lock().unwrap().push(range.map(|from| from.to_string()).unwrap_or_else(|| "whole".into()));
                if redirect {
                    let _ = stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    continue;
                }
                let from = range.unwrap_or(0).min(body.len());
                let rest = &body[from..];
                let head = if range.is_some() {
                    format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {from}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len() - 1, body.len(), rest.len())
                } else {
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", rest.len())
                };
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&rest[..cut.unwrap_or(rest.len()).min(rest.len())]);
            }
        });
        (address, ranges)
    }

    fn one_file(body: &[u8]) -> [ModelFile; 1] {
        let sha256: &'static str = Box::leak(format!("{:x}", Sha256::digest(body)).into_boxed_str());
        [ModelFile { name: "model.bin", bytes: body.len() as u64, sha256 }]
    }

    fn client() -> reqwest::blocking::Client {
        reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap()
    }

    #[test]
    fn a_download_is_checked_then_named_and_not_fetched_twice() {
        let body: Vec<u8> = (0..300_000_u32).map(|i| (i % 251) as u8).collect();
        let files = one_file(&body);
        let (address, requests) = serve(Arc::new(body.clone()), None, false);
        let dir = scratch("whole");
        let mut heard = Vec::new();
        download_from(&client(), &address, &files, &dir, &AtomicBool::new(false), &mut |done, total| heard.push((done, total))).unwrap();
        assert_eq!(fs::read(dir.join("model.bin")).unwrap(), body);
        assert!(!dir.join("model.bin.part").exists());
        assert_eq!(heard.first(), Some(&(0, 300_000)));
        assert_eq!(heard.last(), Some(&(300_000, 300_000)));
        assert!(heard.windows(2).all(|pair| pair[0].0 <= pair[1].0));
        // Already whole and matching: no request at all.
        download_from(&client(), &address, &files, &dir, &AtomicBool::new(false), &mut |_, _| {}).unwrap();
        assert_eq!(requests.lock().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_dropped_download_carries_on_where_it_stopped() {
        let body: Vec<u8> = (0..200_000_u32).map(|i| (i % 241) as u8).collect();
        let files = one_file(&body);
        let dir = scratch("resume");
        let (cut_address, _) = serve(Arc::new(body.clone()), Some(70_000), false);
        let error = download_from(&client(), &cut_address, &files, &dir, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err();
        assert_eq!(error.code, "network");
        assert_eq!(length(&dir.join("model.bin.part")), Some(70_000));
        assert!(!dir.join("model.bin").exists());
        let (address, requests) = serve(Arc::new(body.clone()), None, false);
        let mut first = None;
        download_from(&client(), &address, &files, &dir, &AtomicBool::new(false), &mut |done, _| { first.get_or_insert(done); }).unwrap();
        assert_eq!(requests.lock().unwrap().as_slice(), ["70000"]);
        assert_eq!(first, Some(0));
        assert_eq!(fs::read(dir.join("model.bin")).unwrap(), body);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_does_not_match_is_thrown_away() {
        let body = vec![7_u8; 50_000];
        let files = one_file(&body);
        let mut other = body.clone();
        other[49_999] = 8;
        let (address, _) = serve(Arc::new(other.clone()), None, false);
        let dir = scratch("mismatch");
        let error = download_from(&client(), &address, &files, &dir, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err();
        assert_eq!(error.code, "download");
        assert!(!dir.join("model.bin").exists() && !dir.join("model.bin.part").exists());
        // A wrong file already under the real name is replaced, not trusted.
        fs::write(dir.join("model.bin"), &other).unwrap();
        let (good, _) = serve(Arc::new(body.clone()), None, false);
        download_from(&client(), &good, &files, &dir, &AtomicBool::new(false), &mut |_, _| {}).unwrap();
        assert_eq!(fs::read(dir.join("model.bin")).unwrap(), body);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn redirects_are_refused_and_stop_is_obeyed() {
        let body = vec![1_u8; 10_000];
        let files = one_file(&body);
        let dir = scratch("refuse");
        let (redirecting, _) = serve(Arc::new(body.clone()), None, true);
        let error = download_from(&client(), &redirecting, &files, &dir, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err();
        assert!(error.code == "network" && error.message.contains("redirect"), "{error:?}");
        let (address, _) = serve(Arc::new(body.clone()), None, false);
        let error = download_from(&client(), &address, &files, &dir, &AtomicBool::new(true), &mut |_, _| {}).unwrap_err();
        assert_eq!(error.code, "cancelled");
        assert!(!dir.join("model.bin").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_real_downloader_only_speaks_https() {
        let dir = scratch("https");
        let client = reqwest::blocking::Client::builder().https_only(true).build().unwrap();
        let error = download_from(&client, "http://127.0.0.1:9/", &one_file(&[1, 2, 3]), &dir, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err();
        assert_eq!(error.code, "network");
        let _ = fs::remove_dir_all(&dir);
    }
}
