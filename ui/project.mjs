// Opening, checking and saving projects, and adding videos to the timeline.
import { change } from "./commands.mjs";
import { $, controls, feedback, notice, on, tab, track } from "./dom.mjs";
import { apply, length, locate } from "./edit.mjs";
import { analyzeSources, job } from "./jobs.mjs";
import { pause, seek } from "./player.mjs";
import { review, showResults } from "./review.mjs";
import { recorder, showProject, stage, startProject } from "./stages.mjs";
import { folderName, sources, state } from "./state.mjs";
import { invoke } from "./tauri.mjs";
import { draw, refresh } from "./timeline.mjs";

let shelved = null,
  unsaved = null;

export function labelSources() {
  const files = sources();
  $("showFolder").hidden = !state.folder;
  if (!files.length) {
    $("filename").textContent = folderName() || "Untitled";
    $("filename").title = state.folder ?? "";
    return;
  }
  $("filename").textContent =
    (state.folder ? folderName() + "  ·  " : "") +
    (files.length === 1
      ? state.media.name +
        " · " +
        state.media.width +
        " × " +
        state.media.height
      : files.length + " videos · " + files[0].name);
  $("filename").title = files.map((s, i) => i + 1 + ". " + s.name).join("\n");
}

const projectData = () => ({
  version: 1,
  media: state.media,
  clips: state.clips,
  words: state.words,
  undo: state.undo,
  redo: state.redo,
  analysisVersion: 4,
  spans: state.spans,
  vowels: state.vowels,
  hesitations: state.hesitations,
  transcriptLanguage: state.transcriptLanguage,
  language: $("language").value,
  proposals: state.proposals,
});

$("language").value = localStorage.getItem("speechLanguage") || "el";

$("language").onchange = () => {
  localStorage.setItem("speechLanguage", $("language").value);
  if (state.media && state.transcriptLanguage !== $("language").value) {
    // Keep the replaced transcript so switching straight back does not
    // need another transcription of the same recording.
    const earlier = shelved;
    if (state.words.length)
      shelved = {
        media: state.media,
        language: state.transcriptLanguage,
        words: state.words,
      };
    const back =
      earlier?.media === state.media &&
      earlier.language === $("language").value;
    state.words = back ? earlier.words : [];
    state.proposals = [];
    state.transcriptLanguage = back ? earlier.language : null;
    state.revision++;
    refresh();
    autosave();
    feedback(
      back
        ? "Language changed. Restored the earlier transcript."
        : "Language changed. Create first cut to transcribe again.",
    );
  }
};

export function autosave() {
  if (state.folder) {
    unsaved = { folder: state.folder, project: projectData() };
    state.saving ??= saveFolder();
    return;
  }
  try {
    localStorage.setItem("autosave", JSON.stringify(projectData()));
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
    state.saving = null;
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

export async function load(p, into = null, recorded = null) {
  if (p) validate(p);
  pause();
  const expected = p?.media ?? recorded;
  const info = await job(
    "import",
    expected || into ? { ...expected, folder: into } : null,
  );
  if (p && (p.media.duration !== info.duration || p.media.size !== info.size))
    throw Error("Video does not match. Select " + p.media.name);
  state.media = info;
  state.folder = into;
  recorder.project(state.folder);
  showProject();
  stage("edit");
  feedback("");
  state.queuedCut = false;
  state.clips = p?.clips ?? [[0, info.duration]];
  state.undo = p?.undo ?? [];
  state.redo = p?.redo ?? [];
  if (["en", "el", "auto"].includes(p?.language))
    $("language").value = p.language;
  state.transcriptLanguage =
    p?.transcriptLanguage ?? (p?.words?.length ? "en" : null);
  const stale =
    !!p?.words?.length && state.transcriptLanguage !== $("language").value;
  state.words = stale ? [] : (p?.words ?? []);
  state.spans = p?.analysisVersion === 4 ? p.spans : null;
  state.vowels = p?.vowels ?? [];
  state.hesitations = p?.hesitations ?? [];
  state.wave = [];
  state.playhead = 0;
  state.selection = null;
  state.buffer = [];
  state.proposals = stale ? [] : (p?.proposals ?? []);
  state.active = locate(state.clips, 0);
  $("question").value = "";
  state.revision++;
  $("history").textContent = "";
  $("empty").hidden = true;
  labelSources();
  state.mediaKey = Date.now();
  seek(0);
  $("zoom").value = 1;
  track.style.width = "100%";
  refresh();
  autosave();
  try {
    await analyzeSources("wave");
  } finally {
    if (state.queuedCut) {
      state.queuedCut = false;
      controls();
      $("analyze").click();
    }
  }
  draw();
  notice("Ready · " + info.name);
  if (state.proposals.length && !state.busy) {
    tab("cleanup");
    showResults();
  } else if (stale && p?.words?.length && !state.busy)
    feedback(
      "The saved transcript used another language. Create first cut to transcribe the original audio again.",
    );
}

// A new project has a folder but no video yet. The first import goes there.
const emptyFolder = () => (state.media ? null : state.folder);

on("choose", () => load(null, emptyFolder()));
on("import", () => load(null, emptyFolder()));
on("append", () => append());

export async function append(recorded = null) {
  pause();
  const added = await job(
    "append",
    recorded && { ...recorded, folder: state.folder },
  );
  const files = [...sources(), added],
    base = state.media.duration,
    at = length(state.clips);
  state.media = {
    ...state.media,
    sources: files,
    duration: base + added.duration,
    size: state.media.size + added.size,
  };
  // Applied edits stay in place. Rebuild speech context across the new join.
  const pending = state.proposals;
  state.words = [];
  state.spans = null;
  state.vowels = [];
  state.hesitations = [];
  state.transcriptLanguage = null;
  $("history").textContent = "";
  labelSources();
  change([...state.clips, [base, state.media.duration]], at);
  state.proposals = pending;
  review();
  draw();
  autosave();
  try {
    await analyzeSources("wave", {}, files.length - 1);
  } finally {
    if (state.queuedCut) {
      state.queuedCut = false;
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
  if (state.media && (await job("save", projectData())))
    notice("Project saved");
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

export async function openProject(found) {
  if (found.project?.media || !found.folder)
    return load(found.project, found.folder);
  startProject(found.folder);
}
