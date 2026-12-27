import {
  length,
  slice,
  replace,
  restoreRange,
  locate,
  mapped,
  captions,
  joins,
  firstCut,
  speechOnTimeline,
  supplement,
  opening,
  apply,
  carry,
} from "./edit.mjs";
import { createRecorder, stamp } from "./record.mjs";
const $ = (id) => document.getElementById(id),
  initialVideo = $("video"),
  track = $("track"),
  canvas = document.querySelector("canvas");
const { invoke, convertFileSrc } = window.__TAURI__.core;
const fmt = (t) =>
  new Date(Math.max(0, t)).toISOString().slice(t >= 3600000 ? 11 : 14, 23);
let cuts = [],
  inspected = -1;
let media,
  clips = [],
  words = [],
  spans = null,
  vowels = [],
  hesitations = [],
  transcriptLanguage = null,
  wave = [],
  v = initialVideo,
  standby = initialVideo.cloneNode(false),
  upcoming = null,
  mediaKey = 0,
  undo = [],
  redo = [],
  buffer = [],
  t = 0,
  sel = null,
  active,
  proposals = [],
  busy = false,
  queuedCut = false,
  batch = "",
  revision = 0,
  provider = "",
  draft = null,
  playing = false,
  stopAt = Infinity,
  anchor,
  visibleWords = [],
  shelved = null,
  // The open project folder, or null for a video opened on its own.
  folder = null,
  unsaved = null,
  saving = null;
// Pending suggestions for each timeline state in this session's undo history.
const snapshots = new WeakMap();
const current = () => draft ?? clips,
  total = () => length(current());
const folderName = () => folder?.split(/[\\/]/).pop() ?? "";
const sources = () => media?.sources ?? (media ? [media] : []);
function labelSources() {
  const files = sources();
  $("showFolder").hidden = !folder;
  if (!files.length) {
    $("filename").textContent = folderName() || "Untitled";
    $("filename").title = folder ?? "";
    return;
  }
  $("filename").textContent =
    (folder ? folderName() + "  ·  " : "") +
    (files.length === 1
      ? media.name + " · " + media.width + " × " + media.height
      : files.length + " videos · " + files[0].name);
  $("filename").title = files.map((s, i) => i + 1 + ". " + s.name).join("\n");
}
async function analyzeSources(action, options = {}, first = 0) {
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
        wave[Math.round(base / 50) + j] = data[j];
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
    vowels = candidates;
    hesitations = onsets;
  }
  return result;
}
function notice(text, error = false) {
  $("notice").textContent = text;
  $("notice").title = text;
  $("notice").className = error ? "error" : "";
  if (error && !busy) feedback(text, "error");
}
function feedback(message, mode = "") {
  $("feedback").hidden = !message;
  $("feedback").className = mode;
  $("step").textContent = message;
  $("meter").hidden = $("stop").hidden = mode !== "running";
  $("showTranscript").hidden = mode !== "empty" && mode !== "error";
  if (mode === "running") $("meter").removeAttribute("value");
}
function controls() {
  $("append").disabled = !media || !!busy;
  for (const id of [
    "language",
    "silences",
    "pauseLength",
    "fillers",
    "retakes",
    "pad",
  ])
    $(id).disabled = !!busy && busy !== "wave";
  for (const id of [
    "export",
    "send",
    "transcribe",
    "download",
    "save",
    "analyze",
  ])
    $(id).disabled =
      !media ||
      (!!busy && !(id === "analyze" && busy === "wave" && !queuedCut));
  for (const id of ["import", "open", "choose", "resume"])
    $(id).disabled = !!busy;
  $("captions").disabled = !!busy || !visibleWords.length;
  $("analyze").textContent = queuedCut
    ? "First cut queued…"
    : busy === "speech"
      ? "Transcribing…"
      : busy === "ask"
        ? "Analyzing…"
        : "✧  Create first cut";
}
function on(id, fn) {
  $(id).onclick = () =>
    Promise.resolve()
      .then(fn)
      .catch((e) => notice(String(e), true));
}
async function job(action, arg = null) {
  if (busy) throw Error("Wait for the current job or cancel it.");
  busy = action;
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
      ask: "Analyzing with " + labelOf(provider) + " " + batch,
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
      (queuedCut ? " · First cut queued" : "");
  }, 1000);
  try {
    return await invoke("job", { action, arg });
  } finally {
    live = false;
    clearInterval(timer);
    if (!$("cancel").hidden) feedback("");
    busy = false;
    controls();
    $("cancel").hidden = true;
  }
}
on("cancel", () => {
  queuedCut = false;
  return invoke("cancel");
});
on("stop", () => $("cancel").click());
on("showTranscript", () => {
  tab("transcript");
  feedback("");
});
function tab(id) {
  document.querySelectorAll(".panel").forEach((p) => (p.hidden = p.id !== id));
  document
    .querySelectorAll("nav button")
    .forEach((b) => b.classList.toggle("selected", b.dataset.tab === id));
}
document
  .querySelectorAll("nav button")
  .forEach((b) => (b.onclick = () => tab(b.dataset.tab)));
