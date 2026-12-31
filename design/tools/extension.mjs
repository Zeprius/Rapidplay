// Rapidplay real-extension smoke test + timing harness.
//
// Loads the unpacked extension into the installed Chrome (isolated temp profile,
// headless by default) through CDP Extensions.loadUnpacked, serves a synthetic
// local media page, and drives the real overlay: speed, presets, hotkeys,
// scope, settings, storage, reopen, reload, and (when present) the #ps-design
// radiogroup, including design switches, Shuttle waveform glide and Paper
// preset underline with normal and reduced motion. Then it times panel open
// and design switching.
//
// Interaction rules: designs are chosen by clicking the real
// #ps-design [data-choice] buttons (or arrow / Home / End keys on them); range
// inputs are driven with real mouse drags and key presses. Clicks are
// hit-tested first, so a control covered by another element fails loudly.
//
//   node extension.mjs                      # test ../../extension (working tree)
//   node extension.mjs --ref HEAD           # test a git ref (git archive → temp dir)
//   node extension.mjs --expect-design      # missing #ps-design is a failure
//   node extension.mjs --runs 30 --json out.json --baseline base.json
//
// Flags:
//   --ext <dir>          extension folder to load (default: repo extension/)
//   --ref <git-ref>      test a committed tree instead (archived, never checked out)
//   --expect-design      fail when #ps-design is missing (use after integration)
//   --runs <n>           warm open samples (default 20); cold = ceil(n/4), switch rounds = ceil(n/4)
//   --designs <a,b>      per-design smoke checks only for these designs (global checks still run)
//   --skip-timing        smoke tests only
//   --skip-smoke         timing only
//   --regressions        also run playback, storage, navigation and lifecycle checks
//   --shard <i/n>        run only every nth regression, to split the suite across processes
//   --json <file>        write the full result as JSON
//   --baseline <file>    compare timing medians with an earlier --json result
//   --headful            show the browser window
//   --keep               keep the temp profile / archive for inspection
//   --chrome <exe>       Chrome binary (default: installed Chrome, or $CHROME)
//   --old-chrome         load the extension by command line, for test builds without CDP
//                        Extensions.loadUnpacked, such as the minimum version, Chrome 128
//
// Exit code: 0 all checks passed, 1 a check failed, 2 harness error.
import puppeteer from "puppeteer-core";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const OPTS = {
  ext: opt("--ext", null),
  ref: opt("--ref", null),
  expectDesign: flag("--expect-design"),
  runs: Math.max(3, Number(opt("--runs", 20)) || 20),
  designs: opt("--designs", null)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null,
  skipTiming: flag("--skip-timing"),
  skipSmoke: flag("--skip-smoke"),
  json: opt("--json", null),
  baseline: opt("--baseline", null),
  headful: flag("--headful"),
  keep: flag("--keep"),
  chrome: opt("--chrome", process.env.CHROME || null),
  oldChrome: flag("--old-chrome")
};

const DESIGNS = ["modern", "instrument", "capsule", "paper", "shuttle", "porcelain", "slip"];
const DEFAULT_DESIGN = "modern";
const STEPPER_DESIGNS = new Set(["porcelain", "capsule"]);
// Per-design hue defaults (settings.panelHues); opacity stays global.
const DEFAULT_HUES = { modern: 220, instrument: 190, capsule: 212, paper: 220, shuttle: 38, porcelain: 228, slip: 358 };
// Stored hue for a design: the panelHues map, or HEAD's single panelHue (--ref builds).
const storedHue = (st, design) => (st.panelHues ? st.panelHues[design] : st.panelHue);
const sameHues = (map, want) => Boolean(map) && Object.keys(map).length === DESIGNS.length &&
  DESIGNS.every((d) => map[d] === want[d]);
// Every id the overlay renders in all designs. A design must keep all of them.
// (#ps-toggle-hint was dropped with the radiogroup; HEAD still has it, harmlessly.)
const BASE_IDS = [
  "ps-panel", "ps-readout", "ps-power", "ps-slider", "ps-scope", "ps-presets",
  "ps-settings-toggle", "ps-reset-hotkeys", "ps-settings", "ps-toggle-field",
  "ps-toggle-bind", "ps-down-open", "ps-up-open", "ps-down-closed",
  "ps-up-closed", "ps-increment", "ps-opacity", "ps-opacity-value", "ps-hue",
  "ps-hue-value", "ps-preset-editors", "ps-add-preset", "ps-toast"
];
// Resolved to 127.0.0.1 by --host-resolver-rules; long enough to need an ellipsis.
const LONG_HOST = "an-unusually-long-media-hostname-for-ellipsis.rapidplay.test";
const ACTION_GAP_MS = 300; // controller ignores "action" toggles < 250 ms apart

// ---------------------------------------------------------------- utils
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temps = [];
function tempDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rapidplay-${tag}-`));
  temps.push(dir);
  return dir;
}
function cleanupTemps() {
  if (OPTS.keep) {
    for (const d of temps) console.log(`  kept ${d}`);
    return;
  }
  for (const d of temps) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}
function stats(xs) {
  const s = xs.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!s.length) return null;
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  const r = (n) => Math.round(n * 10) / 10;
  return { n: s.length, median: r(q(0.5)), p90: r(q(0.9)), min: r(s[0]), max: r(s[s.length - 1]) };
}
function findChrome() {
  const candidates = [
    OPTS.chrome,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(os.homedir(), "AppData/Local/Google/Chrome/Application/chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium"
  ].filter(Boolean);
  const hit = candidates.find((c) => fs.existsSync(c));
  if (!hit) throw new Error("Chrome not found; pass --chrome <exe>");
  return hit;
}

// Minimal ustar reader so archiving a ref needs only git (no tar binary quirks).
function extractTar(buf, dest) {
  let off = 0;
  let longName = null;
  const str = (b) => b.toString("utf8").replace(/\0.*$/s, "");
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    let name = str(h.subarray(0, 100));
    const prefix = str(h.subarray(345, 500));
    if (prefix) name = prefix + "/" + name;
    const size = parseInt(str(h.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      if (m) longName = m[1];
      continue;
    }
    if (type === "g") continue;
    if (longName) { name = longName; longName = null; }
    const out = path.resolve(dest, name);
    if (!out.startsWith(path.resolve(dest))) throw new Error("tar path escapes dest: " + name);
    if (type === "5") fs.mkdirSync(out, { recursive: true });
    else if (type === "0" || type === "\0") {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, body);
    }
  }
}
function extensionFromRef(ref) {
  const dir = tempDir("ref");
  const tar = execFileSync("git", ["archive", "--format=tar", ref, "extension"], {
    cwd: repo, maxBuffer: 64 * 1024 * 1024
  });
  extractTar(tar, dir);
  const sha = execFileSync("git", ["rev-parse", "--short", ref], { cwd: repo }).toString().trim();
  return { dir: path.join(dir, "extension"), label: `${ref} (${sha}, archived)` };
}

// ---------------------------------------------------------------- synthetic media
function makeWav(seconds = 30, rate = 8000) {
  const n = seconds * rate;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 2000), 44 + i * 2);
  return b;
}
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Rapidplay test media</title>
<style>body{margin:0;background:#16181d;color:#ccc;font:14px system-ui;min-height:1600px}
video{display:block;width:640px;height:360px;background:#000;margin:24px}</style></head>
<body><h1 style="margin:24px">Synthetic media</h1>
<video id="v" src="/tone.wav" muted loop autoplay playsinline controls></video>
<audio id="a" src="/tone.wav" muted loop autoplay controls></audio>
<script>for (const m of document.querySelectorAll("video,audio")) m.play().catch(()=>{});</script>
</body></html>`;
// A player that swallows every press before other page listeners see it, and
// keeps focus from moving. Ad scripts and custom controls both do this.
const HOSTILE_PAGE = PAGE.replace("<head>", `<head><script>
for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "touchstart"]) {
  addEventListener(type, e => { e.preventDefault(); e.stopImmediatePropagation(); }, { capture: true, passive: false });
}</script>`);
function startServer() {
  const wav = makeWav();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/tone.wav") {
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Number(range[2]) : wav.length - 1;
        res.writeHead(206, {
          "Content-Type": "audio/wav", "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${wav.length}`, "Content-Length": end - start + 1
        });
        return res.end(wav.subarray(start, end + 1));
      }
      res.writeHead(200, { "Content-Type": "audio/wav", "Accept-Ranges": "bytes", "Content-Length": wav.length });
      return res.end(wav);
    }
    if (url.pathname === "/media.html") {
      if (url.searchParams.has("self-images")) res.setHeader("Content-Security-Policy", "img-src 'self'");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(PAGE);
    }
    if (url.pathname === "/hostile.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(HOSTILE_PAGE);
    }
    if (url.pathname === "/empty.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<!doctype html><title>No media</title>");
    }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------- results
