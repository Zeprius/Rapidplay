import { PlaybackSpeed as PS } from "../shared/defaults.js";

const ignore = () => {};

let runtime;
export function connect(controller, css) {
  runtime = controller;
  loadOverlayCss(css);
  return {
    get host() { return host; },
    get activeElement() { return shadow?.activeElement; },
    get dragging() { return dragging; },
    get editingRange() { return editingRange; },
    navigateDesign, recordDown, recordUp, cancelRecording, afterHotkey,
    hidePanel, onFocus, syncPower, pinReadout,
    syncScope, preserveAppearance, toastSpeed, shield, blur, checkHost,
    syncSettingsUi, pressOutside, pointerDown: onPagePointerDown,
    refreshPower() { if (!powerBusy) syncPower(); },
    cancelDrag() { gestureState = null; dragging = false; },
    updateSpeed,
    resetSettings() {
      if (!settingsOpen) return;
      settingsOpen = shortcutPending = false;
      clearRecording();
      syncDrawer();
    },
    async open() {
      const session = runtime.initialState;
      await ensureOverlay(true);
      if (!runtime.tornDown && session === runtime.initialState && shadow) openPanel();
    },
    teardown() {
      settingsOpen = shortcutPending = false;
      recording = null;
      stopStepper?.();
      destroyOverlay();
    }
  };
}

const HOST_STYLE =
  "all:initial;position:fixed;inset:auto;margin:0;border:none;padding:0;" +
  "background:transparent;color:inherit;z-index:2147483647;opacity:1;" +
  "visibility:visible;display:block;transform:none;filter:none;animation:none;clip:auto;" +
  "clip-path:none;overflow:visible;contain:none;isolation:auto;box-sizing:content-box;min-width:0;" +
  "min-height:0;max-width:none;";
const HOST_OBSERVE = { attributes: true, attributeFilter: ["style", "data-ps-host"] };
const VOID_HOST_TAGS = new Set([
  "iframe", "frame", "embed", "object", "input", "br", "hr", "source", "track", "col", "wbr",
  "area", "base", "link", "meta", "param", "img", "video", "audio", "canvas", "textarea", "select"
]);
const BIND_BUTTONS = [
  ["downOpen", "Slower", "open"], ["upOpen", "Faster", "open"],
  ["downClosed", "Slower", "closed"], ["upClosed", "Faster", "closed"]
];
const SLOT_FIELDS = Object.fromEntries(BIND_BUTTONS.map(([id]) => [id, "speed" + id[0].toUpperCase() + id.slice(1)]));


let settingsOpen = false, shownSettings, presetEditorsDirty = true;
let recording = null, recordingKeys = [], recordingHeld = new Set();
let chromeShortcut = null, shortcutPending = false;
let dragging = false, gestureState;
let editingRange = false, activeRange, rangePointer;
let lastPanelOpenAt = 0, toastTimer = 0, stopStepper;
let visualRate = PS.DEFAULT_RATE, visualTarget = visualRate, visualVel = 0;
let springFrame = 0, springStamp = 0;
let cssText, cssLoad, overlayReady, designs, designLoad;
let host, shadow, els = {}, hostStyleObserver, hostPlacement, hostCss, hostCssText, hostScale;
let cachedViewport, fullscreenMode, uiEventsBound = false;
let forceModal = false, powerBusy = false, powerRaf = 0;
const motion = matchMedia("(prefers-reduced-motion: reduce)");

function lazyTemplate(html) {
  let tpl = null;
  return () => {
    if (!tpl) {
      tpl = document.createElement("template");
      tpl.innerHTML = html;
    }
    return document.importNode(tpl.content, true);
  };
}

const presetCombo = (p) => ({ keys: PS.canonicalKeys(p?.keys) });

function setSlotCombo(id, combo) {
  const next = PS.asCombo(combo, "");
  if (SLOT_FIELDS[id]) {
    runtime.settings[SLOT_FIELDS[id]] = next;
    return;
  }
  const text = String(id);
  const preset = text.startsWith("preset:") ? runtime.settings.presets.find((p) => p.id === text.slice(7)) : null;
  if (preset) preset.keys = next.keys.slice();
}

function stealCombo(combo, ownerId) {
  const sig = PS.comboSignature(combo);
  if (!sig) return;
  for (const slot in SLOT_FIELDS) {
    if (slot !== ownerId && PS.comboSignature(runtime.settings[SLOT_FIELDS[slot]]) === sig) {
      runtime.settings[SLOT_FIELDS[slot]] = PS.emptyCombo();
    }
  }
  for (const preset of runtime.settings.presets) {
    if ("preset:" + preset.id !== ownerId && PS.comboSignature(presetCombo(preset)) === sig) preset.keys = [];
  }
}

// Replacing a text node costs a layout even when the text is the same.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

const hasFocus = () => Boolean(shadow?.activeElement);

// Stop keys typed inside the closed shadow root from bubbling out to the host page.
function stopKey(e) {
  e.stopPropagation();
  e.stopImmediatePropagation();
}

function shieldKey(e) {
  if (e.isTrusted && !recording && hasFocus()) stopKey(e);
}

function bindShield(target) {
  runtime.bindEvents(true, [[target, "keydown keyup keypress", shieldKey]]);
}

// power button

// A hairline of light threads the empty glyph and the stroke swells to full width in its wake,
// one part finishing before it sets off the other. Pause: red runs down the stem, then closes the
// ring. Resume: green retraces it, drawing the red out ahead of it, lands on one soft pulse and
// fades to neutral. Prototyped in design/power-lab (variants/relay.js, "relay@return").
const POWER_WIDTH = 2.15, POWER_HAIR = 0.62, POWER_LAG_MS = 45, POWER_SWELL_MS = 230;
const POWER_PAUSE_MS = 740, POWER_RESUME_MS = 1320;
// By now every leg, swell, stop and dim has reached its end on both routes; only opacities still move.
const POWER_SETTLED_MS = 725;
const POWER_RED = [248, 113, 113], POWER_RED_HOT = [255, 214, 210];
const POWER_GREEN = [74, 222, 128], POWER_TEAL = [84, 226, 178], POWER_AQUA = [142, 228, 240];
const POWER_STOPS = 9;

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const progress = (t, a, b) => clamp01((t - a) / (b - a));
const smooth = (x) => x * x * (3 - 2 * x);
const mixRgb = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));

// Each run maps s (0 at the top, 1 at the bottom) to [x, y, normalX, normalY].
const POWER_R = 5.88, POWER_CY = 7.38 + Math.sqrt(POWER_R ** 2 - 3.88 ** 2);
const POWER_ARC = Math.PI - Math.asin(3.88 / POWER_R);
const powerStem = (s) => [12, 4.1 + 7.15 * s, -1, 0];
const powerArm = (side) => (s) => {
  const a = POWER_ARC * (1 - s), x = side * Math.sin(a), y = Math.cos(a);
  // Normals sit on the same side of the direction of travel for both arms, as powerRibbon expects.
  return [12 + POWER_R * x, POWER_CY + POWER_R * y, -side * x, -side * y];
};
// [part, run]: part 0 is the stem, part 1 the ring's two arms.
const POWER_RUNS = [[0, powerStem], [1, powerArm(-1)], [1, powerArm(1)]];
const POWER_SPANS = [[4.1, 11.25], [7.38, POWER_CY + POWER_R]];

// Travel along a part: the leading part gathers speed, the following one eases to a stop.
// `when` is the inverse of `at`.
const POWER_LEAD = { at: (u) => u ** 1.35, when: (p) => p ** (1 / 1.35) };
const POWER_FOLLOW = { at: (u) => 1 - (1 - u) ** 1.4, when: (p) => 1 - (1 - p) ** (1 / 1.4) };
// Legs for [stem, ring]. down: from the top of the part to its bottom.
const powerRoute = (stemFirst, stemDown, ringDown) => stemFirst
  ? [{ start: 0, length: 170, down: stemDown, ease: POWER_LEAD }, { start: 140, length: 310, down: ringDown, ease: POWER_FOLLOW }]
  : [{ start: 262, length: 170, down: stemDown, ease: POWER_FOLLOW }, { start: 0, length: 300, down: ringDown, ease: POWER_LEAD }];
const POWER_PAUSE_ROUTE = powerRoute(true, true, true);
const POWER_RESUME_ROUTE = powerRoute(false, false, false);

// Milliseconds since the thread passed p. The arms meet at the base, so distance from it is
// rounded off there: the two swells join in one curve instead of a cusp.
function powerAge(ms, leg, part, p) {
  if (part) {
    const x = leg.down ? 1 - p : p;
    const q = Math.min(1, Math.sqrt(x * x + 0.04) - 0.05 * x);
    p = leg.down ? 1 - q : q;
  }
  return ms - leg.start - leg.length * leg.ease.when(p);
}

// Quick to open, a hair past full, then settles.
const powerSwell = (u) => u >= 1 ? 1
  : 1 - (1 - u) ** 2.4 * (1 + 0.2 * u) + 0.22 * Math.sin(Math.PI * u) * u * u;

