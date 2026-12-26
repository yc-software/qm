import { createHash } from "node:crypto";
import { escapeHtml } from "../../plugins/chassis/src/http.ts";
import { graded, type Run } from "./run.ts";

type Sample = Run["samples"][number];
type Event = Sample["events"][number];

class Fragment {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
}

function html(parts: TemplateStringsArray, ...values: (string | number | Fragment | Fragment[])[]): Fragment {
  let result = parts[0] ?? "";
  for (const [index, value] of values.entries()) {
    for (const item of Array.isArray(value) ? value : [value]) {
      result += item instanceof Fragment ? item.value : escapeHtml(String(item));
    }
    result += parts[index + 1];
  }
  return new Fragment(result);
}

const style = `
:root { --app-font:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; --chat-font-size:15px; --radius-sm:8px; --radius-md:10px; --line:#e5e5e5; --soft:#f6f6f6; --muted:#626262; --accent:#4f46e5; --good:#1a7f37; --bad:#ad332b }
* { box-sizing:border-box; min-width:0 }
body { max-width:1200px; padding:36px 24px; margin:auto; font:var(--chat-font-size)/1.5 var(--app-font); color:#1a1a1a; overflow-wrap:anywhere; font-variant-numeric:tabular-nums }
h1,h2,h3 { margin:0; letter-spacing:-.025em; font-weight:600 }
h1 { font-size:28px; margin-bottom:24px }
h2 { font-size:19px }
h3 { font-size:1em }
small,code,output,.legend { color:var(--muted); font-size:calc(var(--chat-font-size) - 2px) }
code,pre { font-family:ui-monospace,Menlo,monospace }
header,.tools,.meta { display:flex; align-items:center; flex-wrap:wrap; gap:8px }
header { justify-content:space-between; color:var(--accent); font-weight:600 }
.stats,.columns { display:grid; grid-auto-flow:column; grid-auto-columns:minmax(0,1fr) }
.stats { border:1px solid var(--line); border-radius:var(--radius-md); margin-bottom:28px }
section,article { padding:18px 22px }
section+section,article+article { border-left:1px solid var(--line) }
.score { font-size:28px; letter-spacing:-.035em; margin-right:10px }
progress { appearance:none; display:block; width:100%; border:0; height:5px; margin:4px 0 14px; background:var(--line); accent-color:var(--good) }
progress::-webkit-progress-bar { background:var(--line) }
progress::-webkit-progress-value { background:var(--good) }
.tools { margin:12px 0 18px }
input,select,button { padding:0 10px; height:38px; border:1px solid var(--line); background:white; color:inherit; font:inherit; border-radius:var(--radius-sm) }
input { flex:1; max-width:340px }
button,select,summary { cursor:pointer }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
output { margin-left:auto }
.row { display:grid; gap:12px; grid-template-columns:1.25fr 1fr 1fr .65fr; align-items:center; padding:14px 12px }
.single .row { grid-template-columns:1.25fr 1fr }
.matrix .stats,.matrix .columns,.matrix .row { grid-auto-flow:row; grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr)) }
.matrix .task { grid-column:1/-1 }
.matrix .legend { display:none }
.legend { background:var(--soft); padding-block:8px; font-weight:500 }
summary { padding:8px 0 }
summary:hover,button:hover,.pair[open]>.row { background:var(--soft) }
summary::-webkit-details-marker { display:none }
.pair { border-bottom:1px solid var(--line) }
.pair[open]>.row { box-shadow:inset 3px 0 var(--accent) }
.task::before { display:inline-block; content:''; width:6px; height:6px; border:solid var(--muted); border-width:0 1.5px 1.5px 0; transform:rotate(-45deg); margin:0 12px 2px 0 }
.pair[open] .task::before { transform:rotate(45deg) }
.pass,.gain { color:var(--good) }
.fail,.error,.timeout,.regression { color:var(--bad) }
.running { color:var(--accent) }
.status { font-weight:600; text-transform:capitalize }
article { background:#fcfcfb }
article h3 { margin:16px 0 4px }
article details { border-top:1px solid var(--line) }
pre { margin:0 0 12px; white-space:pre-wrap; font-size:calc(var(--chat-font-size) - 1px); padding:10px; background:white; border:1px solid var(--line); border-radius:6px }
.event { padding:10px 0 0 16px; position:relative; border-left:1px solid var(--line) }
.event::before { content:''; position:absolute; left:-4px; top:18px; width:7px; height:7px; border-radius:50%; background:var(--muted) }
.event:first-of-type::before { background:var(--accent) }
.event pre { margin:6px 0 0 }
#empty { text-align:center; padding:24px; color:var(--muted) }
@media(max-width:760px) {
  body { padding:20px 14px }
  .stats,.columns { grid-auto-flow:row }
  section,article { padding:12px }
  section+section,article+article { border:0; border-top:1px solid var(--line) }
  .stats { margin-bottom:16px }
  .score { font-size:22px }
  .row,.single .row { grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px 10px }
  .row>:first-child { grid-column:1/-1 }
  .legend>:first-child,.legend>:nth-child(4) { display:none }
  .meta { gap:4px 8px }
  input { flex-basis:100%; max-width:none }
  button,input,select { height:42px }
  summary { padding-block:11px }
}`;

