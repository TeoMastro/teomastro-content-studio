// The export dialog.
import { $, feedback, fmt, notice, on } from "./dom.mjs";
import { length } from "./edit.mjs";
import { job } from "./jobs.mjs";
import { pause } from "./player.mjs";
import { state } from "./state.mjs";

on("export", async () => {
  pause();
  if (!state.clips.length)
    throw Error(
      "The timeline is empty. Undo a cut or paste a clip before exporting.",
    );
  if (state.proposals.length)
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
    const gb = (length(state.clips) * (rates.target + rates.audio)) / 8e9;
    const size = gb < 1 ? Math.ceil(gb * 1000) + " MB" : gb.toFixed(2) + " GB";
    $("outputSpec").textContent =
      `${plan.width} × ${plan.height} · ${Number(plan.fps.toFixed(3))} fps · ${fmt(length(state.clips))}\n` +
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
  $("startExport").textContent = state.folder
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
    clips: state.clips,
    resolution,
    gpu,
    rates: exportRates(),
    level: $("loudness").value === "youtube",
    folder: state.folder,
  });
  notice("Exported " + path);
  feedback("Exported " + path);
});
