// Edits to the timeline, undo history and keyboard shortcuts.
import { $, feedback, fmt, notice, on } from "./dom.mjs";
import { apply, carry, length, replace, slice } from "./edit.mjs";
import { pause, seek } from "./player.mjs";
import { autosave } from "./project.mjs";
import { review } from "./review.mjs";
import { state, total } from "./state.mjs";
import { draw, refresh, update } from "./timeline.mjs";

// Pending suggestions for each timeline state in this session's undo history.
const snapshots = new WeakMap();

export function change(next, at = state.playhead, record = true) {
  pause();
  if (!state.media) return;
  if (!state.busy) feedback("");
  if (next !== state.clips)
    snapshots.set(
      state.clips,
      state.proposals.map((e) => ({ ...e })),
    );
  if (record) {
    state.undo.push(state.clips);
    state.undo = state.undo.slice(-60);
    state.redo = [];
  }
  state.clips = next;
  state.selection = null;
  // Undo and redo return to a state whose suggestions were set aside.
  state.proposals = [];
  const kept = snapshots.get(next);
  if (kept?.length)
    try {
      apply(next, kept, state.media.duration);
      state.proposals = kept.map((e) => ({ ...e }));
    } catch {
      /* They no longer fit this timeline. */
    }
  state.revision++;
  seek(at);
  refresh();
  autosave();
  notice("Timeline updated");
}

// A manual edit keeps the pending suggestions it did not touch.
function edit(next, a, b, added, at) {
  const rest = carry(next, state.proposals, a, b, added, state.media.duration);
  change(next, at);
  if (!rest.length) return;
  state.proposals = rest;
  autosave();
  review();
  draw();
}

on("undo", () => {
  if (state.undo.length) {
    state.redo.push(state.clips);
    change(state.undo.pop(), state.playhead, false);
  }
});

on("redo", () => {
  if (state.redo.length) {
    state.undo.push(state.clips);
    change(state.redo.pop(), state.playhead, false);
  }
});

on("split", () => {
  pause();
  if (state.playhead && state.playhead < total())
    edit(
      replace(state.clips, state.playhead, state.playhead),
      state.playhead,
      state.playhead,
      0,
      state.playhead,
    );
});

for (const id of ["cut", "copy", "remove"])
  on(id, () => {
    pause();
    if (!state.selection || state.selection[0] >= state.selection[1])
      throw Error("Drag on the timeline to select a range.");
    if (id !== "remove") {
      state.buffer = slice(state.clips, ...state.selection);
      notice("Copied " + fmt(length(state.buffer)));
    }
    if (id !== "copy")
      edit(
        replace(state.clips, ...state.selection),
        state.selection[0],
        state.selection[1],
        0,
        state.selection[0],
      );
  });

on("paste", () => {
  pause();
  if (!state.buffer.length)
    throw Error("Copy or cut a selection before pasting.");
  if (state.buffer.length)
    edit(
      replace(state.clips, state.playhead, state.playhead, state.buffer),
      state.playhead,
      state.playhead,
      length(state.buffer),
      state.playhead + length(state.buffer),
    );
});

on("markIn", () => {
  pause();
  if (!total() || state.playhead >= total())
    throw Error("Set In before the end of the video.");
  state.selection = [
    state.playhead,
    state.selection?.[1] > state.playhead ? state.selection[1] : total(),
  ];
  update();
});

on("markOut", () => {
  pause();
  if (!state.playhead) throw Error("Set Out after the start of the video.");
  state.selection = [
    state.selection?.[0] < state.playhead ? state.selection[0] : 0,
    state.playhead,
  ];
  update();
});

on("clear", () => {
  pause();
  state.selection = null;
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
