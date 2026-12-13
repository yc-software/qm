(() => {
  const selectTab = (tab, focus) => {
    const list = tab.closest(".qm-tabs");
    for (const t of list.querySelectorAll(".qm-tab")) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = t.getAttribute("aria-controls") && document.getElementById(t.getAttribute("aria-controls"));
      if (panel) panel.hidden = !on;
    }
    const lr = list.getBoundingClientRect();
    const tr = tab.getBoundingClientRect();
    list.scrollLeft += Math.min(0, tr.left - lr.left) + Math.max(0, tr.right - lr.right);
    if (focus) tab.focus();
  };

  const initTabs = (root = document) => {
    for (const list of root.querySelectorAll(".qm-tabs:not([data-qm-ready])")) {
      list.dataset.qmReady = "";
      list.setAttribute("role", "tablist");
      const tabs = [...list.querySelectorAll(".qm-tab")];
      for (const t of tabs) t.setAttribute("role", "tab");
      const current = tabs.find((t) => t.getAttribute("aria-selected") === "true") || tabs[0];
      if (current) selectTab(current, false);
    }
  };

  const open = (id) => document.getElementById(id)?.showModal();
  const close = (el) => (el.closest ? el.closest("dialog") : document.getElementById(el))?.close();

  document.addEventListener("click", (e) => {
    const t = e.target;
    if (t instanceof HTMLDialogElement && t.classList.contains("qm-dialog")) return t.close();
    const opener = t.closest?.("[data-qm-open]");
    if (opener) return open(opener.dataset.qmOpen);
    const closer = t.closest?.("[data-qm-close]");
    if (closer) return close(closer);
    const tab = t.closest?.(".qm-tabs .qm-tab");
    if (tab) selectTab(tab, false);
  });

  document.addEventListener("keydown", (e) => {
    const tab = e.target.closest?.(".qm-tabs .qm-tab");
    if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const tabs = [...tab.closest(".qm-tabs").querySelectorAll(".qm-tab")];
    const i = tabs.indexOf(tab);
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
    e.preventDefault();
    selectTab(tabs[(next + tabs.length) % tabs.length], true);
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => initTabs());
  else initTabs();

  window.qm = { open, close, initTabs, selectTab };
})();
