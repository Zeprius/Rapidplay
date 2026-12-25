// Rapidplay benchmark. Run with Node >=22 and the tools' puppeteer-core.
//   node design/tools/benchmark.mjs --quick --json quick.json
//   node design/tools/benchmark.mjs --ext ./extension --runs 12 --baseline quick.json
//   node design/tools/benchmark.mjs --sizes-only
// CHROME overrides the installed browser. "Cold" means first use in a fresh
// document, with the browser, extension worker and OS caches already running.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";

const DESIGNS = ["modern", "instrument", "capsule", "paper", "shuttle", "porcelain", "slip"];
const RATE = 1.75;
const byDesign = (fn, designs = DESIGNS) => Object.fromEntries(designs.map(d => [d, fn(d)]));

function options() {
  const { values } = parseArgs({ options: {
    ext: { type: "string" }, runs: { type: "string" }, quick: { type: "boolean" },
    "sizes-only": { type: "boolean" }, json: { type: "string" }, baseline: { type: "string" }
  } });
  const runs = Number(values.runs ?? (values.quick ? 6 : 12));
  if (!Number.isSafeInteger(runs) || runs < 1) throw Error("--runs must be a positive integer");
  const ext = path.resolve(values.ext ?? fileURLToPath(new URL("../../extension", import.meta.url)));
  if (!fs.existsSync(path.join(ext, "manifest.json"))) throw Error("No manifest.json in " + ext);
  return { ...values, ext, runs, cold: Math.max(3, Math.ceil(runs / 3)) };
}

// Build an actual ZIP32 in memory. Fixed DOS date (1980-01-01), UTF-8 paths,
// raw DEFLATE, no directory entries, timestamps, extra fields or descriptors.
function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const { name, raw, compressed } of entries) {
    const filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    central.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function category(name) {
  if (name === "manifest.json") return "manifest";
  if (name.startsWith("icons/")) return "icons";
  if (/\.(woff2?|otf|ttf)$/i.test(name)) return "fonts";
  if (/license|ofl|copying/i.test(name)) return "licenses";
  if (name.endsWith(".js")) return "js";
  if (name.endsWith(".css")) return "css";
  return "other";
}

function sizes(ext) {
  const entries = fs.readdirSync(ext, { recursive: true })
    .filter(name => fs.statSync(path.join(ext, name)).isFile())
    .map(name => name.split(path.sep).join("/")).sort()
    .map(name => {
      const raw = fs.readFileSync(path.join(ext, name));
      return { name, raw, compressed: deflateRawSync(raw, { level: 9 }) };
    });
  const categories = {};
  let totalUncompressedBytes = 0;
  const files = entries.map(({ name, raw, compressed }) => {
    const totals = categories[category(name)] ??= { rawBytes: 0, deflateBytes: 0 };
    totals.rawBytes += raw.length;
    totals.deflateBytes += compressed.length;
    totalUncompressedBytes += raw.length;
    return { path: name, rawBytes: raw.length, deflateBytes: compressed.length };
  });
  function resource(name) {
    const file = files.find(f => f.path === "content/" + name);
    if (!file) throw Error("Missing content/" + name);
    return file;
  }
  const bundled = entries.find(e => e.name === "content/styles/designs.css");
  const sections = {};
  if (bundled) {
    const text = bundled.raw.toString("utf8");
    const re = /\/\*@design:([a-z-]+)\*\//g;
    const marks = [];
    let m;
    while ((m = re.exec(text))) marks.push({ id: m[1], start: m.index + m[0].length, at: m.index });
    for (let i = 0; i < marks.length; i++) {
      const slice = Buffer.from(text.slice(marks[i].start, marks[i + 1]?.at ?? text.length).trim());
      sections[marks[i].id] = { rawBytes: slice.length, deflateBytes: deflateRawSync(slice, { level: 9 }).length };
    }
  }
  const designs = byDesign(d => {
    const modern = d === "modern";
    const css = modern ? resource("overlay.css") : (sections[d] || resource("styles/" + d + ".css"));
    const font = d === "paper" ? "serif" : ["instrument", "shuttle", "slip"].includes(d) ? "mono" : null;
    const fontBytes = font ? resource("fonts/" + font + ".woff2").rawBytes : 0;
    const sharedCssBytes = modern ? 0 : (sections.shared?.rawBytes ?? resource("styles/shared.css").rawBytes);
    const designsJsBytes = modern ? 0 : resource("designs.js").rawBytes;
    return {
      ownCssBytes: css.rawBytes, ownCssDeflateBytes: css.deflateBytes,
      fontBytes, sharedCssBytes, designsJsBytes,
      totalDesignBundleBytes: css.rawBytes + fontBytes + sharedCssBytes + designsJsBytes
    };
  });
  return { totalUncompressedBytes, totalZipBytes: zip(entries).length,
    fileCount: files.length, categories, files, designs };
}

function stats(samples) {
  if (!samples.length || !samples.every(x => Number.isFinite(x) && x >= 0)) {
    throw Error("Invalid samples: " + samples.join(", "));
  }
  const xs = [...samples].sort((a, b) => a - b);
  const n = xs.length;
  const round = x => Number(x.toFixed(4));
  return { median: round((xs[Math.floor((n - 1) / 2)] + xs[Math.floor(n / 2)]) / 2),
    p90: round(xs[Math.ceil(n * 0.9) - 1]), min: round(xs[0]), max: round(xs[n - 1]), n };
}

function findChrome() {
  const exe = [
    process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(os.homedir(), "AppData/Local/Google/Chrome/Application/chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"
  ].find(p => p && fs.existsSync(p));
  if (!exe) throw Error("Set CHROME to the path of an installed Chrome executable");
  return exe;
}

function mediaServer() {
  // Ten seconds of mono PCM silence. The video stays muted and loops.
  const wav = Buffer.alloc(44 + 160000);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  return http.createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/media.wav") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      const start = Number(range?.[1] || 0);
      const end = Math.min(Number(range?.[2] || wav.length - 1), wav.length - 1);
      if (start > end) return res.writeHead(416).end();
      if (range) res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + wav.length);
      res.writeHead(range ? 206 : 200, { "Content-Type": "audio/wav",
        "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
      res.end(wav.subarray(start, end + 1));
    } else if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Rapidplay benchmark</title><body></body>");
    } else res.writeHead(204).end();
  });
}

