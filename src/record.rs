//! Screen, camera and microphone recording with FFmpeg.
//!
//! Before recording, each source has its own small preview process. While
//! recording there are two processes. The grabber only captures the screen and
//! the compositor does everything else. They are separate because FFmpeg pauses
//! inputs that run ahead of others. Camera and microphone data waits in a
//! buffer during a pause, but a paused screen grabber loses frames. Windows
//! also ends screen capture during a UAC prompt or a display mode change. The
//! grabber is then started again and continues the same stream.
//!
//! Timing: DirectShow stamps the camera and microphone with timeGetTime. The
//! grabber stamps the screen with the wall clock. Both are shifted to the same
//! zero point, which lies slightly in the future so devices can start up.
//! Camera frames are stamped on arrival, because a camera's own stamps can run
//! at the wrong speed and drift away from the voice. See `camera_clock`.
use crate::{
    export,
    media::probe,
    process::{cmd, err, run, worker_group, Res, CANCEL},
    project,
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        mpsc::SyncSender,
        Arc, Mutex, OnceLock,
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};

pub const ACTIONS: [&str; 5] = ["devices", "preview", "record", "recordStop", "recorder"];
pub const HOTKEY: &str = "Ctrl+Shift+F9";
const COLOR: &str = "setparams=colorspace=bt709:range=tv:color_primaries=bt709:color_trc=bt709";
const SILENCE: f64 = -120.;

#[derive(Clone, serde::Deserialize, serde::Serialize)]
pub struct Screen {
    pub display: u32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// Output height, or 0 to keep the size of the display.
    pub output: u32,
    pub quality: u32,
}
#[derive(Clone, PartialEq, Debug, serde::Deserialize, serde::Serialize)]
pub struct Mode {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub codec: bool,
    pub format: String,
}
#[derive(Clone, serde::Deserialize, serde::Serialize)]
pub struct Camera {
    pub device: String,
    pub mode: Mode,
    pub quality: u32,
    pub mirror: bool,
    /// Milliseconds the camera needs to deliver a picture.
    pub lag: i32,
    /// Left, top and width as fractions of the canvas.
    pub x: f64,
    pub y: f64,
    pub w: f64,
}
#[derive(Clone, serde::Deserialize, serde::Serialize)]
pub struct Mic {
    pub device: String,
    pub gain: f64,
    /// Noise reduction: 0 off, 1 light, 2 strong.
    pub noise: u8,
    pub bitrate: u32,
    pub delay: i32,
}
#[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
pub struct Setup {
    pub screen: Option<Screen>,
    pub camera: Option<Camera>,
    pub mic: Option<Mic>,
}
fn even(n: f64) -> u32 {
    ((n / 2.).round() as u32).max(1) * 2
}
impl Screen {
    fn size(&self) -> (u32, u32) {
        if self.output == 0 {
            return (even(self.width as f64), even(self.height as f64));
        }
        let scale = self.output as f64 / self.height as f64;
        (even(self.width as f64 * scale), even(self.output as f64))
    }
}
impl Setup {
    pub fn validate(&self) -> Res<()> {
        let quality = |q: u32| (10..=35).contains(&q);
        if let Some(s) = &self.screen {
            if s.width == 0
                || s.height == 0
                || !matches!(s.fps, 24 | 25 | 30 | 50 | 60)
                || !matches!(s.output, 0 | 720 | 1080 | 1440 | 2160)
                || !quality(s.quality)
            {
                return Err("Invalid screen settings".into());
            }
        }
        if let Some(c) = &self.camera {
            if c.device.is_empty()
                || c.mode.width == 0
                || c.mode.height == 0
                || !(1..=240).contains(&c.mode.fps)
                || !c.mode.format.chars().all(|c| c.is_ascii_alphanumeric())
                || !quality(c.quality)
                || !(0..=1000).contains(&c.lag)
                || !(0.05..=1.).contains(&c.w)
                || !(0. ..=1.).contains(&c.x)
                || !(0. ..=1.).contains(&c.y)
            {
                return Err("Invalid camera settings".into());
            }
        }
        if let Some(m) = &self.mic {
            if m.device.is_empty()
                || !(-30. ..=30.).contains(&m.gain)
                || m.noise > 2
                || !matches!(m.bitrate, 128 | 192 | 256 | 320)
                || !(-1000..=1000).contains(&m.delay)
            {
                return Err("Invalid microphone settings".into());
            }
        }
        Ok(())
    }
}

/// Where recording time starts, on the two clocks the sources use.
struct Zero {
    wall: f64,
    device: f64,
}
impl Zero {
    fn after(seconds: f64) -> Self {
        let wall = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64();
        #[cfg(windows)]
        // SAFETY: timeGetTime has no preconditions.
        let device = unsafe { windows_sys::Win32::Media::timeGetTime() } as f64 / 1000.;
        #[cfg(not(windows))]
        let device = wall;
        Self {
            wall: wall + seconds,
            device: device + seconds,
        }
    }
}

