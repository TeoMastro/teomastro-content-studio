// Transcription, captions and the first cut.
import { ask } from "./assistant.mjs";
import { $, controls, feedback, notice, on } from "./dom.mjs";
import {
  captions,
  firstCut,
  length,
  locate,
  speechOnTimeline,
} from "./edit.mjs";
import { analyzeSources, job } from "./jobs.mjs";
import { pause } from "./player.mjs";
import { autosave } from "./project.mjs";
import { review, showResults } from "./review.mjs";
import { state } from "./state.mjs";
import { draw, refresh } from "./timeline.mjs";

export async function transcribe(download) {
  pause();
  const language = $("language").value;
  const transcript = (await analyzeSources("speech", { download, language }))
    .map((w) => ({
      ...w,
      a: Math.max(0, w.a),
      b: Math.min(state.media.duration, w.b),
    }))
    .filter((w) => w.b > w.a);
  if (!transcript.length)
    throw Error(
      "No speech detected. Check the audio track and selected language.",
    );
  state.words = transcript;
  state.transcriptLanguage = language;
  state.proposals = [];
  state.revision++;
  refresh();
  autosave();
  notice(state.words.length + " words transcribed");
  feedback(
    state.words.length +
      " words transcribed. Open Cleanup to create a first cut.",
  );
}

on("download", () => transcribe(true));
on("transcribe", () => transcribe(false));

on("captions", async () => {
  // Timed to the edited timeline, so they match the exported video.
  const path = await job("captions", {
    text: captions(state.visibleWords),
    folder: state.folder,
  });
  notice("Captions saved" + (state.folder ? " to " + path : ""));
});

on("analyze", async () => {
  if (state.busy === "wave") {
    state.queuedCut = true;
    controls();
    $("step").textContent = "First cut queued. Finishing the waveform…";
    return;
  }
  pause();
  if (!state.clips.length)
    throw Error("The timeline is empty. Undo a cut or paste a clip first.");
  const f = $("fillers").checked,
    r = $("retakes").checked,
    s = $("silences").checked;
  if (!f && !r && !s) throw Error("Choose a cleanup option.");
  if (!state.spans) state.spans = await analyzeSources("gaps");
  if ((f || r) && !state.words.length) await transcribe(false);
  if ((f || r) && !state.visibleWords.length)
    throw Error("No transcript words remain in the edited timeline.");
  const peaks = Array.from(
    { length: Math.ceil(length(state.clips) / 50) },
    (_, i) => state.wave[Math.floor(locate(state.clips, i * 50).source / 50)],
  );
  state.proposals = firstCut(
    state.visibleWords,
    speechOnTimeline(state.clips, state.spans ?? []),
    length(state.clips),
    {
      fillers: f,
      retakes: r,
      silences: s,
      minimum: Number($("pauseLength").value),
      padding: Number($("pad").value),
      peaks,
      vowels: speechOnTimeline(state.clips, state.vowels),
      hesitations:
        $("language").value === "en"
          ? []
          : speechOnTimeline(state.clips, state.hesitations),
    },
  );
  autosave();
  review();
  draw();
  notice(state.proposals.length + " local suggestions");
  showResults();
  if (state.provider && (f || r)) {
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
      if (state.proposals.length)
        feedback(
          String(error) + " Local suggestions are still available below.",
          "error",
        );
      else throw error;
    }
  }
});