async function attachRoot({ cdp }) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (node.attributes?.some((v, i, a) => i % 2 === 0 && v === "id" && a[i + 1] === "ps-root")) {
      const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: node.backendNodeId });
      await cdp.send("Runtime.callFunctionOn", { objectId: object.objectId,
        functionDeclaration: "function() { window.__rpRoot = this; }" });
      await cdp.send("Runtime.releaseObject", { objectId: object.objectId });
      return;
    }
    pending.push(...(node.children || []), ...(node.shadowRoots || []));
  }
  throw Error("Missing #ps-root inside the open dialog");
}

// Run small observation probes in the existing content-script world. Chrome's
// dom API can inspect each new closed shadow synchronously on the open mutation.
// Control events themselves are sent from the main world via the pierced root.
async function isolated({ cdp, contextId }, fn, ...args) {
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
    contextId, expression: "(" + fn + ")(..." + JSON.stringify(args) + ")",
    awaitPromise: true, returnByValue: true
  });
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}

async function freshPage(h, { design = "modern", expanded = false } = {}) {
  await h.sw.evaluate(async (panelDesign, panelExpanded, globalSpeed) => {
    await chrome.storage.local.set({ settings: { panelDesign, panelExpanded }, paused: false });
    // Earlier interactions change the global speed, and inject() waits for RATE.
    await chrome.storage.session.set({ globalSpeed, siteOverrides: {} });
  }, design, expanded, RATE);
  const page = await h.browser.newPage();
  const cdp = await page.createCDPSession();
  const tab = { page, cdp, sw: h.sw };
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.origin === "chrome-extension://" + h.id) tab.contextId = context.id;
  });
  await cdp.send("Runtime.enable");
  // The controller consumes keydown in window capture. Register before it loads.
  await page.evaluateOnNewDocument(() => {
    window.addEventListener("keydown", e => window.__rpKey?.(e), true);
  });
  await page.goto(h.url, { waitUntil: "load" });
  await page.bringToFront();
  if (!tab.contextId) throw Error("Rapidplay isolated world not found");
  tab.id = await h.sw.evaluate(async () => {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!active) throw Error("No active benchmark tab");
    // REQUEST_HOST stays empty until detector.js finishes its initial pause read.
    for (let i = 0; i < 100; i++) {
      const reply = await chrome.tabs.sendMessage(active.id, { type: "REQUEST_HOST" });
      if (reply?.hostname === "127.0.0.1") return active.id;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error("Detector did not start");
  });
  return tab;
}

