import { html, nothing } from "lit";
import { settingsSection } from "../settings-layout.ts";
import { page, draw as redraw } from "./settings.ts";
import { errChain } from "../../../chassis/src/errors.ts";
const RULES_NOTE =
  "Classifiers that run at turn hooks. A rule asks its decision model a question, picks an option, and applies that option's action. Observe rules only log their verdicts.";
const NEW_PROVIDER = { id: "", protocol: "chat-completions", baseUrl: "", credential: "", editing: false };
const state = {
  scope: "",
  data: null as any,
  provider: { ...NEW_PROVIDER },
  rule: null as any,
  saving: false,
  message: "",
  providerStatus: false,
  providerOpen: false,
};
export function loadDecisions(data: any, scope: string) {
  state.scope = scope;
  state.data = scope.startsWith("org:") ? data.decisions || null : null;
  state.rule = null;
  redraw();
}
const hookActions = (hook: string) => state.data.hooks.find((h: any) => h.id === hook)?.actions || [];
const option = (key: string, o: any, hook: string) => ({
  key,
  description: o.description || "",
  action: o.action || hookActions(hook)[0],
  message: o.message || "",
  modelId: o.runtime?.modelId || "",
  effortLevel: o.runtime?.effortLevel || "",
  fastMode: !!o.runtime?.fastMode,
  persona: o.persona || "",
});
function ruleForm(r: any) {
  const hook = r?.hook || state.data.hooks[0]?.id || "";
  return {
    editing: !!r,
    id: r?.id || "",
    hook,
    question: r?.question || "",
    provider: r?.model.provider || state.data.providers[0]?.id || "",
    model: r?.model.model || "",
    mode: r?.mode || "observe",
    onError: r?.onError || "a",
    options: Object.entries(r?.options || { a: {}, b: {} }).map(([k, o]) => option(k, o, hook)),
  };
}
function openRule(r: any) {
  state.rule = ruleForm(r);
  redraw();
  document.querySelector("#decision-rules .decision-rule")?.scrollIntoView({ block: "nearest" });
}
function ruleBody(d: any) {
  return {
    id: d.id,
    hook: d.hook,
    question: d.question,
    model: { provider: d.provider, model: d.model },
    mode: d.mode,
    onError: d.onError,
    options: Object.fromEntries(
      d.options.map((o: any) => [
        o.key,
        {
          description: o.description,
          action: o.action,
          ...(o.message ? { message: o.message } : {}),
          ...(o.action === "use_runtime"
            ? {
                runtime: {
                  modelId: o.modelId,
                  ...(o.effortLevel ? { effortLevel: o.effortLevel } : {}),
                  fastMode: o.fastMode,
                },
              }
            : {}),
          ...(o.action === "use_persona" ? { persona: o.persona } : {}),
        },
      ]),
    ),
  };
}
async function send(body: any, done: () => void) {
  state.providerStatus = !!body.provider;
  state.saving = true;
  state.message = "Saving…";
  redraw();
  try {
    const result = await page.api("PUT", "/api/scopes/" + encodeURIComponent(state.scope) + "/decisions", body);
    if (result.ok) done();
    state.message = result.ok ? "Saved." : result.data?.message || "Save failed.";
  } catch (error) {
    state.message = `Could not save: ${errChain(error)}`;
  } finally {
    state.saving = false;
    redraw();
  }
}
const upsert = (list: any[], item: any) =>
  [...list.filter((x) => x.id !== item.id), item].sort((a, b) => (a.id < b.id ? -1 : 1));
