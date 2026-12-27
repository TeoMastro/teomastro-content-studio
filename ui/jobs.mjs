// Long-running work in Rust. One job runs at a time and shows its progress.
import { $, controls, feedback, fmt, notice, on } from "./dom.mjs";
import { labelOf } from "./providers.mjs";
import { sources, state } from "./state.mjs";
import { invoke } from "./tauri.mjs";

export async function analyzeSources(action, options = {}, first = 0) {
  const files = sources(),
    result = [],
    candidates = [],
    onsets = [];
  let base = files.slice(0, first).reduce((n, f) => n + f.duration, 0);
  for (let index = first; index < files.length; index++) {
    const data = await job(action, { ...options, index });
    const duration = files[index].duration;
    if (action === "wave") {
      for (let j = 0; j < data.length; j++)
        state.wave[Math.round(base / 50) + j] = data[j];
    } else if (action === "gaps") {
      for (const [a, b] of data.spans)
        if (a < duration) result.push([base + a, base + Math.min(b, duration)]);
      for (const [a, b] of data.hesitations ?? [])
        if (a < duration) onsets.push([base + a, base + Math.min(b, duration)]);
      for (const [a, b] of data.vowels)
        if (a < duration)
          candidates.push([base + a, base + Math.min(b, duration)]);
    } else {
      for (const w of data)
        result.push({
          ...w,
          a: base + Math.max(0, w.a),
          b: base + Math.min(duration, w.b),
        });
    }
    base += duration;
  }
  if (action === "gaps") {
    state.vowels = candidates;
    state.hesitations = onsets;
  }
  return result;
}

export async function job(action, arg = null) {
  if (state.busy) throw Error("Wait for the current job or cancel it.");
  state.busy = action;
  controls();
  $("cancel").hidden = [
    "import",
    "append",
    "open",
    "reopen",
    "save",
    "captions",
    "prompt",
    "reply",
  ].includes(action);
  const label =
    {
      wave: "Reading waveform",
      gaps: "Finding pauses in the audio",
      speech: arg?.download
        ? "Preparing Whisper and transcribing locally"
        : "Transcribing locally",
      ask: "Analyzing with " + labelOf(state.provider) + " " + state.batch,
      exportInfo: "Checking source and NVIDIA encoder",
      export: arg?.gpu ? "Rendering MP4 with NVENC" : "Rendering MP4 with CPU",
      status: "Checking subscription",
    }[action] || "Working…";
  const suffix =
    sources().length > 1 && Number.isInteger(arg?.index)
      ? " · clip " + (arg.index + 1) + "/" + sources().length
      : "";
  notice(
    action === "import" && (arg?.name || arg?.sources)
      ? "Linking originals. If prompted, select " +
          (arg.sources ?? [arg]).map((x) => x.name).join(", ")
      : label + suffix,
  );
  const began = Date.now();
  let live = true,
    polling = false;
  if (!$("cancel").hidden) feedback(label + suffix + "…", "running");
  const timer = setInterval(async () => {
    if (polling || $("cancel").hidden) return;
    polling = true;
    let percent = null;
    try {
      if (action === "speech")
        percent = await invoke("job", { action: "progress", arg: null });
    } catch {
      /* The clock remains available while starting the worker. */
    } finally {
      polling = false;
    }
    if (!live) return;
    if (Number.isFinite(percent)) $("meter").value = percent;
    $("step").textContent =
      label +
      suffix +
      " · " +
      (Number.isFinite(percent) ? percent + "% · " : "") +
      fmt(Date.now() - began).slice(0, -4) +
      " elapsed" +
      (state.queuedCut ? " · First cut queued" : "");
  }, 1000);
  try {
    return await invoke("job", { action, arg });
  } finally {
    live = false;
    clearInterval(timer);
    if (!$("cancel").hidden) feedback("");
    state.busy = false;
    controls();
    $("cancel").hidden = true;
  }
}

on("cancel", () => {
  state.queuedCut = false;
  return invoke("cancel");
});

on("stop", () => $("cancel").click());