const project = () => ({
  version: 1,
  media,
  clips,
  words,
  undo,
  redo,
  analysisVersion: 4,
  spans,
  vowels,
  hesitations,
  transcriptLanguage,
  language: $("language").value,
  proposals,
});
$("language").value = localStorage.getItem("speechLanguage") || "el";
$("language").onchange = () => {
  localStorage.setItem("speechLanguage", $("language").value);
  if (media && transcriptLanguage !== $("language").value) {
    // Keep the replaced transcript so switching straight back does not
    // need another transcription of the same recording.
    const earlier = shelved;
    if (words.length) shelved = { media, language: transcriptLanguage, words };
    const back =
      earlier?.media === media && earlier.language === $("language").value;
    words = back ? earlier.words : [];
    proposals = [];
    transcriptLanguage = back ? earlier.language : null;
    revision++;
    refresh();
    autosave();
    feedback(
      back
        ? "Language changed. Restored the earlier transcript."
        : "Language changed. Create first cut to transcribe again.",
    );
  }
};
function autosave() {
  if (folder) {
    unsaved = { folder, project: project() };
    saving ??= saveFolder();
    return;
  }
  try {
    localStorage.setItem("autosave", JSON.stringify(project()));
    localStorage.removeItem("lastProject");
  } catch {
    notice("Autosave full. Use Save as.", true);
  }
}
// Edits in a project folder are written to its project.teomastro as they happen.
async function saveFolder() {
  try {
    while (unsaved) {
      const next = unsaved;
      unsaved = null;
      await invoke("job", { action: "saveProject", arg: next });
      localStorage.setItem("lastProject", next.folder);
    }
  } catch (error) {
    notice("Could not save the project. " + error, true);
  } finally {
    saving = null;
  }
}
function validate(p) {
  const valid = (c) =>
    Array.isArray(c) &&
    c.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        pair.every(Number.isSafeInteger) &&
        pair[0] >= 0 &&
        pair[0] < pair[1] &&
        pair[1] <= p.media.duration,
    );
  if (
    p?.version !== 1 ||
    !Number.isSafeInteger(p.media?.duration) ||
    p.media.duration <= 0 ||
    !Array.isArray(p.undo) ||
    !Array.isArray(p.redo) ||
    !Array.isArray(p.words) ||
    !valid(p.clips) ||
    (p.spans != null && !valid(p.spans)) ||
    (p.hesitations != null && !valid(p.hesitations)) ||
    (p.vowels != null && !valid(p.vowels)) ||
    !p.undo.every(valid) ||
    !p.redo.every(valid) ||
    !p.words.every(
      (w) =>
        typeof w.text === "string" &&
        Number.isSafeInteger(w.a) &&
        w.a >= 0 &&
        Number.isSafeInteger(w.b) &&
        w.b > w.a,
    )
  )
    throw Error("Invalid project");
  if (p.proposals != null) {
    if (
      !Array.isArray(p.proposals) ||
      !p.proposals.every((e) => typeof e?.reason === "string")
    )
      throw Error("Invalid suggestions");
    apply(p.clips, p.proposals, p.media.duration);
  }
}
async function load(p, into = null, recorded = null) {
  if (p) validate(p);
  pause();
  const expected = p?.media ?? recorded;
  const info = await job(
    "import",
    expected || into ? { ...expected, folder: into } : null,
  );
  if (p && (p.media.duration !== info.duration || p.media.size !== info.size))
    throw Error("Video does not match. Select " + p.media.name);
  media = info;
  folder = into;
  recorder.project(folder);
  showProject();
  stage("edit");
  feedback("");
  queuedCut = false;
  clips = p?.clips ?? [[0, info.duration]];
  undo = p?.undo ?? [];
  redo = p?.redo ?? [];
  if (["en", "el", "auto"].includes(p?.language))
    $("language").value = p.language;
  transcriptLanguage =
    p?.transcriptLanguage ?? (p?.words?.length ? "en" : null);
  const stale =
    !!p?.words?.length && transcriptLanguage !== $("language").value;
  words = stale ? [] : (p?.words ?? []);
  spans = p?.analysisVersion === 4 ? p.spans : null;
  vowels = p?.vowels ?? [];
  hesitations = p?.hesitations ?? [];
  wave = [];
  t = 0;
  sel = null;
  buffer = [];
  proposals = stale ? [] : (p?.proposals ?? []);
  active = locate(clips, 0);
  $("question").value = "";
  revision++;
  $("history").textContent = "";
  $("empty").hidden = true;
  labelSources();
  mediaKey = Date.now();
  seek(0);
  $("zoom").value = 1;
  track.style.width = "100%";
  refresh();
  autosave();
  try {
    await analyzeSources("wave");
  } finally {
    if (queuedCut) {
      queuedCut = false;
      controls();
      $("analyze").click();
    }
  }
  draw();
  notice("Ready · " + info.name);
  if (proposals.length && !busy) {
    tab("cleanup");
    showResults();
  } else if (stale && p?.words?.length && !busy)
    feedback(
      "The saved transcript used another language. Create first cut to transcribe the original audio again.",
    );
}
// A new project has a folder but no video yet. The first import goes there.
const emptyFolder = () => (media ? null : folder);
on("choose", () => load(null, emptyFolder()));
on("import", () => load(null, emptyFolder()));
on("append", () => append());
async function append(recorded = null) {
  pause();
  const added = await job("append", recorded && { ...recorded, folder });
  const files = [...sources(), added],
    base = media.duration,
    at = length(clips);
  media = {
    ...media,
    sources: files,
    duration: base + added.duration,
    size: media.size + added.size,
  };
  // Applied edits stay in place. Rebuild speech context across the new join.
  const pending = proposals;
  words = [];
  spans = null;
  vowels = [];
  hesitations = [];
  transcriptLanguage = null;
  $("history").textContent = "";
  labelSources();
  change([...clips, [base, media.duration]], at);
  proposals = pending;
  review();
  draw();
  autosave();
  try {
    await analyzeSources("wave", {}, files.length - 1);
  } finally {
    if (queuedCut) {
      queuedCut = false;
      controls();
      $("analyze").click();
    }
  }
  draw();
  notice(
    "Added " + added.name + " · Create first cut to analyze the full timeline.",
  );
}
on("save", async () => {
  if (media && (await job("save", project()))) notice("Project saved");
});
on("open", async () => openProject(await job("open")));
$("resume").hidden = !(
  localStorage.getItem("lastProject") || localStorage.getItem("autosave")
);
on("resume", async () => {
  const last = localStorage.getItem("lastProject");
  if (last) openProject(await job("reopen", { folder: last }));
  else load(JSON.parse(localStorage.getItem("autosave")));
});
async function openProject(found) {
  if (found.project?.media || !found.folder)
    return load(found.project, found.folder);
  startProject(found.folder);
}
// Show an empty project, ready for its first recording.
function startProject(path) {
  pause();
  media = undefined;
  folder = path;
  clips = [];
  words = [];
  undo = [];
  redo = [];
  buffer = [];
  proposals = [];
  wave = [];
  spans = null;
  vowels = [];
  hesitations = [];
  transcriptLanguage = null;
  active = upcoming = null;
  t = 0;
  sel = null;
  revision++;
  for (const deck of [v, standby]) {
    deck.removeAttribute("src");
    deck.load();
    deck.mediaKey = null;
  }
  $("history").textContent = "";
  $("empty").hidden = false;
  feedback("");
  labelSources();
  refresh();
  localStorage.setItem("lastProject", folder);
  recorder.project(folder);
  showProject();
  stage("record");
  notice("Project folder: " + folder);
}
function showProject(form = !folder) {
  $("projectForm").hidden = !form;
  $("projectCard").hidden = form;
  $("projectTitle").textContent = folderName();
}
function stage(name) {
  if (recorder.busy) return;
  if (name === "record") pause();
  document.body.dataset.stage = name;
  localStorage.setItem("stage", name);
  for (const b of document.querySelectorAll("#rail button"))
    b.setAttribute("aria-selected", b.dataset.stage === name);
  recorder.show(name === "record");
}
for (const b of document.querySelectorAll("#rail button"))
  b.onclick = () => stage(b.dataset.stage);
