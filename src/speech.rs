//! Starts the local speech worker, speech.py.
use crate::process::{cmd, err, run, Res};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

pub static PROGRESS: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn speech(p: &Path, download: bool, language: &str) -> Res<Value> {
    if !matches!(language, "auto" | "el" | "en" | "gaps") {
        return Err("Unsupported speech language".into());
    }
    let root = std::env::current_exe().map_err(err)?;
    let python = root
        .ancestors()
        .skip(1)
        .take(4)
        .map(|d| {
            d.join(if cfg!(windows) {
                ".venv/Scripts/python.exe"
            } else {
                ".venv/bin/python"
            })
        })
        .find(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "python" } else { "python3" }));
    let dir = tempfile::tempdir().map_err(err)?;
    let progress = dir.path().join("percent");
    *PROGRESS.lock().unwrap() = Some(progress.clone());
    let result = run(
        cmd(python)
            .args(["-c", include_str!("../speech.py")])
            .arg(p)
            .arg(if download { "yes" } else { "no" })
            .arg(progress)
            .arg(language),
        "",
        7200,
    );
    *PROGRESS.lock().unwrap() = None;
    serde_json::from_slice(&result?).map_err(err)
}
