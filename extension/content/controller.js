import { PlaybackSpeed as PS } from "../shared/defaults.js";

const ignore = () => {};

const isTop = window === window.top;
const HOLD_RAMP_DELAY_MS = 400;
const HOLD_RAMP_MIN_PER_SECOND = 0.8;
const HOLD_RAMP_STEP_DIVISOR = 0.09;
const SHORTCUT_QUIET_MS = 600;
const ACTION_QUIET_MS = 250;
// A player that restores its own rate from a ratechange handler wins after this
// many tries in a second. Otherwise the two would trade events without end.
// A drag makes one change per frame, so even a 240 Hz display stays well below it.
const RATE_TRIES = 1000;

const NESTED_FRAME_TAGS = new Set(["iframe", "frame", "object", "embed"]);
const NON_TEXT_INPUTS = new Set([
  "button", "submit", "reset", "checkbox", "radio", "file", "color", "range", "hidden", "image"
]);
const MODIFIERS = new Set(["ctrl", "alt", "shift", "meta"]);
const media = new Set();
const shadowRoots = new Set();
const MEDIA_EVENTS = "play loadedmetadata playing loadstart emptied ratechange";
const OBSERVE = { childList: true, subtree: true };

let announced = false, retryAnnouncement = false, announcement;
let generationId = 0, tornDown = true, idleHooks;
let settings = PS.mergeSettings(null), pendingSaves = 0, deferredSettings;
let speed = PS.DEFAULT_RATE, scope = "global", hostname = "", paused = false;
let applying = false, tabHasMedia = false, mediaObserver;
let persistTimer = 0, pauseRevision = 0;
let documentId, playbackRevision = 0;
let initialState, stateReady = false;
let rateFights = new WeakMap();
let panelOpen = false, overlayBuilding = false, uiHold = false;
let lastShortcutAt = 0, lastActionToggle = 0, shortcutReleased = true;
const pressedKeys = new Set(), keyNames = new Map();
let hotkeyCache, hold, suppressHotkeys = false;

const isCurrent = generation => !tornDown && generation === generationId;

function runtimeOk() {
  try { return Boolean(chrome.runtime?.id); } catch { return false; }
}

// The extension was updated, turned off or removed. Let go of the page.
function retire() {
  const hooks = idleHooks;
  idleHooks = null;
  teardown();
  hooks?.onIdle(true);
}

async function send(message) {
  if (!runtimeOk()) { retire(); return { error: "disconnected" }; }
  try {
    return await chrome.runtime.sendMessage({
      ...message,
      hasMedia: !paused && hasMedia()
    });
  } catch {
    return { error: "disconnected" };
  }
}

// keys

function isEditable(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return tag === "INPUT" && !NON_TEXT_INPUTS.has(String(el.type || "text").toLowerCase());
}

// The focused element, inside any web component. document.activeElement stops at its host.
function focusedElement() {
  let el = document.activeElement;
  for (;;) {
    let inner = null;
    try { inner = chrome.dom.openOrClosedShadowRoot(el)?.activeElement; } catch {}
    if (!inner) return el;
    el = inner;
  }
}

// Shift can change a key's name while it's held: Shift+1 goes down as "!" and
// comes up as "1". Use the name it went down with.
function eventKey(e) {
  if (e.type === "keyup" && keyNames.has(e.code)) return keyNames.get(e.code);
  const key = PS.normalizeKey(e.key);
  if (e.type === "keydown" && e.code && !e.repeat) keyNames.set(e.code, key);
  return key;
}
const usableKey = (k) => Boolean(k) && k !== "unidentified" && k !== "dead" && k !== "process";

function hotkeys() {
  if (hotkeyCache?.source !== settings) {
    hotkeyCache = {
      source: settings,
      downOpen: PS.comboKeys(settings.speedDownOpen),
      upOpen: PS.comboKeys(settings.speedUpOpen),
      downClosed: PS.comboKeys(settings.speedDownClosed),
      upClosed: PS.comboKeys(settings.speedUpClosed),
      presets: settings.presets.map((preset) => ({ preset, keys: PS.canonicalKeys(preset.keys) }))
    };
  }
  return hotkeyCache;
}

