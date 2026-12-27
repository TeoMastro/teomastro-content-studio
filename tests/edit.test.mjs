import test from "node:test";
import assert from "node:assert/strict";
import {
  length,
  slice,
  replace,
  locate,
  mapped,
  captions,
  joins,
  apply,
  detect,
  refine,
  firstCut,
  speechOnTimeline,
  supplement,
  pauseEdits,
  carry,
} from "../ui/edit.mjs";
test("captions use the YouTube SBV layout on the edited timeline", () => {
  const text =
    "Καλησπέρα πάλι από μένα. Στο σημερινό βίντεο θα μιλήσουμε για το GPT-4 Astra και πιο συγκεκριμένα";
  const words = text
    .split(" ")
    .map((w, i) => ({ text: " " + w, a: 80 + i * 400, b: 400 + i * 400 }));
  assert.equal(
    captions(words),
    [
      "0:00:00.080,0:00:05.280",
      "Καλησπέρα πάλι από μένα. Στο σημερινό",
      "βίντεο θα μιλήσουμε για το GPT-4 Astra",
      "",
      "0:00:05.280,0:00:06.400",
      "και πιο συγκεκριμένα",
      "",
    ].join("\r\n"),
  );
  // Removed footage shifts later captions. A long pause ends a caption early.
  const late = [
    { text: "one", a: 1000, b: 1500 },
    { text: "cut", a: 2000, b: 2500 },
    { text: "two", a: 3725000, b: 3725500 },
  ];
  assert.equal(
    captions(
      mapped(
        [
          [0, 1800],
          [2800, 3726000],
        ],
        late,
      ),
    ),
    "0:00:01.000,0:00:01.500\r\none\r\n\r\n1:02:04.000,1:02:04.500\r\ntwo\r\n",
  );
  assert.equal(captions([]), "");
});
test("Greek greeting, pause and vowel survive the assistant pass", () => {
  const words = [
    { a: 500, b: 1200, text: "Καλησπέρα!" },
    { a: 9510, b: 10130, text: "καλησπέρα" },
    { a: 13000, b: 13400, text: "Εεε" },
  ];
  const spans = [
    [500, 7500],
    [9632, 21216],
    [38944, 45000],
  ];
  const edits = firstCut(words, spans, 45000, {
    retakes: true,
    fillers: true,
    silences: true,
    padding: 0,
    minimum: 1500,
  });
  assert.deepEqual(
    edits.map((e) => [e.start, e.end]),
    [
      [0, 9350],
      [13000, 13400],
      [21396, 38764],
    ],
  );
  const more = supplement(
    edits,
    [
      { start: 9600, end: 10600, reason: "bad" },
      { start: 21000, end: 39000, reason: "duplicate" },
      { start: 41000, end: 41500, reason: "filler" },
    ],
    words,
    spans,
  );
  assert.equal(more.length, 4);
  assert.equal(
    mapped(apply([[0, 45000]], more, 45000), words)[0].text,
    "καλησπέρα",
  );
});
test("a pause across two sources uses edited time and leaves room around speech", () => {
  const spans = speechOnTimeline(
    [
      [1000, 4000],
      [6000, 9500],
    ],
    [
      [0, 2900],
      [6900, 9500],
    ],
  );
  assert.deepEqual(spans, [
    [0, 1900],
    [3900, 6500],
  ]);
  assert.deepEqual(
    pauseEdits(spans, 6500).map((e) => [e.start, e.end]),
    [[2080, 3720]],
  );
  assert.deepEqual(pauseEdits([], 6500), []);
});
test("a Greek restart with different final words keeps the second take", () => {
  const words =
    "Και γιατί στο Eleven Labs όποιος παρακολουθεί και γιατί στο Eleven Labs λοιπόν"
      .split(" ")
      .map((text, i) => ({ text, a: i * 500, b: i * 500 + 380 }));
  const edits = firstCut(
    words,
    [
      [0, 3200],
      [3500, 6800],
    ],
    6800,
    { retakes: true },
  );
  assert.equal(edits.length, 1);
  assert.equal(edits[0].end, 3350);
});
const c = [
  [0, 1000],
  [1300, 3000],
];
test("recover the last 200 ms of a trimmed opening", () => {
  assert.deepEqual(
    apply([[900, 1200]], [{ start: 0, end: 200, reason: "RESTORE" }], 1200),
    [
      [700, 900],
      [900, 1200],
    ],
  );
});
test("edge padding keeps a short cut valid", () => {
  const [e] = refine([{ start: 500, end: 580 }], Array(12).fill(10), 80);
  assert.equal(e.start, 520);
  assert.equal(e.end, 560);
});
test("cut across a join, paste twice, edit independently", () => {
  const cp = slice(c, 900, 1200);
  assert.deepEqual(cp, [
    [900, 1000],
    [1300, 1500],
  ]);
  let out = replace(c, 900, 1200);
  assert.equal(length(out), 2400);
  out = replace(replace(out, 0, 0, cp), 0, 0, cp);
  assert.deepEqual(slice(replace(out, 0, 300), 0, 300), cp);
  assert.equal(locate(c, 1000).source, 1300);
});
test("restoring missing speech keeps later edits", () => {
  assert.equal(joins(c, 3000, [])[0].max, 300);
  assert.equal(
    length(apply(c, [{ start: 1000, end: 1300, reason: "RESTORE" }], 3000)),
    3000,
  );
  assert.throws(() =>
    apply(c, [{ start: 1000, end: 1400, reason: "RESTORE" }], 3000),
  );
});
test("reject invalid and overlapping requests", () => {
  for (const a of [-1, 0.2, 2800])
    assert.throws(() =>
      apply(c, [{ start: a, end: a + 1, reason: "x" }], 3000),
    );
  assert.throws(() =>
    apply(
      c,
      [
        { start: 0, end: 500, reason: "x" },
        { start: 300, end: 600, reason: "y" },
      ],
      3000,
    ),
  );
});
test("retakes and fillers selected separately, repetitions survive a paste", () => {
  const w = "Um, I can see I can see you"
    .split(" ")
    .map((text, i) => ({ text, a: i * 100, b: i * 100 + 100 }));
  assert.equal(detect(w, true, false).length, 1);
  assert.equal(detect(w, false, true)[0].end, 400);
  assert.equal(
    mapped(
      [
        [0, 800],
        [0, 800],
      ],
      w,
    ).length,
    16,
  );
});

