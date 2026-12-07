import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Bot, Building2, Hash, Lock, Plus, Search, Users, X } from "lucide";
import { errMessage, swallow, swallowAs } from "../../chassis/src/errors";
import { SLACK_CHANNEL_NAME_MAX, slackChannelSlug } from "../../chassis/src/slack-channel-slug";
import { api, type ProjectIcon } from "./core-bridge";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { openProjectIconPicker, projectIconTpl } from "./project-icon";
import { stopWatchingBots } from "./bot-watch";
import { resetContextModel } from "./context-model";
import { resetPersonaSlack } from "./persona-slack";
import { personaAccessRowTpl, searchDirectoryChannels, type ChannelMatch } from "./bot-pickers";
import {
  listTeams,
  peopleResults,
  peopleSearch,
  searchInternalPeople,
  teamToMatch,
  type DirectoryMatch,
  type PeopleSearch,
  type TeamMatch,
} from "./people-results";
import { appState, orgName } from "./shell-state";
import { closeFormMenus, menuSelect } from "./ui";
import { ROLE_ORDER, type PersonaRole, type PersonaView } from "./bot-types";

interface BotSuggestion {
  name: string;
  description: string;
  icon: ProjectIcon;
}

interface PendingGrant {
  scopeId: string;
  label: string;
  role: PersonaRole;
  avatarUrl?: string;
}

type SlackMode = "none" | "create" | "existing";

interface NewBotState {
  brief: string;
  name: string;
  description: string;
  icon: ProjectIcon | null;
  grants: PendingGrant[];
  teams: TeamMatch[];
  accessQuery: string;
  accessError: string;
  slackMode: SlackMode;
  channelName: string;
  channelPrivate: boolean;
  existingChannel: ChannelMatch | null;
  channelQuery: string;
  channels: ChannelMatch[];
  channelsLoading: boolean;
  channelsLoaded: boolean;
  channelError: string;
  channelSeq: number;
  channelTimer: ReturnType<typeof setTimeout> | null;
  touched: {
    name: boolean;
    description: boolean;
    icon: boolean;
    slackMode: boolean;
    channelName: boolean;
  };
  suggesting: boolean;
  suggestedFor: string;
  seq: number;
  timer: ReturnType<typeof setTimeout> | null;
  error: string;
  saving: boolean;
}

const NEW_BOT_ICON: ProjectIcon = { kind: "emoji", value: "🤖" };
const SUGGEST_MIN_CHARS = 12;
const SUGGEST_DELAY_MS = 700;

const slackConfigured = (): boolean =>
  Boolean(appState.me?.chatSurfaces?.some((surface) => surface.kind === "slack") && appState.me?.slackConnected);
const selfOwnerScope = (): string => appState.me?.personalScope ?? "";
const orgScopeId = (): string => (appState.me?.org ? `org:${appState.me.org}` : "");

function syncSlackDefaults(state: NewBotState): void {
  if (state.touched.slackMode) return;
  if (state.grants.length > 0 && slackConfigured()) state.slackMode = "create";
  else if (state.grants.length === 0) state.slackMode = "none";
}

async function suggestBot(state: NewBotState, redraw: () => void): Promise<void> {
  const brief = state.brief.trim();
  if (brief.length < SUGGEST_MIN_CHARS || brief === state.suggestedFor) return;
  const seq = ++state.seq;
  state.suggesting = true;
  redraw();
  try {
    const got = await api<BotSuggestion>("/api/personas/suggest", {
      method: "POST",
      body: JSON.stringify({ brief }),
    });
    if (seq !== state.seq) return;
    if (!state.touched.name) {
      state.name = got.name;
      if (!state.touched.channelName) state.channelName = slackChannelSlug(got.name);
    }
    if (!state.touched.description) state.description = got.description;
    if (!state.touched.icon) state.icon = got.icon;
    state.suggestedFor = brief;
  } catch (err) {
    swallow("bot suggestion", err);
  } finally {
    if (seq === state.seq) {
      state.suggesting = false;
      redraw();
    }
  }
}

async function loadExistingChannels(state: NewBotState, redraw: () => void): Promise<void> {
  const seq = ++state.channelSeq;
  state.channelsLoading = true;
  state.channelError = "";
  redraw();
  try {
    const found = await searchDirectoryChannels(state.channelQuery);
    if (seq !== state.channelSeq) return;
    state.channels = found;
    state.channelsLoaded = true;
  } catch (err) {
    if (seq !== state.channelSeq) return;
    state.channelError = errMessage(err, "Couldn't load channels.");
  } finally {
    if (seq === state.channelSeq) {
      state.channelsLoading = false;
      redraw();
    }
  }
}