const results = [];
let current = "";
function record(status, name, detail = "") {
  results.push({ status, name, detail });
  const tag = { PASS: "  ok  ", FAIL: " FAIL ", SKIP: " skip ", INFO: " info " }[status];
  console.log(`${tag} ${name}${detail ? "  — " + detail : ""}`);
}
async function check(name, fn) {
  current = name;
  try {
    const detail = await fn();
    record("PASS", name, typeof detail === "string" ? detail : "");
  } catch (err) {
    record("FAIL", name, (err && err.message) || String(err));
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function near(a, b, eps = 0.011) { return Math.abs(a - b) <= eps; }

// ---------------------------------------------------------------- harness
class Harness {
  async start(extDir) {
    this.profile = tempDir("profile");
    this.browser = await puppeteer.launch({
      executablePath: findChrome(),
      headless: !OPTS.headful,
      pipe: true,
      userDataDir: this.profile,
      defaultViewport: { width: 1280, height: 860 },
      // Headless Chrome must expose the actual scrollbar thumb for drag tests.
      ignoreDefaultArgs: ["--disable-extensions", "--hide-scrollbars"],
      args: [
        "--enable-unsafe-extension-debugging",
        // The page root reports the real display scale there, even under viewport emulation.
        ...(OPTS.oldChrome ? ["--load-extension=" + extDir, "--disable-extensions-except=" + extDir, "--force-device-scale-factor=1"] : []),
        "--autoplay-policy=no-user-gesture-required",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1280,960",
        "--host-resolver-rules=MAP *.rapidplay.test 127.0.0.1",
        "--disable-features=HttpsUpgrades"
      ]
    });
    this.version = await this.browser.version();
    const scratch = await this.browser.newPage();
    const conn = (await scratch.createCDPSession()).connection();
    if (OPTS.oldChrome) {
      const worker = await this.browser.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("/background.js"));
      this.extId = new URL(worker.url()).host;
    } else this.extId = (await conn.send("Extensions.loadUnpacked", { path: extDir })).id;
    await scratch.close();
    this.swErrors = [];
    await this.attachWorker();
  }

  async attachWorker() {
    const swTarget = await this.browser.waitForTarget(
      (t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${this.extId}/`),
      { timeout: 10000 }
    );
    const worker = await swTarget.worker();
    worker.on("console", (m) => { if (m.type() === "error") this.swErrors.push(m.text()); });
    // Chrome 128 lacks the Inspector.workerScriptLoaded event Puppeteer 26
    // waits for in worker.evaluate(). Use its execution realm on older builds
    // and check the extension API itself before running any tests.
    this.sw = OPTS.oldChrome ? {
      evaluate: (...args) => worker.mainRealm().evaluate(...args),
      close: () => worker.close()
    } : worker;
    const ready = await worker.waitForFunction(() => Boolean(globalThis.chrome?.storage?.local), { timeout: 5000 });
    await ready.dispose();
  }

  async stop() {
    if (this.browser) await this.browser.close().catch(() => {});
  }

  async openPage(url, { media = true } = {}) {
    // Chrome occasionally refuses a new tab just after closing another one.
    const page = await this.browser.newPage().catch(async (err) => {
      if (!/Target\.createTarget\): Session with given id not found/.test(err.message)) throw err;
      await sleep(200);
      return this.browser.newPage();
    });
    // Before Chrome 128, rects inside the zoomed panel are in their own unzoomed
    // pixels. Convert the test's (main world) measurements; the extension's
    // isolated world keeps the browser's real behavior.
    await page.evaluateOnNewDocument(() => {
      if ("currentCSSZoom" in Element.prototype) return;
      // The page's zoom counts too, but a root without one reports the display scale.
      window.__rpZoom = (node) => {
        let z = 1;
        for (let n = node; n; n = n.parentElement ?? n.getRootNode().host) {
          const own = Number(getComputedStyle(n).zoom) || 1;
          if (n !== document.documentElement || Math.abs(own - devicePixelRatio) > .001) z *= own;
        }
        return z;
      };
      const native = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        const r = native.call(this);
        const z = this.closest?.("#ps-root") ? __rpZoom(this) : 1;
        return new DOMRect(r.x * z, r.y * z, r.width * z, r.height * z);
      };
    });
    const cdp = await page.createCDPSession();
    page._rp = { cdp, errors: [], warnings: [] };
    await cdp.send("Runtime.enable");
    cdp.on("Runtime.exceptionThrown", (e) => {
      const d = e.exceptionDetails || {};
      page._rp.errors.push((d.exception && d.exception.description) || d.text || "exception");
    });
    cdp.on("Runtime.consoleAPICalled", (e) => {
      if (e.type !== "error" && e.type !== "warning") return;
      const text = (e.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      (e.type === "error" ? page._rp.errors : page._rp.warnings).push(text);
    });
    await page.goto(url, { waitUntil: "load" });
    if (media) await this.waitMediaReady(page);
    return page;
  }

  async waitMediaReady(page) {
    await page.waitForFunction(() => {
      const v = document.getElementById("v");
      return v && v.readyState >= 2 && !v.paused;
    }, { timeout: 10000 });
  }

  async tabId(page) {
    // No "tabs" permission, so tab.url is hidden: activate the page and take
    // the active tab of the focused window instead.
    await page.bringToFront();
    const id = await this.sw.evaluate(async () => {
      let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tabs.length !== 1) tabs = await chrome.tabs.query({ active: true });
      return tabs.length === 1 ? tabs[0].id : null;
    });
    if (id == null) throw new Error("could not resolve the page's tab id");
    return id;
  }

  // Same message the toolbar action sends (background.js onClicked).
  async toggle(page, { tabId } = {}) {
    const id = tabId ?? (await this.tabId(page));
    const since = Date.now() - (page._rp.lastToggle || 0);
    if (since < ACTION_GAP_MS) await sleep(ACTION_GAP_MS - since);
    page._rp.lastToggle = Date.now();
    return this.sw.evaluate((tabId) => {
      const t0 = performance.timeOrigin + performance.now();
      chrome.tabs.sendMessage(tabId, { type: "TOGGLE_OVERLAY", source: "action" }).catch(() => {});
      return t0;
    }, id);
  }

  isOpen(page) {
    return page.evaluate(() => {
      const d = document.querySelector("dialog[data-ps-host]");
      return Boolean(d && d.hasAttribute("data-ps-open") && d.open);
    });
  }

  async open(page) {
    if (await this.isOpen(page)) return this.root(page);
    await this.toggle(page);
    await page.waitForFunction(() => {
      const d = document.querySelector("dialog[data-ps-host]");
      return d && d.hasAttribute("data-ps-open");
    }, { timeout: 5000 });
    return this.root(page);
  }

  async close(page) {
    if (!(await this.isOpen(page))) return;
    await this.toggle(page);
    await page.waitForFunction(() => !document.querySelector("dialog[data-ps-host][data-ps-open]"), { timeout: 5000 });
  }

  // The overlay lives in a closed shadow root. CDP can pierce it; we park the
  // #ps-root node on window.__rpRoot (main world) so page.evaluate and
  // ElementHandles can reach it. DOM events still reach the isolated world.
  async root(page, { timeout = 5000 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const ok = await page.evaluate(() => Boolean(window.__rpRoot && window.__rpRoot.isConnected));
      if (ok) return page.evaluateHandle(() => window.__rpRoot);
      const { root } = await page._rp.cdp.send("DOM.getDocument", { depth: -1, pierce: true });
      const stack = [root];
      let found = null;
      while (stack.length && !found) {
        const n = stack.pop();
        const attrs = n.attributes || [];
        for (let i = 0; i < attrs.length; i += 2) {
          if (attrs[i] === "id" && attrs[i + 1] === "ps-root") found = n;
        }
        for (const k of [n.children, n.shadowRoots]) if (k) stack.push(...k);
      }
      if (found) {
        const { object } = await page._rp.cdp.send("DOM.resolveNode", { backendNodeId: found.backendNodeId });
        await page._rp.cdp.send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: "function(){ window.__rpRoot = this; }"
        });
        continue;
      }
      if (Date.now() > deadline) throw new Error("#ps-root not found in overlay shadow DOM");
      await sleep(50);
    }
  }

  async $(page, sel) {
    await this.root(page);
    const h = await page.evaluateHandle((sel) => window.__rpRoot.querySelector(sel), sel);
    const el = h.asElement();
    if (!el) { await h.dispose(); return null; }
    return el;
  }

  // Run fn(root, ...args) in the page main world against #ps-root.
  q(page, fn, ...args) {
    return page.evaluate((src, args) => {
      const f = new Function("return (" + src + ")")();
      return f(window.__rpRoot, ...args);
    }, fn.toString(), args);
  }

  async rate(page) {
    return page.evaluate(() => [document.getElementById("v").playbackRate, document.getElementById("a").playbackRate]);
  }

  async waitRate(page, value, timeout = 3000) {
    try {
      await page.waitForFunction((value) => {
        const v = document.getElementById("v"), a = document.getElementById("a");
        return Math.abs(v.playbackRate - value) < 0.006 && Math.abs(a.playbackRate - value) < 0.006;
      }, { timeout }, value);
    } catch {
      const r = await this.rate(page);
      throw new Error(`expected playbackRate ${value}, got video ${r[0]} / audio ${r[1]}`);
    }
  }

  storage(area = "local") {
    return this.sw.evaluate((area) => chrome.storage[area].get(null), area);
  }
  setStorage(area, obj) {
    return this.sw.evaluate((area, obj) => chrome.storage[area].set(obj), area, obj);
  }

  // Scroll el into view and return its viewport box. Throws if the box is empty.
  async box(el, block = "center") {
    await el.evaluate((node, block) => node.scrollIntoView({ block, inline: "nearest" }), block);
    const b = await el.boundingBox();
    // Puppeteer measures in its own world, so convert here as well (see openPage).
    const z = b ? await el.evaluate((node) => "currentCSSZoom" in node || !node.closest("#ps-root") ? 1 : __rpZoom(node)) : 1;
    if (z !== 1) for (const k of ["x", "y", "width", "height"]) b[k] *= z;
    assert(b && b.width > 0 && b.height > 0, "element has no box (hidden?)");
    return b;
  }

  // What a real pointer at (x, y) would hit inside the overlay shadow root.
  // Returns null when el (or a descendant) is the hit, else a short description.
  hitTest(page, el, x, y) {
    return el.evaluate((node, x, y) => {
      const hit = node.getRootNode().elementFromPoint(x, y);
      if (hit && (hit === node || node.contains(hit))) return null;
      if (!hit) return "nothing";
      return hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") +
        (typeof hit.className === "string" && hit.className ? "." + hit.className.trim().split(/\s+/).join(".") : "");
    }, x, y);
  }

  // Real mouse click at the element's center, after checking nothing covers it.
  async click(page, sel, { at } = {}) {
    const el = await this.$(page, sel);
    assert(el, `${sel} missing`);
    try {
      const b = await this.box(el, "nearest");
      const x = at ? at(b).x : b.x + b.width / 2;
      const y = at ? at(b).y : b.y + b.height / 2;
      const covered = await this.hitTest(page, el, x, y);
      assert(!covered, `${sel} is covered by ${covered} at (${Math.round(x)}, ${Math.round(y)})`);
      await page.mouse.click(x, y);
    } finally {
      await el.dispose();
    }
  }

  // Real press → move (steps) → release on a range-like control.
  // fromX/toX are viewport x; during(page) runs after the move, before release.
  async drag(page, sel, fromX, toX, { during, steps = 12 } = {}) {
    const el = await this.$(page, sel);
    assert(el, `${sel} missing`);
    let duringResult;
    try {
      const b = await this.box(el);
      const y = b.y + b.height / 2;
      const x0 = typeof fromX === "function" ? fromX(b) : fromX;
      const x1 = typeof toX === "function" ? toX(b) : toX;
      const covered = await this.hitTest(page, el, x0, y);
      assert(!covered, `${sel} is covered by ${covered} at drag start`);
      await page.mouse.move(x0, y);
      await page.mouse.down();
      await page.mouse.move(x1, y, { steps });
      await sleep(60);
      if (during) duringResult = await during(page);
      await page.mouse.up();
    } finally {
      await el.dispose();
    }
    return duringResult;
  }

  async focus(page, sel) {
    const el = await this.$(page, sel);
    assert(el, `${sel} missing`);
    await el.evaluate((n) => { n.scrollIntoView({ block: "nearest" }); n.focus(); });
    await el.dispose();
  }

  async openSettings(page) {
    const open = await this.q(page, (r) => r.querySelector("#ps-settings").classList.contains("ps-settings-open"));
    if (!open) {
      await this.click(page, "#ps-settings-toggle");
      await page.waitForFunction(() => window.__rpRoot.querySelector("#ps-settings").classList.contains("ps-settings-open"), { timeout: 3000 });
    }
    // The wide drawer takes 420 ms. Wait for its actual geometry before aiming a click or drag.
    await page.waitForFunction(() => window.__rpRoot.querySelector("#ps-settings")
      .getAnimations({ subtree: true }).every(a => !(a instanceof CSSTransition) || a.playState === "finished"),
    { timeout: 3000 });
  }

  async closeSettings(page) {
    const open = await this.q(page, (r) => r.querySelector("#ps-settings").classList.contains("ps-settings-open"));
    if (!open) return;
    await this.click(page, "#ps-settings-toggle");
    await page.waitForFunction(() => !window.__rpRoot.querySelector("#ps-settings").classList.contains("ps-settings-open"), { timeout: 3000 });
    await sleep(350);
  }

  // Choose a design by clicking its real radio button, then wait until applied.
  async chooseDesign(page, id) {
    await this.open(page);
    await this.openSettings(page);
    await this.click(page, `#ps-design [data-choice="${id}"]`);
    await waitDesign(this, page, id);
  }

  // Poll storage.local.settings until pred(settings) holds; return the last read.
  async waitSettings(pred, timeout = 3000) {
    const deadline = Date.now() + timeout;
    let s;
    for (;;) {
      s = (await this.storage()).settings || {};
      if (pred(s) || Date.now() > deadline) return s;
      await sleep(80);
    }
  }

  async resetState(page) {
    await this.setStorage("local", { settings: null, paused: false }).catch(() => {});
    await this.sw.evaluate(() => chrome.storage.local.remove("settings"));
    await this.sw.evaluate(() => chrome.storage.session.clear());
  }
}

// ---------------------------------------------------------------- design helpers
async function designState(h, page) {
  return h.q(page, (r, ids) => {
    const group = r.querySelector("#ps-design");
    const checked = group ? [...group.querySelectorAll('[role="radio"][aria-checked="true"]')] : [];
    const missing = ids.filter((id) => !r.querySelector("#" + id));
    const all = [...r.querySelectorAll("[id]")].map((n) => n.id);
    const dupes = all.filter((id, i) => all.indexOf(id) !== i);
    const panel = r.querySelector("#ps-panel").getBoundingClientRect();
    const focused = r.getRootNode().activeElement;
    return {
      checked: checked.length === 1 ? checked[0].dataset.choice : checked.map((c) => c.dataset.choice).join("+") || null,
      focused: focused && focused.dataset ? focused.dataset.choice ?? null : null,
      dataset: r.dataset.design ?? null,
      selects: r.querySelectorAll("select").length,
      missing, dupes,
      panel: { x: panel.x, y: panel.y, w: panel.width, h: panel.height },
      vw: innerWidth, vh: innerHeight
    };
  }, BASE_IDS);
}

// Applied = dataset.design set (sheet installed) and that radio checked.
async function waitDesign(h, page, id, timeout = 3000) {
  await h.root(page);
  await page.waitForFunction((d) => {
    const r = window.__rpRoot;
    if (!r || !r.isConnected || r.dataset.design !== d) return false;
    const radio = r.querySelector(`#ps-design [data-choice="${d}"]`);
    return radio && radio.getAttribute("aria-checked") === "true";
  }, { timeout, polling: "raf" }, id).catch(async () => {
    const s = await designState(h, page).catch(() => ({}));
    throw new Error(`design ${id} not applied (dataset ${s.dataset}, checked ${s.checked})`);
  });
}

const readText = (h, page, sel) => h.q(page, (r, sel) => r.querySelector(sel).textContent.trim(), sel);
const readValue = (h, page, sel) => h.q(page, (r, sel) => Number(r.querySelector(sel).value), sel);

// A host's image policy can leave a correctly sized and coloured logo blank.
// Count painted pixels in the logo alone, using the adjacent switch as the accent.
async function porcelainLogoCheck(h, url) {
  const page = await h.openPage(url + "?self-images");
  try {
    await h.chooseDesign(page, "porcelain");
    const notes = [];
    let firstAccent;
    for (const [sel, fraction, want] of [["#ps-hue", 1, 360], ["#ps-opacity", 0, 0.5], ["#ps-hue", 0.5, 180]]) {
      await h.drag(page, sel, b => b.x + b.width * 0.3, b => b.x + b.width * fraction);
      const value = await readValue(h, page, sel);
      assert(near(value, want, sel === "#ps-hue" ? 2 : 0.011), `${sel} reached ${value}, expected ${want}`);
      await h.q(page, r => Promise.all(r.querySelector("#ps-power")
        .getAnimations({ subtree: true }).map(a => a.finished)));
      const logo = await h.$(page, "#ps-power .ps-brand");
      assert(logo, "missing header logo");
      // A beyond-viewport capture hides scrollbars and shifts the fixed panel
      // after Puppeteer has already measured the logo's clip rectangle.
      const png = await logo.screenshot({ encoding: "base64", captureBeyondViewport: false });
      await logo.dispose();
      const { matches, total, rgb } = await h.q(page, async (r, png) => {
        const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        const { width, height } = image;
        const ctx = new OffscreenCanvas(width, height).getContext("2d");
        // Let Chrome convert the CSS accent (including OKLCH) to screenshot sRGB.
        ctx.fillStyle = getComputedStyle(r.querySelector("#ps-power .ps-switch")).backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        const rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
        ctx.drawImage(image, 0, 0);
        image.close();
        const pixels = ctx.getImageData(0, 0, width, height).data;
        let matches = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (rgb.every((v, j) => Math.abs(v - pixels[i + j]) <= 8)) matches++;
        }
        return { matches, total: width * height, rgb };
      }, png);
      const detail = `${sel} ${value}: ${matches}/${total} logo pixels match rgb(${rgb})`;
      assert(matches >= total * 0.1, detail); // Allow antialiasing and the cutout.
      if (sel === "#ps-hue") {
        assert(String(rgb) !== firstAccent, `accent did not change: ${detail}`);
        firstAccent = String(rgb);
      }
      notes.push(detail);
    }
    return notes.join("; ");
  } finally {
    await page.close();
  }
}

// Opacity + hue sliders: real drags to the far right (past the edge) and the
// midpoint, live feedback while held, persisted value after release, then
// keyboard Home / End / arrows. Leaves hue 180 and opacity 0.9.
// Alternates must keep hue 360 as 360 ("360°"). Modern keeps HEAD behaviour,
// where 360 may wrap to the same colour 0 ("0"); either spelling is accepted.
async function appearanceChecks(h, page, design) {
  await h.open(page);
  await h.openSettings(page);
  const alt = design !== DEFAULT_DESIGN;
  const notes = [];
  // Allowed stored / shown values for a slider position v.
  const hueVals = (v) => alt || v !== 360 ? [v] : [360, 0];
  const hueText = (v) => hueVals(v).map((x) => String(x) + (alt ? "°" : ""));
  const sliders = [
    { sel: "#ps-hue", out: "#ps-hue-value", key: "panelHue", get: (st) => storedHue(st, design), max: 360, mid: 180, eps: 2,
      vals: hueVals, shown: hueText, cssVar: "--ps-hue" },
    { sel: "#ps-opacity", out: "#ps-opacity-value", key: "panelOpacity", get: (st) => st.panelOpacity, max: 1, mid: 0.75, eps: 0.011,
      vals: (v) => [v], shown: (v) => [Math.round(v * 100) + "%"], cssVar: "--ps-alpha" }
  ];
  const oneOf = (x, list) => list.some((y) => Math.abs(Number(x) - y) < 1e-6);
  for (const s of sliders) {
    for (const [label, target, toX] of [
      ["far right", s.max, (b) => b.x + b.width + 40],
      ["midpoint", s.mid, (b) => b.x + b.width / 2]
    ]) {
      const fb = await h.drag(page, s.sel, (b) => b.x + b.width * 0.3, toX, {
        during: () => h.q(page, (r, s) => ({
          text: r.querySelector(s.out).textContent.trim(),
          value: Number(r.querySelector(s.sel).value),
          css: r.querySelector("#ps-panel").style.getPropertyValue(s.cssVar).trim()
        }), { sel: s.sel, out: s.out, cssVar: s.cssVar })
      });
      assert(Math.abs(fb.value - target) <= s.eps,
        `${s.sel} ${label}: slider ${fb.value} while held, expected ${target}`);
      assert(s.shown(fb.value).includes(fb.text),
        `${s.sel} ${label}: label "${fb.text}" while held, slider at ${fb.value} (want ${s.shown(fb.value).join(" or ")})`);
      assert(fb.css && oneOf(fb.css, s.vals(fb.value)),
        `${s.sel} ${label}: panel ${s.cssVar} "${fb.css}" while held, slider at ${fb.value}`);
      const saved = await h.waitSettings((st) => oneOf(s.get(st), s.vals(fb.value)));
      assert(oneOf(s.get(saved), s.vals(fb.value)),
        `${s.sel} ${label}: stored ${s.key} ${s.get(saved)}, slider released at ${fb.value}`);
      const after = await readValue(h, page, s.sel);
      const text = await readText(h, page, s.out);
      assert(oneOf(after, s.vals(fb.value)), `${s.sel} ${label}: slider moved to ${after} after release`);
      assert(s.shown(fb.value).includes(text), `${s.sel} ${label}: label "${text}" after release`);
      notes.push(`${s.key} ${label} ${s.get(saved)}`);
    }
  }

  // Keyboard on each slider: Home → min, End → max, arrows step by one.
  // (Modern may wrap End's 360 to 0, so it never steps down from End.)
  const keys = [
    [sliders[0], alt ? [["Home", 0], ["ArrowRight", 1], ["End", 360], ["ArrowLeft", 359]]
      : [["End", 360], ["Home", 0], ["ArrowRight", 1], ["ArrowUp", 2]]],
    [sliders[1], [["Home", 0.5], ["ArrowUp", 0.51], ["End", 1], ["ArrowDown", 0.99]]]
  ];
  for (const [s, seq] of keys) {
    await h.focus(page, s.sel);
    for (const [k, want] of seq) {
      await page.keyboard.press(k);
      const got = await readValue(h, page, s.sel);
      const shown = await readText(h, page, s.out);
      assert(oneOf(got, s.vals(want)) && s.shown(want).includes(shown),
        `${s.sel} ${k}: value ${got} / "${shown}", expected ${want} / "${s.shown(want).join(" or ")}"`);
      if (k === "End") {
        const saved = await h.waitSettings((st) => oneOf(s.get(st), s.vals(want)));
        assert(oneOf(s.get(saved), s.vals(want)), `${s.sel} End: stored ${s.key} ${s.get(saved)}, expected ${s.vals(want).join(" or ")}`);
      }
    }
    const last = seq[seq.length - 1][1];
    const saved = await h.waitSettings((st) => Math.abs(s.get(st) - last) < 1e-6);
    assert(Math.abs(s.get(saved) - last) < 1e-6, `${s.sel} keyboard: stored ${s.key} ${s.get(saved)}, expected ${last}`);
  }

  // Restore: hue midpoint by drag, opacity 0.9 by keyboard.
  await h.drag(page, "#ps-hue", (b) => b.x + b.width * 0.2, (b) => b.x + b.width / 2);
  await h.focus(page, "#ps-opacity");
  await page.keyboard.press("End");
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");
  await h.waitSettings((st) => Math.abs(st.panelOpacity - 0.9) < 1e-6);
  await h.click(page, "#ps-readout");
  return notes.join(", ");
}

// ---------------------------------------------------------------- smoke tests
async function smoke(h, base) {
  const url = `${base}/media.html`;
  let page = await h.openPage(url);
  await h.resetState(page);
  await page.reload({ waitUntil: "load" });
  await h.waitMediaReady(page);

  await check("extension loaded (service worker + content script)", async () => {
    assert(h.extId, "no extension id");
    const [r] = await h.rate(page);
    assert(r === 1, `fresh page should run at 1x, got ${r}`);
    await h.setStorage("session", { globalSpeed: 1.5 });
    await page.reload({ waitUntil: "load" });
    await h.waitRate(page, 1.5);
    await h.sw.evaluate(() => chrome.storage.session.clear());
    await page.reload({ waitUntil: "load" });
    await h.waitRate(page, 1);
    return `id ${h.extId}`;
  });

  await check("toolbar action opens panel; base ids present", async () => {
    await h.open(page);
    const s = await designState(h, page);
    if (s.checked) await checkPanelState(h, page, DEFAULT_DESIGN, false);
    assert(!s.missing.length, "missing ids: " + s.missing.join(", "));
    assert(!s.dupes.length, "duplicate ids: " + s.dupes.join(", "));
    const visible = await h.q(page, (r) => !r.querySelector("#ps-panel").hidden);
    assert(visible, "#ps-panel hidden");
    const readout = await h.q(page, (r) => r.querySelector("#ps-readout").textContent.trim());
    assert(/1\.00/.test(readout), `readout ${readout}`);
    assert(s.panel.w > 50 && s.panel.h > 50, `panel box ${s.panel.w}x${s.panel.h}`);
    return `panel ${Math.round(s.panel.w)}x${Math.round(s.panel.h)}`;
  });

  await check("slider keyboard (ArrowRight) changes media rate", async () => {
    const el = await h.$(page, "#ps-slider");
    await el.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await el.dispose();
    await h.waitRate(page, 1.02);
    const readout = await h.q(page, (r) => r.querySelector("#ps-readout").textContent.trim());
    assert(/1\.02/.test(readout), `readout ${readout}`);
  });

  await check("preset chip click sets rate", async () => {
    await h.click(page, '#ps-presets [data-speed="1.5"]');
    await h.waitRate(page, 1.5);
  });

  await check("open-panel hotkeys C / Z and preset key 5", async () => {
    await h.click(page, "#ps-readout");
    await page.keyboard.press("c");
    await h.waitRate(page, 1.75);
    await page.keyboard.press("z");
    await page.keyboard.press("z");
    await h.waitRate(page, 1.25);
    await page.keyboard.press("5");
    await h.waitRate(page, 2);
  });

  await check("speed persists across close/reopen and reload", async () => {
    await h.close(page);
    await sleep(400);
    await h.open(page);
    const readout = await h.q(page, (r) => r.querySelector("#ps-readout").textContent.trim());
    assert(/2\.00/.test(readout), `readout after reopen ${readout}`);
    await h.close(page);
    await page.reload({ waitUntil: "load" });
    await h.waitMediaReady(page);
    await h.waitRate(page, 2, 5000);
  });

  await check("scope This Tab isolates from a second tab", async () => {
    await h.open(page);
    await h.click(page, '#ps-scope [data-scope="tab"]');
    await page.waitForFunction(() => window.__rpRoot.querySelector("#ps-scope").dataset.active === "tab", { timeout: 3000 });
    await h.click(page, '#ps-presets [data-speed="0.5"]');
    await h.waitRate(page, 0.5);
    const other = await h.openPage(url);
    await h.waitRate(other, 2, 5000);
    await other.close();
    await page.bringToFront();
    await h.open(page);
    const active = await h.q(page, (r) => r.querySelector("#ps-scope").dataset.active);
    assert(active === "tab", `scope after tab switch ${active}`);
    await h.click(page, '#ps-scope [data-scope="global"]');
    await page.waitForFunction(() => window.__rpRoot.querySelector("#ps-scope").dataset.active === "global", { timeout: 3000 });
    await h.click(page, '#ps-presets [data-speed="1"]');
    await h.waitRate(page, 1);
  });

  await check("settings drawer + hue drag / opacity keys saved to storage and restored", async () => {
    await h.open(page);
    await h.openSettings(page);
    // Hue: real drag to one third of the track. Opacity: End then 20 × ArrowLeft = 0.80.
    await h.drag(page, "#ps-hue", (b) => b.x + b.width * 0.7, (b) => b.x + b.width / 3);
    const hue = await readValue(h, page, "#ps-hue");
    assert(hue > 90 && hue < 150, `hue after drag to 1/3 track ${hue}`);
    await h.focus(page, "#ps-opacity");
    await page.keyboard.press("End");
    for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowLeft");
    const saved = await h.waitSettings((s) => storedHue(s, DEFAULT_DESIGN) === hue && s.panelOpacity === 0.8);
    assert(storedHue(saved, DEFAULT_DESIGN) === hue, `stored hue ${storedHue(saved, DEFAULT_DESIGN)}, slider ${hue}`);
    assert(saved.panelOpacity === 0.8, `stored opacity ${saved.panelOpacity}`);
    await h.close(page);
    await page.reload({ waitUntil: "load" });
    await h.waitMediaReady(page);
    await h.open(page);
    const v = await h.q(page, (r) => [r.querySelector("#ps-hue").value, r.querySelector("#ps-hue-value").textContent.trim(),
      r.querySelector("#ps-opacity").value, r.querySelector("#ps-opacity-value").textContent.trim()]);
    assert(v[0] === String(hue) && v[1] === String(hue), `hue after reload ${v[0]} / ${v[1]}, expected ${hue}`);
    assert(v[2] === "0.8" && v[3] === "80%", `opacity after reload ${v[2]} / ${v[3]}`);
    return `hue ${hue}, opacity 0.8`;
  });

  await check("power button pauses and resumes (rate restored)", async () => {
    await h.open(page);
    await h.click(page, '#ps-presets [data-speed="2"]');
    await h.waitRate(page, 2);
    const idle = () => page.waitForFunction(() => {
      const p = window.__rpRoot && window.__rpRoot.isConnected && window.__rpRoot.querySelector("#ps-power");
      return p && !p.classList.contains("ps-power-busy");
    }, { timeout: 5000 });
    await h.click(page, "#ps-power");
    let s;
    for (let i = 0; i < 30 && !(s = await h.storage()).paused; i++) await sleep(100);
    assert(s.paused === true, "storage.paused not true");
    await sleep(300);
    await h.waitRate(page, 1);
    const pausedRate = (await h.rate(page))[0];
    await h.open(page);
    await idle();
    const pressed = await h.q(page, (r) => r.querySelector("#ps-power").getAttribute("aria-pressed"));
    assert(pressed === "true", `aria-pressed while paused ${pressed}`);
    await h.click(page, "#ps-power");
    for (let i = 0; i < 30 && (s = await h.storage()).paused; i++) await sleep(100);
    assert(s.paused === false, "storage.paused not false");
    await h.waitRate(page, 2);
    await h.open(page);
    await idle();
    await h.click(page, '#ps-presets [data-speed="1"]');
    await h.waitRate(page, 1);
    return `rate while paused ${pausedRate}`;
  });

  // Informational: Chrome commands are browser accelerators; headless has no
  // window to receive them, so this only reports whether Alt+X got through.
  {
    await h.close(page);
    await sleep(ACTION_GAP_MS);
    await page.keyboard.down("Alt"); await page.keyboard.press("x"); await page.keyboard.up("Alt");
    await sleep(600);
    const open = await h.isOpen(page);
    if (open) await h.close(page);
    record("INFO", "Chrome command shortcut Alt+X", open ? "delivered, panel opened" : "not delivered in this mode (headless has no accelerator window); toggled via the action message instead");
  }

  // ---- design picker
  await h.open(page);
  const hasDesign = Boolean(await h.q(page, (r) => r.querySelector("#ps-design")));
  if (!hasDesign) {
    record(OPTS.expectDesign ? "FAIL" : "SKIP", "design picker #ps-design", "not present in this build");
  } else {
    await designSmoke(h, page, url);
  }

  await check("no extension errors in page / service worker", async () => {
    const errs = [...page._rp.errors, ...h.swErrors].filter((e) => !/favicon/i.test(e));
    const warns = page._rp.warnings.filter((w) => /rapidplay/i.test(w));
    assert(!errs.length && !warns.length, [...errs, ...warns].slice(0, 5).join(" | "));
  });
  await page.close();
}

async function checkPanelState(h, page, design, expanded) {
  const s = await designState(h, page);
  assert(s.dataset === design && s.checked === design, `expected ${design}, got ${s.dataset}/${s.checked}`);
  const matches = await h.q(page, (r, open) => {
    const drawer = r.querySelector("#ps-settings");
    return drawer.classList.contains("ps-settings-open") === open && drawer.inert === !open &&
      drawer.getAttribute("aria-hidden") === String(!open) &&
      r.querySelector("#ps-settings-toggle").getAttribute("aria-expanded") === String(open) &&
      (r.dataset.design === "modern" || r.dataset.open === String(open));
  }, expanded);
  assert(matches, `expected ${design} to open ${expanded ? "expanded" : "partially"}`);
}

// Hue slider, label and panel --ps-hue for the applied design (and global opacity label).
async function expectHue(h, page, design, want, opacity = null) {
  const v = await h.q(page, (r) => ({
    value: Number(r.querySelector("#ps-hue").value),
    text: r.querySelector("#ps-hue-value").textContent.trim(),
    css: r.querySelector("#ps-panel").style.getPropertyValue("--ps-hue").trim(),
    alpha: r.querySelector("#ps-opacity-value").textContent.trim()
  }));
  const text = String(want) + (design === DEFAULT_DESIGN ? "" : "°");
  assert(v.value === want && v.text === text && v.css !== "" && Number(v.css) === want,
    `${design}: hue ${v.value} / "${v.text}" / --ps-hue "${v.css}", expected ${want} / "${text}"`);
  if (opacity != null) {
    const pct = Math.round(opacity * 100) + "%";
    assert(v.alpha === pct, `${design}: opacity "${v.alpha}", expected global ${pct}`);
  }
}
// Choose each design by click and check it shows its own hue.
async function hueWalk(h, page, want, opacity = null, designs = DESIGNS) {
  for (const d of designs) {
    await h.chooseDesign(page, d);
    await expectHue(h, page, d, want[d], opacity);
  }
}
async function reloadOpen(h, page) {
  await h.close(page);
  await page.reload({ waitUntil: "load" });
  await h.waitMediaReady(page);
  await h.open(page);
}

async function hueMapChecks(h, page) {
  await check("per-design hue: defaults, independent edge values, switching, global opacity, reload", async () => {
    await h.close(page);
    await h.resetState(page);
    await reloadOpen(h, page);
    const want = { ...DEFAULT_HUES };
    await hueWalk(h, page, want);
    // Edge values per design by keyboard; untouched designs keep defaults.
    // (Modern wraps 360 to 0, so it takes the 0 edge.)
    for (const [d, keys, v] of [["modern", ["Home"], 0], ["instrument", ["End"], 360],
      ["paper", ["Home", "ArrowRight"], 1], ["slip", ["End", "ArrowLeft"], 359]]) {
      await h.chooseDesign(page, d);
      await h.focus(page, "#ps-hue");
      for (const k of keys) await page.keyboard.press(k);
      want[d] = v;
      const saved = await h.waitSettings((st) => sameHues(st.panelHues, want));
      assert(sameHues(saved.panelHues, want), `after ${d} → ${v}: stored panelHues ${JSON.stringify(saved.panelHues)}`);
      assert(!("panelHue" in saved), `legacy panelHue still stored (${saved.panelHue})`);
      await expectHue(h, page, d, v);
    }
    // Change opacity once on Paper and verify it follows every design.
    await h.chooseDesign(page, "paper");
    await h.focus(page, "#ps-opacity");
    await page.keyboard.press("ArrowLeft");
    const saved = await h.waitSettings((st) => st.panelOpacity === 0.89);
    assert(saved.panelOpacity === 0.89 && sameHues(saved.panelHues, want),
      `opacity ${saved.panelOpacity}, panelHues ${JSON.stringify(saved.panelHues)}`);
    await hueWalk(h, page, want, 0.89); // ends on slip
    await reloadOpen(h, page);
    const s = await designState(h, page);
    assert(s.dataset === "slip", `design after reload ${s.dataset}`);
    await expectHue(h, page, "slip", 359, 0.89);
    await hueWalk(h, page, want, 0.89, ["instrument", "modern", "capsule"]);
    return Object.entries(want).map(([d, v]) => `${d} ${v}`).join(", ");
  });

  await check("a design change during a hue drag preserves both edits", async () => {
    await h.chooseDesign(page, "instrument");
    await h.focus(page, "#ps-opacity");
    const before = await h.waitSettings(st => st.panelDesign === "instrument");
    const hue = await h.drag(page, "#ps-hue", b => b.x + b.width * 0.2, b => b.x + b.width * 0.4, {
      during: async () => {
        const value = await readValue(h, page, "#ps-hue");
        // Custom scrubbing leaves keyboard focus on the previous control.
        await page.keyboard.press("ArrowLeft");
        assert(await h.q(page, r => r.querySelector("#ps-hue").classList.contains("ps-scrubbing")),
          "a key on the opacity slider interrupted the hue drag");
        const current = (await h.storage()).settings;
        assert(current.panelOpacity === before.panelOpacity, "a key changed opacity during the hue drag");
        assert(sameHues(current.panelHues, before.panelHues), "hue persisted before release");
        // Simulate another tab selecting and recoloring Paper while the pointer is down.
        await h.setStorage("local", { settings: {
          ...current, panelDesign: "paper", panelOpacity: 0.72, panelHues: { ...current.panelHues, paper: 301 }
        } });
        await page.waitForFunction(() => window.__rpRoot.querySelector("#ps-opacity").value === "0.72", { timeout: 2000 });
        await checkPanelState(h, page, "instrument", true);
        return value;
      }
    });
    await waitDesign(h, page, "paper");
    assert(await h.q(page, r => !r.querySelector(".ps-scrubbing")), "slider still scrubbing after release");
    await expectHue(h, page, "paper", 301, 0.72);
    const want = { ...before.panelHues, instrument: hue, paper: 301 };
    const saved = await h.waitSettings(st => sameHues(st.panelHues, want));
    assert(sameHues(saved.panelHues, want), JSON.stringify(saved.panelHues));
    await h.chooseDesign(page, "instrument");
    await expectHue(h, page, "instrument", hue);
  });

  await check("Paper and Slip adopt new defaults once and retain custom hues", async () => {
    await h.close(page);
    const old = { ...DEFAULT_HUES, modern: 144, paper: 22, slip: 262 };
    await h.setStorage("local", { settings: { panelDesign: "paper", panelHues: old } });
    await reloadOpen(h, page);
    await expectHue(h, page, "paper", DEFAULT_HUES.paper);
    await h.chooseDesign(page, "slip");
    await expectHue(h, page, "slip", DEFAULT_HUES.slip);
    const saved = await h.waitSettings(st => st.panelDesign === "slip");
    assert(sameHues(saved.panelHues, { ...DEFAULT_HUES, modern: 144 }), "upgrade changed custom hues");
    // Both former defaults must remain selectable after the upgrade.
    await h.close(page);
    await h.setStorage("local", { settings: { ...saved, panelHues: old } });
    await reloadOpen(h, page);
    await hueWalk(h, page, old, null, ["slip", "paper"]);
    await h.close(page);
    const purple = { ...old, slip: 278 };
    await h.setStorage("local", { settings: { ...saved, panelHuesVersion: 2, panelHues: purple } });
    await reloadOpen(h, page);
    await expectHue(h, page, "slip", DEFAULT_HUES.slip);
    await h.chooseDesign(page, "paper");
    await expectHue(h, page, "paper", 22);
  });

  await check("Paper hue changes accents and hover highlights, leaving the sheet and resting preset controls neutral", () =>
    withReducedMotion(page, true, async () => {
      await h.chooseDesign(page, "paper");
      await h.click(page, '#ps-presets [data-speed="1"]');
      await h.focus(page, "#ps-hue");
      await page.mouse.move(20, 20);
      const colors = () => h.q(page, r => {
        const style = (sel, pseudo) => getComputedStyle(r.querySelector(sel), pseudo);
        return {
          sheet: style("#ps-panel").backgroundColor,
          toast: style("#ps-toast").backgroundColor,
          ink: style("#ps-readout").color,
          multiplier: style("#ps-readout", "::after").color,
          preset: style('.ps-chip[aria-pressed="true"]').color,
          underline: style(".ps-preset-line").backgroundColor,
          shortcut: style("#ps-down-open").backgroundColor,
          field: style(".ps-preset-edit input").backgroundColor,
          key: style(".ps-preset-edit .ps-bind").backgroundColor
        };
      });
      await page.keyboard.press("Home");
      const red = await colors();
      for (let i = 0; i < 5; i++) await page.keyboard.press("PageUp");
      const cyan = await colors();
      assert(cyan.key === cyan.shortcut && cyan.field === cyan.shortcut, "preset controls differ from shortcut keys at rest");
      for (const key of ["sheet", "toast", "ink", "field", "key"]) assert(red[key] === cyan[key], key + " changed with hue");
      for (const key of ["multiplier", "preset", "underline"]) {
        assert(red[key] !== cyan[key], key + " did not follow hue");
      }
      for (const [key, selector] of [["field", ".ps-preset-edit input"], ["key", ".ps-preset-edit .ps-bind"]]) {
        const el = await h.$(page, selector);
        await el.hover();
        assert((await colors())[key] !== cyan[key], key + " missing hover highlight");
        await page.mouse.move(20, 20);
        assert((await colors())[key] === cyan[key], key + " stayed highlighted after hover");
        await el.dispose();
      }
    }));

  await check("legacy panelHue migrates only to the selected design (Modern if none, 220 = default)", async () => {
    const cases = [
      [{ panelHue: 0, panelDesign: "paper", panelOpacity: 0.8 }, "paper", 0, DESIGNS],
      [{ panelHue: 100 }, "modern", 100, ["modern", "paper"]],
      [{ panelHue: 220, panelDesign: "shuttle" }, "shuttle", DEFAULT_HUES.shuttle, ["shuttle", "modern"]]
    ];
    const notes = [];
    for (const [legacy, design, hue, walk] of cases) {
      await h.close(page);
      await h.resetState(page);
      await h.setStorage("local", { settings: legacy });
      await reloadOpen(h, page);
      const s = await designState(h, page);
      assert(s.dataset === design, `${JSON.stringify(legacy)}: opened as ${s.dataset}, expected ${design}`);
      await hueWalk(h, page, { ...DEFAULT_HUES, [design]: hue }, legacy.panelOpacity ?? null, walk);
      notes.push(`${legacy.panelHue} → ${design} ${hue}`);
    }
    return notes.join("; ");
  });
}

async function designSmoke(h, page, url) {
  // Without media, closing the panel tears down the entire controller.
  const empty = await h.openPage(new URL("/empty.html", url).href, { media: false });
  try {
    for (const design of DESIGNS) {
      if (OPTS.designs && !OPTS.designs.includes(design)) continue;
      await check(`${design}: reopen expanded and partial without media`, async () => {
        await h.chooseDesign(empty, design);
        await h.close(empty);
        await h.open(empty);
        await checkPanelState(h, empty, design, true);
        await h.closeSettings(empty);
        await h.close(empty);
        await h.open(empty);
        await checkPanelState(h, empty, design, false);
      });
    }
    await check("the last panel closed determines expansion across tabs", async () => {
      await page.bringToFront();
      await h.chooseDesign(page, "paper");
      await empty.bringToFront();
      await h.chooseDesign(empty, "capsule");
      await h.closeSettings(empty);
      await h.close(empty);
      await h.close(page);
      await h.open(empty);
      await checkPanelState(h, empty, "capsule", true);
    });
    await check("clearing saved settings restores Modern with settings closed", async () => {
      await h.chooseDesign(empty, "paper");
      await h.sw.evaluate(() => chrome.storage.local.remove("settings"));
      await waitDesign(h, empty, DEFAULT_DESIGN);
      await h.close(empty);
      await h.open(empty);
      await checkPanelState(h, empty, DEFAULT_DESIGN, false);
    });
  } finally {
    await empty.close();
    await page.bringToFront();
    await h.open(page);
  }
  await check("#ps-design is a labelled radiogroup of real buttons inside Appearance", async () => {
    await h.openSettings(page);
    const info = await h.q(page, (r) => {
      const group = r.querySelector("#ps-design");
      const radios = [...group.children];
      const labels = [...r.querySelectorAll(".ps-label")];
      const appearance = labels.find((l) => /appearance/i.test(l.textContent));
      const presets = labels.find((l) => /presets/i.test(l.textContent));
      const after = (a, b) => a && b && Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      return {
        role: group.getAttribute("role"),
        labelled: group.hasAttribute("aria-label") || group.hasAttribute("aria-labelledby"),
        radios: radios.map((b) => ({
          tag: b.tagName, type: b.type, role: b.getAttribute("role"), choice: b.dataset.choice,
          checked: b.getAttribute("aria-checked"), tabIndex: b.tabIndex, name: b.textContent.trim()
        })),
        inSettings: Boolean(group.closest("#ps-settings")),
        afterAppearance: after(appearance, group),
        beforePresets: presets ? after(group, presets) : true,
        selects: r.querySelectorAll("select").length,
        hint: Boolean(r.querySelector("#ps-toggle-hint"))
      };
    });
    assert(info.role === "radiogroup" && info.labelled, `group role ${info.role}, labelled ${info.labelled}`);
    assert(JSON.stringify(info.radios.map((b) => b.choice)) === JSON.stringify(DESIGNS),
      `choices ${info.radios.map((b) => b.choice).join(",")}`);
    for (const b of info.radios) {
      assert(b.tag === "BUTTON" && b.type === "button" && b.role === "radio", `${b.choice}: ${b.tag}[type=${b.type}][role=${b.role}]`);
      assert(b.checked === "true" || b.checked === "false", `${b.choice}: aria-checked ${b.checked}`);
      assert(b.name, `${b.choice}: no accessible text`);
    }
    const checked = info.radios.filter((b) => b.checked === "true");
    assert(checked.length === 1 && checked[0].choice === DEFAULT_DESIGN, `checked ${checked.map((b) => b.choice)}`);
    assert(info.radios.every((b) => b.tabIndex === (b.checked === "true" ? 0 : -1)), "roving tabindex: only the checked radio should be tabbable");
    assert(info.inSettings && info.afterAppearance && info.beforePresets, `not inside Appearance (${JSON.stringify(info)})`);
    assert(info.selects === 0, `${info.selects} <select> element(s) in the overlay`);
    assert(!info.hint, "#ps-toggle-hint still rendered");
    const s = await designState(h, page);
    assert(s.dataset === DEFAULT_DESIGN, `default dataset.design ${s.dataset}`);
  });

  await check("legacy stored design \"current\" (and unknown ids) fall back to modern", async () => {
    for (const legacy of ["current", "no-such-design"]) {
      await h.close(page);
      const settings = (await h.storage()).settings || {};
      await h.setStorage("local", { settings: { ...settings, panelDesign: legacy } });
      await page.reload({ waitUntil: "load" });
      await h.waitMediaReady(page);
      await h.open(page);
      const s = await designState(h, page);
      assert(s.dataset === "modern" && s.checked === "modern", `stored "${legacy}" → dataset ${s.dataset}, checked ${s.checked}`);
    }
    // A fresh click must persist the real id, replacing the legacy value.
    await h.chooseDesign(page, "paper");
    await h.chooseDesign(page, "modern");
    const saved = await h.waitSettings((st) => st.panelDesign === "modern");
    assert(saved.panelDesign === "modern", `stored after choosing modern: ${saved.panelDesign}`);
  });

  // Earlier smoke saved a hue, so a per-design build has written panelHues by now.
  if ((await h.storage()).settings?.panelHues) await hueMapChecks(h, page);
  else record(OPTS.expectDesign ? "FAIL" : "SKIP", "per-design hue map (settings.panelHues)", "not stored by this build");

  for (const design of DESIGNS) {
    if (OPTS.designs && !OPTS.designs.includes(design)) continue;
    await check(`design "${design}": click applies, stores, keeps ids, controls work`, async () => {
      await h.chooseDesign(page, design);
      const s = await designState(h, page);
      assert(s.checked === design, `checked ${s.checked}`);
      assert(s.selects === 0, `${s.selects} <select> element(s)`);
      assert(!s.missing.length, "missing ids: " + s.missing.join(", "));
      assert(!s.dupes.length, "duplicate ids: " + s.dupes.join(", "));
      assert(s.panel.w > 40 && s.panel.h > 20, `panel box ${s.panel.w}x${s.panel.h}`);
      assert(s.panel.x >= -1 && s.panel.y >= -1 && s.panel.x + s.panel.w <= s.vw + 1,
        `panel outside viewport ${JSON.stringify(s.panel)}`);
      const saved = await h.waitSettings((st) => st.panelDesign === design);
      assert(saved.panelDesign === design, `stored panelDesign ${saved.panelDesign}`);

      const layout = await h.q(page, r => {
        const rect = s => r.querySelector(s).getBoundingClientRect();
        return { rail: rect("#ps-slider").width, panel: rect("#ps-panel").width, sheets: r.getRootNode().adoptedStyleSheets.length };
      });
      assert(layout.sheets === (design === DEFAULT_DESIGN ? 0 : 2), `${layout.sheets} adopted stylesheets`);
      assert(layout.rail > 100 && layout.rail <= layout.panel, "slider not visible");
      await h.click(page, '#ps-presets [data-speed="2.5"]');
      await h.waitRate(page, 2.5);
      if (design !== DEFAULT_DESIGN) {
        await h.click(page, "#ps-power");
        await h.waitRate(page, 1);
        const off = await h.q(page, r => r.dataset.paused === "true" &&
          r.querySelector("#ps-slider").disabled && r.querySelector("#ps-readout").textContent === "1.00");
        assert(off, "paused controls or readout incorrect");
        if (design === "capsule") await checkCapsuleCaption(h, page, ".ps-idle");
        await sleep(100);
        await h.click(page, "#ps-power");
        await h.waitRate(page, 2.5);
      }

      // Speed still reachable: preset key (focus off the radiogroup first).
      await h.click(page, "#ps-readout");
      await page.keyboard.press("4");
      await h.waitRate(page, 1.5);

      if (STEPPER_DESIGNS.has(design)) {
        await h.click(page, "#ps-faster");
        await h.waitRate(page, 1.75);
        await h.click(page, "#ps-slower");
        await h.click(page, "#ps-slower");
        await h.waitRate(page, 1.25);
      }
      return `stored panelDesign "${design}"`;
    });

    if (design === "porcelain") {
      await check("porcelain: settings unfold and retract, including compact and reduced motion", () =>
        porcelainMotionCheck(h, page));
      await check("porcelain: header logo stays visible in the accent after hue and opacity changes", () =>
        porcelainLogoCheck(h, url));
      await page.bringToFront();
    }
    await check(`design "${design}": hue/opacity drag to far right + midpoint, keyboard, persisted`, () =>
      appearanceChecks(h, page, design));

    if (["instrument", "paper", "shuttle"].includes(design)) await rulerChecks(h, page, design);
    if (design === "shuttle") await shuttleMotionChecks(h, page);
    if (design === "paper") await presetLineChecks(h, page);
    if (["modern", "instrument", "porcelain"].includes(design)) {
      await check(`${design}: preset click feedback and reduced motion`, () => presetFeedbackCheck(h, page, design));
    }
    if (design === "slip") await check("slip: no fold affordance; all three scope buttons reachable, also while paused", () => slipChecks(h, page));
    if (["paper", "slip", "capsule"].includes(design)) {
      await check(`${design}: site scope button shows the hostname, named This Site, one click`, () => siteLabelChecks(h, page, design));
      await check(`${design}: presets and scope usable with settings open and after closing`, () => settingsToggleChecks(h, page));
    }
  }

  await check("slip: site scope in a new tab opened while paused", async () => {
    await h.chooseDesign(page, "slip");
    await h.click(page, "#ps-power");
    let other;
    try {
      for (let i = 0; i < 30 && !(await h.storage()).paused; i++) await sleep(100);
      other = await h.openPage(url);
      await h.open(other);
      const id = await h.tabId(other);
      const storedHost = () => h.sw.evaluate(async id => (await chrome.storage.session.get("tabHosts")).tabHosts?.[id], id);
      assert(!await storedHost(), "paused tab cached a host before site selection");
      await scopeClicks(h, other, "fresh paused tab", ["site"]);
      // Read back the saved choice, not just the optimistic pressed state.
      await h.close(other);
      await h.open(other);
      assert(await storedHost() === new URL(url).hostname, "site selection did not save the top-level host");
      assert(await h.q(other, r => r.dataset.paused === "true" && r.querySelector("#ps-scope").dataset.active === "site"), "site scope lost on reopen");
      await h.waitRate(other, 1);
      await scopeClicks(h, other, "fresh paused tab", ["global"]);
    } finally {
      if (other) await other.close();
      await page.bringToFront();
      if ((await h.storage()).paused) await h.click(page, "#ps-power");
    }
  });
  await longHostChecks(h, page, new URL(url).origin);

  await check("design and expansion persist across close/reopen and page reload", async () => {
    await h.chooseDesign(page, "paper");
    await h.close(page);
    await h.open(page);
    await checkPanelState(h, page, "paper", true);
    await h.close(page);
    await page.reload({ waitUntil: "load" });
    await h.waitMediaReady(page);
    await h.open(page);
    await checkPanelState(h, page, "paper", true);
  });

  await check("design syncs to another open tab", async () => {
    const other = await h.openPage(url);
    await h.open(other);
    const s = await designState(h, other);
    await h.chooseDesign(other, "capsule");
    await page.waitForFunction(() => window.__rpRoot.dataset.design === "capsule", { timeout: 3000, polling: 50 });
    await h.chooseDesign(other, "paper");
    await page.waitForFunction(() => window.__rpRoot.dataset.design === "paper", { timeout: 3000, polling: 50 });
    await h.close(other);
    await other.close();
    await page.bringToFront();
    assert(s.checked === "paper" && s.dataset === "paper", `second tab opened with ${s.checked}/${s.dataset}`);
    const mine = await designState(h, page);
    assert(mine.checked === "paper", `first tab radio ${mine.checked}`);
  });

  await check("radiogroup keyboard: arrows move + select (wrapping), Home / End, focus follows", async () => {
    await h.open(page);
    await h.openSettings(page);
    await h.focus(page, '#ps-design [aria-checked="true"]');
    let at = (await designState(h, page)).checked;
    const rateBefore = (await h.rate(page))[0];
    const steps = [
      ["ArrowRight", 1], ["ArrowDown", 1], ["ArrowLeft", -1], ["ArrowUp", -1],
      ["End", "end"], ["ArrowRight", 1], ["ArrowLeft", -1], ["Home", "home"], ["ArrowUp", -1], ["Home", "home"]
    ];
    const path = [at];
    for (const [key, move] of steps) {
      const i = DESIGNS.indexOf(at);
      const want = move === "home" ? DESIGNS[0] : move === "end" ? DESIGNS[DESIGNS.length - 1]
        : DESIGNS[(i + move + DESIGNS.length) % DESIGNS.length];
      await page.keyboard.press(key);
      await waitDesign(h, page, want);
      const s = await designState(h, page);
      assert(s.focused === want, `${key} from ${at}: focus on ${s.focused}, expected ${want}`);
      const tabbable = await h.q(page, (r) => [...r.querySelectorAll('#ps-design [tabindex="0"]')].map((b) => b.dataset.choice));
      assert(tabbable.length === 1 && tabbable[0] === want, `${key}: tabbable ${tabbable}`);
      at = want;
      path.push(at);
    }
    const saved = await h.waitSettings((st) => st.panelDesign === at);
    assert(saved.panelDesign === at, `stored ${saved.panelDesign} after keyboard, expected ${at}`);
    const r = (await h.rate(page))[0];
    assert(r === rateBefore, `keys on the radiogroup changed speed ${rateBefore} → ${r}`);
    await h.click(page, "#ps-readout");
    return path.join(" → ");
  });

  await check("Appearance transitions by click and keyboard, and snaps with reduced motion", () =>
    designMotionCheck(h, page));

  await check("Porcelain side drawer scrolls and stacks in a narrow window", async () => {
    await h.chooseDesign(page, "porcelain");
    const viewport = page.viewport();
    try {
      await page.setViewport({ width: 1000, height: 420 });
      const drawer = await h.$(page, "#ps-settings");
      await drawer.hover();
      await page.mouse.wheel({ deltaY: 200 });
      await page.waitForFunction(() => window.__rpRoot.querySelector("#ps-settings").scrollTop > 0, { timeout: 2000 });
      await page.setViewport({ width: 360, height: 560 });
      await page.waitForFunction(() => window.__rpRoot.dataset.wide === "false", { timeout: 2000 });
      const s = await designState(h, page);
      assert(s.panel.x >= 0 && s.panel.w <= 360, "narrow panel overflow");
      await drawer.dispose();
    } finally {
      await page.setViewport(viewport);
    }
  });

  await check("rapid clicks across designs settle on the last and restore modern cleanly", async () => {
    await h.open(page);
    await h.openSettings(page);
    const before = (await h.storage()).settings;
    // Back-to-back real clicks, no waiting for sheets to load in between.
    for (const id of [...DESIGNS, "shuttle", "paper", "modern"]) {
      const el = await h.$(page, `#ps-design [data-choice="${id}"]`);
      const b = await h.box(el, "nearest");
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      await el.dispose();
    }
    await waitDesign(h, page, "modern");
    await sleep(450); // late sheet loads must not override the last choice
    const s = await designState(h, page);
    assert(s.dataset === "modern" && s.checked === "modern" && !s.missing.length && !s.dupes.length, JSON.stringify(s));
    assert(await h.q(page, r => !r.querySelector(".ps-transport, .ps-preset-line, #ps-fold, #ps-picker, #ps-slower, #ps-faster")
      && r.querySelector(".ps-settings-head #ps-reset-hotkeys")
      && !r.getRootNode().querySelector(".ps-design-preview")
      && r.getRootNode().querySelectorAll("style").length === 1
      && r.getRootNode().adoptedStyleSheets.length === 0), "alternate controls or styles left behind");
    const after = (await h.storage()).settings;
    assert(after.panelDesign === "modern", `last choice was lost (${after.panelDesign})`);
    for (const key of ["panelHue", "panelHues", "panelOpacity", "increment", "presets", "speedDownOpen", "speedUpOpen"]) {
      assert(JSON.stringify(after[key]) === JSON.stringify(before[key]), key + " changed");
    }
  });

  await check("preset edits and shortcut recording survive a layout change", async () => {
    await h.chooseDesign(page, "slip");
    await h.click(page, "#ps-add-preset");
    const speed = await h.$(page, ".ps-preset-edit:last-child input");
    await h.box(speed, "nearest");
    await speed.click({ count: 3 });
    await speed.dispose();
    await page.keyboard.type("2.75");
    await page.keyboard.press("Tab");
    await page.waitForFunction(() => window.__rpRoot.querySelector('#ps-presets [data-speed="2.75"]'), { timeout: 2000 })
      .catch(() => { throw new Error("typed preset speed 2.75 not applied"); });
    await h.click(page, ".ps-preset-edit:last-child .ps-bind");
    await page.keyboard.press("k");
    await page.waitForFunction(() => window.__rpRoot.querySelector(".ps-chip:last-child kbd")?.textContent === "K", {timeout: 2000});
    await h.chooseDesign(page, "instrument");
    await h.click(page, "#ps-readout");
    await page.keyboard.press("k");
    await h.waitRate(page, 2.75);
    await h.click(page, ".ps-preset-edit:last-child .ps-icon-btn");
    assert(await h.q(page, r => r.querySelectorAll(".ps-chip").length === 6), "preset not removed");
  });

  await check("closed-panel hotkey shows a themed toast and cleans up", async () => {
    await h.click(page, "#ps-up-closed");
    await page.keyboard.press("j");
    await sleep(150);
    await h.close(page);
    await page.keyboard.press("j");
    await h.waitRate(page, 3);
    await h.root(page);
    const toast = await h.q(page, r => {
      const t = r.querySelector("#ps-toast");
      return [r.dataset.design, t.textContent, t.offsetWidth, r.querySelector("#ps-panel").offsetHeight];
    });
    assert(toast[0] === "instrument" && toast[1] === "3.00×" && toast[2] && !toast[3], "toast " + toast);
    await page.waitForFunction(() => !document.querySelector("dialog[data-ps-host]"), {timeout: 2500});
  });

  await check("custom slider clicks commit number edits and cancel shortcut capture", async () => {
    await h.chooseDesign(page, "paper");
    for (const [sel, value] of [[".ps-rail", "0.10"], ["#ps-hue", "0.15"], ["#ps-opacity", "0.25"]]) {
      await h.click(page, "#ps-increment");
      await page.keyboard.down("Control");
      await page.keyboard.press("a");
      await page.keyboard.up("Control");
      await page.keyboard.type(value);
      await h.click(page, sel);
      const saved = await h.waitSettings(st => st.increment === Number(value));
      assert(saved.increment === Number(value), `${sel}: step size ${saved.increment}, expected ${value}`);
      await h.click(page, "#ps-down-open");
      const recording = () => h.q(page, r => r.querySelector("#ps-down-open").dataset.recording === "true");
      assert(await recording(), "could not start shortcut capture");
      await h.click(page, sel);
      assert(!await recording(), `${sel}: shortcut capture still active`);
    }
  });

  for (const design of ["paper", "slip"]) {
    await check(`${design}: hidden underline returns directly under its new preset`, async () => {
      await h.chooseDesign(page, design);
      await h.click(page, '#ps-presets [data-speed="0.5"]');
      await h.waitRate(page, 0.5);
      await h.focus(page, "#ps-slider");
      await page.keyboard.press("ArrowRight");
      await h.waitRate(page, 0.51);
      await sleep(200);
      assert(await h.q(page, r => getComputedStyle(r.querySelector(".ps-preset-line")).opacity === "0"), "line still visible");
      await h.click(page, '#ps-presets [data-speed="2.5"]');
      const offset = await h.q(page, r => {
        const center = sel => { const b = r.querySelector(sel).getBoundingClientRect(); return b.x + b.width / 2; };
        return center(".ps-preset-line") - center('#ps-presets [data-speed="2.5"]');
      });
      assert(Math.abs(offset) <= 1.5, `returning underline missed by ${offset}px`);
    });
  }

  await check("restore design modern", async () => {
    await h.chooseDesign(page, "modern");
    const s = await designState(h, page);
    assert(s.checked === "modern" && s.dataset === "modern", `${s.checked}/${s.dataset}`);
  });
}

// ---------------------------------------------------------------- motion helpers
async function designMotionCheck(h, page) {
  const probe = r => {
    const shadow = r.getRootNode();
    const surface = r.querySelector(r.dataset.wide === "true" ? "#ps-settings" : "#ps-panel");
    const button = r.querySelector('#ps-design [aria-checked="true"]');
    const box = button.getBoundingClientRect();
    const hit = shadow.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return {
      design: r.dataset.design,
      opacity: Number(getComputedStyle(surface).opacity),
      previews: shadow.querySelectorAll(".ps-design-preview").length,
      feedback: getComputedStyle(button).transform !== "none",
      reachable: button.contains(hit)
    };
  };
  await h.chooseDesign(page, "modern");
  for (const reduced of [false, true]) await withReducedMotion(page, reduced, async () => {
    for (const id of ["paper", "porcelain", "modern"]) {
      const label = `${id} (reduced=${reduced})`;
      if (id === "modern") await h.focus(page, '#ps-design [aria-checked="true"]');
      await startSampler(h, page, probe, reduced ? 200 : 600);
      if (id === "modern") await page.keyboard.press("Home");
      else await h.click(page, `#ps-design [data-choice="${id}"]`);
      await waitDesign(h, page, id);
      const { frames } = await collectSamples(page);
      const applied = frames.filter(f => f.design === id);
      const end = applied.at(-1);
      assert(end?.opacity === 1 && !end.previews && !end.feedback && end.reachable, label + " did not settle");
      if (reduced) {
        assert(applied.every(f => f.opacity === 1 && !f.previews && !f.feedback), label + " animated");
      } else {
        const fading = applied.filter(f => f.opacity > 0 && f.opacity < 1);
        assert(fading.length >= 2 && fading.every(f => f.previews === 1 && f.reachable), label + " missing fade or blocked picker");
        assert(fading.some(f => f.feedback), label + " missing button animation");
      }
    }
  });
}

async function porcelainMotionCheck(h, page) {
  const viewport = page.viewport();
  const probe = r => {
    const drawer = r.querySelector("#ps-settings");
    const style = getComputedStyle(drawer);
    const box = drawer.getBoundingClientRect();
    const remote = r.querySelector(".ps-transport").getBoundingClientRect();
    return {
      open: r.dataset.open === "true", inert: drawer.inert,
      visible: style.visibility === "visible" && Number(style.opacity) > 0 && box.height > 0,
      height: box.height, right: box.right, remoteX: remote.x,
      first: Number(getComputedStyle(r.querySelector(".ps-section-head")).opacity),
      last: Number(getComputedStyle(r.querySelector("#ps-preset-editors")).opacity)
    };
  };
  try {
    for (const wide of [true, false]) {
      await page.setViewport({ width: wide ? 1100 : 360, height: 780 });
      await page.waitForFunction(w => window.__rpRoot.dataset.wide === String(w), {}, wide);
      const start = await afterFrames(h, page, probe);
      for (const reduced of [false, true]) await withReducedMotion(page, reduced, async () => {
        for (const open of [false, true]) {
          const label = `${wide ? "wide" : "compact"} ${open ? "open" : "close"} (reduced=${reduced})`;
          await startSampler(h, page, probe, reduced ? 200 : 600);
          await h.click(page, "#ps-settings-toggle");
          const { frames } = await collectSamples(page);
          const moved = frames.filter(f => f.open === open);
          const end = moved.at(-1);
          assert(end && end.visible === open && end.inert !== open, label + " did not settle");
          if (reduced) {
            assert(moved.every(f => f.visible === open && f.height === end.height), label + " animated");
          } else {
            assert(moved.some(f => f.visible && f.height < start.height - 1 && f.first > f.last),
              label + " missing section stagger or size transition");
          }
          if (wide) assert(moved.every(f => f.remoteX === start.remoteX && f.right <= f.remoteX + 1),
            label + " shifted or covered playback controls");
        }
      });
    }
  } finally {
    await page.setViewport(viewport);
  }
}

// Frame sampler: runs probe(root) on every animation frame for `ms`, starting
// now, and records when the first pointerdown / pointerup / click / keydown
// reach #ps-root (marks[type] = [times…]). Start it, act with the real mouse / keyboard, then collect.
// All times are page performance.now() ms.
function startSampler(h, page, probe, ms = 700) {
  return page.evaluate((src, ms) => {
    const probe = new Function("return (" + src + ")")();
    const r = window.__rpRoot;
    const marks = {};
    const types = ["pointerdown", "pointerup", "click", "keydown"];
    const on = (e) => { (marks[e.type] ||= []).push(performance.now()); };
    for (const t of types) r.addEventListener(t, on, true);
    window.__rpSampling = new Promise((resolve) => {
      const frames = [];
      const t0 = performance.now();
      const tick = () => {
        const v = document.getElementById("v");
        frames.push({ t: performance.now(), rate: v.playbackRate, ...probe(r) });
        if (performance.now() - t0 < ms) requestAnimationFrame(tick);
        else {
          for (const t of types) r.removeEventListener(t, on, true);
          resolve({ t0, frames, marks });
        }
      };
      requestAnimationFrame(tick);
    });
  }, probe.toString(), ms);
}
const collectSamples = (page) => page.evaluate(() => window.__rpSampling);
// Resolve after `n` animation frames in the page, then read fn(root).
function afterFrames(h, page, fn, n = 2) {
  return page.evaluate((src, n) => new Promise((resolve) => {
    const f = new Function("return (" + src + ")")();
    const step = (k) => requestAnimationFrame(() => (k <= 1 ? resolve(f(window.__rpRoot)) : step(k - 1)));
    step(n);
  }), fn.toString(), n);
}
async function withReducedMotion(page, on, fn) {
  if (!on) return fn();
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  try {
    assert(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches), "reduced motion emulation not applied");
    return await fn();
  } finally {
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "" }]);
  }
}
// Shape of one value's motion between `from` and `to` after the action at `at`.
// value(frame) → number. Returns the facts the checks assert on.
function motionProfile(s, at, from, to, value, eps) {
  const after = s.frames.filter((f) => f.t >= at);
  const span = to - from;
  const prog = after.map((f) => (value(f) - from) / span); // 0 = start, 1 = target
  const between = prog.filter((p) => p > 0.05 && p < 0.95).length;
  const settledIdx = after.findIndex((f, i) => after.slice(i).every((g) => Math.abs(value(g) - to) <= eps));
  let maxStep = 0, backwards = 0;
  for (let i = 1; i < prog.length; i++) {
    maxStep = Math.max(maxStep, Math.abs(prog[i] - prog[i - 1]));
    if (prog[i] < prog[i - 1] - 0.02) backwards++;
  }
  return {
    frames: after.length,
    first: after.length ? value(after[0]) : NaN,
    firstProgress: prog[0],
    between, maxStep, backwards,
    settledMs: settledIdx >= 0 ? after[settledIdx].t - at : Infinity,
    last: after.length ? value(after[after.length - 1]) : NaN
  };
}
const r1 = (n) => Math.round(n * 10) / 10;

