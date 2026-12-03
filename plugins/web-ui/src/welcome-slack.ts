import { html, nothing, type TemplateResult } from "lit";
import { ArrowRight, Check } from "lucide";
import { icon } from "./icons";
import { OnboardingSlack } from "./onboarding-slack";
import { SlackAccount } from "./slack-account";
import { slackMark } from "./slack-mark";
import "./welcome-rework.css";

export class WelcomeSlackCard extends OnboardingSlack {
  static properties = { ...OnboardingSlack.properties, company: {}, person: {}, mark: {} };
  declare company: string;
  declare person: string;
  declare mark: string;

  protected render() {
    const pending = this.installAvailable === undefined;
    const possessive = `${this.company}’s`;
    let label = "Add to Slack";
    if (this.connected) label = `Added to ${possessive} Slack`;
    else if (this.busy) label = "Opening Slack…";
    return html`<button
        class="welcome-slack-card ${this.connected ? "done" : ""} ${pending ? "pending" : ""}"
        type="button"
        aria-busy=${pending ? "true" : "false"}
        ?disabled=${this.busy || pending || this.connected}
        @click=${() => void this.install()}
      >
        <span class="welcome-slack-card-copy">
          <span class="welcome-slack-card-eyebrow">Start here</span>
          <strong>Add QM to <em>${possessive}</em> Slack</strong>
          <span class="welcome-slack-card-note"
            >@QM from any channel or DM. Your recurring jobs and alerts show up there too.</span
          >
          <span class="welcome-slack-card-button"
            ><span class="welcome-slack-card-logo">${slackMark(18)}</span>${label}${icon(
              this.connected ? Check : ArrowRight,
              15,
            )}</span
          >
          ${
            this.connected
              ? nothing
              : html`<span class="welcome-slack-card-hint"
                  >Pick ${possessive} own workspace, not a shared community one.</span
                >`
          }
        </span>
        <span class="welcome-slack-preview" aria-hidden="true">
          <span class="welcome-slack-preview-channel"># general</span>
          <span class="welcome-slack-preview-message"
            ><span class="welcome-slack-preview-avatar">${this.person.slice(0, 1)}</span
            ><span
              ><b>${this.person}</b><br /><span class="welcome-slack-preview-mention">@QM</span> prep me for Thursday’s
              customer call</span
            ></span
          >
          <span class="welcome-slack-preview-message"
            ><span class="welcome-slack-preview-avatar"><img src=${this.mark} alt="" /></span
            ><span
              ><b>QM</b><span class="welcome-slack-preview-badge">AGENT</span><br />Drafted a brief: who’s coming, the
              last thread, 2 open questions. Post it here?</span
            ></span
          >
        </span>
      </button>
      ${this.error ? html`<p role="status">${this.error}</p>` : nothing}`;
  }
}

export class WelcomeSlackLink extends SlackAccount {
  protected linkTitle(): TemplateResult {
    return html`Link your <em>individual</em> Slack account`;
  }

  protected linkNote(): string {
    return "This will allow QM to search Slack and act on your behalf.";
  }
}

if (!customElements.get("qm-welcome-slack")) customElements.define("qm-welcome-slack", WelcomeSlackCard);
if (!customElements.get("qm-welcome-slack-link")) customElements.define("qm-welcome-slack-link", WelcomeSlackLink);
