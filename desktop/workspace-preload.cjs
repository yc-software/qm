const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("qmDesktop", {
  platform: process.platform,
  openBrowser: (url) => ipcRenderer.invoke("qm:open-browser", url),
  computer: {
    call: (args, clientId, deadline) => ipcRenderer.invoke("qm:computer-call", args, clientId, deadline),
    stop: (clientId) => ipcRenderer.invoke("qm:computer-stop", clientId),
    name: () => ipcRenderer.invoke("qm:computer-name"),
  },
  meetings: {
    start: () => ipcRenderer.invoke("qm:meeting-start"),
    stop: (discard) => ipcRenderer.invoke("qm:meeting-stop", discard === true),
    state: () => ipcRenderer.invoke("qm:meeting-state"),
    onState: (callback) => ipcRenderer.on("qm:meeting-state", (_event, state) => callback(state)),
  },
});

window.addEventListener("DOMContentLoaded", () => {
  const root = document.documentElement;
  const mac = process.platform === "darwin";
  const bar = 'html:is([data-qm-desktop="darwin"], [data-qm-desktop="win32"])';
  const windowsFolded = 'html[data-qm-desktop="win32"]:not(:has(.split-canvas:not(.single-pane)))';
  const folded = (scope, gutter) => `
      ${scope}:has(.layout:not(.bannered)) body { padding-top: 0; }
      ${scope}:has(.layout:not(.bannered)) body::before { display: none; }
      ${scope} .layout:not(.bannered) { height: 100dvh; --rail-w: 100px; }
      ${scope} .layout:not(.bannered) .sidebar { padding-top: 0; }
      ${scope} .layout:not(.bannered) .brand {
        height: 56px; min-height: 56px; box-sizing: border-box; padding: 0 8px 0 ${gutter};
        justify-content: flex-end; -webkit-app-region: drag; user-select: none;
      }
      ${scope} .layout:not(.bannered) .brand-lockup { display: none; }
      ${scope} .layout:not(.bannered).sidebar-closed .brand {
        height: 96px; min-height: 96px; padding: 48px 0 8px; justify-content: center;
      }
      ${scope} .brand button { -webkit-app-region: no-drag; }
      ${scope} .single-pane .dv-tabs-and-actions-container,
      ${scope} .chat-topbar { -webkit-app-region: drag; }
      ${scope} .dv-tabs-and-actions-container :is(button, a, input, [role="tab"], .dv-tab, .dv-right-actions-container),
      ${scope} .chat-topbar :is(button, a, input, [role="tab"]) {
        -webkit-app-region: no-drag;
      }`;
  root.dataset.qmDesktop = process.platform;
  const style = document.createElement("style");
  style.textContent = `
    ${bar} body { padding-top: 48px; }
    ${bar} body::before {
      content: ""; position: fixed; inset: 0 0 auto; height: 48px;
      background: var(--background, #f5f4f0); z-index: 100;
      -webkit-app-region: drag;
    }
    ${bar} .layout { height: calc(100dvh - 48px); }
    ${bar} .layout.bannered {
      height: calc(100dvh - 86px - env(safe-area-inset-top));
    }
    ${bar} .top-banner { top: 48px; }
    ${bar} header.top { top: 48px; }
    html[data-qm-desktop="darwin"] #app-view #main .admin-inner { margin-inline: 0; }
    @media (min-width: 901px) {
      html[data-qm-desktop="darwin"]:has(.admin-app:not(.hidden)) body { padding-top: 0; }
      html[data-qm-desktop="darwin"]:has(.admin-app:not(.hidden)) body::before { display: none; }
      html[data-qm-desktop="darwin"]:has(.admin-app:not(.hidden)) header.top {
        top: 0; -webkit-app-region: drag;
      }
      html[data-qm-desktop="darwin"] .admin-sidebar { top: 0; height: 100dvh; }
      html[data-qm-desktop="darwin"] .admin-sidebar .brand {
        min-height: 56px; padding-left: 92px; -webkit-app-region: drag; user-select: none;
      }
      html[data-qm-desktop="darwin"] header.top :is(a, button, input, select) {
        -webkit-app-region: no-drag;
      }
    }
    @media (max-width: 900px) {
      ${bar} .admin-sidebar { top: calc(48px + var(--header-total-h)); }
    }
    @media (max-width: 860px) {
      ${bar} .layout { top: 48px; }
    }
    .qm-desktop-menu {
      position: fixed; top: 8px; left: 8px; z-index: 101; width: 32px; height: 32px;
      display: grid; place-items: center; padding: 0; border: 0; border-radius: 6px;
      background: transparent; color: var(--foreground, #1b3043); -webkit-app-region: no-drag;
    }
    .qm-desktop-menu:hover { background: var(--accent, rgba(0, 0, 0, 0.06)); }
    @media (min-width: 861px) {${folded('html[data-qm-desktop="darwin"]', "92px")}${folded(windowsFolded, "48px")}
      ${windowsFolded} .layout:not(.bannered) :is(.single-pane .dv-tabs-and-actions-container, .chat-topbar) {
        padding-right: 140px;
      }
    }
    html[data-qm-desktop="darwin"] .single-pane .dv-tabs-and-actions-container .dv-tab {
      -webkit-app-region: drag; user-select: none;
    }
    html[data-qm-desktop="darwin"] .single-pane .dv-tab :is(button, a, input) {
      -webkit-app-region: no-drag;
    }
    [data-qm-shortcut] { position: relative; }
    html[data-qm-shortcuts] [data-qm-shortcut] { padding-right: 48px !important; }
    [data-qm-shortcut]::after {
      content: attr(data-qm-shortcut); display: none; position: absolute; right: 7px;
      top: 50%; transform: translateY(-50%); min-width: 28px; height: 20px;
      align-items: center; justify-content: center; box-sizing: border-box;
      padding: 0 4px; border: 1px solid var(--border, #ddd); border-radius: 5px;
      background: var(--background, #f5f4f0); color: var(--muted-foreground, #777);
      font: 11px ui-sans-serif, system-ui, sans-serif; font-variant-numeric: tabular-nums;
      pointer-events: none;
    }
    html[data-qm-shortcuts] [data-qm-shortcut]::after { display: flex; }
    html[data-qm-shortcuts] .session-row:has([data-qm-shortcut]) .session-menu { visibility: hidden; }
  `;
  document.head.append(style);
  if (process.platform === "win32") {
    const svg = (name, attributes) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", name);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
      return node;
    };
    const icon = svg("svg", { width: 16, height: 16, viewBox: "0 0 16 16", "aria-hidden": "true" });
    for (const y of [4, 8, 12])
      icon.append(
        svg("path", { d: `M2 ${y}h12`, stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round" }),
      );
    const menu = document.createElement("button");
    menu.type = "button";
    menu.className = "qm-desktop-menu";
    menu.title = "Menu";
    menu.ariaLabel = "Menu";
    menu.append(icon);
    menu.addEventListener("click", () => {
      const { left, bottom } = menu.getBoundingClientRect();
      ipcRenderer
        .invoke("qm:app-menu", left, bottom)
        .catch((error) => console.error("QM could not open its menu", error));
    });
    document.body.append(menu);
    const pen = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", {
      willReadFrequently: true,
    });
    const srgb = (color) => {
      pen.clearRect(0, 0, 1, 1);
      pen.fillStyle = color;
      pen.fillRect(0, 0, 1, 1);
      const [red, green, blue] = pen.getImageData(0, 0, 1, 1).data;
      return `rgb(${red}, ${green}, ${blue})`;
    };
    let painted = "";
    const paint = () => {
      const colors = [
        srgb(getComputedStyle(document.body, "::before").backgroundColor),
        srgb(getComputedStyle(document.body).color),
      ];
      if (colors.join() === painted) return;
      painted = colors.join();
      ipcRenderer
        .invoke("qm:title-bar", ...colors)
        .catch((error) => console.error("QM could not color the title bar", error));
    };
    paint();
    window.addEventListener("qm:theme", paint);
  }
  let links = [];
  let held = false;
  const clear = () => {
    held = false;
    delete root.dataset.qmShortcuts;
  };
  const refresh = () => {
    for (const link of links) delete link.dataset.qmShortcut;
    const seen = new Set();
    links = [...document.querySelectorAll("#sidebar-body .session-row[data-session-id] > a.session[href]")]
      .filter((link) => {
        const id = link.parentElement.dataset.sessionId;
        if (seen.has(id) || !link.checkVisibility({ checkVisibilityCSS: true })) return false;
        seen.add(id);
        return true;
      })
      .slice(0, 9);
    links.forEach((link, index) => {
      link.dataset.qmShortcut = `${mac ? "⌘" : "Ctrl "}${index + 1}`;
    });
  };
  ipcRenderer.on("qm:cycle-tab", (_event, step) => {
    if (document.querySelector('dialog[open], [aria-modal="true"]:not(.sidebar)')) return;
    window.dispatchEvent(new CustomEvent("qm:cycle-tab", { detail: step }));
  });
  ipcRenderer.on("qm:new-session", () => {
    if (document.querySelector('dialog[open], [aria-modal="true"]:not(.sidebar)')) return;
    window.dispatchEvent(new CustomEvent("qm:new-session"));
  });
  window.addEventListener(
    "keydown",
    (event) => {
      const modifier = mac ? event.metaKey : event.ctrlKey;
      if (!modifier || event.altKey || event.shiftKey || (mac && event.ctrlKey) || (!mac && event.metaKey)) {
        clear();
        return;
      }
      if (event.isComposing || document.querySelector('dialog[open], [aria-modal="true"]:not(.sidebar)')) {
        clear();
        return;
      }
      refresh();
      held = true;
      root.dataset.qmShortcuts = "";
      const index = /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : -1;
      const link = links[index];
      if (!link) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) link.click();
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (event) => {
      if (!(mac ? event.metaKey : event.ctrlKey)) clear();
    },
    true,
  );
  window.addEventListener("blur", clear);
  document.addEventListener("visibilitychange", clear);
  new MutationObserver(() => {
    if (held) refresh();
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden"],
  });
});
