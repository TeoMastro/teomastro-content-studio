// The cut inspector, for listening to an applied cut and restoring it.
import { change } from "./commands.mjs";
import { $, fmt, notice, on, tab, track } from "./dom.mjs";
import { restoreRange } from "./edit.mjs";
import { pause, seek, start } from "./player.mjs";
import { state, total } from "./state.mjs";
import { draw, update } from "./timeline.mjs";

export function nearest(point) {
  let index = 0;
  for (let i = 1; i < state.cuts.length; i++)
    if (
      Math.abs(state.cuts[i].at - point) <
      Math.abs(state.cuts[index].at - point)
    )
      index = i;
  return index;
}

export function inspect(index) {
  if (!state.cuts[index]) return;
  pause();
  state.inspected = index;
  const edge = state.cuts[index];
  state.selection = null;
  seek(edge.at);
  tab("cleanup");
  $("cutInspector").hidden = false;
  $("cleanup").scrollTop = 0;
  $("cutTitle").textContent = "Cut " + (index + 1) + " of " + state.cuts.length;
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
  $("nextCut").disabled = index === state.cuts.length - 1;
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

on("inspectCut", () => inspect(nearest(state.playhead)));
on("prevCut", () => inspect(state.inspected - 1));
on("nextCut", () => inspect(state.inspected + 1));

on("closeCut", () => {
  pause();
  state.inspected = -1;
  $("cutInspector").hidden = true;
  draw();
});

function cutPreview(original) {
  const edge = state.cuts[state.inspected];
  pause();
  if (!edge) return;
  if (original) {
    state.draft = restoreRange(state.clips, edge, edge.max);
    draw();
  }
  seek(Math.max(0, edge.at - 1500));
  state.stopAt = edge.at + 1500 + (original ? edge.max : 0);
  start();
}

on("playCut", () => cutPreview(false));
on("playOriginal", () => cutPreview(true));

function recover(part) {
  const edge = state.cuts[state.inspected];
  if (!edge) return;
  const size = part ? $("recoverMs").valueAsNumber : edge.max;
  const next = restoreRange(
    state.clips,
    edge,
    size,
    $("recoverSide").value === "right",
  );
  if (state.busy) throw Error("Wait for the current job before restoring.");
  if (state.proposals.length)
    throw Error(
      "Apply or dismiss pending suggestions before restoring this cut.",
    );
  change(next, edge.at);
  state.selection = [edge.at, edge.at + size];
  update();
  notice("Restored " + fmt(size) + " · Undo to reverse");
}

on("restoreAll", () => recover(false));
on("restorePart", () => recover(true));

function askSelection() {
  pause();
  if (!state.selection) return;
  tab("chat");
  $("chat").scrollTop = 0;
  $("question").focus();
}

on("askSelection", askSelection);

on("askCut", () => {
  pause();
  const edge = state.cuts[state.inspected];
  if (!edge) return;
  state.selection = [
    Math.max(0, edge.at - 2000),
    Math.min(total(), edge.at + 2000),
  ];
  seek(edge.at);
  askSelection();
});