function saveProvider() {
  const p = state.provider;
  const provider = {
    id: p.id,
    protocol: p.protocol,
    ...(p.baseUrl ? { baseUrl: p.baseUrl, credential: p.credential } : {}),
  };
  void send({ provider }, () => {
    state.data.providers = upsert(state.data.providers, provider);
    state.provider = { ...NEW_PROVIDER };
    state.providerOpen = false;
  });
}
function closeProvider() {
  state.provider = { ...NEW_PROVIDER };
  state.providerOpen = false;
  redraw();
}
function saveRule() {
  const rule = ruleBody(state.rule);
  void send({ rule }, () => {
    state.data.rules = upsert(state.data.rules, rule);
    state.rule = null;
  });
}
function remove(kind: "Provider" | "Rule", id: string) {
  if (!confirm(`Remove decision ${kind.toLowerCase()} ${id}?`)) return;
  const key = kind === "Provider" ? "providers" : "rules";
  void send({ [`remove${kind}`]: id }, () => (state.data[key] = state.data[key].filter((x: any) => x.id !== id)));
}
const field = (
  label: string,
  value: string,
  set: (v: string) => void,
  hint = "",
  locked = false,
  suggestions: readonly string[] = [],
) =>
  html`<label
    >${label}<input
      list=${suggestions.length ? `decision-${label.replace(/\s/g, "-")}` : ""}
      ?disabled=${locked}
      .value=${value}
      placeholder=${hint}
      @input=${(e: Event) => set((e.target as HTMLInputElement).value)}
    />${
      suggestions.length
        ? html`<datalist id=${`decision-${label.replace(/\s/g, "-")}`}>
            ${[...new Set(suggestions)].map((v) => html`<option value=${v}></option>`)}
          </datalist>`
        : ""
    }</label
  >`;
const select = (label: string, value: string, values: readonly string[], set: (v: string) => void) =>
  html`<label
    >${label}<select @change=${(e: Event) => (set((e.target as HTMLSelectElement).value), redraw())}>
      ${values.map((v) => html`<option value=${v} .selected=${v === value}>${v}</option>`)}
    </select></label
  >`;
const itemRow = (title: string, note: string, onEdit: () => void, onRemove: () => void) =>
  html`<div class="settings-row">
    <div class="settings-row-copy">
      <div class="settings-row-title">${title}</div>
      <div class="settings-row-note">${note}</div>
    </div>
    <span class="decision-actions"
      ><button class="btn" ?disabled=${state.saving} @click=${onEdit}>Edit</button
      ><button class="btn danger" ?disabled=${state.saving} @click=${onRemove}>Remove</button></span
    >
  </div>`;
const emptyRow = (text: string) => html`<div class="settings-row"><span class="hint">${text}</span></div>`;
const status = (shown: boolean) =>
  shown && state.message ? html`<span class="status" role="status">${state.message}</span>` : null;