async function inject({ page }) {
  const elapsed = await page.evaluate(rate => new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.muted = video.autoplay = video.loop = true;
    const timeout = setTimeout(() => reject(Error("Timed out applying " + rate + "x")), 6000);
    video.onerror = () => reject(Error("WAV playback failed"));
    video.onratechange = () => {
      if (video.playbackRate !== rate) return;
      const end = performance.now();
      clearTimeout(timeout);
      video.onratechange = null;
      resolve(end - start);
    };
    const start = performance.now();
    video.src = "/media.wav";
    document.body.append(video);
  }), RATE);
  await page.waitForFunction(rate => {
    const v = document.querySelector("video");
    return v.readyState >= 2 && !v.paused && v.playbackRate === rate;
  }, { timeout: 5000 }, RATE);
  return elapsed;
}


// Arm before sending. The end stamp is taken in the observer, before CDP
// returns anything. Only the explicitly labelled paint sample waits one frame.
async function toggle(tab, opening, design, paint = false) {
  if (tab.toggled) await sleep(300);
  await isolated(tab, (opening, design, paint) => {
    const dialog = () => document.querySelector("dialog[data-ps-host][data-ps-open][open]");
    if (!!dialog() === opening) throw Error("Unexpected initial dialog state");
    window.__rpToggle = new Promise(resolve => {
      let shadowObserver = null;
      const done = (payload) => {
        observer.disconnect();
        shadowObserver?.disconnect();
        clearTimeout(timeout);
        resolve(payload);
      };
      const timeout = setTimeout(() => {
        done({ error: "Timed out on " + (opening ? "open " + design : "close") });
      }, 6000);
      const check = () => {
        const host = dialog();
        if (!!host !== opening) return;
        if (opening && design) {
          const mount = host.querySelector("[data-ps-mount]");
          const shadow = mount && chrome.dom.openOrClosedShadowRoot(mount);
          const root = shadow?.getElementById("ps-root");
          if (!root) return;
          if (root.dataset.design !== design) {
            if (!shadowObserver) {
              shadowObserver = new MutationObserver(check);
              shadowObserver.observe(root, { attributes: true, attributeFilter: ["data-design"] });
            }
            return;
          }
        }
        const end = performance.timeOrigin + performance.now();
        observer.disconnect();
        shadowObserver?.disconnect();
        clearTimeout(timeout);
        if (paint) requestAnimationFrame(() => resolve({ end, frame: performance.timeOrigin + performance.now() }));
        else resolve({ end });
      };
      const observer = new MutationObserver(check);
      observer.observe(document, { childList: true, subtree: true,
        attributes: true, attributeFilter: ["data-ps-open", "open"] });
    });
  }, opening, design, paint);
  const start = await tab.sw.evaluate(id => {
    const t = performance.timeOrigin + performance.now();
    chrome.tabs.sendMessage(id, { type: "TOGGLE_OVERLAY", source: "action" }).catch(() => {});
    return t;
  }, tab.id);
  const result = await isolated(tab, () => window.__rpToggle);
  if (result.error) throw Error(result.error);
  tab.toggled = true;
  return { ms: Math.max(0, result.end - start), ...(paint && { paint: Math.max(0, result.frame - start) }) };
}

// Panel open schedules a GET_STATE refresh. For interactions, let that reply
// settle before changing controls so it cannot roll back a sample.
async function preparePanel(tab, design) {
  await inject(tab);
  await toggle(tab, true, design);
  await attachRoot(tab);
  await sleep(120);
}