// Labelled speed rulers (instrument / paper / shuttle): read the drawn scale.
async function rulerGeometry(h, page) {
  const el = await h.$(page, ".ps-rail");
  assert(el, ".ps-rail missing");
  await h.box(el, "center");
  await el.dispose();
  return h.q(page, (r) => {
    const scale = r.querySelector(".ps-scale");
    const slider = r.querySelector("#ps-slider").getBoundingClientRect();
    const s = scale.getBoundingClientRect();
    return {
      sliderY: slider.y + slider.height / 2,
      marks: [...scale.children].map((m, i) => {
        const b = m.getBoundingClientRect();
        const left = parseFloat(m.style.left);
        const n = Number((m.textContent.match(/\d+(\.\d+)?/) || [i + 1])[0]);
        return { n, text: m.textContent.trim(), cx: b.x + b.width / 2, cy: b.y + b.height / 2,
          anchor: s.x + (Number.isFinite(left) ? left / 100 : (n - 0.25) / 4.75) * s.width };
      })
    };
  });
}
const speedFeedbackProbe = (r) => ({
  readout: r.querySelector("#ps-readout").textContent.trim(),
  value: Number(r.querySelector("#ps-slider").value),
  fill: parseFloat(r.querySelector(".ps-rail").style.getPropertyValue("--ps-fill")),
  position: parseFloat(r.querySelector(".ps-rail").style.getPropertyValue("--ps-position"))
});
const fillFor = (n) => (n - 0.25) / 4.75 * 100;
const positionFor = (n) => (n - 0.25) / 4.75 * 76; // shuttle waveform index

