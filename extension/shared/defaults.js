const DEFAULT_HUES = { modern: 220, instrument: 190, capsule: 212, paper: 220, shuttle: 38, porcelain: 228, slip: 358 };
const KEY_LABELS = {
  ctrl: "Ctrl", alt: "Alt", shift: "Shift", meta: "Meta", space: "Space", escape: "Esc",
  enter: "Enter", tab: "Tab", backspace: "Backspace", delete: "Delete",
  arrowup: "Up", arrowdown: "Down", arrowleft: "Left", arrowright: "Right"
};
function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b) || (Array.isArray(a) && a.length !== b.length)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (!Object.hasOwn(b, k) || !sameValue(a[k], b[k])) return false;
  return true;
}

function clampDecimal(n, min, max, fallback) {
  const x = Math.round(Number(n) * 100) / 100;
  return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : fallback;
}

const PS = {
  MIN: 0.25,
  MAX: 5,
  MAX_PRESETS: 12,
  DEFAULT_RATE: 1,
  DESIGNS: Object.keys(DEFAULT_HUES),
  sameValue,

  isIgnoredHostname(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
    return h === "spotify.com" || h.endsWith(".spotify.com");
  },

  DEFAULT_SETTINGS: {
    speedDownOpen: { keys: ["z"] },
    speedUpOpen: { keys: ["c"] },
    speedDownClosed: { keys: [] },
    speedUpClosed: { keys: [] },
    increment: 0.25,
    panelDesign: "modern",
    panelExpanded: false,
    panelOpacity: 0.9,
    panelHuesVersion: 3,
    panelHues: DEFAULT_HUES,
    presets: [
      { id: "p1", speed: 0.5, keys: ["1"] },
      { id: "p2", speed: 1, keys: ["2"] },
      { id: "p3", speed: 1.25, keys: ["3"] },
      { id: "p4", speed: 1.5, keys: ["4"] },
      { id: "p5", speed: 2, keys: ["5"] },
      { id: "p6", speed: 2.5, keys: ["6"] }
    ]
  },

  clampRate(n) { return clampDecimal(n, PS.MIN, PS.MAX, PS.DEFAULT_RATE); },

  formatRate: (n) => PS.clampRate(n).toFixed(2),

  clampIncrement(n) { return clampDecimal(n, 0.01, 1, 0.25); },

  stepRate(current, dir, increment) {
    const next = Math.round(PS.clampRate(current) * 100) + (dir < 0 ? -1 : 1) * Math.round(PS.clampIncrement(increment) * 100);
    return Math.min(PS.MAX * 100, Math.max(PS.MIN * 100, next)) / 100;
  },

  clampHue(n) {
    const x = Math.round(Number(n));
    if (!Number.isFinite(x)) return DEFAULT_HUES.modern;
    return x === 360 ? 360 : ((x % 360) + 360) % 360;
  },

  mergePanelHues(saved, design) {
    const hues = { ...DEFAULT_HUES };
    if (saved.panelHues == null) {
      const legacy = PS.clampHue(saved.panelHue);
      if (saved.panelHue != null && legacy !== 220) hues[design] = legacy;
      return hues;
    }
    for (const id of PS.DESIGNS) {
      if (Number.isFinite(saved.panelHues[id])) hues[id] = PS.clampHue(saved.panelHues[id]);
    }
    if (saved.panelHuesVersion == null) {
      if (hues.paper === 22) hues.paper = DEFAULT_HUES.paper;
      if (hues.slip === 262) hues.slip = DEFAULT_HUES.slip;
    } else if (saved.panelHuesVersion === 2 && hues.slip === 278) {
      hues.slip = DEFAULT_HUES.slip;
    }
    return hues;
  },

  clampOpacity(n) { return clampDecimal(n, 0.5, 1, 0.9); },

  isPaused: (v) => v === true,

  normalizeKey(key) {
    if (key == null || key === "") return "";
    const k = String(key).toLowerCase();
    return k === " " ? "space" : k === "control" ? "ctrl" : k;
  },

  canonicalKeys(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      const k = PS.normalizeKey(item);
      if (!k || out.includes(k)) continue;
      out.push(k);
      if (out.length === 3) break;
    }
    return out;
  },

  comboKeys(c) {
    if (!c || typeof c !== "object") return [];
    if (Array.isArray(c.keys)) return PS.canonicalKeys(c.keys);
    const keys = ["ctrl", "alt", "shift", "meta"].filter((m) => c[m]);
    const k = PS.normalizeKey(c.key || "");
    if (k && !keys.includes(k)) keys.push(k);
    return PS.canonicalKeys(keys);
  },
  comboSignature: (c) => PS.comboKeys(c).sort().join("+"),
  emptyCombo: () => ({ keys: [] }),

  asCombo(value) {
    return { keys: typeof value === "string" ? PS.canonicalKeys([value]) : PS.comboKeys(value) };
  },

  formatCombo(combo) {
    const keys = PS.comboKeys(combo);
    return keys.length ? keys.map(PS.formatKeyLabel).join(" + ") : "Not Set";
  },

  formatKeyLabel(key) {
    if (!key) return "Not Set";
    const k = PS.normalizeKey(key);
    if (Object.hasOwn(KEY_LABELS, k)) return KEY_LABELS[k];
    return k[0].toUpperCase() + k.slice(1);
  },

  allowedScope: (s) => (s === "tab" || s === "site" ? s : "global"),

  mergePresets(saved) {
    if (!Array.isArray(saved)) return structuredClone(PS.DEFAULT_SETTINGS.presets);
    const used = new Set();
    return saved.slice(0, PS.MAX_PRESETS).map((p, i) => {
      let id = p && typeof p.id === "string" && p.id ? p.id : `p${i + 1}`;
      let n = i + 1;
      while (used.has(id)) id = `p${++n}`;
      used.add(id);
      return {
        id,
        speed: PS.clampRate(p?.speed),
        keys: PS.asCombo(p && (p.keys != null ? { keys: p.keys } : p.combo ?? p.key)).keys
      };
    });
  },

  mergeSettings(saved) {
    const base = PS.DEFAULT_SETTINGS;
    if (!saved || typeof saved !== "object") return structuredClone(base);
    const panelDesign = PS.DESIGNS.includes(saved.panelDesign) ? saved.panelDesign : base.panelDesign;
    const downOpen = saved.speedDownOpen ?? saved.speedDownKey;
    const upOpen = saved.speedUpOpen ?? saved.speedUpKey;
    return {
      speedDownOpen: downOpen == null ? { keys: base.speedDownOpen.keys.slice() } : PS.asCombo(downOpen),
      speedUpOpen: upOpen == null ? { keys: base.speedUpOpen.keys.slice() } : PS.asCombo(upOpen),
      speedDownClosed: PS.asCombo(saved.speedDownClosed),
      speedUpClosed: PS.asCombo(saved.speedUpClosed),
      increment: PS.clampIncrement(saved.increment),
      panelDesign,
      panelExpanded: typeof saved.panelExpanded === "boolean" ? saved.panelExpanded : base.panelExpanded,
      panelOpacity: saved.panelOpacity == null ? base.panelOpacity : PS.clampOpacity(saved.panelOpacity),
      panelHuesVersion: base.panelHuesVersion,
      panelHues: PS.mergePanelHues(saved, panelDesign),
      presets: PS.mergePresets(saved.presets)
    };
  }
};

export { PS as PlaybackSpeed };
