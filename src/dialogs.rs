//! System dialogs for choosing files and folders.
use crate::process::{cmd, err, Res};
use std::{path::PathBuf, process::Command};

pub fn pick(kind: &str) -> Res<PathBuf> {
    #[cfg(feature = "smoke")]
    if kind == "video" {
        return Ok(PathBuf::from(".test/sample.mp4")
            .canonicalize()
            .map_err(err)?);
    }
    let (ext, save) = match kind {
        "open" => ("teomastro", false),
        "save" => ("teomastro", true),
        "export" => ("mp4", true),
        "captions" => ("sbv", true),
        "folder" => ("folder", false),
        _ => ("mp4", false),
    };
    // YouTube names these files .sbv. The same text can be saved as .txt.
    let also = if kind == "captions" { "txt" } else { ext };
    #[cfg(windows)]
    let c = {
        let mut filter = format!("{ext} files|*.{ext}");
        if also != ext {
            filter += &format!("|{also} files|*.{also}");
        }
        let mut c = cmd("powershell.exe");
        let mode = if save { "Save" } else { "Open" };
        if kind == "folder" {
            c.args(["-NoProfile","-STA","-Command",r#"[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $d=New-Object Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq 'OK'){[Console]::Write($d.SelectedPath)}"#]);
            return picked(c, kind, ext, also, save);
        }
        c.args(["-NoProfile","-STA","-Command",&format!(r#"[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $d=New-Object Windows.Forms.{mode}FileDialog; $d.Filter='{filter}'; $d.DefaultExt='{ext}'; if($d.ShowDialog() -eq 'OK'){{[Console]::Write($d.FileName)}}"#)]);
        c
    };
    #[cfg(not(windows))]
    let c = {
        let mut c = cmd("zenity");
        c.arg("--file-selection");
        if kind == "folder" {
            c.arg("--directory");
        } else {
            c.arg(format!("--file-filter=*.{ext} *.{also}"));
        }
        if save {
            c.args(["--save", "--confirm-overwrite"]);
        }
        c
    };
    picked(c, kind, ext, also, save)
}

fn picked(mut c: Command, kind: &str, ext: &str, also: &str, save: bool) -> Res<PathBuf> {
    let s = c.output().map_err(err)?;
    if !s.status.success() && !s.stderr.is_empty() {
        return Err(format!(
            "File dialog failed. {}",
            String::from_utf8_lossy(&s.stderr)
        ));
    }
    if s.stdout.is_empty() {
        return Err(match kind {
            "open" => "Project opening cancelled. Choose a .teomastro project.",
            "folder" => "Folder selection cancelled.",
            "video" => "Video selection cancelled. Choose an original MP4.",
            _ => "Save cancelled.",
        }
        .into());
    }
    let mut p = PathBuf::from(String::from_utf8_lossy(&s.stdout).trim());
    if save
        && !p
            .extension()
            .is_some_and(|v| v.eq_ignore_ascii_case(ext) || v.eq_ignore_ascii_case(also))
    {
        p.set_extension(ext);
        if p.exists() {
            return Err("Choose a new file name".into());
        }
    }
    Ok(p)
}