test("tight pacing keeps asymmetric handles and joins retakes over local pauses", () => {
  const spans = [
    [0, 800],
    [1100, 2000],
    [2300, 3000],
  ];
  const pauses = pauseEdits(spans, 3000, 300);
  assert.deepEqual(
    pauses.map((e) => [e.start, e.end]),
    [
      [870, 1065],
      [2070, 2265],
    ],
  );
  const all = supplement(
    pauses,
    [{ start: 500, end: 2200, reason: "retake" }],
    [],
    spans,
  );
  assert.deepEqual(apply([[0, 3000]], all, 3000), [
    [0, 500],
    [2265, 3000],
  ]);
});
test("late Greek retry stays first and elongated conjunctions survive", () => {
  const words = [
    { a: 1190, b: 1770, text: "Καλισπέρα" },
    { a: 42460, b: 43200, text: "Καλισπέρα" },
    { a: 44500, b: 45200, text: "και" },
  ];
  const edits = firstCut(
    words,
    [
      [1440, 2510],
      [42920, 43930],
      [44500, 45200],
    ],
    45200,
    {
      fillers: true,
      retakes: true,
      silences: true,
      minimum: 300,
      vowels: [[44500, 45200]],
    },
  );
  assert.deepEqual(apply([[0, 45200]], edits, 45200), [
    [42885, 44000],
    [44465, 45200],
  ]);
});
test("short restart across a stretched transcript word keeps the spoken retry", () => {
  const words = ["σημαίνει", "ότι", "σημαίνει", "ότι"].map((text, i) => ({
    text,
    a: [500, 750, 950, 3600][i],
    b: [750, 950, 2800, 3850][i],
  }));
  const edits = firstCut(
    words,
    [
      [0, 1050],
      [1500, 1850],
      [3300, 4000],
    ],
    4000,
    { retakes: true, silences: true, minimum: 300 },
  );
  assert.deepEqual(apply([[0, 4000]], edits, 4000), [
    [0, 500],
    [3265, 4000],
  ]);
});
test("an acoustic hesitation can precede a word even when Whisper omits it", () => {
  const words = [{ text: "και", a: 800, b: 1600 }];
  const options = { hesitations: [[900, 1250]], fillers: true };
  const spans = [[900, 2000]];
  assert.equal(firstCut(words, spans, 2000, options)[0].end, 1250);
  assert.deepEqual(
    firstCut(words, spans, 2000, { ...options, fillers: false }),
    [],
  );
});

test("immediate Greek function-word stutters, emphasis and ASR loops", () => {
  const cuts = (text) =>
    firstCut(
      text
        .split(" ")
        .map((text, i) => ({ text, a: i * 200, b: (i + 1) * 200 })),
      [[0, 2600]],
      2600,
      { retakes: true },
    );
  assert.equal(cuts("και και μετά πάμε").length, 1);
  assert.equal(cuts("πολύ πολύ ωραία").length, 0);
  assert.equal(cuts("στις στις στις στις στις στις").length, 0);
  assert.equal(cuts("και, και κάτι άλλο").length, 0);
});
test("manual edits carry untouched suggestions", () => {
  const clips = [[0, 10000]],
    pending = [
      { start: 1000, end: 1500, reason: "Pause" },
      { start: 4000, end: 4600, reason: "Filler", alternate: 5000 },
      { start: 8000, end: 8200, reason: "Pause" },
    ];
  // A split changes no timing, so every suggestion stays as it was.
  assert.deepEqual(
    carry(replace(clips, 4300, 4300), pending, 4300, 4300, 0, 10000),
    pending,
  );
  // A ripple delete drops what it touched and shifts what follows.
  assert.deepEqual(
    carry(replace(clips, 4500, 6000), pending, 4500, 6000, 0, 10000),
    [pending[0], { start: 6500, end: 6700, reason: "Pause" }],
  );
  // A paste moves later suggestions, including the alternate take.
  const pasted = carry(
    replace(clips, 2000, 2000, [[0, 300]]),
    pending,
    2000,
    2000,
    300,
    10000,
  );
  assert.deepEqual(pasted[1], {
    start: 4300,
    end: 4900,
    reason: "Filler",
    alternate: 5300,
  });
  assert.equal(pasted[2].start, 8300);
  // The carried list is always one that apply accepts.
  const cut = [
    [0, 1000],
    [3000, 10000],
  ];
  const mixed = [
    { start: 1000, end: 1400, reason: "RESTORE" },
    { start: 5000, end: 5200, reason: "Pause" },
  ];
  const after = replace(cut, 500, 1000, [[7000, 7100]]);
  const kept = carry(after, mixed, 500, 1000, 100, 10000);
  apply(after, kept, 10000);
  assert.deepEqual(carry(cut, [], 0, 100, 0, 10000), []);
});