fn camera_input(c: &mut Command, camera: &Camera) {
    let m = &camera.mode;
    c.args([
        "-thread_queue_size",
        "256",
        "-rtbufsize",
        "512M",
        "-f",
        "dshow",
    ]);
    c.args([if m.codec { "-vcodec" } else { "-pixel_format" }, &m.format]);
    c.args(["-video_size", &format!("{}x{}", m.width, m.height)]);
    c.args(["-framerate", &m.fps.to_string()]);
    c.args(["-use_video_device_timestamps", "0"]);
    c.arg("-i").arg(format!("video={}", camera.device));
}
/// Recording time for each camera frame, for `setpts`. Arrival times keep the
/// right speed but jitter by some milliseconds, which would drop and repeat
/// frames. So each frame is expected one interval after the last, and moved a
/// little towards its arrival. If they differ by over half an interval, as
/// after a lost frame or at a lower frame rate, the arrival time counts.
fn camera_clock(shift: f64, fps: u32) -> String {
    let step = 1. / fps as f64;
    format!(
        "st(1,PTS*TB-({shift:.6}));st(2,ld(1)-ld(0)-{step:.9});st(0,if(eq(N,0),ld(1),if(lt(abs(ld(2)),{:.9}),ld(1)-0.98*ld(2),max(ld(1),ld(0)+0.001))));ld(0)/TB",
        step / 2.
    )
}
fn mic_input(c: &mut Command, mic: &Mic) {
    c.args([
        "-thread_queue_size",
        "1024",
        "-f",
        "dshow",
        "-audio_buffer_size",
        "50",
    ]);
    c.arg("-i").arg(format!("audio={}", mic.device));
}
// One voice on both sides, whichever channel the microphone uses.
fn mic_filter(mic: &Mic) -> String {
    // Cut rumble below the voice, then lower steady noise. Some room sound
    // stays on purpose. Complete silence between phrases sounds broken.
    let floor = noise_floor(&mic.device);
    let clean = match mic.noise {
        0 => String::new(),
        1 => format!("{LOW_CUT},afftdn=nr=10:nf={floor:.0},"),
        _ => format!("{LOW_CUT},afftdn=nr=20:nf={floor:.0},"),
    };
    // The limiter only acts on peaks that would distort, such as a clap.
    format!(
        "aformat=channel_layouts=mono,{clean}volume={}dB:precision=float,alimiter=limit=0.89:attack=5:release=60:level=false:latency=1",
        mic.gain
    )
}
const LOW_CUT: &str = "highpass=f=80,highpass=f=80";
/// The room level of the last microphone, learned from its preview.
static ROOM: Mutex<Option<(String, f64)>> = Mutex::new(None);
/// afftdn removes noise near this level only, so a fixed value would stop
/// working when the microphone is turned up. The offset was measured.
fn noise_floor(device: &str) -> f64 {
    match &*ROOM.lock().unwrap() {
        Some((name, room)) if name == device => (room + ROOM_TO_FLOOR).clamp(-80., -25.),
        _ => -50.,
    }
}
const ROOM_TO_FLOOR: f64 = 19.;
/// The quiet moments in the last half minute, or None until there are enough.
fn room_level(levels: &VecDeque<f64>) -> Option<f64> {
    let mut heard: Vec<f64> = levels.iter().copied().filter(|l| *l > -100.).collect();
    if heard.len() < 30 {
        return None;
    }
    heard.sort_by(f64::total_cmp);
    Some(heard[heard.len() * 3 / 100])
}
/// afftdn returns sound this many seconds late and does not say so.
const NOISE_DELAY: f64 = 0.025;
const METER: &str = "astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level:file='pipe\\:2':direct=1";