function accessSectionTpl(state: NewBotState, search: PeopleSearch, redraw: () => void): TemplateResult {
  const selfName = appState.me?.displayName || appState.me?.user || "You";
  const orgScope = orgScopeId();
  const hasOrg = !orgScope || state.grants.some((grant) => grant.scopeId === orgScope);
  const grantedScopes = new Set([selfOwnerScope(), ...state.grants.map((grant) => grant.scopeId)]);
  const addGrant = (grant: PendingGrant) => {
    if (grantedScopes.has(grant.scopeId)) return;
    state.grants = [...state.grants, grant];
    state.accessQuery = "";
    state.accessError = "";
    search.clear();
    syncSlackDefaults(state);
    redraw();
  };
  const removeGrant = (scopeId: string) => {
    state.grants = state.grants.filter((grant) => grant.scopeId !== scopeId);
    syncSlackDefaults(state);
    redraw();
  };
  const updateRole = (scopeId: string, value: string | null) => {
    const role = ROLE_ORDER.find((candidate) => candidate === value);
    if (!role) return;
    state.grants = state.grants.map((grant) => (grant.scopeId === scopeId ? { ...grant, role } : grant));
    redraw();
  };
  const selectMatch = (match: DirectoryMatch) =>
    addGrant({
      scopeId: match.scopeId,
      label: match.displayName,
      role: "read",
      ...(match.avatarUrl ? { avatarUrl: match.avatarUrl } : {}),
    });
  const quickTeams = state.teams.filter((team) => !grantedScopes.has(team.scopeId));
  return html`<div class="new-bot-section">
    <div class="new-bot-section-label">Who has access</div>
    <div class="project-member-list new-bot-access-list">
      ${personaAccessRowTpl({
        scopeId: selfOwnerScope() || "self",
        label: state.grants.length === 0 ? "Only you" : "You",
        avatarName: selfName,
        ...(state.grants.length === 0
          ? { avatar: html`<span class="project-member-avatar" aria-hidden="true">${icon(Lock, 16)}</span>` }
          : {}),
        role: "owner",
        editable: false,
      })}
      ${state.grants.map((grant) =>
        personaAccessRowTpl({
          scopeId: grant.scopeId,
          label: grant.label,
          ...(grant.avatarUrl ? { avatarUrl: grant.avatarUrl } : {}),
          role: grant.role,
          editable: true,
          disabled: state.saving,
          onSelect: (value) => (value === "none" ? removeGrant(grant.scopeId) : updateRole(grant.scopeId, value)),
        }),
      )}
    </div>
    <div class="project-member-search-row new-bot-access-search">
      ${icon(Search, 15)}<input
        type="search"
        autocomplete="off"
        aria-label="Add people or teams"
        placeholder=${state.teams.length ? "Add people or teams" : "Add people"}
        .value=${live(state.accessQuery)}
        ?disabled=${state.saving}
        @input=${(event: Event) => {
          state.accessQuery = (event.currentTarget as HTMLInputElement).value;
          state.accessError = "";
          search.type(state.accessQuery);
        }}
      />
    </div>
    ${peopleResults(search.matches, state.saving, selectMatch)}
    ${search.searching ? html`<p class="permission-note" role="status">Searching…</p>` : nothing}
    ${!search.searching && search.searched && !search.matches.length ? html`<p class="permission-note">No matching people or teams.</p>` : nothing}
    ${state.accessError ? html`<p class="permission-note" role="alert">${state.accessError}</p>` : nothing}
    ${
      !state.accessQuery.trim() && (quickTeams.length || !hasOrg)
        ? html`<div class="new-bot-quick-picks">
            ${quickTeams.map(
              (team) =>
                html`<button
                  class="new-bot-quick-chip"
                  type="button"
                  ?disabled=${state.saving}
                  @click=${() => addGrant({ scopeId: team.scopeId, label: team.name, role: "read" })}
                >
                  ${icon(Users, 13)}<span dir="auto">${team.name}</span>${icon(Plus, 12)}
                </button>`,
            )}
            ${
              !hasOrg
                ? html`<button
                    class="new-bot-quick-chip"
                    type="button"
                    ?disabled=${state.saving}
                    @click=${() => addGrant({ scopeId: orgScope, label: `Everyone at ${orgName()}`, role: "read" })}
                  >
                    ${icon(Building2, 13)}<span dir="auto">Everyone at ${orgName()}</span>${icon(Plus, 12)}
                  </button>`
                : nothing
            }
          </div>`
        : nothing
    }
  </div>`;
}

