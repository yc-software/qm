import { addDays, format, parseISO } from "date-fns";
import { LitElement, html, nothing } from "lit";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { api } from "./core-fetch";
import { settingsSection } from "./settings-layout";

const PATH = "/api/personal-tokens";
const dayFromNow = (days: number) => format(addDays(Date.now(), days), "yyyy-MM-dd");

interface Token {
  id: string;
  name: string;
  expiresAt: string;
}

class PersonalTokens extends LitElement {
  static properties = {
    tokens: { state: true },
    issued: { state: true },
    error: { state: true },
    busy: { state: true },
  };
  private tokens: Token[] = [];
  private issued = "";
  private error = "";
  private busy = false;

  protected createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    void this.change();
  }

  private async change(write?: () => Promise<{ token?: string }>) {
    this.busy = true;
    this.error = "";
    try {
      if (write) this.issued = (await write()).token ?? "";
      this.tokens = (await api<{ tokens?: Token[] }>(PATH)).tokens ?? [];
    } catch (error) {
      reportHandledError("web:personal_tokens", error);
      this.error = errMessage(error);
    } finally {
      this.busy = false;
    }
  }

  private create(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const body = JSON.stringify({
      name: form.get("name"),
      expiresAt: parseISO(String(form.get("expiry"))).toISOString(),
    });
    void this.change(() => api(PATH, { method: "POST", body }));
  }

  protected render() {
    return settingsSection(
      "Personal tokens",
      html`
        <form class="settings-row" @submit=${this.create}>
          <div class="settings-row-copy">
            <div class="settings-row-title">Start QM from a script</div>
            <div class="settings-row-note">
              Use it with <code>qm chat</code> or the QM API to start, read and continue your sessions. If you’re an
              admin, it can only read them.
            </div>
            <label class="project-name-field"
              ><span>Name</span><input name="name" required placeholder="Laptop scripts"
            /></label>
            <label class="project-name-field"
              ><span>Expires</span
              ><input name="expiry" type="date" required min=${dayFromNow(1)} value=${dayFromNow(30)}
            /></label>
          </div>
          <button class="btn settings-row-action" ?disabled=${this.busy}>Create token</button>
        </form>
        ${
          this.issued
            ? html`<div class="settings-row">
                <label class="settings-row-copy project-name-field"
                  ><span>Copy this token now. It won’t be shown again.</span
                  ><input
                    readonly
                    .value=${this.issued}
                    @focus=${(e: Event) => (e.target as HTMLInputElement).select()}
                /></label>
              </div>`
            : nothing
        }
        ${this.tokens.map(
          ({ id, name, expiresAt }) =>
            html`<div class="settings-row">
              <div class="settings-row-copy">
                <div class="settings-row-title">${name}</div>
                <div class="settings-row-note">Expires ${new Date(expiresAt).toLocaleDateString()}</div>
              </div>
              <button
                class="btn settings-row-action"
                type="button"
                aria-label=${`Revoke ${name}`}
                ?disabled=${this.busy}
                @click=${() => this.change(() => api(`${PATH}/${id}`, { method: "DELETE" }))}
              >
                Revoke
              </button>
            </div>`,
        )}
        ${this.error ? html`<p class="settings-row-error" role="alert">${this.error}</p>` : nothing}
      `,
    );
  }
}

if (!customElements.get("qm-personal-tokens")) customElements.define("qm-personal-tokens", PersonalTokens);