fn preview_screen(s: &Screen) -> Command {
    let mut c = cmd("ffmpeg");
    c.args(["-hide_banner", "-v", "error", "-f", "lavfi", "-i"]);
    c.arg(format!("ddagrab=output_idx={}:framerate=30", s.display));
    c.args(["-vf", "hwdownload,format=bgra,scale=1280:-2:flags=bilinear"]);
    c.args(["-c:v", "mjpeg", "-q:v", "5", "-f", "image2pipe", "pipe:1"]);
    c
}
fn preview_camera(camera: &Camera) -> Command {
    let mut c = cmd("ffmpeg");
    c.args(["-hide_banner", "-v", "error"]);
    camera_input(&mut c, camera);
    c.args(["-vf", "fps=30,scale=640:-2:flags=bilinear"]);
    c.args(["-c:v", "mjpeg", "-q:v", "5", "-f", "image2pipe", "pipe:1"]);
    c
}
fn preview_mic(mic: &Mic) -> Command {
    let mut c = cmd("ffmpeg");
    c.args(["-hide_banner", "-v", "error"]);
    mic_input(&mut c, mic);
    // Listen to the room before anything is removed or turned up.
    let room = METER.replace("Peak_level", "RMS_level");
    c.args([
        "-af",
        &format!(
            "aformat=channel_layouts=mono,{LOW_CUT},{room},{},{METER}",
            mic_filter(mic)
        ),
    ]);
    c.args(["-f", "null", "-"]);
    c
}
fn grabber(s: &Screen, zero: &Zero) -> Command {
    let (w, h) = s.size();
    let mut c = cmd("ffmpeg");
    c.args([
        "-hide_banner",
        "-v",
        "error",
        "-copyts",
        "-f",
        "lavfi",
        "-i",
    ]);
    // Anchor the first frame to the frame grid. Otherwise small timer jitter
    // falls on a rounding boundary and frames are dropped and repeated.
    c.arg(format!(
        "ddagrab=output_idx={}:framerate={fps},setpts='if(eq(N,0),st(0,round((RTCTIME/1000000-{:.6})*{fps})/{fps}/TB-PTS));PTS+ld(0)'",
        s.display,
        zero.wall,
        fps = s.fps
    ));
    c.arg("-vf").arg(format!(
        "hwdownload,format=bgra,scale={w}:{h}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=nv12"
    ));
    c.args(["-c:v", "rawvideo", "-f", "nut", "pipe:1"]);
    c
}
fn encode(c: &mut Command, gpu: bool, quality: u32, fps: u32, audio: u32) {
    if gpu {
        c.args([
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p5",
            "-rc",
            "vbr",
            "-b:v",
            "0",
        ]);
        c.args(["-cq", &quality.to_string()]);
    } else {
        c.args(["-c:v", "libx264", "-preset", "veryfast"]);
        c.args(["-crf", &quality.to_string()]);
    }
    // A keyframe every second keeps seeking quick in the editor. The hybrid
    // MP4 stays readable if the app or computer stops during a recording. It
    // cannot make up for the delay of B-frames, which would put sound early.
    c.args([
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
        "-bf",
        "0",
        "-g",
        &fps.to_string(),
    ]);
    c.args([
        "-c:a",
        "aac",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-b:a",
        &format!("{audio}k"),
    ]);
    c.args(["-movflags", "+hybrid_fragmented"]);
}
/// The main recording, plus a clean camera file when there is also a screen.
fn compositor(
    setup: &Setup,
    zero: &Zero,
    pipe: &str,
    gpu: bool,
    main: &Path,
    clean: &Path,
) -> Command {
    let mut c = cmd("ffmpeg");
    c.args(["-hide_banner", "-v", "error", "-n", "-copyts"]);
    // FFmpeg also checks for the stop key this often.
    c.args(["-progress", "pipe:2", "-stats_period", "0.05"]);
    let mut graph = String::new();
    let mut input = 0;
    let bitrate = setup.mic.as_ref().map_or(128, |m| m.bitrate);
    let both = setup.screen.is_some() && setup.camera.is_some();
    match &setup.mic {
        Some(mic) => {
            mic_input(&mut c, mic);
            let late = if mic.noise > 0 { NOISE_DELAY } else { 0. };
            let shift = mic.delay as f64 / 1000. - zero.device - late;
            graph += &format!(
                "[0:a]asetpts='PTS+({shift:.6})/TB',atrim=start=0,aresample=48000:async=1:first_pts=0,{},{METER}",
                mic_filter(mic)
            );
        }
        // The editor needs a sound track, even a silent one.
        None => {
            c.args(["-re", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]);
            graph += "[0:a]anull";
        }
    }
    graph += if both { ",asplit[a][a2];" } else { "[a];" };
    if let Some(camera) = &setup.camera {
        input += 1;
        camera_input(&mut c, camera);
        graph += &format!(
            "[{input}:v]setpts='{}',trim=start=0,fps={}:start_time=0,{}scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,{COLOR}",
            camera_clock(zero.device + camera.lag as f64 / 1000., camera.mode.fps),
            camera.mode.fps,
            if camera.mirror { "hflip," } else { "" }
        );
        graph += if both {
            ",split[clean][small];"
        } else {
            "[base];"
        };
    }
    if let Some(screen) = &setup.screen {
        input += 1;
        c.args(["-thread_queue_size", "16", "-f", "nut", "-i", pipe]);
        graph += &format!(
            "[{input}:v]trim=start=0,fps={}:start_time=0,{COLOR}[{}];",
            screen.fps,
            if both { "back" } else { "base" }
        );
        if let Some(camera) = &setup.camera {
            let (w, h) = screen.size();
            let cw = even(w as f64 * camera.w).min(w);
            let ch = even(cw as f64 * camera.mode.height as f64 / camera.mode.width as f64);
            let x = (w as f64 * camera.x).round().min((w - cw) as f64);
            let y = (h as f64 * camera.y)
                .round()
                .min(h.saturating_sub(ch) as f64);
            graph += &format!(
                "[small]scale={cw}:{ch}:flags=bicubic[cam];[back][cam]overlay={x}:{y}:eof_action=repeat,{COLOR}[base];"
            );
        }
    }
    graph += "[base]split[v][watch];[watch]fps=30,scale=1280:-2:flags=bilinear[pv]";
    c.args(["-filter_complex", &graph, "-map", "[v]", "-map", "[a]"]);
    let (quality, fps) = match (&setup.screen, &setup.camera) {
        (Some(s), _) => (s.quality, s.fps),
        (_, Some(c)) => (c.quality, c.mode.fps),
        _ => (23, 30),
    };
    encode(&mut c, gpu, quality, fps, bitrate);
    c.arg(main);
    if let (true, Some(camera)) = (both, &setup.camera) {
        c.args(["-map", "[clean]", "-map", "[a2]"]);
        encode(&mut c, gpu, camera.quality, camera.mode.fps, bitrate);
        c.arg(clean);
    }
    c.args([
        "-map",
        "[pv]",
        "-c:v",
        "mjpeg",
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
    c
}

/// What a running FFmpeg process reports back.
#[derive(Default)]
struct Watch {
    frame: Mutex<Option<Vec<u8>>>,
    /// Loudest sample since the last poll, and in the whole run, in 0.01 dB.
    level: AtomicI64,
    loudest: AtomicI64,
    millis: AtomicI64,
    room: Mutex<VecDeque<f64>>,
    ended: AtomicBool,
    /// FFmpeg's own messages. They can be harmless.
    error: Mutex<String>,
    /// What the user should know about this recording.
    note: Mutex<String>,
}
impl Watch {
    fn new() -> Arc<Self> {
        let w = Self::default();
        w.level.store((SILENCE * 100.) as i64, Ordering::Relaxed);
        w.loudest.store((SILENCE * 100.) as i64, Ordering::Relaxed);
        Arc::new(w)
    }
    fn fail(&self, why: &str) {
        let mut note = self.note.lock().unwrap();
        if note.is_empty() {
            *note = why.to_owned();
        }
    }
    fn line(&self, line: &str) {
        let line = line.trim();
        if let Some(db) = line.strip_prefix("lavfi.astats.Overall.Peak_level=") {
            let db = db.parse::<f64>().unwrap_or(SILENCE).max(SILENCE);
            self.level.fetch_max((db * 100.) as i64, Ordering::Relaxed);
            self.loudest
                .fetch_max((db * 100.) as i64, Ordering::Relaxed);
        } else if let Some(db) = line.strip_prefix("lavfi.astats.Overall.RMS_level=") {
            let mut room = self.room.lock().unwrap();
            if room.len() >= 600 {
                room.pop_front();
            }
            room.push_back(db.parse().unwrap_or(f64::NEG_INFINITY));
        } else if let Some(us) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = us.parse::<i64>() {
                self.millis.fetch_max(us / 1000, Ordering::Relaxed);
            }
        } else if line.starts_with('[') || line.starts_with("Error") {
            // Progress and meter lines share this pipe. Keep the last errors.
            let mut error = self.error.lock().unwrap();
            if error.len() > 900 {
                let cut = error.char_indices().map(|(i, _)| i).find(|i| *i > 300);
                *error = error.split_off(cut.unwrap_or(0));
            }
            if !error.is_empty() {
                error.push('\n');
            }
            error.push_str(line);
        }
    }
}
/// Split a stream of JPEG pictures and keep the newest one.
fn read_frames(mut from: impl Read, watch: &Watch) {
    let mut data: Vec<u8> = vec![];
    let mut chunk = vec![0; 1 << 16];
    let mut seen = 0;
    while let Ok(n) = from.read(&mut chunk) {
        if n == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..n]);
        while let Some(end) = data[seen..].windows(2).position(|p| p == [0xFF, 0xD9]) {
            let rest = data.split_off(seen + end + 2);
            *watch.frame.lock().unwrap() = Some(std::mem::replace(&mut data, rest));
            seen = 0;
        }
        seen = data.len().saturating_sub(1);
    }
}
fn listen(child: &mut Child, watch: &Arc<Watch>, frames: bool) {
    if let Some(out) = child.stdout.take().filter(|_| frames) {
        let watch = watch.clone();
        std::thread::spawn(move || read_frames(out, &watch));
    }
    if let Some(log) = child.stderr.take() {
        let watch = watch.clone();
        std::thread::spawn(move || {
            let mut log = BufReader::new(log);
            let mut line = vec![];
            // Device names can hold bytes that are not valid UTF-8.
            while log.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
                watch.line(&String::from_utf8_lossy(&line));
                line.clear();
            }
        });
    }
}

