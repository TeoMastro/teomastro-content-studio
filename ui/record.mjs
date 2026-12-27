// The Record view: choose sources, arrange the camera on the canvas, record.
const $ = (id) => document.getElementById(id);
const qualities = [
  [28, "Smaller file"],
  [23, "Balanced"],
  [18, "High"],
  [14, "Near lossless"],
];
const defaults = {
  screen: { on: true, display: 0, fps: 60, output: 0, quality: 18 },
  camera: {
    on: false,
    id: "",
    mode: "",
    quality: 18,
    mirror: false,
    lag: 90,
    x: 0.76,
    y: 0.7,
    w: 0.22,
  },
  mic: { on: true, id: "", gain: 0, noise: 2, bitrate: 192, delay: 0 },
  hide: true,
};
const limit = (n, low, high) => Math.min(high, Math.max(low, n));

function restore(text) {
  let saved = {};
  try {
    saved = JSON.parse(text) ?? {};
  } catch {
    /* Start from the defaults. */
  }
  return {
    screen: { ...defaults.screen, ...saved.screen },
    camera: { ...defaults.camera, ...saved.camera },
    mic: { ...defaults.mic, ...saved.mic },
    hide: saved.hide ?? defaults.hide,
  };
}
export const modeKey = (m) => m.width + "x" + m.height + "@" + m.fps;
/** Combine the saved choices with the connected devices. */
export function buildSetup(choice, devices) {
  const display =
    devices.displays.find((d) => d.display === choice.screen.display) ??
    devices.displays[0];
  const camera =
    devices.cameras.find((c) => c.id === choice.camera.id) ??
    devices.cameras[0];
  const mode =
    camera?.modes.find((m) => modeKey(m) === choice.camera.mode) ??
    camera?.modes.find((m) => m.height === 1080 && m.width > m.height) ??
    camera?.modes[0];
  const mic =
    devices.mics.find((m) => m.id === choice.mic.id) ?? devices.mics[0];
  const { fps, quality } = choice.screen;
  // Recording larger than the display only costs speed. Export can upscale.
  const output =
    display && choice.screen.output < display.height ? choice.screen.output : 0;
  return {
    screen:
      choice.screen.on && display ? { ...display, fps, output, quality } : null,
    camera:
      choice.camera.on && camera
        ? {
            device: camera.id,
            mode,
            quality: choice.camera.quality,
            mirror: choice.camera.mirror,
            lag: choice.camera.lag,
            x: choice.camera.x,
            y: choice.camera.y,
            w: choice.camera.w,
          }
        : null,
    mic:
      choice.mic.on && mic
        ? {
            device: mic.id,
            gain: choice.mic.gain,
            noise: choice.mic.noise,
            bitrate: choice.mic.bitrate,
            delay: choice.mic.delay,
          }
        : null,
  };
}
/** Keep the camera inside the canvas. Heights follow from both shapes. */
export function place(box, canvasRatio, cameraRatio) {
  const tall = canvasRatio / cameraRatio;
  const w = limit(box.w, 0.08, Math.min(1, 1 / tall));
  return {
    w,
    x: limit(box.x, 0, 1 - w),
    y: limit(box.y, 0, Math.max(0, 1 - w * tall)),
  };
}
/** Resize from a corner. ax and ay pick the side that stays put: 0 is left
 * or top, 1 is right or bottom. */