function speedKeys(dir) {
  const hk = hotkeys();
  return dir < 0 ? (panelOpen ? hk.downOpen : hk.downClosed) : (panelOpen ? hk.upOpen : hk.upClosed);
}

function keysPressed(keys) {
  for (const k of keys) if (!pressedKeys.has(k)) return false;
  for (const k of pressedKeys) if (MODIFIERS.has(k) && !keys.includes(k)) return false;
  return true;
}

function keysMatch(keys, key, event) {
  if (!keys.length) return false;
  if (keys.length === 1) {
    if (keys[0] !== key) return false;
    if (!MODIFIERS.has(key)) return !event.ctrlKey && !event.altKey && !event.metaKey;
  }
  return keysPressed(keys);
}

function consume(e) {
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
}

// media

const isMedia = ({ tagName }) => tagName === "VIDEO" || tagName === "AUDIO";
const pendingSource = el => el.getAttribute("src") || el.readyState > 0 || el.querySelector("source[src]");
const hasSource = el => el.isConnected && (el.currentSrc || el.srcObject || pendingSource(el));

function hasMedia() {
  for (const el of media) if (!hasSource(el)) media.delete(el);
  return media.size > 0;
}

function applyTo(el) {
  if (!el.isConnected) return false;
  if (!(el.currentSrc || el.srcObject)) return Boolean(pendingSource(el));
  if (rateFights.get(el)?.tries > RATE_TRIES) return true;
  applying = true;
  try {
    if (el.preservesPitch !== true) el.preservesPitch = true;
    if (el.playbackRate !== speed) el.playbackRate = speed;
  } catch {} finally { applying = false; }
  return true;
}

// Media events and mutations inside a web component don't reach the document.
function watchRoots(el) {
  for (let root; (root = el.getRootNode()) !== document && root.host; el = root.host) {
    if (shadowRoots.has(root)) continue;
    shadowRoots.add(root);
    bindEvents(true, [[root, MEDIA_EVENTS, onMediaEvent, true]]);
    mediaObserver?.observe(root, OBSERVE);
  }
}

function unwatchRoots(all) {
  for (const root of shadowRoots) {
    if (!all && root.host.isConnected) continue;
    shadowRoots.delete(root);
    bindEvents(false, [[root, MEDIA_EVENTS, onMediaEvent, true]]);
  }
}

async function announceMedia() {
  if (paused || tornDown || !hasMedia()) return;
  if (announcement) {
    if (!announced) retryAnnouncement = true;
    return announcement;
  }
  const generation = generationId;
  announced = true;
  const pending = send({ type: "MEDIA_IN_TAB" }).then((state) => {
    if (!isCurrent(generation)) return;
    if (!state || state.error || state.paused) { announced = false; return; }
    if (paused || !hasMedia()) return;
    if (state.hostname) hostname = state.hostname;
  }).finally(() => {
    if (announcement !== pending) return;
    announcement = null;
    const retry = retryAnnouncement;
    retryAnnouncement = false;
    if (retry && !announced) announceMedia().catch(ignore);
  });
  return (announcement = pending);
}

async function retractMedia() {
  if (!announced) return;
  announced = false;
  await send({ type: "MEDIA_GONE" });
}

function releaseTrackedMedia(notify = true) {
  applying = true;
  try {
    for (const el of media) {
      if (el.isConnected && el.playbackRate !== 1) try { el.playbackRate = 1; } catch {}
    }
  } finally { applying = false; }
  media.clear();
  rateFights = new WeakMap();
  tabHasMedia = false;
  if (notify) retractMedia().catch(ignore);
  else announced = false;
}

function applyPause(next, animate = false, optimistic = false) {
  if (tornDown) return;
  if (paused === next) return overlay?.refreshPower();
  pauseRevision++;
  paused = next;
  if (paused) {
    stopHold();
    overlay?.cancelDrag();
    releaseTrackedMedia(!optimistic);
    toggleMediaEvents(false);
    if (!overlay?.host && mediaObserver) {
      mediaObserver.disconnect();
      mediaObserver = null;
    }
  } else {
    toggleMediaEvents(true);
    startMediaObserver();
    discover();
    if (!optimistic) onPageShow();
  }
  overlay?.syncPower(animate);
  if (paused) {
    const generation = generationId;
    queueMicrotask(() => { if (paused && isCurrent(generation)) maybeIdle(); });
  }
}

