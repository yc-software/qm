---
name: qm-kit
description: Starter template and default UI parts for every app QM builds and publishes — design tokens plus tested components (top bar, page header, toolbar, table, card, stats, form fields, badges, chips, tabs, board, list, modal, drawer, alert, empty state, toast). Use instead of writing your own CSS for these.
---

# qm-kit — build screens from parts, not hand-written CSS

Every app you build for someone uses **qm-kit**: one stylesheet and one small script
with design tokens and the components below. No npm, framework or build step. They are already tested at
375, 768 and 1440px wide: they don't wrap, clip or overlap. Your job is to **pick and
arrange parts**, not to style them.

## Start from the starter

```bash
cp -r <skill dir>/starter app
cp <skill dir>/qm-kit.css <skill dir>/qm-kit.js app/public/
mkdir -p data && DATA_DIR=$PWD/data PORT=8080 node app/server.js
```

The starter is a Node server (no dependencies; Node 22.13+ for `node:sqlite`) with SQLite
at `$DATA_DIR/app.db`; it refuses to start without `$DATA_DIR`. It serves a page with the
top bar, an empty state, a table and an add dialog. Rename, then replace the items model
with the app's own. `reference.html` shows every component with its markup; read it when
you need exact markup.

## Load it

Without the starter, put both files next to your `index.html` and link them:

```html
<link rel="stylesheet" href="qm-kit.css" />
<script src="qm-kit.js" defer></script>
```

## Page width and theme

Set the width once on `<body>`; the top bar and the page line up automatically:
`<body>` (1200px, apps and dashboards) · `<body class="qk-narrow">` (760px, forms, booking,
sign-up, reading) · `<body class="qk-wide">` (1600px, dense tables) · `<body class="qk-full">`
(edge to edge, kanban boards and roadmaps). Don't put widths on `.qk-page` yourself.

Dark look (only when asked, e.g. "Linear-style"): `<html data-theme="dark">`. Every
component switches; never hand-write dark colors.

## The rules

1. **Use a kit component whenever one exists.** Don't write CSS for buttons, inputs,
   tables, cards, badges, tabs, modals, page headers or toolbars. Don't override kit
   classes (no `.qk-btn { padding: … }`).
2. **Layout with `qk-stack`, `qk-row`, `qk-grid`, `qk-split`.** Don't hand-roll flex/grid
   with fixed widths.
3. **Custom CSS is allowed only for what the kit lacks** (a chart, a calendar grid, a
   bespoke visual) and only with kit tokens: `var(--qk-4)` for spacing,
   `var(--qk-t-sm)` for type, `var(--qk-border)` for color. No raw px font sizes, no
   new colors, no second font. Put it in one small `<style>` block, prefixed by your
   own class names (never `qk-`).
   **Forbidden: accent side stripes.** Never give a card, alert, callout, quote or list
   item a thick colored left (or right/top) border, with or without rounded corners
   (`border-left: 3px solid …`). Show tone with the kit's soft fill and an even 1px
   border (`qk-alert--warning`, `qk-badge`), never a stripe.
   **Forbidden: touching fills.** Two filled rows or items (hovered, selected, striped,
   tinted list items, stacked cards) must never touch: keep at least a 2px gap between
   them, or separate them with a 1px rule instead of a fill. Kit tables already space
   their rows; in custom lists use `gap`, never `margin: 0` between filled items.
4. **One sticky element: the `qk-topbar`.** Never make filters, panels, banners or table
   headers sticky or fixed. Side panels open as a `qk-drawer` dialog, not a fixed div.
5. **One primary button per view** (`qk-btn--primary`). Everything else is the default
   or `--ghost`.
6. **Short words.** Labels of 1–3 words, one line per explanation, no repeated caveats.
   No logo top left; put the app's name there as text.
7. **Wide data never leaves the screen.** Tables always live in `qk-table-wrap`. Any table
   with more than 3 columns gets `qk-table--stack` and a `data-label` on every `<td>`, so
   on phones each row becomes a readable card instead of a sideways scroll. Boards live in
   `qk-board`. Long text in table cells uses `qk-cell-text` (clamps at 2 lines).
   Table looks: default has no row rules (rows highlight as rounded pills on hover/selection);
   add `qk-table--striped` for dense numeric rows, `qk-table--bordered` for long text rows,
   `qk-table--compact` for 20+ rows. Put totals in a `<tfoot>` row. Secondary columns
   (prices, units, dates) get `qk-dim`; the row's name uses `qk-cell-main`.
   Fixed-length labels that must stay on one line use `qk-truncate`.