// Outline of a run from a to b with a varying width and round ends.
function powerRibbon(run, a, b, width) {
  if (b - a < 1e-3) return "";
  const n = Math.max(3, Math.ceil((b - a) * 30)), left = [], right = [];
  let first = 0, last = 0;
  for (let i = 0; i <= n; i++) {
    const s = a + (b - a) * i / n, [x, y, nx, ny] = run(s);
    last = Math.max(0.01, width(s) / 2);
    if (!i) first = last;
    left.push(`${(x + nx * last).toFixed(3)} ${(y + ny * last).toFixed(3)}`);
    right.unshift(`${(x - nx * last).toFixed(3)} ${(y - ny * last).toFixed(3)}`);
  }
  const cap = (r) => `A${r.toFixed(3)} ${r.toFixed(3)} 0 0 0 `;
  return `M${left.join("L")}${cap(last)}${right.join("L")}${cap(first)}${left[0]}Z`;
}

// The thread and everything in its wake at `ms`. ink(y) is the settled colour at height y.
function paintPowerThread(ms, route, hot, ink, spark, leaving) {
  const { bases, blooms, outs, inks, sparks, stops, settled } = els.powerArt;
  if (settled) return;
  els.powerArt.settled = ms >= POWER_SETTLED_MS;
  const fronts = route.map((leg) => leg.ease.at(progress(ms, leg.start, leg.start + leg.length)));
  route.forEach((leg, part) => {
    const run = POWER_RUNS[part][1];
    stops[part].forEach((stop, i) => {
      const s = i / (POWER_STOPS - 1), age = powerAge(ms, leg, part, leg.down ? s : 1 - s);
      stop.setAttribute("stop-color", `rgb(${mixRgb(hot, ink(run(s)[1]), smooth(clamp01(age / 250)))})`);
    });
    // The empty tube dims while the thread is in it.
    const dim = smooth(progress(ms, leg.start - 30, leg.start + 110)) * (1 - progress(ms, 560, 720));
    bases[part].style.opacity = (1 - 0.62 * dim).toFixed(3);
  });
  POWER_RUNS.forEach(([part, run], i) => {
    const leg = route[part], p = fronts[part];
    // Reversing a run also flips its normals, so the outline keeps its winding for the caps.
    const along = leg.down ? run : (s) => { const [x, y, nx, ny] = run(1 - s); return [x, y, -nx, -ny]; };
    const d = powerRibbon(along, 0, p, (s) => POWER_HAIR + (POWER_WIDTH - POWER_HAIR)
      * powerSwell(clamp01((powerAge(ms, leg, part, s) - POWER_LAG_MS) / POWER_SWELL_MS)));
    inks[i].setAttribute("d", d);
    blooms[i].setAttribute("d", d);
    // The old colour tapers to meet the thread; the last of it thins to nothing.
    const left = 1 - p, taper = part ? 0.52 : 0.84;
    outs[i].setAttribute("d", !leaving ? "" : powerRibbon(along, p, 1, (s) => p > 0
      ? POWER_WIDTH * smooth(clamp01((1 - ((1 - s) / left) ** 2) * left / taper + 0.1 * left))
      : POWER_WIDTH));
    const [x, y] = along(p);
    sparks[i].setAttribute("cx", x.toFixed(3));
    sparks[i].setAttribute("cy", y.toFixed(3));
    sparks[i].style.fill = spark;
    sparks[i].style.opacity = (0.9 * progress(p, 0, 0.06) * (1 - progress(p, 0.82, 1))).toFixed(3);
  });
}

function paintPowerPause(ms) {
  paintPowerThread(ms, POWER_PAUSE_ROUTE, POWER_RED_HOT, () => POWER_RED, "#fff1f2", false);
  els.powerArt.bloom.style.opacity = (0.26 * progress(ms, 0, 160) * (1 - smooth(progress(ms, 420, 700)))).toFixed(3);
}

function paintPowerResume(ms) {
  paintPowerThread(ms, POWER_RESUME_ROUTE, POWER_AQUA,
    (y) => mixRgb(POWER_TEAL, POWER_GREEN, progress(y, 3.5, 11)), "#e6f8ff", true);
  const pulse = smooth(progress(ms, 560, 718)) * (1 - smooth(progress(ms, 718, 1000)));
  const glow = 0.26 * progress(ms, 0, 160) * (1 - progress(ms, 700, 900));
  els.powerArt.bloom.style.opacity = Math.max(glow, 0.68 * pulse).toFixed(3);
  els.powerArt.ink.style.opacity = (1 - smooth(progress(ms, 880, POWER_RESUME_MS))).toFixed(3);
}

// At rest the glyph is just its base line, neutral or red. The rest is added for the first animation.
function clearPowerArt() {
  if (!els.powerArt) return;
  const { bases, bloom, ink, blooms, outs, inks, sparks } = els.powerArt;
  for (const path of [...blooms, ...outs, ...inks]) path.removeAttribute("d");
  for (const el of [...bases, bloom, ink, ...sparks]) el.style.opacity = "";
  els.powerArt.settled = false;
}

function addPowerArt() {
  const gradients = POWER_SPANS.map(([y0, y1], part) =>
    `<linearGradient id="ps-power-ink-${part}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${y0}" y2="${y1}">` +
    Array.from({ length: POWER_STOPS }, (_, i) =>
      `<stop offset="${((POWER_RUNS[part][1](i / (POWER_STOPS - 1))[1] - y0) / (y1 - y0)).toFixed(4)}"/>`).join("") +
    "</linearGradient>").join("");
  const group = (name, attrs) => `<g class="ps-power-${name}">${POWER_RUNS.map(([part]) => `<path${attrs(`url(#ps-power-ink-${part})`)}/>`).join("")}</g>`;
  const icon = els.power.querySelector("svg");
  icon.insertAdjacentHTML("beforeend", `<defs>${gradients}</defs>` +
    group("bloom", (ink) => ` fill="${ink}" stroke="${ink}"`) + group("out", () => "") + group("ink", (ink) => ` fill="${ink}"`) +
    `<g class="ps-power-sparks">${'<circle r=".8"/>'.repeat(POWER_RUNS.length)}</g>`);
  const [base, defs, bloom, out, ink, sparks] = icon.children;
  els.powerArt = {
    bloom, ink, bases: [...base.children], blooms: [...bloom.children], outs: [...out.children],
    inks: [...ink.children], sparks: [...sparks.children], stops: [...defs.children].map((el) => [...el.children])
  };
}

function cancelPowerAnim() {
  if (powerRaf) { cancelAnimationFrame(powerRaf); powerRaf = 0; }
  powerBusy = false;
  els.power?.classList.remove("ps-power-busy");
  clearPowerArt();
}

function paintPowerLabel() {
  const label = runtime.paused ? "Resume Rapidplay" : "Pause Rapidplay";
  els.power.setAttribute("aria-pressed", String(runtime.paused));
  els.power.setAttribute("aria-label", label);
  els.power.title = label;
}

function restPower() {
  if (!els.power) return;
  els.power.classList.toggle("ps-power-paused", runtime.paused);
  paintPowerLabel();
}

function syncPower(animate = false) {
  if (!els.power) return;
  if (els.root.dataset.paused !== String(runtime.paused)) {
    // Settle the design before the playback controls animate their height.
    if (animate) stopDesignTransition();
    if (els.design) els.design.setPaused(runtime.paused);
    else {
      els.root.dataset.paused = String(runtime.paused);
      els.slider.disabled = els.presets.inert = runtime.paused;
    }
    paintReadout();
    markChips();
  }
  paintPowerLabel();
  if (powerBusy && !animate) return;
  if (animate && !els.design) {
    // A resume under a resting pointer shouldn't land on the red "pause" hover hint.
    els.power.classList.toggle("ps-power-settled", !runtime.paused && els.power.matches(":hover"));
    if (!motion.matches) {
      runPowerAnim(runtime.paused);
      return;
    }
  }
  if (!powerBusy) restPower();
}

function runPowerAnim(pausing) {
  cancelPowerAnim();
  if (!els.powerArt) addPowerArt();
  powerBusy = true;
  els.power.classList.add("ps-power-busy");
  els.power.classList.remove("ps-power-paused");
  const paint = pausing ? paintPowerPause : paintPowerResume;
  const total = pausing ? POWER_PAUSE_MS : POWER_RESUME_MS;
  const start = performance.now();
  function tick() {
    const elapsed = Math.min(total, performance.now() - start);
    paint(elapsed);
    if (elapsed < total) powerRaf = requestAnimationFrame(tick);
    else {
      cancelPowerAnim();
      restPower();
    }
  }
  tick();
}

// speed UI

function markChips() {
  if (!els.chips) return;
  const shown = runtime.paused ? 1 : runtime.speed;
  let selected;
  for (const chip of els.chips) {
    const active = Math.abs(Number(chip.dataset.speed) - shown) < 0.001;
    // Custom presets can share a speed. Keep the indicator on the one clicked.
    if (active && (!selected || chip === els.selectedChip)) selected = chip;
    chip.setAttribute("aria-pressed", String(active));
  }
  els.selectedChip = selected;
  els.design?.indicator?.select(selected);
}

function cancelSpring() {
  if (!springFrame) return;
  cancelAnimationFrame(springFrame);
  springFrame = springStamp = 0;
}

function paintReadout() {
  if (!els.readout) return;
  const shown = runtime.paused ? 1 : visualRate;
  const value = PS.formatRate(shown);
  els.slider.value = value;
  setText(els.readout, els.design ? value : value + "x");
  if (els.design) els.design.setSpeed(shown);
}