async function togglePausedFromUi() {
  if (tornDown) return;
  const generation = generationId;
  const next = !paused;
  applyPause(next, true, true);
  const revision = pauseRevision;
  const reply = await send({ type: "SET_PAUSED", paused: next });
  if (!isCurrent(generation) || revision !== pauseRevision) return;
  if (!reply || reply.error) applyPause(!next, true);
  else if (!paused) {
    if (hasMedia()) announced = true;
    applyState(reply);
  }
}

function track(el, announce = true) {
  if (!isMedia(el) || !applyTo(el)) return;
  media.add(el);
  watchRoots(el);
  if (announce && !announced) announceMedia().catch(ignore);
}

function discover() {
  idleHooks.scan(document, mediaObserver, el => track(el, false));
}

function afterMediaChange() {
  if (!hasMedia()) {
    retractMedia().catch(ignore);
    maybeIdle();
  } else if (!announced) announceMedia().catch(ignore);
}

let overlay = null;
let overlayWait = null;

function loadOverlay() {
  if (overlayWait) return overlayWait;
  const css = fetch(chrome.runtime.getURL("content/overlay.css"));
  css.catch(ignore);
  if (stateReady && settings.panelDesign !== "modern") {
    import(chrome.runtime.getURL("content/designs.js")).catch(ignore);
  }
  return overlayWait = import(chrome.runtime.getURL("content/overlay.js")).then(mod => {
    overlay = mod.connect({
      get settings() { return settings; },
      get speed() { return speed; },
      get scope() { return scope; },
      get hostname() { return hostname; },
      get paused() { return paused; },
      get panelOpen() { return panelOpen; },
      set panelOpen(value) { panelOpen = value; syncPanelFrame(); },
      get tornDown() { return tornDown; },
      get stateReady() { return stateReady; },
      get initialState() { return initialState; },
      get persistTimer() { return persistTimer; },
      suppressKeys() { suppressHotkeys = true; },
      isTop, pressedKeys, eventKey, usableKey, consume, isEditable,
      keyEvents, send, togglePausedFromUi, maybeIdle, startMediaObserver,
      fullscreen, tagOf, ownsOverlay, ownsFullscreen, frameFullscreen,
      persistSettings, saveSettings, setScope, setSpeed, stepSpeed,
      stopHold, persistSpeed, refreshState, bindEvents
    }, css);
    return overlay;
  }).catch(error => {
    overlayWait = null;
    throw error;
  });
}

function toastSpeed() {
  if (paused || panelOpen || !ownsOverlay()) return;
  if (overlay) return overlay.toastSpeed();
  const generation = generationId;
  loadOverlay().then(ui => {
    if (isCurrent(generation) && !paused && !panelOpen && ownsOverlay()) ui.toastSpeed();
  }).catch(ignore);
}

function commitSpeed(rate) {
  speed = rate;
  rateFights = new WeakMap();
  if (paused) return;
  for (const el of media) if (!applyTo(el)) media.delete(el);
}

function setSpeed(rate, { toast = false, snap = false } = {}) {
  if (paused) return;
  playbackRevision++;
  commitSpeed(PS.clampRate(rate));
  overlay?.updateSpeed(snap);
  if (toast) toastSpeed();
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistSpeed, 50);
}

function stepSpeed(dir, { toast = false } = {}) {
  const from = PS.clampRate(speed);
  overlay?.pinReadout(from);
  setSpeed(PS.stepRate(from, dir, settings.increment), { toast });
}

function stopHold() {
  if (!hold) return;
  clearTimeout(hold.delayTimer);
  if (hold.raf) cancelAnimationFrame(hold.raf);
  hold = null;
}