8. **Hierarchy comes from the kit, not from new styles.** One `h1` per page in
   `qk-pagehead`, `h2` per section, `qk-card__title` inside cards, `qk-stat__value` for
   key numbers. The state the user most needs (e.g. "1 incident ongoing", "$1.2M of $3M")
   goes at the top in a `qk-alert` or `qk-stats`, not in small text.
9. **Show the requested content on load.** Don't hide what was asked for behind tabs when
   there's room to show it; use tabs only for genuinely separate views.
10. Before finishing, mentally check every screen at 390px: nothing wider than the screen,
    no label wrapping inside a button/badge/tab, nothing sitting on top of anything else.

## Look

Quiet, dense product UI (Stripe, Ramp, Vercel): the system font, 14px body, 32px controls, hairline
borders, greys first. Weights 400/500/600 only. No uppercase eyebrow labels, gradients,
emoji icons, glows, heavy shadows or big rounded "hero" cards in app screens.

## Tokens (CSS variables)

- Spacing: `--qk-1` 4 · `--qk-2` 8 · `--qk-3` 12 · `--qk-4` 16 · `--qk-5` 24 · `--qk-6` 32 · `--qk-7` 48 · `--qk-8` 72
- Type: `--qk-t-xs` 12 · `--qk-t-sm` 13 · `--qk-t-md` 14 (body) · `--qk-t-lg` 16 · `--qk-t-xl` 24 · `--qk-t-2xl` 36
- Color: `--qk-ink` (text and the primary button), `--qk-ink-2`, `--qk-muted`, `--qk-faint`, `--qk-surface`, `--qk-surface-2`, `--qk-surface-3`,
  `--qk-border`, `--qk-border-strong`, `--qk-accent` (brand colour, ink by default; use sparingly:
  a progress fill or one highlight, never every button), `--qk-accent-ink` (accent text), `--qk-accent-soft`, and `--qk-success|warning|danger|info`
  each with a `-soft` background.
- Radius: `--qk-r-sm` 4 · `--qk-r-md` 6 · `--qk-r-lg` 8 · `--qk-r-full`
- Helpers: `qk-muted`, `qk-small`, `qk-xs`, `qk-num` (tabular numbers), `qk-mono`,
  `qk-label` (quiet sentence-case label), `qk-truncate`, `qk-nowrap`, `qk-hero-title` (landing pages only).

## Components

### 1. App shell

```html
<header class="qk-topbar">
  <div class="qk-topbar__title">Fundraise tracker</div>
  <nav class="qk-topbar__nav"><a href="#" aria-current="page">Pipeline</a><a href="#">Investors</a></nav>
  <div class="qk-topbar__end"><button class="qk-btn qk-btn--primary qk-btn--sm">Add investor</button></div>
</header>
<main class="qk-page">
  <div class="qk-pagehead">
    <div class="qk-pagehead__text">
      <h1>Pipeline</h1>
      <p>40 investors · updated today</p>
    </div>
    <div class="qk-pagehead__actions"><button class="qk-btn">Export</button></div>
  </div>
  <section class="qk-section">
    <div class="qk-section__head">
      <h2>Top customers</h2>
      <span class="qk-small qk-muted">By MRR</span>
    </div>
    …
  </section>
</main>
<footer class="qk-footer">…</footer>
```

### 2. Layout

```html
<div class="qk-stack">…vertical, 16px gaps (qk-stack--sm 8, --lg 32)…</div>
<div class="qk-row">
  …horizontal, wraps (qk-row--between, qk-row--nowrap); <span class="qk-spacer"></span> pushes right…
</div>
<div class="qk-grid" style="--min:280px">…responsive cards, each ≥ --min wide…</div>
<div class="qk-split">
  <div>main</div>
  <aside>320px sidebar, stacks under 900px</aside>
</div>
```

### 3. Button

`<button class="qk-btn">Default</button>` · `qk-btn--primary` · `qk-btn--ghost` · `qk-btn--danger` ·
size `qk-btn--sm` · `qk-btn--block` (full width) · `qk-btn--icon` (square, put an inline svg or 1 char inside, add `aria-label`).

### 4. Form

```html
<form class="qk-form">
  <div class="qk-form__row">
    <div class="qk-field"><label for="n">Name</label><input id="n" class="qk-input" required /></div>
    <div class="qk-field">
      <label for="r">Role</label>
      <select id="r" class="qk-select">
        <option>Founder</option>
      </select>
    </div>
  </div>
  <div class="qk-field">
    <label for="t">Topic</label><textarea id="t" class="qk-textarea"></textarea>
    <div class="qk-field__hint">One or two sentences.</div>
  </div>
  <label class="qk-check"><input type="checkbox" /> Send me a reminder</label>
  <div class="qk-form__actions">
    <button type="button" class="qk-btn">Cancel</button><button class="qk-btn qk-btn--primary">Book slot</button>
  </div>
</form>
```