function slackSectionTpl(state: NewBotState, redraw: () => void): TemplateResult | typeof nothing {
  if (!slackConfigured()) return nothing;
  const slugPreview = slackChannelSlug(state.channelName || state.name) || "bot-channel";
  return html`<div class="new-bot-section new-bot-slack">
    <div class="new-bot-section-label">Slack channel</div>
    <fieldset class="new-bot-slack-select" ?disabled=${state.saving}>
      ${menuSelect({
        value: state.slackMode,
        ariaLabel: "Slack channel",
        options: [
          { value: "none", label: "No Slack channel" },
          {
            value: "create",
            label: `Create ${state.channelPrivate ? "private " : ""}#${slugPreview}`,
            glyph: state.channelPrivate ? Lock : Hash,
          },
          { value: "existing", label: "Existing Slack channel", glyph: Hash },
        ],
        onSelect: (value) => {
          if (value !== "none" && value !== "create" && value !== "existing") return;
          state.slackMode = value;
          state.touched.slackMode = true;
          state.error = "";
          if (value === "existing" && !state.channelsLoaded && !state.channelsLoading)
            void loadExistingChannels(state, redraw);
          redraw();
        },
      })}
    </fieldset>
    ${
      state.slackMode === "create"
        ? html`<div class="new-bot-slack-panel">
            <span class="project-member-search-row new-bot-channel-input">
              ${icon(state.channelPrivate ? Lock : Hash, 15)}
              <input
                name="slackChannelName"
                aria-label="Slack channel name"
                autocomplete="off"
                placeholder=${slackChannelSlug(state.name) || "bot-channel"}
                .value=${live(state.channelName)}
                ?disabled=${state.saving}
                @input=${(event: Event) => {
                  state.channelName = (event.currentTarget as HTMLInputElement).value;
                  state.touched.channelName = true;
                  redraw();
                }}
              />
            </span>
            <label class="new-bot-slack-private">
              <input
                type="checkbox"
                name="slackChannelPrivate"
                .checked=${state.channelPrivate}
                ?disabled=${state.saving}
                @change=${(event: Event) => {
                  state.channelPrivate = (event.currentTarget as HTMLInputElement).checked;
                  redraw();
                }}
              />
              <span>Private channel <span class="hint">(invited members only)</span></span>
            </label>
          </div>`
        : nothing
    }
    ${
      state.slackMode === "existing"
        ? html`<div class="new-bot-slack-panel">
            ${
              state.existingChannel
                ? html`<div class="permission-row project-member-row new-bot-channel-picked">
                    <span class="project-member-avatar" aria-hidden="true"
                      >${icon(state.existingChannel.isPrivate ? Lock : Hash, 14)}</span
                    >
                    <span class="permission-person-label" dir="auto">${state.existingChannel.name}</span>
                    <button
                      class="chip-x persona-item-remove"
                      type="button"
                      aria-label="Clear Slack channel"
                      ?disabled=${state.saving}
                      @click=${() => {
                        state.existingChannel = null;
                        redraw();
                      }}
                    >
                      ${icon(X, 14)}
                    </button>
                  </div>`
                : html`<div class="project-member-search-row new-bot-access-search">
                      ${icon(Search, 15)}<input
                        type="search"
                        autocomplete="off"
                        aria-label="Search Slack channels"
                        placeholder="Search channels you're in"
                        .value=${live(state.channelQuery)}
                        ?disabled=${state.saving}
                        @input=${(event: Event) => {
                          state.channelQuery = (event.currentTarget as HTMLInputElement).value;
                          if (state.channelTimer) clearTimeout(state.channelTimer);
                          state.channelTimer = setTimeout(() => void loadExistingChannels(state, redraw), 180);
                        }}
                      />
                    </div>
                    ${
                      state.channels.length
                        ? html`<div class="project-member-results">
                            ${state.channels.map(
                              (channel) =>
                                html`<button
                                  class="project-member-result"
                                  type="button"
                                  ?disabled=${state.saving}
                                  @click=${() => {
                                    state.existingChannel = channel;
                                    state.channelError = "";
                                    redraw();
                                  }}
                                >
                                  <span class="project-member-avatar" aria-hidden="true"
                                    >${icon(channel.isPrivate ? Lock : Hash, 14)}</span
                                  >
                                  <span class="project-member-name" dir="auto">${channel.name}</span>${icon(Plus, 15)}
                                </button>`,
                            )}
                          </div>`
                        : nothing
                    }
                    ${!state.channels.length && !state.channelError ? html`<p class="permission-note" role="status">${state.channelsLoading ? "Searching…" : "No matching channels."}</p>` : nothing}
                    ${state.channelError ? html`<p class="permission-note" role="alert">${state.channelError}</p>` : nothing}`
            }
          </div>`
        : nothing
    }
  </div>`;
}

function newBotFormTpl(
  state: NewBotState,
  search: PeopleSearch,
  redraw: () => void,
  onCreated: (created: PersonaView, flash?: string) => void,
): TemplateResult {
  const queueSuggest = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => void suggestBot(state, redraw), SUGGEST_DELAY_MS);
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (state.saving) return;
    if (!state.name.trim() && state.brief.trim().length >= SUGGEST_MIN_CHARS) {
      if (state.timer) clearTimeout(state.timer);
      await suggestBot(state, redraw);
    }
    const name = state.name.trim();
    if (!name) {
      state.error = "A name is required.";
      redraw();
      return;
    }
    const body: Record<string, unknown> = {
      name,
      description: state.description.trim(),
      instructions: state.brief,
      ...(state.icon ? { icon: state.icon } : {}),
    };
    const accessEntries: Array<{ scopeId: string; role: PersonaRole; pinned?: boolean }> = state.grants.map(
      ({ scopeId, role }) => ({ scopeId, role }),
    );
    if (slackConfigured()) {
      if (state.slackMode === "create") {
        const explicit = state.touched.channelName && Boolean(state.channelName.trim());
        const slug = slackChannelSlug(explicit ? state.channelName : name, !explicit);
        if (!slug) {
          state.error = "Enter a valid Slack channel name.";
          redraw();
          return;
        }
        if (slug.length > SLACK_CHANNEL_NAME_MAX) {
          state.error = `Slack channel names can be at most ${SLACK_CHANNEL_NAME_MAX} characters.`;
          redraw();
          return;
        }
        body.slack = { createChannel: { name: slug, isPrivate: state.channelPrivate } };
      } else if (state.slackMode === "existing") {
        if (!state.existingChannel) {
          state.error = "Pick a Slack channel or select No Slack channel.";
          redraw();
          return;
        }
        if (!accessEntries.some((entry) => entry.scopeId === state.existingChannel!.scopeId))
          accessEntries.push({ scopeId: state.existingChannel.scopeId, role: "read", pinned: true });
      }
    }
    if (accessEntries.length) {
      const owner = selfOwnerScope();
      body.access = [...(owner ? [{ scopeId: owner, role: "owner" as const }] : []), ...accessEntries];
    }
    state.saving = true;
    state.error = "";
    redraw();
    try {
      const saved = await api<{
        persona: PersonaView;
        slackChannel?: { channelId: string; name: string; isPrivate: boolean; invited?: number };
        slackWarning?: string;
      }>("/api/personas", { method: "POST", body: JSON.stringify(body) });
      let flash = saved.slackWarning ?? "";
      if (!flash && saved.slackChannel)
        flash = `Created #${saved.slackChannel.name} and pinned ${saved.persona.name} there.`;
      else if (!flash && state.slackMode === "existing" && state.existingChannel)
        flash = `Pinned ${saved.persona.name} in #${state.existingChannel.name}.`;
      closeFormMenus();
      onCreated(saved.persona, flash);
    } catch (err) {
      state.error = errMessage(err, "Couldn't save this bot.");
      state.saving = false;
      redraw();
    }
  };
  const pickIcon = (e: Event) =>
    openProjectIconPicker({
      anchor: e.currentTarget as HTMLElement,
      current: state.icon ?? NEW_BOT_ICON,
      onPick: async (value) => {
        state.icon = value;
        state.touched.icon = true;
        redraw();
        return null;
      },
    });
  return html`
    <form class="resource-form persona-form new-bot-form" @submit=${submit}>
      <label
        ><span class="new-bot-label-line"
          >Give your new bot a job <span class="hint">(optional — leave blank for a shared space)</span></span
        >
        <textarea
          name="instructions"
          rows="5"
          placeholder="Every morning, check last night's CI runs and tell me which failures are new."
          .value=${state.brief}
          @input=${(e: Event) => {
            state.brief = (e.currentTarget as HTMLTextAreaElement).value;
            queueSuggest();
          }}
          @blur=${() => {
            if (state.timer) clearTimeout(state.timer);
            void suggestBot(state, redraw);
          }}
        ></textarea>
      </label>
      <div class="persona-form-identity">
        <button class="persona-icon-button" type="button" aria-label="Choose an icon" @click=${pickIcon}>
          ${projectIconTpl(state.icon ?? NEW_BOT_ICON, 22) ?? icon(Bot, 22)}
        </button>
        <label class="persona-form-name"
          >Name
          <input
            name="name"
            autocomplete="off"
            .value=${state.name}
            @input=${(e: Event) => {
              state.name = (e.currentTarget as HTMLInputElement).value;
              state.touched.name = true;
              if (!state.touched.channelName) {
                state.channelName = slackChannelSlug(state.name);
                redraw();
              }
            }}
          />
        </label>
      </div>
      <label
        ><span class="new-bot-label-line"
          >Description <span class="hint">(optional — what it's for, in a line)</span></span
        >
        <input
          name="description"
          autocomplete="off"
          .value=${state.description}
          @input=${(e: Event) => {
            state.description = (e.currentTarget as HTMLInputElement).value;
            state.touched.description = true;
          }}
        />
      </label>
      ${accessSectionTpl(state, search, redraw)} ${slackSectionTpl(state, redraw)}
      <div class="new-bot-hint" aria-live="polite">${state.suggesting ? "Suggesting…" : ""}</div>
      <div class="form-error" role="alert">${state.error}</div>
      <div class="actions">
        <button class="btn primary" type="submit" ?disabled=${state.saving}>
          ${state.saving ? "Saving…" : "Create bot"}
        </button>
      </div>
    </form>
  `;
}