function rampHold() {
  if (!hold) return;
  hold.holding = true;
  overlay?.pinReadout(speed);
  const tick = (stamp) => {
    if (!hold?.holding) return;
    const dt = Math.min(0.064, hold.lastStamp ? (stamp - hold.lastStamp) / 1000 : 1 / 60);
    hold.lastStamp = stamp;
    const perSec = Math.max(HOLD_RAMP_MIN_PER_SECOND, PS.clampIncrement(settings.increment) / HOLD_RAMP_STEP_DIVISOR);
    hold.carryCents += perSec * dt * 100;
    const cents = Math.floor(hold.carryCents);
    if (cents >= 1) {
      hold.carryCents -= cents;
      const next = PS.stepRate(speed, hold.dir, cents / 100);
      if (next === speed) { hold.raf = 0; return; }
      setSpeed(next, { toast: hold.toast, snap: true });
    }
    hold.raf = requestAnimationFrame(tick);
  };
  hold.raf = requestAnimationFrame(tick);
}

function startHold(dir) {
  const toast = !panelOpen;
  if (hold?.dir === dir) return;
  stopHold();
  stepSpeed(dir, { toast });
  hold = {
    dir, toast, holding: false,
    delayTimer: setTimeout(rampHold, HOLD_RAMP_DELAY_MS),
    raf: 0, lastStamp: 0, carryCents: 0
  };
}

// state sync

function applyState(state, { animate = false, ignoreSpeed = false } = {}) {
  if (!state || state.error) return;
  if (state.documentId) documentId = state.documentId;
  if (!ignoreSpeed && typeof state.paused === "boolean") applyPause(state.paused);
  if (state.hostname) hostname = state.hostname;
  if (["tab", "site", "global"].includes(state.scope)) scope = state.scope;
  const rate = ignoreSpeed || state.speed == null ? speed : PS.clampRate(state.speed);
  const changed = Math.abs(rate - speed) > 0.001;
  if (changed) commitSpeed(rate);
  overlay?.syncScope();
  if (changed) overlay?.updateSpeed(!animate || !panelOpen);
  if (state.settings && !pendingSaves) receiveSettings(PS.mergeSettings(state.settings));
}

async function persistSpeed() {
  if (tornDown) return;
  const generation = generationId;
  const revision = playbackRevision;
  clearTimeout(persistTimer);
  persistTimer = 0;
  const state = await send({ type: "SET_SPEED", speed, scope });
  if (isCurrent(generation) && revision === playbackRevision) applyState(state, { ignoreSpeed: true });
}

async function refreshState(animate = false) {
  if (tornDown || overlay?.dragging || persistTimer) return;
  const generation = generationId;
  const revision = pauseRevision;
  const playback = playbackRevision;
  const state = await send({ type: "GET_STATE" });
  if (isCurrent(generation) && revision === pauseRevision && playback === playbackRevision && !overlay?.dragging) {
    applyState(state, { animate });
  }
}

async function setScope(next) {
  if (tornDown) return;
  const generation = generationId;
  const wanted = next === "tab" || next === "site" ? next : "global";
  // The worker serializes messages. Flush the previous scope first, then
  // select the new scope synchronously so an immediate shortcut uses it.
  if (persistTimer) persistSpeed().catch(ignore);
  const playback = ++playbackRevision;
  const prev = scope;
  const revision = pauseRevision;
  scope = wanted;
  overlay?.syncScope();
  const state = await send({
    type: "SET_SCOPE",
    scope: wanted,
    usePageHost: wanted === "site"
  });
  if (!isCurrent(generation) || playback !== playbackRevision) return;
  if (!state || state.error) {
    scope = prev;
    overlay?.syncScope();
    return;
  }
  applyState(state, { animate: true, ignoreSpeed: revision !== pauseRevision });
}

function saveSettings() {
  if (tornDown) return;
  const generation = generationId;
  settings = PS.mergeSettings(settings);
  if (!overlay?.editingRange) overlay?.syncSettingsUi();
  persistSettings({ settings }, generation).catch(ignore);
}