/// A child that ends with this value, together with anything it started.
struct Worker {
    child: Child,
    #[cfg(windows)]
    _group: std::os::windows::io::OwnedHandle,
}
impl Worker {
    fn start(c: &mut Command) -> Res<Self> {
        let mut child = c
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot start FFmpeg. {e}"))?;
        #[cfg(windows)]
        {
            match worker_group(&child) {
                Ok(group) => Ok(Self {
                    child,
                    _group: group,
                }),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    Err(format!("Cannot manage FFmpeg. {e}"))
                }
            }
        }
        #[cfg(not(windows))]
        Ok(Self { child })
    }
    fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Feed {
    key: String,
    worker: Worker,
    watch: Arc<Watch>,
}
static FEEDS: Mutex<Vec<(&str, Feed)>> = Mutex::new(Vec::new());

/// Start, keep or stop the preview of each source to match the setup.
fn preview(setup: &Setup) -> Res<()> {
    setup.validate()?;
    let wanted = [
        setup
            .screen
            .as_ref()
            .map(|s| ("screen", s.display.to_string(), preview_screen(s))),
        setup.camera.as_ref().map(|c| {
            let key = json!([c.device, c.mode]).to_string();
            ("camera", key, preview_camera(c))
        }),
        setup.mic.as_ref().map(|m| {
            (
                "mic",
                json!([m.device, m.gain, m.noise]).to_string(),
                preview_mic(m),
            )
        }),
    ];
    learn_room();
    let mut feeds = FEEDS.lock().unwrap();
    // Drop first. A camera can only be open once.
    feeds.retain_mut(|(name, feed)| {
        feed.worker.running()
            && wanted
                .iter()
                .flatten()
                .any(|(n, key, _)| n == name && *key == feed.key)
    });
    for (name, key, mut command) in wanted.into_iter().flatten() {
        if feeds.iter().any(|(n, _)| *n == name) {
            continue;
        }
        let mut worker = Worker::start(&mut command)?;
        let watch = Watch::new();
        listen(&mut worker.child, &watch, name != "mic");
        feeds.push((name, Feed { key, worker, watch }));
    }
    Ok(())
}
/// Remember the room level before a microphone preview closes.
fn learn_room() {
    for (name, feed) in FEEDS.lock().unwrap().iter() {
        if *name != "mic" {
            continue;
        }
        let device = serde_json::from_str::<Value>(&feed.key).ok();
        let device = device.and_then(|k| k[0].as_str().map(str::to_owned));
        let level = room_level(&feed.watch.room.lock().unwrap());
        if let (Some(device), Some(level)) = (device, level) {
            *ROOM.lock().unwrap() = Some((device, level));
        }
    }
}
pub fn frame(name: &str) -> Option<Vec<u8>> {
    if name == "recording" {
        let recording = RECORDING.lock().unwrap();
        return recording.as_ref()?.watch.frame.lock().unwrap().clone();
    }
    let feeds = FEEDS.lock().unwrap();
    let (_, feed) = feeds.iter().find(|(n, _)| *n == name)?;
    let jpeg = feed.watch.frame.lock().unwrap().clone();
    jpeg
}

struct Recording {
    watch: Arc<Watch>,
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
    main: PathBuf,
    mic: bool,
}
static RECORDING: Mutex<Option<Recording>> = Mutex::new(None);
static CLOSING: AtomicBool = AtomicBool::new(false);

/// Carries raw frames from the grabber to the compositor. The queue lets the
/// compositor hesitate without holding up the grabber.
#[cfg(windows)]
struct Pipe {
    name: String,
    file: File,
}
#[cfg(windows)]
impl Pipe {
    fn new() -> Res<Self> {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::{
            Foundation::INVALID_HANDLE_VALUE, Storage::FileSystem::*, System::Pipes::*,
        };
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let name = format!(r"\\.\pipe\content-studio-{}-{unique}", std::process::id());
        let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
        // SAFETY: the name is null terminated and outlives the call. A valid
        // handle is owned by the File from here on.
        let file = unsafe {
            let handle = CreateNamedPipeW(
                wide.as_ptr(),
                PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                1 << 22,
                0,
                0,
                std::ptr::null(),
            );
            if handle == INVALID_HANDLE_VALUE {
                return Err(err(std::io::Error::last_os_error()));
            }
            File::from_raw_handle(handle as _)
        };
        Ok(Self { name, file })
    }
    /// Returns the queue. The compositor sees the end once every copy is gone.
    fn open(self) -> SyncSender<Vec<u8>> {
        let (send, receive) = std::sync::mpsc::sync_channel::<Vec<u8>>(384);
        std::thread::spawn(move || {
            use std::os::windows::io::AsRawHandle;
            let mut file = self.file;
            // SAFETY: the handle stays open for this blocking call. An error
            // here means the reader connected first, which is fine.
            unsafe {
                windows_sys::Win32::System::Pipes::ConnectNamedPipe(
                    file.as_raw_handle() as _,
                    std::ptr::null_mut(),
                );
            }
            for chunk in receive {
                if file.write_all(&chunk).is_err() {
                    break;
                }
            }
        });
        send
    }
}
/// A grabber that writes into the queue. Repeated NUT headers are valid, so a
/// second grabber can follow the first one.
fn grab(
    screen: &Screen,
    zero: &Zero,
    queue: &SyncSender<Vec<u8>>,
    log: &Arc<Watch>,
) -> Res<Worker> {
    let mut worker = Worker::start(&mut grabber(screen, zero))?;
    #[cfg(test)]
    tests::GRABBER.store(worker.child.id(), Ordering::Relaxed);
    if let Some(mut out) = worker.child.stdout.take() {
        let (queue, log) = (queue.clone(), log.clone());
        std::thread::spawn(move || loop {
            let mut chunk = vec![0; 1 << 20];
            match out.read(&mut chunk) {
                Ok(n) if n > 0 => chunk.truncate(n),
                _ => break,
            }
            log.millis.store(1, Ordering::Relaxed);
            if queue.send(chunk).is_err() {
                break;
            }
        });
    }
    listen(&mut worker.child, log, false);
    Ok(worker)
}