// Keep storage writes ordered and well below the worker's 40 messages/sec
// limit. These checks and pacing are outside the timed event handlers.
async function saved(tab, key, value) {
  await sleep(65);
  await tab.sw.evaluate(async (key, value) => {
    for (let i = 0; i < 100; i++) {
      const { paused, settings } = await chrome.storage.local.get(["paused", "settings"]);
      if ((key === "paused" ? paused : settings?.[key]) === value) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error("Storage did not settle: " + key + "=" + value);
  }, key, value);
}

async function switchDesign(tab, design) {
  const ms = await tab.page.evaluate(design => new Promise((resolve, reject) => {
    const root = window.__rpRoot;
    const radio = root.querySelector('#ps-design [data-choice="' + design + '"]');
    if (root.dataset.design === design || root.querySelector("#ps-settings").inert) {
      throw Error("Cannot switch from " + root.dataset.design + " to " + design);
    }
    let start;
    const observer = new MutationObserver(() => {
      if (root.dataset.design !== design || radio.getAttribute("aria-checked") !== "true") return;
      const end = performance.now();
      observer.disconnect();
      clearTimeout(timeout);
      resolve(end - start);
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(Error("Design did not mount: " + design));
    }, 5000);
    observer.observe(root, { attributes: true, attributeFilter: ["data-design"] });
    observer.observe(radio, { attributes: true, attributeFilter: ["aria-checked"] });
    root.addEventListener("click", () => { start = performance.now(); }, { capture: true, once: true });
    radio.click();
  }), design);
  await saved(tab, "panelDesign", design);
  return ms;
}

// These controls apply their state synchronously. Read it immediately after
// dispatch, before queued ratechange events, timers or animation callbacks.
async function click(tab, kind, value) {
  const ms = await tab.page.evaluate((kind, value) => {
    const root = window.__rpRoot;
    const video = document.querySelector("video");
    const selector = {
      preset: '#ps-presets [data-speed="' + value + '"]',
      settings: "#ps-settings-toggle", power: "#ps-power"
    }[kind];
    const button = root.querySelector(selector);
    const done = () => {
      if (kind === "preset") return video.playbackRate === value;
      if (kind === "settings") return button.getAttribute("aria-expanded") === String(value)
        && root.querySelector("#ps-settings").inert === !value;
      return button.getAttribute("aria-pressed") === String(value)
        && video.playbackRate === (value ? 1 : 1.75);
    };
    if (done()) throw Error("Already at " + selector + "=" + value);
    let start;
    root.addEventListener("click", () => { start = performance.now(); }, { capture: true, once: true });
    button.click();
    if (!done()) throw Error("Click did not update " + selector + "=" + value);
    return performance.now() - start;
  }, kind, value);
  if (kind !== "preset") await saved(tab, kind === "settings" ? "panelExpanded" : "paused", value);
  return ms;
}

async function hotkey({ page }, key) {
  await page.evaluate(key => {
    const v = document.querySelector("video");
    const expected = v.playbackRate + (key === "z" ? -0.25 : 0.25);
    window.__rpStep = new Promise(resolve => {
      let start;
      window.__rpKey = e => {
        if (e.key === key) start = performance.now();
      };
      function check() {
        if (start !== undefined && v.playbackRate === expected) finish(performance.now() - start);
      }
      function finish(ms) {
        clearTimeout(timer);
        observer.disconnect();
        v.removeEventListener("ratechange", check);
        delete window.__rpKey;
        resolve(ms);
      }
      // Check as soon as the key handler's synchronous UI changes are delivered.
      const observer = new MutationObserver(check);
      observer.observe(window.__rpRoot, { attributes: true, childList: true, subtree: true });
      v.addEventListener("ratechange", check);
      const timer = setTimeout(() => finish(null), 3000);
    });
  }, key);
  await page.keyboard.press(key);
  const ms = await page.evaluate(() => window.__rpStep);
  if (ms === null) throw Error("Hotkey did not step playbackRate: " + key);
  return ms;
}

async function inputs({ page }, kind, runs) {
  return page.evaluate((kind, runs) => {
    const root = window.__rpRoot;
    const input = root.querySelector("#ps-" + kind);
    const panel = root.querySelector("#ps-panel");
    const video = document.querySelector("video");
    const readout = root.querySelector("#ps-readout");
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const value = kind === "slider" ? (130 + i % 50) / 100
        : kind === "hue" ? 10 + i % 170 : (55 + i % 30) / 100;
      input.value = String(value);
      const event = new Event("input", { bubbles: true, composed: true });
      const start = performance.now();
      input.dispatchEvent(event);
      const ok = kind === "slider"
        ? video.playbackRate === value && parseFloat(readout.textContent) === value
        : Number(panel.style.getPropertyValue(kind === "hue" ? "--ps-hue" : "--ps-alpha")) === value;
      samples.push(performance.now() - start);
      if (!ok) throw Error("Input did not apply " + kind + "=" + value);
    }
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return samples;
  }, kind, runs);
}