// Labelled speed rulers: real clicks on the 1×–5× marks (label and tick),
// a held drag with live feedback, and keyboard steps.
async function rulerChecks(h, page, design) {
  const geometry = () => rulerGeometry(h, page);
  const speedFeedback = () => h.q(page, speedFeedbackProbe);
  // Rate must be committed; the visual (readout, slider, fill, and on shuttle
  // the waveform position) may glide, so poll until it lands — unless
  // `immediate`, where it must already be there two frames later.
  const expectSpeed = async (n, what, { immediate = false } = {}) => {
    await h.waitRate(page, n).catch((e) => { throw new Error(`${what}: ${e.message}`); });
    const ok = (f) => f.readout === n.toFixed(2) && Math.abs(f.value - n) < 0.006 &&
      Math.abs(f.fill - fillFor(n)) < 0.2 &&
      (design !== "shuttle" || Math.abs(f.position - positionFor(n)) < 0.05);
    let f = await afterFrames(h, page, speedFeedbackProbe);
    for (const deadline = Date.now() + 1500; !immediate && !ok(f) && Date.now() < deadline;) {
      await sleep(40);
      f = await speedFeedback();
    }
    assert(ok(f), `${what}${immediate ? " (2 frames after)" : ""}: readout ${f.readout}, slider ${f.value}, --ps-fill ${f.fill}` +
      (design === "shuttle" ? `, --ps-position ${f.position} (want ${positionFor(n).toFixed(2)})` : "") +
      ` (want ${n.toFixed(2)} / ${fillFor(n).toFixed(2)}%)`);
  };
  const order = [3, 1, 5, 2, 4];

  await check(design + ": ruler shows 1×–5× marks over the speed rail", async () => {
    const g = await geometry();
    assert(JSON.stringify(g.marks.map((m) => m.n)) === "[1,2,3,4,5]", `marks ${g.marks.map((m) => m.text)}`);
    for (let i = 1; i < g.marks.length; i++) {
      assert(g.marks[i].anchor > g.marks[i - 1].anchor, "marks not left-to-right");
    }
  });

  await check(design + ": clicking ruler mark labels 1×–5× sets exact speeds", async () => {
    for (const n of order) {
      const m = (await geometry()).marks.find((m) => m.n === n);
      const el = await h.$(page, `.ps-scale > :nth-child(${n})`);
      const covered = await h.hitTest(page, el, m.cx, m.cy);
      await el.dispose();
      await page.mouse.click(m.cx, m.cy);
      await expectSpeed(n, `mark ${m.text}${covered ? ` (pointer hit ${covered})` : ""}`);
    }
    return order.map((n) => n + "×").join(" ");
  });

  await check(design + ": clicking the rail at each mark's tick sets that speed", async () => {
    for (const n of order) {
      const g = await geometry();
      const m = g.marks.find((m) => m.n === n);
      await page.mouse.click(m.anchor, g.sliderY);
      await expectSpeed(n, `tick ${n}× at x=${m.anchor.toFixed(1)}`);
    }
  });

  await check(design + ": drag 1× → 4× shows live feedback, release keeps it", async () => {
    const g = await geometry();
    const from = g.marks.find((m) => m.n === 1).anchor;
    const to = g.marks.find((m) => m.n === 4).anchor;
    const held = await h.drag(page, "#ps-slider", from, to, { during: speedFeedback });
    assert(held.readout === held.value.toFixed(2) && Math.abs(held.value - 4) <= (design === "shuttle" ? 0.02 : 0.006),
      `while held: readout ${held.readout}, slider ${held.value}`);
    await expectSpeed(held.value, "after release");
  });

  // Step immediately, while the needle is still moving to the preset.
  const keySteps = async () => {
    await h.click(page, '#ps-presets [data-speed="2"]');
    await h.waitRate(page, 2);
    await h.focus(page, "#ps-slider");
    for (const [key, want] of [["ArrowRight", 2.01], ["ArrowRight", 2.02], ["ArrowLeft", 2.01], ["End", 5], ["Home", 0.25]]) {
      await page.keyboard.press(key);
      await expectSpeed(want, key, { immediate: true });
    }
    await h.click(page, '#ps-presets [data-speed="1"]');
    await h.waitRate(page, 1);
  };
  await check(design + ": immediate key steps during preset motion and Home/End", keySteps);

  await check(design + ": drag released past the right end clamps at 5×, then keys still step", async () => {
    const g = await geometry();
    await h.drag(page, "#ps-slider", g.marks.find((m) => m.n === 3).anchor, (b) => b.x + b.width + 60);
    await expectSpeed(5, "release outside rail");
    await keySteps();
  });
}

