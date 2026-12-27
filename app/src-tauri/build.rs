use std::fs;
use std::path::{Path, PathBuf};

fn sync_file(src: &Path, dst: &Path) {
    let Ok(src_meta) = fs::metadata(src) else {
        return;
    };
    if let Ok(dst_meta) = fs::metadata(dst) {
        let same_len = src_meta.len() == dst_meta.len();
        let up_to_date = match (src_meta.modified(), dst_meta.modified()) {
            (Ok(s), Ok(d)) => s <= d,
            _ => false,
        };
        if same_len && up_to_date {
            return;
        }
    }
    if let Some(parent) = dst.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Err(err) = fs::copy(src, dst) {
        println!(
            "cargo:warning=could not mirror {} to {}: {err}",
            src.display(),
            dst.display()
        );
    }
}

fn sync_tree(src: &Path, dst: &Path) {
    let Ok(meta) = fs::metadata(src) else {
        return;
    };
    if meta.is_file() {
        sync_file(src, dst);
        return;
    }
    if !meta.is_dir() {
        return;
    }
    let _ = fs::create_dir_all(dst);
    let Ok(entries) = fs::read_dir(src) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        sync_tree(&entry.path(), &dst.join(name));
    }
}

/// Cargo 1.95+/1.100 places build-script outputs at
/// `target/<profile>/build/<pkg>/<hash>/out` instead of
/// `target/<profile>/build/<pkg>-<hash>/out`. `tauri-build` walks up three
/// ancestors from `OUT_DIR`, so its copied externalBin and resource files land
/// in `target/<profile>/build/` rather than beside the compiled executable in
/// `target/<profile>/`. Mirror them up one level when that layout is active.
fn mirror_cargo_1100_resources() {
    let Ok(out_dir) = std::env::var("OUT_DIR") else {
        return;
    };
    let out_path = PathBuf::from(out_dir);
    let Some(third_up) = out_path.ancestors().nth(3) else {
        return;
    };
    if third_up.file_name().and_then(|n| n.to_str()) != Some("build") {
        return;
    }
    let Some(profile_dir) = out_path.ancestors().nth(4) else {
        return;
    };

    let sidecar = if cfg!(target_os = "windows") {
        "wright-host.exe"
    } else {
        "wright-host"
    };
    for entry in [
        sidecar,
        "wright-host.cjs",
        "node-LICENSE.txt",
        "LICENSE",
        "NOTICE",
        "THIRD_PARTY_NOTICES.md",
        "Wright.rbxmx",
        "licenses",
        "skills",
    ] {
        sync_tree(&third_up.join(entry), &profile_dir.join(entry));
    }
}

fn main() {
    // ONNX Runtime's Windows build links DirectML and Direct3D 12, which dictation (CPU only)
    // never calls. Loading them on first use instead of at start means Wright starts on a PC
    // without DirectML, and never maps them.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        for library in ["DirectML.dll", "d3d12.dll", "dxgi.dll"] {
            println!("cargo:rustc-link-arg=/DELAYLOAD:{library}");
        }
        println!("cargo:rustc-link-arg=delayimp.lib");
    }
    println!("cargo:rerun-if-changed=binaries/wright-host.cjs");
    tauri_build::build();
    mirror_cargo_1100_resources();
}