function writeRate(rate) {
  visualRate = visualTarget = PS.clampRate(rate);
  paintReadout();
}

function snapRate(rate) {
  cancelSpring();
  visualVel = 0;
  writeRate(rate);
}

function pinReadout(rate) {
  if (dragging) return;
  visualVel = 0;
  writeRate(rate);
}

function tickSpring(stamp) {
  if (dragging) { springFrame = springStamp = visualVel = 0; return; }
  const dt = Math.min(0.064, springStamp ? (stamp - springStamp) / 1000 : 1 / 60);
  springStamp = stamp;
  // Critically damped spring, capped at 14 rate units per second.
  const time = els.design ? 0.085 : 0.16;
  const omega = 2 / time, x = omega * dt;
  const decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const limit = 14 * time;
  const offset = Math.min(limit, Math.max(-limit, visualRate - visualTarget));
  const temp = (visualVel + omega * offset) * dt;
  visualVel = (visualVel - omega * temp) * decay;
  const next = visualRate - offset + (offset + temp) * decay;
  if ((visualTarget > visualRate) === (next > visualTarget)) {
    visualRate = visualTarget;
    visualVel = 0;
  } else visualRate = next;
  paintReadout();
  if (Math.abs(visualTarget - visualRate) < 0.0008 && Math.abs(visualVel) < 0.04) {
    writeRate(visualTarget);
    visualVel = springFrame = springStamp = 0;
    return;
  }
  springFrame = requestAnimationFrame(tickSpring);
}

function updateSpeed(snap) {
  if (!els.readout) return;
  visualTarget = PS.clampRate(runtime.speed);
  if (snap || dragging || !els.slider || !runtime.panelOpen || motion.matches || Math.abs(visualTarget - visualRate) < 0.001) {
    snapRate(visualTarget);
  } else if (!springFrame) springFrame = requestAnimationFrame(tickSpring);
  markChips();
}

function syncSpeedUi() {
  if (!els.readout) return;
  if (!springFrame || dragging) snapRate(runtime.speed);
  markChips();
}

function preserveAppearance(next) {
  if (editingRange) {
    if (activeRange === els.hueSlider) {
      const id = els.root.dataset.design;
      next.panelHues[id] = runtime.settings.panelHues[id];
    } else {
      next.panelOpacity = runtime.settings.panelOpacity;
    }
  }
}

// appearance

function blurForOpacity(alpha) {
  if (alpha >= 0.9) return 0;
  return Math.round(12 * (alpha < 0.55 ? (alpha - 0.1) / 0.45 : (0.9 - alpha) / 0.35));
}

function applyAppearance() {
  if (!els.panel) return;
  const alpha = PS.clampOpacity(runtime.settings.panelOpacity);
  const design = els.root.dataset.design;
  const deg = runtime.settings.panelHues[design];
  const hue = els.design ? deg : deg % 360;
  const sl = Math.round(10 + (1 - alpha) * 14) + "%";
  const panel = els.panel.style;
  panel.setProperty("--ps-hue", String(hue));
  panel.setProperty("--ps-sat", sl);
  panel.setProperty("--ps-light", sl);
  panel.setProperty("--ps-alpha", String(alpha));
  panel.setProperty("--ps-border-a", (0.08 + (1 - alpha) * 0.22).toFixed(2));
  if (els.design) {
    const root = els.root.style;
    root.setProperty("--ps-hue", String(hue));
    root.setProperty("--ps-alpha", String(alpha));
    els.opacitySlider.style.setProperty("--alpha-fill", (alpha - 0.5) * 200 + "%");
    const s = Math.max(0, (0.9 - alpha) / 0.4);
    const tone = design === "paper" || design === "porcelain"
      ? `contrast(${1 - s * .68}) brightness(${1 + s * .7})`
      : `brightness(${1 - s * .56})`;
    const filter = alpha === 1 ? "none" : `blur(${Math.min(14, (1 - alpha) * 38)}px) ${tone}`;
    root.setProperty("--ps-backdrop", filter);
    panel.setProperty("--ps-backdrop", filter);
    els.toast.style.background = "";
  } else if (els.toast) {
    if (activeRange !== els.opacitySlider) {
      const blur = blurForOpacity(alpha);
      panel.setProperty("--ps-backdrop", blur > 0 ? `blur(${blur}px) saturate(1.12)` : "none");
    }
    els.toast.style.background = `hsla(${hue}, ${sl}, ${sl}, ${Math.min(1, alpha + 0.08)})`;
  }
  els.opacityValue.textContent = Math.round(alpha * 100) + "%";
  els.hueValue.textContent = String(hue) + (els.design ? "°" : "");
  if (activeRange !== els.opacitySlider) els.opacitySlider.value = String(alpha);
  if (activeRange !== els.hueSlider) els.hueSlider.value = String(hue);
  els.hueSlider.style.accentColor = `hsl(${hue}, 70%, 55%)`;
}

function readRange() {
  if (activeRange === els.hueSlider) {
    const hue = PS.clampHue(els.hueSlider.value);
    runtime.settings.panelHues[els.root.dataset.design] = els.design ? hue : hue % 360;
  } else {
    runtime.settings.panelOpacity = PS.clampOpacity(els.opacitySlider.value);
  }
}

function rangeValue(slider, rect, clientX, thumbWidth = els.design ? 14 : 0) {
  const min = Number(slider.min), max = Number(slider.max);
  const inset = thumbWidth / 2 * rect.width / slider.offsetWidth;
  const t = Math.min(1, Math.max(0, (clientX - rect.left - inset) / Math.max(1, rect.width - 2 * inset)));
  const raw = min + t * (max - min);
  const step = Number(slider.step);
  return Number.isFinite(step) && step > 0 ? Math.round(raw / step) * step : raw;
}

function inputRange(e) {
  if (e && rangePointer == null) activeRange = e.currentTarget;
  editingRange = true;
  readRange();
  applyAppearance();
}

function finishEditsBeforeScrub() {
  if (runtime.isEditable(shadow.activeElement)) shadow.activeElement.blur();
  cancelRecording();
}

function startRange(e) {
  if ((e.button != null && e.button !== 0) || rangePointer != null || !e.isPrimary) return;
  if (els.design) finishEditsBeforeScrub();
  editingRange = true;
  activeRange = e.currentTarget;
  rangePointer = e.pointerId;
  if (els.design) {
    e.preventDefault();
    activeRange.setPointerCapture(e.pointerId);
    activeRange.classList.add("ps-scrubbing");
    moveRange(e);
  }
}

function moveRange(e) {
  if (rangePointer == null || e.pointerId !== rangePointer) return;
  if (e.pointerType === "mouse" && e.buttons === 0) { endRange(); return; }
  const rect = activeRange.getBoundingClientRect();
  const inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
  if (inside && !els.design) return;
  const next = rangeValue(activeRange, rect, e.clientX);
  if (String(activeRange.value) === String(next)) return;
  activeRange.value = String(next);
  inputRange();
}

const preventEvent = (e) => e.preventDefault();
const preventAppearancePageDrag = (e) => { if (editingRange) e.preventDefault(); };

function endRange(e) {
  if (!editingRange) return;
  if (rangePointer != null && e && e.pointerId !== rangePointer) return;
  readRange();
  const id = els.root.dataset.design;
  const change = activeRange === els.hueSlider
    ? { panelHues: { [id]: runtime.settings.panelHues[id] } }
    : { panelOpacity: runtime.settings.panelOpacity };
  editingRange = false;
  activeRange?.classList.remove("ps-scrubbing");
  activeRange = rangePointer = null;
  applyAppearance();
  // Local range edits bypass syncSettingsUi. Keep its snapshot in sync so
  // another tab can restore the previous value without being skipped.
  if (shownSettings) {
    if (change.panelHues) shownSettings.panelHues[id] = change.panelHues[id];
    else shownSettings.panelOpacity = change.panelOpacity;
  }
  runtime.persistSettings(change).catch(ignore);
  syncDesign();
}

// panel

function paintToast() {
  setText(els.toastValue, PS.formatRate(runtime.speed) + (els.design ? "×" : "x"));
}

function toastSpeed() {
  if (els.toast && !overlayReady) return showToast();
  const session = runtime.initialState;
  ensureOverlay().then(() => {
    if (session === runtime.initialState && !runtime.tornDown && !runtime.paused && !runtime.panelOpen && runtime.ownsOverlay()) showToast();
  }).catch(ignore);
}

function showToast() {
  if (!els.toast) return;
  paintToast();
  if (!els.toast.classList.contains("ps-toast-show")) {
    els.toast.hidden = false;
    els.toast.classList.add("ps-toast-show");
    placeHost(Boolean(runtime.fullscreen()));
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove("ps-toast-show");
    toastTimer = setTimeout(() => {
      if (els.toast && !els.toast.classList.contains("ps-toast-show")) {
        els.toast.hidden = true;
        if (!runtime.panelOpen) destroyOverlay();
      }
    }, 180);
  }, 700);
}

function bindPanel(on) {
  runtime.bindEvents(on, [
    [document, "pointerdown", onPagePointerDown, true],
    [window, "blur", onFrameFocus]
  ]);
}