// Scope buttons: each one real, hit-tested click away, selecting directly.
async function scopeClicks(h, page, label, order = ["tab", "site", "global"]) {
  for (const scope of order) {
    await h.click(page, `#ps-scope [data-scope="${scope}"]`)
      .catch((e) => { throw new Error(`${label}: ${e.message}`); });
    await page.waitForFunction((s) => window.__rpRoot.querySelector("#ps-scope").dataset.active === s, { timeout: 3000 }, scope)
      .catch(() => { throw new Error(`${label}: #ps-scope ${scope} click did not change scope`); });
    const pressed = await h.q(page, (r) => [...r.querySelectorAll("#ps-scope [data-scope]")]
      .filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.scope));
    assert(pressed.length === 1 && pressed[0] === scope, `${label}: aria-pressed ${pressed} after ${scope}`);
  }
}

// Slip: no fold affordance any more; all three scope buttons stay reachable,
// paused or not.
async function slipChecks(h, page) {
  await h.open(page);
  const left = await h.q(page, (r) => ({
    picker: Boolean(r.querySelector("#ps-picker")),
    fold: [...r.querySelectorAll('[id*="fold"], [class*="fold"], [aria-label*="Fold" i], [title*="Fold" i], [aria-label*="Expand panel" i]')]
      .map((n) => n.id || n.className || n.tagName),
    folded: r.dataset.folded ?? null
  }));
  assert(!left.picker, "#ps-picker still rendered on slip");
  assert(!left.fold.length, `fold affordance still rendered: ${left.fold.join(", ")}`);
  assert(left.folded === null, `#ps-root data-folded="${left.folded}" on slip`);

  const rate = (await h.rate(page))[0];
  await scopeClicks(h, page, "slip");
  await h.click(page, "#ps-power");
  await h.waitRate(page, 1);
  await page.waitForFunction(() => window.__rpRoot.dataset.paused === "true", { timeout: 3000 });
  await sleep(400); // pause layout transition
  try {
    const state = await h.q(page, (r) => [...r.querySelectorAll("#ps-scope [data-scope]")]
      .map((b) => ({ s: b.dataset.scope, disabled: b.disabled, inert: Boolean(b.closest("[inert]")) })));
    const blocked = state.filter((b) => b.disabled || b.inert).map((b) => b.s);
    assert(!blocked.length, `scope buttons disabled / inert while paused: ${blocked}`);
    await scopeClicks(h, page, "slip paused");
  } finally {
    await page.waitForFunction(() => !window.__rpRoot.querySelector("#ps-power").classList.contains("ps-power-busy"), { timeout: 3000 }).catch(() => {});
    await h.click(page, "#ps-power");
  }
  await page.waitForFunction(() => window.__rpRoot.dataset.paused === "false", { timeout: 3000 });
  await h.waitRate(page, rate);
  return `scope tab/site/global clickable, also while paused; rate ${rate} restored`;
}

