---
name: app-kit
description: Starter template and qm- component kit (plain CSS + 2 KB JS) for any published app, dashboard or tool UI. Use it for every app you build, with or without a house style.
---

# App kit

Build app screens from the kit's parts instead of writing component CSS. The kit is
`kit/qm.css` plus `kit/qm.js`: design tokens as CSS custom properties and ten `qm-`
components with the defensive CSS built in. No npm, framework or build step.

## Start from the starter

```bash
cp -r <skill dir>/starter app
cp <skill dir>/kit/qm.css <skill dir>/kit/qm.js app/public/
mkdir -p data && DATA_DIR=$PWD/data PORT=8080 node app/server.js
```

The starter is a Node server (no dependencies; Node 22.13+ for `node:sqlite`) with
SQLite at `$DATA_DIR/app.db`; it refuses to start without `$DATA_DIR`. It serves a page with the top bar, an empty state, a table and
an add dialog. Rename, then replace the items model with the app's own.

Other stacks link the same two files: Express serves them with `express.static`; React
imports `qm.css` once and uses `className="qm-btn"`. `qm.js` uses event delegation, so
it works with rendered DOM; React apps may drive dialogs and tabs from their own state.

## Components

`gallery.html` shows every component and its markup. Read it when you need exact markup.

| Part           | Classes                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Top bar + page | `qm-bar` (`-title`, `-nav`, `-actions`), `qm-page`, `qm-page-head`, `qm-title`, `qm-subtitle`, `qm-heading`, `qm-stack`, `qm-row`, `qm-grid` |
| Button         | `qm-btn` + `-primary` / `-ghost` / `-danger`, `-sm`, `-icon`                                                                                 |
| Chip           | `qm-chip` + `-accent` / `-success` / `-warning` / `-danger`                                                                                  |
| Input, select  | `qm-field`, `qm-label`, `qm-help`, `qm-error`, `qm-input`, `qm-textarea`, `qm-select`; `aria-invalid="true"` for errors                      |
| Table          | `qm-table-wrap` > `qm-table`; cells `qm-num`, `qm-nowrap`, `qm-truncate`                                                                     |
| Card           | `qm-card`, `qm-card-title`, `qm-card-meta`                                                                                                   |
| Empty state    | `qm-empty`, `qm-empty-title`, `qm-empty-text`, one button                                                                                    |
| Dialog         | `<dialog class="qm-dialog">` with `-head`, `-body`, `-foot`; `data-qm-open="<id>"`, `data-qm-close`, or `qm.open(id)`                        |
| Tabs           | `qm-tabs` > `button.qm-tab[aria-controls]`, panels `qm-tab-panel`                                                                            |
| Utilities      | `qm-muted`, `qm-mono`, `qm-ellipsis`, `qm-sr-only`                                                                                           |

## Rules

- Compose screens from `qm-` classes. Don't restyle a component or write a second
  button, chip or card style. Layout glue (a grid template, a width) is fine.
- `qm-bar` is the only sticky element. Filters, banners and table headers scroll.
- Every table goes inside `qm-table-wrap`. Chips, buttons, tabs and nav never wrap.
- Use the type scale (`--qm-text-xs` … `--qm-text-xl`) and spacing tokens
  (`--qm-space-1` … `--qm-space-5`); no other sizes.

## Theming

An organization's `*-design` skill themes the kit by overriding token values only,
in a block after `qm.css`. It never overrides component classes.

```css
:root {
  --qm-accent: #e8590c;
  --qm-font: "Inter", system-ui, sans-serif;
  --qm-radius: 4px;
}
```

Themeable tokens: `--qm-accent`, `--qm-accent-contrast`, `--qm-font`, `--qm-font-mono`,
`--qm-radius-sm`, `--qm-radius`, `--qm-radius-lg`, and the neutrals (`--qm-bg`,
`--qm-surface`, `--qm-subtle`, `--qm-border`, `--qm-border-strong`, `--qm-text`,
`--qm-text-muted`, `--qm-text-faint`). With no house style, use the defaults.

## Check

Render the app at 1440, 1024 and 390 px wide before publishing. Nothing should wrap,
clip, overlap or scroll sideways except inside `qm-table-wrap`.

Naming and the dialog/tabs patterns follow MIT-licensed OpenAI Apps SDK UI and Radix
conventions; the CSS is original.
