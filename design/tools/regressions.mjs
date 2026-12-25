// Real extension checks for interactions that involve more than one edit,
// document, frame or worker lifetime. Run with npm run test:regressions.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// Background documents may not receive animation frames. Poll from Node.
async function eventually(read, expected, timeout = 3000) {
  const end = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (value === expected) return;
    await sleep(40);
  } while (Date.now() < end);
  assert.equal(value, expected);
}

export async function regressions(h, base, check, designs, [shard, shards]) {
  const media = base + "/media.html";
  const other = media.replace("127.0.0.1", "other.rapidplay.test");
  const empty = base + "/empty.html";
  const open = (url = media) => h.openPage(url, { media: url.endsWith("/media.html") });
  const rates = (page, rate) => eventually(async () => (await h.rate(page)).join(","), [rate, rate].join(","));
  const value = (page, selector) => h.q(page, (r, s) => Number(r.querySelector(s).value), selector);

  async function panel(url = media) {
    const page = await open(url);
    await h.open(page);
    return page;
  }

  async function scope(page, id) {
    await h.click(page, '#ps-scope [data-scope="' + id + '"]');
    await eventually(() => h.q(page, r => r.querySelector("#ps-scope").dataset.active), id);
    await sleep(80); // Let the scope reply settle except in the explicit race test.
  }

  async function preset(page, rate) {
    await h.click(page, '#ps-presets [data-speed="' + rate + '"]');
    await sleep(140);
  }

  async function embed(page, url) {
    await page.evaluate(src => new Promise(resolve => {
      const f = document.createElement("iframe");
      f.onload = () => resolve();
      f.src = src;
      document.body.append(f);
    }), url);
    const frame = page.frames().find(f => f.url() === url);
    assert.ok(frame, "embedded player missing");
    await eventually(() => frame.evaluate(() => document.querySelector("video").readyState >= 2), true);
    return frame;
  }

  async function edit(page, selector, text) {
    await h.focus(page, selector);
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.down(modifier);
    await page.keyboard.press("a");
    await page.keyboard.up(modifier);
    await page.keyboard.type(text);
    await page.keyboard.press("Tab");
  }

  let index = 0;
  const test = (name, fn) => index++ % shards === shard - 1 && check(name, async () => {
    const initial = await h.browser.pages();
    const swErrors = h.swErrors.length;
    await h.resetState();
    try {
      await fn();
      const pages = (await h.browser.pages()).filter(p => !initial.includes(p));
      const errors = pages.flatMap(p => p._rp?.errors ?? []);
      assert.deepEqual([...errors, ...h.swErrors.slice(swErrors)], []);
    } finally {
      for (const p of await h.browser.pages()) if (!initial.includes(p)) await p.close();
    }
  });

  await test("Global, site and tab propagation, isolation and reload", async () => {
    const same = await open(), different = await open(other), p = await panel();
    await preset(p, 2);
    await rates(same, 2);
    await rates(different, 2);
    await scope(p, "site");
    await preset(p, 1.5);
    await rates(same, 1.5);
    await rates(different, 2);
    await h.open(same);
    await scope(same, "tab");
    await preset(same, 0.5);
    await h.open(different);
    await preset(different, 2.5);
    await rates(different, 2.5);
    await rates(p, 1.5);
    await rates(same, 0.5);
    await same.reload();
    await rates(same, 1.5);
    await p.bringToFront();
    await scope(p, "global");
    await rates(same, 2.5);
    await rates(p, 2.5);
  });

  await test("Paused media is left alone, resume restores rate and resists player resets", async () => {
    const p = await panel();
    await preset(p, 2);
    await h.click(p, "#ps-power");
    await rates(p, 1);
    const q = await open();
    await q.evaluate(() => document.querySelector("video").playbackRate = 1.5);
    await sleep(200);
    assert.deepEqual(await h.rate(q), [1.5, 1]);
    await p.bringToFront();
    await sleep(900);
    await h.click(p, "#ps-power");
    await rates(q, 2);
    await rates(p, 2);
    await q.evaluate(() => document.querySelector("video").playbackRate = 1);
    await rates(q, 2);
  });

  await test("Remove all media and dynamically insert new players after idle", async () => {
    const p = await panel();
    await preset(p, 2);
    await h.close(p);
    await p.evaluate(() => document.body.replaceChildren());
    await sleep(300);
    await p.evaluate(() => {
      for (const tag of ["audio", "video"]) {
        const el = document.createElement(tag);
        el.id = tag[0];
        el.muted = el.autoplay = true;
        el.src = "/tone.wav";
        document.body.append(el);
      }
    });
    await h.waitMediaReady(p);
    await rates(p, 2);
    await h.open(p);
    await p.keyboard.press("4");
    await rates(p, 1.5);
  });

  await test("One mutation batch keeps moved players and nested open shadow roots", async () => {
    const p = await panel();
    await preset(p, 2);
    await p.evaluate(async () => {
      // Load off-document so media events cannot mask a missed insertion.
      const players = [new Audio("/tone.wav"), new Audio("/tone.wav")];
      await Promise.all(players.map(el => new Promise(resolve => el.onloadedmetadata = resolve)));
      const form = document.createElement("form");
      form.innerHTML = '<input name="contains"><input name="shadowRoot"><input name="shadowRoot"><div></div>';
      document.body.append(form);
      const host = document.createElement("section");
      host.attachShadow({ mode: "open" }).append(players[0]);
      form.append(host, players[1]);
      document.body.append(players[1]);
      window.movedPlayers = players;
    });
    const speeds = () => p.evaluate(() => movedPlayers.map(el => el.playbackRate).join(","));
    await eventually(speeds, "2,2");
    await preset(p, 1.5);
    await eventually(speeds, "1.5,1.5");
  });

  await test("An embedded player uses the top site's override", async () => {
    const p = await panel();
    await scope(p, "site");
    await preset(p, 2);
    const q = await open(empty), frame = await embed(q, other);
    await rates(frame, 2);
    await h.open(q);
    await preset(q, 1.5);
    await rates(frame, 1.5);
    await rates(p, 1.5);
  });

  for (const background of [false, true]) {
    await test("Navigation clears the previous site's iframe rate " + (background ? "in background" : "in foreground"), async () => {
      const p = await panel();
      const id = await h.tabId(p);
      await scope(p, "site");
      await preset(p, 2);
      await rates(p, 2);
      if (background) await open();
      await p.goto(other.replace("media.html", "empty.html"));
      const frame = await embed(p, media.replace("127.0.0.1", "embed.rapidplay.test"));
      await eventually(async () => (await h.storage("session")).tabHosts[id], new URL(other).hostname);
      await sleep(300);
      await rates(frame, 1);
    });
  }

  await test("Typing in page inputs does not activate closed-panel shortcuts", async () => {
    await h.setStorage("local", { settings: { speedUpClosed: { keys: ["c"] } } });
    const p = await open();
    await p.evaluate(() => document.body.appendChild(document.createElement("input")).focus());
    await p.keyboard.type("cc");
    await rates(p, 1);
    assert.equal(await p.evaluate(() => document.activeElement.value), "cc");
    await p.evaluate(() => document.activeElement.blur());
    await p.keyboard.press("c");
    await rates(p, 1.25);
  });

  await test("A page cannot hide the panel through its host's attributes", async () => {
    const p = await panel();
    const state = () => p.evaluate(() => {
      const d = document.querySelector("dialog"), { display, opacity } = getComputedStyle(d);
      return [display, opacity, d.style.getPropertyValue("--ps-scale") !== "3", d.offsetHeight > 100, d.hasAttribute("data-ps-host"), /display: none|opacity: 0/.test(d.getAttribute("style"))].join();
    });
    const healthy = "block,1,true,true,true,false";
    assert.equal(await state(), healthy);
    // The first loses to our declarations, but a page selector could still match its text.
    for (const tamper of [
      d => d.setAttribute("style", d.getAttribute("style") + ";display: none;"),
      d => d.style.setProperty("opacity", "0", "important"),
      d => d.style.setProperty("--ps-scale", "3", "important"),
      d => { d.removeAttribute("data-ps-host"); d.removeAttribute("style"); }
    ]) {
      await p.evaluate(`(${tamper})(document.querySelector("dialog"))`);
      await eventually(state, healthy);
    }
  });

  await test("Global speed updates during another tab's hue drag", async () => {
    const q = await panel(), p = await panel();
    await h.openSettings(p);
    await h.drag(p, "#ps-hue", b => b.x + 12, b => b.x + 55, {
      during: async () => {
        await q.keyboard.press("5");
        await rates(q, 2);
        await sleep(200);
      }
    });
    await rates(p, 2);
  });

  await test("Rapid keyboard appearance edits persist the final value", async () => {
    const p = await panel();
    await h.openSettings(p);
    await h.focus(p, "#ps-opacity");
    for (let i = 0; i < 45; i++) await p.keyboard.press("ArrowLeft");
    await eventually(async () => (await h.storage()).settings?.panelOpacity, 0.5);
    assert.equal(await value(p, "#ps-opacity"), 0.5);
  });

  await test("Immediate reload after choosing a global preset", async () => {
    const p = await panel();
    await h.click(p, '#ps-presets [data-speed="2"]');
    await p.reload();
    await h.waitMediaReady(p);
    await rates(p, 2);
  });

  await test("Shortcut message opens over a text field and suppresses repeat", async () => {
    const p = await open(empty), id = await h.tabId(p);
    await p.evaluate(() => document.body.appendChild(document.createElement("textarea")).focus());
    const toggle = () => h.sw.evaluate(tabId => {
      chrome.tabs.sendMessage(tabId, { type: "TOGGLE_OVERLAY", source: "shortcut" }).catch(() => {});
    }, id);
    await toggle();
    await eventually(() => h.isOpen(p), true);
    await toggle();
    await sleep(100);
    assert.ok(await h.isOpen(p));
    await sleep(650);
    await toggle();
    await eventually(() => h.isOpen(p), false);
  });

  for (const [selector, initial, lower] of [["#ps-opacity", 0.9, 0.89], ["#ps-hue", 220, 219]]) {
    await test(selector + " reflects a return to the original value in another tab", async () => {
      const q = await panel();
      await h.openSettings(q);
      const p = await panel();
      await h.openSettings(p);
      await h.focus(p, selector);
      await p.keyboard.press("ArrowLeft");
      await eventually(() => value(q, selector), lower);
      await q.bringToFront();
      await h.focus(q, selector);
      await q.keyboard.press("ArrowRight");
      await eventually(() => value(p, selector), initial);
      await p.bringToFront();
      assert.equal(await value(p, selector), initial);
    });
  }

  await test("Preset editor shows the clamped value even if storage is unchanged", async () => {
    const p = await panel(), field = "#ps-preset-editors input";
    await h.openSettings(p);
    await edit(p, field, "5");
    await eventually(async () => (await h.storage()).settings.presets[0].speed, 5);
    await edit(p, field, "9");
    assert.equal(await value(p, field), 5);
    assert.equal((await h.storage()).settings.presets[0].speed, 5);
  });

  await test("All 22 simultaneous media frames inherit global speed", async () => {
    const p = await panel();
    await preset(p, 2);
    const q = await open(empty);
    await q.evaluate(url => Promise.all(Array.from({ length: 22 }, (_, i) => new Promise(resolve => {
      const frame = document.createElement("iframe");
      frame.onload = () => resolve();
      frame.src = url + "?" + i;
      document.body.append(frame);
    }))), media);
    const frames = q.frames().slice(1);
    assert.equal(frames.length, 22);
    await Promise.all(frames.map(frame => rates(frame, 2)));
  });

  await test("Fullscreen video opens and exits without stranding the panel", async () => {
    const p = await open();
    await p.evaluate(() => document.querySelector("video").requestFullscreen());
    await h.open(p);
    await p.keyboard.press("5");
    await rates(p, 2);
    await p.evaluate(() => document.exitFullscreen());
    await sleep(300);
    await h.close(p);
    await h.open(p);
    await p.keyboard.press("4");
    await rates(p, 1.5);
  });

  // Press the middle of an embedded frame, or of the page's own video.
  async function pressOutside(page, selector = "video") {
    await sleep(400); // Presses right after opening are ignored by design.
    const el = await page.$(selector);
    const b = await el.boundingBox();
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  }

  const closes = page => eventually(() => h.isOpen(page), false, 1500);

  for (const [name, url] of [["plain", media], ["event-swallowing", base + "/hostile.html"]]) {
    await test("Clicking the video closes the panel: " + name + " page", async () => {
      const p = await open(url);
      await h.open(p);
      await sleep(400);
      await h.click(p, "#ps-readout");
      await sleep(200);
      assert.equal(await h.isOpen(p), true, "a press inside the panel closed it");
      await pressOutside(p);
      await closes(p);
      await h.open(p);
      await pressOutside(p);
      await closes(p);
    });
  }

  for (const [name, url] of [
    ["same-origin", media],
    ["cross-origin", other],
    ["same-origin event-swallowing", base + "/hostile.html"],
    ["cross-origin event-swallowing", other.replace("media.html", "hostile.html")]
  ]) {
    await test("Clicking an embedded player closes the panel: " + name, async () => {
      const p = await open(empty);
      await embed(p, url);
      await h.open(p);
      await pressOutside(p, "iframe");
      await closes(p);
      await h.open(p);
      await pressOutside(p, "iframe");
      await closes(p);
    });
  }

  await test("A panel inside a fullscreen embed closes on outside presses only", async () => {
    const p = await open(empty);
    const frame = await embed(p, media);
    await p.evaluate(() => { document.querySelector("iframe").allow = "fullscreen"; });
    await frame.goto(media + "?fullscreen");
    await frame.evaluate(() => document.body.requestFullscreen());
    await sleep(300);
    await h.toggle(p);
    await eventually(() => h.isOpen(frame), true);
    await sleep(400);
    const b = await frame.evaluate(() => {
      const r = document.querySelector("dialog[data-ps-host]").getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + 12 };
    });
    await p.mouse.click(b.x, b.y);
    await sleep(300);
    assert.equal(await h.isOpen(frame), true, "a press inside the panel closed it");
    await p.mouse.click(200, 300);
    await eventually(() => h.isOpen(frame), false);
  });

  await test("Clicking a player embedded while the panel is open closes it", async () => {
    const p = await panel(empty);
    const frame = await embed(p, other.replace("media.html", "hostile.html"));
    await rates(frame, 1);
    await pressOutside(p, "iframe");
    await closes(p);
  });

  await test("Clicking an embed without a content script closes the panel, script focus does not", async () => {
    const p = await panel(empty);
    await p.evaluate(() => {
      const f = document.createElement("iframe");
      f.srcdoc = "<button style='width:100%;height:100%'>Play</button>";
      document.body.append(f);
      return new Promise(resolve => { f.onload = () => resolve(); });
    });
    await p.mouse.move(600, 700);
    await sleep(400);
    await p.evaluate(() => document.querySelector("iframe").contentDocument.querySelector("button").focus());
    await sleep(300);
    assert.equal(await h.isOpen(p), true, "focus moved by the page closed the panel");
    await h.click(p, "#ps-readout");
    await h.focus(p, "#ps-slider");
    await pressOutside(p, "iframe");
    await closes(p);
  });

  await test("Source replacement, seek and external rate changes", async () => {
    const p = await panel();
    await preset(p, 2);
    await h.close(p);
    await p.evaluate(() => {
      for (const el of document.querySelectorAll("audio,video")) {
        el.src = "/tone.wav?other";
        el.load();
        el.play();
      }
    });
    await h.waitMediaReady(p);
    await rates(p, 2);
    await p.evaluate(() => {
      for (const el of document.querySelectorAll("audio,video")) {
        el.currentTime = 5;
        el.playbackRate = 0.75;
      }
    });
    await rates(p, 2);
  });

  await test("A media-free tab keeps a tab override until normal reload", async () => {
    const p = await panel(empty);
    await scope(p, "tab");
    await preset(p, 2);
    await h.close(p);
    await h.open(p);
    assert.equal(await value(p, "#ps-slider"), 2);
    await p.reload();
    await h.open(p);
    assert.equal(await value(p, "#ps-slider"), 1);
  });

  await test("Consecutive hue and step size edits survive reload", async () => {
    const p = await panel();
    await h.openSettings(p);
    await h.drag(p, "#ps-hue", b => b.x + 10, b => b.x + 55);
    const hue = await value(p, "#ps-hue");
    await edit(p, "#ps-increment", ".3");
    await eventually(async () => (await h.storage()).settings.increment, 0.3);
    await p.reload();
    await h.open(p);
    await h.openSettings(p);
    assert.equal(await value(p, "#ps-hue"), hue);
    assert.equal(await value(p, "#ps-increment"), 0.3);
  });

  await test("Closed-panel shortcut hold and toast teardown in Paper", async () => {
    await h.setStorage("local", { settings: { panelDesign: "paper", speedUpClosed: { keys: ["j"] } } });
    const p = await open();
    await sleep(250);
    await p.keyboard.down("j");
    await sleep(720);
    await p.keyboard.up("j");
    const [rate] = await h.rate(p);
    assert.ok(rate > 1.25);
    await h.root(p);
    assert.ok(await h.q(p, r => r.dataset.design === "paper" && !r.querySelector("#ps-toast").hidden));
    await eventually(() => p.evaluate(() => !!document.querySelector("[data-ps-host]")), false);
    await p.keyboard.press("j");
    await rates(p, Math.round((rate + 0.25) * 100) / 100);
    await h.open(p);
  });

  // Exercise a zoomed panel and the independent wide drawer. A wheel animation
  // used to keep writing its old target even after a native thumb drag.
  for (const design of ["modern", "porcelain"]) {
    await test(design + " hands wheel scrolling off to the scrollbar and other scrolls", async () => {
      await h.setStorage("local", { settings: { panelDesign: design, panelExpanded: true } });
      const p = await open();
      await p.setViewport({ width: 1280, height: 400 });
      await h.open(p);
      const { x, y, travel, max } = await h.q(p, async (r, design) => {
        await document.fonts.ready;
        const s = window.scroller = r.querySelector(design === "porcelain" ? "#ps-settings" : "#ps-panel");
        const box = s.getBoundingClientRect();
        const frames = window.scrollFrames = [];
        function sample() {
          frames.push(s.scrollTop);
          requestAnimationFrame(sample);
        }
        sample();
        // Aim within the initial thumb, leaving room for the first wheel step.
        return { x: box.right - 5, y: box.top + box.height * s.clientHeight / s.scrollHeight / 2,
          travel: box.height * .22, max: s.scrollHeight - s.clientHeight };
      }, design);
      assert.ok(max > 250, "expected settings to overflow");
      await p.mouse.move(x - 22, y);
      await p.mouse.wheel({ deltaY: 32 });
      await p.waitForFunction(() => scroller.scrollTop > 0, { timeout: 2000 });
      await p.mouse.move(x, y);
      await p.mouse.down();
      await p.mouse.move(x, y + travel, { steps: 10 });
      await p.mouse.up();
      await sleep(240);
      const frames = await p.evaluate(() => scrollFrames.splice(0));
      const dropped = frames.at(-1);
      assert.ok(Math.max(...frames) > 100, "thumb did not move");
      assert.ok(frames.every((v, i) => !i || v >= frames[i - 1]), "scroll reversed: " + frames.join(","));
      assert.ok(frames.slice(-4).every(v => v === dropped), "scroll continued after release");

      await p.mouse.move(x - 22, y);
      // Wait for this wheel to arrive before assigning scrollTop. Further
      // queued wheel events would legitimately scroll from the new position.
      await p.mouse.wheel({ deltaY: 12 });
      await p.waitForFunction(top => scroller.scrollTop > top, { timeout: 2000 }, dropped);
      const assigned = await p.evaluate(() => {
        scroller.scrollTop = 50;
        scrollFrames.length = 0;
        return scroller.scrollTop;
      });
      await sleep(240);
      assert.ok(await p.evaluate(top => scrollFrames.length > 2 && scrollFrames.every(v => v === top), assigned),
        "wheel overrode a later scroll position");

      const input = await h.$(p, "#ps-increment");
      await input.focus();
      await input.hover();
      const before = await p.evaluate(() => scroller.scrollTop);
      await p.mouse.wheel({ deltaY: 36 });
      await p.waitForFunction(top => scroller.scrollTop > top, { timeout: 2000 }, before);
      assert.equal(await value(p, "#ps-increment"), .25, "wheel edited a focused number field");
      await input.dispose();
      await h.focus(p, "#ps-panel");
      await p.mouse.move(x - 22, y);
      await p.evaluate(() => { scroller.scrollTop = scroller.scrollHeight; });
      await p.mouse.wheel({ deltaY: 240 });
      await sleep(200);
      assert.equal(await p.evaluate(() => scrollY), 0, "wheel escaped the panel");
      if (design === "porcelain") {
        await p.evaluate(() => { scroller.scrollTop = 0; });
        await p.keyboard.press("PageDown");
        await p.waitForFunction(() => scroller.scrollTop > 0, { timeout: 2000 });
        await h.closeSettings(p);
        await p.mouse.wheel({ deltaY: 120 });
        await p.keyboard.press("PageDown");
        await sleep(220);
        assert.equal(await p.evaluate(() => scrollY), 0, "scroll escaped the closed drawer");
      }
    });
  }

  for (const design of designs) {
    await test(design + " animates slider clicks and taps, tracks drags and handles cancellation", async () => {
      await h.setStorage("local", { settings: { panelDesign: design } });
      const p = await panel();
      assert.equal(await h.q(p, r => r.dataset.design), design);
      await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
      const { x, y, mark } = await h.q(p, r => {
        const slider = r.querySelector("#ps-slider"), readout = r.querySelector("#ps-readout");
        const b = slider.getBoundingClientRect();
        const scale = r.querySelector(".ps-scale")?.getBoundingClientRect();
        window.sliderPair = () => [+slider.value, parseFloat(readout.textContent)];
        // Tap just off the 2.75 tick so the ruler must snap, even on touch.
        return { x: Math.floor(b.left + b.width * .77), y: b.top + b.height / 2,
          mark: scale && Math.round(scale.left + scale.width * 2.5 / 4.75 + 2) };
      });
      const pair = () => p.evaluate(() => window.sliderPair());
      for (const [at, jitter, touch] of [[x, 1], [x - 16, 0], [mark ?? x - 65, 0, true]]) {
        const [from] = await pair();
        if (!touch) await p.mouse.move(at, y);
        await p.evaluate(() => {
          const frames = window.sliderFrames = [];
          function sample() {
            frames.push(window.sliderPair());
            window.sliderFrame = requestAnimationFrame(sample);
          }
          sample();
        });
        if (touch) await p.touchscreen.tap(at, y);
        else {
          await p.mouse.down();
          if (jitter) await p.mouse.move(at + jitter, y);
          await p.mouse.up();
        }
        const [to] = await h.rate(p);
        if (touch && mark) assert.equal(to, 2.75);
        else if (touch) assert.ok(to < from - .5 && to > 2, `tap ${from} -> ${to}`);
        else assert.ok(jitter ? to > 3.5 && to < 4.25 : to < from && to > from - .6, `click ${from} -> ${to}`);
        await eventually(() => value(p, "#ps-slider"), to);
        const frames = await p.evaluate(() => {
          cancelAnimationFrame(window.sliderFrame);
          return window.sliderFrames;
        });
        assert.ok(frames.every(([thumb, text]) => thumb === text), "thumb and readout diverged");
        const mid = frames.filter(([v]) => v > Math.min(from, to) && v < Math.max(from, to));
        assert.ok(new Set(mid.map(([v]) => v)).size >= 3, `jumped from ${from} to ${to}`);
        assert.deepEqual(await pair(), [to, to]);
      }
      await p.mouse.move(x - 16, y);
      await p.mouse.down();
      await p.mouse.move(x - 90, y);
      const [held] = await h.rate(p);
      assert.ok(held < 3 && held > 1);
      assert.deepEqual(await pair(), [held, held]);
      await p.mouse.up();
      assert.deepEqual(await pair(), [held, held]);

      await p.mouse.click(x, y);
      const [target] = await h.rate(p);
      await h.focus(p, "#ps-slider");
      await p.keyboard.press("ArrowRight");
      const step = Math.round(target * 100 + 1) / 100;
      await rates(p, step);
      assert.deepEqual(await pair(), [step, step]);

      // Chrome can send several pointer moves before native touch dragging starts.
      const finger = await p.touchscreen.touchStart(x - 100, y);
      await finger.move(x - 96, y);
      assert.deepEqual(await h.rate(p), [step, step], "touch jitter became a drag");
      let last = 0;
      for (const dx of [10, 13, 16, 26, 32]) {
        await finger.move(x - 100 + dx, y);
        const [rate] = await h.rate(p);
        assert.ok(rate > last && rate < step, `touch stalled at ${dx}px: ${last} -> ${rate}`);
        assert.deepEqual(await pair(), [rate, rate]);
        last = rate;
      }
      await finger.end();
      assert.deepEqual(await pair(), [last, last]);

      const sendTouch = (type, at) => p._rp.cdp.send("Input.dispatchTouchEvent", {
        type, touchPoints: at == null ? [] : [{ x: at, y }]
      });
      await sendTouch("touchStart", x);
      await sendTouch("touchCancel");
      assert.deepEqual(await h.rate(p), [last, last], "cancel committed a tap");
      await sendTouch("touchStart", x);
      await sendTouch("touchMove", x - 15);
      const [dragged] = await h.rate(p);
      assert.ok(dragged > last);
      await sendTouch("touchCancel");
      assert.deepEqual(await h.rate(p), [dragged, dragged]);
      assert.deepEqual(await pair(), [dragged, dragged]);

      // Simulate the first hover after a missed release, or an early loss of capture.
      for (const type of ["pointermove", "lostpointercapture", "blur"]) {
        await p.mouse.move(x - 80, y);
        await p.mouse.down();
        await h.q(p, (r, type, x) => {
          if (type === "blur") return window.dispatchEvent(new Event("blur"));
          const target = r.querySelector(".ps-scale")?.parentElement ?? r.querySelector("#ps-slider");
          target.dispatchEvent(new PointerEvent(type, {
            composed: true, bubbles: true, pointerType: "mouse", pointerId: 1, buttons: 0, clientX: x
          }));
        }, type, x - 120);
        await p.mouse.up();
        assert.deepEqual(await h.rate(p), [dragged, dragged], type + " left a pending click or drag");
      }
      let stepped = dragged;
      if (!mark) { // Pressing a ruler does not focus the native slider, so arrows do nothing there.
        await p.mouse.down();
        await p.keyboard.press("ArrowRight");
        await p.mouse.up();
        stepped = Math.round(dragged * 100 + 1) / 100;
        await rates(p, stepped);
      }

      // A hotkey during a pending click wins over the click on release.
      await p.mouse.move(x - 120, y);
      await p.mouse.down();
      await p.keyboard.press("c");
      await eventually(async () => (await h.rate(p))[0] !== stepped, true);
      const [hotkeyed] = await h.rate(p);
      await p.mouse.up();
      await sleep(150);
      assert.deepEqual(await h.rate(p), [hotkeyed, hotkeyed], "release overrode the hotkey");
      await eventually(async () => (await pair()).join(","), [hotkeyed, hotkeyed].join(","));

      // Pen drags are tracked directly; Chrome's native range can drop pen input.
      const pen = (type, at, buttons) => p._rp.cdp.send("Input.dispatchMouseEvent", {
        type, x: at, y, button: "left", buttons, clickCount: 1, pointerType: "pen"
      });
      await pen("mousePressed", x - 140, 1);
      let penLast = 0;
      for (const dx of [6, 20, 40, 60, 80]) {
        await pen("mouseMoved", x - 140 + dx, 1);
        const [rate] = await h.rate(p);
        assert.ok(rate > penLast, `pen stalled at ${dx}px: ${penLast} -> ${rate}`);
        assert.deepEqual(await pair(), [rate, rate], `pen pair at ${dx}px`);
        penLast = rate;
      }
      await pen("mouseReleased", x - 60, 0);
      assert.deepEqual(await pair(), [penLast, penLast], `pen release ${JSON.stringify(await pair())} vs ${penLast}`);

      // Blur during a real drag must unblock remote speed updates before any pointerup.
      const tab = await h.tabId(p);
      await p.mouse.move(x, y);
      await p.mouse.down();
      await p.mouse.move(x - 70, y);
      assert.ok((await h.rate(p))[0] > 1);
      await p.evaluate(() => window.dispatchEvent(new Event("blur")));
      await h.sw.evaluate(id => chrome.tabs.sendMessage(id, { type: "APPLY_STATE", speed: 1 }), tab);
      await rates(p, 1);
      await p.mouse.up();
      await p.mouse.move(x, y);
      assert.deepEqual(await h.rate(p), [1, 1]);
    });

    await test(design + " ignores speed shortcuts while paused and restores the saved speed", async () => {
      await h.setStorage("local", { settings: { panelDesign: design } });
      const p = await panel();
      assert.equal(await h.q(p, r => r.dataset.design), design);
      await preset(p, 1.5);
      await h.click(p, "#ps-power");
      await rates(p, 1);
      await sleep(900);
      assert.ok(await h.q(p, r => r.querySelector("#ps-slider").disabled && r.querySelector("#ps-presets").inert));
      await p.keyboard.press("5");
      await p.keyboard.press("c");
      await sleep(150);
      await rates(p, 1);
      assert.equal((await h.storage("session")).globalSpeed, 1.5);
      await h.click(p, "#ps-power");
      await rates(p, 1.5);
    });
  }

  await test("Changing speed does not cause a ratechange event loop", async () => {
    const p = await panel();
    await p.evaluate(() => {
      window.changes = 0;
      document.addEventListener("ratechange", () => window.changes++, true);
    });
    await preset(p, 2);
    await rates(p, 2);
    await sleep(300);
    const count = await p.evaluate(() => window.changes);
    assert.ok(count >= 2 && count <= 4, "event count " + count);
  });

  await test("Rapid alternating preset keys persist the last value", async () => {
    const p = await panel();
    for (let i = 0; i < 15; i++) {
      await p.keyboard.press("5");
      await p.keyboard.press("4");
    }
    await eventually(async () => (await h.storage("session")).globalSpeed, 1.5);
    await rates(p, 1.5);
  });

  await test("An outer page with only embedded media retains shortcuts after resume", async () => {
    await h.setStorage("local", { settings: { speedUpClosed: { keys: ["j"] } } });
    const p = await open(empty), frame = await embed(p, other);
    await h.open(p);
    await preset(p, 2);
    await rates(frame, 2);
    await h.click(p, "#ps-power");
    await rates(frame, 1);
    await sleep(950);
    await h.click(p, "#ps-power");
    await h.close(p);
    await rates(frame, 2);
    await p.keyboard.press("j");
    await rates(frame, 2.25);
  });

  await test("Tabs loaded while paused receive later global updates", async () => {
    const q = await open(), p = await panel();
    await preset(p, 2);
    await rates(q, 2);
    await h.click(p, "#ps-power");
    await rates(q, 1);
    const r = await open(other);
    await rates(r, 1);
    await p.bringToFront();
    await sleep(950);
    await h.click(p, "#ps-power");
    await rates(q, 2);
    await rates(r, 2);
    await preset(p, 1.5);
    await rates(q, 1.5);
    await rates(r, 1.5);
  });

  await test("Closing a tab cleans up session storage", async () => {
    const p = await panel(), id = await h.tabId(p);
    await scope(p, "tab");
    await preset(p, 2);
    assert.equal((await h.storage("session")).tabOverrides[id], 2);
    await p.close();
    await eventually(async () => {
      const s = await h.storage("session");
      return ["tabOverrides", "tabTouched", "activeWindows", "tabHosts", "preserveReloads"]
        .every(key => !(id in s[key]));
    }, true);
  });

  for (const active of [true, false]) {
    await test("Simulated 31 minutes " + (active ? "active keeps" : "inactive clears") + " a tab override", async () => {
      const p = await panel(), id = await h.tabId(p);
      await scope(p, "tab");
      await preset(p, 2);
      await rates(p, 2);
      await h.close(p);
      if (!active) {
        await open();
        await eventually(async () => (await h.storage("session")).activeWindows[id] == null, true);
      }
      await h.setStorage("session", { tabTouched: { [id]: Date.now() - 31 * 60 * 1000 } });
      await h.open(p);
      const expected = active ? 2 : 1;
      await rates(p, expected);
      await eventually(() => value(p, "#ps-slider"), expected);
    });
  }

  await test("Moving an override to another window preserves its active status", async () => {
    const p = await panel(), id = await h.tabId(p);
    await scope(p, "tab");
    await preset(p, 2);
    const windowId = await h.sw.evaluate(async tabId => (await chrome.windows.create({ tabId })).id, id);
    await eventually(async () => (await h.storage("session")).activeWindows[id], windowId);
    await rates(p, 2);
    await h.sw.evaluate(windowId => chrome.tabs.create({ windowId, active: true, url: "about:blank" }), windowId);
    await eventually(async () => (await h.storage("session")).activeWindows[id] == null, true);
    assert.equal((await h.storage("session")).tabOverrides[id], 2);
  });

  await test("Clearing storage restores default bindings without stale writes", async () => {
    const p = await panel();
    await h.openSettings(p);
    await h.click(p, "#ps-up-open");
    await p.keyboard.press("j");
    await eventually(async () => (await h.storage()).settings?.speedUpOpen.keys[0], "j");
    await h.sw.evaluate(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.session.clear();
    });
    await sleep(200);
    await p.keyboard.press("c");
    await rates(p, 1.25);
    assert.equal((await h.storage()).settings, undefined);
  });

  await test("Immediate preset key after a scope change wins over a late reply", async () => {
    const p = await panel(), id = await h.tabId(p);
    await preset(p, 1.5);
    for (const delay of [0, 0, 0, 5, 15, 50, 100]) {
      await h.click(p, '#ps-scope [data-scope="tab"]');
      if (delay) await sleep(delay);
      await p.keyboard.press("5");
      await eventually(async () => (await h.storage("session")).tabOverrides[id], 2);
      await rates(p, 2);
      await scope(p, "global");
      await rates(p, 1.5);
    }
  });

  // Pause a reply in the isolated world without exposing an extension API to the page.
  async function contentScript(page) {
    const cdp = await page.createCDPSession();
    let contextId;
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      if (context.origin === "chrome-extension://" + h.extId) contextId = context.id;
    });
    await cdp.send("Runtime.enable");
    assert.ok(contextId);
    return async fn => {
      const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
        contextId, expression: "(" + fn + ")()", returnByValue: true, awaitPromise: true
      });
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
  }

  await test("Pausing during startup invalidates the pending state even after resume", async () => {
    await h.setStorage("session", { globalSpeed: 2 });
    const p = await open(empty), run = await contentScript(p);
    await run(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async msg => {
        const reply = await send(msg);
        if (msg.type !== "GET_STATE" || globalThis.release) return reply;
        return new Promise(resolve => { globalThis.release = () => resolve(reply); });
      };
    });
    await p.evaluate(() => document.body.append(new Audio("/tone.wav")));
    await eventually(() => run(() => typeof release), "function");
    const rate = () => p.evaluate(() => document.querySelector("audio").playbackRate);
    await h.setStorage("local", { paused: true });
    const id = await h.tabId(p);
    await eventually(() => h.sw.evaluate(async tabId =>
      (await chrome.tabs.sendMessage(tabId, { type: "REQUEST_HOST" })).hostname, id), "");
    await h.setStorage("session", { globalSpeed: 1.5 });
    await h.setStorage("local", { paused: false });
    await eventually(rate, 1.5);
    await run(() => release());
    await sleep(50);
    assert.equal(await rate(), 1.5);
  });

  await test("Restart worker and change speed in another tab", async () => {
    const p = await panel();
    await preset(p, 1.5);
    await h.close(p);
    const q = await panel(other);
    await rates(q, 1.5);
    await h.sw.close(); // Also detaches the debugger so the worker can stop.
    await eventually(() => h.browser.targets().some(t => t.url().includes(h.extId)), false);
    await q.keyboard.press("5");
    await h.attachWorker();
    await rates(q, 2);
    await rates(p, 2);
    assert.equal((await h.storage("session")).globalSpeed, 2);
  });

  // The panel reopens in the last chosen appearance, and in Modern when the
  // stored value is missing, unknown or corrupt.
  const closed = page => page.waitForFunction(() => !document.querySelector("dialog[data-ps-host][data-ps-open]"), { timeout: 3000 });
  const shortcut = async page => {
    const id = await h.tabId(page);
    await h.sw.evaluate(id => chrome.tabs.sendMessage(id, { type: "TOGGLE_OVERLAY", source: "shortcut" }), id);
  };
  // Design, checked choice and adopted design sheets (Modern adopts none).
  const shown = page => h.q(page, r => [
    r.dataset.design,
    r.querySelector('#ps-design [aria-checked="true"]')?.dataset.choice,
    r.getRootNode().adoptedStyleSheets.length
  ].join(" "));

  async function shows(page, design, label) {
    try {
      await h.root(page);
      await eventually(() => shown(page), [design, design, design === "modern" ? 0 : 2].join(" "));
    } catch (e) {
      e.message = label + ": " + e.message;
      throw e;
    }
  }

  async function reopens(page, design, label) {
    await h.open(page);
    await shows(page, design, label);
    await h.close(page);
  }

  await test("A fresh profile opens the panel in Modern", async () => {
    await reopens(await open(), "modern", "fresh profile");
  });

  for (const design of designs) {
    await test(design + " reopens after each kind of close, reload, another site and a media-free page", async () => {
      const p = await open();
      await h.chooseDesign(p, design);
      await h.waitSettings(s => s.panelDesign === design);
      assert.equal((await h.storage()).settings.panelDesign, design);
      await h.close(p);
      await h.open(p);
      await shows(p, design, "toolbar close");
      await sleep(350); // Outside clicks are ignored for 300 ms after opening.
      await p.mouse.click(20, 20);
      await closed(p);
      await h.open(p);
      await shows(p, design, "outside-click close");
      await sleep(300);
      await shortcut(p);
      await closed(p);
      await reopens(p, design, "shortcut close");
      await p.reload({ waitUntil: "load" });
      await h.waitMediaReady(p);
      await reopens(p, design, "reload");
      await reopens(await open(other), design, "another site");
      await reopens(await open(empty), design, "media-free page");
    });
  }

  await test("Choosing a design and closing at once on a media-free page is remembered", async () => {
    for (const design of ["paper", "slip", "modern", "porcelain"]) {
      const e = await panel(empty);
      await h.openSettings(e);
      await h.click(e, '#ps-design [data-choice="' + design + '"]');
      await shortcut(e); // No wait for storage: the controller unloads once the panel closes.
      await closed(e);
      assert.deepEqual(e._rp.errors, [], design);
      await e.close();
      await reopens(await open(), design, "quick close after " + design);
    }
  });

  await test("Worker restart keeps the last design", async () => {
    const p = await open();
    await h.chooseDesign(p, "shuttle");
    await h.waitSettings(s => s.panelDesign === "shuttle");
    await h.close(p);
    await h.sw.close(); // Also detaches the debugger so the worker can stop.
    await eventually(() => h.browser.targets().some(t => t.url().includes(h.extId)), false, 5000);
    const q = await open(other);
    await h.attachWorker();
    await reopens(q, "shuttle", "after worker restart");
  });

  await test("Missing, unknown or corrupt stored appearance opens in Modern", async () => {
    const cases = [
      ["settings is a string", "garbage"],
      ["settings is a number", 42],
      ["settings is an array", ["paper"]],
      ["settings is null", null],
      ["settings is empty", {}],
      ["panelDesign missing", { panelOpacity: 0.8 }],
      ["panelDesign is a number", { panelDesign: 3 }],
      ["panelDesign is empty", { panelDesign: "" }],
      ["panelDesign has the wrong case", { panelDesign: "Paper" }],
      ["panelDesign is an object", { panelDesign: { id: "paper" } }],
      ["panelDesign is a removed design", { panelDesign: "glass" }],
      ["panelDesign is a prototype key", { panelDesign: "constructor" }],
      ["everything malformed", { panelDesign: "x", panelHues: "x", panelOpacity: "x", presets: "x", increment: {}, speedUpOpen: 5 }]
    ];
    for (const [label, settings] of cases) {
      await h.setStorage("local", { settings });
      const p = await open();
      await reopens(p, "modern", label);
      assert.deepEqual(p._rp.errors, [], label);
      await p.close();
    }
  });

  await test("A valid design with corrupt colours keeps the design", async () => {
    await h.setStorage("local", { settings: { panelDesign: "paper", panelHues: "junk", panelOpacity: "junk" } });
    await reopens(await open(), "paper", "paper with junk colours");
  });

  await test("Choosing a design after a corrupt cache repairs storage", async () => {
    await h.setStorage("local", { settings: "garbage" });
    const p = await open();
    await h.chooseDesign(p, "capsule");
    await h.waitSettings(s => s.panelDesign === "capsule");
    assert.equal((await h.storage()).settings.panelDesign, "capsule");
    await h.close(p);
    await reopens(await open(other), "capsule", "after repair");
  });

  await test("Removing settings switches an open panel to Modern", async () => {
    await h.setStorage("local", { settings: { panelDesign: "instrument" } });
    const p = await panel();
    await shows(p, "instrument", "before removal");
    await h.sw.evaluate(() => chrome.storage.local.remove("settings"));
    await shows(p, "modern", "live after removal");
    await h.close(p);
    await reopens(p, "modern", "reopen after removal");
  });

  // Another tab can change the design while this panel shows with Settings shut.
  // Porcelain's wide drawer used to transition out of the old layout, visibly.
  await test("A synced design change never paints the shut Settings drawer", async () => {
    await h.setStorage("local", { settings: { panelDesign: "instrument" } });
    const p = await panel();
    await shows(p, "instrument", "before sync");
    for (const design of ["porcelain", "slip", "porcelain", "modern"]) {
      await p.evaluate(() => {
        const root = window.__rpRoot, drawer = root.querySelector("#ps-settings");
        const inner = root.querySelector(".ps-settings-inner");
        const frames = window.__rpDrawer = { count: 0, painted: [] };
        (function sample() {
          if (window.__rpDrawer !== frames) return;
          const s = getComputedStyle(drawer);
          const height = Math.min(drawer.getBoundingClientRect().height, inner.getBoundingClientRect().height);
          if (root.dataset.open !== "true" && s.visibility === "visible" && +s.opacity > .02 && height > 4) {
            frames.painted.push(root.dataset.design + " opacity " + (+s.opacity).toFixed(2));
          }
          frames.count++;
          requestAnimationFrame(sample);
        })();
      });
      await h.setStorage("local", { settings: { panelDesign: design } });
      await shows(p, design, "synced " + design);
      await sleep(450);
      const frames = await p.evaluate(() => window.__rpDrawer);
      assert.ok(frames.count > 5, "too few frames sampled for " + design);
      assert.deepEqual(frames.painted, [], "shut drawer painted after syncing " + design);
    }
  });

  // Shuttle and Porcelain draw the selected scope as one thumb under the buttons.
  // It must sit exactly on the selected button, slide there on a click (snap with
  // reduced motion), press with the selected button, and appear in place without
  // sliding on open, resume and a design switch.
  await test("Shuttle and Porcelain scope thumb tracks the selected scope", async () => {
    const off = () => window.__rpRoot && (() => {
      const s = window.__rpRoot.querySelector("#ps-scope"), t = s.querySelector(".ps-segment-thumb");
      const sel = s.querySelector('[aria-pressed="true"]');
      if (!sel || !s.offsetWidth || !t.offsetWidth) return null;
      const a = t.getBoundingClientRect(), b = sel.getBoundingClientRect();
      return { design: window.__rpRoot.dataset.design, scope: sel.dataset.scope, display: getComputedStyle(t).display,
        dx: a.x - b.x, dy: a.y - b.y, dw: a.width - b.width, dh: a.height - b.height, x: a.x, bg: getComputedStyle(sel).backgroundColor };
    })();
    const aligned = (f, eps = .5) => f && f.display === "block" && [f.dx, f.dy, f.dw, f.dh].every(v => Math.abs(v) <= eps);
    // Record the thumb every frame for ms, after act().
    async function frames(p, act, ms = 520) {
      await p.evaluate((src, ms) => {
        const read = new Function("return (" + src + ")")();
        const out = window.__rpThumb = [];
        const end = performance.now() + ms;
        (function tick() { out.push(read()); if (performance.now() < end) requestAnimationFrame(tick); })();
      }, off.toString(), ms);
      await act();
      await sleep(ms + 80);
      return p.evaluate(() => window.__rpThumb);
    }
    const centre = (p, id) => h.q(p, (r, id) => {
      const b = r.querySelector('#ps-scope [data-scope="' + id + '"]').getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }, id);

    for (const design of ["shuttle", "porcelain"]) {
      await h.setStorage("local", { settings: { panelDesign: design } });
      const p = await panel();
      await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
      await shows(p, design, design);
      await sleep(450);
      for (const [from, to] of [["global", "tab"], ["tab", "site"], ["site", "global"], ["global", "site"]]) {
        const label = design + " " + from + " → " + to;
        const seen = await frames(p, () => h.click(p, '#ps-scope [data-scope="' + to + '"]'));
        const end = seen.at(-1);
        assert.ok(end.scope === to && aligned(end), label + " thumb off the selected button " + JSON.stringify(end));
        assert.equal(end.bg, "rgba(0, 0, 0, 0)", label + " selected button paints its own background");
        const start = seen.find(f => f.scope === to)?.x ?? NaN, stop = end.x;
        const between = seen.filter(f => f.scope === to && Math.abs(f.x - start) > 2 && Math.abs(f.x - stop) > 2);
        assert.ok(between.length >= 3, label + " did not slide (" + between.length + " frames between)");
      }

      // Press feedback: the thumb dips with the selected button and stays centred on it.
      const c = await centre(p, "site");
      await p.mouse.move(c.x, c.y);
      await p.mouse.down();
      await sleep(180);
      const pressed = await h.q(p, r => {
        const s = r.querySelector("#ps-scope"), t = s.querySelector(".ps-segment-thumb"), b = s.querySelector('[data-scope="site"]');
        const a = t.getBoundingClientRect(), d = b.getBoundingClientRect();
        return { button: getComputedStyle(b).transform, scale: getComputedStyle(t).scale, dx: a.x - d.x, dw: a.width - d.width, dh: a.height - d.height };
      });
      await p.mouse.up();
      assert.equal(pressed.button, "matrix(0.94, 0, 0, 0.94, 0, 0)", design + " selected button lost its press feedback");
      assert.equal(pressed.scale, "0.94", design + " thumb ignores the press");
      assert.ok([pressed.dx, pressed.dw, pressed.dh].every(v => Math.abs(v) <= .5), design + " pressed thumb off the button " + JSON.stringify(pressed));

      // Reduced motion snaps.
      await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      try {
        const seen = await frames(p, () => h.click(p, '#ps-scope [data-scope="tab"]'), 300);
        const moved = seen.filter(f => f.scope === "tab");
        assert.ok(moved.length && moved.every(f => aligned(f)), design + " thumb animated with reduced motion");
      } finally {
        await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
      }

      // No slide on reopen, on resume or on switching to the other design.
      await h.close(p);
      let seen = (await frames(p, () => h.open(p), 700)).filter(Boolean);
      assert.ok(seen.length >= 5 && seen.every(f => aligned(f)), design + " thumb missing or slid on open");
      await h.click(p, "#ps-power");
      await eventually(() => h.q(p, r => r.dataset.paused), "true");
      seen = (await frames(p, () => h.click(p, "#ps-power"), 600)).filter(Boolean);
      assert.ok(seen.length >= 5 && seen.every(f => aligned(f)), design + " thumb missing or slid on resume");
      const other = design === "shuttle" ? "porcelain" : "shuttle";
      await h.openSettings(p);
      seen = await frames(p, () => h.click(p, '#ps-design [data-choice="' + other + '"]'), 700);
      await shows(p, other, design + " → " + other);
      const switched = seen.filter(f => f?.design === other);
      assert.ok(switched.length && switched.every(f => aligned(f)), design + " → " + other + " thumb slid on design switch");
      await h.close(p);
    }
  });

  await test("Modern's power button stays responsive and settles when its animation is cut short", async () => {
    await h.setStorage("local", { settings: { panelDesign: "modern" } });
    const p = await panel();
    await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
    const power = () => h.q(p, r => {
      const b = r.querySelector("#ps-power");
      return [b.classList.contains("ps-power-busy") ? "busy" : b.classList.contains("ps-power-paused") ? "red" : "neutral",
        r.dataset.paused, b.querySelector(".ps-power-base").style.opacity].join();
    });
    try {
      await preset(p, 2);
      await h.click(p, "#ps-power");
      await eventually(power, "red,true,");
      await h.click(p, "#ps-power");
      await sleep(250);
      assert.match(await power(), /^busy,false/);
      await h.click(p, "#ps-power");
      await eventually(power, "red,true,");
      assert.equal((await h.storage()).paused, true, "click during the animation was lost");
      await rates(p, 1);

      await h.click(p, "#ps-power");
      await sleep(250);
      assert.match(await power(), /^busy,false/);
      await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await eventually(power, "neutral,false,", 400);
      assert.equal(await h.q(p, r => getComputedStyle(r.querySelector("#ps-power")).transitionProperty), "none");
      await h.setStorage("local", { paused: true });
      await eventually(power, "red,true,");
    } finally {
      await p.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
      await h.setStorage("local", { paused: false });
    }
  });

  await test("Dragging lands on the pointer when the page sets CSS zoom", async () => {
    for (const design of ["modern", "instrument"]) {
      await h.setStorage("local", { settings: { panelDesign: design } });
      const p = await open();
      for (const zoom of ["", .8, 1.25]) {
        await p.evaluate(z => document.documentElement.style.zoom = z, zoom);
        await h.open(p);
        const { left, right, y, edges } = await h.q(p, r => {
          const el = r.querySelector(".ps-scale") ?? r.querySelector("#ps-slider");
          const b = el.getBoundingClientRect(), y = b.top + b.height / 2;
          // Check the measurement against real hit testing, so a wrong conversion can't cancel out.
          const box = el.closest(".ps-rail") ?? el, hit = x => box.contains(r.getRootNode().elementFromPoint(x, y));
          const edges = [hit(b.left + 3), hit(b.right - 3), box === el && (hit(b.left - 5) || hit(b.right + 5))].join();
          return { left: b.left, right: b.right, y, edges };
        });
        assert.equal(edges, "true,true,false", design + " measured in the wrong place");
        const at = (left + right) / 2;
        const finger = await p.touchscreen.touchStart(at - 40, y);
        for (const dx of [-30, -20, -10, 0]) await finger.move(at + dx, y);
        await finger.end();
        const [rate] = await h.rate(p);
        assert.ok(Math.abs(rate - 2.625) < .13, `${design} at page zoom ${zoom || 1}: ${rate}`);
        await h.close(p);
      }
    }
  });

  await test("Typing in a page field cancels shortcut recording", async () => {
    const p = await panel();
    await h.openSettings(p);
    await h.click(p, "#ps-up-closed");
    await p.evaluate(() => {
      const field = document.createElement("input");
      field.type = "password";
      document.body.appendChild(field).focus();
    });
    await p.keyboard.type("abc");
    assert.equal(await p.evaluate(() => document.activeElement.value), "abc");
    assert.deepEqual((await h.storage()).settings?.speedUpClosed?.keys ?? [], []);
    assert.equal(await h.q(p, r => r.querySelector("#ps-up-closed").textContent), "Not Set");
  });

  await test("Typing inside a closed web component does not trigger shortcuts", async () => {
    await h.setStorage("local", { settings: { speedUpClosed: { keys: ["c"] } } });
    const p = await open();
    await p.evaluate(() => {
      const box = document.body.appendChild(document.createElement("div"));
      window.field = box.attachShadow({ mode: "closed" }).appendChild(document.createElement("input"));
      window.field.focus();
    });
    await p.keyboard.type("cc");
    await rates(p, 1);
    assert.equal(await p.evaluate(() => window.field.value), "cc");
  });

  await test("A player that insists on its own rate does not start an endless loop", async () => {
    const p = await open();
    await p.evaluate(() => {
      window.changes = 0;
      const v = document.querySelector("video");
      v.addEventListener("ratechange", () => { window.changes++; if (v.playbackRate !== 1.25) v.playbackRate = 1.25; });
      v.playbackRate = 1.25;
    });
    const settled = async () => {
      await sleep(400);
      const before = await p.evaluate(() => window.changes);
      await sleep(400);
      assert.equal(await p.evaluate(() => window.changes), before);
      return before;
    };
    assert.ok(await settled() < 5000);
    await h.open(p);
    await p.keyboard.press("5");
    await eventually(async () => (await h.rate(p))[1], 2);
    assert.ok(await settled() < 10000);
  });

  await test("Dragging a player's own speed control does not beat Rapidplay", async () => {
    const p = await panel();
    await preset(p, 1.5);
    await p.evaluate(async () => {
      const v = document.querySelector("video"), end = performance.now() + 1000;
      while (performance.now() < end) {
        v.playbackRate = 1 + Math.random();
        await new Promise(requestAnimationFrame);
      }
      v.playbackRate = 2;
    });
    await rates(p, 1.5);
  });

  await test("A shortcut with Shift and a number leaves no key held", async () => {
    const p = await panel(), { keyboard } = p;
    const combo = async () => {
      for (const key of ["Control", "Shift", "!"]) await keyboard.down(key);
      await keyboard.up("Shift");
      await keyboard.up("1");
      await keyboard.up("Control");
    };
    await h.openSettings(p);
    await h.click(p, "#ps-up-closed");
    await combo();
    await eventually(async () => (await h.storage()).settings?.speedUpClosed?.keys.join("+"), "ctrl+shift+!");
    await keyboard.press("4");
    await rates(p, 1.5);
    await h.close(p);
    await combo();
    await rates(p, 1.75);
    await keyboard.down("Control");
    await keyboard.down("Shift");
    await sleep(100);
    await rates(p, 1.75);
    await keyboard.up("Shift");
    await keyboard.up("Control");
  });

  await test("Players in open web components follow the speed from any starting point", async () => {
    await h.setStorage("session", { globalSpeed: 2 });
    const p = await open(empty);
    const speed = () => p.evaluate(() => window.player.playbackRate);
    // Load first: media events in a component never reach the document.
    await p.evaluate(async () => {
      window.player = new Audio("/tone.wav");
      await new Promise(resolve => player.onloadedmetadata = resolve);
      const inner = document.createElement("section");
      inner.attachShadow({ mode: "open" }).append(player);
      const outer = document.createElement("div");
      outer.append(inner);
      document.body.append(outer);
    });
    await eventually(speed, 2);
    await p.evaluate(() => { player.playbackRate = 1; });
    await eventually(speed, 2);
    await h.open(p);
    await h.click(p, "#ps-power");
    await eventually(speed, 1);
    await sleep(900);
    await h.click(p, "#ps-power");
    await eventually(speed, 2);
    await h.close(p);

    // Many components add their contents a moment after they're attached.
    const r = await open(empty);
    await r.evaluate(async () => {
      const root = document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
      await new Promise(resolve => setTimeout(resolve, 100));
      window.player = root.appendChild(new Audio("/tone.wav"));
    });
    await eventually(() => r.evaluate(() => window.player.playbackRate), 2);
    await r.evaluate(() => {
      window.second = document.body.lastElementChild.shadowRoot.appendChild(new Audio("/tone.wav?2"));
    });
    await eventually(() => r.evaluate(() => window.second.playbackRate), 2);

    // A component that attaches its contents later is found when the panel opens.
    const q = await open(empty);
    await q.evaluate(async () => {
      const late = document.body.appendChild(document.createElement("div"));
      window.player = new Audio("/tone.wav");
      await new Promise(resolve => player.onloadedmetadata = resolve);
      late.attachShadow({ mode: "open" }).append(player);
    });
    await h.open(q);
    await eventually(() => q.evaluate(() => window.player.playbackRate), 2);
  });

  for (const component of [false, true]) {
    await test("The panel works over a page's modal dialog" + (component ? " in a web component" : ""), async () => {
      const p = await open();
      await p.evaluate(component => {
        const parent = component ? document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" }) : document.body;
        window.lightbox = parent.appendChild(document.createElement("dialog"));
        lightbox.append("Lightbox");
        lightbox.showModal();
      }, component);
      await h.open(p);
      await h.click(p, '#ps-presets [data-speed="2"]');
      await rates(p, 2);
      // Chrome closes a dialog on the second Escape. The panel must not stay behind, dead.
      await p.keyboard.press("Escape");
      await p.keyboard.press("Escape");
      await sleep(200);
      if (await h.isOpen(p)) await h.click(p, '#ps-presets [data-speed="1.5"]');
      else assert.equal(await p.evaluate(() => Boolean(document.querySelector("[data-ps-host]"))), false);
      await h.close(p);
      assert.ok(await p.evaluate(() => lightbox.isConnected));
      await p.evaluate(() => { if (lightbox.open) lightbox.close(); });
      await h.open(p);
      assert.equal(await p.evaluate(() => document.querySelector("[data-ps-host]").matches(":modal")), false);
    });
  }

  await test("The speed message leaves focus and page controls alone", async () => {
    await h.setStorage("local", { settings: { speedUpClosed: { keys: ["j"] } } });
    const p = await open();
    const showing = () => p.evaluate(() => Boolean(document.querySelector("[data-ps-host]")));
    await p.evaluate(() => {
      const b = document.createElement("button");
      b.id = "page-button";
      b.textContent = "Page";
      b.style.cssText = "position:fixed;left:20px;top:20px";
      window.clicks = 0;
      b.onclick = () => window.clicks++;
      document.body.append(b);
      b.focus();
    });
    await sleep(200);
    await p.keyboard.press("j");
    await eventually(showing, true);
    assert.equal(await p.evaluate(() => document.activeElement.id), "page-button");
    await p.keyboard.press("Enter");
    assert.equal(await p.evaluate(() => window.clicks), 1);
    await eventually(showing, false);

    // Over a bare fullscreen video the message needs the top layer, but must stay visible and inert.
    await p.evaluate(() => { const v = document.querySelector("video"); v.tabIndex = 0; v.focus(); return v.requestFullscreen(); });
    await sleep(300);
    await p.keyboard.press("j");
    await eventually(showing, true);
    assert.deepEqual(await p.evaluate(() => {
      const d = document.querySelector("[data-ps-host]");
      return [d.matches(":popover-open"), d.matches(":modal"), document.activeElement.id];
    }), [true, false, "v"]);
    await h.open(p);
    await p.keyboard.press("5");
    await rates(p, 2);
    await p.evaluate(() => document.exitFullscreen());
  });

  await test("Right-to-left pages and page CSS leave Modern intact", async () => {
    const p = await open();
    await p.evaluate(() => {
      document.documentElement.dir = "rtl";
      const style = document.createElement("style");
      style.textContent = "dialog > div{opacity:0!important;display:none!important;transform:scale(0)}";
      document.head.append(style);
    });
    await h.open(p);
    await sleep(400);
    const look = await h.q(p, r => {
      const thumb = r.querySelector(".ps-segment-thumb").getBoundingClientRect();
      const all = r.querySelector('[data-scope="global"]').getBoundingClientRect();
      return { off: Math.abs(thumb.x - all.x), opacity: getComputedStyle(r.getRootNode().host).opacity, width: r.offsetWidth };
    });
    assert.ok(look.off < 1 && look.opacity === "1" && look.width > 100, JSON.stringify(look));
  });

  await test("Removing a nested web component's player releases the page", async () => {
    await h.setStorage("local", { settings: { speedUpClosed: { keys: ["c"] } } });
    const p = await open(empty);
    await p.evaluate(async () => {
      const player = new Audio("/tone.wav");
      await new Promise(resolve => player.onloadedmetadata = resolve);
      window.inner = document.createElement("section");
      inner.attachShadow({ mode: "open" }).append(player);
      const outer = document.createElement("section");
      outer.attachShadow({ mode: "open" }).append(inner);
      document.body.append(outer);
    });
    await sleep(300);
    await p.keyboard.press("c");
    await eventually(async () => (await h.storage("session")).globalSpeed, 1.25);
    await p.evaluate(() => inner.remove());
    await sleep(400);
    await p.keyboard.press("c");
    await sleep(300);
    assert.equal((await h.storage("session")).globalSpeed, 1.25);
  });

  await test("Reloading a page without media clears its tab speed for the next page", async () => {
    const p = await panel(empty);
    await scope(p, "tab");
    await preset(p, 2);
    await h.close(p);
    await p.reload();
    await eventually(async () => Object.keys((await h.storage("session")).tabOverrides).length, 0);
    await p.goto(other);
    await h.waitMediaReady(p);
    await rates(p, 1);
  });

  await test("Removing the last embedded player while the worker sleeps releases the page", async () => {
    await h.setStorage("local", { settings: { speedUpClosed: { keys: ["c"] } } });
    const p = await open(empty);
    await rates(await embed(p, other), 1);
    await sleep(300);
    await p.keyboard.press("c");
    await eventually(async () => (await h.storage("session")).globalSpeed, 1.25);
    await h.sw.close();
    await eventually(() => h.browser.targets().some(t => t.url().includes(h.extId)), false);
    await p.evaluate(() => document.querySelector("iframe").remove());
    await sleep(800);
    await h.attachWorker();
    await p.keyboard.press("c");
    await sleep(300);
    assert.equal((await h.storage("session")).globalSpeed, 1.25);
  });

  // Keep last: this replaces the worker and leaves older documents without an extension.
  await test("An updated or removed extension lets go of open pages", async () => {
    const p = await panel();
    await preset(p, 2);
    await rates(p, 2);
    await h.sw.evaluate(() => chrome.runtime.reload()).catch(() => {});
    await sleep(1000);
    await p.evaluate(() => { document.querySelector("video").playbackRate = 1.25; });
    await sleep(300);
    assert.equal((await h.rate(p))[0], 1.25);
    assert.equal(await p.evaluate(() => Boolean(document.querySelector("[data-ps-host]"))), false);
  });
}
