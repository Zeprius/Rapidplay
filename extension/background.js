import { PlaybackSpeed as PS } from "./shared/defaults.js";

const MESSAGE_TYPES = new Set([
  "MEDIA_IN_TAB", "MEDIA_GONE", "GET_STATE", "SET_SPEED", "SET_SCOPE",
  "SAVE_SETTINGS", "SET_PAUSED", "TOGGLE_OVERLAY_FROM_FRAME",
  "PANEL_OPEN", "POINTER_OUTSIDE", "GET_SHORTCUT", "OPEN_SHORTCUTS", "TAB_RELOADED"
]);
const TOGGLE_COMMAND = "toggle-panel";
const SHORTCUTS_URL = "chrome://extensions/shortcuts";
const RATE_WINDOW_MS = 1000;
const RATE_LIMIT = 40;
const TAB_CACHE_MS = 30 * 60 * 1000;
const TAB_FIELDS = ["tabOverrides", "tabTouched", "activeWindows", "tabHosts", "preserveReloads"];
const SESSION_KEYS = ["globalSpeed", "siteOverrides", ...TAB_FIELDS];

const mediaFrames = new Map();
const verifiedHosts = new Set();
const messageHits = new Map();
let stateQueue = Promise.resolve();

const { hasOwn } = Object;
const { sameValue } = PS;
const asObject = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : {};

function normalizeSession(data) {
  const src = asObject(data);
  return {
    globalSpeed: PS.clampRate(src.globalSpeed ?? PS.DEFAULT_RATE),
    siteOverrides: Object.assign(Object.create(null), asObject(src.siteOverrides)),
    tabOverrides: { ...asObject(src.tabOverrides) },
    tabTouched: { ...asObject(src.tabTouched) },
    tabHosts: { ...asObject(src.tabHosts) },
    preserveReloads: { ...asObject(src.preserveReloads) },
    activeWindows: { ...asObject(src.activeWindows) }
  };
}

const siteSpeed = (s, host) => host && hasOwn(s.siteOverrides, host) ? s.siteOverrides[host] : null;
const primaryScope = (s, host) => siteSpeed(s, host) != null ? "site" : "global";
const effectiveScope = (s, id, host) => s.tabOverrides[id] != null ? "tab" : primaryScope(s, host);
const resolveSpeed = (s, id, host) => PS.clampRate(s.tabOverrides[id] ?? siteSpeed(s, host) ?? s.globalSpeed);
const hasTabCache = (s, id) => TAB_FIELDS.some(field => hasOwn(s[field], id));

function clearTabCache(s, id) {
  for (const field of TAB_FIELDS) delete s[field][id];
}

function dropTabOverride(s, id) {
  delete s.tabOverrides[id];
  delete s.tabTouched[id];
  delete s.activeWindows[id];
}

function writeSpeed(s, id, host, scope, speed) {
  const next = PS.clampRate(speed);
  if (scope === "tab") {
    s.tabOverrides[id] = next;
    s.tabTouched[id] = Date.now();
  } else {
    dropTabOverride(s, id);
    if (scope === "site") s.siteOverrides[host] = next;
    else s.globalSpeed = next;
  }
}

function setTabScope(s, id, host, scope) {
  if (scope === "global") {
    dropTabOverride(s, id);
    if (host) delete s.siteOverrides[host];
  } else {
    const existing = scope === "site" ? siteSpeed(s, host) : null;
    writeSpeed(s, id, host, scope, existing ?? resolveSpeed(s, id, host));
  }
}

// Coherent in-memory mirror for one storage area. All tasks serialize through
// enqueueState; storage.onChanged verifies pending write echoes and drops the
// mirror on any external write or desync.
class StorageMirror {
  constructor(area, keys, build) {
    this.area = area;
    this.keys = keys;
    this.build = build;
    this.value = this.committed = null;
    this.echoes = new Map();
    this.loadedRaw = area === "session" ? new WeakMap() : null;
    this.epoch = 0;
  }

  drop() {
    this.value = this.committed = null;
    this.echoes.clear();
    this.epoch += 1;
  }

  async load() {
    if (this.value) return this.value;
    const epoch = this.epoch;
    const raw = await chrome.storage[this.area].get(this.keys);
    const val = this.build(raw);
    this.loadedRaw?.set(val, raw);
    if (epoch === this.epoch) {
      this.committed = raw;
      this.value = val;
    }
    return val;
  }