on("goRecord", () => stage("record"));
on("newProject", () => {
  showProject(true);
  $("projectName").focus();
});
$("projectForm").onsubmit = async (e) => {
  e.preventDefault();
  if (busy) return notice("Wait for the current job or cancel it.", true);
  try {
    if (saving) await saving;
    const name = $("projectName").value.trim() || stamp();
    const path = await invoke("job", { action: "newProject", arg: { name } });
    $("projectName").value = "";
    startProject(path);
  } catch (error) {
    notice(String(error), true);
    $("devicesNote").textContent = String(error);
  }
};
on("changeRoot", async () => {
  $("projectRoot").textContent = await invoke("job", {
    action: "projectsRoot",
    arg: null,
  });
});
on("showFolder", () =>
  invoke("job", { action: "showFolder", arg: { folder } }),
);
const recorder = createRecorder({
  invoke,
  convertFileSrc,
  // The Edit view's status line is hidden while recording is open.
  notice(text, error) {
    notice(text, error);
    if (document.body.dataset.stage === "record")
      $("devicesNote").textContent = text;
  },
  onState(on) {
    for (const id of ["open", "showFolder"]) $(id).disabled = on;
    for (const b of document.querySelectorAll("#rail button")) b.disabled = on;
  },
  // A project's first recording opens in the editor. Later ones join the end.
  async onTake({ media: recorded, warning }) {
    stage("edit");
    if (media) await append(recorded);
    else await load(null, folder, recorded);
    if (warning) feedback(warning, "error");
  },
});
on("export", async () => {
  pause();
  if (!clips.length)
    throw Error(
      "The timeline is empty. Undo a cut or paste a clip before exporting.",
    );
  if (proposals.length)
    throw Error("Apply or dismiss your pending suggestions before exporting.");
  const info = await job("exportInfo");
  const resolution = $("resolution"),
    encoder = $("encoder");
  resolution.value = localStorage.getItem("exportResolution") || "0";
  if (resolution.selectedIndex < 0) resolution.value = "0";
  encoder.options[0].disabled = !info.gpu;
  encoder.value =
    info.gpu && localStorage.getItem("exportEncoder") !== "cpu" ? "gpu" : "cpu";
  const preset = $("exportPreset"),
    target = $("targetRate"),
    maximum = $("maxRate"),
    audio = $("audioRate");
  preset.value = localStorage.getItem("exportPreset") || "compact";
  if (!preset.value) preset.value = "compact";
  target.value = localStorage.getItem("exportTarget") || "20";
  maximum.value = localStorage.getItem("exportMax") || "25";
  audio.value = localStorage.getItem("exportAudio") || "192";
  function describe() {
    const plan = info.plans[resolution.selectedIndex];
    const rates = exportRates();
    const error =
      !target.validity.valid || !maximum.validity.valid
        ? "Enter 1–150 Mbps in steps of 0.1."
        : rates.maximum < rates.target
          ? "Maximum must be at least the target bitrate."
          : "";
    $("startExport").disabled = !!error;
    const gb = (length(clips) * (rates.target + rates.audio)) / 8e9;
    const size = gb < 1 ? Math.ceil(gb * 1000) + " MB" : gb.toFixed(2) + " GB";
    $("outputSpec").textContent =
      `${plan.width} × ${plan.height} · ${Number(plan.fps.toFixed(3))} fps · ${fmt(length(clips))}\n` +
      (error || "Estimated size ~" + size + " · varies with content");
    $("encodingNote").textContent =
      (plan.upscale ? "Upscaled. " : "") +
      (encoder.value === "gpu"
        ? "NVENC encodes video. CPU handles filters and audio. "
        : info.gpu
          ? "CPU encoding selected. "
          : "NVENC unavailable. Using CPU. ") +
      "Frame rate matches the first clip.";
  }
  function applyPreset() {
    const mode = preset.value;
    if (mode === "youtube") resolution.value = "1080";
    if (mode === "quality") resolution.value = "2160";
    const base = info.plans[resolution.selectedIndex].kbps / 1000;
    if (mode !== "custom") {
      const compact = base >= 40 ? base / 2 : base * 0.75;
      const mbps = mode === "compact" ? compact : base;
      const values =
        mode === "youtube"
          ? [16, 20, 320]
          : mode === "quality"
            ? [60, 72, 320]
            : [mbps.toFixed(1), (mbps * 1.25).toFixed(1), 192];
      [target.value, maximum.value, audio.value] = values;
    }
    describe();
  }
  preset.onchange = applyPreset;
  encoder.onchange = describe;
  resolution.onchange = () => {
    if (["quality", "youtube"].includes(preset.value))
      preset.value = "standard";
    applyPreset();
  };
  $("loudness").value = localStorage.getItem("exportLoudness") || "youtube";
  $("startExport").textContent = folder
    ? "Export to project folder"
    : "Choose destination…";
  for (const field of [target, maximum, audio]) {
    field.oninput = () => {
      preset.value = "custom";
      describe();
    };
  }
  applyPreset();
  $("exportDialog").showModal();
});
function exportRates() {
  return {
    target: Math.round(Number($("targetRate").value) * 1000),
    maximum: Math.round(Number($("maxRate").value) * 1000),
    audio: Number($("audioRate").value),
  };
}
on("closeExport", () => $("exportDialog").close());
on("startExport", async () => {
  $("exportDialog").close();
  const gpu = $("encoder").value === "gpu";
  const resolution = Number($("resolution").value);
  localStorage.setItem("exportResolution", String(resolution));
  if (!$("encoder").options[0].disabled)
    localStorage.setItem("exportEncoder", $("encoder").value);
  localStorage.setItem("exportPreset", $("exportPreset").value);
  localStorage.setItem("exportTarget", $("targetRate").value);
  localStorage.setItem("exportMax", $("maxRate").value);
  localStorage.setItem("exportAudio", $("audioRate").value);
  localStorage.setItem("exportLoudness", $("loudness").value);
  const path = await job("export", {
    clips,
    resolution,
    gpu,
    rates: exportRates(),
    level: $("loudness").value === "youtube",
    folder,
  });
  notice("Exported " + path);
  feedback("Exported " + path);
});
// Keep a decoder parked on the first frame after the next ripple delete.
// A split with no removed media can keep playing on the same decoder.
standby.removeAttribute("id");
standby.hidden = true;
initialVideo.after(standby);
for (const deck of [v, standby]) {
  deck.onclick = () => $("play").click();
  deck.onloadedmetadata = () => {
    deck.currentTime = deck.targetMs / 1000;
    deck.playbackRate = parseFloat($("speed").value);
    if (deck === v && playing) start();
  };
  deck.onerror = () => {
    if (deck !== v) return;
    pause();
    notice(
      "Preview unavailable. Use H.264/AAC MP4 and check system codecs.",
      true,
    );
  };
}
function prepare(deck, source) {
  const files = sources();
  let index = 0,
    offset = 0;
  while (index + 1 < files.length && source >= offset + files[index].duration)
    offset += files[index++].duration;
  deck.origin = offset;
  deck.limit = offset + files[index].duration;
  deck.targetMs = source - offset;
  const key = "clip-" + index + "-" + mediaKey + ".mp4";
  if (deck.mediaKey !== key || deck.error) {
    deck.mediaKey = key;
    deck.src = convertFileSrc(key, "media");
  } else if (deck.readyState) deck.currentTime = deck.targetMs / 1000;
}
function preloadJoin() {
  upcoming = null;
  const c = current();
  if (!active) return;
  const [a, b] = c[active.i];
  const end = Math.min(b, v.limit);
  const next = b > end ? end : c[active.i + 1]?.[0];
  if (next == null) return;
  upcoming = {
    at: active.offset + end - a,
    continuous: next === end && end < v.limit,
  };
  if (!upcoming.continuous) prepare(standby, next);
}
function seek(pos) {
  t = Math.round(Math.max(0, Math.min(pos, total())));
  active = locate(current(), t);
  if (active) prepare(v, active.source);
  preloadJoin();
  update();
}
function pause(keepDraft = false) {
  playing = false;
  v.pause();
  $("play").textContent = "▶";
  if (keepDraft) return;
  stopAt = Infinity;
  if (draft) {
    draft = null;
    draw();
    seek(t);
  }
}
function start() {
  if (!total()) return;
  if (t >= total()) seek(0);
  playing = true;
  $("play").textContent = "Ⅱ";
  if (!v.readyState) return;
  v.playbackRate = parseFloat($("speed").value);
  v.play().catch((e) => {
    if (playing && e.name !== "AbortError") {
      pause();
      notice(e.message, true);
    }
  });
}
function tick() {
  if (!playing || !active || v.seeking || !v.readyState) return;
  const c = current(),
    [a, b] = c[active.i],
    now = v.origin + v.currentTime * 1000;
  t = Math.round(active.offset + Math.max(0, Math.min(now, b) - a));
  if (t >= stopAt || t >= total()) {
    pause();
    update();
    return;
  }
  if (upcoming && (now >= Math.min(b, v.limit) - 1 || v.ended)) {
    t = upcoming.at;
    active = locate(c, t);
    if (!upcoming.continuous || v.ended) {
      if (upcoming.continuous) prepare(standby, active.source);
      v.pause();
      v.hidden = true;
      v.removeAttribute("id");
      [v, standby] = [standby, v];
      v.id = "video";
      v.hidden = false;
      if (v.error) return v.onerror();
      start();
    }
    preloadJoin();
  } else if (v.ended) {
    t = total();
    pause();
  }
  update();
}
setInterval(tick, 15);
function update() {
  $("time").textContent = fmt(t);
  $("total").textContent = "/ " + fmt(total());
  $("cursor").style.left = (100 * t) / (total() || 1) + "%";
  const r = $("range");
  r.style.display = sel ? "block" : "none";
  if (sel) {
    r.style.left = (100 * sel[0]) / (total() || 1) + "%";
    r.style.width = (100 * (sel[1] - sel[0])) / (total() || 1) + "%";
  }
  $("askSelection").disabled = !sel;
  $("askSelection").textContent = sel ? "Ask AI here" : "Ask AI";
  $("selection").textContent = sel ? sel.map(fmt).join(" – ") : "No selection";
  $("scope").textContent = sel
    ? "Selected · " + sel.map(fmt).join(" – ")
    : "Around playhead · " + fmt(t);
  const x = (t / (total() || 1)) * track.clientWidth,
    scroll = $("scroll");
  if (
    playing &&
    (x > scroll.scrollLeft + scroll.clientWidth || x < scroll.scrollLeft)
  )
    scroll.scrollLeft = x - 50;
}
function draw() {
  // The canvas covers only the visible part of the track and stays pinned
  // while it scrolls. A full-width canvas would pass the browser size limit
  // at high zoom and be stretched to fit.
  const view = $("scroll"),
    left = view.scrollLeft,
    span = view.clientWidth,
    right = left + span,
    ratio = devicePixelRatio || 1,
    w = track.clientWidth,
    h = track.clientHeight;
  canvas.style.width = span + "px";
  canvas.width = Math.round(span * ratio);
  canvas.height = Math.round(h * ratio);
  const g = canvas.getContext("2d"),
    n = total();
  g.setTransform(ratio, 0, 0, ratio, -left * ratio, 0);
  g.fillStyle = "#4f5264";
  g.font = "11px Consolas, monospace";
  for (let x = Math.floor(left / 100) * 100; x < Math.min(w, right); x += 100) {
    g.fillText(fmt((n * x) / w).slice(0, n / w < 10 ? -1 : -4), x + 6, 16);
    g.fillRect(x, 18, 1, 6);
  }
  const markers = !!n && !draft && cuts.length > 0;
  $("cutLane").hidden = !markers;
  if (!n) return;
  let offset = 0;
  for (const [a, b] of current()) {
    const x = (offset * w) / n,
      width = ((b - a) * w) / n;
    offset += b - a;
    if (x + width < left || x > right) continue;
    g.fillStyle = "#d3e0f8";
    g.fillRect(x, 32, width - 1, h - 52);
    g.fillStyle = "#98b9f2";
    g.fillRect(x, 32, width - 1, 3);
    const first = Math.max(0, Math.floor((left - x) / 3) * 3);
    for (let i = first; i < Math.min(width, right - x); i += 3) {
      // Blend neighbouring peaks so close zoom does not show flat steps.
      const at = (a + (i * n) / w) / 50,
        k = Math.floor(at),
        p = wave[k] || 0,
        peak = p + ((wave[k + 1] ?? p) - p) * (at - k);
      const size = Math.max(1, Math.sqrt(peak / 32768) * (h - 60));
      g.fillStyle = "#3a66c4";
      g.fillRect(x + i, (h + 12 - size) / 2, 2, size);
    }
    g.fillStyle = "#eef0e7";
    g.fillRect(x, 31, 2, h - 50);
  }
  if (markers) {
    for (const edge of cuts) {
      const x = Math.min(w - 2, (edge.at * w) / n);
      g.fillStyle = "#a8660f";
      g.fillRect(x, h - 14, 2, 9);
    }
    if (inspected >= 0) {
      const x = (cuts[inspected].at * w) / n;
      g.fillStyle = "#e39a2d";
      g.fillRect(Math.min(w - 6, Math.max(0, x - 3)), h - 17, 6, 15);
    }
  }
  if (!draft)
    for (const e of proposals) {
      g.fillStyle = "#1c1f33";
      g.fillRect(
        (e.start * w) / n,
        26,
        Math.max(3, ((e.end - e.start) * w) / n),
        5,
      );
    }
}
new ResizeObserver(draw).observe(track);
new ResizeObserver(draw).observe($("scroll"));
$("scroll").onscroll = draw;
const pos = (e) =>
  Math.round(
    Math.max(
      0,
      Math.min(
        1,
        (e.clientX - track.getBoundingClientRect().left) / track.clientWidth,
      ),
    ) * total(),
  );