Error: add `aria-invalid="true"` to the input and a `<div class="qk-field__error">`.

### 5. Badge and chip

Status (read-only): `<span class="qk-badge qk-badge--success qk-badge--dot">Operational</span>` —
tones `--accent --success --warning --danger --info --outline`.
Filter toggle: `<button class="qk-chip" data-qk-toggle aria-pressed="false" data-value="seed">Seed <span class="qk-chip__count">12</span></button>`.
Wrap a group in `<div class="qk-toolbar__chips" data-qk-single>` for pick-one. Listen for `qk:change`.

### 6. Card

A card is a vertical stack: its direct children get even 12px gaps and `qk-card__foot` sits at
the bottom, so cards in a row line up. Put content directly inside; don't add margins.

```html
<article class="qk-card">
  <div class="qk-card__head">
    <div>
      <div class="qk-card__title">Acme Ventures</div>
      <div class="qk-card__meta">Partner · Demo User</div>
    </div>
    <span class="qk-badge">Term sheet</span>
  </div>
  <dl class="qk-kv">
    <dt>Check</dt>
    <dd class="qk-num">$500k</dd>
    <dt>Next step</dt>
    <dd>Send data room</dd>
  </dl>
  <div class="qk-card__foot"><button class="qk-btn qk-btn--sm">Log touch</button></div>
</article>
```

### 7. Stats and progress

```html
<div class="qk-stats">
  <div class="qk-stat">
    <div class="qk-stat__label">MRR</div>
    <div class="qk-stat__value">$85.2k</div>
    <div class="qk-stat__delta qk-stat__delta--up">+6.1% WoW</div>
  </div>
</div>
<div class="qk-progress"><span style="width:62%"></span></div>
```

Keep stat values short ($85.2k, not $85,213.47).

### 8. Toolbar / filters

```html
<div class="qk-toolbar">
  <div class="qk-toolbar__search">
    <input class="qk-input" type="search" placeholder="Search companies" aria-label="Search" />
  </div>
  <select class="qk-select" aria-label="Status">
    <option>All statuses</option>
  </select>
  <div class="qk-toolbar__end"><span class="qk-small qk-muted">48 results</span></div>
</div>
```

### 9. Table

```html
<div class="qk-table-wrap">
  <table class="qk-table qk-table--clickable qk-table--stack">
    <thead>
      <tr>
        <th data-sort="text">Company</th>
        <th>One-liner</th>
        <th data-sort="number" class="qk-num">Revenue</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><span class="qk-cell-main">Acme</span><span class="qk-cell-sub">San Francisco</span></td>
        <td data-label="One-liner"><div class="qk-cell-text">Long text clamps to two lines…</div></td>
        <td data-label="Revenue" class="qk-num" data-value="12000">$12k</td>
        <td data-label="Status"><span class="qk-badge qk-badge--info">Reviewing</span></td>
      </tr>
    </tbody>
  </table>
  <div class="qk-table-foot"><span>Showing 50</span></div>
</div>
```

`th[data-sort]` (`text|number|date`) sorts automatically; put the raw value in `data-value` when the
display text is formatted. Selected row: `tr.is-selected`.

### 10. List

```html
<ul class="qk-list">
  <li class="qk-list__item qk-list__item--clickable">
    <span class="qk-avatar">JD</span>
    <div class="qk-list__body">
      <div class="qk-list__title">Demo User</div>
      <div class="qk-list__meta">Backend · Referral</div>
    </div>
    <div class="qk-list__end"><span class="qk-badge">3d</span></div>
  </li>
</ul>
```

### 11. Tabs and segmented control

```html
<div class="qk-tabs" role="tablist">
  <button class="qk-tab" role="tab" aria-selected="true" aria-controls="p1">Overview</button>
  <button class="qk-tab" role="tab" aria-selected="false" aria-controls="p2">Incidents</button>
</div>
<div id="p1">…</div>
<div id="p2" hidden>…</div>

<div class="qk-segmented">
  <button aria-pressed="true" data-value="week">Week</button
  ><button aria-pressed="false" data-value="month">Month</button>
</div>
```

Tabs switch panels automatically; segmented fires `qk:change` with `detail.value`.

### 12. Board (kanban)

