use crate::media::{probe, source};
use crate::process::{cmd, err, run, Res};
use serde_json::{json, Value};
use std::{io::Write, process::Command};

#[derive(Clone, Copy, serde::Deserialize)]
pub struct Bitrates {
    pub target: u32,
    pub maximum: u32,
    pub audio: u32,
}

impl Bitrates {
    pub fn validate(self) -> Res<Self> {
        if !(1000..=150000).contains(&self.target)
            || !(self.target..=150000).contains(&self.maximum)
            || !matches!(self.audio, 128 | 192 | 256 | 320 | 384)
        {
            return Err("Invalid video or audio bitrate".into());
        }
        Ok(self)
    }
}

pub fn nvenc() -> bool {
    let mut encoder = cmd("ffmpeg");
    encoder.args([
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=size=3840x2160:rate=60",
        "-frames:v",
        "3",
    ]);
    let plan = Plan::new(&json!({"width":3840,"height":2160,"rate":"60/1"}), 2160).unwrap();
    plan.configure(&mut encoder, true, plan.defaults());
    run(encoder.args(["-f", "null", "-"]), "", 15).is_ok()
}

/// YouTube turns louder videos down to this and leaves quiet ones quiet.
const LOUDNESS: f64 = -14.;

/// Filters that bring the joined sound to YouTube's loudness. The limiter
/// lowers claps and other peaks, so the result is measured and corrected.
pub fn leveling(inputs: &Command, sound: &str) -> Res<String> {
    let chain = |gain: f64| {
        format!("volume={gain:.2}dB:precision=float,alimiter=limit=0.8:attack=5:release=60:level=false:latency=1")
    };
    let mut gain = 0.;
    for pass in 0..3 {
        let step = if pass == 0 {
            "anull".into()
        } else {
            chain(gain)
        };
        let mut script = tempfile::NamedTempFile::new().map_err(err)?;
        write!(
            script,
            "{sound},{step},ebur128=metadata=1,ametadata=print:key=lavfi.r128.I:file=-[a]"
        )
        .map_err(err)?;
        let mut c = cmd(inputs.get_program());
        c.args(inputs.get_args())
            .arg("-filter_complex_script")
            .arg(script.path());
        let out = run(c.args(["-map", "[a]", "-f", "null", "-"]), "", 3600)?;
        let measured = String::from_utf8_lossy(&out)
            .lines()
            .rev()
            .find_map(|l| l.strip_prefix("lavfi.r128.I=")?.trim().parse::<f64>().ok());
        // -70 is the bottom of the scale: silence, or too short to measure.
        let Some(loudness) = measured.filter(|l| l.is_finite() && *l > -69.) else {
            return Ok("anull".into());
        };
        gain = (gain + LOUDNESS - loudness).clamp(-20., 35.);
    }
    Ok(chain(gain))
}

#[derive(serde::Serialize)]
pub struct Plan {
    pub height: u64,
    pub width: u64,
    pub fps: f64,
    pub rate: String,
    pub kbps: u32,
    pub upscale: bool,
}
impl Plan {
    pub fn new(info: &Value, resolution: u64) -> Res<Self> {
        let w = info["width"].as_u64().unwrap_or(0);
        let h = info["height"].as_u64().unwrap_or(0);
        if w == 0 || h == 0 || !matches!(resolution, 0 | 720 | 1080 | 1440 | 2160) {
            return Err("Invalid export size".into());
        }
        let (long, short) = match resolution {
            720 => (1280, 720),
            1080 => (1920, 1080),
            1440 => (2560, 1440),
            _ => (3840, 2160),
        };
        let mut scale = (long as f64 / w.max(h) as f64).min(short as f64 / w.min(h) as f64);
        if resolution == 0 {
            scale = scale.min(1.0);
        }
        let even = |n: u64| ((n as f64 * scale / 2.).round() as u64).max(1) * 2;
        let (width, height) = (even(w), even(h));
        let rate = info["rate"].as_str().unwrap_or("30/1").to_owned();
        let fps = rate
            .split_once('/')
            .and_then(|(a, b)| Some(a.parse::<f64>().ok()? / b.parse::<f64>().ok()?))
            .filter(|n| n.is_finite() && *n > 0. && *n <= 240.)
            .ok_or("Unsupported source frame rate")?;
        let (low, high) = match width.max(height) {
            0..=854 => (2500, 4000),
            855..=1280 => (5000, 7500),
            1281..=1920 => (8000, 12000),
            1921..=2560 => (16000, 24000),
            _ => (40000, 60000),
        };
        Ok(Self {
            width,
            height,
            rate,
            fps,
            kbps: if fps >= 47. { high } else { low },
            upscale: scale > 1.0,
        })
    }
    pub fn defaults(&self) -> Bitrates {
        Bitrates {
            target: self.kbps,
            maximum: self.kbps * 5 / 4,
            audio: 192,
        }
    }

    pub fn configure(&self, c: &mut Command, gpu: bool, rates: Bitrates) {
        if gpu {
            c.args([
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p5",
                "-tune",
                "hq",
                "-rc",
                "vbr",
                "-multipass",
                "disabled",
            ]);
        } else {
            c.args(["-c:v", "libx264", "-preset", "fast"]);
        }
        c.args([
            "-profile:v",
            "high",
            "-bf",
            "2",
            "-g",
            &(self.fps * 2.).round().max(1.).to_string(),
            "-b:v",
            &format!("{}k", rates.target),
            "-maxrate",
            &format!("{}k", rates.maximum),
            "-bufsize",
            &format!("{}k", rates.maximum * 2),
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-profile:a",
            "aac_low",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-b:a",
            &format!("{}k", rates.audio),
            "-movflags",
            "+faststart",
        ]);
    }
}

pub fn options() -> Res<Value> {
    let info = probe(&source(0)?)?;
    let plans = [0, 720, 1080, 1440, 2160]
        .map(|r| Plan::new(&info, r))
        .into_iter()
        .collect::<Res<Vec<_>>>()?;
    Ok(json!({"plans":plans,"gpu":nvenc()}))
}
