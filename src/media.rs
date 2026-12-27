//! The videos on the timeline: finding them, reading their details and
//! streaming them to the page.
use crate::{
    dialogs::pick,
    process::{cmd, err, run, Res},
    project, record,
};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::http::{Request, Response};

pub static MEDIA: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

pub fn source(index: usize) -> Res<PathBuf> {
    MEDIA
        .lock()
        .unwrap()
        .get(index)
        .cloned()
        .ok_or("Import a video first".into())
}

pub fn stream(req: Request<Vec<u8>>) -> Res<Response<Vec<u8>>> {
    if let Some(name) = req.uri().path().split("preview-").nth(1) {
        let jpeg =
            record::frame(name.split('-').next().unwrap_or("")).ok_or("No preview frame yet")?;
        return Response::builder()
            .header("Content-Type", "image/jpeg")
            .header("Cache-Control", "no-store")
            .body(jpeg)
            .map_err(err);
    }
    let index = req
        .uri()
        .path()
        .split("clip-")
        .nth(1)
        .and_then(|s| s.split('-').next()?.parse().ok())
        .unwrap_or(0);
    let mut f = File::open(source(index)?).map_err(err)?;
    let len = f.metadata().map_err(err)?.len();
    let range = req
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("bytes="))
        .and_then(|s| s.split_once('-'));
    let (start, end) = range.unwrap_or(("0", ""));
    let a = if start.is_empty() {
        len.saturating_sub(end.parse::<u64>().map_err(err)?)
    } else {
        start.parse::<u64>().map_err(err)?
    };
    if a >= len || (range.is_none() && req.headers().contains_key("range")) {
        return Err("Invalid offset".into());
    }
    let mut b = if start.is_empty() || end.is_empty() {
        len - 1
    } else {
        end.parse::<u64>().map_err(err)?.min(len - 1)
    };
    if b < a {
        return Err("Invalid end offset".into());
    }
    if req.method() != "HEAD" {
        b = b.min(a.saturating_add(4_194_303))
    }
    let mut bytes = vec![];
    if req.method() != "HEAD" {
        f.seek(SeekFrom::Start(a)).map_err(err)?;
        f.take(b - a + 1).read_to_end(&mut bytes).map_err(err)?;
    }
    let mut res = Response::builder()
        .header("Content-Type", "video/mp4")
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*");
    if range.is_some() || b + 1 < len {
        res = res
            .status(206)
            .header("Content-Range", format!("bytes {a}-{b}/{len}"))
    }
    res.header("Content-Length", b - a + 1)
        .body(bytes)
        .map_err(err)
}

pub fn probe(p: &Path) -> Res<Value> {
    let bytes = run(
        cmd("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate:stream_side_data=rotation",
                "-of",
                "json",
            ])
            .arg(p),
        "",
        30,
    )?;
    let data: Value = serde_json::from_slice(&bytes).map_err(err)?;
    let streams = data["streams"].as_array().ok_or("Missing streams")?;
    let v = streams
        .iter()
        .find(|s| s["codec_type"] == "video")
        .ok_or("No video track")?;
    if !streams.iter().any(|s| s["codec_type"] == "audio") {
        return Err("Choose a video with an audio track".into());
    }
    let duration = data["format"]["duration"]
        .as_str()
        .ok_or("Unknown duration")?
        .parse::<f64>()
        .map_err(err)?;
    if !duration.is_finite() || duration < 0.001 {
        return Err("Invalid video duration".into());
    }
    // FFmpeg and the preview turn frames by the display matrix. Report the
    // size as shown, so a portrait recording is not scaled back to landscape.
    let turned = v["side_data_list"].as_array().is_some_and(|list| {
        list.iter().any(|d| {
            d["rotation"]
                .as_f64()
                .is_some_and(|r| (r.round() as i64).rem_euclid(180) == 90)
        })
    });
    let (width, height) = if turned {
        (&v["height"], &v["width"])
    } else {
        (&v["width"], &v["height"])
    };
    Ok(
        json!({"rate":if v["r_frame_rate"]=="0/0"{&v["avg_frame_rate"]}else{&v["r_frame_rate"]},"duration":(duration*1000.).round() as u64,"name":p.file_name().unwrap().to_string_lossy(),"width":width,"height":height,"size":p.metadata().map_err(err)?.len()}),
    )
}

// Keep trusted source paths outside project files. A downloaded project
// cannot supply arbitrary filesystem paths to the media server.
pub fn source_list() -> Option<PathBuf> {
    Some(
        std::env::current_exe()
            .ok()?
            .parent()?
            .join("sources.local.json"),
    )
}

fn known_sources() -> Vec<PathBuf> {
    source_list()
        .and_then(|path| fs::read(path).ok())
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

fn remember_source(path: &Path) -> Option<()> {
    let list = source_list()?;
    let mut paths = known_sources();
    if paths.contains(&path.to_owned()) {
        return Some(());
    }
    paths.insert(0, path.to_owned());
    paths.truncate(128);
    let mut file = tempfile::NamedTempFile::new_in(list.parent()?).ok()?;
    serde_json::to_writer(&mut file, &paths).ok()?;
    file.persist(list).ok()?;
    Some(())
}

pub fn resolve(expected: &Value, paths: &[PathBuf]) -> Option<(PathBuf, Value)> {
    let name = expected["name"].as_str()?;
    let size = expected["size"].as_u64()?;
    let mut hits = paths.iter().filter(|p| {
        p.file_name().and_then(|s| s.to_str()) == Some(name)
            && p.metadata().is_ok_and(|m| m.is_file() && m.len() == size)
    });
    let path = hits.next()?;
    if hits.next().is_some() {
        return None;
    }
    let info = probe(path).ok()?;
    (info["duration"] == expected["duration"]).then(|| (path.clone(), info))
}

pub fn select_source(expected: &Value, folder: Option<&Path>) -> Res<(PathBuf, Value)> {
    if !expected.is_null() {
        // A project folder carries its own recordings, so it can be moved.
        if let Some(found) = folder.and_then(|f| resolve(expected, &project::recordings(f))) {
            return Ok(found);
        }
        if let Some(found) = resolve(expected, &known_sources()) {
            return Ok(found);
        }
    }
    let path = pick("video").map_err(|why| match expected["name"].as_str() {
        Some(name) => format!("Open the project again and select the original video {name}. {why}"),
        None => why,
    })?;
    let info = probe(&path)?;
    if !expected.is_null()
        && (info["duration"] != expected["duration"] || info["size"] != expected["size"])
    {
        return Err(format!(
            "Wrong source. Choose the original MP4 {}",
            expected["name"]
        ));
    }
    remember_source(&path);
    Ok((path, info))
}