async function persistSettings(payload, generation = generationId) {
  if (!isCurrent(generation)) return;
  pendingSaves++;
  await send({ type: "SAVE_SETTINGS", ...payload });
  if (!isCurrent(generation)) return;
  pendingSaves--;
  if (!pendingSaves && deferredSettings) {
    const latest = deferredSettings;
    deferredSettings = null;
    receiveSettings(latest);
  }
}

function receiveSettings(next) {
  if (pendingSaves) { deferredSettings = next; return; }
  overlay?.preserveAppearance(next);
  if (PS.sameValue(next, settings)) return;
  settings = next;
  overlay?.syncSettingsUi();
}

function onSettingsChange(saved) {
  if (saved == null && panelOpen) overlay?.resetSettings();
  receiveSettings(PS.mergeSettings(saved));
}

function releaseUiHold() {
  if (overlayBuilding || panelOpen || tornDown) return;
  uiHold = false;
  maybeIdle();
}

async function togglePanel(source) {
  if (tornDown) return;
  if (!ownsOverlay()) {
    if (!isTop) send({ type: "TOGGLE_OVERLAY_FROM_FRAME", source });
    releaseUiHold();
    return;
  }
  const now = Date.now();
  if (source === "shortcut") {
    const repeat = !shortcutReleased && now - lastShortcutAt < SHORTCUT_QUIET_MS;
    lastShortcutAt = now;
    if (repeat) return releaseUiHold();
    shortcutReleased = false;
  } else if (source === "action") {
    if (now - lastActionToggle < ACTION_QUIET_MS) return releaseUiHold();
    lastActionToggle = now;
  }
  if (!document.documentElement || overlayBuilding) return releaseUiHold();
  if (panelOpen) return overlay.hidePanel();
  uiHold = overlayBuilding = true;
  const generation = generationId;
  try {
    const ui = overlay || await loadOverlay();
    if (isCurrent(generation)) await ui.open();
    if (isCurrent(generation) && !paused) {
      // Find players in components that filled in after the page loaded.
      discover();
      if (!announced) announceMedia().catch(ignore);
    }
  } catch { /* extension context invalidated */ } finally {
    if (isCurrent(generation)) {
      overlayBuilding = uiHold = false;
      if (!panelOpen) maybeIdle();
    }
  }
}

function onKeyDown(e) {
  if (!e.isTrusted) return;
  if (!runtimeOk()) return retire();
  const typing = !overlay?.activeElement && (isEditable(focusedElement()) || e.composedPath().some(isEditable));
  // The page took focus for a text field. What's typed there isn't a shortcut.
  if (typing) return overlay?.cancelRecording();
  if (overlay?.recordDown(e)) return consume(e);
  if (isEditable(overlay?.activeElement)) return overlay.shield(e);

  const key = eventKey(e);
  if (overlay?.navigateDesign(e, key)) return;
  if (usableKey(key) && !e.repeat) pressedKeys.add(key);

  if (suppressHotkeys) return consume(e);
  if (paused) return overlay?.shield(e);

  const dir = keysMatch(speedKeys(-1), key, e) ? -1 : keysMatch(speedKeys(1), key, e) ? 1 : 0;
  if (dir) {
    consume(e);
    overlay?.afterHotkey();
    if (!e.repeat) startHold(dir);
    return;
  }

  if (!panelOpen) return overlay?.shield(e);
  for (const entry of hotkeys().presets) {
    if (!keysMatch(entry.keys, key, e)) continue;
    consume(e);
    overlay?.afterHotkey();
    stopHold();
    setSpeed(entry.preset.speed);
    return;
  }
  overlay?.shield(e, true);
}

function onKeyUp(e) {
  if (!e.isTrusted) return;
  shortcutReleased = true;
  const key = eventKey(e);
  if (overlay?.recordUp(e)) { pressedKeys.delete(key); return consume(e); }
  if (hold) {
    const keys = speedKeys(hold.dir);
    if (!keys.length || keys.includes(key)) stopHold();
  }
  pressedKeys.delete(key);
  if (suppressHotkeys && pressedKeys.size === 0) suppressHotkeys = false;
  overlay?.shield(e);
}

function onKeyPress(e) {
  if (e.isTrusted) overlay?.shield(e, false, true);
}

