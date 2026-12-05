import { html, nothing, type TemplateResult } from "lit";
import { ChevronRight } from "lucide";
import { api, isSharedScopeId } from "./core-bridge";
import { icon } from "./icons";
import { errMessage } from "../../chassis/src/errors";
import { fieldSelect } from "./ui";
import { reportHandledError } from "./browser-errors";

interface BotView {
  id: string;
  name?: string;
  on: boolean;
}
interface PolicyWire {
  policy: {
    orders: string;
    bots: Record<string, { name?: string }>;
    otherBots?: Array<{ id: string; name?: string }>;
    ambientEnabled?: boolean | null;
    updatedAt: number;
  };
}

const ambientPolicyState = {
  scope: null as string | null,
  loading: false,
  orders: "",
  savedOrders: null as string | null,
  ambientEnabled: null as boolean | null,
  bots: [] as BotView[],
  baseUpdatedAt: 0,
  dirty: false,
  saving: false,
  notice: "",
  noticeKind: "" as "" | "saved" | "error",
  newBotId: "",
};

let loadSeq = 0;
let redraw: () => void = () => {};

export function standingOrders(scopeId: string): string | null | undefined {
  if (!isSharedScopeId(scopeId)) return null;
  if (ambientPolicyState.scope !== scopeId || ambientPolicyState.loading) return undefined;
  return ambientPolicyState.savedOrders;
}

function locked(): boolean {
  return ambientPolicyState.saving || ambientPolicyState.loading;
}

export function editStandingOrders(): void {
  const details = document.querySelector<HTMLDetailsElement>(".ambient-advanced");
  if (details) details.open = true;
  document.querySelector<HTMLTextAreaElement>("#ambient-orders")?.focus();
}

export function resetAmbientPolicy(): void {
  loadSeq += 1;
  ambientPolicyState.scope = null;
  ambientPolicyState.loading = false;
  ambientPolicyState.orders = "";
  ambientPolicyState.savedOrders = null;
  ambientPolicyState.ambientEnabled = null;
  ambientPolicyState.bots = [];
  ambientPolicyState.baseUpdatedAt = 0;
  ambientPolicyState.dirty = false;
  ambientPolicyState.saving = false;
  ambientPolicyState.notice = "";
  ambientPolicyState.noticeKind = "";
  ambientPolicyState.newBotId = "";
}

export async function loadAmbientPolicy(scopeId: string, onChange: () => void): Promise<void> {
  redraw = onChange;
  if (!isSharedScopeId(scopeId) || ambientPolicyState.scope === scopeId) return;
  resetAmbientPolicy();
  const seq = ++loadSeq;
  ambientPolicyState.scope = scopeId;
  ambientPolicyState.loading = true;
  try {
    const r = await api<PolicyWire>(`/api/contexts/${encodeURIComponent(scopeId)}/ambient-policy`);
    if (seq !== loadSeq) return;
    applyPolicy(r);
  } catch (e) {
    if (seq !== loadSeq) return;
    ambientPolicyState.notice = errMessage(e, "Couldn't load this scope's standing orders.");
    ambientPolicyState.noticeKind = "error";
  } finally {
    if (seq === loadSeq) {
      ambientPolicyState.loading = false;
      redraw();
    }
  }
}

function applyPolicy({ policy }: PolicyWire): void {
  ambientPolicyState.orders = policy.orders;
  ambientPolicyState.savedOrders = policy.orders.trim();
  ambientPolicyState.ambientEnabled = policy.ambientEnabled ?? null;
  ambientPolicyState.bots = [
    ...Object.entries(policy.bots).map(([id, b]) => ({ id, ...(b.name ? { name: b.name } : {}), on: true })),
    ...(policy.otherBots ?? []).map((b) => ({ id: b.id, ...(b.name ? { name: b.name } : {}), on: false })),
  ];
  ambientPolicyState.baseUpdatedAt = policy.updatedAt;
}

function markDirty(): void {
  ambientPolicyState.dirty = true;
  ambientPolicyState.notice = "";
  ambientPolicyState.noticeKind = "";
  redraw();
}

async function save(): Promise<void> {
  const scope = ambientPolicyState.scope;
  if (!scope || ambientPolicyState.saving) return;
  const bots: Record<string, { name?: string }> = {};
  for (const b of ambientPolicyState.bots) if (b.on) bots[b.id] = b.name ? { name: b.name } : {};
  const seq = loadSeq;
  ambientPolicyState.saving = true;
  redraw();
  try {
    const r = await api<PolicyWire>(`/api/contexts/${encodeURIComponent(scope)}/ambient-policy`, {
      method: "PUT",
      body: JSON.stringify({
        orders: ambientPolicyState.orders,
        bots,
        ambientEnabled: ambientPolicyState.ambientEnabled,
        baseUpdatedAt: ambientPolicyState.baseUpdatedAt,
      }),
    });
    if (seq !== loadSeq) return;
    applyPolicy(r);
    ambientPolicyState.dirty = false;
    ambientPolicyState.notice = "Saved.";
    ambientPolicyState.noticeKind = "saved";
  } catch (e) {
    if (seq !== loadSeq) return reportHandledError("ambient_policy_save", e);
    ambientPolicyState.notice = errMessage(e, "Couldn't save. Try again.");
    ambientPolicyState.noticeKind = "error";
  } finally {
    if (seq === loadSeq) {
      ambientPolicyState.saving = false;
      redraw();
    }
  }
}