  queueEcho(key, snap) {
    const q = this.echoes.get(key);
    if (q) q.push(snap);
    else this.echoes.set(key, [snap]);
  }

  async save(val, rec = val) {
    const tracked = this.value === val;
    // Session saves diff the entire normalized record. Local patches always write.
    const full = rec === val;
    // A dropped mirror can still have an in-flight mutation. Diff it against
    // its own baseline, leaving any intervening writes for the next load.
    const before = tracked ? this.committed : full && this.build(this.loadedRaw.get(val));
    let patch;
    for (const k of full ? this.keys : Object.keys(rec)) {
      if (before && sameValue(rec[k], before[k])) {
        if (full) continue;
      } else if (tracked) {
        // Session maps change in place, but their entries and local settings
        // are replaced wholesale. Keep independent snapshots for pending echoes.
        const snap = full && typeof rec[k] === "object" ? { ...rec[k] } : rec[k];
        this.committed[k] = snap;
        this.queueEcho(k, snap);
      }
      (patch ??= {})[k] = rec[k];
    }
    if (!patch) return;
    try { await chrome.storage[this.area].set(patch); }
    catch (err) { this.drop(); throw err; }
  }

  onChanged(changes) {
    for (const k of this.keys) {
      if (!hasOwn(changes, k)) continue;
      if (!this.value) { this.epoch += 1; return; }
      const next = changes[k].newValue;
      const q = this.echoes.get(k);
      if (q?.length) {
        if (sameValue(q[0], next)) { q.shift(); continue; }
      } else {
        if (sameValue(next, this.value[k])) { this.committed[k] = next; continue; }
      }
      this.drop();
      return;
    }
  }
}

const sessionMirror = new StorageMirror("session", SESSION_KEYS, normalizeSession);
const localMirror = new StorageMirror(
  "local",
  ["settings", "paused"],
  (raw) => ({ settings: PS.mergeSettings(raw.settings), paused: PS.isPaused(raw.paused) })
);

function enqueueState(task) {
  const res = stateQueue.then(task, task);
  stateQueue = res.then(() => undefined, () => { sessionMirror.drop(); localMirror.drop(); });
  return res;
}

const loadSession = () => sessionMirror.load();
const saveSession = (s) => sessionMirror.save(s);
const loadLocal = () => localMirror.load();
const saveLocal = (l, patch) => (Object.assign(l, patch), localMirror.save(l, patch));

function hostnameFromSender(sender) {
  try { return new URL(sender?.url || "").hostname || ""; } catch { return ""; }
}

// Bound page-driven discovery per frame. Sibling players and user actions
// (especially keyboard repeats on range inputs) must not share that budget.
function tooManyMessages(tabId, frameId) {
  const now = performance.now();
  let bucket = messageHits.get(tabId);
  if (!bucket) {
    bucket = { frames: new Map(), swept: now };
    messageHits.set(tabId, bucket);
  } else if (now - bucket.swept >= RATE_WINDOW_MS) {
    // A long-lived page can continuously replace its embedded players.
    for (const [id, hits] of bucket.frames) {
      if (now - hits.at(-1) >= RATE_WINDOW_MS) bucket.frames.delete(id);
    }
    bucket.swept = now;
  }
  let hits = bucket.frames.get(frameId);
  if (!hits) bucket.frames.set(frameId, (hits = []));
  let i = 0;
  while (i < hits.length && now - hits[i] >= RATE_WINDOW_MS) i += 1;
  if (i) hits.splice(0, i);
  if (hits.length >= RATE_LIMIT) return true;
  hits.push(now);
  return false;
}

function rememberFrame(tabId, frameId, docId) {
  let frames = mediaFrames.get(tabId);
  if (!frames) mediaFrames.set(tabId, (frames = new Map()));
  frames.set(frameId, docId || "");
}

function forgetFrame(tabId, frameId, docId) {
  const frames = mediaFrames.get(tabId);
  if (!frames) return null;
  const cur = frames.get(frameId);
  if (cur === undefined || (docId && cur && docId !== cur)) return false;
  frames.delete(frameId);
  if (frames.size) return false;
  mediaFrames.delete(tabId);
  return true;
}