function rememberExpansion() {
  if (runtime.settings.panelExpanded === settingsOpen) return;
  runtime.settings.panelExpanded = settingsOpen;
  runtime.persistSettings({ panelExpanded: settingsOpen }).catch(ignore);
}

function hidePanel() {
  if (runtime.tornDown) return;
  rememberExpansion();
  runtime.panelOpen = false;
  runtime.stopHold();
  endSliderDrag();
  if (editingRange) endRange();
  if (springFrame) snapRate(runtime.speed);
  stopStepper?.();
  runtime.pressedKeys.clear();
  blurOverlayControl();
  if (els.panel) els.panel.hidden = true;
  clearRecording();
  shortcutPending = false;
  destroyOverlay();
  runtime.maybeIdle();
}

function openPanel() {
  runtime.stopHold();
  if (settingsOpen !== runtime.settings.panelExpanded) {
    settingsOpen = runtime.settings.panelExpanded;
    syncDrawer();
  }
  runtime.panelOpen = true;
  lastPanelOpenAt = Date.now();
  runtime.pressedKeys.clear();
  if (els.toast) {
    els.toast.classList.remove("ps-toast-show");
    els.toast.hidden = true;
  }
  if (els.panel) els.panel.hidden = false;
  bindPanel(true);
  placeHost(Boolean(runtime.fullscreen()));
  focusOverlayPanel();
  syncSpeedUi();
  requestAnimationFrame(() => requestIdleCallback(layOutDrawer));
  refreshShortcut().catch(ignore);
  const owner = els;
  const pending = runtime.persistTimer ? runtime.persistSpeed() : Promise.resolve();
  pending.then(() => { if (owner === els) return runtime.refreshState(true); }).catch(ignore);
}

function syncScope() {
  if (!els.scope) return;
  els.scope.dataset.active = runtime.scope;
  for (const btn of els.scopeBtns) btn.setAttribute("aria-pressed", String(btn.dataset.scope === runtime.scope));
  const siteBtn = els.siteBtn;
  const site = (els.design && runtime.isTop && location.hostname) || runtime.hostname;
  siteBtn.title = site ? "Session override for " + site : "This Site";
  if (els.design?.showHostname) {
    const caption = site ? site.replace(/^www\./i, "") : "This site";
    if (siteBtn.lastChild.textContent !== caption) siteBtn.lastChild.textContent = caption;
    siteBtn.setAttribute("aria-label", site ? "This Site, " + site : "This Site");
  }
}

// designs

function loadDesigns() {
  return (designLoad ||= import("./designs.js").then(
    (mod) => (designs = mod),
    (err) => { designLoad = null; throw err; }
  ));
}

function prepareDesign(id) {
  if (id === "modern") return null;
  const mount = designs?.prepareDesignSync(id);
  return mount || loadDesigns().then((mod) => mod.prepareDesign(id));
}

function prefetchDesign(e) {
  const id = e.target.closest?.("[data-choice]")?.dataset.choice;
  if (!id || id === "modern" || els.root.dataset.design === id) return;
  loadDesigns().then((mod) => mod.prefetchDesign(id)).catch(ignore);
}

function markDesignChoices(id) {
  for (const choice of els.designChoices) {
    const selected = choice.dataset.choice === id;
    choice.setAttribute("aria-checked", String(selected));
    choice.tabIndex = selected ? 0 : -1;
  }
}

function mountDesign(id, mount) {
  endSliderDrag();
  cancelPowerAnim();
  els.design?.destroy(Boolean(mount));
  delete els.root.dataset.paused;
  els.design = mount ? mount(els, { step: runtime.stepSpeed, scrub: startSlider }) : null;
  els.root.dataset.design = id;
}

// Fade the elements that paint the backdrop. Fading an ancestor cuts off
// backdrop-filter, especially noticeable on Porcelain's two separate cards.
function designSurfaces(root) {
  return root.dataset.wide === "true"
    ? [root.querySelector(".ps-transport"), root.querySelector("#ps-settings")]
    : [root.querySelector("#ps-panel")];
}

// Keep the old sheets and IDs in a separate, inert tree. The live controls
// stay in their original shadow root and are usable throughout the fade.
function captureDesign() {
  const layer = document.createElement("div");
  layer.className = "ps-design-preview";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  layer.style.setProperty("--ps-scale", host.style.getPropertyValue("--ps-scale"));
  const copy = layer.attachShadow({ mode: "closed" });
  copy.adoptedStyleSheets = [...shadow.adoptedStyleSheets];
  const snapshot = els.root.cloneNode(true);
  copy.append(shadow.querySelector("style").cloneNode(true), snapshot);
  shadow.append(layer);
  // cloneNode doesn't copy scroll positions. Porcelain can scroll its drawer
  // independently, while all the other layouts scroll the panel.
  copy.getElementById("ps-panel").scrollTop = els.panel.scrollTop;
  copy.getElementById("ps-settings").scrollTop = els.settings.scrollTop;
  const outgoing = designSurfaces(snapshot).map(surface => surface.animate(
    { opacity: [1, 0], transform: ["none", "scale(.98)"], filter: ["blur(0px)", "blur(3px)"] },
    { duration: 170, easing: "ease-in-out", fill: "forwards" }
  ));
  return { layer, outgoing };
}

function cancelDesignEntry({ incoming, feedback }) {
  feedback.onfinish = feedback.oncancel = null;
  feedback.cancel();
  for (const animation of incoming) animation.cancel();
}

function stopDesignTransition() {
  const active = els.designTransition;
  if (!active) return;
  els.designTransition = null;
  cancelDesignEntry(active);
  for (const animation of active.outgoing) animation.cancel();
  active.layer.remove();
}

function prepareDesignTransition(animate) {
  if (!animate || motion.matches) {
    stopDesignTransition();
    return null;
  }
  // During key repeats, keep the dominant outgoing layer fading instead
  // of flashing a barely visible intermediate design at full opacity.
  const active = els.designTransition;
  if (active && active.outgoing[0].effect.getComputedTiming().progress < .5) {
    cancelDesignEntry(active);
    return active;
  }
  stopDesignTransition();
  return captureDesign();
}

function animateDesign(transition) {
  transition.incoming = designSurfaces(els.root).map(surface => surface.animate(
    { opacity: [0, 1], transform: ["scale(.985)", "none"] },
    { duration: 230, easing: "cubic-bezier(.2,.82,.24,1)" }
  ));
  const elapsed = transition.outgoing[0].currentTime;
  if (elapsed) for (const animation of transition.incoming) animation.currentTime = elapsed;
  const choice = els.designMenu.querySelector('[aria-checked="true"]');
  transition.feedback = choice.animate(
    { transform: ["scale(.94)", "scale(1.045)", "none"] },
    { duration: 270, easing: "ease-in-out" }
  );
  transition.feedback.onfinish = transition.feedback.oncancel = stopDesignTransition;
  els.designTransition = transition;
}

function syncDesign(animate = false) {
  if (editingRange) return;
  if (runtime.settings.panelDesign !== els.failedDesign) els.failedDesign = null;
  const id = els.failedDesign ? "modern" : runtime.settings.panelDesign;
  if (els.requestedDesign === id) return;
  els.requestedDesign = id;
  markDesignChoices(id);
  if (els.root.dataset.design === id) return;
  const owner = els;
  const current = () => els === owner && owner.requestedDesign === id;
  const install = (mount) => {
    if (!current() || els.root.dataset.design === id) return;
    if (editingRange) { els.requestedDesign = null; return; }
    const showMenu = settingsOpen && runtime.panelOpen;
    const transition = prepareDesignTransition(animate && showMenu);
    els.root.dataset.switching = "";
    mountDesign(id, mount);
    if (!els.design) {
      layout();
      paintReadout();
    }
    paintToast();
    updateBinds();
    syncScope();
    syncPower();
    renderChips();
    applyAppearance();
    syncDrawer();
    // Flush layout with palette transitions suppressed and the picker in view.
    // A shut drawer must not animate out of the previous design's layout.
    if (showMenu) els.designMenu.scrollIntoView({ block: "nearest", behavior: "instant" });
    else void els.root.offsetWidth;
    delete els.root.dataset.switching;
    if (transition) animateDesign(transition);
  };
  const ready = prepareDesign(id);
  if (!ready?.then) return install(ready);
  ready.then(install).catch((err) => {
    if (!current()) return;
    console.warn("[Rapidplay] Failed to load design", err);
    els.failedDesign = id;
    syncDesign();
  });
}

// overlay sync

const syncIncrement = () => { els.increment.value = PS.clampIncrement(runtime.settings.increment).toFixed(2); };

function syncOverlay() {
  if (!els.slider) return;
  syncDesign();
  syncSpeedUi();
  syncScope();
  syncPower();
  renderChips();
  syncIncrement();
  paintToast();
  applyAppearance();
  presetEditorsDirty = true;
  syncDrawer();
  updateBinds();
  shownSettings = structuredClone(runtime.settings);
}

