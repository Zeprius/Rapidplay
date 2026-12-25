const WIDTHS = { instrument: 328, capsule: 372, paper: 324, shuttle: 344, porcelain: 276, slip: 354 };
const fonts = { paper: "serif", instrument: "mono", shuttle: "mono", slip: "mono" };
const sheets = new Map();
const faces = new Map();
const registeredFonts = new Set();
let styles;

async function resource(path) {
  const res = await fetch(chrome.runtime.getURL("content/" + path));
  if (!res.ok) throw new Error(path);
  return res;
}

async function sections() {
  const res = await resource("styles/designs.css");
  const parts = (await res.text()).split(/^\/\*@design:(\w+)\*\/\r?$/m);
  const map = new Map();
  for (let i = 1; i < parts.length; i += 2) map.set(parts[i], parts[i + 1]);
  return map;
}

async function prepareSheets(id) {
  styles ??= sections().catch(err => { styles = null; throw err; });
  const css = await styles;
  for (const key of ["shared", id]) {
    if (sheets.has(key)) continue;
    if (!css.has(key)) throw new Error(key);
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css.get(key));
    sheets.set(key, sheet);
  }
}

async function loadFont(name) {
  const res = await resource("fonts/" + name + ".woff2");
  const mono = name === "mono";
  return new FontFace(mono ? "RP Mono" : "RP Serif", await res.arrayBuffer(), { weight: mono ? "500" : "400" }).load();
}

const mounter = (id, font) => (els, actions) => mount(id, els, actions, [sheets.get("shared"), sheets.get(id)], font);

export async function prepareDesign(id) {
  const name = fonts[id];
  if (name && !faces.has(name)) {
    faces.set(name, loadFont(name).then(face => {
      faces.set(name, face);
      return face;
    }).catch(() => { faces.delete(name); return null; }));
  }
  const [, font] = await Promise.all([prepareSheets(id), faces.get(name)]);
  return mounter(id, font);
}

export function prepareDesignSync(id) {
  const name = fonts[id];
  const font = faces.get(name);
  return sheets.has(id) && (!name || font instanceof FontFace) ? mounter(id, font) : null;
}

export function prefetchDesign(id) {
  if (WIDTHS[id]) prepareDesign(id).catch(() => {});
}

export function releaseFonts() {
  for (const font of registeredFonts) document.fonts.delete(font);
  registeredFonts.clear();
}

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

