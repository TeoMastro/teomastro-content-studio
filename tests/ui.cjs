// Run with Playwright available and .test/sample.mp4 created by the media fixture.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.route("http://editor.test/**", (r) => {
      const file = new URL(r.request().url()).pathname.slice(1) || "index.html";
      if (file === "sample.mp4") {
        const bytes = require("node:fs").readFileSync(".test/sample.mp4");
        const range = r.request().headers().range;
        const start = Number(range?.match(/bytes=(\d+)/)?.[1] ?? 0);
        const headers = { "Accept-Ranges": "bytes" };
        if (range)
          headers["Content-Range"] =
            `bytes ${start}-${bytes.length - 1}/${bytes.length}`;
        return r.fulfill({
          status: range ? 206 : 200,
          headers,
          body: bytes.subarray(start),
          contentType: "video/mp4",
        });
      }
      return r.fulfill({
        path: "ui/" + file,
        contentType: file.endsWith("mjs") ? "text/javascript" : undefined,
      });
    });
    await p.addInitScript(() => {
      let saved;
      window.calls = [];
      window.__TAURI__ = {
        core: {
          convertFileSrc: (name) =>
            name.startsWith("preview-") ? "/logo.png?" + name : "/sample.mp4",
          invoke: async (_, { action, arg } = {}) => {
            if (action !== "recorder")
              window.calls.push({ action, arg: structuredClone(arg) });
            if (action === "projects") return "C:\\Videos\\studio";
            if (action === "newProject")
              return "C:\\Videos\\studio\\" + arg.name;
            if (action === "devices")
              return {
                gpu: true,
                hotkey: "Ctrl+Shift+F9",
                displays: [
                  { display: 0, width: 2560, height: 1440 },
                  { display: 1, width: 1920, height: 1080 },
                ],
                cameras: [
                  {
                    name: "Webcam",
                    id: "cam-1",
                    modes: [
                      {
                        width: 3840,
                        height: 2160,
                        fps: 30,
                        codec: true,
                        format: "mjpeg",
                      },
                      {
                        width: 1920,
                        height: 1080,
                        fps: 30,
                        codec: true,
                        format: "mjpeg",
                      },
                    ],
                  },
                ],
                mics: [
                  { name: "Mic A", id: "mic-a" },
                  { name: "Mic B", id: "mic-b" },
                ],
              };
            if (action === "record") {
              if (window.failRecord) throw "Camera busy";
              window.rolling = true;
              return true;
            }
            if (action === "recorder")
              return window.rolling
                ? {
                    recording: {
                      millis: 2000,
                      level: -12,
                      ended: !!window.hotkeyPressed,
                      error: "",
                    },
                  }
                : { mic: { level: -15, ended: false, error: "" } };
            if (action === "recordStop") {
              window.rolling = window.hotkeyPressed = false;
              return {
                warning: window.silent ? "The microphone was silent." : "",
                media: {
                  name: "take.mp4",
                  duration: 4800,
                  width: 2560,
                  height: 1440,
                  size: 9,
                },
              };
            }
            if (["preview", "saveProject", "showFolder"].includes(action))
              return true;
            if (_ === "cancel") {
              window.rejectWorker?.("Cancelled.");
              return;
            }
            if (action === "exportInfo")
              return {
                gpu: !window.noGPU,
                plans: [480, 1280, 1920, 2560, 3840].map((width) => ({
                  width,
                  height: (width * 9) / 16,
                  fps: 60,
                  kbps: 60000,
                  upscale: width > 480,
                })),
              };
            if (action === "export") {
              window.exported = arg;
              return "render.mp4";
            }
            if (action === "progress") return 42;
            if (action === "wave" && window.holdWave)
              await new Promise((resolve) => (window.releaseWave = resolve));
            if (action === "speech" && window.holdSpeech)
              await new Promise((resolve, reject) => {
                window.releaseWorker = resolve;
                window.rejectWorker = reject;
              });
            if (action === "speech" && window.noAudio) return [];
            if (action === "speech" && window.cleanSpeech)
              return [{ text: "Welcome", a: 0, b: 500 }];
            if (action === "ask" && window.holdAI)
              await new Promise((resolve) => (window.releaseAI = resolve));
            if (["import", "append"].includes(action) && arg?.duration) {
              delete arg.folder;
              return arg;
            }
            if (action === "import" || action === "append")
              return {
                name: "Sample.mp4",
                duration: 4800,
                width: 480,
                height: 270,
                size: 123,
              };
            if (action === "gaps") return { spans: [[0, 4800]], vowels: [] };
            if (action === "wave")
              return Array.from(
                { length: 96 },
                (_, i) => 20000 * Math.sin(i) ** 2,
              );
            if (action === "speech")
              return "Um today we talk today we talk"
                .split(" ")
                .map((text, i) => ({ text, a: 500 * i, b: 500 * i + 500 }));
            if (action === "save") {
              saved = structuredClone(arg);
              return true;
            }
            if (action === "prompt") return "PROMPT " + arg.context.request;
            if (action === "reply") {
              if (!arg.reply.includes("{")) throw "No usable JSON";
              return JSON.parse(arg.reply);
            }
            if (action === "captions") {
              window.savedCaptions = arg.text;
              return true;
            }
            if (action === "open")
              return {
                project: window.testProject ?? saved,
                folder: window.testFolder ?? null,
              };
            if (action === "status")
              return localStorage.getItem("mockLogin") || "Ready";
            if (action === "ask")
              return {
                message: "Suggested",
                edits: [{ start: 500, end: 650, reason: "Remove restart" }],
              };
          },
        },
      };
    });
    await p.goto("http://editor.test/");
    const click = (id) => p.click("#" + id, { timeout: 3500 });
    const goto = (name) =>
      p.click(`#rail [data-stage=${name}]`, { timeout: 3500 });
    const last = (action) =>
      p.evaluate(
        (a) => window.calls.findLast((c) => c.action === a)?.arg,
        action,
      );
    // Recording starts with a project. No device is touched before that.
    assert.equal(await p.isVisible("#recordView"), true);
    assert.equal(await p.isDisabled("#record"), true);
    assert.equal(await last("devices"), undefined);
    assert.match(await p.innerText("#projectRoot"), /studio/);
    await p.fill("#projectName", "My video");
    await click("createProject");
    await p.waitForFunction(
      () => !document.querySelector("#record").disabled,
      null,
      { timeout: 3500 },
    );
    assert.equal(await p.innerText("#projectTitle"), "My video");
    let sent = await last("preview");
    assert.equal(sent.screen.width, 2560);
    assert.equal(sent.camera, null);
    assert.equal(sent.mic.device, "mic-a");
    await p.check("#cameraOn");
    assert.equal(await p.inputValue("#cameraMode"), "1920x1080@30");
    await p.selectOption("#micSource", "mic-b");
    await p.selectOption("#screenQuality", "14");
    await p.selectOption("#cameraQuality", "23");
    // In its default corner the camera grows from the opposite corner.
    const sized = () => p.locator("#cameraBox").boundingBox();
    const before = await sized();
    await p.mouse.move(before.x + 5, before.y + 5);
    await p.mouse.down();
    await p.mouse.move(before.x - 95, before.y - 50, { steps: 3 });
    await p.mouse.up();
    const after = await sized();
    assert.ok(after.width > before.width + 80);
    assert.ok(Math.abs(after.x + after.width - before.x - before.width) < 2);
    await p.locator("#cameraSize").fill("30");
    assert.equal(await p.innerText("#cameraSizeText"), "30%");
    // Drag the camera to the top left. It stops at the edge of the canvas.
    const cam = await p.locator("#cameraBox").boundingBox();
    await p.mouse.move(cam.x + 20, cam.y + 20);
    await p.mouse.down();
    await p.mouse.move(cam.x - 2000, cam.y - 2000);
    await p.mouse.up();
    // A failed start returns to the setup.
    await p.evaluate(() => (window.failRecord = true));
    await click("record");
    await p.getByText("Camera busy").first().waitFor({ timeout: 2000 });
    assert.match(await p.innerText("#record"), /Record/);
    await p.evaluate(() => (window.failRecord = false));
    await p.locator("#screenShot.ready").waitFor({ timeout: 2000 });
    await p.screenshot({ path: ".test/record.png" });
    await click("record");
    await p
      .getByText("Stop", { exact: false })
      .first()
      .waitFor({ timeout: 2000 });
    sent = await last("record");
    assert.equal(sent.folder, "C:\\Videos\\studio\\My video");
    assert.deepEqual([sent.setup.camera.x, sent.setup.camera.y], [0, 0]);
    assert.deepEqual(
      [
        sent.setup.screen.quality,
        sent.setup.camera.quality,
        sent.setup.mic.device,
        sent.setup.mic.noise,
        sent.setup.camera.w,
      ],
      [14, 23, "mic-b", 2, 0.3],
    );
    await p.waitForFunction(
      () => document.querySelector("#elapsed").textContent === "00:00:02",
    );
    assert.equal(await p.isDisabled("#rail [data-stage=edit]"), true);
    await click("record");
    // The take opens in the editor and the edit is saved in the folder.
    await p.waitForFunction(
      () =>
        /1 clips.*04.800/.test(document.querySelector("#summary").textContent),
      null,
      { timeout: 3500 },
    );
    assert.equal(await p.isVisible("main"), true);
    await p.waitForFunction(() =>
      window.calls.some((c) => c.action === "saveProject"),
    );
    sent = await last("saveProject");
    assert.equal(sent.project.media.name, "take.mp4");
    assert.equal(sent.project.media.folder, undefined);
    assert.equal(
      await p.evaluate(() => localStorage.getItem("autosave")),
      null,
    );
    // A second take, stopped with the hotkey, joins the end.
    await p.waitForFunction(() => !document.querySelector("#export").disabled);
    await goto("record");
    await click("record");
    await p.waitForFunction(() =>
      document.querySelector("#record").textContent.includes("Stop"),
    );
    await p.evaluate(() => {
      window.silent = true;
      window.hotkeyPressed = true;
    });
    await p.waitForFunction(
      () =>
        /2 clips.*09.600/.test(document.querySelector("#summary").textContent),
      null,
      { timeout: 3500 },
    );
    await p
      .getByText("The microphone was silent.")
      .first()
      .waitFor({ timeout: 2000 });
    await click("export");
    assert.match(await p.innerText("#startExport"), /project folder/);
    await click("startExport");
    assert.equal((await last("export")).folder, "C:\\Videos\\studio\\My video");
    // Leaving the Record view releases the camera and microphone.
    assert.deepEqual(await last("preview"), {});
    await p.evaluate(() => {
      const stage = localStorage.getItem("stage");
      localStorage.clear();
      localStorage.setItem("stage", stage);
    });
    await p.reload();
    assert.equal(await p.isVisible("main"), true);
    await p.waitForFunction(() =>
      document.querySelector("#connect").textContent.includes("Codex"),
    );
    assert.equal(await p.locator("#settings").isVisible(), false);
    await click("connect");
    await click("offline");
    await p.reload();
    assert.match(await p.innerText("#connect"), /Connect AI/);
    // A saved Claude plan choice reconnects as the plan, not as paid API use.
    await p.evaluate(() => localStorage.setItem("assistant", "claude"));
    await p.reload();
    await p
      .getByText("Connected to Claude", { exact: true })
      .waitFor({ timeout: 2000 });
    assert.match(await p.innerText("#method"), /Claude plan limits/);
    await click("connect");
    assert.equal(await p.inputValue("#provider"), "claude");
    await p.selectOption("#provider", "claude-api");
    assert.match(await p.innerText("#billing"), /Pay per use/);
    await click("check");
    assert.match(await p.innerText("#connect"), /Claude API/);
    assert.match(await p.innerText("#method"), /bills your API account/);
    await click("connect");
    await p.selectOption("#provider", "codex");
    await click("check");
    assert.match(await p.innerText("#method"), /ChatGPT plan limits/);
    await click("connect");
    await click("offline");
    await click("choose");
    await click("export");
    assert.equal(await p.inputValue("#encoder"), "gpu");
    await p.selectOption("#exportPreset", "youtube");
    assert.equal(await p.inputValue("#resolution"), "1080");
    assert.equal(await p.inputValue("#targetRate"), "16");
    await p.selectOption("#exportPreset", "quality");
    assert.equal(await p.inputValue("#maxRate"), "72");
    await p.selectOption("#exportPreset", "compact");
    await p.selectOption("#resolution", "2160");
    assert.equal(Number(await p.inputValue("#targetRate")), 30);
    await p.fill("#maxRate", "25");
    assert.ok(await p.isDisabled("#startExport"));
    await p.fill("#targetRate", "20");
    assert.match(await p.innerText("#outputSpec"), /3840 × 2160/);
    await click("startExport");
    assert.equal(await p.evaluate(() => window.exported.resolution), 2160);
    assert.equal(await p.evaluate(() => window.exported.level), true);
    assert.deepEqual(await p.evaluate(() => window.exported.rates), {
      target: 20000,
      maximum: 25000,
      audio: 192,
    });
    await p.evaluate(() => (window.noGPU = true));
    await click("export");
    assert.equal(await p.inputValue("#encoder"), "cpu");
    assert.equal(await p.inputValue("#targetRate"), "20");
    assert.equal(await p.inputValue("#resolution"), "2160");
    await click("closeExport");
    await p.selectOption("#pad", "0");
    await click("analyze");
    assert.equal(await p.locator(".card").count(), 2);
    await click("play");
    await p.waitForFunction(
      () => document.querySelector("#video").currentTime > 0.2,
      null,
      { timeout: 3500 },
    );
    await click("play");
    await p.screenshot({ path: ".test/editor.png" });
    await p.getByText("Apply all (2)").click();
    assert.match(await p.innerText("#summary"), /02.800/);
    await click("play");
    await p.waitForFunction(
      () => document.querySelector("#video").currentTime > 2.15,
      null,
      { timeout: 3500 },
    );
    await click("play");
    await click("undo");
    await click("redo");
    await click("save");
    await click("undo");
    await click("open");
    await p.waitForFunction(
      () => document.querySelector("#summary").textContent.includes("02.800"),
      null,
      { timeout: 3000 },
    );
    await click("connect");
    await click("check");
    await p.click("[data-tab=chat]");
    await p.fill("#question", "Missed a phrase");
    await click("send");
    assert.equal(await p.locator(".card").count(), 1);
    // Copy and paste mode: a bad reply can be corrected, and cancel is safe.
    await click("connect");
    await p.selectOption("#provider", "manual");
    assert.equal(await p.isVisible("#loginRow"), false);
    await click("check");
    await p.click("[data-tab=chat]");
    await p.fill("#question", "By hand");
    await click("send");
    await p.fill("#reply", "sorry");
    await click("useReply");
    await p.getByText("No usable JSON").first().waitFor({ timeout: 2000 });
    await p.fill(
      "#reply",
      '{"message":"By hand","edits":[{"start":500,"end":700,"reason":"Manual cut"}]}',
    );
    await click("useReply");
    await p.getByText("Manual cut").first().waitFor({ timeout: 2000 });
    assert.equal(await p.isVisible("#handoff"), false);
    await p.click("[data-tab=chat]");
    await p.fill("#question", "Again");
    await click("send");
    await p.locator("#handoff").waitFor({ timeout: 2000 });
    await p.keyboard.press("Escape");
    await p.getByText("Cancelled.").first().waitFor({ timeout: 2000 });
    assert.equal(await p.isDisabled("#send"), false);
    await click("connect");
    await p.selectOption("#provider", "codex");
    await click("check");
    await p.evaluate(() => {
      window.holdAI = true;
    });
    await p.click("[data-tab=chat]");
    await p.fill("#question", "Check the timing");
    await click("send");
    await click("undo");
    await p.evaluate(() => window.releaseAI());
    await p
      .getByText(/Timeline changed/)
      .first()
      .waitFor({ timeout: 2000 });
    assert.equal(await p.locator(".card").count(), 0);
    await p.evaluate(() =>
      localStorage.setItem("mockLogin", "Subscription login not verified"),
    );
    await p.reload();
    assert.match(await p.innerText("#method"), /not verified/);
    await p.evaluate(() => {
      window.holdWave = true;
      window.holdSpeech = true;
    });
    await click("choose");
    await click("analyze");
    assert.match(await p.innerText("#step"), /queued/);
    await p.evaluate(() => window.releaseWave());
    await p.waitForFunction(
      () => document.querySelector("#meter").value === 42,
      null,
      { timeout: 3500 },
    );
    assert.equal(await p.isDisabled("#analyze"), true);
    await click("stop");
    await p.waitForFunction(
      () => document.querySelector("#step").textContent.includes("Cancelled"),
      null,
      { timeout: 2000 },
    );
    await p.evaluate(() => {
      window.holdSpeech = false;
      window.holdWave = false;
      window.noAudio = true;
    });
    await click("analyze");
    assert.match(await p.innerText("#step"), /No speech/);
    await p.evaluate(() => {
      window.noAudio = false;
      window.cleanSpeech = true;
    });
    await click("analyze");
    assert.match(await p.innerText("#step"), /No matching cuts/);
    await click("showTranscript");
    assert.match(await p.innerText("#words"), /Welcome/);
    await click("captions");
    assert.equal(
      await p.evaluate(() => window.savedCaptions),
      "0:00:00.000,0:00:00.500\r\nWelcome\r\n",
    );
    assert.match(await p.innerText("#notice"), /Captions saved/);
    await click("append");
    assert.match(await p.innerText("#summary"), /2 clips.*09.600/);
    await click("undo");
    assert.match(await p.innerText("#summary"), /1 clips.*04.800/);
    await click("redo");
    await click("save");
    await click("open");
    await p.waitForFunction(
      () => document.querySelector("#time").textContent === "00:00.000",
    );
    assert.match(await p.innerText("#summary"), /2 clips.*09.600/);
    await click("next");
    await click("play");
    await p.waitForFunction(
      () => document.querySelector("#time").textContent > "00:05.100",
      null,
      { timeout: 3500 },
    );
    await click("play");
    await p.evaluate(() => {
      window.testProject = {
        version: 1,
        media: { name: "Sample.mp4", size: 123, duration: 4800 },
        clips: [
          [0, 500],
          [1300, 1800],
          [3100, 3800],
        ],
        words: [],
        undo: [],
        redo: [],
      };
    });
    await click("open");
    await p.waitForFunction(() =>
      document.querySelector("#summary").textContent.includes("01.700"),
    );
    await p.waitForFunction(
      () =>
        document.querySelector("video[hidden]").readyState >= 2 &&
        !document.querySelector("video[hidden]").seeking,
    );
    await p.keyboard.press("Space");
    await p.waitForFunction(
      () => document.querySelector("#time").textContent > "00:01.100",
      null,
      { timeout: 3000 },
    );
    assert.ok(
      await p.evaluate(
        () => document.querySelector("#video").currentTime >= 3.1,
      ),
    );
    await p.keyboard.press("Space");
    const file = "dist/Greek-review.teomastro";
    if (require("node:fs").existsSync(file)) {
      const review = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
      await p.evaluate((project) => {
        window.testProject = project;
      }, review);
      await click("open");
      await p.waitForFunction(
        () =>
          document.querySelectorAll(".card").length ===
          window.testProject.proposals.length,
        null,
        { timeout: 5000 },
      );
      assert.equal(await p.inputValue("#language"), "el");
      await p.getByText("Apply all (" + review.proposals.length + ")").click();
      assert.match(
        await p.locator("#words button").first().innerText(),
        /καλησπέρα/i,
      );
      assert.match(await p.innerText("#summary"), /21:30.830/);
    }
    assert.deepEqual(errors, []);
    console.log("UI workflow passed");
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
