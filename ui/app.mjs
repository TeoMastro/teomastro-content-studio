// Loads the interface and restores where the user left off.
import { checkLogin } from "./assistant.mjs";
import { $, notice } from "./dom.mjs";
import { openProject } from "./project.mjs";
import { assistants } from "./providers.mjs";
import { showProject, stage } from "./stages.mjs";
import { invoke } from "./tauri.mjs";
import { refresh } from "./timeline.mjs";
import "./cleanup.mjs";
import "./commands.mjs";
import "./cuts.mjs";
import "./export.mjs";
import "./player.mjs";

refresh();

const preferred = localStorage.getItem("assistant") ?? "codex";
$("provider").value = assistants[preferred] ? preferred : "codex";
$("provider").onchange();
if (preferred !== "offline") checkLogin(true);

invoke("job", { action: "projects", arg: null })
  .then((path) => ($("projectRoot").textContent = path))
  .catch(() => {});

showProject();
stage(localStorage.getItem("stage") === "edit" ? "edit" : "record");

invoke("job", { action: "startup", arg: null })
  .then((found) => found?.project && openProject(found))
  .catch((error) => notice(String(error), true));
