// Drawing the timeline, and selecting on it with the mouse.
import { inspect, nearest } from "./cuts.mjs";
import { $, button, canvas, controls, fmt, track } from "./dom.mjs";
import { joins, length, mapped } from "./edit.mjs";
import { pause, seek } from "./player.mjs";
import { review } from "./review.mjs";
import { current, state, total } from "./state.mjs";

let anchor;

// The canvas uses the palette in style.css.
const palette = getComputedStyle(document.documentElement);
const colors = Object.fromEntries(
  ["accent", "base", "gold", "muted", "navy", "periwinkle", "rose", "tint"].map(
    (name) => [name, palette.getPropertyValue("--" + name).trim()],
  ),
);

export function update() {
  $("time").textContent = fmt(state.playhead);
  $("total").textContent = "/ " + fmt(total());
  $("cursor").style.left = (100 * state.playhead) / (total() || 1) + "%";
  const r = $("range");
  r.style.display = state.selection ? "block" : "none";
  if (state.selection) {
    r.style.left = (100 * state.selection[0]) / (total() || 1) + "%";
    r.style.width =
      (100 * (state.selection[1] - state.selection[0])) / (total() || 1) + "%";
  }
  $("askSelection").disabled = !state.selection;
  $("askSelection").textContent = state.selection ? "Ask AI here" : "Ask AI";
  $("selection").textContent = state.selection
    ? state.selection.map(fmt).join(" – ")
    : "No selection";
  $("scope").textContent = state.selection
    ? "Selected · " + state.selection.map(fmt).join(" – ")
    : "Around playhead · " + fmt(state.playhead);
  const x = (state.playhead / (total() || 1)) * track.clientWidth,
    scroll = $("scroll");
  if (
    state.playing &&
    (x > scroll.scrollLeft + scroll.clientWidth || x < scroll.scrollLeft)
  )
    scroll.scrollLeft = x - 50;
}

export function draw() {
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
  g.fillStyle = colors.muted;
  g.font = "11px Consolas, monospace";
  for (let x = Math.floor(left / 100) * 100; x < Math.min(w, right); x += 100) {
    g.fillText(fmt((n * x) / w).slice(0, n / w < 10 ? -1 : -4), x + 6, 16);
    g.fillRect(x, 18, 1, 6);
  }
  const markers = !!n && !state.draft && state.cuts.length > 0;
  $("cutLane").hidden = !markers;
  if (!n) return;
  let offset = 0;
  for (const [a, b] of current()) {
    const x = (offset * w) / n,
      width = ((b - a) * w) / n;
    offset += b - a;
    if (x + width < left || x > right) continue;
    g.fillStyle = colors.tint;
    g.fillRect(x, 32, width - 1, h - 52);
    g.fillStyle = colors.periwinkle;
    g.fillRect(x, 32, width - 1, 3);
    const first = Math.max(0, Math.floor((left - x) / 3) * 3);
    for (let i = first; i < Math.min(width, right - x); i += 3) {
      // Blend neighbouring peaks so close zoom does not show flat steps.
      const at = (a + (i * n) / w) / 50,
        k = Math.floor(at),
        p = state.wave[k] || 0,
        peak = p + ((state.wave[k + 1] ?? p) - p) * (at - k);
      const size = Math.max(1, Math.sqrt(peak / 32768) * (h - 60));
      g.fillStyle = colors.accent;
      g.fillRect(x + i, (h + 12 - size) / 2, 2, size);
    }
    g.fillStyle = colors.base;
    g.fillRect(x, 31, 2, h - 50);
  }
  if (markers) {
    for (const edge of state.cuts) {
      const x = Math.min(w - 2, (edge.at * w) / n);
      g.fillStyle = colors.gold;
      g.fillRect(x, h - 14, 2, 9);
    }
    if (state.inspected >= 0) {
      const x = (state.cuts[state.inspected].at * w) / n;
      g.fillStyle = colors.rose;
      g.fillRect(Math.min(w - 6, Math.max(0, x - 3)), h - 17, 6, 15);
    }
  }
  if (!state.draft)
    for (const e of state.proposals) {
      g.fillStyle = colors.navy;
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
  if (state.cuts.length && !state.draft) inspect(nearest(pos(e)));
};

$("cutLane").onpointerdown = (e) => e.stopPropagation();
$("cutLane").onclick = (e) => inspect(nearest(pos(e)));

$("cutLane").onpointermove = (e) => {
  const cut = state.cuts[nearest(pos(e))];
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
  state.selection = null;
  seek(anchor);
};

track.onpointermove = (e) => {
  if (anchor == null) return;
  const x = pos(e);
  state.selection =
    Math.abs(anchor - x) > 5
      ? [Math.min(anchor, x), Math.max(anchor, x)]
      : null;
  seek(x);
};

track.onlostpointercapture = () => (anchor = null);

$("zoom").oninput = () => {
  track.style.width = 100 * $("zoom").value + "%";
  $("scroll").scrollLeft =
    (state.playhead / (total() || 1)) * track.clientWidth -
    $("scroll").clientWidth / 2;
};

export function refresh() {
  state.visibleWords = mapped(state.clips, state.words);
  $("words").replaceChildren();
  for (const w of state.visibleWords)
    button($("words"), w.text, () => {
      pause();
      state.selection = [w.a, w.b];
      seek(w.a);
    });
  $("summary").textContent = state.media
    ? state.clips.length +
      " clips  ·  " +
      fmt(length(state.clips)) +
      " edited  /  " +
      fmt(state.media.duration) +
      " source"
    : "Drag to select · Space to play";
  $("undo").disabled = !state.undo.length;
  $("redo").disabled = !state.redo.length;
  controls();
  state.inspected = -1;
  $("cutInspector").hidden = true;
  state.cuts = state.media
    ? joins(state.clips, state.media.duration, state.words)
    : [];
  $("inspectCut").disabled = !state.cuts.length;
  $("summary").title =
    "Click a gold mark or right-click the waveform to inspect a cut. Drag to select and ask AI.";
  review();
  draw();
  update();
}