export function showNewPersonaForm(
  host: HTMLElement | null,
  deps: { onBack: () => void; onCreated: (created: PersonaView, flash?: string) => void },
): void {
  if (!host) return;
  stopWatchingBots();
  resetContextModel();
  resetPersonaSlack();
  const state: NewBotState = {
    brief: "",
    name: "",
    description: "",
    icon: null,
    grants: [],
    teams: [],
    accessQuery: "",
    accessError: "",
    slackMode: "none",
    channelName: "",
    channelPrivate: true,
    existingChannel: null,
    channelQuery: "",
    channels: [],
    channelsLoading: false,
    channelsLoaded: false,
    channelError: "",
    channelSeq: 0,
    channelTimer: null,
    touched: {
      name: false,
      description: false,
      icon: false,
      slackMode: false,
      channelName: false,
    },
    suggesting: false,
    suggestedFor: "",
    seq: 0,
    timer: null,
    error: "",
    saving: false,
  };
  const cleanup = () => {
    if (state.timer) clearTimeout(state.timer);
    if (state.channelTimer) clearTimeout(state.channelTimer);
    search.clear();
    closeFormMenus();
  };
  const search = peopleSearch(
    async (term) => {
      const lower = term.toLowerCase();
      const granted = new Set([selfOwnerScope(), ...state.grants.map((grant) => grant.scopeId)]);
      const [matchedTeams, people] = await Promise.all([
        listTeams(term).catch(swallowAs("new bot: team search", [] as TeamMatch[])),
        searchInternalPeople(term),
      ]);
      const teamMatches = matchedTeams.map(teamToMatch);
      const orgLabel = `Everyone at ${orgName()}`;
      const orgMatch: DirectoryMatch[] =
        !granted.has(orgScopeId()) && (orgLabel.toLowerCase().includes(lower) || "everyone".includes(lower))
          ? [{ principalId: orgScopeId(), scopeId: orgScopeId(), displayName: orgLabel, type: "org" }]
          : [];
      return [...teamMatches, ...people, ...orgMatch].filter((match) => !granted.has(match.scopeId));
    },
    () => draw(),
    (err) => {
      state.accessError = errMessage(err, "Couldn't search people.");
      draw();
    },
  );
  const draw = () => {
    if (!host.isConnected) return;
    render(
      html`<div class="bot-page persona-detail bot-manage">
        ${listBackLink("Bots", () => {
          cleanup();
          deps.onBack();
        })}
        <h1 class="pane-title">New bot</h1>
        <div class="bot-manage-grid">
          <div class="bot-manage-col">
            ${newBotFormTpl(state, search, draw, (created, flash) => {
              cleanup();
              deps.onCreated(created, flash);
            })}
          </div>
        </div>
      </div>`,
      host,
    );
  };
  draw();
  host.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')?.focus();
  void listTeams()
    .catch(swallowAs("new bot: teams", [] as TeamMatch[]))
    .then((loadedTeams) => {
      if (!host.isConnected) return;
      state.teams = loadedTeams;
      draw();
    });
}
