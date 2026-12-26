use super::*;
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
    let file = dir.path().join("my project.SPLICE");
    fs::write(&file, r#"{"version":1}"#).unwrap();
    assert_eq!(startup_project(Some(file)).unwrap()["version"], 1);
    let project = PathBuf::from("dist/Web-MCP-tight.splice");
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
        Some(export::Bitrates { target: 20000, maximum: 25000, audio: 192 }),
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
    assert_eq!((&landscape["width"], &landscape["height"]), (&json!(480), &json!(270)));
    let portrait = probe(&turned).unwrap();
    assert_eq!((&portrait["width"], &portrait["height"]), (&json!(270), &json!(480)));
    let out = dir.path().join("out.mp4");
    render(&[turned], &[[0, 1500]], &out).unwrap();
    let made = probe(&out).unwrap();
    assert_eq!((&made["width"], &made["height"]), (&json!(270), &json!(480)));
}
