// Cards for the suggested edits.
import { change } from "./commands.mjs";
import { $, button, feedback, fmt, notice } from "./dom.mjs";
import { apply, length } from "./edit.mjs";
import { pause, seek, start } from "./player.mjs";
import { autosave } from "./project.mjs";
import { state, total } from "./state.mjs";
import { draw } from "./timeline.mjs";

function preview(e, after) {
  pause();
  if (after) {
    state.draft = apply(state.clips, [e], state.media.duration);
    if (!state.draft.length) {
      state.draft = null;
      throw Error(
        "This edit removes the entire timeline. Adjust the cut first.",
      );
    }
    draw();
  }
  seek(e.start - 1800);
  state.stopAt =
    (after && !e.reason.startsWith("RESTORE") ? e.start : e.end) + 1800;
  start();
}

export function review() {
  const root = $("review");
  root.replaceChildren();
  if (!state.proposals.length) return;
  button(root, "Play draft", () => {
    pause();
    state.draft = apply(state.clips, state.proposals, state.media.duration);
    if (!state.draft.length) {
      state.draft = null;
      throw Error(
        "This draft removes the entire timeline. Skip or adjust a cut.",
      );
    }
    draw();
    seek(0);
    start();
  });
  button(root, "Apply all (" + state.proposals.length + ")", () => {
    const next = apply(state.clips, state.proposals, state.media.duration);
    if (!next.length)
      throw Error(
        "This draft removes the entire timeline. Skip or adjust a cut.",
      );
    change(next);
  });
  button(root, "Dismiss all", () => {
    pause();
    feedback("");
    state.proposals = [];
    autosave();
    review();
    draw();
  });
  for (const e of state.proposals) {
    const box = document.createElement("div");
    box.className = "card";
    root.append(box);
    box.textContent = e.reason;
    box.append(document.createElement("br"));
    button(box, fmt(e.start) + " → " + fmt(e.end), () => {
      pause();
      state.selection = [e.start, Math.min(e.end, total())];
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
            state.clips,
            state.proposals.map((o) => (o === e ? proposed : o)),
            state.media.duration,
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
          state.clips,
          state.proposals.map((o) =>
            o === e ? { ...e, start: e.end, end: e.alternate } : o,
          ),
          state.media.duration,
        );
        e.start = e.end;
        e.end = e.alternate;
        delete e.alternate;
        autosave();
        review();
        draw();
      });
    button(box, "Apply", () => {
      const next = apply(state.clips, [e], state.media.duration),
        delta = length(next) - length(state.clips);
      if (!next.length)
        throw Error(
          "This edit removes the entire timeline. Adjust the cut first.",
        );
      const rest = state.proposals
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
      state.proposals = rest;
      autosave();
      review();
      draw();
    }).className = "primary";
    button(box, "Skip", () => {
      pause();
      feedback("");
      state.proposals = state.proposals.filter((o) => o !== e);
      autosave();
      review();
      draw();
    });
  }
}

export function showResults() {
  $("cleanup").scrollTop = 0;
  if (!state.proposals.length) {
    feedback(
      "Checked " +
        state.visibleWords.length +
        " words. No matching cuts found. Select missed words in Transcript or mark a range for Ask AI.",
      "empty",
    );
    return;
  }
  feedback(
    state.proposals.length +
      " suggested " +
      (state.proposals.length === 1 ? "edit" : "edits") +
      " · " +
      state.proposals.filter((e) => /^(Long pause|Pause)/.test(e.reason))
        .length +
      " pauses · " +
      fmt(
        state.proposals.reduce(
          (n, e) => n + (e.reason.startsWith("RESTORE") ? 0 : e.end - e.start),
          0,
        ),
      ) +
      " to remove. Preview before applying.",
  );
  $("analyze").scrollIntoView({ block: "start" });
}
