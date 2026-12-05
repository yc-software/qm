import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Hash, Search, X } from "lucide";
import { api, type CoreContext } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { ambientPolicySection } from "./ambient-policy";
import { channelHeaderSection } from "./channel-header";
import { contextModelSection } from "./context-model";
import {
  contextsState,
  drawContexts,
  isProjectOwner,
  projectFromResponse,
  projectPeople,
  upsertProject,
} from "./contexts";
import { icon } from "./icons";
import { peopleResults, type DirectoryMatch } from "./people-results";
import { appState } from "./shell";
import { tip } from "./tooltip";
import { avatarTpl } from "./ui";

const MEMBER_SEARCH_DEBOUNCE_MS = 300;

const setupState = {
  memberQuery: "",
  memberMatches: [] as DirectoryMatch[],
  memberSearchedQuery: "",
  memberSearching: false,
  memberBusy: false,
  memberError: "",
  slackValue: "",
  slackBusy: false,
  slackError: "",
};

let setupSeq = 0;
let memberSearchSeq = 0;
let memberSearchTimer: ReturnType<typeof setTimeout> | undefined;

function cancelMemberSearchTimer(): void {
  if (memberSearchTimer === undefined) return;
  clearTimeout(memberSearchTimer);
  memberSearchTimer = undefined;
}

export function resetProjectSetup(): void {
  setupSeq++;
  memberSearchSeq++;
  cancelMemberSearchTimer();
  setupState.memberQuery = "";
  setupState.memberMatches = [];
  setupState.memberSearchedQuery = "";
  setupState.memberSearching = false;
  setupState.memberBusy = false;
  setupState.memberError = "";
  setupState.slackValue = "";
  setupState.slackBusy = false;
  setupState.slackError = "";
}

function memberLabel(context: CoreContext, principalId: string): string {
  if (principalId === appState.me?.user) return "You";
  return context.project?.members.find((member) => member.principalId === principalId)?.displayName || principalId;
}

async function mutateProject(
  kind: "member" | "slack",
  failure: string,
  request: () => Promise<unknown>,
): Promise<boolean> {
  const seq = setupSeq;
  const busy = kind === "member" ? "memberBusy" : "slackBusy";
  const error = kind === "member" ? "memberError" : "slackError";
  setupState[busy] = true;
  setupState[error] = "";
  drawContexts();
  try {
    const project = projectFromResponse(await request());
    if (seq !== setupSeq) return false;
    upsertProject(project);
    return true;
  } catch (e) {
    if (seq === setupSeq) setupState[error] = errMessage(e, failure);
    return false;
  } finally {
    if (seq === setupSeq) {
      setupState[busy] = false;
      drawContexts();
    }
  }
}

function scheduleMemberSearch(context: CoreContext): void {
  cancelMemberSearchTimer();
  memberSearchSeq++;
  setupState.memberSearching = false;
  setupState.memberError = "";
  setupState.memberSearchedQuery = "";
  const query = setupState.memberQuery.trim();
  if (query.length < 2) setupState.memberMatches = [];
  else
    memberSearchTimer = setTimeout(() => {
      memberSearchTimer = undefined;
      void runMemberSearch(context, query);
    }, MEMBER_SEARCH_DEBOUNCE_MS);
  drawContexts();
}

function submitMemberSearch(event: SubmitEvent, context: CoreContext): void {
  event.preventDefault();
  if (setupState.memberBusy) return;
  cancelMemberSearchTimer();
  const query = setupState.memberQuery.trim();
  if (query.length >= 2) return void runMemberSearch(context, query);
  setupState.memberMatches = [];
  setupState.memberSearchedQuery = "";
  setupState.memberError = "Enter at least two characters.";
  drawContexts();
}

async function runMemberSearch(context: CoreContext, query: string): Promise<void> {
  if (setupState.memberBusy) return;
  const searchSeq = ++memberSearchSeq;
  const stale = (): boolean => searchSeq !== memberSearchSeq || contextsState.selected !== context.scopeId;
  setupState.memberSearching = true;
  drawContexts();
  try {
    const response = await api<{ matches?: DirectoryMatch[] }>(`/api/directory/resolve?q=${encodeURIComponent(query)}`);
    if (stale()) return;
    setupState.memberMatches = (response.matches ?? []).filter((match) => match.type === "internal");
    setupState.memberSearchedQuery = query;
  } catch (error) {
    if (stale()) return;
    setupState.memberSearchedQuery = "";
    setupState.memberError = errMessage(error, "Couldn't search for people.");
  } finally {
    if (searchSeq === memberSearchSeq) {
      setupState.memberSearching = false;
      drawContexts();
    }
  }
}