function optionFields(d: any, o: any, i: number) {
  return html`<fieldset class="decision-option">
    ${field("Option", o.key, (v) => ((o.key = v), redraw()))}
    ${field("Description", o.description, (v) => (o.description = v))}
    ${field("Message", o.message, (v) => (o.message = v), "optional")}
    ${select("Action", o.action, hookActions(d.hook), (v) => (o.action = v))}
    ${
      o.action === "use_runtime"
        ? html`${select("Model", o.modelId, ["", ...state.data.models], (v) => (o.modelId = v))}
            ${field("Effort", o.effortLevel, (v) => (o.effortLevel = v), "optional")}
            <label class="setting-toggle"
              ><input
                type="checkbox"
                .checked=${o.fastMode}
                @change=${(e: Event) => (o.fastMode = (e.target as HTMLInputElement).checked)}
              />Fast mode</label
            >`
        : ""
    }
    ${o.action === "use_persona" ? field("Bot id", o.persona, (v) => (o.persona = v)) : ""}
    <button class="btn danger" @click=${() => (d.options.splice(i, 1), redraw())}>Remove option</button>
  </fieldset>`;
}
function ruleEditor() {
  const d = state.rule;
  const set = (key: string) => (v: string) => (d[key] = v);
  return html`<div class="decision-form decision-rule">
    ${field("Rule id", d.id, set("id"), "e.g. hard-tasks", d.editing)}
    ${select(
      "Hook",
      d.hook,
      state.data.hooks.map((h: any) => h.id),
      set("hook"),
    )}
    <label class="decision-question"
      >Question<textarea
        .value=${d.question}
        @input=${(e: Event) => (d.question = (e.target as HTMLTextAreaElement).value)}
      ></textarea>
    </label>
    ${select(
      "Decision provider",
      d.provider,
      state.data.providers.map((p: any) => p.id),
      set("provider"),
    )}
    ${field(
      "Decision model",
      d.model,
      set("model"),
      "model served by the provider",
      false,
      state.data.rules.filter((r: any) => r.model.provider === d.provider).map((r: any) => r.model.model),
    )}
    ${select("Mode", d.mode, state.data.modes, set("mode"))}
    ${select("On error", d.onError, ["", ...d.options.map((o: any) => o.key)], set("onError"))}
    ${d.options.map((o: any, i: number) => optionFields(d, o, i))}
    <div>
      <button class="btn" @click=${() => (d.options.push(option("", {}, d.hook)), redraw())}>+ Option</button>
      <button class="btn primary" ?disabled=${state.saving} @click=${saveRule}>Save rule</button>
      <button class="btn" @click=${() => ((state.rule = null), redraw())}>Cancel</button>
    </div>
  </div>`;
}
function providerForm(data: any) {
  const p = state.provider;
  return html`<div class="settings-row">
    <div class="decision-form">
      ${field("Provider id", p.id, (v) => (p.id = v), "", p.editing)}
      ${select("Protocol", p.protocol, data.protocols, (v) => (p.protocol = v))}
      ${field("Base URL", p.baseUrl, (v) => (p.baseUrl = v), "blank uses the model gateway")}
      ${field(
        "Credential",
        p.credential,
        (v) => (p.credential = v),
        "org service credential",
        false,
        data.credentials || [],
      )}
      <button class="btn" ?disabled=${state.saving || !p.id} @click=${saveProvider}>Save provider</button>
      <button class="btn" @click=${closeProvider}>Cancel</button>
    </div>
  </div>`;
}
export function decisionProvidersSection() {
  const data = state.data;
  if (!data) return nothing;
  return settingsSection(
    "Decision providers",
    html`${
      data.providers.length
        ? data.providers.map((x: any) =>
            itemRow(
              x.id,
              `${x.protocol}${x.baseUrl ? ` · ${x.baseUrl} · ${x.credential}` : " · model gateway"}`,
              () => ((state.provider = { ...NEW_PROVIDER, ...x, editing: true }), redraw()),
              () => remove("Provider", x.id),
            ),
          )
        : emptyRow("No decision providers yet.")
    }${state.providerOpen || state.provider.editing ? providerForm(data) : nothing}`,
    {
      id: "decision-providers",
      note: status(state.providerStatus) ?? "The models that answer decision rules. Changes apply at once.",
      action: html`<button
        type="button"
        class="btn"
        ?disabled=${state.saving || state.providerOpen || state.provider.editing}
        @click=${() => ((state.providerOpen = true), redraw())}
      >
        + Add provider
      </button>`,
    },
  );
}
export function rulesSection() {
  const data = state.data;
  if (!data) return nothing;
  return settingsSection(
    "Decision rules",
    html`${
      data.rules.length
        ? data.rules.map((r: any) =>
            itemRow(
              r.id,
              `${r.hook} · ${r.mode}`,
              () => openRule(r),
              () => remove("Rule", r.id),
            ),
          )
        : emptyRow("No decision rules yet.")
    }${state.rule ? html`<div class="settings-row">${ruleEditor()}</div>` : nothing}`,
    {
      id: "decision-rules",
      note: status(!state.providerStatus) ?? RULES_NOTE,
      action: html`<button
        type="button"
        class="btn"
        ?disabled=${state.saving || !!state.rule || !data.providers.length}
        @click=${() => openRule(null)}
      >
        + Add rule
      </button>`,
    },
  );
}
