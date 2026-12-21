---
name: qm-kit
description: Styling, starter and layout rules for any app with a UI (shadcn/ui on Tailwind, built in the sandbox).
---

# qm-kit — shadcn/ui on Tailwind

Build every app's UI from **shadcn/ui** components written as **Tailwind** classes, with
**Lucide** icons and **Chart.js** charts. A build step in the sandbox compiles the app's
stylesheet and copies the icons, charts and fonts into the app, so the published app is
plain static files and loads nothing from a CDN. Never load Tailwind, fonts or icon sets
from a CDN.

**Existing apps keep their look.** When changing an app that already has its own styling
(custom CSS, another framework, a house style), work within it and don't migrate it to
qm-kit unless the person asks. qm-kit is for new apps.

## Start from the starter and build

```bash
cp -r <skill dir>/starter app
node <skill dir>/kit/build.mjs app
mkdir -p data && DATA_DIR=$PWD/data PORT=8080 node app/server.js
```

`build.mjs` writes `app/public/kit/` (`app.css`, `lucide.js`, `chart.js`, `files/` fonts). It
installs its tools once per sandbox under `~/.cache/qm-kit`, never inside the app.

**Run the build again after every change to the app's HTML or JS, and before every
publish.** `app.css` holds only the classes the source uses at build time.

The starter is a Node server (no dependencies; Node 22.13+ for `node:sqlite`) with SQLite
at `$DATA_DIR/app.db` and a page with a header, an empty state, a table and an add dialog.
Rename it and replace the items model with the app's own.

## Load it

The starter's `<head>` already has these. Paths are relative to the page; from a page in a
subfolder, prefix `../` per level.

```html
<link rel="stylesheet" href="kit/app.css" />
<script src="kit/lucide.js" defer></script>
<script src="kit/chart.js" defer></script>
```

- `app.css` is Tailwind with shadcn/ui's tokens, compiled from every class name in the
  app's source. **Write class names as whole literal strings** (`"bg-success/10
text-success"`, never `"bg-" + tone`); a class that never appears whole in the source is
  not in the stylesheet.
- Drop `chart.js` when the app has no chart.

## Pick the kind of app first

- **Work tool** (dashboards, tables, trackers, pipelines, admin and review screens): quiet
  and dense. `text-sm` body, `h-9` controls, hairline borders, `max-w-6xl` page
  (`max-w-screen-2xl` for wide tables, full width for boards). One compact page header,
  never a second title block. Metrics go in a **stat strip**, not a row of cards. On a
  phone the main content (chart, table, board) starts on the first screen.
- **Personal or phone-first app** (expenses, habits, budgets, bookings, workouts, personal
  logs): `text-base` body, 44px tap targets. One `max-w-md` column on phones; from `lg:`
  use the width with two columns (the main list beside the summary), never a phone
  column stretched or stranded on a desktop.
  1. Open on what the person does most (the expense list for an expense app, today's
     habits for a habit tracker). One big number may sit above it (`text-4xl
font-semibold tabular-nums`, a label, one short line); nothing else in that block.
  2. Everything the request names is visible on load, in the order the person needs it.
     Lists grouped by day or category with subtotals; rows with a Lucide icon in a
     `size-10 rounded-full bg-muted` circle, title, meta and amount.
  3. When a row has its own action (booking a class, checking off a habit), it is a
     visible button on the row. Rows without one get no button.
  4. One main action that isn't on the rows ("Add expense") goes in a bottom bar:
     `fixed inset-x-0 bottom-0 border-t bg-background/95 p-4 backdrop-blur` with a
     full-width button, and `pb-24` on the page so it never covers a row. Never a floating
     round button.
  5. Add and edit in a bottom sheet on phones, a dialog on wider screens.
- **Named brand or product look** ("like Linear"): override the tokens in a `<style>` after
  `app.css` (`:root { --primary: …; --radius: … }`) and add `class="dark"` on `<html>`
  for a dark look. Keep every rule below.

## Components (shadcn/ui recipes)

Use these exact class strings. Variants replace the variant part only.

**Button** `inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-all disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50`

- default `bg-primary text-primary-foreground shadow-xs hover:bg-primary/90`
- outline `border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground`
- secondary `bg-secondary text-secondary-foreground shadow-xs hover:bg-secondary/80`
- ghost `hover:bg-accent hover:text-accent-foreground` · link `text-primary underline-offset-4 hover:underline`
- destructive `bg-destructive text-primary-foreground shadow-xs hover:bg-destructive/90`
- sizes: `h-9 px-4 py-2` · sm `h-8 gap-1.5 px-3` · lg `h-10 px-6` · icon `size-9`

**Card** `flex flex-col gap-6 rounded-xl border bg-card py-6 text-card-foreground shadow-sm` ·
header `flex flex-col gap-1.5 px-6` · title `leading-none font-semibold` · description
`text-sm text-muted-foreground` · content `px-6` · footer `flex items-center px-6`

**Input** `flex h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm`
(same for `<select>`; `<textarea>` adds `min-h-16 py-2`) · **Label** `text-sm font-medium leading-none`

**Badge** `inline-flex w-fit shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium [&>svg]:size-3`

- default `border-transparent bg-primary text-primary-foreground` · secondary `border-transparent bg-secondary text-secondary-foreground` · outline `text-foreground`
- status: `border-transparent bg-success/10 text-success` · `border-transparent bg-warning/10 text-warning` · `border-transparent bg-destructive/10 text-destructive`

**Table** wrapper `relative w-full overflow-x-auto` · table `w-full caption-bottom text-sm` ·
thead `[&_tr]:border-b` · row `border-b transition-colors hover:bg-muted/50` · head
`h-10 px-2 text-left align-middle font-medium whitespace-nowrap text-muted-foreground` ·
cell `p-2 align-middle` · numbers `text-right tabular-nums` · inside a card, `px-4` on head
and `p-4` on cells so the text lines up with the card's edge

