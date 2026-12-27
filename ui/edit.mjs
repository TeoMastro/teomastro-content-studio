export const length = (clips) => clips.reduce((n, [a, b]) => n + b - a, 0);
export function slice(clips, start, end = Infinity) {
  let t = 0,
    out = [];
  for (const [a, b] of clips) {
    const x = Math.max(a, a + start - t),
      y = Math.min(b, a + end - t);
    if (y > x) out.push([x, y]);
    t += b - a;
  }
  return out;
}
export function replace(c, a, b, insert = []) {
  return [...slice(c, 0, a), ...insert, ...slice(c, b)];
}
export function locate(c, t) {
  let offset = 0;
  for (let i = 0; i < c.length; i++) {
    const [a, b] = c[i];
    if (t < offset + b - a || i === c.length - 1)
      return { i, offset, source: Math.min(b, a + t - offset) };
    offset += b - a;
  }
}
export function mapped(c, words) {
  let offset = 0,
    out = [];
  for (const [a, b] of c) {
    for (const w of words) {
      const mid = (w.a + w.b) / 2;
      if (mid >= a && mid < b)
        out.push({
          text: w.text,
          a: offset + Math.max(0, w.a - a),
          b: offset + Math.min(b, w.b) - a,
        });
    }
    offset += b - a;
  }
  return out;
}
const stamp = (ms) => {
  const pad = (n, size = 2) => String(n).padStart(size, "0");
  return (
    Math.floor(ms / 3600000) +
    ":" +
    pad(Math.floor(ms / 60000) % 60) +
    ":" +
    pad(Math.floor(ms / 1000) % 60) +
    "." +
    pad(ms % 1000, 3)
  );
};
// YouTube SBV captions: up to two 40-character lines per cue, CRLF endings.
// Each caption stays up until the next one starts, except across a long pause.
export function captions(words, width = 40, pause = 1500) {
  const cues = [];
  let cue;
  for (const w of words) {
    const text = w.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const a = Math.round(w.a),
      b = Math.round(w.b);
    const line = cue?.lines.at(-1);
    if (!cue || a - cue.b > pause) {
      cues.push((cue = { a, b, lines: [text] }));
    } else if (line.length + 1 + text.length <= width) {
      cue.lines[cue.lines.length - 1] = line + " " + text;
    } else if (cue.lines.length < 2) {
      cue.lines.push(text);
    } else {
      cues.push((cue = { a: Math.max(a, cue.a + 1), b, lines: [text] }));
    }
    cue.b = Math.max(cue.b, b, cue.a + 1);
  }
  return cues
    .map(({ a, b, lines }, i) => {
      const next = cues[i + 1]?.a ?? Infinity;
      const end = next - b <= pause ? next : b;
      return [stamp(a) + "," + stamp(end), ...lines, ""].join("\r\n");
    })
    .join("\r\n");
}
export function joins(c, duration, words) {
  let at = 0,
    out = [];
  if (c[0]?.[0] > 0)
    out.push({
      at: 0,
      max: c[0][0],
      source: 0,
      hidden: words
        .filter((w) => w.b <= c[0][0])
        .slice(-20)
        .map((w) => w.text)
        .join(" "),
    });
  c.forEach(([a, b], i) => {
    at += b - a;
    const next = c[i + 1]?.[0] ?? duration;
    if (next > b)
      out.push({
        at,
        max: next - b,
        source: b,
        hidden: words
          .filter((w) => w.a >= b && w.a < next)
          .slice(0, 20)
          .map((w) => w.text)
          .join(" "),
      });
  });
  return out;
}
const normalize = (text) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[^\p{L}\p{N}']/gu, "")
    .replace(/ς/g, "σ");
export function detect(words, fillers, retakes) {
  let result = [];
  const clean = words.map((w) => normalize(w.text));
  for (let i = 0; i < words.length; i++) {
    let n = 0;
    if (retakes)
      for (
        let k = Math.min(20, Math.floor((words.length - i) / 2));
        k >= 3;
        k--
      ) {
        if (
          words[i + k].a - words[i].b < 18000 &&
          new Set(clean.slice(i, i + k)).size >= 2 &&
          clean.slice(i, i + k).every((v, j) => v && v === clean[i + j + k])
        ) {
          n = k;
          break;
        }
      }
    if (n) {
      result.push({
        start: words[i].a,
        end: words[i + n].a,
        reason:
          "Repeated take · " +
          words
            .slice(i, i + n)
            .map((w) => w.text)
            .join(" "),
        alternate: words[i + 2 * n - 1].b,
      });
      i += n - 1;
    } else if (
      fillers &&
      /^(u+h+|u+m+|e+r+m*|a+h+|h+m+|εε+|ε+μ+|χμ+|μμ+|αα+)$/.test(clean[i])
    )
      result.push({
        start: words[i].a,
        end: words[i].b,
        reason: "Filler · " + words[i].text,
      });
  }
  return result;
}
export function apply(c, edits, duration) {
  let last = Infinity;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    const { start: a, end: b } = e;
    if (
      !Number.isInteger(a) ||
      !Number.isInteger(b) ||
      a < 0 ||
      b <= a ||
      b > last
    )
      throw Error("Overlapping or invalid edits");
    if (e.reason.startsWith("RESTORE")) {
      const join = joins(c, duration, []).find((j) => j.at === a);
      if (!join || b - a > join.max)
        throw Error("Cannot restore beyond this edge");
      const source = a === 0 ? join.max - b : join.source;
      c = replace(c, a, a, [[source, source + b - a]]);
    } else {
      if (b > length(c)) throw Error("Cut outside timeline");
      c = replace(c, a, b);
    }
    last = a;
  }
  return c;
}