function onWindowBlur() {
  pressedKeys.clear();
  keyNames.clear();
  suppressHotkeys = false;
  stopHold();
  overlay?.blur();
}

const fullscreenFrom = (root) => (root ? root.fullscreenElement || root.webkitFullscreenElement || null : null);

function fullscreen() {
  let el = fullscreenFrom(document);
  while (el?.shadowRoot) {
    const inner = fullscreenFrom(el.shadowRoot);
    if (!inner) break;
    el = inner;
  }
  return el;
}

const tagOf = (el) => String(el?.localName || el?.tagName || "").toLowerCase();

function ownsFullscreen() {
  const fs = fullscreen();
  return Boolean(fs && !NESTED_FRAME_TAGS.has(tagOf(fs)));
}

function frameFullscreen() {
  if (isTop) return false;
  try {
    const frame = window.frameElement;
    return Boolean(frame && parent.document &&
      (parent.document.fullscreenElement === frame || parent.document.webkitFullscreenElement === frame));
  } catch { return false; }
}

const ownsOverlay = () =>
  ownsFullscreen() || frameFullscreen() || (isTop && !fullscreen());

// runtime

// Presses in other frames don't reach this document. Have them report back
// while the panel is open.
function syncPanelFrame() {
  send({ type: "PANEL_OPEN", open: panelOpen });
}

function onMessage(msg) {
  if (!msg || tornDown) return;
  switch (msg.type) {
    case "TAB_HAS_MEDIA":
      if (!paused) tabHasMedia = true;
      if (panelOpen) syncPanelFrame(); // The player may be newer than the panel.
      return;
    case "POINTER_OUTSIDE": overlay?.pressOutside(); return;
    case "TAB_MEDIA_CLEARED": tabHasMedia = false; maybeIdle(); return;
    case "MEDIA_STATUS_REQUEST": if (!paused) announceMedia().catch(ignore); return;
    case "APPLY_STATE":
      // The originating document receives its own reply. A late broadcast
      // of that same write must not overwrite a newer local choice.
      if (msg.sourceDocument && msg.sourceDocument === documentId) return;
      if (!overlay?.dragging && !persistTimer) applyState(msg, { animate: panelOpen });
  }
}

function onMediaEvent(e) {
  if (paused || !e.isTrusted) return;
  const el = e.target;
  if (!isMedia(el)) return;
  if (!runtimeOk()) return retire();
  if (e.type === "ratechange") {
    if (applying) return;
    if (el.playbackRate !== speed) countRateFight(el);
  } else if (e.type === "loadstart") rateFights.delete(el);
  if (e.type === "emptied" && !hasSource(el)) { media.delete(el); afterMediaChange(); return; }
  track(el);
}

function countRateFight(el) {
  const now = performance.now(), fight = rateFights.get(el);
  if (!fight || (fight.tries <= RATE_TRIES && now - fight.since > 1000)) rateFights.set(el, { since: now, tries: 1 });
  else fight.tries++;
}

const hadFrame = ({ removedNodes }) => [...removedNodes].some(node =>
  node.nodeType === 1 && (NESTED_FRAME_TAGS.has(tagOf(node)) || node.querySelector("iframe,frame,object,embed")));

function onDomMutations(mutations) {
  overlay?.checkHost();
  if (paused) return;
  unwatchRoots(false);
  idleHooks.scanAdded(mutations, mediaObserver, track);
  if (!media.size) {
    // A removed player can't always say so, for example while the worker sleeps.
    if (tabHasMedia && mutations.some(hadFrame)) refreshState().catch(ignore);
    return;
  }
  for (let i = 0; i < mutations.length; i++) {
    const removed = mutations[i].removedNodes;
    for (let j = 0; j < removed.length; j++) {
      const node = removed[j];
      if (node.nodeType === 1 && (isMedia(node) || node.firstElementChild || node.shadowRoot)) {
        for (const el of media) if (!el.isConnected) return afterMediaChange();
        return;
      }
    }
  }
}

