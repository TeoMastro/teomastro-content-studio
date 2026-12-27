#![cfg_attr(not(test), windows_subsystem = "windows")]
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::http::{Request, Response};
mod assistant;
mod export;
mod project;
mod record;
type Res<T> = Result<T, String>;
static MEDIA: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
static PROGRESS: Mutex<Option<PathBuf>> = Mutex::new(None);
static CANCEL: AtomicBool = AtomicBool::new(false);
static BUSY: AtomicBool = AtomicBool::new(false);
fn err(e: impl ToString) -> String {
    e.to_string()
}
fn cmd(name: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(name);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    c
}
// A Windows virtual environment may start a second Python process. Keep the
// whole tree in one non-inheritable job so it ends even on abrupt app exit.
#[cfg(windows)]
fn worker_group(child: &std::process::Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: CreateJobObjectW transfers ownership of a non-null handle.
    // The info buffer and child handle remain valid for both synchronous calls.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let owned = OwnedHandle::from_raw_handle(job);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(job, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(owned)
    }
}
fn run(c: &mut Command, input: &str, timeout: u64) -> Res<Vec<u8>> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut stdout = tempfile::tempfile().map_err(err)?;
    let mut stderr = tempfile::tempfile().map_err(err)?;
    let mut data = tempfile::tempfile().map_err(err)?;
    data.write_all(input.as_bytes()).map_err(err)?;
    data.rewind().map_err(err)?;
    let mut child = c
        .stdin(data)
        .stdout(stdout.try_clone().map_err(err)?)
        .stderr(stderr.try_clone().map_err(err)?)
        .spawn()
        .map_err(|e| format!("Cannot start {}: {}", c.get_program().to_string_lossy(), e))?;
    #[cfg(windows)]
    let _group = match worker_group(&child) {
        Ok(group) => group,
        Err(e) => {
            if child.try_wait().map_err(err)?.is_none() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Cannot manage background worker: {e}"));
            }
            return Err("Worker exited during startup. Please retry.".into());
        }
    };
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(err)? {
            if !status.success() {
                stderr.rewind().map_err(err)?;
                let mut s = String::new();
                let _ = stderr.take(1200).read_to_string(&mut s);
                return Err(if s.is_empty() {
                    "Command failed. Check installation and login.".into()
                } else {
                    s
                });
            }
            stdout.rewind().map_err(err)?;
            let mut out = vec![];
            stdout.read_to_end(&mut out).map_err(err)?;
            return Ok(out);
        }
        if CANCEL.load(Ordering::Relaxed) || start.elapsed().as_secs() > timeout {
            #[cfg(unix)]
            // SAFETY: this live child leads its own process group.
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            #[cfg(windows)]
            drop(_group);
            let _ = child.kill();
            let _ = child.wait();
            return Err(if CANCEL.load(Ordering::Relaxed) {
                "Cancelled."
            } else {
                "Processing timed out."
            }
            .into());
        }
        std::thread::sleep(Duration::from_millis(45))
    }
}
fn pick(kind: &str) -> Res<PathBuf> {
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
fn source(index: usize) -> Res<PathBuf> {
    MEDIA
        .lock()
        .unwrap()
        .get(index)
        .cloned()
        .ok_or("Import a video first".into())
}
fn stream(req: Request<Vec<u8>>) -> Res<Response<Vec<u8>>> {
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
fn probe(p: &Path) -> Res<Value> {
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
// A balanced decision tree keeps long ripple edits to one decoder and one
// filter chain per source. Only evaluate the branch for the current time.
fn timeline_expr(ranges: &[(u64, u64, u64)], time: &str, shift: bool) -> String {
    if let &[(start, end, removed)] = ranges {
        return if shift {
            removed.to_string()
        } else {
            format!("gte({time},{start})*lt({time},{end})")
        };
    }
    let mid = ranges.len() / 2;
    format!(
        "if(lt({time},{}),{},{})",
        ranges[mid].0,
        timeline_expr(&ranges[..mid], time, shift),
        timeline_expr(&ranges[mid..], time, shift)
    )
}

#[cfg(test)]
fn render(paths: &[PathBuf], clips: &[[u64; 2]], dest: &Path) -> Res<()> {
    render_with(paths, clips, dest, 0, false, None, false)
}
fn render_with(
    paths: &[PathBuf],
    clips: &[[u64; 2]],
    dest: &Path,
    resolution: u64,
    gpu: bool,
    rates: Option<export::Bitrates>,
    level: bool,
) -> Res<()> {
    let mut sources = vec![];
    let mut duration = 0;
    let mut encoder = cmd("ffmpeg");
    encoder.args(["-v", "error", "-y"]);
    let mut meter = cmd("ffmpeg");
    meter.args(["-v", "error"]);
    for path in paths {
        if dest.exists() && dest.canonicalize().map_err(err)? == path.canonicalize().map_err(err)? {
            return Err("Choose an output different from every source video.".into());
        }
        let info = probe(path)?;
        let end = duration + info["duration"].as_u64().unwrap();
        sources.push((duration, end, info));
        duration = end;
        encoder.arg("-i").arg(path);
        meter.arg("-vn").arg("-i").arg(path);
    }
    if clips.is_empty() || clips.len() > 5000 || clips.iter().any(|[a, b]| a >= b || *b > duration)
    {
        return Err("Invalid cut list".into());
    }
    let out = tempfile::Builder::new()
        .suffix(".mp4")
        .tempfile_in(dest.parent().unwrap())
        .map_err(err)?;
    let mut graph = String::new();
    let mut inputs = String::new();
    // The sound is kept apart so its loudness can be measured on its own.
    let mut sound = String::new();
    let mut tracks = String::new();
    let mut i = 0;
    let plan = export::Plan::new(&sources[0].2, resolution)?;
    let w = sources[0].2["width"]
        .as_u64()
        .unwrap_or(1920)
        .next_multiple_of(2);
    let h = sources[0].2["height"]
        .as_u64()
        .unwrap_or(1080)
        .next_multiple_of(2);
    let video = if sources.len() > 1 {
        format!(",scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1")
    } else {
        String::new()
    };
    if clips.len() > 8 && clips.windows(2).all(|pair| pair[0][1] <= pair[1][0]) {
        for (src, &(left, right, _)) in sources.iter().enumerate() {
            let mut kept = 0;
            let mut ranges = vec![];
            for &[start, end] in clips {
                if start >= right || end <= left {
                    continue;
                }
                let a = start.max(left) - left;
                let b = end.min(right) - left;
                ranges.push((a, b, a - kept));
                kept += b - a;
            }
            if ranges.is_empty() {
                continue;
            }
            let select = timeline_expr(&ranges, "round(t*1000)", false);
            let shift = timeline_expr(&ranges, "round(T*1000)", true);
            // Shift by absolute removed time, not a rounded number of video
            // frames per join. Audio packets are exactly one millisecond.
            graph+=&format!("[{src}:v:0]select='{select}',setpts='PTS-({shift})/1000/TB',setpts=PTS-STARTPTS{video}[v{i}];");
            sound += &format!("[{src}:a:0]aresample=48000,aformat=channel_layouts=stereo,asetnsamples=n=48:p=0,aselect='{select}',asetpts=N/SR/TB[a{i}];");
            inputs += &format!("[v{i}][a{i}]");
            tracks += &format!("[a{i}]");
            i += 1;
        }
    } else {
        for &[start, end] in clips {
            for (src, &(left, right, _)) in sources.iter().enumerate() {
                if start >= right || end <= left {
                    continue;
                }
                let a = (start.max(left) - left) as f64 / 1000.;
                let b = (end.min(right) - left) as f64 / 1000.;
                graph += &format!("[{src}:v:0]trim={a}:{b},setpts=PTS-STARTPTS{video}[v{i}];");
                sound += &format!("[{src}:a:0]atrim={a}:{b},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[a{i}];");
                inputs += &format!("[v{i}][a{i}]");
                tracks += &format!("[a{i}]");
                i += 1;
            }
        }
    }
    let duration = clips.iter().map(|[a, b]| b - a).sum::<u64>() as f64 / 1000.;
    let leveling = if level {
        let joined = format!("{sound}{tracks}concat=n={i}:v=0:a=1");
        export::leveling(&meter, &joined)?
    } else {
        "anull".into()
    };
    graph += &sound;
    graph += &format!(
        "{inputs}concat=n={}:v=1:a=1[raw][mix];[mix]{leveling}[a];[raw]fps={},trim=duration={duration},scale={}:{}:flags=lanczos,setsar=1[v]",
        i, plan.rate, plan.width, plan.height
    );
    let mut script = tempfile::NamedTempFile::new().map_err(err)?;
    script.write_all(graph.as_bytes()).map_err(err)?;
    encoder
        .arg("-filter_complex_script")
        .arg(script.path())
        .args(["-map", "[v]", "-map", "[a]"]);
    plan.configure(&mut encoder, gpu, rates.unwrap_or_else(|| plan.defaults()));
    run(encoder.arg(out.path()), "", 14400).map_err(|why| {
        if gpu && !CANCEL.load(Ordering::Relaxed) {
            format!("NVENC export failed. Try CPU encoding. {why}")
        } else {
            why
        }
    })?;
    // A destination that is open elsewhere cannot be replaced. Keep the
    // finished render beside it instead of deleting hours of encoding.
    if let Err(e) = out.persist(dest) {
        let why = e.error.to_string();
        return Err(match e.file.keep() {
            Ok((_, kept)) => format!(
                "Could not replace {}. The finished export was kept as {}. {why}",
                dest.display(),
                kept.display()
            ),
            Err(_) => why,
        });
    }
    Ok(())
}
fn speech(p: &Path, download: bool, language: &str) -> Res<Value> {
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
// Keep trusted source paths outside project files. A downloaded project
// cannot supply arbitrary filesystem paths to the media server.
fn source_list() -> Option<PathBuf> {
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
fn resolve(expected: &Value, paths: &[PathBuf]) -> Option<(PathBuf, Value)> {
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
fn select_source(expected: &Value, folder: Option<&Path>) -> Res<(PathBuf, Value)> {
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
fn read_project(path: &Path) -> Res<Value> {
    let data = fs::read(path).map_err(err)?;
    serde_json::from_slice(&data).map_err(err)
}
fn startup_project(path: Option<PathBuf>) -> Res<Value> {
    match path {
        Some(p)
            if p.extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("teomastro")) =>
        {
            read_project(&p)
        }
        _ => Ok(Value::Null),
    }
}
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
                    .chunks_exact(2)
                    .map(|a| i16::from_le_bytes([a[0], a[1]]).unsigned_abs())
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
            render_with(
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
