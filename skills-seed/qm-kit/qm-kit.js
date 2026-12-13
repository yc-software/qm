(function () {
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  function open(id) {
    const d = document.getElementById(id);
    if (d && !d.open) d.showModal();
  }
  function close(id) {
    const d = id ? document.getElementById(id) : null;
    if (d && d.open) d.close();
  }

  function toast(msg, ms = 2600) {
    let box = document.querySelector(".qk-toasts");
    if (!box) {
      box = document.createElement("div");
      box.className = "qk-toasts";
      box.setAttribute("role", "status");
      document.body.appendChild(box);
    }
    const t = document.createElement("div");
    t.className = "qk-toast";
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  function cellVal(td, type) {
    const raw = (td?.dataset.value ?? td?.textContent ?? "").trim();
    if (type === "number") {
      const n = parseFloat([...raw].filter((ch) => "0123456789.-".includes(ch)).join(""));
      return isNaN(n) ? -Infinity : n;
    }
    if (type === "date") {
      const t = Date.parse(raw);
      return isNaN(t) ? 0 : t;
    }
    return raw.toLowerCase();
  }
  function sortTable(th) {
    const table = th.closest("table");
    const tbody = table.tBodies[0];
    if (!tbody) return;
    const idx = Array.from(th.parentNode.children).indexOf(th);
    const type = th.dataset.sort || "text";
    const dir = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
    $$("th[aria-sort]", table).forEach((h) => h.removeAttribute("aria-sort"));
    th.setAttribute("aria-sort", dir);
    const rows = Array.from(tbody.rows);
    rows.sort((a, b) => {
      const x = cellVal(a.cells[idx], type),
        y = cellVal(b.cells[idx], type);
      return (Number(x > y) - Number(x < y)) * (dir === "ascending" ? 1 : -1);
    });
    rows.forEach((r) => tbody.appendChild(r));
    table.dispatchEvent(new CustomEvent("qk:sort", { detail: { index: idx, dir } }));
  }

  function board(el, onMove) {
    let dragging = null;
    el.addEventListener("dragstart", (e) => {
      const it = e.target.closest(".qk-board__item");
      if (!it) return;
      dragging = it;
      it.classList.add("is-dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    el.addEventListener("dragend", () => {
      dragging?.classList.remove("is-dragging");
      dragging = null;
      $$(".is-drop-target", el).forEach((c) => c.classList.remove("is-drop-target"));
    });
    el.addEventListener("dragover", (e) => {
      const col = e.target.closest(".qk-board__col");
      if (!col || !dragging) return;
      e.preventDefault();
      $$(".is-drop-target", el).forEach((c) => c !== col && c.classList.remove("is-drop-target"));
      col.classList.add("is-drop-target");
    });
    el.addEventListener("drop", (e) => {
      const col = e.target.closest(".qk-board__col");
      if (!col || !dragging) return;
      e.preventDefault();
      col.classList.remove("is-drop-target");
      const list = col.querySelector("[data-qk-items]") || col;
      list.appendChild(dragging);
      onMove?.(dragging, col);
    });
  }

  function selectTab(tab) {
    const list = tab.closest('[role="tablist"]');
    $$('[role="tab"]', list).forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", on);
      t.tabIndex = on ? 0 : -1;
      const p = t.getAttribute("aria-controls");
      if (p) {
        const pe = document.getElementById(p);
        if (pe) pe.hidden = !on;
      }
    });
    list.dispatchEvent(new CustomEvent("qk:tab", { detail: { tab } }));
  }

  document.addEventListener("keydown", (e) => {
    const tab = e.target.closest?.('[role="tablist"] [role="tab"]');
    if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const tabs = $$('[role="tab"]', tab.closest('[role="tablist"]'));
    const i = tabs.indexOf(tab);
    const next =
      tabs[{ ArrowLeft: i - 1 + tabs.length, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key] % tabs.length];
    e.preventDefault();
    selectTab(next);
    next.focus();
  });

  document.addEventListener("click", (e) => {
    const o = e.target.closest("[data-qk-open]");
    if (o) {
      e.preventDefault();
      open(o.dataset.qkOpen);
      return;
    }
    const c = e.target.closest("[data-qk-close]");
    if (c) {
      e.preventDefault();
      const d = c.closest("dialog");
      d?.close();
      return;
    }
    if (
      e.target.tagName === "DIALOG" &&
      (e.target.classList.contains("qk-modal") || e.target.classList.contains("qk-drawer"))
    ) {
      const r = e.target.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.target.close();
    }
    const th = e.target.closest(".qk-table th[data-sort]");
    if (th) {
      sortTable(th);
      return;
    }
    const tab = e.target.closest('[role="tab"]');
    if (tab && tab.closest('[role="tablist"]')) {
      selectTab(tab);
      return;
    }
    const seg = e.target.closest(".qk-segmented button");
    if (seg) {
      $$("button", seg.parentNode).forEach((b) => b.setAttribute("aria-pressed", b === seg));
      seg.parentNode.dispatchEvent(
        new CustomEvent("qk:change", { detail: { value: seg.dataset.value ?? seg.textContent.trim() } }),
      );
      return;
    }
    const chip = e.target.closest(".qk-chip[data-qk-toggle]");
    if (chip) {
      const group = chip.closest("[data-qk-single]");
      if (group) $$(".qk-chip", group).forEach((x) => x.setAttribute("aria-pressed", x === chip));
      else chip.setAttribute("aria-pressed", chip.getAttribute("aria-pressed") !== "true");
      chip.dispatchEvent(new CustomEvent("qk:change", { bubbles: true, detail: { value: chip.dataset.value } }));
    }
  });

  window.QK = { toast, open, close, sortTable, board };
})();