async function addMember(context: CoreContext, member: DirectoryMatch): Promise<void> {
  if (!context.project || setupState.memberBusy) return;
  memberSearchSeq++;
  cancelMemberSearchTimer();
  setupState.memberSearching = false;
  const added = await mutateProject("member", "Couldn't add that person.", () =>
    api(`/api/projects/${encodeURIComponent(context.project!.id)}/members`, {
      method: "POST",
      body: JSON.stringify({ memberId: member.principalId }),
    }),
  );
  if (!added) return;
  setupState.memberQuery = "";
  setupState.memberMatches = [];
  setupState.memberSearchedQuery = "";
  drawContexts();
  document.querySelector<HTMLInputElement>("#project-member-search")?.focus();
}

async function removeMember(context: CoreContext, principalId: string): Promise<void> {
  if (!context.project || setupState.memberBusy) return;
  const label = memberLabel(context, principalId);
  if (!window.confirm(`Remove ${label} from ${context.name || "this project"}?`)) return;
  memberSearchSeq++;
  cancelMemberSearchTimer();
  setupState.memberSearching = false;
  await mutateProject("member", "Couldn't remove that person.", () =>
    api(`/api/projects/${encodeURIComponent(context.project!.id)}/members/${encodeURIComponent(principalId)}`, {
      method: "DELETE",
    }),
  );
}

function memberRow(context: CoreContext, principalId: string): TemplateResult {
  const project = context.project!;
  const label = memberLabel(context, principalId);
  const member = project.members.find((m) => m.principalId === principalId);
  const viaChannel = Boolean(member?.viaChannel);
  const removable = isProjectOwner(context) && principalId !== project.ownerId && !viaChannel;
  return html`<div class="project-member-row">
    ${avatarTpl({ key: principalId, name: member?.displayName || principalId, avatarUrl: member?.avatarUrl })}
    <span class="project-member-name" dir="auto">${label}</span>
    ${principalId === project.ownerId ? html`<span class="project-member-role">Owner</span>` : nothing}
    ${
      viaChannel && project.slackChannel
        ? html`<span class="project-member-role" ${tip("Joined via the linked Slack channel")}
            ><bdi>#${project.slackChannel.channelName}</bdi></span
          >`
        : nothing
    }
    ${
      removable
        ? html`<button
            class="project-icon-button danger"
            type="button"
            aria-label=${`Remove ${label}`}
            ${tip(`Remove ${label}`)}
            ?disabled=${setupState.memberSearching || setupState.memberBusy}
            @click=${() => void removeMember(context, principalId)}
          >
            ${icon(X, 14)}
          </button>`
        : nothing
    }
  </div>`;
}

function memberStatus(shown: number): string {
  if (setupState.memberSearching) return "Searching…";
  if (setupState.memberBusy) return "Working…";
  if (setupState.memberError || !setupState.memberSearchedQuery || shown) return "";
  return setupState.memberMatches.length
    ? "Everyone matching is already in this project."
    : `No matches for “${setupState.memberSearchedQuery}”.`;
}

function peopleSection(context: CoreContext): TemplateResult {
  const people = projectPeople(context);
  const members = new Set(people);
  const matches = setupState.memberMatches.filter((match) => !members.has(match.principalId)).slice(0, 8);
  const busy = setupState.memberSearching || setupState.memberBusy;
  const status = setupState.memberError || memberStatus(matches.length);
  return html`<section class="project-setup-group project-members" aria-labelledby="project-people-title">
    <h2 class="context-panel-title" id="project-people-title">
      People<span class="project-shelf-count">${people.length}</span>
    </h2>
    <div class="project-member-list">${people.map((principalId) => memberRow(context, principalId))}</div>
    <form class="project-member-picker" @submit=${(event: SubmitEvent) => submitMemberSearch(event, context)}>
      <div class="project-member-search-row">
        ${icon(Search, 14)}
        <input
          id="project-member-search"
          data-focus-key="project-member-search"
          name="query"
          type="search"
          autocomplete="off"
          maxlength="80"
          aria-label="Add people"
          placeholder="Add people by name or handle"
          .value=${live(setupState.memberQuery)}
          ?disabled=${setupState.memberBusy}
          @input=${(event: InputEvent) => {
            setupState.memberQuery = (event.currentTarget as HTMLInputElement).value;
            scheduleMemberSearch(context);
          }}
        />
      </div>
      ${peopleResults(matches, busy, (match) => void addMember(context, match))}
      ${
        status
          ? html`<div class="project-member-status ${setupState.memberError ? "error" : ""}" aria-live="polite">
              ${status}
            </div>`
          : nothing
      }
    </form>
  </section>`;
}