// Presets and scope remain usable with the settings drawer open, and after
// it closes again.
async function settingsToggleChecks(h, page) {
  await h.open(page);
  const drawerOpen = () => h.q(page, (r) => r.querySelector("#ps-settings").classList.contains("ps-settings-open"));
  const notes = [];
  for (const [want, speedSel, rate] of [[true, "2", 2], [false, "1", 1], [true, "1.5", 1.5], [false, "1", 1]]) {
    if ((await drawerOpen()) !== want) {
      await h.click(page, "#ps-settings-toggle");
      await page.waitForFunction((want) => window.__rpRoot.querySelector("#ps-settings").classList.contains("ps-settings-open") === want,
        { timeout: 3000 }, want);
      await sleep(400); // drawer transition
    }
    const label = want ? "settings open" : "settings closed";
    await scopeClicks(h, page, label, ["tab", "global"]);
    await h.click(page, `#ps-presets [data-speed="${speedSel}"]`).catch((e) => { throw new Error(`${label}: ${e.message}`); });
    await h.waitRate(page, rate).catch((e) => { throw new Error(`${label}: preset ${speedSel}: ${e.message}`); });
    const pressed = await h.q(page, (r) => [...r.querySelectorAll("#ps-presets .ps-chip")]
      .filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.dataset.speed));
    assert(pressed.length === 1 && pressed[0] === speedSel, `${label}: pressed chips ${pressed}, expected ${speedSel}`);
    notes.push(label);
  }
  return notes.join(" → ");
}

async function checkCapsuleCaption(h, page, selector) {
  const gaps = await h.q(page, (r, sel) => {
    const box = s => r.querySelector(s).getBoundingClientRect();
    const caption = box(sel);
    return [caption.width, caption.left - box("#ps-faster").right, box("#ps-scope button").left - caption.right];
  }, selector);
  assert(gaps.every(px => px >= 3), `Capsule ${selector} width and clearance: ${gaps}`);
}