export function resize(box, w, ax, ay, canvasRatio, cameraRatio) {
  const tall = canvasRatio / cameraRatio,
    x = box.x + ax * box.w,
    y = box.y + ay * box.w * tall;
  const room = Math.min(ax ? x : 1 - x, (ay ? y : 1 - y) / tall);
  const next = limit(w, 0.08, Math.max(0.08, room));
  return { w: next, x: x - ax * next, y: y - ay * next * tall };
}
export function stamp(date = new Date()) {
  const two = (n) => String(n).padStart(2, "0");
  return (
    [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join(
      "-",
    ) +
    " " +
    [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join("-")
  );
}

export function createRecorder({
  invoke,
  convertFileSrc,
  notice,
  onTake,
  onState,
}) {
  const call = (action, arg = null) => invoke("job", { action, arg });
  const choice = restore(localStorage.getItem("recorder"));
  let devices = null,
    looking = null,
    visible = false,
    folder = null,
    phase = "idle", // idle, starting, recording, stopping
    hotkey = "",
    shot = 0,
    applying = null,
    again = false;
  const setup = () => buildSetup(choice, devices);
  const live = () => visible && !!folder && !!devices && !document.hidden;
  const save = () => localStorage.setItem("recorder", JSON.stringify(choice));

  // One preview request at a time. The last change wins.
  function apply() {
    again = true;
    applying ??= (async () => {
      try {
        while (again) {
          again = false;
          if (phase !== "idle") break;
          await call("preview", live() ? setup() : {});
        }
      } catch (error) {
        notice(String(error), true);
      } finally {
        applying = null;
      }
    })();
    return applying;
  }
  function options(select, list, value) {
    select.replaceChildren(
      ...list.map(([key, text]) => new Option(text, String(key))),
    );
    select.value = String(value);
    if (select.selectedIndex < 0 && list.length) select.selectedIndex = 0;
  }
  function render() {
    const ready = !!devices,
      busy = phase !== "idle";
    for (const name of ["screen", "camera", "mic"]) {
      const list =
        devices?.[{ screen: "displays", camera: "cameras", mic: "mics" }[name]];
      $(name + "On").checked = choice[name].on;
      $(name + "On").disabled = busy || !ready || !list.length;
      $(name + "Fields").hidden = !choice[name].on || !list?.length;
      $(name + "Fields").disabled = busy;
      if (ready && !list.length) $(name + "Error").textContent = "None found";
    }
    $("hideApp").checked = choice.hide;
    $("hideApp").disabled = $("refreshDevices").disabled = busy;
    $("newProject").disabled = $("changeRoot").disabled = busy;
    $("record").disabled =
      !folder ||
      !ready ||
      phase === "starting" ||
      phase === "stopping" ||
      (!setup().screen && !setup().camera);
    $("record").classList.toggle("on", phase === "recording");
    $("record").textContent = {
      idle: "● Record",
      starting: "Starting…",
      recording: "■ Stop",
      stopping: "Saving…",
    }[phase];
    if (!ready) return;
    const s = setup();
    options(
      $("screenSource"),
      devices.displays.map((d) => [
        d.display,
        "Display " + (d.display + 1) + " · " + d.width + " × " + d.height,
      ]),
      choice.screen.display,
    );
    const shown = devices.displays[$("screenSource").selectedIndex] ?? {
      height: 0,
    };
    options(
      $("screenOutput"),
      [
        [0, "Same as display"],
        ...[1440, 1080, 720]
          .filter((h) => h < shown.height)
          .map((h) => [h, h + "p"]),
      ],
      s.screen?.output ?? choice.screen.output,
    );
    options(
      $("screenFps"),
      [60, 50, 30, 25, 24].map((n) => [n, n + " fps"]),
      choice.screen.fps,
    );
    options($("screenQuality"), qualities, choice.screen.quality);
    options(
      $("cameraSource"),
      devices.cameras.map((c) => [c.id, c.name]),
      choice.camera.id,
    );
    const camera = devices.cameras[$("cameraSource").selectedIndex];
    options(
      $("cameraMode"),
      (camera?.modes ?? []).map((m) => [
        modeKey(m),
        m.width + " × " + m.height + " · " + m.fps + " fps",
      ]),
      s.camera ? modeKey(s.camera.mode) : choice.camera.mode,
    );
    options($("cameraQuality"), qualities, choice.camera.quality);
    $("cameraMirror").checked = choice.camera.mirror;
    $("cameraLag").value = choice.camera.lag;
    options(
      $("micSource"),
      devices.mics.map((m) => [m.id, m.name]),
      choice.mic.id,
    );
    options(
      $("micBitrate"),
      [128, 192, 256, 320].map((n) => [n, n + " kbps"]),
      choice.mic.bitrate,
    );
    $("micGain").value = choice.mic.gain;
    $("micGainText").textContent =
      (choice.mic.gain > 0 ? "+" : "") + choice.mic.gain + " dB";
    $("micDelay").value = choice.mic.delay;
    options(
      $("micNoise"),
      [
        [0, "Off"],
        [1, "Light"],
        [2, "Strong"],
      ],
      choice.mic.noise,
    );
    layout();
  }
  const ratios = () => {
    const { screen, camera } = setup();
    const c = camera ? camera.mode.width / camera.mode.height : 16 / 9;
    return [screen ? screen.width / screen.height : c, c];
  };
  function layout() {
    if (!devices) return;
    const { screen, camera } = setup(),
      [canvas, cam] = ratios();
    $("canvas").style.setProperty("--ratio", canvas);
    const box = $("cameraBox"),
      alone = !screen && !!camera;
    // While recording, the picture already contains the camera.
    box.hidden = !camera || phase === "recording" || phase === "stopping";
    $("canvas").classList.toggle("alone", alone);
    const at = alone ? { x: 0, y: 0, w: 1 } : place(choice.camera, canvas, cam);
    box.style.left = at.x * 100 + "%";
    box.style.top = at.y * 100 + "%";
    box.style.width = at.w * 100 + "%";
    $("cameraSize").value = Math.round(at.w * 100);
    $("cameraSizeText").textContent = Math.round(at.w * 100) + "%";
    $("cameraSize").disabled = alone;
    box.style.aspectRatio = cam;
    $("cameraShot").style.transform = choice.camera.mirror ? "scaleX(-1)" : "";
    const out = screen
      ? [screen.width, screen.height].map((n) =>
          screen.output
            ? Math.round((n * screen.output) / screen.height / 2) * 2
            : n,
        )
      : camera && [camera.mode.width, camera.mode.height];
    $("canvasInfo").textContent = out
      ? "Canvas " +
        (screen ? screen.width + " × " + screen.height : out.join(" × ")) +
        "  ·  Records " +
        out.join(" × ") +
        " at " +
        (screen?.fps ?? camera.mode.fps) +
        " fps"
      : "";
    $("canvasNote").textContent = !folder
      ? "Create a project to see your sources"
      : out
        ? ""
        : "Add a screen or a camera";
  }
  function move(next) {
    Object.assign(
      choice.camera,
      place({ ...choice.camera, ...next }, ...ratios()),
    );
    layout();
  }
  // Grow away from the nearest edges, so a camera in a corner stays there.
  function size(w) {
    const at = place(choice.camera, ...ratios()),
      tall = ratios()[0] / ratios()[1];
    const ax = at.x + at.w / 2 > 0.5 ? 1 : 0,
      ay = at.y + (at.w * tall) / 2 > 0.5 ? 1 : 0;
    move({
      w,
      x: at.x + ax * (at.w - w),
      y: at.y + ay * (at.w - w) * tall,
    });
  }
  // Drag the camera to move it, or any corner to resize it.
  const box = $("cameraBox");
  let drag = null;
  box.onpointerdown = (e) => {
    if (phase !== "idle" || !setup().screen) return;
    box.setPointerCapture(e.pointerId);
    drag = {
      corner: e.target.dataset.fixed?.split(",").map(Number),
      px: e.clientX,
      py: e.clientY,
      ...place(choice.camera, ...ratios()),
    };
  };
  box.onpointermove = (e) => {
    if (!drag) return;
    const area = $("canvas").getBoundingClientRect(),
      dx = (e.clientX - drag.px) / area.width,
      dy = (e.clientY - drag.py) / area.height;
    if (drag.corner) {
      const [canvas, cam] = ratios(),
        [ax, ay] = drag.corner;
      const wide = ax ? -dx : dx,
        high = ((ay ? -dy : dy) * cam) / canvas;
      const grow = Math.abs(wide) > Math.abs(high) ? wide : high;
      move(resize(drag, drag.w + grow, ax, ay, canvas, cam));
    } else move({ x: drag.x + dx, y: drag.y + dy });
  };
  box.onlostpointercapture = () => {
    drag = null;
    save();
  };
  box.onkeydown = (e) => {
    const step = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[e.key];
    if (!step || phase !== "idle") return;
    e.preventDefault();
    if (e.shiftKey) size(choice.camera.w + (step[0] || -step[1]) * 0.01);
    else
      move({
        x: choice.camera.x + step[0] * 0.01,
        y: choice.camera.y + step[1] * 0.01,
      });
    save();
  };
  $("cameraSize").oninput = () => size($("cameraSize").value / 100);
  $("cameraSize").onchange = save;
  function bind(id, event, fn) {
    $(id)["on" + event] = () => {
      fn($(id));
      save();
      render();
      apply();
    };
  }
  for (const name of ["screen", "camera", "mic"])
    bind(name + "On", "change", (el) => {
      choice[name].on = el.checked;
      $(name + "Error").textContent = "";
    });
  bind(
    "screenSource",
    "change",
    (el) => (choice.screen.display = Number(el.value)),
  );
  bind(
    "screenOutput",
    "change",
    (el) => (choice.screen.output = Number(el.value)),
  );
  bind("screenFps", "change", (el) => (choice.screen.fps = Number(el.value)));
  bind(
    "screenQuality",
    "change",
    (el) => (choice.screen.quality = Number(el.value)),
  );
  bind("cameraSource", "change", (el) => {
    choice.camera.id = el.value;
    choice.camera.mode = "";
  });
  bind("cameraMode", "change", (el) => (choice.camera.mode = el.value));
  bind(
    "cameraQuality",
    "change",
    (el) => (choice.camera.quality = Number(el.value)),
  );
  bind("cameraMirror", "change", (el) => (choice.camera.mirror = el.checked));
  bind(
    "cameraLag",
    "change",
    (el) =>
      (choice.camera.lag = limit(Math.round(el.valueAsNumber) || 0, 0, 1000)),
  );
  bind("micSource", "change", (el) => (choice.mic.id = el.value));
  bind("micBitrate", "change", (el) => (choice.mic.bitrate = Number(el.value)));
  bind("micNoise", "change", (el) => (choice.mic.noise = Number(el.value)));
  bind("micGain", "change", (el) => (choice.mic.gain = Number(el.value)));
  bind(
    "micDelay",
    "change",
    (el) =>
      (choice.mic.delay = limit(
        Math.round(el.valueAsNumber) || 0,
        -1000,
        1000,
      )),
  );
  bind("hideApp", "change", (el) => (choice.hide = el.checked));
  $("micGain").oninput = () =>
    ($("micGainText").textContent = $("micGain").value + " dB");

  async function look() {
    looking ??= (async () => {
      $("devicesNote").textContent =
        "Looking for screens, cameras and microphones…";
      try {
        devices = await call("devices");
        hotkey = devices.hotkey;
        $("devicesNote").textContent = devices.gpu
          ? "Encoding on your NVIDIA GPU."
          : "Encoding on the CPU. Lower the frame rate if recordings stutter.";
        $("hideText").textContent =
          "Hide this app while recording. Stop with " + hotkey + ".";
        for (const name of ["screen", "camera", "mic"])
          $(name + "Error").textContent = "";
      } catch (error) {
        $("devicesNote").textContent = String(error);
      } finally {
        looking = null;
      }
      render();
      await apply();
    })();
    return looking;
  }
  $("refreshDevices").onclick = look;

  // Each picture asks for the next one once it has loaded.
  function watch(img, name, wanted) {
    const next = () => {
      if (wanted())
        img.src = convertFileSrc("preview-" + name() + "-" + ++shot, "media");
      else {
        img.removeAttribute("src");
        img.classList.remove("ready");
        setTimeout(next, 250);
      }
    };
    img.onload = () => {
      img.classList.add("ready");
      setTimeout(next, 10);
    };
    img.onerror = () => setTimeout(next, 200);
    next();
  }
  const rolling = () => phase === "recording" || phase === "stopping";
  watch(
    $("screenShot"),
    () => (rolling() ? "recording" : "screen"),
    () =>
      rolling() ? visible && !document.hidden : live() && choice.screen.on,
  );
  watch(
    $("cameraShot"),
    () => "camera",
    () => live() && choice.camera.on && !rolling(),
  );

  function meter(db) {
    const bar = $("micLevel");
    bar.style.width = limit(((db + 60) / 60) * 100, 0, 100) + "%";
    bar.className = db > -9 ? "hot" : db > -20 ? "good" : "";
  }
  const clock = (ms) => new Date(ms).toISOString().slice(11, 19);
  let polling = false;
  async function poll() {
    if (polling || (phase === "idle" && !live())) return;
    if (phase === "stopping") return;
    polling = true;
    try {
      const state = await call("recorder");
      if (state.recording) {
        const { millis, level, ended } = state.recording;
        meter(level);
        if (millis > 0 && phase === "starting") {
          phase = "recording";
          render();
        }
        $("elapsed").textContent = clock(millis);
        // The hotkey, or a device failure, can end it without the button.
        if (ended && (phase === "recording" || phase === "starting"))
          await stop();
      } else {
        meter(state.mic?.level ?? -120);
        for (const name of ["screen", "camera", "mic"])
          $(name + "Error").textContent = state[name]?.ended
            ? "Not available. Another app may be using it. " + state[name].error
            : devices && !$(name + "On").disabled
              ? ""
              : $(name + "Error").textContent;
      }
    } catch {
      /* The next poll tries again. */
    } finally {
      polling = false;
    }
  }
  setInterval(poll, 120);

  async function start() {
    phase = "starting";
    onState(true);
    $("elapsed").textContent = clock(0);
    render();
    try {
      if (applying) await applying;
      await call("record", {
        folder,
        name: stamp(),
        hide: choice.hide,
        setup: setup(),
      });
      notice("Recording. Stop with " + hotkey);
    } catch (error) {
      phase = "idle";
      onState(false);
      render();
      apply();
      throw error;
    }
  }
  async function stop() {
    if (phase === "stopping" || phase === "idle") return;
    phase = "stopping";
    render();
    let take = null,
      failure = null;
    try {
      take = await call("recordStop");
    } catch (error) {
      failure = error;
    }
    phase = "idle";
    onState(false);
    meter(-120);
    render();
    if (failure) {
      apply();
      notice(String(failure), true);
    } else await onTake(take);
  }
  $("record").onclick = () =>
    (phase === "idle" ? start() : stop()).catch((e) => notice(String(e), true));
  document.addEventListener("visibilitychange", apply);
  render();
  return {
    show(on) {
      visible = on;
      if (on && folder && !devices) look();
      else apply();
      layout();
    },
    project(path) {
      folder = path;
      render();
      layout();
      if (visible && folder && !devices) look();
      else apply();
    },
    get busy() {
      return phase !== "idle";
    },
  };
}