**Tabs / segmented** list `inline-flex h-9 w-fit items-center rounded-lg bg-muted p-[3px] text-muted-foreground` ·
trigger `inline-flex h-full flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-sm font-medium` ·
selected trigger adds `bg-background text-foreground shadow-sm`

**Dialog** native `<dialog>` with `showModal()`: `m-auto w-full max-w-lg rounded-lg border bg-background p-6 shadow-lg backdrop:bg-black/50` · title `text-lg font-semibold leading-none` · description `text-sm text-muted-foreground` ·
footer `flex flex-col-reverse gap-2 sm:flex-row sm:justify-end`.
**Bottom sheet** on phones: the same `<dialog>` with `mt-auto mb-0 w-full max-w-none rounded-t-xl rounded-b-none sm:m-auto sm:max-w-lg sm:rounded-lg`.

**Stat strip** one container `grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border lg:grid-cols-5`
(`lg:grid-cols-` the number of metrics) with cells `flex flex-col gap-1 bg-card p-4`: label
`text-xs text-muted-foreground` (full words, never truncated), value `text-xl font-semibold
tabular-nums`, change `text-xs` in `text-success` or `text-destructive`. With an odd count the
last cell spans the phone row (`col-span-2 lg:col-span-1`).

**Progress** `relative h-2 w-full overflow-hidden rounded-full bg-primary/20` with an indicator `h-full bg-primary` and an inline `style="width: 40%"`.
**Separator** `h-px w-full shrink-0 bg-border` · **Skeleton** `animate-pulse rounded-md bg-accent`
**Alert** `relative grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-lg border px-4 py-3 text-sm has-[>svg]:grid-cols-[1rem_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5` (destructive adds `text-destructive bg-card`)
**Avatar** `relative flex size-8 shrink-0 overflow-hidden rounded-full` with fallback `flex size-full items-center justify-center rounded-full bg-muted text-xs`
**Checkbox** `size-4 shrink-0 rounded-[4px] border shadow-xs accent-primary` · **Switch** a `role="switch"` button: track `inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent shadow-xs` (`bg-primary` on, `bg-input` off), thumb `block size-4 rounded-full bg-background shadow-sm` moved with `translate-x-4`.
**Toast** `fixed right-4 bottom-4 z-50 rounded-lg border bg-background p-4 text-sm shadow-lg`
**Empty state** a card with a Lucide icon in `flex size-10 items-center justify-center rounded-lg bg-muted`, a title, one line of `text-muted-foreground`, and the add button.
**Page header** `flex flex-wrap items-end justify-between gap-4` with an `h1` (`text-2xl font-semibold tracking-tight`) and its actions.
**Top bar** `sticky top-0 z-40 flex h-14 items-center gap-4 border-b bg-background/95 px-4 backdrop-blur`.

## Icons and charts

Icons: `<i data-lucide="plus"></i>` anywhere, then `lucide.createIcons()` once the page and
any re-render are done (scripts are `defer`, so call it from a `DOMContentLoaded` handler
or after rendering). Use Lucide's names: `plus`, `search`, `check`, `x`, `chevron-right`,
`calendar`, `utensils`, `car`, `house`, `dumbbell`, `wallet`, `shopping-cart` …
Size with `size-4` or `size-5`. No emoji or letter icons.

Charts: Chart.js on a `<canvas>` inside a box with a fixed height (`relative h-64`), with
`maintainAspectRatio: false`. Colors come from the tokens:
`getComputedStyle(document.documentElement).getPropertyValue("--chart-1")` (`--chart-1` to
`--chart-5`, `--primary`, `--muted-foreground` for ticks, `--border` for grid lines).

## The rules

The person's words win; if they ask for something these rules forbid, do it.

1. **Nothing wraps, clips, overlaps or runs off the screen** at 390, 768 and 1440px. No
   label wraps inside a button, badge or tab.
2. **Wide data never leaves the screen.** Tables with more than 3 columns become stacked
   cards on phones (`hidden md:table` for the table, a `md:hidden` card list), never a
   sideways scroll. Long cell text clamps at 2 lines (`line-clamp-2`).
3. **One sticky or fixed element**: the top bar, or the bottom action bar in a phone-first
   app (then the top bar scrolls away). Never make filters, panels, banners or table
   headers sticky.
4. **One primary (default) button per view.** Everything else outline, secondary or ghost.
5. **No touching boxes.** Two blocks that each have a border or fill never touch or sit
   closer than 8px (`gap-4` or more between cards). Rows that belong together go in one
   container with `divide-y`.
6. **Short words.** Labels of 1–3 words, one line per explanation, no repeated caveats. No
   logo top left; the app's name as text.
7. **Hierarchy from the type scale.** One `h1`, an `h2` per section; the state the person
   most needs at the top.
8. **Show the requested content on load.** Tabs only for genuinely separate views.
9. **Tap targets at least 40px** on phones.
10. **Tokens only.** Colors from the theme (`bg-primary`, `text-muted-foreground`,
    `bg-success/10` …), never raw hex or Tailwind palette colors like `bg-blue-500`; no
    second font. Color-code categories with the chart tokens (`bg-chart-1/15
text-chart-1` for an icon circle, `bg-chart-1` for its bar), the same color per
    category everywhere.
11. **Forbidden:** colored side stripes on cards or alerts, gradients, emoji icons, glows,
    heavy shadows, uppercase eyebrow labels, dashed empty states.

Before publishing, open the app from its local server at 390px wide (it serves the same built
files as the published app): nothing wider than the screen, no wrapped labels in controls,
nothing on top of anything else.