async function scopeSwitch(tab, scope) {
  // Timestamp the matching commit in the worker, avoiding a polling interval
  // or an extra CDP/storage round-trip in the measured time.
  await tab.sw.evaluate((id, scope) => {
    self.__rpCommit = new Promise(resolve => {
      const timer = setTimeout(() => finish(null), 4000);
      function finish(t) {
        clearTimeout(timer);
        chrome.storage.onChanged.removeListener(changed);
        resolve(t);
      }
      function changed(changes, area) {
        if (area !== "session") return;
        const ok =
          changes.tabScopes?.newValue?.[id] === scope ||
          (scope === "tab" && changes.tabOverrides?.newValue?.[id] != null) ||
          (scope === "site" && changes.siteOverrides?.newValue && Object.keys(changes.siteOverrides.newValue).length > 0) ||
          (scope === "global" && (
            (changes.siteOverrides?.newValue && Object.keys(changes.siteOverrides.newValue).length === 0) ||
            (changes.tabOverrides && changes.tabOverrides.newValue?.[id] == null)
          ));
        if (ok) finish(performance.timeOrigin + performance.now());
      }
      chrome.storage.onChanged.addListener(changed);
    });
  }, tab.id, scope);
  const { start, ui } = await tab.page.evaluate(scope => {
    const root = window.__rpRoot;
    const button = root.querySelector('#ps-scope [data-scope="' + scope + '"]');
    const pressed = () => button.getAttribute("aria-pressed") === "true";
    if (pressed()) throw Error("Scope already " + scope);
    let start;
    root.addEventListener("click", () => { start = performance.timeOrigin + performance.now(); },
      { capture: true, once: true });
    button.click();
    if (!pressed()) throw Error("Scope did not update: " + scope);
    return { start, ui: performance.timeOrigin + performance.now() };
  }, scope);
  const commit = await tab.sw.evaluate(() => self.__rpCommit);
  if (commit === null) throw Error("No session write for " + scope);
  await sleep(75);
  return Math.max(0, Math.max(ui, commit) - start);
}

async function churn({ page }, runs) {
  return page.evaluate(async runs => {
    const samples = [];
    const nodes = Array.from({ length: 500 }, () => {
      const div = document.createElement("div");
      div.append(document.createElement("span"));
      div.firstChild.textContent = "text";
      return div;
    });
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      for (let j = 0; j < nodes.length; j += 50) {
        for (let k = j; k < j + 50; k++) document.body.append(nodes[k]);
        await Promise.resolve(); // let the extension process connected nodes
        for (let k = j; k < j + 50; k++) nodes[k].remove();
        await Promise.resolve(); // include removal observer cost
      }
      samples.push(performance.now() - start);
    }
    return samples;
  }, runs);
}


async function swRpc(tab, runs) {
  const getSamples = [], setSamples = [];
  for (let i = 0; i < runs; i++) {
    const g = await isolated(tab, async () => {
      const t0 = performance.now();
      const res = await chrome.runtime.sendMessage({ type: "GET_STATE", hasMedia: true });
      const dt = performance.now() - t0;
      if (!res || res.error) throw Error("GET_STATE failed: " + JSON.stringify(res));
      return dt;
    });
    getSamples.push(g);
    await sleep(60);
    const rate = i % 2 ? 1.5 : 1.75;
    const s = await isolated(tab, async (speed) => {
      const t0 = performance.now();
      const res = await chrome.runtime.sendMessage({ type: "SET_SPEED", speed, scope: "global", hasMedia: true });
      const dt = performance.now() - t0;
      if (!res || res.error) throw Error("SET_SPEED failed: " + JSON.stringify(res));
      return dt;
    }, rate);
    setSamples.push(s);
    await sleep(60);
  }
  await tab.sw.evaluate(rate => chrome.storage.session.set({ globalSpeed: rate }), RATE);
  return { get_state: stats(getSamples), set_speed: stats(setSamples) };
}

