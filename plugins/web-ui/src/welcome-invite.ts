import { LitElement, html, nothing } from "lit";
import { errMessage } from "../../chassis/src/errors";
import { api } from "./core-bridge";
import { copyText } from "./ui";

interface Invited {
  email: string;
  emailSent: boolean;
  signInUrl?: string;
}

export class WelcomeInvite extends LitElement {
  static properties = {
    domain: {},
    invited: { state: true },
    busy: { state: true },
    error: { state: true },
  };
  declare domain: string;
  private invited: Invited[] = [];
  private busy = false;
  private error = "";

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  private async invite(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const input = this.querySelector("input")!;
    const email = input.value.trim();
    if (!email || this.busy) return input.focus();
    this.busy = true;
    this.error = "";
    try {
      const result = await api<{ member: { email: string }; emailSent: boolean; signInUrl?: string }>(
        "/api/admin/users/invite",
        { method: "POST", body: JSON.stringify({ email, role: "member" }) },
      );
      this.invited = [
        ...this.invited.filter((row) => row.email !== result.member.email),
        { email: result.member.email, emailSent: result.emailSent, signInUrl: result.signInUrl },
      ];
      input.value = "";
    } catch (error) {
      this.error = errMessage(error, "Couldn’t send that invite. Please try again.");
    } finally {
      this.busy = false;
    }
  }

  protected render() {
    return html`<div class="welcome-team">
      <ul class="welcome-rows">
        ${this.invited.map(
          (row) =>
            html`<li class="welcome-row">
              <span class="welcome-team-avatar" aria-hidden="true">${row.email.slice(0, 1)}</span>
              <span class="welcome-row-text"
                ><b>${row.email}</b
                ><span class="welcome-row-meta" role="status"
                  >${row.emailSent ? "Invite sent" : "Added. Share their invite link directly."}</span
                ></span
              >
              ${
                !row.emailSent && row.signInUrl
                  ? html`<button
                      class="btn"
                      type="button"
                      @click=${(event: Event) =>
                        void copyText(row.signInUrl!, event.currentTarget as HTMLButtonElement)}
                    >
                      <span>Copy invite link</span>
                    </button>`
                  : nothing
              }
            </li>`,
        )}
      </ul>
      <form class="welcome-invite" @submit=${(event: SubmitEvent) => void this.invite(event)}>
        <input
          type="email"
          name="email"
          autocomplete="off"
          aria-label="Teammate’s email"
          placeholder=${`teammate@${this.domain}`}
        />
        <button class="btn" type="submit" ?disabled=${this.busy}>Invite</button>
      </form>
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
    </div>`;
  }
}

if (!customElements.get("qm-welcome-invite")) customElements.define("qm-welcome-invite", WelcomeInvite);
