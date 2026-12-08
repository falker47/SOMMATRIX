// Layout check: every screen and game state fits the first view (no vertical
// scroll, no interactive control below the bottom edge) at the four reference
// viewports. Zero dependencies: it drives a local Chrome/Chromium through the
// DevTools protocol with Node's built-in WebSocket (Node 22+).
// The test is skipped when no Chrome binary is found; set CHROME_PATH to point
// at one explicitly.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const VIEWPORTS = [
  [390, 664],   // phone, below the browser bars
  [768, 1024],  // tablet portrait
  [1280, 720],  // short laptop
  [1440, 900]   // desktop
];
const LANGUAGES = ["it", "en"];
const PAGE_URL = pathToFileURL(path.join(__dirname, "..", "index.html")).href;

function findChrome() {
  const candidates = [process.env.CHROME_PATH];
  if (process.platform === "win32") {
    for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  } else {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
      try {
        candidates.push(execFileSync("which", [name], { encoding: "utf8" }).trim());
      } catch { /* not installed */ }
    }
  }
  return candidates.find((p) => p && fs.existsSync(p));
}

class DevTools {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.waiters = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.waiters = this.waiters.filter((w) => {
          if (w.method !== msg.method || w.sessionId !== msg.sessionId) return true;
          w.resolve(msg.params);
          return false;
        });
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  once(method, sessionId) {
    return new Promise((resolve) => this.waiters.push({ method, sessionId, resolve }));
  }
}

async function launchChrome(binary) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sommatrix-layout-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank"
  ];
  if (process.env.CI && process.platform === "linux") args.unshift("--no-sandbox");
  const child = spawn(binary, args, { stdio: "ignore" });

  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(portFile) || fs.readFileSync(portFile, "utf8").split("\n").length < 2) {
    if (Date.now() > deadline) throw new Error("Chrome did not expose a DevTools port");
    await new Promise((r) => setTimeout(r, 100));
  }
  const [port, wsPath] = fs.readFileSync(portFile, "utf8").trim().split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  const close = () => {
    try { ws.close(); } catch { /* already closed */ }
    child.kill();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* Chrome may still hold files */ }
  };
  return { devtools: new DevTools(ws), close };
}

// Runs inside the page: walks every screen and state, measuring each one.
async function walkScreens(lang) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel) => document.querySelector(sel);
  const controls = "button, a[href], input, select, [role='button'], #game-table th, #game-table td";
  const results = [];

  const measure = async (state) => {
    await wait(120);
    window.scrollTo(0, 0);
    const bottom = window.innerHeight;
    const below = [...document.querySelectorAll(controls)]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && el.checkVisibility() && r.bottom > bottom + 1;
      })
      .map((el) => el.id || el.className || el.tagName);
    results.push({ state, overflow: document.documentElement.scrollHeight - bottom, below });
  };

  i18n.setLanguage(lang);
  await document.fonts.ready;
  await measure("menu");

  $("#show-tutorial").click();
  for (let step = 1; step <= 5; step++) {
    await measure(`tutorial step ${step}`);
    if (step < 5) $("#tut-next").click();
  }
  $("#back-to-menu-from-tutorial").click();

  for (const size of [4, 6, 8]) {
    $(`.level-card[data-size="${size}"]`).click();
    $("#start-game").click();
    await measure(`game ${size}x${size}`);
    $("#back-to-menu-from-game").click();
  }

  $("#samurai-toggle").click();
  $("#start-game").click();
  await measure("game 8x8 samurai");
  endGame(false);
  await wait(1300);
  await measure("defeat dialog");
  $("#defeat-menu-btn").click();
  await wait(400);
  $("#samurai-toggle").click();

  $('.level-card[data-size="6"]').click();
  $("#start-game").click();
  endGame(true);
  await wait(1100);
  await measure("victory dialog");

  return results;
}

const chrome = findChrome();

test("every screen fits the first view at 390x664, 768x1024, 1280x720 and 1440x900", {
  skip: chrome ? false : "Chrome/Chromium not found (set CHROME_PATH)",
  timeout: 180000
}, async () => {
  const { devtools, close } = await launchChrome(chrome);
  try {
    const { targetId } = await devtools.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await devtools.send("Target.attachToTarget", { targetId, flatten: true });
    await devtools.send("Page.enable", {}, sessionId);
    await devtools.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    }, sessionId);

    const failures = [];
    for (const [width, height] of VIEWPORTS) {
      for (const lang of LANGUAGES) {
        await devtools.send("Emulation.setDeviceMetricsOverride", {
          width, height, deviceScaleFactor: 1, mobile: false
        }, sessionId);
        const loaded = devtools.once("Page.loadEventFired", sessionId);
        await devtools.send("Page.navigate", { url: PAGE_URL }, sessionId);
        await loaded;

        const { result, exceptionDetails } = await devtools.send("Runtime.evaluate", {
          expression: `(${walkScreens.toString()})(${JSON.stringify(lang)})`,
          awaitPromise: true,
          returnByValue: true
        }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);

        for (const r of result.value) {
          if (r.overflow > 0 || r.below.length > 0) {
            failures.push(`${width}x${height} ${lang} ${r.state}: scrolls ${r.overflow}px` +
              (r.below.length ? `, below the edge: ${r.below.join(", ")}` : ""));
          }
        }
      }
    }
    assert.deepEqual(failures, [], "screens that need vertical scrolling");
  } finally {
    close();
  }
});