// Keep the accessible name even where the visible label is the hostname.
async function siteLabelChecks(h, page, design, { expectTruncated = false } = {}) {
  await h.open(page);
  if (design !== "paper") await scopeClicks(h, page, `${design} site caption`, ["site"]);
  if (design === "capsule") await checkCapsuleCaption(h, page, '#ps-scope [data-scope="site"] span');
  const info = await h.q(page, (r) => {
    const btn = (s) => r.querySelector(`#ps-scope [data-scope="${s}"]`);
    const site = btn("site");
    const span = site.querySelector("span");
    const cs = span && getComputedStyle(span);
    const box = (n) => { const b = n.getBoundingClientRect(); return { l: b.left, r: b.right, w: b.width }; };
    return {
      host: location.hostname,
      text: span ? span.textContent.trim() : null,
      aria: site.getAttribute("aria-label") || "",
      others: [btn("global").textContent.trim(), btn("tab").textContent.trim()],
      textOverflow: cs && cs.textOverflow, whiteSpace: cs && cs.whiteSpace, overflowX: cs && cs.overflowX,
      sw: span ? span.scrollWidth : 0, cw: span ? span.clientWidth : 0,
      site: box(site), scope: box(r.querySelector("#ps-scope")), panel: box(r.querySelector("#ps-panel"))
    };
  });
  const bare = info.host.replace(/^www\./, "");
  assert(info.text === bare || info.text === info.host, `[data-scope=site] span "${info.text}", expected hostname "${bare}"`);
  assert(/this site/i.test(info.aria), `site button aria-label "${info.aria}" lacks "This Site"`);
  assert(/all tabs/i.test(info.others[0]) && /this tab/i.test(info.others[1]), `other scope labels ${JSON.stringify(info.others)}`);
  const truncated = info.sw > info.cw + 1;
  if (truncated || expectTruncated) {
    assert(truncated, `long hostname not truncated (span ${info.sw}px content in ${info.cw}px)`);
    assert(info.textOverflow === "ellipsis" && info.whiteSpace === "nowrap" && /hidden|clip/.test(info.overflowX),
      `truncated hostname without ellipsis: text-overflow ${info.textOverflow}, white-space ${info.whiteSpace}, overflow-x ${info.overflowX}`);
  }
  assert(info.site.l >= info.scope.l - 1 && info.site.r <= info.scope.r + 1 && info.scope.r <= info.panel.r + 1,
    `site button overflows (button ${r1(info.site.l)}–${r1(info.site.r)}, scope ${r1(info.scope.l)}–${r1(info.scope.r)}, panel right ${r1(info.panel.r)})`);
  await scopeClicks(h, page, `${design} site label`, ["site", "global"]);
  return `"${info.text}"${truncated ? ` ellipsized (${info.sw}px in ${info.cw}px)` : ""}, aria-label "${info.aria}"`;
}

// Shuttle: a click commits the media rate at once, while the waveform
// (.ps-rail --ps-position) glides ~300 ms from the old to the new value.
// Held drags, keys and reduced motion stay instant.
async function shuttleMotionChecks(h, page) {
  const probe = (r) => {
    const rail = r.querySelector(".ps-rail");
    return {
      pos: parseFloat(rail.style.getPropertyValue("--ps-position")),
      fill: parseFloat(rail.style.getPropertyValue("--ps-fill")),
      value: Number(r.querySelector("#ps-slider").value),
      readout: r.querySelector("#ps-readout").textContent.trim()
    };
  };
  const markAt = async (n) => (await rulerGeometry(h, page)).marks.find((m) => m.n === n);
  const settle = async (n) => {
    const m = await markAt(n);
    await page.mouse.click(m.cx, m.cy);
    await h.waitRate(page, n);
    await page.waitForFunction((want) => Math.abs(parseFloat(window.__rpRoot.querySelector(".ps-rail")
      .style.getPropertyValue("--ps-position")) - want) < 0.05, { timeout: 2000, polling: "raf" }, positionFor(n))
      .catch(() => { throw new Error(`waveform never settled at ${n}×`); });
    await sleep(60);
  };
  // Rate must be committed by the first frame (≤ 40 ms) after pointerup.
  const committedAt = (s, up, to) => {
    const f = s.frames.find((f) => f.t >= up && Math.abs(f.rate - to) < 0.006);
    return f ? f.t - up : Infinity;
  };
  const endState = (s, to, what) => {
    const f = s.frames[s.frames.length - 1];
    assert(f.readout === to.toFixed(2) && Math.abs(f.value - to) < 0.006 && Math.abs(f.fill - fillFor(to)) < 0.2 &&
      Math.abs(f.pos - positionFor(to)) < 0.05,
    `${what}: final readout ${f.readout}, slider ${f.value}, fill ${f.fill}, position ${f.pos} (want ${to.toFixed(2)}, ${positionFor(to).toFixed(2)})`);
  };

  await check("shuttle: mark click commits rate at once, waveform glides ~300 ms", async () => {
    await h.open(page);
    const notes = [];
    for (const [from, to] of [[1, 4], [4, 2]]) {
      await settle(from);
      const m = await markAt(to);
      await startSampler(h, page, probe, 900);
      await page.mouse.click(m.cx, m.cy);
      const s = await collectSamples(page);
      const down = s.marks.pointerdown?.[0], up = s.marks.pointerup?.[0];
      assert(down != null && up != null, "pointer events did not reach #ps-root");
      const commit = committedAt(s, up, to);
      assert(commit <= 40, `${from}→${to}×: playbackRate not committed until ${r1(commit)} ms after pointerup`);
      const p = motionProfile(s, down, positionFor(from), positionFor(to), (f) => f.pos, 0.05);
      assert(p.between >= 3, `${from}→${to}×: waveform jumped (${p.between} intermediate frames, first ${r1(p.first)})`);
      assert(p.backwards === 0, `${from}→${to}×: waveform moved backwards ${p.backwards} time(s)`);
      assert(p.maxStep <= 0.5, `${from}→${to}×: waveform jumped ${Math.round(p.maxStep * 100)}% of the distance in one frame`);
      assert(p.settledMs >= 150 && p.settledMs <= 700, `${from}→${to}×: waveform settled after ${r1(p.settledMs)} ms (want ~300)`);
      endState(s, to, `${from}→${to}×`);
      notes.push(`${from}→${to}× commit ${r1(commit)} ms, ${p.between} mid frames, settled ${Math.round(p.settledMs)} ms`);
    }
    return notes.join("; ");
  });

  await check("shuttle: click mid-glide retargets from the current position", async () => {
    await settle(1);
    const m5 = await markAt(5), m2 = await markAt(2);
    await startSampler(h, page, probe, 1000);
    await page.mouse.click(m5.cx, m5.cy);
    await sleep(110);
    await page.mouse.click(m2.cx, m2.cy);
    const s = await collectSamples(page);
    const up2 = s.marks.pointerup?.[1], down2 = s.marks.pointerdown?.[1];
    assert(up2 != null && down2 != null, "second click not seen");
    assert(committedAt(s, up2, 2) <= 40, "second click did not commit 2× at once");
    const before = s.frames.filter((f) => f.t < down2).pop();
    const after = s.frames.find((f) => f.t >= down2);
    assert(before && after, "no frames around the second click");
    assert(before.pos > positionFor(1) + 1 && before.pos < positionFor(5) - 1,
      `first glide not in flight at the second click (position ${r1(before.pos)})`);
    assert(Math.abs(after.pos - before.pos) < 12,
      `waveform jumped ${r1(before.pos)} → ${r1(after.pos)} on retarget (expected to continue from where it was)`);
    let maxJump = 0;
    for (let i = 1; i < s.frames.length; i++) maxJump = Math.max(maxJump, Math.abs(s.frames[i].pos - s.frames[i - 1].pos));
    assert(maxJump < 30, `waveform jumped ${r1(maxJump)} of 76 in one frame`);
    endState(s, 2, "retarget");
    return `position ${r1(before.pos)} at retarget, max ${r1(maxJump)}/frame`;
  });

  await check("shuttle: preset chip click commits at once and glides", async () => {
    await settle(1);
    const notes = [];
    for (const [chip, to, from] of [["2.5", 2.5, 1], ["0.5", 0.5, 2.5]]) {
      await startSampler(h, page, probe, 1000);
      await h.click(page, `#ps-presets [data-speed="${chip}"]`);
      const s = await collectSamples(page);
      const down = s.marks.pointerdown?.[0], up = s.marks.pointerup?.[0];
      const commit = committedAt(s, up, to);
      assert(commit <= 40, `chip ${chip}: playbackRate not committed until ${r1(commit)} ms after pointerup`);
      const p = motionProfile(s, down, positionFor(from), positionFor(to), (f) => f.pos, 0.05);
      assert(p.between >= 3 && p.backwards === 0 && p.maxStep <= 0.5,
        `chip ${chip}: ${p.between} mid frames, ${p.backwards} backwards, max step ${Math.round(p.maxStep * 100)}%`);
      assert(p.settledMs <= 900, `chip ${chip}: waveform not settled after ${r1(p.settledMs)} ms`);
      endState(s, to, `chip ${chip}`);
      notes.push(`${chip}: settled ${Math.round(p.settledMs)} ms`);
    }
    return notes.join(", ");
  });

  await check("shuttle: prefers-reduced-motion — clicks snap the waveform", () =>
    withReducedMotion(page, true, async () => {
      await settle(1);
      const notes = [];
      for (const [act, from, to] of [["mark", 1, 4], ["chip", 4, 0.5]]) {
        await startSampler(h, page, probe, 400);
        if (act === "mark") { const m = await markAt(4); await page.mouse.click(m.cx, m.cy); }
        else await h.click(page, '#ps-presets [data-speed="0.5"]');
        const s = await collectSamples(page);
        const up = s.marks.pointerup?.[0];
        assert(committedAt(s, up, to) <= 40, `${act}: rate not committed at once`);
        const p = motionProfile(s, up, positionFor(from), positionFor(to), (f) => f.pos, 0.05);
        assert(p.between === 0 && Math.abs(p.first - positionFor(to)) < 0.05,
          `${act} ${from}→${to}×: waveform animated under reduced motion (first frame ${r1(p.first)}, ${p.between} mid frames)`);
        endState(s, to, act);
        notes.push(`${act} snapped`);
      }
      return notes.join(", ");
    }));

  await check("shuttle: held drag tracks the pointer instantly, no glide after release", async () => {
    await settle(1);
    const g = await rulerGeometry(h, page);
    const a1 = g.marks.find((m) => m.n === 1).anchor, a5 = g.marks.find((m) => m.n === 5).anchor;
    const xAt = (n) => a1 + (n - 1) / 4 * (a5 - a1);
    const read = (r) => {
      const rail = r.querySelector(".ps-rail");
      return { pos: parseFloat(rail.style.getPropertyValue("--ps-position")), value: Number(r.querySelector("#ps-slider").value),
        rate: document.getElementById("v").playbackRate };
    };
    await page.mouse.move(a1, g.sliderY);
    await page.mouse.down();
    const seen = [];
    try {
      for (const n of [2, 4.5, 3, 1.5]) {
        await page.mouse.move(xAt(n), g.sliderY, { steps: 4 });
        const f = await afterFrames(h, page, read, 1);
        assert(Math.abs(f.value - n) < 0.08, `held at ${n}×: slider ${f.value}`);
        assert(Math.abs(f.pos - positionFor(f.value)) < 0.05,
          `held at ${n}×: waveform ${r1(f.pos)} lags slider ${f.value} (want ${positionFor(f.value).toFixed(2)})`);
        assert(Math.abs(f.rate - f.value) < 0.006, `held at ${n}×: playbackRate ${f.rate}, slider ${f.value}`);
        seen.push(f.value);
      }
    } finally {
      await page.mouse.up();
    }
    const last = seen[seen.length - 1];
    await startSampler(h, page, probe, 300);
    const s = await collectSamples(page);
    const drift = s.frames.filter((f) => Math.abs(f.pos - positionFor(last)) > 0.05);
    assert(!drift.length, `waveform moved after release (${drift.map((f) => r1(f.pos)).slice(0, 4)})`);
    return seen.join(" → ");
  });

  await check("shuttle: keyboard steps move the waveform on the next frame", async () => {
    await settle(1);
    await h.focus(page, "#ps-slider");
    const notes = [];
    for (const [key, to] of [["End", 5], ["Home", 0.25], ["ArrowRight", 0.26]]) {
      await startSampler(h, page, probe, 250);
      // The controller consumes keys in its window capture listener, so
      // stamp the moment just before the press instead of the keydown.
      const kd = await page.evaluate(() => performance.now());
      await page.keyboard.press(key);
      const s = await collectSamples(page);
      const ok = (f) => f && Math.abs(f.pos - positionFor(to)) < 0.05 && Math.abs(f.rate - to) < 0.006;
      const hit = s.frames.find((f) => f.t >= kd && ok(f));
      assert(hit && hit.t - kd <= 50, `${key}: waveform / rate reached ${to}× ${hit ? r1(hit.t - kd) + " ms" : "never"} after the press (want next frame)`);
      const p = motionProfile(s, kd, positionFor(to), positionFor(to), (f) => f.pos, 0.05);
      assert(p.settledMs <= 50, `${key}: waveform still moving ${r1(p.settledMs)} ms after the press`);
      notes.push(key);
    }
    await h.click(page, '#ps-presets [data-speed="1"]');
    await h.waitRate(page, 1);
    return notes.join(", ") + " immediate";
  });
}

async function presetFeedbackCheck(h, page, design) {
  const probe = r => {
    const chip = r.querySelector('.ps-chip[data-speed="2.5"]');
    const style = getComputedStyle(chip);
    const highlight = r.querySelector(".ps-preset-highlight");
    if (!highlight) return { pulse: style.boxShadow !== "none" || chip.getAnimations().some(a => !(a instanceof CSSTransition)) };
    const b = highlight.getBoundingClientRect(), c = chip.getBoundingClientRect();
    return {
      x: b.x + b.width / 2, target: c.x + c.width / 2,
      aligned: ["left", "right", "top", "bottom"].every(k => Math.abs(b[k] - c[k]) < 1.5),
      visible: getComputedStyle(highlight).opacity === "1" && style.backgroundColor === "rgba(0, 0, 0, 0)"
    };
  };
  for (const reduced of [false, true]) await withReducedMotion(page, reduced, async () => {
    await h.click(page, '.ps-chip[data-speed="0.5"]');
    await h.waitRate(page, .5);
    if (!reduced) await sleep(400);
    const start = await afterFrames(h, page, probe);
    await startSampler(h, page, probe, reduced ? 200 : 600);
    await h.click(page, '.ps-chip[data-speed="2.5"]');
    await h.waitRate(page, 2.5);
    const samples = await collectSamples(page);
    const frames = samples.frames.filter(f => f.t >= samples.marks.click[0]);
    if (design === "modern") {
      assert(frames.length && frames.every(f => !f.pulse), "preset button pulsed on click");
    } else {
      const end = frames.at(-1);
      assert(end.visible && end.aligned, "background did not settle behind the selected button");
      const mid = frames.filter(f => f.x > start.x + 2 && f.x < end.target - 2);
      assert(reduced ? frames.every(f => f.aligned) : mid.length >= 2, "unexpected preset slide");
    }
  });
}