const sendTab = (tabId, msg, opts) => chrome.tabs.sendMessage(tabId, msg, opts).catch(() => {});
const pingTop = (tabId, msg) => sendTab(tabId, msg, { frameId: 0 });

async function probeMedia(tabId) {
  // A restarted worker has no frame map. Let all frames reannounce before
  // clearing a stale flag in the top controller.
  await sendTab(tabId, { type: "MEDIA_STATUS_REQUEST" });
  await enqueueState(() => {
    if (!mediaFrames.has(tabId)) pingTop(tabId, { type: "TAB_MEDIA_CLEARED" });
  });
}

function resolvedState(session, tabId, hostname) {
  return {
    tabId, hostname,
    speed: resolveSpeed(session, tabId, hostname),
    scope: effectiveScope(session, tabId, hostname)
  };
}

function broadcastResolved(session, exceptTabId, onlyHost) {
  const except = String(exceptTabId);
  for (const k of Object.keys(session.tabHosts)) {
    if (k === except || session.tabOverrides[k] != null) continue;
    const host = session.tabHosts[k] || "";
    if (onlyHost ? host !== onlyHost : primaryScope(session, host) !== "global") continue;
    const tabId = Number(k);
    if (Number.isFinite(tabId)) sendTab(tabId, { type: "APPLY_STATE", ...resolvedState(session, tabId, host) });
  }
}

function pruneTabCaches(s, now = Date.now()) {
  let changed = false;
  // Backfill missing timestamps after the storage snapshot, even on reads.
  for (const id of Object.keys(s.tabOverrides)) {
    if (s.tabTouched[id] == null) {
      s.tabTouched[id] = now;
      changed = true;
    }
  }
  for (const id of Object.keys(s.tabTouched)) {
    if (s.tabOverrides[id] == null ||
        (s.activeWindows[id] == null && now - (Number(s.tabTouched[id]) || 0) > TAB_CACHE_MS)) {
      dropTabOverride(s, id);
      changed = true;
    }
  }
  return changed;
}

async function syncTabHost(hosts, tabId, top, senderHost, paused, explicitSite) {
  const previous = hosts[tabId];
  if (top) {
    if (senderHost && !paused) verifiedHosts.add(tabId);
    if (!senderHost || senderHost === previous) return false;
    // Invalidate a previous site on navigation, but don't learn the new
    // hostname while paused unless the user explicitly selects this site.
    if (!paused || explicitSite) hosts[tabId] = senderHost;
    else if (previous) delete hosts[tabId];
    else return false;
  } else {
    // Session storage survives navigation and worker restarts. A child can
    // report media before the new top document has ever loaded a controller.
    if (paused || (previous && verifiedHosts.has(tabId))) return false;
    const reply = await pingTop(tabId, { type: "REQUEST_HOST" });
    if (!reply?.hostname || PS.isIgnoredHostname(reply.hostname)) {
      delete hosts[tabId];
      return Boolean(previous);
    }
    verifiedHosts.add(tabId);
    if (previous === reply.hostname) return false;
    hosts[tabId] = reply.hostname;
  }
  return true;
}

// A reload clears the tab's speed, except when Chrome restores a discarded tab.
function consumeReload(session, tabId, reloaded) {
  if (session.preserveReloads[tabId]) delete session.preserveReloads[tabId];
  else if (reloaded && hasTabCache(session, tabId)) clearTabCache(session, tabId);
  else return false;
  return true;
}

