// Connecting an assistant and asking it for edits.
import { transcribe } from "./cleanup.mjs";
import { $, feedback, notice, on, tab } from "./dom.mjs";
import {
  apply,
  joins,
  opening,
  speechOnTimeline,
  supplement,
} from "./edit.mjs";
import { job } from "./jobs.mjs";
import { pause } from "./player.mjs";
import { autosave } from "./project.mjs";
import { assistants, labelOf } from "./providers.mjs";
import { review, showResults } from "./review.mjs";
import { state, total } from "./state.mjs";
import { invoke } from "./tauri.mjs";
import { draw } from "./timeline.mjs";

let connectionRequest = 0;

on("connect", () => {
  connectionRequest++;
  if (!state.provider) $("connect").textContent = "Connect AI";
  $("settings").showModal();
  $("auth").textContent = state.provider
    ? "Connected to " + labelOf(state.provider)
    : $("connect").title;
});

$("provider").onchange = () => {
  connectionRequest++;
  const choice = assistants[$("provider").value];
  $("billing").textContent = choice.billing;
  $("loginRow").hidden = $("loginHelp").hidden = !choice.login;
  $("login").textContent = choice.login ?? "";
  $("loginHelp").textContent = choice.help ?? "";
  $("check").textContent = choice.login ? "Check again" : "Use copy and paste";
  $("auth").textContent = "";
};

on("copyLogin", async () => {
  await navigator.clipboard.writeText($("login").textContent);
  $("auth").textContent = "Copied";
});

function connect(name) {
  connectionRequest++;
  localStorage.setItem("assistant", name || "offline");
  if (name !== state.provider) $("history").textContent = "";
  state.provider = name;
  $("settings").close();
  $("connect").title = "";
  $("connect").textContent = "◉  " + (name ? labelOf(name) : "Connect AI");
  $("method").textContent = name
    ? "Transcript sent to " +
      labelOf(name) +
      " when you request AI edits. " +
      assistants[name].note
    : "Local analysis · No assistant connected";
  notice(name ? "Connected to " + labelOf(name) : "Local editing");
}

on("offline", () => connect(""));

export async function checkLogin(automatic = false) {
  const request = ++connectionRequest;
  const name = $("provider").value;
  if (name === "manual") return connect(name);
  let answer;
  if (automatic) $("connect").textContent = "Checking " + labelOf(name) + "…";
  else $("auth").textContent = "Checking terminal session…";
  try {
    answer = await invoke("job", { action: "status", arg: { provider: name } });
  } catch (e) {
    answer = String(e);
  }
  if (request !== connectionRequest) return;
  if (answer === "Ready") return connect(name);
  if (!state.provider || state.provider === name) {
    state.provider = "";
    $("connect").textContent = "Connect AI";
    $("method").textContent = "Local analysis · " + answer;
    $("connect").title = answer;
  }
  $("auth").textContent = answer;
}

on("check", () => checkLogin());

// Show the prompt, then wait for a reply that fits the timeline.
async function handoff(context, part) {
  const prompt = await job("prompt", { context });
  const box = $("handoff");
  $("handoffTitle").textContent = "Ask your own assistant" + part;
  $("reply").value = "";
  $("handoffStatus").textContent = "";
  $("copyPrompt").textContent = "Copy prompt";
  return new Promise((resolve, reject) => {
    on("copyPrompt", async () => {
      await navigator.clipboard.writeText(prompt);
      $("copyPrompt").textContent = "Copied. Copy again";
    });
    on("cancelHandoff", () => box.close());
    on("useReply", async () => {
      try {
        const result = await job("reply", {
          context,
          reply: $("reply").value,
        });
        resolve(result);
        box.close();
      } catch (error) {
        $("handoffStatus").textContent = String(error);
      }
    });
    // Escape also closes the dialog. Rejecting after a resolve does nothing.
    box.onclose = () => reject(Error("Cancelled."));
    box.showModal();
  });
}