// Paper: one shared underline (.ps-preset-line, inside .ps-transport, outside
// #ps-presets) slides to sit centred under the selected chip.
async function presetLineChecks(h, page) {
  const chips = () => h.q(page, (r) => [...r.querySelectorAll("#ps-presets .ps-chip")].map((c) => {
    const b = c.getBoundingClientRect();
    return { speed: c.dataset.speed, cx: b.x + b.width / 2, top: b.top, bottom: b.bottom, w: b.width, pressed: c.getAttribute("aria-pressed") };
  }));
  const probe = (r) => {
    const l = r.querySelector(".ps-preset-line");
    const b = l ? l.getBoundingClientRect() : null;
    return b ? { lx: b.x + b.width / 2, ly: b.top, lw: b.width, lh: b.height } : { lx: NaN, ly: NaN, lw: 0, lh: 0 };
  };
  const under = (line, chip, what) => {
    assert(line.lw > 2 && line.lh > 0, `${what}: underline has no box (${r1(line.lw)}×${r1(line.lh)})`);
    assert(Math.abs(line.lx - chip.cx) <= 1.5, `${what}: underline centre ${r1(line.lx)}, chip ${chip.speed} centre ${r1(chip.cx)}`);
    assert(line.ly >= chip.top + (chip.bottom - chip.top) / 2 && line.ly <= chip.bottom + 12,
      `${what}: underline top ${r1(line.ly)} not under chip ${chip.speed} (${r1(chip.top)}–${r1(chip.bottom)})`);
  };
  const settle = async (speed) => {
    await h.click(page, `#ps-presets [data-speed="${speed}"]`);
    await h.waitRate(page, Number(speed));
    const chip = (await chips()).find((c) => c.speed === speed);
    await page.waitForFunction((cx) => {
      const l = window.__rpRoot.querySelector(".ps-preset-line");
      if (!l) return false;
      const b = l.getBoundingClientRect();
      return Math.abs(b.x + b.width / 2 - cx) <= 1.5;
    }, { timeout: 2000, polling: "raf" }, chip.cx).catch(() => { throw new Error(`underline never settled under ${speed}`); });
    await sleep(60);
  };

  await check("paper: one .ps-preset-line in .ps-transport, outside #ps-presets, under the active chip", async () => {
    await h.open(page);
    const s = await h.q(page, (r) => {
      const lines = [...r.querySelectorAll(".ps-preset-line")];
      const l = lines[0];
      return {
        n: lines.length,
        inTransport: Boolean(l && l.closest(".ps-transport")),
        inPresets: Boolean(l && l.closest("#ps-presets")),
        focusable: Boolean(l && (l.tabIndex >= 0 || l.matches("button, a, input, [tabindex]")))
      };
    });
    assert(s.n === 1, `${s.n} .ps-preset-line elements`);
    assert(s.inTransport && !s.inPresets, `underline in .ps-transport ${s.inTransport}, in #ps-presets ${s.inPresets}`);
    assert(!s.focusable, "underline is focusable");
    await settle("1");
    const cs = await chips();
    under(await afterFrames(h, page, probe), cs.find((c) => c.speed === "1"), "at 1×");
  });

  await check("paper: chip click commits rate at once, underline slides to the chip", async () => {
    const notes = [];
    for (const [from, to] of [["0.5", "2.5"], ["2.5", "1.25"]]) {
      await settle(from);
      const cs = await chips();
      const a = cs.find((c) => c.speed === from), b = cs.find((c) => c.speed === to);
      await startSampler(h, page, probe, 900);
      await h.click(page, `#ps-presets [data-speed="${to}"]`);
      const s = await collectSamples(page);
      const down = s.marks.pointerdown?.[0], up = s.marks.pointerup?.[0];
      const commit = s.frames.find((f) => f.t >= up && Math.abs(f.rate - Number(to)) < 0.006);
      assert(commit && commit.t - up <= 40, `${from}→${to}: playbackRate not committed at once`);
      const p = motionProfile(s, down, a.cx, b.cx, (f) => f.lx, 1.5);
      assert(p.between >= 2, `${from}→${to}: underline jumped (${p.between} intermediate frames)`);
      assert(p.backwards === 0, `${from}→${to}: underline moved backwards`);
      assert(p.settledMs <= 800, `${from}→${to}: underline not settled after ${r1(p.settledMs)} ms`);
      under(s.frames[s.frames.length - 1], b, `${from}→${to} final`);
      notes.push(`${from}→${to} ${p.between} mid frames, settled ${Math.round(p.settledMs)} ms`);
    }
    return notes.join("; ");
  });

  await check("paper: underline follows preset hotkeys and settles under the chip", async () => {
    await settle("1");
    await h.click(page, "#ps-readout");
    await page.keyboard.press("5");
    await h.waitRate(page, 2);
    const chip = (await chips()).find((c) => c.speed === "2");
    await page.waitForFunction((cx) => {
      const b = window.__rpRoot.querySelector(".ps-preset-line").getBoundingClientRect();
      return Math.abs(b.x + b.width / 2 - cx) <= 1.5;
    }, { timeout: 2000, polling: "raf" }, chip.cx).catch(() => {});
    under(await afterFrames(h, page, probe), chip, "after key 5");
  });

  await check("paper: prefers-reduced-motion — underline jumps straight to the chip", () =>
    withReducedMotion(page, true, async () => {
      await settle("0.5");
      const b = (await chips()).find((c) => c.speed === "2.5");
      await startSampler(h, page, probe, 300);
      await h.click(page, '#ps-presets [data-speed="2.5"]');
      const s = await collectSamples(page);
      const up = s.marks.pointerup?.[0];
      const first = s.frames.find((f) => f.t >= up);
      const second = s.frames.filter((f) => f.t >= up)[1];
      const atChip = (f) => f && Math.abs(f.lx - b.cx) <= 1.5;
      assert(atChip(first) || atChip(second), `underline at ${first && r1(first.lx)} after the click, chip centre ${r1(b.cx)}`);
      const p = motionProfile(s, up, b.cx, b.cx, (f) => f.lx, 1.5);
      assert(p.settledMs <= 40, `underline still moving ${r1(p.settledMs)} ms after the click`);
      await settle("1");
    }));
}

// A long hostname (mapped to 127.0.0.1 by --host-resolver-rules) must
// fit the allotted caption area in all three layouts that show it.
async function longHostChecks(h, page, base) {
  const longUrl = base.replace("127.0.0.1", LONG_HOST) + "/media.html";
  await check("capsule + paper + slip: long hostname ellipsized in the site button, still one click", async () => {
    const other = await h.openPage(longUrl);
    try {
      const notes = [];
      for (const d of ["capsule", "paper", "slip"]) {
        await h.chooseDesign(other, d);
        await h.closeSettings(other);
        notes.push(`${d} ${await siteLabelChecks(h, other, d, { expectTruncated: true })}`);
      }
      return notes.join("; ");
    } finally {
      await h.close(other).catch(() => {});
      await other.close();
      await page.bringToFront();
    }
  });
}

// ---------------------------------------------------------------- timing
// open latency = service-worker sendMessage → host dialog open + 2 animation
// frames in the page (both clocks are performance.timeOrigin-based).
async function timeOpen(h, page, tabId) {
  await page.evaluate(() => {
    window.__rpOpenAt = new Promise((resolve) => {
      const done = () => requestAnimationFrame(() => requestAnimationFrame(() =>
        resolve(performance.timeOrigin + performance.now())));
      const test = () => {
        const d = document.querySelector("dialog[data-ps-host]");
        return d && d.open && d.hasAttribute("data-ps-open");
      };
      if (test()) return done();
      const mo = new MutationObserver(() => { if (test()) { mo.disconnect(); done(); } });
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-ps-open", "open"] });
    });
  });
  const t0 = await h.toggle(page, { tabId });
  const t1 = await Promise.race([page.evaluate(() => window.__rpOpenAt), sleep(5000).then(() => NaN)]);
  return t1 - t0;
}

async function timing(h, base, hasDesign) {
  const url = `${base}/media.html`;
  const page = await h.openPage(url);
  await h.resetState(page);
  const tabId = await h.tabId(page);
  const out = {};
  const cold = Math.ceil(OPTS.runs / 4);

  // Cold: first open after each page load (controller + CSS + overlay build).
  const coldS = [];
  for (let i = 0; i < cold; i++) {
    await page.reload({ waitUntil: "load" });
    await h.waitMediaReady(page);
    await sleep(200);
    coldS.push(await timeOpen(h, page, tabId));
    await h.close(page);
  }
  out.openCold = stats(coldS);

  const warm = async () => {
    const xs = [];
    for (let i = 0; i < OPTS.runs; i++) {
      await sleep(ACTION_GAP_MS);
      xs.push(await timeOpen(h, page, tabId));
      await h.close(page);
    }
    return stats(xs);
  };
  out.openWarm = await warm();

  if (hasDesign) {
    out.openWarmByDesign = {};
    for (const d of DESIGNS) {
      await h.chooseDesign(page, d);
      await h.click(page, "#ps-settings-toggle");
      await page.waitForFunction((id) => {
        const root = window.__rpRoot;
        return root.dataset.design === id && root.querySelector("#ps-settings").inert;
      }, { timeout: 3000 }, d);
      await h.close(page);
      out.openWarmByDesign[d] = await warm();
    }
    // Switching: real mouse click on the radio → (click event in the page)
    // → dataset.design applied and radio checked → next animation frame.
    // Round 1 includes each sheet's first fetch; later rounds are cached.
    await h.open(page);
    await h.openSettings(page);
    const sw = [];
    const swBy = Object.fromEntries(DESIGNS.map((d) => [d, []]));
    for (let round = 0; round < Math.ceil(OPTS.runs / 4); round++) {
      for (const d of DESIGNS) {
        await h.root(page);
        if ((await h.q(page, (r) => r.dataset.design)) === d) continue;
        await page.evaluate((d) => {
          const r = window.__rpRoot;
          window.__rpSwitch = new Promise((resolve) => {
            const onClick = (e) => {
              if (!e.target.closest || !e.target.closest(`[data-choice="${d}"]`)) return;
              r.removeEventListener("click", onClick, true);
              const t0 = performance.now();
              const deadline = t0 + 3000;
              const tick = () => {
                const radio = r.querySelector(`#ps-design [data-choice="${d}"]`);
                if (r.dataset.design === d && radio && radio.getAttribute("aria-checked") === "true") {
                  requestAnimationFrame(() => resolve(performance.now() - t0));
                } else if (performance.now() > deadline) resolve(NaN);
                else requestAnimationFrame(tick);
              };
              tick();
            };
            r.addEventListener("click", onClick, true);
          });
        }, d);
        await h.click(page, `#ps-design [data-choice="${d}"]`);
        const ms = await page.evaluate(() => window.__rpSwitch);
        sw.push(ms);
        swBy[d].push(ms);
        await sleep(60);
      }
    }
    out.switchDesign = stats(sw);
    out.switchDesignBy = Object.fromEntries(Object.entries(swBy).map(([k, v]) => [k, stats(v)]));
    await h.chooseDesign(page, DEFAULT_DESIGN);
  }
  await h.close(page).catch(() => {});
  await page.close();
  return out;
}

function printTiming(t, base) {
  const fmt = (s) => s ? `median ${s.median} ms  p90 ${s.p90}  min ${s.min}  max ${s.max}  (n=${s.n})` : "n/a";
  const delta = (s, b) => (s && b ? `   Δ median ${(s.median - b.median >= 0 ? "+" : "")}${Math.round((s.median - b.median) * 10) / 10} ms vs baseline` : "");
  const bt = base && base.timing ? base.timing : {};
  console.log("\nTiming");
  console.log(`  open (cold, after page load)  ${fmt(t.openCold)}${delta(t.openCold, bt.openCold)}`);
  console.log(`  open (warm, repeat toggle)    ${fmt(t.openWarm)}${delta(t.openWarm, bt.openWarm)}`);
  if (t.openWarmByDesign) {
    for (const [d, s] of Object.entries(t.openWarmByDesign)) {
      console.log(`    open warm · ${d.padEnd(10)}  ${fmt(s)}${delta(s, bt.openWarm)}`);
    }
  }
  if (t.switchDesign) {
    console.log(`  design switch (all)           ${fmt(t.switchDesign)}`);
    for (const [d, s] of Object.entries(t.switchDesignBy)) console.log(`    switch → ${d.padEnd(10)}  ${fmt(s)}`);
  }
}

// ---------------------------------------------------------------- main
async function main() {
  let ext;
  if (OPTS.ref) ext = extensionFromRef(OPTS.ref);
  else {
    const dir = path.resolve(OPTS.ext || path.join(repo, "extension"));
    ext = { dir, label: OPTS.ext ? dir : "working tree extension/" };
  }
  if (!fs.existsSync(path.join(ext.dir, "manifest.json"))) throw new Error("no manifest.json in " + ext.dir);

  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}`;
  const h = new Harness();
  let timingOut = null;
  const startedAt = new Date().toISOString();
  try {
    await h.start(ext.dir);
    console.log(`Rapidplay extension test — ${ext.label}`);
    console.log(`Chrome ${h.version} · ${OPTS.headful ? "headful" : "headless"} · profile ${h.profile}\n`);
    if (!OPTS.skipSmoke) await smoke(h, base);
    if (flag("--regressions")) {
      const { regressions } = await import("./regressions.mjs");
      await regressions(h, base, check, DESIGNS, opt("--shard", "1/1").split("/").map(Number));
    }
    if (!OPTS.skipTiming) {
      const probe = await h.openPage(`${base}/media.html`);
      await h.open(probe);
      const hasDesign = Boolean(await h.q(probe, (r) => r.querySelector("#ps-design")));
      await h.close(probe);
      await probe.close();
      timingOut = await timing(h, base, hasDesign);
    }
  } finally {
    await h.stop();
    server.close();
  }

  const failed = results.filter((r) => r.status === "FAIL");
  const passed = results.filter((r) => r.status === "PASS");
  const skipped = results.filter((r) => r.status === "SKIP");
  let baseline = null;
  if (OPTS.baseline) {
    try { baseline = JSON.parse(fs.readFileSync(OPTS.baseline, "utf8")); } catch (e) { console.log(`(baseline unreadable: ${e.message})`); }
  }
  if (timingOut) printTiming(timingOut, baseline);
  console.log(`\n${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
  const report = {
    startedAt, extension: ext.label, chrome: h.version, headless: !OPTS.headful,
    runs: OPTS.runs, results, timing: timingOut
  };
  const jsonPath = OPTS.json ? path.resolve(OPTS.json) : path.join(os.tmpdir(), `rapidplay-ext-${Date.now()}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  console.log(`report: ${jsonPath}`);
  return failed.length ? 1 : 0;
}

main()
  .then((code) => { cleanupTemps(); process.exit(code); })
  .catch((err) => { console.error("harness error:", err); cleanupTemps(); process.exit(2); });
