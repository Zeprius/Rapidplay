(() => {
  const isTop = window === window.top;
  const MEDIA_EVENTS = ["play", "loadedmetadata", "loadstart"];
  const MAX_ADDED = 10000;
  const OBSERVE = { childList: true, subtree: true };
  let loading = null;
  // While importing, keep toolbar requests and the latest frame status.
  let toolbar = false;
  let frameMedia = null;
  let disposed = false;
  let api = null;
  let observing = false;
  let observer = null;
  let paused = true;
  let pauseRevision = 0;
  // A reload clears this tab's speed. Whichever runs first tells the worker:
  // the controller, or the load event on a page without media.
  let reloaded = isTop && wasReloaded();
  // Frame showing the panel while it's open in another frame of this tab.
  let panelFrame = null;

  function wasReloaded() {
    try { return document.wasDiscarded || performance.getEntriesByType("navigation")[0]?.type === "reload"; } catch { return false; }
  }

  const isMedia = ({ tagName }) => tagName === "VIDEO" || tagName === "AUDIO";
  const hasSource = el => isMedia(el) && el.isConnected && Boolean(
    el.currentSrc || el.srcObject || el.getAttribute("src") || el.readyState > 0 || el.querySelector("source[src]")
  );

  // Form controls named "shadowRoot" or "contains" can hide those members on a form.
  // Observe each one found: components often add their player a moment later.
  function openShadow({ shadowRoot }, watcher) {
    if (shadowRoot?.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return null;
    watcher?.observe(shadowRoot, OBSERVE);
    return shadowRoot;
  }

  function scan(root, watcher, visit = hasSource, components = true) {
    const list = root.querySelectorAll("video,audio");
    for (let i = 0; i < list.length; i++) if (visit(list[i])) return true;
    // Media queries stop at web components, so look inside the open ones too.
    if (!components) return false;
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const shadow = openShadow(all[i], watcher);
      if (shadow && scan(shadow, watcher, visit)) return true;
    }
    return false;
  }

  // Mutation records describe earlier edits, but queries see the finished tree.
  // Skip descendants of the last subtree we searched. Shadow trees are separate.
  function scanAdded(records, watcher, visit = hasSource) {
    let covered;
    for (let i = 0; i < records.length; i++) {
      const nodes = records[i].addedNodes;
      for (let j = 0; j < nodes.length; j++) {
        const node = nodes[j];
        if (node.nodeType !== 1 || !node.isConnected) continue;
        const shadow = openShadow(node, watcher);
        if (shadow && scan(shadow, watcher, visit)) return true;
        if (covered && Node.prototype.contains.call(covered, node)) continue;
        if (isMedia(node)) {
          if (visit(node)) return true;
          // The controller tracks an added player itself, not media inside it.
          if (visit !== hasSource) continue;
        }
        if (node.firstElementChild) {
          covered = node;
          // Checking every element for components is slow in a huge insertion. Leave those
          // for the scans on page load and when the panel opens.
          if (scan(node, watcher, visit, node.getElementsByTagName("*").length <= MAX_ADDED)) return true;
        }
      }
    }
    return false;
  }

  function stopWatching() {
    if (!observing) return;
    observing = false;
    for (const ev of MEDIA_EVENTS) document.removeEventListener(ev, onMediaEvent, true);
    observer?.disconnect();
  }

  function releaseController(permanent = false) {
    api = loading = frameMedia = null;
    toolbar = false;
    if (permanent) {
      disposed = true;
      stopWatching();
    } else watch();
  }

  function loadController(openPanel = false) {
    if (disposed || (paused && !openPanel)) return Promise.resolve(null);
    if (api) return Promise.resolve(api);
    if (openPanel) toolbar = true;
    if (loading) return loading;
    try { if (!chrome.runtime?.id) return Promise.resolve(null); } catch { return Promise.resolve(null); }
    stopWatching();
    loading = import(chrome.runtime.getURL("content/controller.js"))
      .then((mod) => {
        loading = null;
        if (disposed) return null;
        const reason = toolbar ? "tab" : frameMedia ? "frame" : "media";
        api = mod.start(reason, { onIdle: releaseController, paused, scan, scanAdded, reloaded });
        if (!api) {
          watch(false);
          if (document.readyState === "complete") reportReload();
          return null;
        }
        reloaded = false;
        if (frameMedia) api.onMessage(frameMedia);
        frameMedia = null;
        toolbar = false;
        return api;
      })
      .catch((err) => {
        loading = frameMedia = null;
        toolbar = false;
        watch(false);
        console.warn("[Rapidplay] controller failed to load", err);
        return null;
      });
    return loading;
  }

  function reportReload() {
    if (!reloaded) return;
    reloaded = false;
    try { chrome.runtime.sendMessage({ type: "TAB_RELOADED" }).catch(() => {}); } catch {}
  }

  // Runs before any page listener, so a player can't hide the press.
  function onPointerDown(e) {
    if (!e.isTrusted || disposed) return;
    if (api?.pointerDown(e) || panelFrame == null) return;
    try { chrome.runtime.sendMessage({ type: "POINTER_OUTSIDE", panelFrame }).catch(() => {}); } catch {}
  }

  function onMediaEvent(e) {
    if (paused || !e.isTrusted) return;
    if (isMedia(e.target) && e.target.isConnected) loadController();
  }

  function watch(scanNow = true) {
    if (disposed || paused || observing || loading || api) return;
    observing = true;
    for (const ev of MEDIA_EVENTS) document.addEventListener(ev, onMediaEvent, true);
    if (!observer) {
      observer = new MutationObserver((list) => {
        if (observing && scanAdded(list, observer)) loadController();
      });
    }
    observer.observe(document, OBSERVE);
    if (scanNow && scan(document, observer)) loadController();
  }

  function applyPaused(next) {
    if (paused !== next) {
      paused = next;
      if (paused) {
        frameMedia = null;
        stopWatching();
      } else watch();
    }
    api?.setPaused(next);
  }

  const deliver = (msg) => {
    if (api) api.onMessage(msg);
    else if (loading) loading.then((next) => next?.onMessage(msg));
  };

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      const type = msg?.type;
      if (!type || disposed) return;
      if (type === "PANEL_FRAME") {
        panelFrame = msg.panelFrame;
      } else if (type === "REQUEST_HOST") {
        sendResponse({ hostname: paused ? "" : (location.hostname || "") });
      } else if (isTop && (type === "TAB_HAS_MEDIA" || type === "TAB_MEDIA_CLEARED")) {
        if (api) api.onMessage(msg);
        else {
          frameMedia = !paused && type === "TAB_HAS_MEDIA" ? msg : null;
          if (frameMedia) loadController();
        }
      } else if (type === "TOGGLE_OVERLAY") {
        const fs = document.fullscreenElement || document.webkitFullscreenElement;
        if (fs && /^(IFRAME|FRAME|OBJECT|EMBED)$/i.test(fs.tagName)) return;
        if (!isTop && !fs) {
          try {
            const frame = window.frameElement;
            if (!frame || (parent.document.fullscreenElement !== frame &&
                parent.document.webkitFullscreenElement !== frame)) return;
          } catch { return; }
        }
        loadController(true).then((next) => next?.togglePanel(msg.source || "action"));
      } else if (type === "MEDIA_STATUS_REQUEST") {
        if (paused) return;
        if (api || loading) deliver(msg);
        else if (scan(document)) loadController();
      } else if (api || type === "APPLY_STATE") {
        deliver(msg);
      }
    });
    chrome.storage.local.onChanged.addListener((changes) => {
      if (changes.paused) {
        pauseRevision += 1;
        applyPaused(changes.paused.newValue === true);
      }
      if (changes.settings) api?.onSettingsChange(changes.settings.newValue);
    });
  } catch { /* extension context invalidated */ }

  async function syncPauseState() {
    const rev = ++pauseRevision;
    let val;
    try { val = (await chrome.storage.local.get("paused")).paused === true; } catch { return; }
    if (rev !== pauseRevision) return;
    applyPaused(val);
  }

  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  window.addEventListener("pagehide", (e) => { if (e.isTrusted && !e.persisted) releaseController(true); });
  window.addEventListener("pageshow", (e) => { if (e.isTrusted && e.persisted) syncPauseState(); });
  window.addEventListener("load", (e) => {
    if (!e.isTrusted || disposed) return;
    // Components defined by late scripts attach their contents without a mutation here.
    if (observing && scan(document, observer)) loadController();
    if (!api && !loading) reportReload();
  });
  syncPauseState();
})();