const filters = `
const search = document.querySelector('input');
const filter = document.querySelector('select');
const pairs = [...document.querySelectorAll('.pair')];
function update() {
  const query = search.value.toLowerCase().trim();
  let count = 0;
  for (const pair of pairs) {
    pair.hidden = !pair.querySelector('.task').textContent.toLowerCase().includes(query) ||
      (filter.value !== '' && !pair.dataset.results.split(' ').includes(filter.value));
    if (!pair.hidden) count++;
  }
  document.querySelector('output').textContent = count + ' of ' + pairs.length + ' shown';
  document.querySelector('#empty').hidden = count > 0;
}
search.oninput = filter.onchange = update;
document.querySelector('button').onclick = () => {
  search.value = filter.value = '';
  update();
  search.focus();
};
update();`;

function digest(source: string) {
  return createHash("sha256").update(source).digest("base64");
}

function duration(ms: number) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function dollars(usd: number) {
  return usd > 0 && usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(4)}`;
}

function usage(events: Event[]) {
  const totals = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let priced = false;
  let tokens = false;
  for (const event of events) {
    totals.inputTokens += event.inputTokens ?? 0;
    totals.outputTokens += event.outputTokens ?? 0;
    totals.costUsd += event.costUsd ?? 0;
    priced ||= event.costUsd !== undefined;
    tokens ||= event.inputTokens !== undefined || event.outputTokens !== undefined;
  }
  return [
    tokens
      ? `${totals.inputTokens.toLocaleString("en-US")} in / ${totals.outputTokens.toLocaleString("en-US")} out`
      : "",
    priced ? dollars(totals.costUsd) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function metrics(samples: Sample[], model: string, label: string) {
  const done = samples.filter(graded);
  const errors = samples.filter((s) => s.status === "error").length;
  const passed = done.filter((sample) => sample.status === "pass").length;
  const rate = done.length ? `${Number(((100 * passed) / done.length).toFixed(1))}%` : "—";
  const mean = done.length
    ? duration(Math.round(done.reduce((sum, sample) => sum + sample.durationMs, 0) / done.length))
    : "—";
  return html`<section>
    <small>${label}</small>
    <h2>${model}</h2>
    <strong class="score">${rate}</strong>${passed} / ${done.length} passed
    <small>· ${errors} errors · ${samples.length - done.length - errors} unfinished</small>
    <progress aria-label="Pass rate" value="${passed}" max="${done.length || 1}"></progress>
    <small
      >${mean} avg graded · Reported: ${usage(samples.flatMap((sample) => sample.events)) || "No usage reported"}</small
    >
  </section>`;
}

function inspect(sample: Sample | undefined, model: string) {
  if (!sample) return html`<article>${model} · No sample</article>`;
  const { checks, events } = sample;
  return html`<article>
    <strong>${model}</strong>
    <div class="meta"><small>${usage(events) || "No usage reported"}</small></div>
    ${sample.error ? html`<pre class="error">${sample.error}</pre>` : ""}
    <h3>Checks · ${checks.filter((check) => check.passed).length}/${checks.length}</h3>
    ${checks.map(
      (check) =>
        html`<details>
          <summary>
            <strong class="${check.passed ? "pass" : "fail"}">${check.passed ? "Pass" : "Fail"}</strong> ·
            ${check.label}
          </summary>
          <small>Expected</small>
          <pre>${check.expected}</pre>
          <small>Actual</small>
          <pre>${check.actual}</pre>
        </details>`,
    )}
    <h3>Trajectory · ${events.length}</h3>
    ${events
      .toSorted((a, b) => a.atMs - b.atMs)
      .map(
        (event) =>
          html`<div class="event">
            <div class="meta">
              <code>+${duration(event.atMs)}</code><strong>${event.kind}</strong><small>${usage([event])}</small>
            </div>
            ${event.text ? html`<pre>${event.text}</pre>` : ""} ${event.detail ? html`<pre>${event.detail}</pre>` : ""}
          </div>`,
      )}
  </article>`;
}

function comparison(base?: Sample, candidate?: Sample) {
  if (!base || !candidate || !graded(base) || !graded(candidate)) return "unpaired";
  if ((base.status === "pass") === (candidate.status === "pass")) return "same";
  return base.status === "pass" ? "regression" : "gain";
}

function row(models: string[], group: Sample[]) {
  const first = group[0];
  if (!first) return html``;
  const byModel = new Map(group.map((s) => [s.model, s]));
  const samples = models.map((model) => byModel.get(model));
  const result = models.length === 2 ? comparison(samples[0], samples[1]) : "";
  const statuses = group.map((sample) => sample.status).join(" ");
  return html`<details class="pair" data-results="${statuses} ${result}">
    <summary class="row">
      <span class="task"><strong>${first.task}</strong> <small>#${first.repeat}</small></span>
      ${samples.map((sample) => (sample ? html`<span class="meta">${models.length > 2 ? html`<small>${sample.model}</small>` : ""}<span class="status ${sample.status}">${sample.status}</span><small>${sample.status === "pending" ? "" : duration(sample.durationMs)}</small></span>` : html`<small>Missing</small>`))}
      ${result ? html`<span class="status ${result}">${result}</span>` : ""}
    </summary>
    <div class="columns">${models.map((model, index) => inspect(samples[index], model))}</div>
  </details>`;
}

export function renderReport(run: Run): string {
  const { models, samples } = run;
  const labels = models.length === 2 ? ["Baseline", "Candidate"] : models.map((_, i) => `Model ${i + 1}`);
  const layout = ["", "single", "compare"][models.length] ?? "matrix";
  const byModel = Map.groupBy(samples, (s) => s.model);
  const groups = Map.groupBy(samples, (sample) => JSON.stringify([sample.task, sample.repeat]));
  const choices = models.length === 2 ? ["regression", "gain", "same", "unpaired"] : [];
  const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-${digest(filters)}'; style-src 'sha256-${digest(style)}'`;
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta http-equiv="Content-Security-Policy" content="${policy}" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${run.name} · QM Eval Lab</title>
        ${new Fragment(`<style>${style}</style>`)}
      </head>
      <body class="${layout}">
        <header>QM Eval Lab <code>${run.revision}</code></header>
        <h1>${run.name}</h1>
        <div class="stats">
          ${models.map((model, index) => metrics(byModel.get(model) ?? [], model, labels[index] ?? "Model"))}
        </div>
        <main>
          <h2>Task results</h2>
          <div class="tools">
            <input type="search" placeholder="Search task or #repeat" aria-label="Search tasks" />
            <select aria-label="Filter results">
              <option value="">All results</option>
              ${[...choices, ...new Set(samples.map((sample) => sample.status))].map((key) => html`<option value="${key}">${key.charAt(0).toUpperCase() + key.slice(1)}</option>`)}
            </select>
            <button>Reset</button><output></output>
          </div>
          <div class="legend row">
            <span>Task · repeat</span
            >${labels.map((label) => html`<span>${label}</span>`)}${choices.length ? html`<span>Change</span>` : ""}
          </div>
          ${Array.from(groups.values(), (group) => row(models, group))}
          <p id="empty" hidden>
            ${samples.length ? "No matching results. Try another task or reset the filters." : "No samples recorded."}
          </p>
        </main>
        ${new Fragment(`<script>${filters}</script>`)}
      </body>
    </html>`.value;
}