function syncSettingsUi() {
  if (!els.slider) return;
  if (!shownSettings) { syncOverlay(); return; }
  const prev = shownSettings;
  shownSettings = structuredClone(runtime.settings);
  const changed = (k) => !PS.sameValue(prev[k], runtime.settings[k]);
  syncDesign();
  if (changed("presets")) {
    renderChips();
    presetEditorsDirty = true;
    ensurePresetEditors();
  }
  if (changed("increment")) syncIncrement();
  if (changed("panelOpacity") || changed("panelHues")) applyAppearance();
  updateBinds();
}

function renderChips() {
  const chips = [];
  for (const preset of runtime.settings.presets) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "ps-chip";
    chip.dataset.speed = String(preset.speed);
    if (els.design) els.design.styleChip(chip, preset, preset.keys.length ? PS.formatCombo(preset) : "");
    else chip.textContent = PS.formatRate(preset.speed) + "x";
    chips.push(chip);
  }
  els.presets.replaceChildren(...chips);
  els.chips = chips;
  markChips();
}

function onChipClick(e) {
  const chip = e.target.closest(".ps-chip");
  if (!chip) return;
  els.selectedChip = chip;
  runtime.setSpeed(Number(chip.dataset.speed));
}

// A shut drawer isn't laid out until the panel is on screen. Settle its closed style before
// it opens, so its transitions have somewhere to start from.
function layOutDrawer() {
  const inner = els.settings?.firstElementChild.style;
  if (!inner?.contentVisibility) return;
  inner.contentVisibility = "";
  void els.settings.offsetWidth;
}

function syncDrawer() {
  if (!els.settingsToggle) return;
  if (settingsOpen) layOutDrawer();
  if (!settingsOpen && els.settings.contains(shadow.activeElement)) focusOverlayPanel();
  if (els.design) {
    els.root.dataset.open = String(settingsOpen);
    layout();
  }
  els.settingsToggle.setAttribute("aria-expanded", String(settingsOpen));
  els.settingsToggle.setAttribute("aria-label", settingsOpen ? "Hide Settings" : "Settings");
  els.settings.classList.toggle("ps-settings-open", settingsOpen);

  els.settingsHead.classList.toggle("ps-settings-open", settingsOpen);
  for (const el of [els.settings, els.resetHotkeys]) {
    el.setAttribute("aria-hidden", String(!settingsOpen));
    el.inert = !settingsOpen;
  }
  ensurePresetEditors();
}

function bindLabel(recId, combo) {
  if (els.design && recording !== recId && !combo.keys.length) return "Assign";
  if (recording !== recId) return PS.formatCombo(combo);
  return recordingKeys.length ? recordingKeys.map((k) => PS.formatKeyLabel(k)).join(" + ") + "..." : "Press…";
}

function paintBind(btn, recId, combo) {
  setText(btn, bindLabel(recId, combo));
  btn.dataset.empty = String(!combo.keys.length);
  btn.dataset.recording = String(recording === recId);
}

function paintPresetBind(btn, preset, recId) {
  paintBind(btn, recId, presetCombo(preset));
  btn.setAttribute("aria-label", `Shortcut for ${PS.formatRate(preset.speed)}x: ${btn.textContent}`);
}

function updateBinds() {
  if (!els.toggleBind) return;
  if (chromeShortcut !== null) {
    const label = chromeShortcut ? chromeShortcut.replace(/\+/g, " + ") : "Not Set";
    setText(els.toggleBind, label);
    els.toggleBind.title = label + " (change in Chrome's shortcut settings)";
    els.toggleBind.setAttribute("aria-label", `Toggle Panel shortcut: ${label}. Opens Chrome's shortcut settings.`);
  }
  els.toggleBind.dataset.recording = String(shortcutPending);
  for (const [recId, action, when] of BIND_BUTTONS) {
    const btn = els[recId + "Bind"];
    paintBind(btn, recId, runtime.settings[SLOT_FIELDS[recId]]);
    btn.setAttribute("aria-label", `${action} when panel is ${when}: ${btn.textContent}`);
  }
  if (!els.presetBinds) return;
  for (const preset of runtime.settings.presets) {
    const recId = "preset:" + preset.id;
    const btn = els.presetBinds.get(recId);
    if (btn) paintPresetBind(btn, preset, recId);
  }
}

async function refreshShortcut(returning = false) {
  if (returning && shortcutPending) {
    shortcutPending = false;
    updateBinds();
  }
  const owner = els;
  const reply = await runtime.send({ type: "GET_SHORTCUT" });
  if (owner !== els || reply?.error || typeof reply?.shortcut !== "string") return;
  chromeShortcut = reply.shortcut;
  updateBinds();
}

async function openChromeShortcuts(e) {
  if (e && !e.isTrusted) return;
  clearRecording();
  shortcutPending = true;
  updateBinds();
  const owner = els;
  const reply = await runtime.send({ type: "OPEN_SHORTCUTS" });
  if (owner !== els) return;
  if (!reply || reply.error) { shortcutPending = false; updateBinds(); }
}

const onFocus = () => { if (runtime.panelOpen) refreshShortcut(true).catch(ignore); };

function clearRecording() {
  recording = null;
  recordingKeys = [];
  recordingHeld = new Set();
}

function cancelRecording() {
  if (!recording) return;
  clearRecording();
  updateBinds();
}

function startRecording(id) {
  shortcutPending = false;
  clearRecording();
  recording = id;
  updateBinds();
}

// preset editors

const steppersFragment = lazyTemplate(
  '<div class="ps-steppers" aria-hidden="true">' +
  '<button type="button" class="ps-stepper ps-stepper-up" tabindex="-1" title="Increase by 0.01"></button>' +
  '<button type="button" class="ps-stepper ps-stepper-down" tabindex="-1" title="Decrease by 0.01"></button></div>'
);
const presetRowFragment = lazyTemplate(
  '<div class="ps-preset-edit"><div class="ps-num-wrap ps-preset-speed">' +
  `<input type="number" min="${PS.MIN}" max="${PS.MAX}" step="0.01" size="5" inputmode="decimal" title="Preset Speed"></div>` +
  '<button type="button" class="ps-bind" title="Shortcut While the Panel Is Open"></button>' +
  '<button type="button" class="ps-icon-btn" title="Remove Preset"><span class="ps-icon-btn-mark">×</span></button></div>'
);

function attachSteppers(input, commit) {
  const steppers = steppersFragment();
  const startStepper = (delta) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.button != null && e.button !== 0) return;
    stopStepper?.();
    if (e.pointerId != null) e.currentTarget.setPointerCapture(e.pointerId);
    const step = () => commit(Number(input.value) + delta);
    step();
    let stopped = false;
    let intervalId = 0;
    const holdId = setTimeout(() => { intervalId = setInterval(step, 50); }, 380);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(holdId);
      clearInterval(intervalId);
      runtime.bindEvents(false, events);
      if (stopStepper === stop) stopStepper = null;
      runtime.saveSettings();
    };
    stopStepper = stop;
    const events = [[window, "pointerup pointercancel", stop, true]];
    runtime.bindEvents(true, events);
  };
  const [up, down] = steppers.firstChild.children;
  up.addEventListener("pointerdown", startStepper(0.01));
  down.addEventListener("pointerdown", startStepper(-0.01));
  input.parentElement.appendChild(steppers);
}

function ensurePresetEditors() {
  if (settingsOpen && presetEditorsDirty && els.presetEditors) renderPresetEditors();
}

function renderPresetEditors() {
  presetEditorsDirty = false;
  const binds = new Map();
  const rows = runtime.settings.presets.map((preset, index) => {
    const row = presetRowFragment();
    const speedInput = row.querySelector("input");
    const [, keyBtn, del] = row.firstChild.children;
    speedInput.value = PS.formatRate(preset.speed);
    speedInput.setAttribute("aria-label", `Preset ${index + 1} Speed`);
    del.setAttribute("aria-label", `Remove Preset ${index + 1}`);
    speedInput.addEventListener("change", () => {
      const rate = PS.clampRate(speedInput.value);
      // A clamped value can match the saved preset and skip the row rebuild.
      speedInput.value = PS.formatRate(rate);
      runtime.settings.presets[index].speed = rate;
      runtime.saveSettings();
    });
    attachSteppers(speedInput, (next) => {
      const rate = PS.clampRate(next);
      speedInput.value = PS.formatRate(rate);
      runtime.settings.presets[index].speed = rate;
    });
    const recId = "preset:" + preset.id;
    keyBtn.dataset.rec = recId;
    paintPresetBind(keyBtn, preset, recId);
    keyBtn.addEventListener("click", () => startRecording(recId));
    binds.set(recId, keyBtn);
    del.addEventListener("click", () => {
      runtime.settings.presets.splice(index, 1);
      runtime.saveSettings();
    });
    return row;
  });
  els.presetBinds = binds;
  els.presetEditors.replaceChildren(...rows);
  els.addPreset.hidden = runtime.settings.presets.length >= PS.MAX_PRESETS;
}

// recording

function commitRecording(stillHeld) {
  const combo = { keys: recordingKeys.slice(0, 3) };
  if (stillHeld) {
    for (const k of recordingKeys) runtime.pressedKeys.add(k);
    runtime.suppressKeys();
  }
  finishRecording(combo);
}

function finishRecording(combo) {
  const id = recording;
  clearRecording();
  if (combo.keys.length) stealCombo(combo, id);
  setSlotCombo(id, combo);
  runtime.saveSettings();
}