track.oncontextmenu = (e) => {
  e.preventDefault();
  if (cuts.length && !draft) inspect(nearest(pos(e)));
};
$("cutLane").onpointerdown = (e) => e.stopPropagation();
$("cutLane").onclick = (e) => inspect(nearest(pos(e)));
$("cutLane").onpointermove = (e) => {
  const cut = cuts[nearest(pos(e))];
  if (cut)
    $("cutLane").title =
      "Inspect " + fmt(cut.at) + " · " + fmt(cut.max) + " removed";
};
track.onpointerdown = (e) => {
  if (e.button !== 0) return;
  pause();
  if (!total()) return;
  track.setPointerCapture(e.pointerId);
  anchor = pos(e);
  sel = null;
  seek(anchor);
};
track.onpointermove = (e) => {
  if (anchor == null) return;
  const x = pos(e);
  sel =
    Math.abs(anchor - x) > 5
      ? [Math.min(anchor, x), Math.max(anchor, x)]
      : null;
  seek(x);
};
track.onlostpointercapture = () => (anchor = null);
$("zoom").oninput = () => {
  track.style.width = 100 * $("zoom").value + "%";
  $("scroll").scrollLeft =
    (t / (total() || 1)) * track.clientWidth - $("scroll").clientWidth / 2;
};
on("play", () => (playing ? pause(true) : start()));
on("back", () => {
  pause();
  seek(t - 5000);
});
on("next", () => {
  pause();
  seek(t + 5000);
});
on("full", () => v.parentElement.requestFullscreen());