function startMediaObserver() {
  if (mediaObserver) return;
  mediaObserver = new MutationObserver(onDomMutations);
  if (document.documentElement) mediaObserver.observe(document.documentElement, OBSERVE);
  for (const root of shadowRoots) mediaObserver.observe(root, OBSERVE);
}

function notifyIdle() {
  const fn = idleHooks?.onIdle;
  idleHooks = null;
  if (typeof fn === "function") try { fn(); } catch {}
}

function maybeIdle() {
  if (uiHold || tornDown || panelOpen || hasMedia() || tabHasMedia) return;
  if (persistTimer) persistSpeed().catch(ignore);
  teardown();
  notifyIdle();
}

function onVisibilityChange() {
  if (document.visibilityState !== "visible") return;
  if (panelOpen) overlay.onFocus();
  onPageShow();
}

function onPageShow(e) {
  if (e && !e.isTrusted) return;
  if (!paused) announceMedia().catch(ignore);
  if (!paused || panelOpen) refreshState().catch(ignore);
}

function onPageHide(e) {
  if (!e.isTrusted) return;
  if (persistTimer) persistSpeed().catch(ignore);
  if (!e.persisted) teardown();
}

function bindEvents(on, entries) {
  const method = on ? "addEventListener" : "removeEventListener";
  for (const [target, types, handler, options] of entries) {
    for (const type of types.split(" ")) target?.[method](type, handler, options);
  }
}

function keyEvents(target) {
  return [
    [target, "keydown", onKeyDown, true],
    [target, "keyup", onKeyUp, true],
    [target, "keypress", onKeyPress, true]
  ];
}

function bindSessionEvents(on) {
  bindEvents(on, [
    ...keyEvents(window),
    [window, "blur", onWindowBlur],
    [document, "visibilitychange", onVisibilityChange],
    [window, "pageshow", onPageShow],
    [window, "pagehide", onPageHide]
  ]);
}

function toggleMediaEvents(on) {
  bindEvents(on, [[document, MEDIA_EVENTS, onMediaEvent, true]]);
  if (!on) unwatchRoots(true);
}

function teardown() {
  if (tornDown) return;
  tornDown = true;
  panelOpen = tabHasMedia = overlayBuilding = uiHold = false;
  pendingSaves = 0;
  deferredSettings = null;
  toggleMediaEvents(false);
  mediaObserver?.disconnect();
  mediaObserver = null;
  stopHold();
  clearTimeout(persistTimer);
  persistTimer = 0;
  bindSessionEvents(false);
  pressedKeys.clear();
  keyNames.clear();
  suppressHotkeys = false;
  shortcutReleased = true;
  overlay?.teardown();
  media.clear();
  retractMedia().catch(ignore);
}

const api = {
  togglePanel,
  onMessage,
  onSettingsChange,
  // True when the panel is open in this frame, so there's nothing to report.
  pointerDown(e) {
    if (!panelOpen) return false;
    overlay.pointerDown(e);
    return true;
  },
  setPaused(next) { applyPause(next === true, panelOpen); }
};

export function start(reason, hooks) {
  if (!tornDown) return api;
  // Recheck the document once after import. The triggering player may be gone.
  paused = hooks.paused;
  idleHooks = hooks;
  if (!paused) {
    startMediaObserver();
    discover();
  }
  if (reason === "media" && !media.size) {
    idleHooks = null;
    mediaObserver?.disconnect();
    mediaObserver = null;
    return null;
  }
  tornDown = false;
  generationId += 1;
  announcement = null;
  retryAnnouncement = false;
  panelOpen = announced = tabHasMedia = false;
  uiHold = reason === "tab";
  if (!paused) {
    toggleMediaEvents(true);
    announceMedia().catch(ignore);
  }

  bindSessionEvents(true);
  stateReady = false;
  // The first toggle imports the UI while this request is in flight.
  const revision = pauseRevision;
  const state = send({ type: "GET_STATE", forgetTab: hooks.reloaded }).then((reply) => {
    if (!tornDown && initialState === state && revision === pauseRevision) applyState(reply);
  });
  initialState = state;
  const settle = () => { if (!tornDown && initialState === state) stateReady = true; };
  state.then(settle, settle);
  return api;
}
