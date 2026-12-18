import { LitElement, html, nothing } from "lit";
import { api } from "./core-fetch";
import { reportHandledError } from "./browser-errors";
import { MCP_READS, type McpRead } from "../../chassis/src/mcp-reads";

const labels: Record<McpRead, string> = {
  files: "Files and artifacts",
  skills: "Skill instructions",
  memory: "Personal and company memory",
  conversations: "Conversation history",
  cronRuns: "Cron runs and outputs",
  appSource: "Web app source code",
};

class McpToken extends LitElement {
  static properties = {
    busy: { state: true },
    manual: { state: true },
    token: { state: true },
    message: { state: true },
  };
  private busy = false;
  private manual = false;
  private token = "";
  private message = "";

  protected createRenderRoot() {
    return this;
  }

  private async change(method: "POST" | "DELETE") {
    this.busy = true;
    this.manual = false;
    this.message = this.token = "";
    try {
      const reads = Array.from(
        this.querySelectorAll<HTMLInputElement>("input[name=read]:checked"),
        (input) => input.value,
      );
      const executeConnectors = this.querySelector<HTMLInputElement>("input[name=executeConnectors]")?.checked;
      const response = await api<{ token?: string; expiresAt: number }>("/api/mcp-token", {
        method,
        body: method === "POST" ? JSON.stringify({ reads, executeConnectors }) : undefined,
      });
      this.token = response.token ?? "";
      this.message = this.token
        ? `Copy this token now. It expires ${new Date(response.expiresAt).toLocaleString()}.`
        : "Token revoked.";
    } catch (error) {
      reportHandledError("web:mcp_token", error);
      this.message = "Couldn’t update your MCP token. Try again.";
    } finally {
      this.busy = false;
    }
  }

  private async copy() {
    try {
      await navigator.clipboard.writeText(this.token);
      this.token = "";
      this.message = "Token copied.";
    } catch (error) {
      reportHandledError("web:mcp_token_copy", error);
      this.message = "Select the token and copy it manually.";
      this.manual = true;
      await this.updateComplete;
      this.querySelector<HTMLInputElement>("input[readonly]")?.select();
    }
  }

  protected render() {
    return html`
      <div class="settings-row-copy">
        <div class="settings-row-title">Personal MCP token</div>
        <div class="settings-row-note">
          Use <code>${location.origin}/mcp</code> with bearer authentication in Claude Code or Codex. This token can
          list connectors, crons and web apps. A new token replaces the previous one.
        </div>
        <div class="settings-row-note">
          <label
            ><input type="checkbox" name="executeConnectors" ?disabled=${this.busy || !!this.token} /> Run connector
            tools, including actions that change data</label
          >
        </div>
        <details class="settings-row-note">
          <summary>Additional read access for the next token</summary>
          ${MCP_READS.map(
            (read) =>
              html`<div>
                <label
                  ><input type="checkbox" name="read" value=${read} ?disabled=${this.busy || !!this.token} />
                  ${labels[read]}</label
                >
              </div>`,
          )}
        </details>
        ${
          this.manual && this.token
            ? html`<div class="project-name-field">
                <input
                  aria-label="Personal MCP token"
                  readonly
                  .value=${this.token}
                  @click=${(event: Event) => (event.target as HTMLInputElement).select()}
                />
              </div>`
            : nothing
        }
        <div class="settings-row-note" role="status">${this.message}</div>
      </div>
      <button
        class="btn settings-row-action"
        type="button"
        ?disabled=${this.busy}
        @click=${() => (this.token ? this.copy() : this.change("POST"))}
      >
        ${this.token ? "Copy token" : "Create token"}
      </button>
      <button
        class="btn settings-row-action"
        type="button"
        ?disabled=${this.busy}
        @click=${() => this.change("DELETE")}
      >
        Revoke
      </button>
    `;
  }
}

if (!customElements.get("qm-mcp-token")) customElements.define("qm-mcp-token", McpToken);