$("speed").onchange = () => (v.playbackRate = parseFloat($("speed").value));
function refresh() {
  visibleWords = mapped(clips, words);
  $("words").replaceChildren();
  for (const w of visibleWords)
    button($("words"), w.text, () => {
      pause();
      sel = [w.a, w.b];
      seek(w.a);
    });
  $("summary").textContent = media
    ? clips.length +
      " clips  ·  " +
      fmt(length(clips)) +
      " edited  /  " +
      fmt(media.duration) +
      " source"
    : "Drag to select · Space to play";
  $("undo").disabled = !undo.length;
  $("redo").disabled = !redo.length;
  controls();
  inspected = -1;
  $("cutInspector").hidden = true;
  cuts = media ? joins(clips, media.duration, words) : [];
  $("inspectCut").disabled = !cuts.length;
  $("summary").title =
    "Click a gold mark or right-click the waveform to inspect a cut. Drag to select and ask AI.";
  review();
  draw();
  update();
}
function nearest(point) {
  let index = 0;
  for (let i = 1; i < cuts.length; i++)
    if (Math.abs(cuts[i].at - point) < Math.abs(cuts[index].at - point))
      index = i;
  return index;
}
function inspect(index) {
  if (!cuts[index]) return;
  pause();
  inspected = index;
  const edge = cuts[index];
  sel = null;
  seek(edge.at);
  tab("cleanup");
  $("cutInspector").hidden = false;
  $("cleanup").scrollTop = 0;
  $("cutTitle").textContent = "Cut " + (index + 1) + " of " + cuts.length;
  $("cutTime").textContent = fmt(edge.at);
  $("cutSource").textContent =
    fmt(edge.max) +
    " removed · Source " +
    fmt(edge.source) +
    " – " +
    fmt(edge.source + edge.max);
  $("cutWords").textContent =
    edge.hidden ||
    "No transcribed words here. Play restored to hear the original audio.";
  $("prevCut").disabled = index === 0;
  $("nextCut").disabled = index === cuts.length - 1;
  $("recoverMs").max = edge.max;
  $("recoverMs").value = Math.min(300, edge.max);
  $("recoverSide").value = edge.at === 0 ? "right" : "left";
  $("recoverSide").disabled = edge.at === 0 || edge.at === total();
  $("cutInspector").querySelector("details").open = false;
  const x = (track.clientWidth * edge.at) / total();
  const scroll = $("scroll");
  if (x < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth)
    scroll.scrollLeft = x - scroll.clientWidth / 2;
  draw();
}
on("inspectCut", () => inspect(nearest(t)));
on("prevCut", () => inspect(inspected - 1));
on("nextCut", () => inspect(inspected + 1));
on("closeCut", () => {
  pause();
  inspected = -1;
  $("cutInspector").hidden = true;
  draw();
});
function cutPreview(original) {
  const edge = cuts[inspected];
  pause();
  if (!edge) return;
  if (original) {
    draft = restoreRange(clips, edge, edge.max);
    draw();
  }
  seek(Math.max(0, edge.at - 1500));
  stopAt = edge.at + 1500 + (original ? edge.max : 0);
  start();
}
on("playCut", () => cutPreview(false));
on("playOriginal", () => cutPreview(true));
function recover(part) {
  const edge = cuts[inspected];
  if (!edge) return;
  const size = part ? $("recoverMs").valueAsNumber : edge.max;
  const next = restoreRange(
    clips,
    edge,
    size,
    $("recoverSide").value === "right",
  );
  if (busy) throw Error("Wait for the current job before restoring.");
  if (proposals.length)
    throw Error(
      "Apply or dismiss pending suggestions before restoring this cut.",
    );
  change(next, edge.at);
  sel = [edge.at, edge.at + size];
  update();
  notice("Restored " + fmt(size) + " · Undo to reverse");
}
on("restoreAll", () => recover(false));
on("restorePart", () => recover(true));
function askSelection() {
  pause();
  if (!sel) return;
  tab("chat");
  $("chat").scrollTop = 0;
  $("question").focus();
}
on("askSelection", askSelection);
on("askCut", () => {
  pause();
  const edge = cuts[inspected];
  if (!edge) return;
  sel = [Math.max(0, edge.at - 2000), Math.min(total(), edge.at + 2000)];
  seek(edge.at);
  askSelection();
});
function change(next, at = t, record = true) {
  pause();
  if (!media) return;
  if (!busy) feedback("");
  if (next !== clips)
    snapshots.set(
      clips,
      proposals.map((e) => ({ ...e })),
    );
  if (record) {
    undo.push(clips);
    undo = undo.slice(-60);
    redo = [];
  }
  clips = next;
  sel = null;
  // Undo and redo return to a state whose suggestions were set aside.
  proposals = [];
  const kept = snapshots.get(next);
  if (kept?.length)
    try {
      apply(next, kept, media.duration);
      proposals = kept.map((e) => ({ ...e }));
    } catch {
      /* They no longer fit this timeline. */
    }
  revision++;
  seek(at);
  refresh();
  autosave();
  notice("Timeline updated");
}
// A manual edit keeps the pending suggestions it did not touch.
function edit(next, a, b, added, at) {
  const rest = carry(next, proposals, a, b, added, media.duration);
  change(next, at);
  if (!rest.length) return;
  proposals = rest;
  autosave();
  review();
  draw();
}
on("undo", () => {
  if (undo.length) {
    redo.push(clips);
    change(undo.pop(), t, false);
  }
});
on("redo", () => {
  if (redo.length) {
    undo.push(clips);
    change(redo.pop(), t, false);
  }
});
on("split", () => {
  pause();
  if (t && t < total()) edit(replace(clips, t, t), t, t, 0, t);
});
for (const id of ["cut", "copy", "remove"])
  on(id, () => {
    pause();
    if (!sel || sel[0] >= sel[1])
      throw Error("Drag on the timeline to select a range.");
    if (id !== "remove") {
      buffer = slice(clips, ...sel);
      notice("Copied " + fmt(length(buffer)));
    }
    if (id !== "copy") edit(replace(clips, ...sel), sel[0], sel[1], 0, sel[0]);
  });