async function handleTabState(msg, local, sender, senderHost) {
  const tabId = sender.tab.id;
  const session = await loadSession();
  const top = (sender.frameId ?? 0) === 0;
  const reading = msg.type === "GET_STATE";
  const changeScope = msg.type === "SET_SCOPE";
  const writing = changeScope || msg.type === "SET_SPEED";
  let dirty = pruneTabCaches(session);
  if (reading && top && consumeReload(session, tabId, msg.forgetTab)) dirty = true;

  const explicitSite = changeScope && msg.scope === "site" && msg.usePageHost;
  if (await syncTabHost(session.tabHosts, tabId, top, senderHost, local.paused, explicitSite)) dirty = true;
  const host = session.tabHosts[tabId] || "";
  let scope = PS.allowedScope(msg.scope);
  if (writing) {
    if (!changeScope && scope !== msg.scope) scope = effectiveScope(session, tabId, host);
    if (scope === "site" && !host) {
      if (dirty) await saveSession(session);
      return { error: "missing_host" };
    }
    if (changeScope) setTabScope(session, tabId, host, scope);
    else writeSpeed(session, tabId, host, scope, msg.speed);
    if (scope === "tab" && sender.tab.active) session.activeWindows[tabId] = sender.tab.windowId;
  }
  if (dirty || writing) await saveSession(session);

  if (msg.type === "MEDIA_IN_TAB") {
    if (local.paused) return { ok: false, paused: true };
    pingTop(tabId, { type: "TAB_HAS_MEDIA" });
    return { ok: true, hostname: host, tabId };
  }
  if (reading && !local.paused && !mediaFrames.has(tabId)) probeMedia(tabId);
  const state = resolvedState(session, tabId, host);
  if (reading && local.paused) state.hostname = "";
  if (writing || (top && msg.forgetTab)) {
    sendTab(tabId, { type: "APPLY_STATE", ...state, sourceDocument: sender.documentId });
  }
  if (!changeScope && writing && scope === "global") broadcastResolved(session, tabId, null);
  else if (writing && scope !== "tab" && host) broadcastResolved(session, tabId, host);
  return { ...state, settings: local.settings, paused: local.paused, documentId: sender.documentId };
}

async function touchActivatedTab({ tabId, windowId }) {
  const now = Date.now();
  const s = await loadSession();
  let dirty = pruneTabCaches(s, now);
  // Only start the inactivity clock when the user actually leaves the tab.
  // Each browser window can have a different active tab.
  for (const [id, win] of Object.entries(s.activeWindows)) {
    if (win !== windowId || Number(id) === tabId) continue;
    delete s.activeWindows[id];
    s.tabTouched[id] = now;
    dirty = true;
  }
  if (s.tabOverrides[tabId] != null) {
    s.tabTouched[tabId] = now;
    s.activeWindows[tabId] = windowId;
    dirty = true;
  }
  if (dirty) await saveSession(s);
}

function onMediaGone(sender, tabId, frameId) {
  const empty = forgetFrame(tabId, frameId, sender.documentId);
  if (empty === true) pingTop(tabId, { type: "TAB_MEDIA_CLEARED" });
  else if (empty === null) probeMedia(tabId);
  return { ok: true, empty };
}

async function saveSettings(local, msg) {
  const saved = local.settings;
  const settings = PS.mergeSettings({
    ...(msg.settings ?? saved),
    panelDesign: msg.panelDesign ?? saved.panelDesign,
    panelHues: { ...saved.panelHues, ...msg.panelHues },
    panelOpacity: msg.panelOpacity ?? saved.panelOpacity,
    panelExpanded: msg.panelExpanded ?? saved.panelExpanded
  });
  await saveLocal(local, { settings });
  return { settings };
}

async function openShortcutsPage(tab) {
  const props = { url: SHORTCUTS_URL };
  if (tab?.index != null) props.index = tab.index + 1;
  if (tab?.windowId != null) props.windowId = tab.windowId;
  if (tab?.id != null) props.openerTabId = tab.id;
  try { await chrome.tabs.create(props); return { ok: true }; } catch { /* fallback below */ }
  try { await chrome.tabs.create({ url: SHORTCUTS_URL }); return { ok: true }; }
  catch (err) { return { error: String(err?.message || err) }; }
}