function addBot(): void {
  const id = ambientPolicyState.newBotId.trim();
  if (!id) return;
  if (ambientPolicyState.bots.some((b) => b.id === id)) {
    ambientPolicyState.bots = ambientPolicyState.bots.map((b) => (b.id === id ? { ...b, on: true } : b));
  } else {
    ambientPolicyState.bots = [...ambientPolicyState.bots, { id, on: true }];
  }
  ambientPolicyState.newBotId = "";
  markDirty();
}

function ambientValue(enabled: boolean | null): string {
  if (enabled === null) return "default";
  return enabled ? "on" : "off";
}

function botRow(b: BotView, i: number): TemplateResult {
  const label = b.name ?? "Unnamed bot";
  return html`
    <label class="ambient-bot-row">
      <input
        type="checkbox"
        .checked=${b.on}
        ?disabled=${locked()}
        aria-label=${`Let ${label}'s posts wake the agent`}
        @change=${(e: Event) => {
          const on = (e.currentTarget as HTMLInputElement).checked;
          ambientPolicyState.bots = ambientPolicyState.bots.map((x, j) => (j === i ? { ...x, on } : x));
          markDirty();
        }}
      />
      <span class="ambient-bot-name" dir="auto">${label}</span>
      <code class="ambient-bot-id">${b.id}</code>
    </label>
  `;
}

function ordersGroup(): TemplateResult {
  return html`<div class="ambient-group">
    <label class="ambient-field-label" for="ambient-orders">Standing orders</label>
    <textarea
      id="ambient-orders"
      data-focus-key="ambient-orders"
      class="ambient-orders"
      rows="4"
      aria-describedby="ambient-orders-hint"
      placeholder="For example: Flag anything that could delay the launch."
      .value=${ambientPolicyState.orders}
      ?disabled=${locked()}
      @input=${(e: InputEvent) => {
        ambientPolicyState.orders = (e.currentTarget as HTMLTextAreaElement).value;
        markDirty();
      }}
    ></textarea>
    <p class="ambient-policy-hint" id="ambient-orders-hint">
      Plain-language guidance for proactive work. Leave empty to respond only when addressed.
    </p>
  </div>`;
}

function ambientGroup(): TemplateResult {
  return html`<div class="ambient-group">
    <label class="ambient-field-label" for="ambient-enabled">Ambient behavior</label>
    ${fieldSelect({
      id: "ambient-enabled",
      className: "ambient-enabled-select",
      focusKey: "ambient-enabled",
      describedBy: "ambient-enabled-hint",
      disabled: locked(),
      value: ambientValue(ambientPolicyState.ambientEnabled),
      onChange: (v) => {
        ambientPolicyState.ambientEnabled = v === "default" ? null : v === "on";
        markDirty();
      },
      options: [
        html`<option value="default">Default (on when standing orders are set)</option>`,
        html`<option value="on">On</option>`,
        html`<option value="off">Off</option>`,
      ],
    })}
    <p class="ambient-policy-hint" id="ambient-enabled-hint">
      When off, the agent never acts on overheard messages here; it only responds to direct @mentions. Default: on only
      when standing orders (or a trigger bot) are set, otherwise mention-only.
    </p>
  </div>`;
}

function botsGroup(): TemplateResult {
  return html`<div class="ambient-group">
    <h3 class="ambient-field-label">Automated posters</h3>
    <p class="ambient-policy-hint">
      Bot posts are context when a person speaks. Check a bot to let its posts wake the agent on their own.
    </p>
    ${ambientPolicyState.bots.length ? html`<div class="ambient-bot-list">${ambientPolicyState.bots.map((b, i) => botRow(b, i))}</div>` : html`<div class="empty compact">No bots have posted here recently.</div>`}
    <form
      class="ambient-bot-add"
      @submit=${(e: SubmitEvent) => {
        e.preventDefault();
        addBot();
      }}
    >
      <input
        data-focus-key="ambient-bot-id"
        type="text"
        maxlength="120"
        aria-label="Slack bot ID"
        required
        placeholder="Slack bot ID, e.g. B0123456789"
        .value=${ambientPolicyState.newBotId}
        ?disabled=${locked()}
        @input=${(e: InputEvent) => {
          ambientPolicyState.newBotId = (e.currentTarget as HTMLInputElement).value;
          redraw();
        }}
      />
      <button class="btn" type="submit" ?disabled=${locked()}>Add bot by ID</button>
    </form>
  </div>`;
}

export function ambientPolicySection(scopeId: string): TemplateResult | typeof nothing {
  if (!isSharedScopeId(scopeId) || ambientPolicyState.scope !== scopeId) return nothing;
  return html`
    <section class="context-panel ambient-policy" aria-label="Agent behavior">
      <details class="ambient-advanced">
        <summary class="context-panel-title">${icon(ChevronRight, 13)}<span>Agent behavior</span></summary>
        ${ordersGroup()} ${ambientGroup()} ${botsGroup()}
      </details>
      <div class="ambient-policy-actions ${ambientPolicyState.dirty || ambientPolicyState.notice ? "active" : ""}">
        <button
          class="btn primary"
          type="button"
          ?disabled=${!ambientPolicyState.dirty || ambientPolicyState.saving}
          @click=${() => void save()}
        >
          ${ambientPolicyState.saving ? "Saving…" : "Save"}
        </button>
        ${
          ambientPolicyState.notice
            ? html`<span
                class=${`ambient-policy-status ${ambientPolicyState.noticeKind === "error" ? "error" : ""}`}
                aria-live="polite"
                >${ambientPolicyState.notice}</span
              >`
            : nothing
        }
      </div>
    </section>
  `;
}