async function benchmark(h, { runs, cold }) {
  const timing = {};
  const media = [], withMedia = [], paint = [], empty = [], mediaHeap = [], heap = [];
  console.error("Cold loads and DOM overhead");
  for (let i = 0; i < cold; i++) {
    const tab = await freshPage(h);
    await tab.cdp.send("Performance.enable");
    media.push(await inject(tab));
    const { metrics: mBefore } = await tab.cdp.send("Performance.getMetrics");
    mediaHeap.push(mBefore.find(m => m.name === "JSHeapUsedSize").value / 1024);
    const open = await toggle(tab, true, null, true);
    withMedia.push(open.ms);
    paint.push(open.paint);
    const { metrics } = await tab.cdp.send("Performance.getMetrics");
    heap.push(metrics.find(m => m.name === "JSHeapUsedSize").value / 1024);
    await tab.page.close();

    const noMedia = await freshPage(h);
    empty.push((await toggle(noMedia, true)).ms);
    await noMedia.page.close();
  }
  timing.load_media_cold = stats(media);
  timing.load_panel_cold_media = stats(withMedia);
  timing.load_panel_cold_media_paint = stats(paint);
  timing.load_panel_cold_no_media = stats(empty);
  const overhead = await freshPage(h);
  timing.dom_churn_detector_ms = stats(await churn(overhead, runs));
  await inject(overhead);
  timing.dom_churn_controller_ms = stats(await churn(overhead, runs));
  const rpc = await swRpc(overhead, runs);
  timing.sw_rpc_get_state = rpc.get_state;
  timing.sw_rpc_set_speed = rpc.set_speed;
  await overhead.page.close();

  console.error("First and cached design switches");
  const first = byDesign(() => [], DESIGNS.slice(1));
  for (let i = 0; i < cold; i++) {
    for (const design of DESIGNS.slice(1)) {
      const tab = await freshPage(h, { expanded: true });
      await preparePanel(tab, "modern");
      first[design].push(await switchDesign(tab, design));
      await tab.page.close();
    }
  }
  timing.switch_design_cold_by_design = byDesign(d => stats(first[d]), DESIGNS.slice(1));
  const switching = await freshPage(h, { expanded: true });
  await preparePanel(switching, "modern");
  for (const d of DESIGNS.slice(1)) await switchDesign(switching, d);
  const warm = byDesign(() => []);
  for (let i = 0; i < runs; i++) {
    for (const d of DESIGNS) warm[d].push(await switchDesign(switching, d));
  }
  await switching.page.close();
  timing.switch_design_warm_by_design = byDesign(d => stats(warm[d]));
  timing.switch_design_warm_all = stats(Object.values(warm).flat());

  console.error("Feature interactions");
  const controls = await freshPage(h);
  await preparePanel(controls, "modern");
  const scopes = [], settingsOpen = [], settingsClose = [], presets = [], keys = [];
  for (let i = 0; i < runs; i++) scopes.push(await scopeSwitch(controls, ["tab", "site", "global"][i % 3]));
  for (let i = 0; i < runs; i++) {
    settingsOpen.push(await click(controls, "settings", true));
    settingsClose.push(await click(controls, "settings", false));
  }
  await click(controls, "settings", true);
  timing.appearance_hue_input = stats(await inputs(controls, "hue", runs));
  await sleep(75);
  timing.appearance_opacity_input = stats(await inputs(controls, "opacity", runs));
  await click(controls, "settings", false);
  for (let i = 0; i < runs; i++) presets.push(await click(controls, "preset", i % 2 ? 2 : 1.5));
  for (let i = 0; i < runs; i++) keys.push(await hotkey(controls, i % 2 ? "c" : "z"));
  timing.speed_slider_input = stats(await inputs(controls, "slider", runs));
  timing.speed_preset_click = stats(presets);
  timing.speed_hotkey_step = stats(keys);
  timing.scope_switch = stats(scopes);
  timing.settings_toggle_open = stats(settingsOpen);
  timing.settings_toggle_close = stats(settingsClose);
  await controls.page.close();

  // A dedicated tab with a non-canvas design avoids Modern's powerBusy lock.
  const power = await freshPage(h, { design: "capsule" });
  await preparePanel(power, "capsule");
  const pause = [], resume = [];
  for (let i = 0; i < runs; i++) {
    pause.push(await click(power, "power", true));
    resume.push(await click(power, "power", false));
  }
  timing.pause_toggle = stats(pause);
  timing.resume_toggle = stats(resume);
  await power.page.close();

  const opens = byDesign(() => []), closes = byDesign(() => []);
  const nodes = {};
  for (const d of DESIGNS) {
    console.error("Warm open/close: " + d);
    const tab = await freshPage(h, { design: d });
    await preparePanel(tab, d);
    const count = () => tab.page.evaluate(() => window.__rpRoot.querySelectorAll("*").length);
    const collapsed = await count();
    await click(tab, "settings", true);
    nodes[d] = { collapsed, expanded: await count() };
    await click(tab, "settings", false);
    await toggle(tab, false);
    for (let i = 0; i < runs; i++) {
      opens[d].push((await toggle(tab, true, d)).ms);
      closes[d].push((await toggle(tab, false)).ms);
    }
    await tab.page.close();
  }
  timing.open_warm_by_design = byDesign(d => stats(opens[d]));
  timing.open_warm_all = stats(Object.values(opens).flat());
  timing.close_warm_by_design = byDesign(d => stats(closes[d]));
  timing.close_warm_all = stats(Object.values(closes).flat());
  return { timing, shadow_dom_nodes_by_design: nodes, js_heap_media_only_kb: stats(mediaHeap), js_heap_used_kb: stats(heap) };
}