export async function ask(request, all = false) {
  pause();
  if (!state.clips.length)
    throw Error("Restore a clip before asking for edits.");
  if (!state.provider) {
    $("connect").click();
    return;
  }
  if (!request.trim()) throw Error("Type an editing request.");
  const selectedProvider = state.provider,
    point = state.playhead,
    selection = state.selection?.slice();
  if (!state.words.length) {
    const originalRevision = state.revision;
    await transcribe(false);
    if (
      state.provider !== selectedProvider ||
      state.revision !== originalRevision + 1
    )
      throw Error(
        "Timeline or provider changed. Please select the range again.",
      );
  }
  const rev = state.revision,
    [from, to] = all
      ? [0, total()]
      : (selection ?? [
          Math.max(0, point - 5000),
          Math.min(total(), point + 5000),
        ]);
  const edges = joins(state.clips, state.media.duration, state.words);
  const speech = speechOnTimeline(state.clips, state.spans ?? []);
  const results = [],
    messages = [];
  let failed = "";
  // Longer parts mean fewer round trips when pasting by hand.
  const step = selectedProvider === "manual" ? 600000 : 180000;
  for (let a = from; a < to; a += step) {
    state.batch =
      "· part " +
      (messages.length + 1) +
      " of " +
      Math.ceil((to - from) / step);
    const b = Math.min(to, a + step);
    const context = {
      request,
      focusJoin:
        !all &&
        selection &&
        edges.some((j) => j.at === point && point >= a && point <= b)
          ? point
          : null,
      mode: all ? "first cut" : "selection chat",
      voiceBoundaries: speech.filter(([x, y]) => x < b && y > a),
      clipBoundaries: state.clips
        .reduce((list, [x, y]) => [...list, list.at(-1) + y - x], [0])
        .filter((t) => t > a && t < b),
      language: state.transcriptLanguage,
      preserveOpening: opening(state.visibleWords, speech),
      alreadyHandled: all
        ? state.proposals
            .filter((e) => e.start < b && e.end > a)
            .map(({ start, end }) => [start, end])
        : [],
      from: a,
      to: b,
      playhead: point,
      previousTurn: all ? "" : $("history").textContent.slice(-1200),
      words: state.visibleWords.filter(
        (w) => w.b >= a - 3000 && w.a <= b + 3000,
      ),
      joins: edges.filter((j) => j.at >= a && j.at <= b),
    };
    let result;
    try {
      result =
        selectedProvider === "manual"
          ? await handoff(context, to - from > step ? " " + state.batch : "")
          : await job("ask", { provider: selectedProvider, context });
    } catch (error) {
      // Keep the parts that already answered unless the user cancelled.
      if (!messages.length || String(error).includes("Cancelled")) throw error;
      failed = String(error);
    }
    if (rev !== state.revision || state.provider !== selectedProvider)
      throw Error("Timeline changed. Discarded outdated suggestions.");
    if (failed) break;
    // A join on a part boundary is offered to both parts. Keep one answer.
    for (const e of result.edits)
      if (!results.some((o) => e.start < o.end && e.end > o.start))
        results.push(e);
    messages.push(result.message);
  }
  apply(state.clips, results, state.media.duration);
  state.proposals = all
    ? supplement(state.proposals, results, state.visibleWords, speech)
    : results.length
      ? [
          ...results,
          ...state.proposals.filter(
            (e) =>
              (e.end <= from || e.start >= to) &&
              !results.some((o) => e.start < o.end && e.end > o.start),
          ),
        ].sort((a, b) => a.start - b.start)
      : state.proposals;
  autosave();
  $("history").textContent = request + "\n\n" + messages.join("\n");
  $("question").value = "";
  review();
  draw();
  if (!all && results.length) {
    state.inspected = -1;
    $("cutInspector").hidden = true;
    $("cleanup").scrollTop = 0;
  }
  tab(results.length || (all && state.proposals.length) ? "cleanup" : "chat");
  if (state.proposals.length || all) showResults();
  if (all && !results.length && state.proposals.length)
    feedback(
      "The assistant found no additional cuts. Review the local suggestions below.",
    );
  notice(results.length + " AI suggestions");
  if (failed)
    feedback(
      failed +
        " Kept the suggestions from the first " +
        messages.length +
        (messages.length === 1 ? " part." : " parts."),
      "error",
    );
}

on("send", () => ask($("question").value));