function recordDown(e) {
  if (!recording) return false;
  if (e.repeat) return true;
  const key = runtime.eventKey(e);
  if (key === "escape" || key === "delete" || key === "backspace") { finishRecording(PS.emptyCombo()); return true; }
  if (!runtime.usableKey(key) || recordingKeys.includes(key) || recordingKeys.length >= 3) return true;
  recordingKeys.push(key);
  recordingHeld.add(key);
  if (recordingKeys.length === 3) commitRecording(true);
  else updateBinds();
  return true;
}

function recordUp(e) {
  if (!recording) return false;
  recordingHeld.delete(runtime.eventKey(e));
  if (recordingKeys.length > 0 && recordingHeld.size === 0) commitRecording(false);
  return true;
}

// key handling

function blurOverlayControl() {
  const active = shadow?.activeElement;
  if (active && !runtime.isEditable(active) && active !== els.panel && active !== els.settings) active.blur();
}

function afterHotkey() {
  blurOverlayControl();
  if (runtime.panelOpen && runtime.fullscreen()) focusOverlayPanel();
}

function navigateDesign(e, key) {
  if (els.slider && shadow.activeElement === els.slider && /^(Arrow|Page|Home|End)/.test(e.key)) {
    endSliderDrag();
    if (springFrame || Math.abs(Number(els.slider.value) - runtime.speed) > 0.001) snapRate(runtime.speed);
  }
  if (els.designMenu?.contains(shadow.activeElement)) {
    const choices = els.designChoices;
    const i = PS.DESIGNS.indexOf(shadow.activeElement.dataset.choice);
    const next = { arrowright: i + 1, arrowdown: i + 1, arrowleft: i - 1, arrowup: i - 1, home: 0, end: choices.length - 1 }[key];
    if (typeof next === "number") {
      runtime.consume(e);
      const btn = choices[(next + choices.length) % choices.length];
      btn.focus({ preventScroll: true });
      btn.click();
      return true;
    }
    if (key === "space" || key === "enter") { stopKey(e); return true; }
  }
}

function shield(e, fullscreen, keypress) {
  if (hasFocus() || (keypress && recording)) stopKey(e);
  // In wide Porcelain the drawer is a sibling of the controls. Give Chrome
  // a scrollable focus target for navigation keys left over after shortcuts.
  const active = shadow?.activeElement;
  if (active && e.type === "keydown" && els.root.dataset.wide === "true" &&
      !els.settings.contains(active) && active !== els.slider &&
      (/^(ArrowDown|ArrowUp|PageDown|PageUp|Home|End)$/.test(e.key) || (active === els.panel && e.key === " "))) {
    if (settingsOpen) els.settings.focus({ preventScroll: true });
    else e.preventDefault();
  }
  if (fullscreen && runtime.fullscreen()) {
    const path = e.composedPath();
    if (!path.includes(els.panel) && !path.includes(host)) runtime.consume(e);
  }
}

function blur() {
  endSliderDrag();
  endRange();
  recordingHeld = new Set();
  if (recording && recordingKeys.length) { commitRecording(false); return; }
  cancelRecording();
}

const focusOverlayPanel = () => { if (els.panel && !els.panel.hidden) els.panel.focus({ preventScroll: true }); };

function pressOutside() {
  if (runtime.panelOpen && host && Date.now() - lastPanelOpenAt >= 300) hidePanel();
}

function onPagePointerDown(e) {
  if (!runtime.panelOpen || !host) return;
  const path = e.composedPath();
  if (path.includes(host.firstElementChild) || path.includes(els.panel) || path.includes(els.toast)) return;
  pressOutside();
}

// Some embeds have no content script to report a press (about:blank, data: or
// excluded sites). Focus moving into the frame under the pointer means one.
function onFrameFocus(e) {
  if (!e.isTrusted) return;
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (el?.matches(":is(iframe, frame, object, embed):hover")) pressOutside();
}

// host placement

function canHostOverlay(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = runtime.tagOf(el);
  return Boolean(tag) && !VOID_HOST_TAGS.has(tag) &&
    (!el.namespaceURI || el.namespaceURI === "http://www.w3.org/1999/xhtml");
}

function overlayParent() {
  const fs = runtime.fullscreen();
  return fs && canHostOverlay(fs) ? fs : document.documentElement || document.body || null;
}

const hostIsModal = () => Boolean(host?.matches(":modal"));
const closeHostSurface = () => { if (host?.open) host.close(); };
// A modal dialog anywhere on the page covers the panel and makes it inert, so it can't take focus.
const underModal = () => { focusOverlayPanel(); return !hasFocus(); };

// Restore the whole host style whenever it differs from ours, whoever changed it. Dropping the
// records queued so far is safe: whatever the page did before this point is already undone.
function syncHost() {
  const css = (HOST_STYLE + hostPlacement + `pointer-events:${runtime.panelOpen ? "auto" : "none"};`)
    .replaceAll(";", "!important;");
  host.toggleAttribute("data-ps-host", true);
  host.toggleAttribute("data-ps-open", runtime.panelOpen);
  // A losing declaration never reaches cssText, but page selectors can still match the raw attribute.
  // Older Chrome leaves custom properties out of both, so the scale needs its own check.
  const scale = () => host.style.getPropertyValue("--ps-scale");
  if (css !== hostCss || host.style.cssText !== hostCssText || host.getAttribute("style") !== hostCssText || scale() !== hostScale) {
    host.style.cssText = hostCss = css;
    hostCssText = host.style.cssText;
    hostScale = scale();
  }
  hostStyleObserver.takeRecords();
}

// The speed message must leave the page's focus and controls alone, so it doesn't open the
// dialog. Its fixed host already shows, except over a fullscreen element that can't contain it.
// A popover shows there. Opening one moves focus, so put it back.
function promoteToast(restack) {
  const fs = runtime.fullscreen();
  if (!host.isConnected || !els.toast || els.toast.hidden || !fs || fs.contains(host)) {
    host.removeAttribute("popover");
    return;
  }
  if (restack) host.removeAttribute("popover");
  if (host.matches(":popover-open")) return;
  const focused = document.activeElement;
  host.setAttribute("popover", "manual");
  host.showPopover();
  if (focused !== document.activeElement) focused?.focus({ preventScroll: true });
}

function promoteHost(restack) {
  try {
    if (!runtime.panelOpen) { closeHostSurface(); promoteToast(restack); return; }
    host.removeAttribute("popover");
    if (!host.isConnected) return;
    const wantModal = Boolean(runtime.fullscreen() || runtime.frameFullscreen() || forceModal);
    if (restack || (host.open && wantModal !== hostIsModal())) closeHostSurface();
    if (wantModal) {
      if (!hostIsModal()) {
        ensureBackdrop();
        host.showModal();
      }
      if (runtime.panelOpen) focusOverlayPanel();
    } else if (!host.open) {
      host.show();
      if (underModal()) {
        forceModal = true;
        promoteHost();
      }
    }
  } catch {
    try { if (!host.open) host.show(); } catch {}
  }
}

let backdropStyle = null;
function ensureBackdrop() {
  if (!document.documentElement || backdropStyle?.isConnected) return;
  backdropStyle = document.createElement("style");
  backdropStyle.id = "ps-host-backdrop";
  backdropStyle.textContent =
    "[data-ps-host]::backdrop{pointer-events:none!important;background:none!important}" +
    "[data-ps-host][data-ps-open]::backdrop{pointer-events:auto!important}";
  (document.head || document.documentElement).appendChild(backdropStyle);
}

function overlayViewport() {
  const fs = runtime.fullscreen();
  if (fs && !hostIsModal() && host && canHostOverlay(fs) && fs.contains(host) && fs !== document.documentElement) {
    const width = fs.clientWidth || window.innerWidth;
    return { width, height: fs.clientHeight || window.innerHeight, offsetTop: 0, offsetLeft: 0, containerWidth: width };
  }
  if (cachedViewport) return cachedViewport;
  const vv = window.visualViewport;
  return (cachedViewport = {
    width: vv?.width || window.innerWidth,
    height: vv?.height || window.innerHeight,
    offsetTop: vv?.offsetTop || 0,
    offsetLeft: vv?.offsetLeft || 0,
    containerWidth: window.innerWidth
  });
}

function onViewportChange(e) {
  if (e && !e.isTrusted) return;
  stopDesignTransition();
  cachedViewport = null;
  layout();
}

function layout() {
  if (!host) return;
  const view = overlayViewport();
  const margin = Math.max(8, Math.round(Math.min(view.width, view.height) * 0.012));
  const available = Math.max(1, view.width - margin * 2);
  const width = els.design ? els.design.layout(available, settingsOpen, view.height) : 380;
  const visualW = Math.min(els.design ? width : view.width * 0.23, available);
  const visualH = Math.max(120, view.height - margin * 2);
  const scale = visualW / width;
  const px = (v) => Math.round(v * 1000) / 1000 + "px";
  hostPlacement = `top:${px(view.offsetTop + margin)};` +
    `right:${px(view.containerWidth - view.offsetLeft - view.width + margin)};` +
    `width:${px(visualW)};height:auto;max-height:${px(visualH)};--ps-scale:${Math.round(scale * 1000000) / 1000000};`;
  syncHost();
  els.root.style.maxHeight = els.panel.style.maxHeight = visualH / scale + "px";
}