function channelNameOptions(): string[] {
  const names = contextsState.list
    .filter((c) => c.kind === "channel" && c.name)
    .map((c) => (c.name!.startsWith("#") ? c.name!.slice(1) : c.name!));
  return [...new Set(names)].sort();
}

async function linkSlackChannel(context: CoreContext): Promise<void> {
  const typed = setupState.slackValue.trim();
  const channel = typed.startsWith("#") ? typed.slice(1) : typed;
  if (!context.project || setupState.slackBusy || !channel) return;
  const linked = await mutateProject("slack", "Couldn't link that channel. You must be a member of it.", () =>
    api(`/api/projects/${encodeURIComponent(context.project!.id)}/slack-channel`, {
      method: "PUT",
      body: JSON.stringify({ channel }),
    }),
  );
  if (linked) setupState.slackValue = "";
  drawContexts();
}

async function unlinkSlackChannel(context: CoreContext): Promise<void> {
  const linked = context.project?.slackChannel;
  if (!context.project || !linked || setupState.slackBusy) return;
  if (!window.confirm(`Unlink #${linked.channelName} from ${context.name || "this project"}?`)) return;
  await mutateProject("slack", "Couldn't unlink the channel.", () =>
    api(`/api/projects/${encodeURIComponent(context.project!.id)}/slack-channel`, { method: "DELETE" }),
  );
}

function slackLinked(context: CoreContext): TemplateResult {
  const linked = context.project!.slackChannel!;
  return html`
    <div class="project-member-row">
      <span class="project-slack-glyph" aria-hidden="true">${icon(Hash, 14)}</span>
      <span class="project-member-name" dir="auto">${linked.channelName}</span>
      <button
        class="project-icon-button danger"
        type="button"
        aria-label=${`Unlink #${linked.channelName}`}
        ${tip(`Unlink #${linked.channelName}`)}
        ?disabled=${setupState.slackBusy}
        @click=${() => void unlinkSlackChannel(context)}
      >
        ${icon(X, 14)}
      </button>
    </div>
    <p class="context-hint">
      The agent posts this project's updates to #${linked.channelName}, and everyone in the channel is in the project.
    </p>
  `;
}

function slackUnlinked(context: CoreContext): TemplateResult {
  return html`
    <form
      class="project-slack-form"
      @submit=${(event: Event) => {
        event.preventDefault();
        void linkSlackChannel(context);
      }}
    >
      <div class="project-member-search-row">
        ${icon(Hash, 14)}
        <input
          type="text"
          data-focus-key="project-slack-channel"
          autocomplete="off"
          maxlength="200"
          placeholder="Link a channel"
          list="project-slack-channels"
          aria-label="Slack channel to link"
          .value=${live(setupState.slackValue)}
          ?disabled=${setupState.slackBusy}
          @input=${(event: Event) => {
            setupState.slackValue = (event.target as HTMLInputElement).value;
            setupState.slackError = "";
            drawContexts();
          }}
        />
        ${
          setupState.slackValue.trim()
            ? html`<button class="project-slack-submit" type="submit" ?disabled=${setupState.slackBusy}>
                ${setupState.slackBusy ? "Linking…" : "Link"}
              </button>`
            : nothing
        }
      </div>
      <datalist id="project-slack-channels">
        ${channelNameOptions().map((name) => html`<option value=${name}></option>`)}
      </datalist>
    </form>
    <p class="context-hint">
      Give this project a home channel on Slack. The agent will post updates there, and everyone in the channel joins
      the project.
    </p>
  `;
}

function slackSection(context: CoreContext): TemplateResult {
  return html`<section class="project-setup-group project-slack" aria-labelledby="project-slack-title">
    <h2 class="context-panel-title" id="project-slack-title">Slack channel</h2>
    ${context.project!.slackChannel ? slackLinked(context) : slackUnlinked(context)}
    ${setupState.slackError ? html`<div class="project-member-status error" aria-live="polite">${setupState.slackError}</div>` : nothing}
  </section>`;
}

export function projectSetupTpl(context: CoreContext): TemplateResult {
  return html`<aside class="project-rail" aria-label=${context.project ? "Project settings" : "Context settings"}>
    ${context.project ? peopleSection(context) : nothing} ${contextModelSection(context.scopeId)}
    ${ambientPolicySection(context.scopeId)} ${context.project ? slackSection(context) : nothing}
    ${channelHeaderSection(context.scopeId)}
  </aside>`;
}
