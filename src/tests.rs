use crate::assistant;
use crate::export;
use crate::media::{probe, resolve, select_source, stream, MEDIA};
use crate::process::{cmd, run, worker_group};
use crate::project;
use crate::project::startup_project;
use crate::render::{render, render_with};
use crate::speech::speech;
use crate::work;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::http::Request;
#[test]
fn media_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("test video.mp4");
    run(
        cmd("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=480x270:rate=30:duration=5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=445:duration=5",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ])
            .arg(&p),
        "",
        30,
    )
    .unwrap();
    *MEDIA.lock().unwrap() = vec![p.clone()];
    let r = stream(
        Request::builder()
            .header("range", "bytes=4-10")
            .body(vec![])
            .unwrap(),
    )
    .unwrap();
    assert_eq!(r.status(), 206);
    assert_eq!(r.body(), &fs::read(&p).unwrap()[4..=10]);
    let suffix = stream(
        Request::builder()
            .header("range", "bytes=-6")
            .body(vec![])
            .unwrap(),
    )
    .unwrap();
    let file = fs::read(&p).unwrap();
    assert_eq!(suffix.body(), &file[file.len() - 6..]);
    for bad in ["bytes=8-5", "bytes=abc-1", "bytes=0-1,2-3", "bytes=-0"] {
        assert!(stream(
            Request::builder()
                .header("range", bad)
                .body(vec![])
                .unwrap()
        )
        .is_err())
    }
    let wave = work("wave", Value::Null).unwrap();
    assert!(wave.as_array().unwrap().len() >= 100);
    let out = dir.path().join("result.mp4");
    render(
        std::slice::from_ref(&p),
        &[[2000, 3000], [0, 1000], [2000, 2500]],
        &out,
    )
    .unwrap();
    assert!(
        probe(&out).unwrap()["duration"]
            .as_u64()
            .unwrap()
            .abs_diff(2500)
            < 50
    );
    assert!(render(std::slice::from_ref(&p), &[[1200, 1100]], &out).is_err());
    let streams = run(
        cmd("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=duration",
                "-of",
                "json",
            ])
            .arg(&out),
        "",
        10,
    )
    .unwrap();
    let tracks: Value = serde_json::from_slice(&streams).unwrap();
    let durations = tracks["streams"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["duration"].as_str().unwrap().parse::<f64>().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(durations.len(), 2);
    assert!((durations[0] - durations[1]).abs() < 0.04);
    let dense: Vec<_> = (0..40).map(|i| [i * 120 + 15, i * 120 + 94]).collect();
    render(std::slice::from_ref(&p), &dense, &out).unwrap();
    assert!(
        probe(&out).unwrap()["duration"]
            .as_u64()
            .unwrap()
            .abs_diff(3160)
            < 65
    );
    // A second source with a different frame rate, aspect ratio and sound rate.
    let other = dir.path().join("clip two.mp4");
    run(
        cmd("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=blue:size=180x360:rate=25:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880:sample_rate=48000:duration=2",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ])
            .arg(&other),
        "",
        30,
    )
    .unwrap();
    let paths = vec![p, other.clone()];
    *MEDIA.lock().unwrap() = paths.clone();
    let bytes = stream(
        Request::builder()
            .uri("/clip-1-123.mp4")
            .header("range", "bytes=0-127")
            .body(vec![])
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bytes.body(), &fs::read(&other).unwrap()[..128]);
    assert!(render(&paths, &[[0, 1000]], &other).is_err());
    render(&paths, &[[4500, 5500], [6200, 6700], [500, 1000]], &out).unwrap();
    let info = probe(&out).unwrap();
    assert_eq!(info["width"], 480);
    assert!(info["duration"].as_u64().unwrap().abs_diff(2000) < 90);
}
#[cfg(windows)]
#[test]
fn closing_worker_group_stops_child() {
    let dir = tempfile::tempdir().unwrap();
    let progress = dir.path().join("running.txt");
    let mut c = cmd("ffmpeg")
        .arg("-progress")
        .arg(&progress)
        .args([
            "-loglevel",
            "error",
            "-re",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=8",
            "-f",
            "null",
            "-",
        ])
        .spawn()
        .unwrap();
    let group = worker_group(&c).unwrap();
    let start = Instant::now();
    while !progress.exists() && start.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(progress.exists());
    assert!(c.try_wait().unwrap().is_none());
    drop(group);
    let start = Instant::now();
    // Windows can return exit code 0 on job close. Check that the process
    // actually terminates well before the eight-second real-time input ends.
    c.wait().unwrap();
    assert!(start.elapsed() < Duration::from_secs(3));
}
#[test]
#[ignore = "requires local faster-whisper base model and FFmpeg flite"]
fn speech_fixture() {
    let p = Path::new(".test/sample.mp4");
    let w = speech(p, false, "en").unwrap();
    assert!(w.as_array().unwrap().len() > 8);
    assert!(!speech(p, false, "gaps").unwrap()["spans"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
#[ignore = "checks installed CLI status only"]
fn check_logins() {
    for provider in ["codex", "codex-api", "claude", "claude-api"] {
        let s = assistant::handle("status", json!({"provider":provider}));
        println!("{provider}: {s:?}");
        assert!(s.is_ok())
    }
}

#[test]
fn startup_and_relink() {
    assert_eq!(startup_project(None).unwrap(), Value::Null);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("my project.TEOMASTRO");
    fs::write(&file, r#"{"version":1}"#).unwrap();
    assert_eq!(startup_project(Some(file)).unwrap()["version"], 1);
    let project = PathBuf::from("dist/Web-MCP-tight.teomastro");
    if project.exists() && Path::new("dist/sources.local.json").exists() {
        let p = startup_project(Some(project)).unwrap();
        let paths: Vec<PathBuf> =
            serde_json::from_slice(&fs::read("dist/sources.local.json").unwrap()).unwrap();
        let (source, info) = resolve(&p["media"], &paths).unwrap();
        assert_eq!(info["name"], p["media"]["name"]);
        assert!(resolve(&p["media"], &[source.clone(), source]).is_none());
        assert!(resolve(&p["media"], &[]).is_none());
    }
}

#[test]
fn youtube_plans() {
    let info = json!({"width":1080,"height":1920,"rate":"60000/1001"});
    let plan = export::Plan::new(&info, 2160).unwrap();
    assert_eq!((plan.width, plan.height, plan.kbps), (2160, 3840, 60000));
    assert!(plan.upscale);
    assert_eq!(export::Plan::new(&info, 0).unwrap().kbps, 12000);
    assert!(export::Plan::new(&info, 4320).is_err());
}
#[test]
#[ignore = "local NVENC and recording required"]
fn nvenc_upload() {
    assert!(export::nvenc());
    let p = PathBuf::from("D:/youtube/recordings/2026-12-05 12-18-26.mp4");
    let out = Path::new(".test/upload.mp4");
    render_with(
        &[p],
        &[[935, 3330], [3655, 4750], [5005, 5850]],
        out,
        2160,
        true,
        Some(export::Bitrates {
            target: 20000,
            maximum: 25000,
            audio: 192,
        }),
        true,
    )
    .unwrap();
    let info = probe(out).unwrap();
    assert_eq!(info["width"], 3840);
    assert_eq!(info["height"], 2160);
    assert!(info["duration"].as_u64().unwrap().abs_diff(4335) < 70);
}
#[test]
fn portrait_recording_keeps_its_shape() {
    let dir = tempfile::tempdir().unwrap();
    let flat = dir.path().join("flat.mp4");
    let turned = dir.path().join("turned.mp4");
    run(
        cmd("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=480x270:rate=30:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=445:duration=2",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ])
            .arg(&flat),
        "",
        30,
    )
    .unwrap();
    run(
        cmd("ffmpeg")
            .args(["-v", "error", "-display_rotation", "90", "-i"])
            .arg(&flat)
            .args(["-c", "copy"])
            .arg(&turned),
        "",
        30,
    )
    .unwrap();
    let landscape = probe(&flat).unwrap();
    assert_eq!(
        (&landscape["width"], &landscape["height"]),
        (&json!(480), &json!(270))
    );
    let portrait = probe(&turned).unwrap();
    assert_eq!(
        (&portrait["width"], &portrait["height"]),
        (&json!(270), &json!(480))
    );
    let out = dir.path().join("out.mp4");
    render(&[turned], &[[0, 1500]], &out).unwrap();
    let made = probe(&out).unwrap();
    assert_eq!(
        (&made["width"], &made["height"]),
        (&json!(270), &json!(480))
    );
}

#[test]
fn project_folders() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(project::clean("  Τι είναι: MCP?  "), "Τι είναι MCP");
    assert_eq!(project::clean("../.."), "");
    assert!(project::create(root.path(), " ?? ").is_err());
    let first = project::create(root.path(), "My video").unwrap();
    let second = project::create(root.path(), "My video").unwrap();
    assert_eq!(second.file_name().unwrap(), "My video 2");
    assert!(first.join("recordings").is_dir());
    assert!(project::trusted(first.to_str().unwrap()).is_ok());
    assert!(project::trusted(root.path().to_str().unwrap()).is_err());
    // Outputs land in the folder and never replace an earlier one.
    let folder = json!(first);
    for name in ["My video.sbv", "My video 2.sbv"] {
        work("captions", json!({"text":"Hi","folder":folder})).unwrap();
        assert!(first.join("captions").join(name).exists());
    }
    assert!(work("captions", json!({"text":"Hi","folder":root.path()})).is_err());
    // A recording is found inside its folder without a file dialog.
    run(
        cmd("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=red:size=64x64:duration=1",
            ])
            .args(["-f", "lavfi", "-i", "sine=duration=1"])
            .arg(first.join("recordings/take.mp4")),
        "",
        30,
    )
    .unwrap();
    let info = probe(&first.join("recordings/take.mp4")).unwrap();
    let (path, _) = select_source(&info, Some(&first)).unwrap();
    assert_eq!(path, first.join("recordings/take.mp4"));
}

#[test]
fn quiet_and_loud_exports_match() {
    let dir = tempfile::tempdir().unwrap();
    let loudness = |p: &Path| -> f64 {
        let out = run(
            cmd("ffmpeg").args(["-v", "error", "-i"]).arg(p).args([
                "-vn",
                "-af",
                "ebur128=metadata=1,ametadata=print:key=lavfi.r128.I:file=-",
                "-f",
                "null",
                "-",
            ]),
            "",
            30,
        )
        .unwrap();
        let text = String::from_utf8(out).unwrap();
        text.lines()
            .rev()
            .find_map(|l| l.strip_prefix("lavfi.r128.I="))
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    };
    // Bursts with one clap that is far louder, as in a real recording.
    for volume in ["0.03", "0.5"] {
        let source = dir.path().join(format!("{volume}.mp4"));
        run(
            cmd("ffmpeg")
                .args(["-v", "error", "-f", "lavfi", "-i", "color=red:size=64x64:duration=6"])
                .args(["-f", "lavfi", "-i"])
                .arg(format!("aevalsrc='if(between(t,2,2.02),0.9,{volume}*gt(sin(2*PI*2*t),-0.5))*sin(2*PI*440*t)':s=48000:d=6"))
                .arg(&source),
            "",
            30,
        )
        .unwrap();
        let out = dir.path().join("out.mp4");
        for clips in [vec![[0, 6000]], vec![[3000, 6000], [0, 2500]]] {
            render_with(
                std::slice::from_ref(&source),
                &clips,
                &out,
                0,
                false,
                None,
                true,
            )
            .unwrap();
            let got = loudness(&out);
            assert!((got + 14.).abs() < 1., "{volume} became {got}");
        }
    }
    // Silence stays silence.
    let source = dir.path().join("silent.mp4");
    run(
        cmd("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=red:size=64x64:duration=2",
            ])
            .args(["-f", "lavfi", "-i", "anullsrc", "-t", "2"])
            .arg(&source),
        "",
        30,
    )
    .unwrap();
    let out = dir.path().join("quiet.mp4");
    render_with(&[source], &[[0, 2000]], &out, 0, false, None, true).unwrap();
}