// Prefer quiet points just inside the proposed removal.
export function refine(items, wave, padding) {
  if (!padding) return items;
  return items.map((e) => {
    const margin = Math.min(padding, Math.floor((e.end - e.start) / 4));
    const edge = (t, dir) => {
      let best = t;
      for (let d = 10; d <= 40 && d < (e.end - e.start) / 6; d += 10) {
        const candidate = t + dir * d;
        if (wave[Math.floor(candidate / 50)] < wave[Math.floor(best / 50)])
          best = candidate;
      }
      return best;
    };
    return {
      ...e,
      start: edge(e.start + margin, 1),
      end: edge(e.end - margin, -1),
    };
  });
}

// Voice activity is measured in source time. Crop and translate every instance,
// including repeated copies, before using it to place cuts on the edited track.
export function speechOnTimeline(clips, spans) {
  const result = [];
  let offset = 0;
  for (const [a, b] of clips) {
    for (const [start, end] of spans) {
      if (start >= b) break;
      if (end <= a) continue;
      const x = offset + Math.max(a, start) - a,
        y = offset + Math.min(b, end) - a;
      const tail = result.at(-1);
      if (tail && x <= tail[1]) tail[1] = Math.max(tail[1], y);
      else result.push([x, y]);
    }
    offset += b - a;
  }
  return result;
}
export function pauseEdits(spans, duration, minimum = 1500) {
  if (!spans.length) return [];
  const result = [];
  let prior = 0;
  for (const [start, end] of [...spans, [duration, duration]]) {
    if (start - prior >= minimum)
      result.push({
        start: prior === 0 ? 0 : prior + (minimum <= 500 ? 70 : 180),
        end:
          start === duration ? duration : start - (minimum <= 500 ? 35 : 180),
        reason: "Pause · " + ((start - prior) / 1000).toFixed(1) + " s",
      });
    prior = end;
  }
  return result;
}

const overlaps = (a, b) => a.start < b.end && a.end > b.start;
export function combine(...groups) {
  const merged = [];
  for (const group of groups)
    for (const e of group)
      if (e.end > e.start && !merged.some((x) => overlaps(e, x)))
        merged.push(e);
  return merged.sort((x, y) => x.start - y.start);
}

export function opening(words, spans) {
  const tokens = words.map((w) => normalize(w.text));
  const hits = [];
  for (let i = 0; i < words.length && words[i].a < 45000; i++) {
    if (
      !/^(καλ[ηιυ]σπερα|καλημερα|καλωσορισατε|γεια|hello|hey|hi|welcome)$/.test(
        tokens[i],
      ) &&
      !(
        tokens[i] === "good" &&
        /^(morning|evening|afternoon)$/.test(tokens[i + 1])
      )
    )
      continue;
    if (
      hits.length &&
      ((tokens[i] !== tokens[hits[0]] &&
        words[i].a - words[hits[0]].a > 24000) ||
        words[i].a - words[hits.at(-1)].a < 1200)
    )
      continue;
    if (
      hits.length &&
      tokens[i] !== tokens[hits[0]] &&
      !tokens[i].startsWith("καλ")
    )
      continue;
    hits.push(i);
  }
  if (!hits.length) return null;
  const i = hits.at(-1),
    w = words[i];
  const onset =
    spans.find(([a]) => a >= w.a - 450 && a <= w.b + 120)?.[0] ?? w.a;
  const start = Math.max(0, Math.min(w.a, onset) - 160);
  return {
    start,
    end: Math.max(w.b, Math.min(onset + 2000, words[i + 3]?.b ?? w.b)),
    count: hits.length,
  };
}

