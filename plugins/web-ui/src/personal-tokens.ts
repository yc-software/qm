import { LitElement, html, nothing } from "lit";
import { errMessage } from "../../chassis/src/errors";
import { webFetch, withBase } from "./core-bridge";

class PersonalTokens extends LitElement {
  static properties = {
    tokens: { state: true },
    issued: { state: true },
    error: { state: true },
    busy: { state: true },
  };
  private tokens: { id: string; name: string; expiresAt: string }[] = [];
  private issued = "";
  private error = "";
  private busy = false;
  protected createRenderRoot() {
    return this;
  }
  connectedCallback() {
    super.connectedCallback();
    void this.updateTokens();
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    this.issued = "";
  }

  private async updateTokens(method = "GET", id = "", body?: { name: string; expiresAt: string }) {
    if (this.busy) return;
    this.busy = true;
    this.error = this.issued = "";
    const url = withBase("/api/personal-tokens");
    try {
      if (method !== "GET") {
        const r = await webFetch(url + (id ? `/${encodeURIComponent(id)}` : ""), {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r.ok) throw new Error(`Token request failed (${r.status})`);
        const result = await r.json();
        if (this.isConnected && result.token) this.issued = result.token;
      }
      const r = await webFetch(url);
      if (!r.ok) throw new Error(`Could not load tokens (${r.status})`);
      const tokens = (await r.json())?.tokens;
      if (!Array.isArray(tokens)) throw new Error("Could not load the token list: unexpected response");
      this.tokens = tokens;
    } catch (e) {
      this.error = errMessage(e);
    } finally {
      this.busy = false;
    }
  }

  private issue(event: SubmitEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    void this.updateTokens("POST", "", {
      name: String(data.get("name")),
      expiresAt: new Date(String(data.get("expiry"))).toISOString(),
    });
  }

  protected render() {
    return html`<div class="settings-row">
        <form @submit=${this.issue}>
          <label>Name <input name="name" required placeholder="Local client" /></label>
          <label
            >Expires
            <input type="date" name="expiry" required min=${new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
          /></label>
          <button class="btn" ?disabled=${this.busy}>Create token</button>
        </form>
      </div>
      ${
        this.issued
          ? html`<div class="settings-row">
              <label
                >Copy this token now. It won’t be shown again.
                <input
                  aria-label="New token"
                  readonly
                  .value=${this.issued}
                  @focus=${(e: FocusEvent) => (e.target as HTMLInputElement).select()} /></label
              ><button
                class="btn"
                @click=${() => {
                  this.issued = "";
                }}
              >
                Done
              </button>
            </div>`
          : nothing
      }
      ${this.tokens.map((t) => html`<div class="settings-row"><span>${t.name} · expires ${t.expiresAt.slice(0, 10)}</span><button class="btn" ?disabled=${this.busy} @click=${() => this.updateTokens("DELETE", t.id)}>Revoke</button></div>`)}
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}`;
  }
}
if (!customElements.get("qm-personal-tokens")) customElements.define("qm-personal-tokens", PersonalTokens);