async function handleMessage(msg, sender, type, tabId, frameId, senderHost) {
  const local = await loadLocal();
  if (!local.paused && (type === "MEDIA_IN_TAB" || (type !== "MEDIA_GONE" && msg.hasMedia === true))) {
    rememberFrame(tabId, frameId, sender.documentId);
  }
  switch (type) {
    case "MEDIA_GONE":
      return onMediaGone(sender, tabId, frameId);
    case "MEDIA_IN_TAB":
    case "GET_STATE":
    case "SET_SPEED":
    case "SET_SCOPE":
      return handleTabState(msg, local, sender, senderHost);
    case "TAB_RELOADED": {
      const session = await loadSession();
      if (frameId === 0 && consumeReload(session, tabId, true)) await saveSession(session);
      return { ok: true };
    }
    case "SAVE_SETTINGS":
      return saveSettings(local, msg);
    case "SET_PAUSED": {
      const paused = msg.paused === true;
      await saveLocal(local, { paused });
      if (paused) { mediaFrames.clear(); return { paused }; }
      if (msg.hasMedia === true) rememberFrame(tabId, frameId, sender.documentId);
      return handleTabState({ type: "GET_STATE" }, local, sender, senderHost);
    }
    case "GET_SHORTCUT":
      try {
        const cmd = (await chrome.commands.getAll()).find((c) => c.name === TOGGLE_COMMAND);
        return { shortcut: cmd?.shortcut || "" };
      } catch { return { error: "shortcut_unavailable" }; }
    case "OPEN_SHORTCUTS":
      return openShortcutsPage(sender.tab);
    case "TOGGLE_OVERLAY_FROM_FRAME":
      pingTop(tabId, {
        type: "TOGGLE_OVERLAY",
        source: msg.source === "shortcut" || msg.source === "action" ? msg.source : "hotkey"
      });
      return { ok: true };
    case "PANEL_OPEN":
      sendTab(tabId, { type: "PANEL_FRAME", panelFrame: msg.open === true ? frameId : null });
      return { ok: true };
    case "POINTER_OUTSIDE":
      if (Number.isInteger(msg.panelFrame)) sendTab(tabId, { type: "POINTER_OUTSIDE" }, { frameId: msg.panelFrame });
      return { ok: true };
    default:
      return { error: "unknown_message" };
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session") sessionMirror.onChanged(changes);
  else if (area === "local") localMirror.onChanged(changes);
});

chrome.action.onClicked.addListener((tab) => {
  if (tab?.id != null) sendTab(tab.id, { type: "TOGGLE_OVERLAY", source: "action" });
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== TOGGLE_COMMAND) return;
  let tabId = tab?.id ?? null;
  if (tabId == null) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    tabId = active?.id ?? null;
  }
  if (tabId != null) sendTab(tabId, { type: "TOGGLE_OVERLAY", source: "shortcut" });
});

function forgetDocument(tabId) {
  mediaFrames.delete(tabId);
  verifiedHosts.delete(tabId);
  messageHits.delete(tabId);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId == null) return;
  forgetDocument(tabId);
  enqueueState(async () => {
    const s = await loadSession();
    if (!hasTabCache(s, String(tabId))) return;
    clearTabCache(s, tabId);
    await saveSession(s);
  }).catch(() => {});
});

chrome.tabs.onReplaced.addListener((added, removed) => {
  forgetDocument(removed);
  enqueueState(async () => {
    const s = await loadSession();
    for (const field of TAB_FIELDS) if (hasOwn(s[field], removed)) s[field][added] = s[field][removed];
    clearTabCache(s, removed);
    await saveSession(s);
    probeMedia(added);
  }).catch(() => {});
});

chrome.tabs.onActivated.addListener((info) => {
  enqueueState(() => touchActivatedTab(info)).catch(() => {});
});

chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  enqueueState(async () => {
    const s = await loadSession();
    if (s.tabOverrides[tabId] == null) return;
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId !== newWindowId) return;
    if (tab.active) s.activeWindows[tabId] = newWindowId;
    else delete s.activeWindows[tabId];
    s.tabTouched[tabId] = Date.now();
    await saveSession(s);
  }).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.discarded === true) {
    forgetDocument(tabId);
    enqueueState(async () => {
      const s = await loadSession();
      s.preserveReloads[tabId] = true;
      await saveSession(s);
    }).catch(() => {});
  } else if (info.frozen === true || info.status === "loading") {
    forgetDocument(tabId);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender?.tab?.id ?? null;
  const frameId = sender?.frameId ?? 0;
  const type = msg?.type;
  if (!MESSAGE_TYPES.has(type)) { sendResponse({ error: "unknown_message" }); return; }
  if (tabId == null) { sendResponse({ error: "no_tab" }); return; }
  if ((type === "MEDIA_IN_TAB" || type === "MEDIA_GONE" || type === "GET_STATE") &&
      tooManyMessages(tabId, frameId)) { sendResponse({ error: "rate_limited" }); return; }
  const host = hostnameFromSender(sender);
  if (PS.isIgnoredHostname(host)) { sendResponse({ error: "ignored_host" }); return; }
  enqueueState(() => handleMessage(msg, sender, type, tabId, frameId, host))
    .then(sendResponse)
    .catch((err) => sendResponse({ error: String(err?.message || err) }));
  return true;
});