// Catch a restart after a stumble or inserted words even if the two takes
// are not literal adjacent duplicates. Anchor both beginnings to speech.
function restarts(words, spans) {
  const result = [],
    tokens = words.map((w) => normalize(w.text));
  const starts = spans
    .map(([a]) => {
      const i = words.findIndex((w) => w.b >= a + 30 && w.a <= a + 380);
      // Whisper can attach the first short word of a retry to the preceding
      // gap. Consider that alignment only if a repeated prefix supports it.
      const prev = words[i - 1];
      return {
        a,
        i,
        prior: prev && prev.b >= a - 650 && prev.b - prev.a > 600 ? i - 1 : i,
      };
    })
    .filter((s) => s.i >= 0);
  for (let k = 0; k < starts.length; k++) {
    const { a, i } = starts[k];
    for (let j = k + 1; j < starts.length && starts[j].a - a < 20000; j++) {
      const other = starts[j];
      let match = 0;
      for (const index of new Set([other.i, other.prior])) {
        const n = index - i;
        if (n < 3 || n > 38) continue;
        let common = 0;
        while (
          common < Math.min(n, 12) &&
          tokens[i + common] &&
          tokens[i + common] === tokens[index + common]
        )
          common++;
        if (common >= 4 && common >= Math.min(6, n * 0.55))
          match = Math.max(match, common);
      }
      if (match) {
        result.push({
          start: Math.max(0, a - 150),
          end: other.a - 150,
          reason:
            "Restart · " +
            words
              .slice(i, i + match)
              .map((w) => w.text)
              .join(" "),
        });
        break;
      }
    }
  }
  // Whisper can stretch the first word of the retry over a hesitation.
  // Align to real speech before removing a one- or two-word false start.
  for (let i = 0; i < words.length - 1; i++) {
    for (const n of [2, 1]) {
      const j = i + n;
      if (
        j + n > tokens.length ||
        !tokens.slice(i, j).every((w, k) => w && w === tokens[j + k])
      )
        continue;
      if (n === 2 && tokens[i] === tokens[i + 1]) continue;
      if (
        n === 1 &&
        (tokens[i].length < 3 ||
          tokens[i] === tokens[i - 1] ||
          tokens[i] === tokens[j + 1])
      )
        continue;
      const end = words[j - 1].b;
      // Immediate stutters often have no measurable gap. Limit this case
      // to function words and avoid punctuation, emphasis and ASR loops.
      if (
        n === 1 &&
        /^(και|στη|στην|στο|στον|στα|απο|για|που|οτι|την|τον|του|των|the|and|with|for|that)$/.test(
          tokens[i],
        ) &&
        !/[.,;!?…]/u.test(words[i].text) &&
        end - words[i].a >= 90 &&
        end - words[i].a <= 500 &&
        words[j].b - words[j].a >= 90 &&
        words[j].a >= end &&
        words[j].a - end < 80
      ) {
        result.push({
          start: words[i].a,
          end: words[j].a,
          reason: "Repeated word · " + words[i].text,
        });
        break;
      }
      if (end - words[i].a < 150 || words[j].a - end > 2500) continue;
      const anchor = n === 2 ? words[j + 1].a : words[j].a;
      const retry = spans.findLast(
        ([a, b]) =>
          a >= end + 80 &&
          a <= anchor + 120 &&
          b >= anchor - 100 &&
          anchor - a < 750,
      );
      if (!retry || retry[0] - end > 3500) continue;
      result.push({
        start: words[i].a,
        end: retry[0] - 35,
        reason:
          "Short restart · " +
          words
            .slice(i, j)
            .map((w) => w.text)
            .join(" "),
      });
      break;
    }
  }
  // A retry can start mid-phrase according to Whisper, particularly after
  // throat clearing. Require a repeated prefix plus a matching continuation.
  for (let i = 0; i < tokens.length - 8; i++) {
    for (let j = i + 5; j < Math.min(i + 34, tokens.length - 4); j++) {
      if (words[j].a - words[i].a > 14000) break;
      if (
        !tokens[i] ||
        !tokens.slice(i, i + 4).every((w, k) => w === tokens[j + k])
      )
        continue;
      const after = tokens.slice(j + 4, j + 15);
      const extra = tokens
        .slice(i + 4, j)
        .some(
          (w, k, arr) =>
            w.length >= 3 &&
            after.some(
              (v, l) => v === w && after[l + 1] && after[l + 1] === arr[k + 1],
            ),
        );
      if (!extra) continue;
      const onset = (k) =>
        spans.find(([a]) => a >= words[k].a - 100 && a <= words[k].b + 80)?.[0];
      const left = onset(i),
        right = onset(j);
      if (left == null || right == null || right <= left) continue;
      result.push({
        start: Math.max(0, left - 35),
        end: right - 35,
        reason:
          "Repeated phrase · " +
          words
            .slice(i, i + 4)
            .map((w) => w.text)
            .join(" "),
      });
      break;
    }
  }
  return result;
}
// A semantic edit often contains several shorter acoustic cuts. Apply their
// union once, without leaving tiny scraps of the intervening silence.
function removals(items, spans) {
  const out = [];
  for (const e of [...items].sort((a, b) => a.start - b.start)) {
    const prev = out.at(-1);
    if (
      !prev ||
      e.start === prev.end ||
      e.start - prev.end > 105 ||
      (e.start > prev.end &&
        spans.some(([a, b]) => a < e.start && b > prev.end))
    ) {
      out.push({ ...e });
      continue;
    }
    if (
      prev.reason.startsWith("Pause") ||
      e.end - e.start > prev.end - prev.start
    )
      prev.reason = e.reason;
    prev.end = Math.max(prev.end, e.end);
    delete prev.alternate;
  }
  return out;
}