// Chrome owns scrolling, including momentum and interruption by another input.
// Forward only where the native action would change a focused input's value
// or scroll the page beside Porcelain's independent drawer.
function onOverlayWheel(e) {
  e.stopPropagation();
  if (e.ctrlKey) return;
  const wide = els.root.dataset.wide === "true";
  const surface = wide ? els.settings : els.panel;
  // Chrome's wheel changes a focused number field, so keep that from happening.
  const overInput = e.target === shadow.activeElement && e.target.matches("input:not([type=range])");
  // If the page cancelled this wheel in its own capture listener, Chrome
  // won't scroll the panel, so scroll it here instead.
  if (surface.contains(e.target) && !overInput && !e.defaultPrevented) return;
  e.preventDefault();
  if (wide && !settingsOpen) return;
  const zoom = Number(host.style.getPropertyValue("--ps-scale")) || 1;
  const unit = e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? surface.clientHeight :
    (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : 1) / zoom;
  surface.scrollBy({ top: e.deltaY * unit, behavior: "instant" });
}

function placeHost(restack = false) {
  if (!host) return;
  const parent = overlayParent();
  if (!parent) return;
  // show() lays the page out, so size the host before it. A modal in fullscreen may need another size.
  layout();
  if (needsPlacement(parent)) parent.appendChild(host);
  promoteHost(restack);
  layout();
}

function onFullscreenChange(e) {
  if (e && !e.isTrusted) return;
  cachedViewport = null;
  if (!runtime.isTop && !runtime.ownsFullscreen() && runtime.panelOpen) hidePanel();
  else placeHost(true);
  if (runtime.panelOpen) focusOverlayPanel();
}

const onDisplayModeChange = (e) => {
  if (e && !e.isTrusted) return;
  cachedViewport = null;
  placeHost(Boolean(runtime.fullscreen()));
};

// slider gestures

function startSlider(e, rateAt) {
  if (e.button !== 0 || !e.isPrimary || els.slider.disabled) return;
  endSliderDrag();
  if (rateAt) finishEditsBeforeScrub();
  const touch = e.pointerType === "touch";
  const threshold = (touch ? 8 : 4) / Math.min(1, window.devicePixelRatio);
  // Pen, like touch, gets unreliable native range input in Chrome, so track it directly.
  const direct = e.pointerType !== "mouse";
  gestureState = { id: e.pointerId, startX: e.clientX, touch, direct, threshold, rateAt, startSpeed: runtime.speed, clickRate: rateAt?.(e.clientX, true) };
}

function moveSlider(e) {
  const gesture = gestureState;
  if (!gesture || e.pointerId !== gesture.id) return;
  if (!gesture.touch && !(e.buttons & 1)) return endSliderDrag();
  if (!dragging && Math.abs(e.clientX - gesture.startX) < gesture.threshold) return;
  if (dragging && !gesture.rateAt && !gesture.direct) return; // Native mouse drag.
  let rate;
  if (gesture.rateAt) rate = PS.clampRate(gesture.rateAt(e.clientX, false));
  else {
    // Chrome delays native touch dragging and drops pen input. Track every pointer move using the
    // thumb widths in designs.css (Modern's native thumb is square).
    const slider = els.slider;
    const width = { capsule: 18, porcelain: 20, slip: 7 }[els.root.dataset.design] ?? slider.offsetHeight;
    rate = PS.clampRate(rangeValue(slider, slider.getBoundingClientRect(), e.clientX, width));
  }
  if (dragging && rate === runtime.speed) return;
  dragging = true;
  runtime.setSpeed(rate, { snap: true });
}

function onSliderInput() {
  if (!els.slider) return;
  const native = PS.clampRate(els.slider.value);
  if (gestureState && (!dragging || gestureState.rateAt || gestureState.direct)) {
    // Touchstart can fire input even after the ruler cancelled pointerdown.
    // Keep the original click target and let pointer moves own touch scrubbing.
    if (!dragging) gestureState.clickRate ??= native;
    els.slider.value = String(visualRate);
    return;
  }
  runtime.setSpeed(native, { snap: true });
}

function endSliderDrag(e) {
  const gesture = gestureState;
  if (gesture && e && e.pointerId !== gesture.id) return;
  gestureState = null;
  if (dragging) {
    dragging = false;
    visualVel = 0;
    writeRate(runtime.speed);
    runtime.persistSpeed();
  } else if (e?.type === "pointerup" && gesture?.clickRate != null &&
    // A hotkey, preset or remote update during the press wins over the pending click.
    Math.abs(runtime.speed - gesture.startSpeed) < 0.001) runtime.setSpeed(gesture.clickRate);
  if (e?.type?.startsWith("pointer")) blurOverlayControl();
}

// overlay DOM

function loadOverlayCss(request) {
  return cssLoad ||= (request || fetch(chrome.runtime.getURL("content/overlay.css")))
    .then(async res => {
      if (!res.ok) throw new Error("overlay.css");
      const text = await res.text();
      if (!text.trim()) throw new Error("overlay.css");
      cssText = text;
    })
    .catch(() => { cssLoad = null; });
}

function ensureOverlay(expand = false) {
  if (!overlayReady) {
    const ready = buildOverlayDom(expand).finally(() => {
      if (overlayReady === ready) overlayReady = null;
    });
    overlayReady = ready;
  }
  return overlayReady;
}

const DESIGN_RADIOS = PS.DESIGNS
  .map((id) => `<button type="button" role="radio" data-choice="${id}">${id[0].toUpperCase() + id.slice(1)}</button>`)
  .join("");

const overlayFragment = lazyTemplate(
  '<div id="ps-root" data-design="modern"><div id="ps-panel" hidden tabindex="-1">' +
  '<div class="ps-row"><div id="ps-readout">1.00x</div>' +
  '<button type="button" id="ps-power" aria-pressed="false" aria-label="Pause Rapidplay" title="Pause Rapidplay">' +
  '<span class="ps-power-face"><svg class="ps-power-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g class="ps-power-base">' +
  '<path d="M12 4.1v7.15"/><path d="M8.12 7.38a5.88 5.88 0 1 0 7.76 0"/></g></svg></span></button></div>' +
  '<input id="ps-slider" type="range" min="0.25" max="5" step="0.01" value="1" aria-label="Playback Speed">' +
  '<div class="ps-segment" id="ps-scope" data-active="global"><div class="ps-segment-thumb" aria-hidden="true"></div>' +
  '<button type="button" data-scope="global">All Tabs</button><button type="button" data-scope="tab">This Tab</button>' +
  '<button type="button" data-scope="site">This Site</button></div>' +
  '<div id="ps-presets"></div>' +
  '<div class="ps-settings-head"><button type="button" id="ps-settings-toggle" aria-expanded="false" aria-controls="ps-settings" aria-label="Settings">' +
  '<svg class="ps-gear" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" ' +
  'd="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94L14.4 2.81c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41L9.25 5.35c-.59.24-1.13.57-1.62.94L5.24 5.33c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.63-.07.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/></svg>' +
  '<span class="ps-toggle-words"><span class="ps-hide-slot" aria-hidden="true"><span class="ps-hide-word">Hide&nbsp;</span></span>' +
  '<span class="ps-settings-word">Settings</span></span></button>' +
  '<button type="button" id="ps-reset-hotkeys" aria-hidden="true" inert title="Clear Slower and Faster hotkeys">Reset Hotkeys</button></div>' +
  '<div id="ps-settings" tabindex="-1" aria-hidden="true"><div class="ps-settings-inner"><div class="ps-settings-body">' +
  '<div class="ps-field ps-toggle-field" id="ps-toggle-field"><span class="ps-toggle-label">Toggle Panel</span>' +
  '<button type="button" class="ps-bind" id="ps-toggle-bind" aria-label="Toggle Panel shortcut. Opens Chrome\'s shortcut settings.">…</button></div>' +
  '<div class="ps-keymap">' +
  BIND_BUTTONS.map(([id, label, when]) => {
    const down = id.startsWith("down");
    const heading = down ? `<div class="ps-label">While Panel Is ${when === "open" ? "Open" : "Closed"}</div>` : "";
    return heading + `<div class="ps-field"><span>${label}</span><button type="button" class="ps-bind" id="ps-${down ? "down" : "up"}-${when}"></button></div>`;
  }).join("") + '</div>' +
  '<div class="ps-field"><span>Step Size</span><div class="ps-num-wrap ps-increment-wrap">' +
  '<input id="ps-increment" aria-label="Step Size" type="number" min="0.01" max="1" step="0.01" value="0.25"></div></div>' +
  '<div class="ps-label">Appearance</div><div id="ps-design" role="radiogroup" aria-label="Design">' + DESIGN_RADIOS + '</div>' +
  '<div class="ps-field-stack"><div class="ps-field-top"><span>Opacity</span><span id="ps-opacity-value">90%</span></div>' +
  '<input id="ps-opacity" type="range" min="0.5" max="1" step="0.01" value="0.9" aria-label="Panel Opacity"></div>' +
  '<div class="ps-field-stack"><div class="ps-field-top"><span>Hue</span><span id="ps-hue-value">220</span></div>' +
  '<input id="ps-hue" type="range" min="0" max="360" step="1" value="220" aria-label="Panel Hue"></div>' +
  '<div class="ps-label">Presets</div><div id="ps-preset-editors"></div>' +
  '<button type="button" id="ps-add-preset">Add Preset</button>' +
  '</div></div></div></div><div id="ps-toast" hidden><span id="ps-toast-value">1.00x</span></div></div>'
);

