// The Record and Edit steps, and the project form that starts a new project.
import { $, feedback, notice, on } from "./dom.mjs";
import { pause } from "./player.mjs";
import { append, labelSources, load } from "./project.mjs";
import { createRecorder, stamp } from "./record.mjs";
import { folderName, state } from "./state.mjs";
import { convertFileSrc, invoke } from "./tauri.mjs";
import { refresh } from "./timeline.mjs";

// Show an empty project, ready for its first recording.
export function startProject(path) {
  pause();
  state.media = undefined;
  state.folder = path;
  state.clips = [];
  state.words = [];
  state.undo = [];
  state.redo = [];
  state.buffer = [];
  state.proposals = [];
  state.wave = [];
  state.spans = null;
  state.vowels = [];
  state.hesitations = [];
  state.transcriptLanguage = null;
  state.active = state.upcoming = null;
  state.playhead = 0;
  state.selection = null;
  state.revision++;
  for (const deck of [state.player, state.standby]) {
    deck.removeAttribute("src");
    deck.load();
    deck.mediaKey = null;
  }
  $("history").textContent = "";
  $("empty").hidden = false;
  feedback("");
  labelSources();
  refresh();
  localStorage.setItem("lastProject", state.folder);
  recorder.project(state.folder);
  showProject();
  stage("record");
  notice("Project folder: " + state.folder);
}

export function showProject(form = !state.folder) {
  $("projectForm").hidden = !form;
  $("projectCard").hidden = form;
  $("projectTitle").textContent = folderName();
}

export function stage(name) {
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
  if (state.busy) return notice("Wait for the current job or cancel it.", true);
  try {
    if (state.saving) await state.saving;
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
  invoke("job", { action: "showFolder", arg: { folder: state.folder } }),
);

export const recorder = createRecorder({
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
    if (state.media) await append(recorded);
    else await load(null, state.folder, recorded);
    if (warning) feedback(warning, "error");
  },
});
