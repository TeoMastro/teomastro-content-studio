setTimeout(async () => {
  const el = (id) => document.getElementById(id);
  el("offline").click();
  el("choose").click();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(2400);
  const v = el("video");
  el("play").click();
  await wait(800);
  el("play").click();
  await wait(200);
  await window.__TAURI__.core.invoke("job", {
    action: "report",
    arg: {
      src: v.src,
      ready: v.readyState,
      time: v.currentTime,
      error: v.error?.message || null,
      status: el("notice").textContent,
      summary: el("summary").textContent,
    },
  });
}, 500);