async function buildOverlayDom(expand = false) {
  const session = runtime.initialState;
  const cancelled = () => host || runtime.tornDown || session !== runtime.initialState || !runtime.ownsOverlay();
  if (cancelled()) return;
  let designId = runtime.settings.panelDesign;
  let design = prepareDesign(designId);
  if (!cssText || !runtime.stateReady) {
    design?.catch?.(ignore);
    await Promise.all([loadOverlayCss(), session]);
    if (cancelled() || !cssText) return;
    if (runtime.settings.panelDesign !== designId) {
      designId = runtime.settings.panelDesign;
      design = prepareDesign(designId);
    }
  }
  let failedDesign = null;
  if (design?.then) {
    try { design = await design; }
    catch (err) { console.warn("[Rapidplay] Failed to load design", err); failedDesign = designId; design = null; }
    if (cancelled()) return;
  }

  // Snapshot viewport before mutating the shadow DOM so layout stays clean.
  cachedViewport = null;
  overlayViewport();

  host = document.createElement("dialog");
  host.setAttribute("data-ps-host", "");
  host.setAttribute("aria-label", "Rapidplay");
  host.draggable = false;
  runtime.bindEvents(true, [
    [host, "dragstart cancel", preventEvent],
    // Chrome closes a modal dialog on a second Escape even when cancel is prevented.
    [host, "close", () => { if (runtime.panelOpen && !host.open) hidePanel(); }],
    ...runtime.keyEvents(host)
  ]);
  bindShield(host);
  hostStyleObserver = new MutationObserver(layout);
  hostStyleObserver.observe(host, HOST_OBSERVE);
  const mount = document.createElement("div");
  mount.setAttribute("data-ps-mount", "");
  // Page rules such as "dialog > div" can match the mount.
  mount.style.cssText = "all:initial!important;display:block!important;width:100%!important;pointer-events:inherit!important";
  host.appendChild(mount);
  try { shadow = mount.attachShadow({ mode: "closed" }); }
  catch { destroyOverlay(); return; }

  const style = document.createElement("style");
  style.textContent = cssText;
  shadow.appendChild(style);
  bindShield(shadow);

  const fragment = overlayFragment();
  const root = fragment.firstElementChild;
  els = {
    root, failedDesign, chips: [], presetBinds: null,
    settingsHead: root.querySelector(".ps-settings-head")
  };
  const aliases = {
    design: "designMenu", opacity: "opacitySlider", hue: "hueSlider"
  };
  for (const node of root.querySelectorAll("[id]")) {
    const key = node.id.slice(3).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    els[SLOT_FIELDS[key] ? key + "Bind" : aliases[key] || key] = node;
  }
  els.scopeBtns = [...els.scope.querySelectorAll("button")];
  els.siteBtn = els.scopeBtns.find((b) => b.dataset.scope === "site");
  els.designChoices = [...els.designMenu.children];
  shadow.appendChild(fragment);
  wireOverlay();

  settingsOpen = expand ? runtime.settings.panelExpanded : false;
  if (!settingsOpen) els.settings.firstElementChild.style.contentVisibility = "hidden";
  if (design) mountDesign(designId, design);
  shownSettings = null;
  presetEditorsDirty = true;
  toggleUiEvents(true);
  runtime.startMediaObserver();
  syncOverlay();
}

function onDesignChoice(e) {
  const id = e.target.closest("[data-choice]")?.dataset.choice;
  if (!id || (els.requestedDesign === id && !els.failedDesign)) return;
  els.failedDesign = null;
  runtime.settings.panelDesign = id;
  syncDesign(true);
  runtime.persistSettings({ panelDesign: id }).catch(ignore);
}

function onShadowMouseDown(e) {
  const target = e.target;
  if (!target?.closest || runtime.isEditable(target)) return;
  if (!target.closest("input[type='range']") && target.closest("button")) {
    e.preventDefault();
    if (!hasFocus()) focusOverlayPanel();
  }
}

const blurRangeOnPointerUp = (e) => { if (e.target?.matches?.("input[type='range']")) e.target.blur(); };

function onSettingsToggle() {
  stopDesignTransition();
  settingsOpen = !settingsOpen;
  rememberExpansion();
  if (settingsOpen) { refreshShortcut().catch(ignore); updateBinds(); }
  else { clearRecording(); shortcutPending = false; }
  syncDrawer();
}

function onResetHotkeys() {
  clearRecording();
  for (const slot in SLOT_FIELDS) runtime.settings[SLOT_FIELDS[slot]] = PS.emptyCombo();
  runtime.saveSettings();
}

function onPanelPointerDown(e) {
  if (!recording || e.target?.closest?.(".ps-bind, #ps-reset-hotkeys")) return;
  clearRecording();
  updateBinds();
}

function setIncrement(value) {
  runtime.settings.increment = PS.clampIncrement(value);
  els.increment.value = runtime.settings.increment.toFixed(2);
}

function onAddPreset() {
  if (runtime.settings.presets.length >= PS.MAX_PRESETS) return;
  runtime.settings.presets.push({ id: "p" + Date.now().toString(36), speed: 1, keys: [] });
  runtime.saveSettings();
}

function wireOverlay() {
  const { slider, designMenu } = els;
  runtime.bindEvents(true, [
    [shadow, "mousedown", onShadowMouseDown],
    [els.root, "wheel", onOverlayWheel, { passive: false }],
    [shadow, "dragstart", preventEvent],
    [shadow, "pointerup", blurRangeOnPointerUp],
    [shadow, "lostpointercapture", endSliderDrag],
    [designMenu, "click", onDesignChoice],
    [designMenu, "pointerover focusin", prefetchDesign],
    [els.power, "click", () => { if (!powerBusy) runtime.togglePausedFromUi().catch(ignore); }],
    [els.power, "pointerleave", () => els.power.classList.remove("ps-power-settled")],
    [slider, "pointerdown", startSlider],
    [slider, "pointermove", moveSlider],
    [slider, "input", onSliderInput],
    [slider, "pointerup pointercancel", endSliderDrag],
    [els.scope, "click", e => {
      const btn = e.target.closest("button[data-scope]");
      if (btn) runtime.setScope(btn.dataset.scope);
    }],
    [els.presets, "click", onChipClick],
    [els.settingsToggle, "click", onSettingsToggle],
    [els.resetHotkeys, "click", onResetHotkeys],
    [els.toggleBind, "click", e => openChromeShortcuts(e).catch(ignore)],
    [els.panel, "pointerdown", onPanelPointerDown],
    [els.increment, "change", () => { setIncrement(els.increment.value); runtime.saveSettings(); }],
    [els.addPreset, "click", onAddPreset]
  ]);
  for (const [id] of BIND_BUTTONS) els[id + "Bind"].addEventListener("click", () => startRecording(id));
  attachSteppers(els.increment, setIncrement);
  for (const range of [els.opacitySlider, els.hueSlider]) {
    runtime.bindEvents(true, [
      [range, "pointerdown", startRange],
      [range, "input", inputRange],
      [range, "pointerup pointercancel change", endRange]
    ]);
  }
}

function needsPlacement(parent) {
  return host.parentNode !== parent || (parent && parent === runtime.fullscreen() && parent.lastElementChild !== host);
}

function checkHost() {
  if (!host) return;
  if (backdropStyle && !backdropStyle.isConnected) ensureBackdrop();
  if (!host.isConnected || needsPlacement(overlayParent())) placeHost();
}

function toggleUiEvents(on) {
  if (uiEventsBound === on || (on && runtime.tornDown)) return;
  uiEventsBound = on;
  fullscreenMode ||= matchMedia("(display-mode: fullscreen)");
  runtime.bindEvents(on, [
    [window, "pointermove", moveSlider, true],
    [window, "pointermove", moveRange, true],
    [window, "pointerup pointercancel", endSliderDrag, true],
    [window, "pointerup pointercancel", endRange, true],
    [window, "dragstart selectstart", preventAppearancePageDrag, true],
    [window, "resize", onViewportChange],
    [window, "focus", onFocus],
    [window.visualViewport, "resize scroll", onViewportChange],
    [motion, "change", stopDesignTransition],
    [document, "fullscreenchange webkitfullscreenchange", onFullscreenChange],
    [fullscreenMode, "change", onDisplayModeChange]
  ]);
}

function destroyOverlay() {
  stopDesignTransition();
  overlayReady = null;
  clearTimeout(toastTimer);
  toastTimer = 0;
  bindPanel(false);
  cancelSpring();
  cancelPowerAnim();
  toggleUiEvents(false);
  els.design?.destroy();
  designs?.releaseFonts();
  hostStyleObserver?.disconnect();
  hostStyleObserver = null;
  if (host) { closeHostSurface(); host.remove(); }
  backdropStyle?.remove();
  backdropStyle = null;
  host = shadow = shownSettings = gestureState = activeRange = rangePointer = cachedViewport = null;
  els = {};
  presetEditorsDirty = true;
  dragging = editingRange = forceModal = false;
}
