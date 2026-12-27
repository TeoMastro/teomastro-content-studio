// The open project and everything the editor modules share. All times are in
// milliseconds.
import { length } from "./edit.mjs";

export const state = {
  // The open project folder, or null for a video opened on its own.
  folder: null,
  media: undefined,
  // Kept ranges of the source, as [start, end].
  clips: [],
  // Speech analysis of the source.
  words: [],
  spans: null,
  vowels: [],
  hesitations: [],
  transcriptLanguage: null,
  wave: [],
  // Editing.
  undo: [],
  redo: [],
  buffer: [],
  selection: null,
  visibleWords: [],
  // Applied cuts, and the index of the one being inspected.
  cuts: [],
  inspected: -1,
  // Suggested edits. The revision tells late answers that the timeline changed.
  proposals: [],
  revision: 0,
  // Playback. A draft is a preview of the timeline that has not been applied.
  player: null,
  standby: null,
  upcoming: null,
  mediaKey: 0,
  playhead: 0,
  active: undefined,
  draft: null,
  playing: false,
  stopAt: Infinity,
  // The running job's name, or false.
  busy: false,
  queuedCut: false,
  saving: null,
  // The connected assistant, and which part of a long request it is answering.
  provider: "",
  batch: "",
};

export const current = () => state.draft ?? state.clips,
  total = () => length(current());

export const folderName = () => state.folder?.split(/[\\/]/).pop() ?? "";

export const sources = () =>
  state.media?.sources ?? (state.media ? [state.media] : []);