/// Reads the keys directly. A registered hotkey never arrives while a game
/// that turns hotkeys off has the focus.
#[cfg(windows)]
fn hotkey_pressed() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    [VK_CONTROL, VK_SHIFT, VK_F9]
        .into_iter()
        // SAFETY: GetAsyncKeyState has no preconditions.
        .all(|key| unsafe { GetAsyncKeyState(key as i32) } < 0)
}

/// Begin recording into the folder.
#[cfg(windows)]
fn begin(
    setup: Setup,
    folder: &Path,
    stamp: &str,
    gpu: bool,
    done: impl FnOnce() + Send + 'static,
) -> Res<()> {
    setup.validate()?;
    if setup.screen.is_none() && setup.camera.is_none() {
        return Err("Add a screen or a camera first".into());
    }
    let mut slot = RECORDING.lock().unwrap();
    if slot.is_some() {
        return Err("Already recording".into());
    }
    let stamp = project::clean(stamp);
    if stamp.is_empty() {
        return Err("Missing recording name".into());
    }
    let dir = folder.join("recordings");
    fs::create_dir_all(&dir).map_err(err)?;
    let main = dir.join(format!("{stamp}.mp4"));
    let clean = dir.join(format!("{stamp} camera.mp4"));
    if main.exists() || clean.exists() {
        return Err("That recording already exists. Try again.".into());
    }
    learn_room();
    // Previews hold the camera, so close them first.
    FEEDS.lock().unwrap().clear();
    // Cameras take around two seconds to open.
    let zero = Zero::after(if setup.camera.is_some() { 3. } else { 1.5 });
    let pipe = Pipe::new()?;
    let name = pipe.name.clone();
    let watch = Watch::new();
    let mut worker = Worker::start(&mut compositor(&setup, &zero, &name, gpu, &main, &clean))?;
    let mut input = worker.child.stdin.take();
    listen(&mut worker.child, &watch, true);
    let trouble = Watch::new();
    let mut source = match &setup.screen {
        Some(screen) => {
            let queue = pipe.open();
            let worker = grab(screen, &zero, &queue, &trouble)?;
            Some((screen.clone(), queue, Some(worker), Instant::now()))
        }
        None => None,
    };
    let stop = Arc::new(AtomicBool::new(false));
    let (seen, asked) = (watch.clone(), stop.clone());
    let thread = std::thread::spawn(move || {
        let mut stopping: Option<Instant> = None;
        let mut retry = Instant::now();
        let mut breaks = 0;
        while worker.running() {
            if hotkey_pressed() {
                asked.store(true, Ordering::Relaxed);
            }
            if let Some((screen, queue, worker, healthy)) = &mut source {
                if worker.as_mut().is_some_and(|w| w.running()) {
                    *healthy = Instant::now();
                } else if stopping.is_none() {
                    // Never having had a picture means the display is gone.
                    let had_picture = trouble.millis.load(Ordering::Relaxed) > 0;
                    let patience = if had_picture { 120 } else { 4 };
                    if healthy.elapsed() > Duration::from_secs(patience) {
                        let why = trouble.error.lock().unwrap().clone();
                        seen.fail(&format!("Screen capture stopped. {why}"));
                        asked.store(true, Ordering::Relaxed);
                    } else if retry.elapsed() > Duration::from_millis(400) {
                        retry = Instant::now();
                        breaks += u32::from(worker.is_some() && had_picture);
                        *worker = grab(screen, &zero, queue, &trouble).ok();
                    }
                }
            }
            if stopping.is_none() && asked.load(Ordering::Relaxed) {
                // FFmpeg finishes the file when it reads q.
                if let Some(input) = &mut input {
                    let _ = input.write_all(b"q").and_then(|_| input.flush());
                }
                stopping = Some(Instant::now());
            }
            // The grabber runs until the end, so the last frames are complete.
            // Close it if the compositor hangs while waiting for a frame.
            if stopping.is_some_and(|t| t.elapsed() > Duration::from_secs(1)) {
                source = None;
            }
            if stopping.is_some_and(|t| t.elapsed() > Duration::from_secs(45)) {
                seen.fail("FFmpeg did not finish the file in time.");
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        drop(worker);
        drop(source);
        if breaks > 0 {
            seen.fail("Windows interrupted the screen capture. The picture freezes for a moment there, but sound and camera continue.");
        }
        // Release the writer if the compositor never opened the pipe.
        let _ = File::open(&name);
        // Let the log reader finish before the result is read.
        std::thread::sleep(Duration::from_millis(60));
        if stopping.is_none() {
            let why = seen.error.lock().unwrap().clone();
            seen.fail(&format!("The recording ended early. {why}"));
        }
        seen.ended.store(true, Ordering::Relaxed);
        done();
    });
    *slot = Some(Recording {
        watch,
        stop,
        thread,
        main,
        mic: setup.mic.is_some(),
    });
    Ok(())
}
fn finish() -> Res<Value> {
    let recording = RECORDING
        .lock()
        .unwrap()
        .take()
        .ok_or("Nothing is recording")?;
    recording.stop.store(true, Ordering::Relaxed);
    recording
        .thread
        .join()
        .map_err(|_| "The recorder stopped unexpectedly")?;
    let why = recording.watch.note.lock().unwrap().clone();
    let log = recording.watch.error.lock().unwrap().clone();
    // Probing obeys the shared cancel flag, which may be left over.
    CANCEL.store(false, Ordering::Relaxed);
    let info = probe(&recording.main).map_err(|e| {
        format!(
            "Recording failed. {}",
            [&why, &log, &e]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap()
        )
    })?;
    let quiet = recording.watch.loudest.load(Ordering::Relaxed) < -6000;
    let warning = if !why.is_empty() {
        why
    } else if recording.mic && quiet {
        "The microphone was silent. Check that it is not muted.".into()
    } else {
        String::new()
    };
    Ok(json!({"media":info,"warning":warning}))
}
/// Finish a recording before the app closes, so the file is complete.
pub fn shutdown() {
    CLOSING.store(true, Ordering::Relaxed);
    if RECORDING.lock().unwrap().is_some() {
        let _ = finish();
    }
    if let Ok(mut feeds) = FEEDS.lock() {
        feeds.clear();
    }
}
fn status() -> Value {
    let read = |w: &Watch, ended: bool| {
        json!({
            "level": w.level.swap((SILENCE * 100.) as i64, Ordering::Relaxed) as f64 / 100.,
            "millis": w.millis.load(Ordering::Relaxed),
            "ended": ended,
            "error": if ended { w.error.lock().unwrap().clone() } else { String::new() },
        })
    };
    if let Some(r) = RECORDING.lock().unwrap().as_ref() {
        return json!({"recording": read(&r.watch, r.watch.ended.load(Ordering::Relaxed))});
    }
    let mut feeds = FEEDS.lock().unwrap();
    let mut out = json!({});
    for (name, feed) in feeds.iter_mut() {
        let ended = !feed.worker.running();
        out[*name] = read(&feed.watch, ended);
    }
    out
}

/// Names and ids from FFmpeg's DirectShow listing.
fn parse_devices(log: &str) -> Vec<(String, String, bool)> {
    let mut found: Vec<(String, String, bool)> = vec![];
    for line in log.lines() {
        let Some((_, rest)) = line.split_once('"') else {
            continue;
        };
        let Some((text, tail)) = rest.rsplit_once('"') else {
            continue;
        };
        if line.contains("Alternative name") {
            if let Some(last) = found.last_mut() {
                last.1 = text.to_owned();
            }
        } else if tail.contains("(video)") || tail.contains("(audio)") {
            found.push((text.to_owned(), text.to_owned(), tail.contains("(video)")));
        }
    }
    found
}
/// Camera formats, largest first, one per size and highest frame rate.
fn parse_modes(log: &str) -> Vec<Mode> {
    let mut modes: Vec<Mode> = vec![];
    for line in log.lines() {
        let Some((_, max)) = line.split_once("max s=") else {
            continue;
        };
        let word = |key: &str| {
            let (_, rest) = line.split_once(key)?;
            rest.split_whitespace().next().map(str::to_owned)
        };
        let codec = word("vcodec=");
        let Some(format) = codec.clone().or_else(|| word("pixel_format=")) else {
            continue;
        };
        let mut parts = max.split_whitespace();
        let size = parts.next().and_then(|s| s.split_once('x'));
        let fps = parts.next().and_then(|s| s.strip_prefix("fps="));
        let (Some((w, h)), Some(fps)) = (size, fps) else {
            continue;
        };
        let (Ok(width), Ok(height), Ok(fps)) = (w.parse(), h.parse(), fps.parse::<f64>()) else {
            continue;
        };
        let mode = Mode {
            width,
            height,
            fps: fps.round() as u32,
            codec: codec.is_some(),
            format,
        };
        // JPEG frames stand alone, so they start fast and add no delay.
        let rank = |m: &Mode| (m.fps, m.format == "mjpeg", !m.codec);
        match modes
            .iter_mut()
            .find(|m| (m.width, m.height) == (width, height))
        {
            Some(old) if rank(&mode) > rank(old) => *old = mode,
            Some(_) => {}
            None => modes.push(mode),
        }
    }
    modes.retain(|m| m.fps > 0);
    modes.sort_by_key(|m| std::cmp::Reverse((m.width * m.height, m.fps)));
    modes
}
// These listings always exit with an error, because nothing is opened.
fn listing(args: &[&str]) -> Res<String> {
    let out = cmd("ffmpeg")
        .arg("-hide_banner")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Cannot start FFmpeg. {e}"))?;
    Ok(String::from_utf8_lossy(&out.stderr).into_owned())
}
fn display(index: u32) -> Option<Value> {
    let out = cmd("ffprobe")
        .args(["-v", "error", "-f", "lavfi", "-i"])
        .arg(format!("ddagrab=output_idx={index}"))
        .args(["-show_entries", "stream=width,height", "-of", "csv=p=0"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let (w, h) = text.trim().split_once(',')?;
    Some(json!({"display":index,"width":w.parse::<u32>().ok()?,"height":h.parse::<u32>().ok()?}))
}
fn gpu() -> bool {
    static FOUND: OnceLock<bool> = OnceLock::new();
    *FOUND.get_or_init(export::nvenc)
}
fn devices() -> Res<Value> {
    if !cfg!(windows) {
        return Err("Recording needs Windows for now. Import a video instead.".into());
    }
    let help = run(
        cmd("ffmpeg").args(["-hide_banner", "-h", "muxer=mp4"]),
        "",
        15,
    )?;
    if !String::from_utf8_lossy(&help).contains("hybrid_fragmented") {
        return Err("Recording needs FFmpeg 7.1 or newer.".into());
    }
    std::thread::scope(|s| {
        let encoder = s.spawn(gpu);
        let displays = s.spawn(|| (0..8).map_while(display).collect::<Vec<_>>());
        let found = parse_devices(&listing(&[
            "-list_devices",
            "true",
            "-f",
            "dshow",
            "-i",
            "dummy",
        ])?);
        let cameras: Vec<_> = found
            .iter()
            .filter(|d| d.2)
            .map(|(name, id, _)| {
                let (name, id) = (name.clone(), id.clone());
                s.spawn(move || {
                    let input = format!("video={id}");
                    let log = listing(&["-list_options", "true", "-f", "dshow", "-i", &input]);
                    json!({"name":name,"id":id,"modes":parse_modes(&log.unwrap_or_default())})
                })
            })
            .collect();
        let cameras: Vec<_> = cameras
            .into_iter()
            .filter_map(|c| c.join().ok())
            .filter(|c| c["modes"].as_array().is_some_and(|m| !m.is_empty()))
            .collect();
        let mics: Vec<_> = found
            .iter()
            .filter(|d| !d.2)
            .map(|(name, id, _)| json!({"name":name,"id":id}))
            .collect();
        Ok(json!({
            "displays": displays.join().unwrap_or_default(),
            "cameras": cameras,
            "mics": mics,
            "gpu": encoder.join().unwrap_or(false),
            "hotkey": HOTKEY,
        }))
    })
}
pub fn handle(app: &tauri::AppHandle, action: &str, arg: Value) -> Res<Value> {
    match action {
        "devices" => devices(),
        "recorder" => Ok(status()),
        "preview" => {
            if RECORDING.lock().unwrap().is_none() {
                preview(&serde_json::from_value(arg).map_err(err)?)?;
            }
            Ok(json!(true))
        }
        #[cfg(windows)]
        "record" => {
            use tauri::Manager;
            let folder = project::trusted(arg["folder"].as_str().unwrap_or(""))?;
            let setup: Setup = serde_json::from_value(arg["setup"].clone()).map_err(err)?;
            let window = app.get_webview_window("main").ok_or("Missing window")?;
            let hide = arg["hide"] == true;
            if hide {
                // Windows leaves protected windows out of screen captures.
                window.set_content_protected(true).map_err(err)?;
            }
            let shown = window.clone();
            let started = begin(
                setup,
                &folder,
                arg["name"].as_str().unwrap_or(""),
                gpu(),
                move || {
                    // Window calls wait for the main thread. When the app is
                    // closing, that thread is waiting for this one.
                    if hide && !CLOSING.load(Ordering::Relaxed) {
                        let _ = shown.set_content_protected(false);
                        let _ = shown.unminimize();
                        let _ = shown.set_focus();
                    }
                },
            );
            match started {
                Ok(()) => {
                    if hide {
                        let _ = window.minimize();
                    }
                    Ok(json!(true))
                }
                Err(e) => {
                    let _ = window.set_content_protected(false);
                    Err(e)
                }
            }
        }
        "recordStop" => finish(),
        _ => {
            let _ = app;
            Err("Recording needs Windows for now.".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::render::render_with;
    pub static GRABBER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    #[test]
    fn reads_device_listing() {
        let log = r#"[in#0 @ 1] "Insta360 Link 2C" (video)
[in#0 @ 1]   Alternative name "@device_pnp_\\?\usb#vid"
12:08 I PipeClient.cpp:0205:  ClientClosed was called
[in#0 @ 1] "Μικρόφωνο (Insta360 Link 2C)" (audio)
[in#0 @ 1]   Alternative name "@device_cm_{33}\wave_{84}"
Error opening input file dummy."#;
        let found = parse_devices(log);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].1, r"@device_pnp_\\?\usb#vid");
        assert!(found[0].2 && !found[1].2);
        assert_eq!(found[1].0, "Μικρόφωνο (Insta360 Link 2C)");
    }
    #[test]
    fn prefers_jpeg_camera_modes() {
        let log = "
 vcodec=h264  min s=1920x1080 fps=24 max s=1920x1080 fps=30
 vcodec=mjpeg  min s=1920x1080 fps=24 max s=1920x1080 fps=30 (pc, bt470bg/bt709/unknown, center)
 pixel_format=yuyv422  min s=640x480 fps=5 max s=640x480 fps=29.97
 vcodec=mjpeg  min s=3840x2160 fps=24 max s=3840x2160 fps=30";
        let modes = parse_modes(log);
        assert_eq!(modes.len(), 3);
        assert_eq!(modes[0].width, 3840);
        assert_eq!(modes[1].format, "mjpeg");
        assert_eq!((modes[2].fps, modes[2].codec), (30, false));
    }
    #[test]
    fn sizes_and_limits() {
        let mut s = Screen {
            display: 0,
            width: 2560,
            height: 1440,
            fps: 60,
            output: 0,
            quality: 20,
        };
        assert_eq!(s.size(), (2560, 1440));
        s.output = 1080;
        assert_eq!(s.size(), (1920, 1080));
        let mut setup = Setup {
            screen: Some(s),
            ..Default::default()
        };
        assert!(setup.validate().is_ok());
        setup.screen.as_mut().unwrap().fps = 1000;
        assert!(setup.validate().is_err());
    }
    #[test]
    fn splits_pictures_and_reads_the_meter() {
        let watch = Watch::new();
        read_frames(
            &[0xFF, 0xD8, 1, 0xFF, 0xD9, 0xFF, 0xD8, 2, 0xFF, 0xD9, 0xFF][..],
            &watch,
        );
        assert_eq!(
            watch.frame.lock().unwrap().as_deref(),
            Some(&[0xFF, 0xD8, 2, 0xFF, 0xD9][..])
        );
        watch.line("lavfi.astats.Overall.Peak_level=-inf");
        watch.line("lavfi.astats.Overall.Peak_level=-12.5");
        watch.line("out_time_us=1500000");
        watch.line("frame=12");
        assert_eq!(watch.level.load(Ordering::Relaxed), -1250);
        assert_eq!(watch.millis.load(Ordering::Relaxed), 1500);
        assert!(watch.error.lock().unwrap().is_empty());
    }
    /// Video must start with the sound, or every recording is out of sync.
    #[test]
    fn video_and_sound_start_together() {
        let dir = tempfile::tempdir().unwrap();
        for gpu in [false, true] {
            if gpu && !super::gpu() {
                continue;
            }
            let file = dir.path().join(format!("{gpu}.mp4"));
            let mut c = cmd("ffmpeg");
            c.args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=640x360:rate=30:duration=2",
            ]);
            c.args(["-f", "lavfi", "-i", "sine=duration=2"]);
            encode(&mut c, gpu, 23, 30, 128);
            run(c.arg(&file), "", 30).unwrap();
            let out = run(
                cmd("ffprobe")
                    .args([
                        "-v",
                        "error",
                        "-show_entries",
                        "stream=start_time",
                        "-of",
                        "csv=p=0",
                    ])
                    .arg(&file),
                "",
                10,
            )
            .unwrap();
            for start in String::from_utf8(out).unwrap().split_whitespace() {
                assert!(
                    start.parse::<f64>().unwrap().abs() < 0.001,
                    "starts at {start}"
                );
            }
        }
    }
    /// Frames that arrive unevenly must neither drift nor be dropped.
    #[test]
    fn camera_follows_real_time() {
        // The camera sends slightly fewer frames than it claims, with up to
        // 8 ms of jitter, and a second mode at half the rate.
        for (rate, limit) in [(29.9677, 0.004), (15., 0.009)] {
            let arrival = format!("(1000+N/{rate}+0.008*(2*random(0)-1))/TB");
            let out = run(
                cmd("ffmpeg")
                    .args(["-v", "error", "-f", "lavfi", "-i"])
                    .arg("color=size=16x16:rate=30:duration=300")
                    .arg("-vf")
                    .arg(format!(
                        "settb=1/10000000,setpts='{arrival}',setpts='{}'",
                        camera_clock(1000., 30)
                    ))
                    .args(["-fps_mode", "passthrough", "-enc_time_base", "1:1000000"])
                    .args(["-c:v", "rawvideo", "-f", "framecrc", "-"]),
                "",
                60,
            )
            .unwrap();
            let times: Vec<f64> = String::from_utf8(out)
                .unwrap()
                .lines()
                .filter(|l| !l.starts_with('#'))
                .map(|l| l.split(',').nth(2).unwrap().trim().parse::<f64>().unwrap() / 1e6)
                .collect();
            assert_eq!(times.len(), 9000);
            for (n, time) in times.iter().enumerate().skip(100) {
                let off = time - n as f64 / rate;
                assert!(off.abs() < limit, "frame {n} at {rate} fps is {off} off");
            }
            if rate > 20. {
                // Two frames in one 30 fps slot means that one is dropped.
                let slots: Vec<i64> = times.iter().map(|t| (t * 30.).round() as i64).collect();
                let dropped = slots[100..].windows(2).filter(|w| w[0] == w[1]).count();
                assert!(dropped < 20, "{dropped} frames dropped");
            }
        }
    }
    #[test]
    fn noise_reduction_delay_is_known() {
        let onset = |noise: u8| {
            let mic = Mic {
                device: "x".into(),
                gain: 0.,
                noise,
                bitrate: 192,
                delay: 0,
            };
            let sound = run(
                cmd("ffmpeg")
                    .args(["-v", "error", "-f", "lavfi", "-i"])
                    .arg("aevalsrc='if(gte(t,1),0.8*sin(2*PI*1000*t),0)':s=48000:d=2")
                    .args([
                        "-af",
                        &mic_filter(&mic),
                        "-f",
                        "s16le",
                        "-ac",
                        "1",
                        "-ar",
                        "48000",
                        "-",
                    ]),
                "",
                30,
            )
            .unwrap();
            let loud = |b: &[u8; 2]| i16::from_le_bytes(*b).unsigned_abs() > 8000;
            sound.as_chunks::<2>().0.iter().position(loud).unwrap() as f64 / 48000.
        };
        let plain = onset(0);
        for noise in [1, 2] {
            let late = onset(noise) - plain;
            assert!(
                (late - NOISE_DELAY).abs() < 0.006,
                "noise {noise} is {late} late"
            );
        }
    }
    /// Records this computer's screen, first camera and first microphone.
    #[cfg(windows)]
    #[test]
    #[ignore = "records the real screen, camera and microphone"]
    fn records_and_exports_4k() {
        let found = devices().unwrap();
        println!("{found}");
        let screen = &found["displays"][0];
        let camera = &found["cameras"][0];
        let modes = camera["modes"].as_array().unwrap();
        let mode = modes
            .iter()
            .find(|m| m["height"] == 1080)
            .unwrap_or(&modes[0]);
        let mic = found["mics"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["name"].as_str().unwrap().contains("Razer"))
            .unwrap_or(&found["mics"][0]);
        let setup: Setup = serde_json::from_value(json!({
            "screen": {"display":0,"width":screen["width"],"height":screen["height"],"fps":60,"output":0,"quality":20},
            "camera": {"device":camera["id"],"mode":mode,"quality":20,"mirror":false,"lag":90,"x":0.76,"y":0.72,"w":0.22},
            "mic": {"device":mic["id"],"gain":0,"noise":2,"bitrate":192,"delay":0},
        })).unwrap();
        preview(&setup).unwrap();
        std::thread::sleep(Duration::from_secs(4));
        println!("preview {}", status());
        for name in ["screen", "camera"] {
            assert!(frame(name).is_some(), "no {name} preview");
        }
        let dir = PathBuf::from(".test/recording");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        begin(setup, &dir, "take", gpu(), || {}).unwrap();
        std::thread::sleep(Duration::from_secs(7));
        // Losing the grabber, as in a UAC prompt, must not end the recording.
        let lost = GRABBER.load(Ordering::Relaxed);
        cmd("taskkill")
            .args(["/F", "/PID", &lost.to_string()])
            .output()
            .unwrap();
        std::thread::sleep(Duration::from_secs(6));
        assert_ne!(GRABBER.load(Ordering::Relaxed), lost);
        println!("recording {}", status());
        assert!(frame("recording").is_some());
        let stopped = Instant::now();
        let result = finish().unwrap();
        println!("stopped in {:?} {result}", stopped.elapsed());
        assert!(result["warning"].as_str().unwrap().contains("interrupted"));
        let take = dir.join("recordings/take.mp4");
        let clean = probe(&dir.join("recordings/take camera.mp4")).unwrap();
        let length = result["media"]["duration"].as_u64().unwrap();
        assert!(length > 8000);
        assert!(clean["duration"].as_u64().unwrap().abs_diff(length) < 150);
        assert_eq!(result["media"]["width"], screen["width"]);
        let out = dir.join("export.mp4");
        render_with(
            &[take],
            &[[500, 2500], [4000, 6000]],
            &out,
            2160,
            gpu(),
            None,
            true,
        )
        .unwrap();
        let made = probe(&out).unwrap();
        println!("export {made}");
        assert_eq!(made["height"], 2160);
    }
}
