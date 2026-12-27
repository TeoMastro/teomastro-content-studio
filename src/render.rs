//! Rendering the timeline to an MP4 with one FFmpeg filter graph.
use crate::{
    export,
    media::probe,
    process::{cmd, err, run, Res, CANCEL},
};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};

// A balanced decision tree keeps long ripple edits to one decoder and one
// filter chain per source. Only evaluate the branch for the current time.
pub fn timeline_expr(ranges: &[(u64, u64, u64)], time: &str, shift: bool) -> String {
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
pub fn render(paths: &[PathBuf], clips: &[[u64; 2]], dest: &Path) -> Res<()> {
    render_with(paths, clips, dest, 0, false, None, false)
}

pub fn render_with(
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