```html
<div class="qk-board" id="board">
  <section class="qk-board__col" data-stage="screen">
    <div class="qk-board__head"><span class="qk-board__title">Screen</span><span class="qk-badge">3</span></div>
    <div class="qk-stack qk-stack--sm" data-qk-items>
      <article class="qk-board__item" draggable="true" data-id="c1">
        <strong>Demo User</strong>
        <div class="qk-row">
          <span class="qk-badge qk-badge--outline">Referral</span><span class="qk-xs qk-muted">4 days</span>
        </div>
      </article>
    </div>
  </section>
</div>
<script>
  addEventListener("DOMContentLoaded", () =>
    QK.board(document.getElementById("board"), (item, col) => {
      /* update state */
    }),
  );
</script>
```

Use with `<body class="qk-full">`. Columns scroll sideways on phones (that's expected for boards).

### 13. Alert

`<div class="qk-alert qk-alert--warning"><div><div class="qk-alert__title">Degraded performance</div>Webhooks delayed ~5 min.</div></div>`
Inline in the page flow. Never sticky.

### 14. Empty state

`<div class="qk-empty"><div class="qk-empty__title">No candidates yet</div><p>Add your first candidate to start.</p><button class="qk-btn qk-btn--primary">Add candidate</button></div>`
Show it whenever a filter or list returns nothing.

### 15. Modal and drawer

```html
<button class="qk-btn" data-qk-open="add">Add</button>
<dialog class="qk-modal" id="add">
  <div class="qk-dialog__inner">
    <div class="qk-dialog__head">
      <h2>Add candidate</h2>
      <button class="qk-btn qk-btn--ghost qk-btn--icon qk-btn--sm" data-qk-close aria-label="Close">✕</button>
    </div>
    <div class="qk-dialog__body">…form fields…</div>
    <div class="qk-dialog__foot">
      <button class="qk-btn" data-qk-close>Cancel</button><button class="qk-btn qk-btn--primary">Save</button>
    </div>
  </div>
</dialog>
```

From JS: `QK.open('add')`, `QK.close('add')`. On phones the modal becomes a bottom sheet and the drawer goes full-screen.

### 16. Toast

`QK.toast('Slot booked')` — confirmation after an action.

### 17. Bars and charts

Uptime / distribution: `<div class="qk-bars"><span></span><span class="is-warn"></span><span class="is-bad"></span><span class="is-none"></span></div>` (heights via `style="height:40%"` for bar charts).
Your own chart: wrap the `<svg viewBox="…" preserveAspectRatio="none">` or `<canvas>` in `<div class="qk-chart">` (240px tall, override height with a token-based inline style if needed). Draw it in kit colors.

## Theming

An organization's `*-design` skill themes the kit by overriding token values only, in a
block after `qm-kit.css`. It never overrides component classes.

```css
:root {
  --qk-accent: #e8590c;
  --qk-accent-hover: #c94d0a;
  --qk-accent-ink: #b8460a;
  --qk-accent-soft: #fdf0e8;
  --qk-font: "Inter", system-ui, sans-serif;
}
```

Themeable tokens: the accent set, `--qk-font`, `--qk-mono`, the radii, and the neutrals
(`--qk-ink`, `--qk-ink-2`, `--qk-muted`, `--qk-faint`, `--qk-surface`, `--qk-surface-2`,
`--qk-surface-3`, `--qk-border`, `--qk-border-strong`). Override the `[data-theme="dark"]`
values too if the org supports dark mode. With no house style, use the defaults.

## Page recipes

- **Dashboard:** topbar → pagehead → `qk-stats` → `qk-split` (chart card + side card) → `qk-section` with table.
- **Admin table:** `body.qk-wide` → topbar → pagehead → `qk-stats` (optional) → `qk-toolbar` → `qk-table-wrap` with `qk-table--stack` → row click opens `qk-drawer`.
- **Tracker / pipeline:** `body.qk-full` → topbar → pagehead + `qk-stats` + progress → `qk-board`.
- **Booking / form:** `body.qk-narrow` → topbar → `qk-grid` of day cards with `qk-chip` slots → `qk-form` → toast + confirmation card.
- **Landing / event page:** default width; topbar with section links + one primary button; hero with `qk-hero-title`, key facts in `qk-stats`; `qk-grid` cards for agenda and speakers; `qk-split` with RSVP `qk-form` in a card; FAQ as `<details>` inside a `qk-list`.
- **Status page:** `body.qk-narrow` → overall status as a `qk-alert` (big, first) → `qk-list` of components, each with `qk-badge` + `qk-bars` → incidents as `qk-card`s.
- **Mobile-first tool (expenses, check-ins):** `body.qk-narrow`, `qk-stats`, `qk-list` rows, primary action in the topbar (not a floating button).