async function chromium(opts) {
  const { default: puppeteer } = await import("puppeteer-core");
  const server = mediaServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "rapidplay-bench-"));
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    browser = await puppeteer.launch({
      executablePath: findChrome(), headless: true, pipe: true, userDataDir: profile,
      defaultViewport: { width: 1280, height: 860 },
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging", "--autoplay-policy=no-user-gesture-required",
        "--no-first-run", "--no-default-browser-check", "--window-size=1280,960",
        "--disable-features=HttpsUpgrades"]
    });
    const scratch = await browser.newPage();
    const connection = (await scratch.createCDPSession()).connection();
    const { id } = await connection.send("Extensions.loadUnpacked", { path: opts.ext });
    await scratch.close();
    const target = await browser.waitForTarget(t => t.type() === "service_worker"
      && t.url().startsWith("chrome-extension://" + id + "/"), { timeout: 10000 });
    const sw = await target.worker();
    for (let i = 0; i < 50; i++) {
      const ready = await sw.evaluate(() => typeof chrome !== "undefined" && Boolean(chrome.storage?.session)).catch(() => false);
      if (ready) break;
      await sleep(50);
    }
    await sw.evaluate(rate => chrome.storage.session.set({ globalSpeed: rate }), RATE);
    const url = "http://127.0.0.1:" + server.address().port + "/";
    return { chrome: await browser.version(), runs: opts.runs, coldRuns: opts.cold,
      ...await benchmark({ browser, sw, id, url }, opts) };
  } finally {
    try {
      await browser?.close();
    } finally {
      server.close();
      server.closeAllConnections();
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
}

function fmtBytes(n) {
  return `${n.toLocaleString("en-US")} B (${(n / 1024).toFixed(2)} KB)`;
}

function fmtDelta(cur, base, unit) {
  if (base == null || !Number.isFinite(base)) return "";
  const diff = cur - base;
  const pct = base !== 0 ? (diff / base) * 100 : 0;
  const sign = diff > 0 ? "+" : "";
  const val = unit === "B" ? `${sign}${Math.round(diff)} B` : `${sign}${diff.toFixed(2)} ${unit}`;
  return `  [Δ ${val} (${sign}${pct.toFixed(1)}%)]`;
}

function printSizes(s, b) {
  console.log("\n=== EXTENSION SIZE METRICS ===");
  console.log(`  Total uncompressed: ${fmtBytes(s.totalUncompressedBytes)} (${s.fileCount} files)${fmtDelta(s.totalUncompressedBytes, b?.totalUncompressedBytes, "B")}`);
  console.log(`  Total ZIP (def-9):  ${fmtBytes(s.totalZipBytes)}${fmtDelta(s.totalZipBytes, b?.totalZipBytes, "B")}`);
  console.log("\n  By category:");
  for (const [cat, v] of Object.entries(s.categories).sort((a, c) => c[1].rawBytes - a[1].rawBytes)) {
    const bv = b?.categories?.[cat];
    console.log(`    ${cat.padEnd(10)} raw ${String(v.rawBytes).padStart(7)} B  deflate ${String(v.deflateBytes).padStart(6)} B${fmtDelta(v.rawBytes, bv?.rawBytes, "B")}`);
  }
  console.log("\n  By design (own CSS + shared CSS + font + designs.js):");
  for (const d of DESIGNS) {
    const v = s.designs[d];
    const bv = b?.designs?.[d];
    console.log(`    ${d.padEnd(11)} ownCSS ${String(v.ownCssBytes).padStart(6)} B (def ${String(v.ownCssDeflateBytes).padStart(5)} B)  font ${String(v.fontBytes).padStart(5)} B  bundle ${String(v.totalDesignBundleBytes).padStart(6)} B${fmtDelta(v.totalDesignBundleBytes, bv?.totalDesignBundleBytes, "B")}`);
  }
  console.log("\n  Per file:");
  for (const f of [...s.files].sort((a, c) => c.rawBytes - a.rawBytes)) {
    const bf = b?.files?.find(x => x.path === f.path);
    console.log(`    ${f.path.padEnd(36)} ${String(f.rawBytes).padStart(7)} B  (def ${String(f.deflateBytes).padStart(6)} B)${fmtDelta(f.rawBytes, bf?.rawBytes, "B")}`);
  }
}

function printTiming(t, bt, nodes, bNodes, heap, bHeap, mediaHeap, bMediaHeap) {
  const row = (label, s, bs) => {
    if (!s) return;
    console.log(`  ${label.padEnd(34)} med ${s.median.toFixed(2).padStart(7)} ms  p90 ${s.p90.toFixed(2).padStart(7)} ms  [min ${s.min.toFixed(2)}, max ${s.max.toFixed(2)}, n=${s.n}]${fmtDelta(s.median, bs?.median, "ms")}`);
  };
  console.log("\n=== LOADING & RUNTIME OVERHEAD ===");
  row("load_media_cold", t.load_media_cold, bt?.load_media_cold);
  row("load_panel_cold_media", t.load_panel_cold_media, bt?.load_panel_cold_media);
  row("load_panel_cold_media_paint", t.load_panel_cold_media_paint, bt?.load_panel_cold_media_paint);
  row("load_panel_cold_no_media", t.load_panel_cold_no_media, bt?.load_panel_cold_no_media);
  row("dom_churn_detector_ms", t.dom_churn_detector_ms, bt?.dom_churn_detector_ms);
  row("dom_churn_controller_ms", t.dom_churn_controller_ms, bt?.dom_churn_controller_ms);
  row("sw_rpc_get_state", t.sw_rpc_get_state, bt?.sw_rpc_get_state);
  row("sw_rpc_set_speed", t.sw_rpc_set_speed, bt?.sw_rpc_set_speed);

  console.log("\n=== PANEL OPEN / CLOSE (WARM) ===");
  row("open_warm_all", t.open_warm_all, bt?.open_warm_all);
  for (const d of DESIGNS) row(`  open_warm · ${d}`, t.open_warm_by_design?.[d], bt?.open_warm_by_design?.[d]);
  row("close_warm_all", t.close_warm_all, bt?.close_warm_all);
  for (const d of DESIGNS) row(`  close_warm · ${d}`, t.close_warm_by_design?.[d], bt?.close_warm_by_design?.[d]);

  console.log("\n=== DESIGN SWITCHING (UNDERLYING) ===");
  for (const d of DESIGNS.slice(1)) row(`  switch_cold · ${d}`, t.switch_design_cold_by_design?.[d], bt?.switch_design_cold_by_design?.[d]);
  row("switch_design_warm_all", t.switch_design_warm_all, bt?.switch_design_warm_all);
  for (const d of DESIGNS) row(`  switch_warm · ${d}`, t.switch_design_warm_by_design?.[d], bt?.switch_design_warm_by_design?.[d]);

  console.log("\n=== FEATURE & SPEED SWITCHING (UNDERLYING) ===");
  row("speed_preset_click", t.speed_preset_click, bt?.speed_preset_click);
  row("speed_hotkey_step", t.speed_hotkey_step, bt?.speed_hotkey_step);
  row("speed_slider_input", t.speed_slider_input, bt?.speed_slider_input);
  row("scope_switch", t.scope_switch, bt?.scope_switch);
  row("settings_toggle_open", t.settings_toggle_open, bt?.settings_toggle_open);
  row("settings_toggle_close", t.settings_toggle_close, bt?.settings_toggle_close);
  row("pause_toggle", t.pause_toggle, bt?.pause_toggle);
  row("resume_toggle", t.resume_toggle, bt?.resume_toggle);
  row("appearance_hue_input", t.appearance_hue_input, bt?.appearance_hue_input);
  row("appearance_opacity_input", t.appearance_opacity_input, bt?.appearance_opacity_input);

  console.log("\n=== DOM NODES & MEMORY ===");
  if (mediaHeap) console.log(`  js_heap_media_only_kb              med ${mediaHeap.median.toFixed(1).padStart(7)} KB${fmtDelta(mediaHeap.median, bMediaHeap?.median, "KB")}`);
  if (heap) console.log(`  js_heap_used_kb                    med ${heap.median.toFixed(1).padStart(7)} KB${fmtDelta(heap.median, bHeap?.median, "KB")}`);
  if (nodes) {
    for (const d of DESIGNS) {
      const n = nodes[d], bn = bNodes?.[d];
      console.log(`  nodes · ${d.padEnd(11)} collapsed ${String(n.collapsed).padStart(4)}  expanded ${String(n.expanded).padStart(4)}${bn ? `  [Δ ${n.collapsed - bn.collapsed}/${n.expanded - bn.expanded}]` : ""}`);
    }
  }
}

async function main() {
  const opts = options();
  const baseline = opts.baseline ? JSON.parse(fs.readFileSync(path.resolve(opts.baseline), "utf8")) : null;
  const sizeReport = sizes(opts.ext);
  printSizes(sizeReport, baseline?.sizes);

  const report = {
    startedAt: new Date().toISOString(),
    ext: opts.ext,
    sizes: sizeReport
  };

  if (!opts["sizes-only"]) {
    const perf = await chromium(opts);
    Object.assign(report, perf);
    printTiming(perf.timing, baseline?.timing, perf.shadow_dom_nodes_by_design, baseline?.shadow_dom_nodes_by_design, perf.js_heap_used_kb, baseline?.js_heap_used_kb, perf.js_heap_media_only_kb, baseline?.js_heap_media_only_kb);
  }

  if (opts.json) {
    const outPath = path.resolve(opts.json);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`\nSaved JSON report to ${outPath}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
