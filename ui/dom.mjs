// Page elements, status messages and small helpers for the interface.
import { state } from "./state.mjs";

export const $ = (id) => document.getElementById(id),
  track = $("track"),
  canvas = document.querySelector("canvas");

export const fmt = (t) =>
  new Date(Math.max(0, t)).toISOString().slice(t >= 3600000 ? 11 : 14, 23);

export function notice(text, error = false) {
  $("notice").textContent = text;
  $("notice").title = text;
  $("notice").className = error ? "error" : "";
  if (error && !state.busy) feedback(text, "error");
}

export function feedback(message, mode = "") {
  $("feedback").hidden = !message;
  $("feedback").className = mode;
  $("step").textContent = message;
  $("meter").hidden = $("stop").hidden = mode !== "running";
  $("showTranscript").hidden = mode !== "empty" && mode !== "error";
  if (mode === "running") $("meter").removeAttribute("value");
}

export function controls() {
  $("append").disabled = !state.media || !!state.busy;
  for (const id of [
    "language",
    "silences",
    "pauseLength",
    "fillers",
    "retakes",
    "pad",
  ])
    $(id).disabled = !!state.busy && state.busy !== "wave";
  for (const id of [
    "export",
    "send",
    "transcribe",
    "download",
    "save",
    "analyze",
  ])
    $(id).disabled =
      !state.media ||
      (!!state.busy &&
        !(id === "analyze" && state.busy === "wave" && !state.queuedCut));
  for (const id of ["import", "open", "choose", "resume"])
    $(id).disabled = !!state.busy;
  $("captions").disabled = !!state.busy || !state.visibleWords.length;
  $("analyze").textContent = state.queuedCut
    ? "First cut queued…"
    : state.busy === "speech"
      ? "Transcribing…"
      : state.busy === "ask"
        ? "Analyzing…"
        : "✧  Create first cut";
}

export function on(id, fn) {
  $(id).onclick = () =>
    Promise.resolve()
      .then(fn)
      .catch((e) => notice(String(e), true));
}

on("showTranscript", () => {
  tab("transcript");
  feedback("");
});

export function tab(id) {
  document.querySelectorAll(".panel").forEach((p) => (p.hidden = p.id !== id));
  document
    .querySelectorAll("nav button")
    .forEach((b) => b.classList.toggle("selected", b.dataset.tab === id));
}

document
  .querySelectorAll("nav button")
  .forEach((b) => (b.onclick = () => tab(b.dataset.tab)));

export function button(parent, text, fn) {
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
