//! The app window and the commands the page can call.
#![cfg_attr(not(test), windows_subsystem = "windows")]
mod assistant;
mod dialogs;
mod export;
mod media;
mod process;
mod project;
mod record;
mod render;
mod speech;

use dialogs::pick;
use media::{select_source, source, stream, MEDIA};
use process::{cmd, err, run, Res, CANCEL};
use project::{read_project, startup_project};
use serde_json::{json, Value};
use speech::{speech, PROGRESS};
use std::{
    fs,
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::http::Response;

static BUSY: AtomicBool = AtomicBool::new(false);

fn work(action: &str, mut arg: Value) -> Res<Value> {
    let folder = match arg.as_object_mut().and_then(|o| o.remove("folder")) {
        Some(Value::String(path)) => Some(project::trusted(&path)?),
        _ => None,
    };
    let index = arg["index"].as_u64().unwrap_or(0) as usize;
    match action {
        #[cfg(feature = "smoke")]
        "report" => {
            fs::write(".test/report.json", arg.to_string()).unwrap();
            std::process::exit(0)
        }
        "import" | "append" => {
            if let Some(expected) = arg["sources"].as_array() {
                if expected.is_empty() {
                    return Err("Project has no videos".into());
                }
                let mut paths = Vec::new();
                let mut total = 0;
                for item in expected {
                    let (p, info) = select_source(item, folder.as_deref())?;
                    paths.push(p);
                    total += info["duration"].as_u64().unwrap();
                }
                if arg["duration"] != total {
                    return Err("Invalid combined duration".into());
                }
                *MEDIA.lock().unwrap() = paths;
                return Ok(arg);
            }
            let expected = if arg["name"].is_null() {
                Value::Null
            } else {
                arg
            };
            let (p, info) = select_source(&expected, folder.as_deref())?;
            if action == "append" {
                MEDIA.lock().unwrap().push(p)
            } else {
                *MEDIA.lock().unwrap() = vec![p]
            }
            Ok(info)
        }
        "startup" => {
            let path = std::env::args_os().nth(1).map(PathBuf::from);
            let project = startup_project(path.clone())?;
            Ok(json!({"project":project,"folder":path.and_then(|p| project::adopt(&p))}))
        }
        "open" => {
            let path = pick("open")?;
            Ok(json!({"project":read_project(&path)?,"folder":project::adopt(&path)}))
        }
        "save" => {
            let path = pick("save")?;
            let mut out = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(err)?;
            serde_json::to_writer(&mut out, &arg).map_err(err)?;
            out.persist(path).map_err(err)?;
            Ok(json!(true))
        }
        "captions" => {
            let text = arg["text"].as_str().ok_or("Missing captions")?;
            let path = match &folder {
                Some(f) => project::output(f, "captions", "sbv")?,
                None => pick("captions")?,
            };
            let mut out = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(err)?;
            out.write_all(text.as_bytes()).map_err(err)?;
            out.persist(&path).map_err(err)?;
            Ok(json!(path))
        }
        "wave" => {
            let data = run(
                cmd("ffmpeg")
                    .args(["-v", "error", "-i"])
                    .arg(source(index)?)
                    .args(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]),
                "",
                3600,
            )?;
            Ok(json!(data
                .chunks(800)
                .map(|s| s
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|a| i16::from_le_bytes(*a).unsigned_abs())
                    .max()
                    .unwrap_or(0))
                .collect::<Vec<_>>()))
        }
        "speech" => speech(
            &source(index)?,
            arg["download"] == true,
            arg["language"].as_str().unwrap_or("auto"),
        ),
        "gaps" => speech(&source(index)?, false, "gaps"),
        "exportInfo" => export::options(),
        "export" => {
            let rates = serde_json::from_value::<export::Bitrates>(arg["rates"].clone())
                .map_err(err)?
                .validate()?;
            let paths = MEDIA.lock().unwrap().clone();
            let dest = match &folder {
                Some(f) => project::output(f, "exports", "mp4")?,
                None => pick("export")?,
            };
            render::render_with(
                &paths,
                &serde_json::from_value::<Vec<[u64; 2]>>(arg["clips"].clone()).map_err(err)?,
                &dest,
                arg["resolution"].as_u64().ok_or("Missing resolution")?,
                arg["gpu"].as_bool().ok_or("Missing encoder")?,
                Some(rates),
                arg["level"] == true,
            )?;
            Ok(json!(dest))
        }
        "status" | "ask" => assistant::handle(action, arg),
        "prompt" | "reply" => assistant::manual(action, arg),
        _ => Err("Unknown command".into()),
    }
}

#[tauri::command]
async fn job(app: tauri::AppHandle, action: String, arg: Value) -> Res<Value> {
    if action == "progress" {
        let percent = PROGRESS
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|s| s.parse::<u8>().ok());
        return Ok(json!(percent));
    }
    // Recording and folder saves must work whatever else is running.
    if project::ACTIONS.contains(&action.as_str()) || record::ACTIONS.contains(&action.as_str()) {
        return tauri::async_runtime::spawn_blocking(move || {
            if project::ACTIONS.contains(&action.as_str()) {
                project::handle(&app, &action, arg)
            } else {
                record::handle(&app, &action, arg)
            }
        })
        .await
        .map_err(err)?;
    }
    // Login checks do not touch media or the cancellable processing job.
    if action == "status" {
        return tauri::async_runtime::spawn_blocking(move || assistant::handle("status", arg))
            .await
            .map_err(err)?;
    }
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err("Another job is running".into());
    }
    CANCEL.store(false, Ordering::Relaxed);
    #[cfg(feature = "smoke")]
    eprintln!("job {}", action);
    let result = tauri::async_runtime::spawn_blocking(move || work(&action, arg)).await;
    BUSY.store(false, Ordering::SeqCst);
    result.map_err(err)?
}

#[tauri::command]
fn cancel() {
    CANCEL.store(true, Ordering::Relaxed)
}

fn main() {
    let app = tauri::Builder::default();
    #[cfg(feature = "smoke")]
    let app = app.on_page_load(|window, payload| {
        eprintln!("page {:?}", payload.url());
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
            window.eval(include_str!("../tests/native.js")).unwrap();
        }
    });
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(feature = "smoke")]
    let app = {
        context.config_mut().app.windows.clear();
        app.setup(|app| {
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .visible(false)
                .data_directory(std::env::current_dir()?.join(".test/profile"))
                .build()?;
            Ok(())
        })
    };
    app.on_window_event(|_, event| {
        if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
            record::shutdown();
            cancel();
            for _ in 0..25 {
                if !BUSY.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    })
    .register_uri_scheme_protocol("media", |_, req| {
        stream(req).unwrap_or_else(|_| Response::builder().status(416).body(vec![]).unwrap())
    })
    .invoke_handler(tauri::generate_handler![job, cancel])
    .run(context)
    .unwrap()
}

#[cfg(test)]
mod tests;