export function firstCut(
  words,
  spans,
  duration,
  {
    fillers,
    retakes,
    silences,
    minimum,
    padding,
    peaks = [],
    vowels = [],
    hesitations = [],
  },
) {
  const greeting = opening(words, spans);
  const intro =
    retakes && greeting?.start >= 300
      ? [
          {
            start: 0,
            end: greeting.start,
            reason:
              greeting.count > 1
                ? "Repeated greeting · keep final introduction"
                : "Start at greeting",
          },
        ]
      : [];
  const other = refine(detect(words, fillers, retakes), peaks, padding);
  const acoustic = fillers
    ? vowels
        // Greek και often ends in a long, steady /e/. Whisper can place
        // its end in the silence just before the actual sound.
        .filter(
          ([a, b]) =>
            b - a >= 250 &&
            !words.some(
              (w) =>
                w.b > a - 220 &&
                w.a < b &&
                /^(και|η|να|το|στο|θα|με|σε|ο|για|and|or|the)$/.test(
                  normalize(w.text),
                ),
            ),
        )
        .map(([a, b]) => {
          const burst = spans.find(
            ([x, y]) =>
              x <= a + 40 && x >= a - 115 && y >= b - 40 && y <= b + 115,
          );
          return {
            start: Math.max(0, Math.min(a - 60, (burst?.[0] ?? a) - 35)),
            end: Math.min(duration, Math.max(b + 90, (burst?.[1] ?? b) + 70)),
            reason: "Possible filler · sustained vowel",
          };
        })
    : [];
  const starts = fillers
    ? hesitations
        .filter(([a, b]) => b - a >= 170)
        .map(([a, b]) => {
          const isolated = spans.some(([x, y]) => x === a && y === b);
          return {
            start: Math.max(0, a - 35),
            end: Math.min(duration, b + (isolated ? 70 : 0)),
            reason: "Possible εεε · speech onset",
          };
        })
    : [];
  const local = combine(
    retakes ? restarts(words, spans) : [],
    other,
    starts,
    acoustic,
  );
  const pauses = silences ? pauseEdits(spans, duration, minimum) : [];
  return removals(
    [
      ...intro,
      ...local.filter((e) => !greeting || !overlaps(e, greeting)),
      ...pauses.filter(
        (e) => !intro.length || minimum <= 500 || !overlaps(e, greeting),
      ),
    ],
    spans,
  );
}
export function supplement(local, remote, words, spans) {
  const greeting = opening(words, spans);
  return removals(
    [
      ...local,
      ...remote.filter(
        (e) =>
          !e.reason.startsWith("RESTORE") &&
          (!greeting || !overlaps(e, greeting)),
      ),
    ],
    spans,
  );
}

// Carry pending suggestions across a manual edit that replaced [a,b) on the
// old timeline with `added` ms. Suggestions the edit touched are dropped and
// later ones move with the ripple. Returns [] if the rest no longer fit.
export function carry(clips, edits, a, b, added, duration) {
  const delta = added - (b - a);
  const rest = delta
    ? edits
        .filter((e) => e.end <= a || e.start >= b)
        .map((e) =>
          e.start >= b
            ? {
                ...e,
                start: e.start + delta,
                end: e.end + delta,
                ...(e.alternate ? { alternate: e.alternate + delta } : {}),
              }
            : e,
        )
    : edits.filter((e) => a === b || e.end <= a || e.start >= b);
  for (const list of [
    rest,
    rest.filter((e) => !e.reason.startsWith("RESTORE")),
  ])
    try {
      apply(clips, list, duration);
      return list;
    } catch {
      /* Try without restorations, then give up. */
    }
  return [];
}

// Insert only the original range at this join. Splits, pasted clips and
// edits elsewhere on the track retain their existing source coordinates.
export function restoreRange(clips, edge, size, fromEnd = false) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > edge.max)
    throw Error("Enter a whole number from 1 to " + edge.max + " ms.");
  const start = edge.source + (fromEnd ? edge.max - size : 0);
  return replace(clips, edge.at, edge.at, [[start, start + size]]);
}
