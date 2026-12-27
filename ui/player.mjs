// Playback of the edited timeline.
import { $, notice, on } from "./dom.mjs";
import { locate } from "./edit.mjs";
import { current, sources, state, total } from "./state.mjs";
import { convertFileSrc } from "./tauri.mjs";
import { draw, update } from "./timeline.mjs";

const initialVideo = $("video");
state.player = initialVideo;
state.standby = initialVideo.cloneNode(false);

// Keep a decoder parked on the first frame after the next ripple delete.
// A split with no removed media can keep playing on the same decoder.
state.standby.removeAttribute("id");
state.standby.hidden = true;
initialVideo.after(state.standby);

for (const deck of [state.player, state.standby]) {
  deck.onclick = () => $("play").click();
  deck.onloadedmetadata = () => {
    deck.currentTime = deck.targetMs / 1000;
    deck.playbackRate = parseFloat($("speed").value);
    if (deck === state.player && state.playing) start();
  };
  deck.onerror = () => {
    if (deck !== state.player) return;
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
  const key = "clip-" + index + "-" + state.mediaKey + ".mp4";
  if (deck.mediaKey !== key || deck.error) {
    deck.mediaKey = key;
    deck.src = convertFileSrc(key, "media");
  } else if (deck.readyState) deck.currentTime = deck.targetMs / 1000;
}

function preloadJoin() {
  state.upcoming = null;
  const c = current();
  if (!state.active) return;
  const [a, b] = c[state.active.i];
  const end = Math.min(b, state.player.limit);
  const next = b > end ? end : c[state.active.i + 1]?.[0];
  if (next == null) return;
  state.upcoming = {
    at: state.active.offset + end - a,
    continuous: next === end && end < state.player.limit,
  };
  if (!state.upcoming.continuous) prepare(state.standby, next);
}

export function seek(pos) {
  state.playhead = Math.round(Math.max(0, Math.min(pos, total())));
  state.active = locate(current(), state.playhead);
  if (state.active) prepare(state.player, state.active.source);
  preloadJoin();
  update();
}

export function pause(keepDraft = false) {
  state.playing = false;
  state.player.pause();
  $("play").textContent = "▶";
  if (keepDraft) return;
  state.stopAt = Infinity;
  if (state.draft) {
    state.draft = null;
    draw();
    seek(state.playhead);
  }
}

export function start() {
  if (!total()) return;
  if (state.playhead >= total()) seek(0);
  state.playing = true;
  $("play").textContent = "Ⅱ";
  if (!state.player.readyState) return;
  state.player.playbackRate = parseFloat($("speed").value);
  state.player.play().catch((e) => {
    if (state.playing && e.name !== "AbortError") {
      pause();
      notice(e.message, true);
    }
  });
}

function tick() {
  if (
    !state.playing ||
    !state.active ||
    state.player.seeking ||
    !state.player.readyState
  )
    return;
  const c = current(),
    [a, b] = c[state.active.i],
    now = state.player.origin + state.player.currentTime * 1000;
  state.playhead = Math.round(
    state.active.offset + Math.max(0, Math.min(now, b) - a),
  );
  if (state.playhead >= state.stopAt || state.playhead >= total()) {
    pause();
    update();
    return;
  }
  if (
    state.upcoming &&
    (now >= Math.min(b, state.player.limit) - 1 || state.player.ended)
  ) {
    state.playhead = state.upcoming.at;
    state.active = locate(c, state.playhead);
    if (!state.upcoming.continuous || state.player.ended) {
      if (state.upcoming.continuous)
        prepare(state.standby, state.active.source);
      state.player.pause();
      state.player.hidden = true;
      state.player.removeAttribute("id");
      [state.player, state.standby] = [state.standby, state.player];
      state.player.id = "video";
      state.player.hidden = false;
      if (state.player.error) return state.player.onerror();
      start();
    }
    preloadJoin();
  } else if (state.player.ended) {
    state.playhead = total();
    pause();
  }
  update();
}

setInterval(tick, 15);
on("play", () => (state.playing ? pause(true) : start()));

on("back", () => {
  pause();
  seek(state.playhead - 5000);
});

on("next", () => {
  pause();
  seek(state.playhead + 5000);
});

on("full", () => state.player.parentElement.requestFullscreen());

$("speed").onchange = () =>
  (state.player.playbackRate = parseFloat($("speed").value));