on("paste", () => {
  pause();
  if (!buffer.length) throw Error("Copy or cut a selection before pasting.");
  if (buffer.length)
    edit(
      replace(clips, t, t, buffer),
      t,
      t,
      length(buffer),
      t + length(buffer),
    );
});
on("markIn", () => {
  pause();
  if (!total() || t >= total())
    throw Error("Set In before the end of the video.");
  sel = [t, sel?.[1] > t ? sel[1] : total()];
  update();
});
on("markOut", () => {
  pause();
  if (!t) throw Error("Set Out after the start of the video.");
  sel = [sel?.[0] < t ? sel[0] : 0, t];
  update();
});
on("clear", () => {
  pause();
  sel = null;
  update();
});
document.onkeydown = (e) => {
  // Shortcuts must not edit the timeline behind an open dialog.
  if (document.querySelector("dialog[open]")) return;
  if (document.body.dataset.stage !== "edit") return;
  if (e.repeat && e.key === " ") {
    e.preventDefault();
    return;
  }
  if (
    /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) &&
    e.target.type !== "range"
  )
    return;
  const id = (
    e.ctrlKey || e.metaKey
      ? {
          c: "copy",
          x: "cut",
          v: "paste",
          z: e.shiftKey ? "redo" : "undo",
          y: "redo",
          s: "save",
        }
      : {
          " ": "play",
          i: "markIn",
          o: "markOut",
          s: "split",
          delete: "remove",
          escape: "clear",
        }
  )[e.key.toLowerCase()];
  if (id) {
    e.preventDefault();
    $(id).click();
  }
};
function button(parent, text, fn) {
  const b = document.createElement("button");
  b.textContent = text;
  parent.append(b);
  b.onclick = () => {
    try {
      fn();
    } catch (e) {
      notice(String(e), true);
    }
  };
  return b;
}
function preview(e, after) {
  pause();
  if (after) {
    draft = apply(clips, [e], media.duration);
    if (!draft.length) {
      draft = null;
      throw Error(
        "This edit removes the entire timeline. Adjust the cut first.",
      );
    }
    draw();
  }
  seek(e.start - 1800);
  stopAt = (after && !e.reason.startsWith("RESTORE") ? e.start : e.end) + 1800;
  start();
}
function review() {
  const root = $("review");
  root.replaceChildren();
  if (!proposals.length) return;
  button(root, "Play draft", () => {
    pause();
    draft = apply(clips, proposals, media.duration);
    if (!draft.length) {
      draft = null;
      throw Error(
        "This draft removes the entire timeline. Skip or adjust a cut.",
      );
    }
    draw();
    seek(0);
    start();
  });
  button(root, "Apply all (" + proposals.length + ")", () => {
    const next = apply(clips, proposals, media.duration);
    if (!next.length)
      throw Error(
        "This draft removes the entire timeline. Skip or adjust a cut.",
      );
    change(next);
  });
  button(root, "Dismiss all", () => {
    pause();
    feedback("");
    proposals = [];
    autosave();
    review();
    draw();
  });
  for (const e of proposals) {
    const box = document.createElement("div");
    box.className = "card";
    root.append(box);
    box.textContent = e.reason;
    box.append(document.createElement("br"));
    button(box, fmt(e.start) + " → " + fmt(e.end), () => {
      pause();
      sel = [e.start, Math.min(e.end, total())];
      seek(e.start);
    });
    box.append(document.createElement("br"));
    for (const key of ["start", "end"]) {
      const input = document.createElement("input");
      input.type = "number";
      input.step = ".001";
      input.min = "0";
      input.value = e[key] / 1000;
      input.title = key + " (seconds)";
      input.disabled = key === "start" && e.reason.startsWith("RESTORE");
      input.onchange = () => {
        pause();
        const proposed = {
          ...e,
          [key]: Math.round(input.valueAsNumber * 1000),
        };
        try {
          apply(
            clips,
            proposals.map((o) => (o === e ? proposed : o)),
            media.duration,
          );
          e[key] = proposed[key];
          autosave();
        } catch (error) {
          input.value = e[key] / 1000;
          notice(String(error), true);
        }
        draw();
      };
      box.append(input, " s ");
    }
    box.append(document.createElement("br"));
    button(box, "Before", () => preview(e, false));
    button(box, "After", () => preview(e, true));
    if (e.alternate)
      button(box, "Keep first take", () => {
        apply(
          clips,
          proposals.map((o) =>
            o === e ? { ...e, start: e.end, end: e.alternate } : o,
          ),
          media.duration,
        );
        e.start = e.end;
        e.end = e.alternate;
        delete e.alternate;
        autosave();
        review();
        draw();
      });
    button(box, "Apply", () => {
      const next = apply(clips, [e], media.duration),
        delta = length(next) - length(clips);
      if (!next.length)
        throw Error(
          "This edit removes the entire timeline. Adjust the cut first.",
        );
      const rest = proposals
        .filter((o) => o !== e && (o.end <= e.start || o.start >= e.end))
        .map((o) =>
          o.start < e.start
            ? o
            : {
                ...o,
                start: o.start + delta,
                end: o.end + delta,
                alternate: o.alternate ? o.alternate + delta : null,
              },
        );
      change(next, e.start);
      proposals = rest;
      autosave();
      review();
      draw();
    }).className = "primary";
    button(box, "Skip", () => {
      pause();
      feedback("");
      proposals = proposals.filter((o) => o !== e);
      autosave();
      review();
      draw();
    });
  }
}
async function transcribe(download) {
  pause();
  const language = $("language").value;
  const transcript = (await analyzeSources("speech", { download, language }))
    .map((w) => ({
      ...w,
      a: Math.max(0, w.a),
      b: Math.min(media.duration, w.b),
    }))
    .filter((w) => w.b > w.a);
  if (!transcript.length)
    throw Error(
      "No speech detected. Check the audio track and selected language.",
    );
  words = transcript;
  transcriptLanguage = language;
  proposals = [];
  revision++;
  refresh();
  autosave();
  notice(words.length + " words transcribed");
  feedback(
    words.length + " words transcribed. Open Cleanup to create a first cut.",
  );
}
on("download", () => transcribe(true));
on("transcribe", () => transcribe(false));
on("captions", async () => {
  // Timed to the edited timeline, so they match the exported video.
  const path = await job("captions", { text: captions(visibleWords), folder });
  notice("Captions saved" + (folder ? " to " + path : ""));
});
on("analyze", async () => {
  if (busy === "wave") {
    queuedCut = true;
    controls();
    $("step").textContent = "First cut queued. Finishing the waveform…";
    return;
  }
  pause();
  if (!clips.length)
    throw Error("The timeline is empty. Undo a cut or paste a clip first.");
  const f = $("fillers").checked,
    r = $("retakes").checked,
    s = $("silences").checked;
  if (!f && !r && !s) throw Error("Choose a cleanup option.");
  if (!spans) spans = await analyzeSources("gaps");
  if ((f || r) && !words.length) await transcribe(false);
  if ((f || r) && !visibleWords.length)
    throw Error("No transcript words remain in the edited timeline.");
  const peaks = Array.from(
    { length: Math.ceil(length(clips) / 50) },
    (_, i) => wave[Math.floor(locate(clips, i * 50).source / 50)],
  );
  proposals = firstCut(
    visibleWords,
    speechOnTimeline(clips, spans ?? []),
    length(clips),
    {
      fillers: f,
      retakes: r,
      silences: s,
      minimum: Number($("pauseLength").value),
      padding: Number($("pad").value),
      peaks,
      vowels: speechOnTimeline(clips, vowels),
      hesitations:
        $("language").value === "en"
          ? []
          : speechOnTimeline(clips, hesitations),
    },
  );
  autosave();
  review();
  draw();
  notice(proposals.length + " local suggestions");
  showResults();
  if (provider && (f || r)) {
    try {
      await ask(
        "Suggest only " +
          [
            f &&
              "standalone fillers, including Greek hesitation sounds, and explicitly transcribed coughs and throat clearing",
            r &&
              "retake removals. Detect restarts even with different wording. Keep one complete take per repeated idea. Preserve the final opening greeting and do not cut distinct list items, deliberate emphasis or separate speakers in dialogue",
          ]
            .filter(Boolean)
            .join(" and "),
        true,
      );
    } catch (error) {
      if (proposals.length)
        feedback(
          String(error) + " Local suggestions are still available below.",
          "error",
        );
      else throw error;
    }
  }
});
function showResults() {
  $("cleanup").scrollTop = 0;
  if (!proposals.length) {
    feedback(
      "Checked " +
        visibleWords.length +
        " words. No matching cuts found. Select missed words in Transcript or mark a range for Ask AI.",
      "empty",
    );
    return;
  }
  feedback(
    proposals.length +
      " suggested " +
      (proposals.length === 1 ? "edit" : "edits") +
      " · " +
      proposals.filter((e) => /^(Long pause|Pause)/.test(e.reason)).length +
      " pauses · " +
      fmt(
        proposals.reduce(
          (n, e) => n + (e.reason.startsWith("RESTORE") ? 0 : e.end - e.start),
          0,
        ),
      ) +
      " to remove. Preview before applying.",
  );
  $("analyze").scrollIntoView({ block: "start" });
}
let connectionRequest = 0;
// Plan and API billing are separate choices, so nobody is charged by surprise.
const assistants = {
  codex: {
    label: "Codex",
    billing:
      "Uses your ChatGPT plan. Plan limits and any paid overages you enabled apply.",
    login: "codex login",
    help: "Already signed in to Codex in your terminal? Just check again. Otherwise install Codex and run this.",
    note: "ChatGPT plan limits and enabled overages apply.",
  },
  "codex-api": {
    label: "Codex API",
    billing: "Pay per use. OpenAI bills your API account for every request.",
    login: "codex login --with-api-key",
    help: "Run this in a terminal and enter your key, or set CODEX_API_KEY and restart the app. Signing in with a key replaces your ChatGPT login in Codex.",
    note: "OpenAI bills your API account per use.",
  },
  claude: {
    label: "Claude",
    billing:
      "Uses your Claude plan. Plan limits and any paid overages you enabled apply.",
    login: "claude auth login",
    help: "Already signed in to Claude Code in your terminal? Just check again. Otherwise install Claude Code and run this.",
    note: "Claude plan limits and enabled overages apply.",
  },
  "claude-api": {
    label: "Claude API",
    billing: "Pay per use. Anthropic bills your API account for every request.",
    login: "claude auth login --console",
    help: "Install Claude Code, then run this in a terminal, or set ANTHROPIC_API_KEY and restart the app. Signing in this way replaces your Claude plan login in Claude Code.",
    note: "Anthropic bills your API account per use.",
  },
};
assistants.manual = {
  label: "Copy and paste",
  billing:
    "Works with any plan, including Claude Pro and Max. You paste the prompt into your own chat and bring the answer back. The app does not connect to any account.",
  note: "You choose where to paste it.",
};
const labelOf = (name) => assistants[name]?.label ?? name;
on("connect", () => {
  connectionRequest++;
  if (!provider) $("connect").textContent = "Connect AI";
  $("settings").showModal();
  $("auth").textContent = provider
    ? "Connected to " + labelOf(provider)
    : $("connect").title;
});
$("provider").onchange = () => {
  connectionRequest++;
  const choice = assistants[$("provider").value];
  $("billing").textContent = choice.billing;
  $("loginRow").hidden = $("loginHelp").hidden = !choice.login;
  $("login").textContent = choice.login ?? "";
  $("loginHelp").textContent = choice.help ?? "";
  $("check").textContent = choice.login ? "Check again" : "Use copy and paste";
  $("auth").textContent = "";
};
on("copyLogin", async () => {
  await navigator.clipboard.writeText($("login").textContent);
  $("auth").textContent = "Copied";
});
function connect(name) {
  connectionRequest++;
  localStorage.setItem("assistant", name || "offline");
  if (name !== provider) $("history").textContent = "";
  provider = name;
  $("settings").close();
  $("connect").title = "";
  $("connect").textContent = "◉  " + (name ? labelOf(name) : "Connect AI");
  $("method").textContent = name
    ? "Transcript sent to " +
      labelOf(name) +
      " when you request AI edits. " +
      assistants[name].note
    : "Local analysis · No assistant connected";
  notice(name ? "Connected to " + labelOf(name) : "Local editing");
}
on("offline", () => connect(""));
async function checkLogin(automatic = false) {
  const request = ++connectionRequest;
  const name = $("provider").value;
  if (name === "manual") return connect(name);
  let state;
  if (automatic) $("connect").textContent = "Checking " + labelOf(name) + "…";
  else $("auth").textContent = "Checking terminal session…";
  try {
    state = await invoke("job", { action: "status", arg: { provider: name } });
  } catch (e) {
    state = String(e);
  }
  if (request !== connectionRequest) return;
  if (state === "Ready") return connect(name);
  if (!provider || provider === name) {
    provider = "";
    $("connect").textContent = "Connect AI";
    $("method").textContent = "Local analysis · " + state;
    $("connect").title = state;
  }
  $("auth").textContent = state;
}
on("check", () => checkLogin());
// Show the prompt, then wait for a reply that fits the timeline.
async function handoff(context, part) {
  const prompt = await job("prompt", { context });
  const box = $("handoff");
  $("handoffTitle").textContent = "Ask your own assistant" + part;
  $("reply").value = "";
  $("handoffStatus").textContent = "";
  $("copyPrompt").textContent = "Copy prompt";
  return new Promise((resolve, reject) => {
    on("copyPrompt", async () => {
      await navigator.clipboard.writeText(prompt);
      $("copyPrompt").textContent = "Copied. Copy again";
    });
    on("cancelHandoff", () => box.close());
    on("useReply", async () => {
      try {
        const result = await job("reply", {
          context,
          reply: $("reply").value,
        });
        resolve(result);
        box.close();
      } catch (error) {
        $("handoffStatus").textContent = String(error);
      }
    });
    // Escape also closes the dialog. Rejecting after a resolve does nothing.
    box.onclose = () => reject(Error("Cancelled."));
    box.showModal();
  });
}
async function ask(request, all = false) {
  pause();
  if (!clips.length) throw Error("Restore a clip before asking for edits.");
  if (!provider) {
    $("connect").click();
    return;
  }
  if (!request.trim()) throw Error("Type an editing request.");
  const selectedProvider = provider,
    point = t,
    selection = sel?.slice();
  if (!words.length) {
    const originalRevision = revision;
    await transcribe(false);
    if (provider !== selectedProvider || revision !== originalRevision + 1)
      throw Error(
        "Timeline or provider changed. Please select the range again.",
      );
  }
  const rev = revision,
    [from, to] = all
      ? [0, total()]
      : (selection ?? [
          Math.max(0, point - 5000),
          Math.min(total(), point + 5000),
        ]);
  const edges = joins(clips, media.duration, words);
  const speech = speechOnTimeline(clips, spans ?? []);
  const results = [],
    messages = [];
  let failed = "";
  // Longer parts mean fewer round trips when pasting by hand.
  const step = selectedProvider === "manual" ? 600000 : 180000;
  for (let a = from; a < to; a += step) {
    batch =
      "· part " +
      (messages.length + 1) +
      " of " +
      Math.ceil((to - from) / step);
    const b = Math.min(to, a + step);
    const context = {
      request,
      focusJoin:
        !all &&
        selection &&
        edges.some((j) => j.at === point && point >= a && point <= b)
          ? point
          : null,
      mode: all ? "first cut" : "selection chat",
      voiceBoundaries: speech.filter(([x, y]) => x < b && y > a),
      clipBoundaries: clips
        .reduce((list, [x, y]) => [...list, list.at(-1) + y - x], [0])
        .filter((t) => t > a && t < b),
      language: transcriptLanguage,
      preserveOpening: opening(visibleWords, speech),
      alreadyHandled: all
        ? proposals
            .filter((e) => e.start < b && e.end > a)
            .map(({ start, end }) => [start, end])
        : [],
      from: a,
      to: b,
      playhead: point,
      previousTurn: all ? "" : $("history").textContent.slice(-1200),
      words: visibleWords.filter((w) => w.b >= a - 3000 && w.a <= b + 3000),
      joins: edges.filter((j) => j.at >= a && j.at <= b),
    };
    let result;
    try {
      result =
        selectedProvider === "manual"
          ? await handoff(context, to - from > step ? " " + batch : "")
          : await job("ask", { provider: selectedProvider, context });
    } catch (error) {
      // Keep the parts that already answered unless the user cancelled.
      if (!messages.length || String(error).includes("Cancelled")) throw error;
      failed = String(error);
    }
    if (rev !== revision || provider !== selectedProvider)
      throw Error("Timeline changed. Discarded outdated suggestions.");
    if (failed) break;
    // A join on a part boundary is offered to both parts. Keep one answer.
    for (const e of result.edits)
      if (!results.some((o) => e.start < o.end && e.end > o.start))
        results.push(e);
    messages.push(result.message);
  }
  apply(clips, results, media.duration);
  proposals = all
    ? supplement(proposals, results, visibleWords, speech)
    : results.length
      ? [
          ...results,
          ...proposals.filter(
            (e) =>
              (e.end <= from || e.start >= to) &&
              !results.some((o) => e.start < o.end && e.end > o.start),
          ),
        ].sort((a, b) => a.start - b.start)
      : proposals;
  autosave();
  $("history").textContent = request + "\n\n" + messages.join("\n");
  $("question").value = "";
  review();
  draw();
  if (!all && results.length) {
    inspected = -1;
    $("cutInspector").hidden = true;
    $("cleanup").scrollTop = 0;
  }
  tab(results.length || (all && proposals.length) ? "cleanup" : "chat");
  if (proposals.length || all) showResults();
  if (all && !results.length && proposals.length)
    feedback(
      "The assistant found no additional cuts. Review the local suggestions below.",
    );
  notice(results.length + " AI suggestions");
  if (failed)
    feedback(
      failed +
        " Kept the suggestions from the first " +
        messages.length +
        (messages.length === 1 ? " part." : " parts."),
      "error",
    );
}
on("send", () => ask($("question").value));
refresh();
const preferred = localStorage.getItem("assistant") ?? "codex";
$("provider").value = assistants[preferred] ? preferred : "codex";
$("provider").onchange();
if (preferred !== "offline") checkLogin(true);

invoke("job", { action: "projects", arg: null })
  .then((path) => ($("projectRoot").textContent = path))
  .catch(() => {});
showProject();
stage(localStorage.getItem("stage") === "edit" ? "edit" : "record");
invoke("job", { action: "startup", arg: null })
  .then((found) => found?.project && openProject(found))
  .catch((error) => notice(String(error), true));