const icon = (paths, name = "") =>
  `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

const scopeIcons = {
  global: lazyTemplate(icon('<rect x="3" y="7" width="14" height="13" rx="2"/><path d="M7 4h12a2 2 0 0 1 2 2v10M3 11h14"/>') + "<span></span>"),
  tab: lazyTemplate(icon('<rect x="3" y="4.5" width="18" height="15" rx="2.4"/><path d="M3 9h18"/>') + "<span></span>"),
  site: lazyTemplate(icon('<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>') + "<span></span>")
};
const brandIcon = lazyTemplate(icon(
  '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M6.4 5C6.4 2.7 9 1.1 11.5 2.6L22.4 9.4C24.5 10.7 24.5 13.6 22.4 14.9L11.4 21.4C8.8 22.9 6.6 21.5 6.6 18.8V16.5Q6.6 15.2 5.3 15.2H2.6C.9 15.2.9 13 2.6 13H8.3C9.7 13 9.7 11 8.3 11H1.3C-.4 11-.4 8.8 1.3 8.8H7.8C9.8 8.8 9.4 7.5 8.3 6.9L7.4 6.4Q6.4 5.9 6.4 5ZM11.8 8.2V16.1L18.8 12.1Z"/>',
  "ps-brand"));
const tuneIcon = lazyTemplate(icon(
  '<path d="M3 7h4m5 0h9M3 17h9m5 0h4"/><circle cx="9.5" cy="7" r="2.5"/><circle cx="14.5" cy="17" r="2.5"/>',
  "ps-tune"));
const powerParts = lazyTemplate('<span class="ps-power-label"></span><span class="ps-switch"></span>');
const keymapHeads = lazyTemplate("<small>Slower</small><small>Faster</small>");
const SCALE_MARKS = [1, 2, 3, 4, 5].map((n) => `<span style="left:${(n - .25) / 4.75 * 100}%">${n}×</span>`).join("");

function railHtml(id) {
  if (id === "slip") {
    const slashes = Array.from({ length: 35 }, (_, i) => `M${i * 6} 16l5-16h3l-5 16Z`).join("");
    return `<svg class="ps-bars" aria-hidden="true" viewBox="0 0 212 16" preserveAspectRatio="none"><path d="${slashes}"/><path d="${slashes}"/></svg>`;
  }
  if (!["instrument", "shuttle", "paper"].includes(id)) return "";
  let bars = "";
  if (id !== "instrument") {
    for (let i = 0; i <= 76; i += id === "paper" ? 4 : 1) {
      bars += `<i class="${(i + 4) % 16 ? "" : "major"}" style="--index:${i}"></i>`;
    }
  }
  return `<div class="ps-ruler" aria-hidden="true">${bars}</div><div class="ps-scale" aria-hidden="true">${SCALE_MARKS}</div>`;
}

const transports = {};
function transportFor(id) {
  transports[id] ||= lazyTemplate(
    `<div class="ps-transport"><div class="ps-idle">Paused in all tabs. Media plays at 1×.</div><div class="ps-rail">${railHtml(id)}</div></div>`);
  return transports[id]().firstElementChild;
}

function div(className) {
  const el = document.createElement("div");
  el.className = className;
  return el;
}

// Defer the first measurement until layout.
function presetIndicator(presets, id) {
  const underline = id === "paper" || id === "slip";
  const bank = div("ps-preset-bank");
  const indicator = div(underline ? "ps-preset-line" : "ps-preset-highlight");
  indicator.setAttribute("aria-hidden", "true");
  presets.before(bank);
  bank.append(presets, indicator);
  let selected;
  let observed = false;
  function position() {
    if (!selected || !selected.offsetWidth) {
      indicator.removeAttribute("data-visible");
      return;
    }
    let width = selected.offsetWidth, x = selected.offsetLeft, y = selected.offsetTop;
    if (underline) {
      const paper = id === "paper";
      width = paper ? selected.firstElementChild.offsetWidth + 4 : width - 16;
      x += (selected.offsetWidth - width) / 2;
      y += selected.offsetHeight - (paper ? 5 : 2);
    } else {
      indicator.style.height = selected.offsetHeight + "px";
    }
    indicator.style.width = width + "px";
    indicator.style.transform = `translate(${x}px, ${y}px)`;
    if (!indicator.dataset.visible) {
      void indicator.offsetWidth;
      indicator.dataset.visible = "true";
    }
  }
  const observer = new ResizeObserver(() => {
    observed = true;
    position();
  });
  observer.observe(presets);
  return {
    select(chip) {
      if (chip === selected) return;
      selected = chip;
      if (observed) position();
    },
    destroy() {
      observer.disconnect();
      bank.replaceWith(presets);
    }
  };
}

function stepButton(label, dir, step) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "ps-" + label.toLowerCase();
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.textContent = dir < 0 ? "−" : "+";
  btn.addEventListener("click", () => step(dir));
  return btn;
}

function mount(id, els, actions, sheets, font) {
  const { root, panel, scopeBtns, slider, readout, scope, presets, power, settingsHead, settingsToggle, resetHotkeys } = els;
  const slip = id === "slip", paper = id === "paper", porcelain = id === "porcelain";
  const shadow = root.getRootNode();
  shadow.adoptedStyleSheets = sheets;
  if (font && !registeredFonts.has(font)) {
    document.fonts.add(font);
    registeredFonts.add(font);
  }

  const row = readout.parentElement;
  const transport = transportFor(id);
  const rail = transport.lastElementChild;
  panel.prepend(transport);
  transport.prepend(row);
  rail.append(slider);
  rail.after(scope, presets, settingsHead);
  const scale = rail.querySelector(".ps-scale");
  if (scale) {
    rail.addEventListener("pointerdown", (e) => {
      if (slider.disabled || e.button !== 0 || !e.isPrimary) return;
      e.preventDefault();
      e.stopPropagation();
      rail.setPointerCapture(e.pointerId);
      const { left, width, top } = scale.getBoundingClientRect();
      const onLabels = e.clientY >= top;
      actions.scrub(e, (x, tap) => {
        const rate = .25 + (x - left) / width * 4.75;
        if (!tap) return rate;
        const mark = onLabels ? Math.round(rate) : Math.round(rate * 4) / 4;
        return Math.abs(mark - rate) * width / 4.75 <= (onLabels ? 10 : 3) ? mark : rate;
      });
    }, true);
  }
  if (slip) settingsHead.before(power);
  const indicator = paper || slip || porcelain || id === "instrument" ? presetIndicator(presets, id) : null;

  let slower, faster;
  if (porcelain || id === "capsule") {
    slower = stepButton("Slower", -1, actions.step);
    faster = stepButton("Faster", 1, actions.step);
    readout.before(slower);
    readout.after(faster);
  }

  const added = slower ? [slower, faster] : [];
  function insert(parent, template, first = false) {
    const fragment = template();
    const node = fragment.firstChild;
    added.push(...fragment.childNodes);
    if (first) parent.prepend(fragment);
    else parent.append(fragment);
    return node;
  }
  if (porcelain) {
    insert(power, brandIcon);
    insert(els.toast, brandIcon, true);
  }
  const powerLabel = insert(power, powerParts);
  insert(settingsToggle, tuneIcon);
  const heading = div("ps-section-head");
  heading.append("Shortcuts", resetHotkeys);
  els.toggleField.before(heading);
  const keymap = root.querySelector(".ps-keymap");
  const keyLabels = keymap.querySelectorAll(".ps-label");
  const originalLabels = [...keyLabels].map((el) => el.textContent);
  keyLabels[0].textContent = "Panel open";
  keyLabels[1].textContent = "Panel closed";
  insert(keymap, keymapHeads, true);
  const labels = scopeBtns.map((btn) => btn.textContent);
  scopeBtns.forEach((btn, i) => {
    btn.setAttribute("aria-label", labels[i]);
    btn.title = labels[i];
    btn.replaceChildren(scopeIcons[btn.dataset.scope]());
    btn.lastChild.textContent = labels[i].replace(/ (.)/, (_, c) => " " + c.toLowerCase());
  });

  let resize;
  function changePausedLayout(value) {
    const animate = root.dataset.paused != null && !panel.hidden &&
      (slip || porcelain || id === "shuttle") &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const from = animate && transport.offsetHeight;
    resize?.cancel();
    root.dataset.paused = String(value);
    if (!animate) return;
    const to = transport.offsetHeight;
    if (from === to) return;
    resize = transport.animate(
      { height: [from + "px", to + "px"], overflow: ["clip", "clip"], alignContent: ["start", "start"] },
      { duration: 280, easing: "cubic-bezier(.2,.82,.24,1)" }
    );
  }

  return {
    indicator,
    showHostname: slip || paper || id === "capsule",
    layout(available, open, height) {
      const wide = porcelain && available >= 740 && height >= 350;
      const width = wide && open ? 610 : WIDTHS[id];
      root.dataset.wide = String(wide);
      root.style.width = width + "px";
      return width;
    },
    setSpeed(rate) {
      const p = (rate - .25) / 4.75;
      rail.style.setProperty("--ps-fill", p * 100 + "%");
      if (slip) rail.style.setProperty("--bar-edge", Math.round(p * 35) * 6 / 212 * 100 + "%");
      if (id === "instrument") els.toast.style.setProperty("--ps-fill", p * 100 + "%");
      if (id === "shuttle") rail.style.setProperty("--ps-position", String(p * 76));
    },
    setPaused(value) {
      if (root.dataset.paused === String(value)) return;
      powerLabel.textContent = (value ? "Resume" : "Pause") + (slip ? "" : " Rapidplay");
      changePausedLayout(value);
      if (slower) slower.disabled = faster.disabled = value;
      slider.disabled = presets.inert = value;
    },
    styleChip(chip, preset, combo) {
      if (paper) {
        const span = document.createElement("span");
        span.textContent = String(preset.speed);
        chip.replaceChildren(span);
      } else chip.textContent = String(preset.speed);
      chip.title = preset.speed + "×" + (combo ? " · " + combo : "");
      if (slip && combo) {
        const kbd = document.createElement("kbd");
        kbd.textContent = combo;
        chip.append(kbd);
      }
    },
    destroy(replacing = false) {
      indicator?.destroy();
      resize?.cancel();
      if (!replacing) shadow.adoptedStyleSheets = [];
      slider.disabled = presets.inert = false;
      if (slip) row.append(power);
      root.style.removeProperty("width");
      delete root.dataset.paused;
      delete root.dataset.open;
      delete root.dataset.wide;
      for (const node of added) node.remove();
      settingsHead.append(resetHotkeys);
      heading.remove();
      keyLabels.forEach((el, i) => { el.textContent = originalLabels[i]; });
      scopeBtns.forEach((btn, i) => {
        btn.removeAttribute("aria-label");
        btn.removeAttribute("title");
        btn.textContent = labels[i];
      });
      transport.replaceWith(row, slider, scope, presets, settingsHead);
    }
  };
}
