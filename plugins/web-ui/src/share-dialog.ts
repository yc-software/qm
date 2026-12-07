import { reportHandledError } from "./browser-errors";
import {
  generalAccessOf,
  isOrgScope,
  orgAccessNote,
  orgDisplayName,
  PUBLIC_ACCESS_NOTE,
  type GeneralAccess,
} from "../../chassis/src/app-access.ts";
import { html, render, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Building2, Globe, Hash, Lock, Search, Share2, Users, X } from "lucide";
import { api } from "./core-bridge";
import { avatarTpl, closeFormMenus, menuSelect } from "./ui";
import { icon } from "./icons";
import { ensureContexts, scopeChip } from "./contexts";
import { friendlyPrincipal } from "./app-view";
import { rememberScopeLabels, scopePerson } from "./scope-labels";
import { errMessage, swallowAs } from "../../chassis/src/errors";
import {
  listTeams,
  peopleResults,
  peopleSearch,
  teamToMatch,
  type DirectoryMatch,
  type TeamMatch,
} from "./people-results";
import { credentialExposureMessage, exposureConfirmTpl } from "./bot-pickers";
import { ROLE_LABELS, ROLE_ORDER, type PersonaRole } from "./bot-types";
import { appState } from "./shell-state";
import { COPY_STATUS } from "./cron-delivery";

interface Grant {
  scope: string;
  permission: "read" | "write";
  status?: "on" | "paused" | "edited";
}

const isOrgGrant = (grant: Grant): boolean => isOrgScope(grant.scope);

interface Shareable {
  type: "deploy" | "cron" | "skill" | "file" | "bot";
  id: string;
  title: string;
  owner: string;
}

interface PersonaAccessEntry {
  scopeId: string;
  role: PersonaRole;
  label?: string;
  pinned?: boolean;
}

const NOUN = { deploy: "app", cron: "cron", skill: "skill", file: "file", bot: "bot" };

function personaGrantsOf(access: PersonaAccessEntry[], owner: string): Grant[] {
  return access
    .filter((entry) => entry.scopeId !== owner)
    .map((entry) => ({ scope: entry.scopeId, permission: entry.role === "read" ? "read" : "write" }));
}

export async function openShare(
  { type, id, title, owner }: Shareable,
  hooks: { onChange?: () => void; onClose?: () => void } = {},
): Promise<void> {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog share-dialog";
  dialog.setAttribute("aria-labelledby", "share-heading");
  document.body.append(dialog);
  let grantees: Grant[] = [];
  let publicAccess = false;
  let externalSharing = true;
  let offers = { org: true, manage: true, email: true, public: true };
  let query = "";
  let access = type === "bot" ? "read" : "view";
  let selected: (DirectoryMatch & { email?: string }) | null = null;
  let teams: TeamMatch[] = [];
  let pendingExposure: { message: string; confirmLabel: string; run: () => Promise<void> } | null = null;
  const names = new Map<string, string>();
  const person = (scope: string): string => (scope.startsWith("personal:") ? scopePerson(scope) : scope);
  const avatarFor = (scope: string, label: string, avatarUrl?: string) => {
    if (scope.startsWith("team:"))
      return html`<span class="project-member-avatar" aria-hidden="true">${icon(Users, 16)}</span>`;
    if (scope.startsWith("channel:") || scope.startsWith("group:"))
      return html`<span class="project-member-avatar" aria-hidden="true">${icon(Hash, 15)}</span>`;
    return avatarTpl({ key: scope, name: label, avatarUrl });
  };
  let busy = true;
  let loaded = false;
  let error = "";
  const endpoint = `/api/shares/${type}/${encodeURIComponent(id)}`;
  const close = () => {
    people.clear();
    closeFormMenus();
    dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
    hooks.onClose?.();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (closeFormMenus()) return;
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    if (closeFormMenus()) return;
    close();
  });
  let botAccess: PersonaAccessEntry[] = [];
  const resolveBotScope = (scope: string): string => {
    if (scope !== "org") return scope;
    const existing = botAccess.find((e) => isOrgScope(e.scopeId));
    if (existing) return existing.scopeId;
    return `org:${appState.me?.org ?? "default"}`;
  };
  const botRoleOf = (scope: string): PersonaRole => botAccess.find((entry) => entry.scopeId === scope)?.role ?? "read";
  const updateBotShare = async (scope: string, value: string, confirmed = false): Promise<Grant[]> => {
    const target = resolveBotScope(scope);
    const isChannelOrGroup = target.startsWith("channel:") || target.startsWith("group:");
    let next: PersonaAccessEntry[];
    if (value === "none") {
      next = botAccess.filter((entry) => entry.scopeId !== target);
    } else {
      let role: PersonaRole;
      if (isChannelOrGroup) role = "read";
      else if (value === "owner") role = "owner";
      else if (value === "write" || value === "manage") role = "write";
      else role = "read";
      const prev = botAccess.find((entry) => entry.scopeId === target);
      const updated: PersonaAccessEntry = {
        scopeId: target,
        role,
        ...(prev?.label ? { label: prev.label } : {}),
        ...(prev?.pinned ? { pinned: true } : {}),
      };
      next = prev ? botAccess.map((entry) => (entry.scopeId === target ? updated : entry)) : [...botAccess, updated];
    }
    await api(`/api/personas/${encodeURIComponent(id)}/access`, {
      method: "PUT",
      body: JSON.stringify({
        access: next.map(({ scopeId, role, pinned }) => ({ scopeId, role, ...(pinned ? { pinned } : {}) })),
        ...(confirmed ? { confirmPublicCredentialAccess: true } : {}),
      }),
    });
    botAccess = next;
    return personaGrantsOf(botAccess, owner);
  };
  const change = async (scope: string, value: string, email?: string, confirmed = false) => {
    if (busy) return;
    closeFormMenus();
    busy = true;
    error = "";
    draw();
    try {
      if (type === "bot") {
        grantees = await updateBotShare(scope, value, confirmed);
        hooks.onChange?.();
      } else {
        const response = await api<{
          public?: boolean;
          grantees: Grant[];
          labels?: Record<string, string>;
          target?: { scope: string };
          invitation?: { emailProblem?: string };
        }>(endpoint, {
          method: "POST",
          body: JSON.stringify({ ...(email ? { email } : { scope }), access: value }),
        });
        publicAccess = response.public === true;
        grantees = response.grantees;
        rememberScopeLabels(response.labels);
        const named = names.get(scope);
        if (named && response.target) names.set(response.target.scope, named);
        hooks.onChange?.();
        if (response.invitation?.emailProblem)
          error = `Access granted, but no invitation email was sent: ${response.invitation.emailProblem}`;
      }
      selected = null;
      query = "";
      people.clear();
    } catch (e) {
      const warning = credentialExposureMessage(e);
      if (warning) {
        pendingExposure = {
          message: warning,
          confirmLabel: "Allow access",
          run: () => change(scope, value, email, true),
        };
      } else {
        error = errMessage(e, "Could not update permissions.");
      }
    } finally {
      busy = false;
      if (dialog.isConnected) draw();
    }
  };
  const orgGrant = (): Grant | undefined => grantees.find(isOrgGrant);
  const generalAccess = (): GeneralAccess => generalAccessOf({ public: publicAccess, grantees });
  const post = async (body: Record<string, unknown>, confirmed = false) => {
    if (type === "bot") {
      grantees = await updateBotShare(String(body.scope ?? "org"), String(body.access ?? "read"), confirmed);
      hooks.onChange?.();
      return;
    }
    const response = await api<{ public?: boolean; grantees: Grant[]; labels?: Record<string, string> }>(endpoint, {
      method: "POST",
      body: JSON.stringify(body),
    });
    publicAccess = response.public === true;
    grantees = response.grantees;
    rememberScopeLabels(response.labels);
    hooks.onChange?.();
  };
  const changeGeneral = async (next: GeneralAccess, confirmed = false) => {
    if (busy || next === generalAccess() || (next === "public" && !externalSharing)) return;
    closeFormMenus();
    busy = true;
    error = "";
    draw();
    try {
      if (next === "public") await post({ public: true }, confirmed);
      else {
        if (publicAccess) await post({ public: false }, confirmed);
        const grant = orgGrant();
        if (next === "org" && !grant) await post({ scope: "org", access: type === "bot" ? "read" : "view" }, confirmed);
        if (next === "restricted" && grant) await post({ scope: grant.scope, access: "none" }, confirmed);
      }
    } catch (e) {
      const warning = credentialExposureMessage(e);
      if (warning) {
        pendingExposure = {
          message: warning,
          confirmLabel: "Allow access",
          run: () => changeGeneral(next, true),
        };
      } else {
        error = errMessage(e, "Could not update general access.");
      }
    } finally {
      busy = false;
      if (dialog.isConnected) draw();
    }
  };
  const people = peopleSearch(
    async (term) => {
      error = "";
      const [response, contexts] = await Promise.all([
        api<{ matches?: DirectoryMatch[] }>(`/api/directory/resolve?q=${encodeURIComponent(term)}`),
        ensureContexts(),
      ]);
      const lower = term.toLowerCase();
      const teamMatches = teams
        .filter((team) => team.name.toLowerCase().includes(lower) || team.id.toLowerCase().includes(lower))
        .map(teamToMatch);
      const places = contexts
        .filter((c) => c.kind !== "personal" && c.name?.toLowerCase().includes(lower))
        .map((c) => ({ principalId: c.scopeId, scopeId: c.scopeId, displayName: c.name!, type: "context" }));
      return [...teamMatches, ...(response.matches ?? []), ...places]
        .filter((match) => match.scopeId !== owner && !grantees.some((grant) => grant.scope === match.scopeId))
        .slice(0, 8);
    },
    () => draw(),
    (e) => {
      reportHandledError("web:people_search", e);
      error = errMessage(e, "Could not find people.");
    },
  );
  const orgName = (): string => orgDisplayName(appState.me?.companyName);
  const generalAccessNote = (): string => {
    const level = generalAccess();
    if (level === "public") return `${PUBLIC_ACCESS_NOTE}. No sign-in required`;
    if (level === "org") return orgAccessNote(appState.me?.companyName);
    return "Only people with access can open";
  };
  const emailCandidate = (): string | null => {
    const email = query.trim().toLowerCase();
    if (!externalSharing || !offers.email) return null;
    if (email.length > 254 || !/^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(email)) return null;
    if (person(owner).toLowerCase() === email || grantees.some((g) => person(g.scope).toLowerCase() === email))
      return null;
    if (people.matches.some((m) => m.principalId.toLowerCase() === email)) return null;
    return email;
  };
  const permissionMenu = (
    value: string,
    label: string,
    update: (value: string) => void,
    removable = false,
    scopeForRole = "",
  ) => {
    const channelOnly = scopeForRole.startsWith("channel:") || scopeForRole.startsWith("group:");
    const options =
      type === "bot"
        ? [
            ...(channelOnly
              ? [{ value: "read", label: ROLE_LABELS.read }]
              : ROLE_ORDER.map((role) => ({ value: role, label: ROLE_LABELS[role] }))),
            ...(removable ? [{ value: "none", label: "Remove access" }] : []),
          ]
        : [
            { value: "view", label: "Can view" },
            ...(offers.manage ? [{ value: "manage", label: "Can manage" }] : []),
            ...(removable ? [{ value: "none", label: "Remove access" }] : []),
          ];
    return html`<fieldset class="permission-control" ?disabled=${busy}>
      ${menuSelect({
        value,
        ariaLabel: label,
        options,
        onSelect: (next) => {
          if (next) update(next);
        },
      })}
    </fieldset>`;
  };
  const draw = () =>
    render(
      html`
        <div class="project-dialog-head">
          <div>
            <h2 id="share-heading">Share ${NOUN[type]}</h2>
            <p>${title}</p>
          </div>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </div>
        ${
          loaded
            ? html` <div class="permission-search">
                ${
                  selected
                    ? html`<div class="permission-invite">
                        <div class="permission-person">
                          ${avatarFor(selected.scopeId, selected.displayName, selected.avatarUrl)}<span
                            class="permission-person-label"
                            >${selected.displayName}<small
                              >${selected.type === "team" ? (selected.detail ?? "Team") : selected.principalId}</small
                            ></span
                          >
                        </div>
                        <button
                          class="chip-x"
                          aria-label="Cancel selection"
                          ?disabled=${busy}
                          @click=${() => {
                            selected = null;
                            draw();
                          }}
                        >
                          ${icon(X, 14)}
                        </button>
                        <div class="permission-invite-actions">
                          ${
                            selected.email
                              ? html`<span class="permission-note">Can view</span>`
                              : permissionMenu(
                                  access,
                                  "New person's access",
                                  (value) => {
                                    access = value;
                                    draw();
                                  },
                                  false,
                                  selected.scopeId,
                                )
                          }<button
                            class="btn primary"
                            ?disabled=${busy}
                            @click=${() => {
                              if (selected) {
                                names.set(selected.scopeId, selected.displayName);
                                void change(selected.scopeId, selected.email ? "view" : access, selected.email);
                              }
                            }}
                          >
                            Add
                          </button>
                        </div>
                      </div>`
                    : html`<form
                        @submit=${(event: SubmitEvent) => {
                          event.preventDefault();
                          void people.run(query);
                        }}
                      >
                        <div class="project-member-search-row">
                          ${icon(Search, 16)}<input
                            id="app-people-query"
                            aria-label="Add people"
                            placeholder=${`Add ${teams.length ? "people, teams, or channels" : "people or channels"} by ${offers.email ? "name or email" : "name"}`}
                            type="search"
                            autocomplete="off"
                            maxlength="254"
                            .value=${live(query)}
                            ?disabled=${busy}
                            @input=${(event: Event) => {
                              query = (event.currentTarget as HTMLInputElement).value;
                              people.type(query);
                            }}
                          />
                        </div>
                        ${peopleResults(people.matches, busy, (person) => {
                          selected = person;
                          access = type === "bot" ? "read" : "view";
                          closeFormMenus();
                          draw();
                        })}
                        ${
                          !people.searching && people.searched && emailCandidate()
                            ? html`
                                <button
                                  class="project-member-result"
                                  type="button"
                                  ?disabled=${busy}
                                  @click=${() => {
                                    const email = emailCandidate();
                                    if (!email) return;
                                    selected = {
                                      principalId: email,
                                      scopeId: email,
                                      displayName: email,
                                      type: "guest",
                                      email,
                                    };
                                    access = "view";
                                    closeFormMenus();
                                    draw();
                                  }}
                                >
                                  Add ${emailCandidate()} with view access
                                </button>
                                <p class="permission-note">
                                  They receive an app link by email and sign in with this address. This does not add
                                  them to your organization.
                                </p>
                              `
                            : nothing
                        }
                        ${people.searching ? html`<p class="permission-note" role="status">Searching…</p>` : nothing}
                        ${!people.searching && people.searched && !people.matches.length && !emailCandidate() ? html`<p class="permission-note">No additional people found.</p>` : nothing}
                      </form>`
                }
              </div>`
            : nothing
        }
        <div class="permission-section-label">People with access</div>
        <div class="project-member-list">
          <div class="permission-row">
            ${avatarTpl({ key: owner, name: person(owner) })}<span class="permission-person-label"
              >${owner.startsWith("personal:") ? friendlyPrincipal(person(owner)) : scopeChip(owner)}</span
            ><span class="permission-owner">Owner</span>
          </div>
          ${grantees
            .filter((grant) => generalAccess() !== "org" || !isOrgGrant(grant))
            .map((grant) => {
              const fallbackLabel = grant.scope.startsWith("personal:") ? person(grant.scope) : scopeChip(grant.scope);
              const label = isOrgGrant(grant) ? orgName() : (names.get(grant.scope) ?? fallbackLabel);
              const isTeam = grant.scope.startsWith("team:");
              const isChannel = grant.scope.startsWith("channel:") || grant.scope.startsWith("group:");
              let subtitle = person(grant.scope);
              if (isTeam) subtitle = "Team";
              else if (isChannel) subtitle = "Slack channel";
              const nonBotRole = grant.permission === "write" ? "manage" : "view";
              const roleValue = type === "bot" ? botRoleOf(grant.scope) : nonBotRole;
              return html`<div class="permission-row">
                ${avatarFor(grant.scope, isOrgGrant(grant) ? orgName() : (names.get(grant.scope) ?? person(grant.scope)))}<span
                  class="permission-person-label"
                  >${label}${names.has(grant.scope) && !isOrgGrant(grant) ? html`<small>${subtitle}</small>` : nothing}</span
                >${grant.status ? html`<span class="badge">${COPY_STATUS[grant.status].label}</span>` : nothing}${permissionMenu(roleValue, `Access for ${grant.scope}`, (value) => void change(grant.scope, value), true, grant.scope)}
              </div>`;
            })}
        </div>
        ${
          offers.org
            ? html`<div class="permission-section-label permission-general-label">General access</div>
                <div class="project-member-list">
                  <div class="permission-row">
                    <span class="project-member-avatar" aria-hidden="true"
                      >${icon({ public: Globe, org: Building2, restricted: Lock }[generalAccess()], 16)}</span
                    >
                    <span class="permission-person-label">
                      <fieldset class="permission-control general-access-control" ?disabled=${busy}>
                        ${menuSelect({
                          value: generalAccess(),
                          ariaLabel: "General access",
                          className: "general-access-menu",
                          options: [
                            { value: "restricted", label: "Restricted" },
                            { value: "org", label: orgName() },
                            ...(offers.public
                              ? [
                                  {
                                    value: "public",
                                    label: "Anyone with the link",
                                    ...(externalSharing
                                      ? {}
                                      : { disabledHint: "An org admin must turn on external app sharing first." }),
                                  },
                                ]
                              : []),
                          ],
                          onSelect: (next) => {
                            if (next === "restricted" || next === "org" || next === "public") void changeGeneral(next);
                          },
                        })}
                      </fieldset>
                      <small>${generalAccessNote()}</small>
                    </span>
                    ${(() => {
                      const grant = generalAccess() === "org" ? orgGrant() : undefined;
                      const nonBotRole = grant?.permission === "write" ? "manage" : "view";
                      return grant
                        ? permissionMenu(
                            type === "bot" ? botRoleOf(grant.scope) : nonBotRole,
                            `Access for ${orgName()}`,
                            (value) => void change(grant.scope, value),
                            false,
                            grant.scope,
                          )
                        : nothing;
                    })()}
                  </div>
                </div>`
            : nothing
        }
        ${
          publicAccess
            ? html`<p class="share-external-warning" role="status">⚠️ Public. Anyone can open this app.</p>`
            : nothing
        }
        ${
          pendingExposure
            ? exposureConfirmTpl(
                pendingExposure.message,
                busy,
                pendingExposure.confirmLabel,
                () => {
                  const run = pendingExposure!.run;
                  pendingExposure = null;
                  void run();
                },
                () => {
                  pendingExposure = null;
                  draw();
                },
              )
            : nothing
        }
        ${busy ? html`<p role="status">Loading…</p>` : nothing}
        ${error ? html`<p class="composer-error" role="alert">${error}</p>` : nothing}
        <div class="project-dialog-actions actions"><button class="btn" @click=${close}>Done</button></div>
      `,
      dialog,
    );
  draw();
  dialog.showModal();
  try {
    const teamsPromise = listTeams().catch(swallowAs("share dialog: teams", [] as TeamMatch[]));
    if (type === "bot") {
      const [response, loadedTeams] = await Promise.all([
        api<{ persona: { access?: PersonaAccessEntry[] } }>(`/api/personas/${encodeURIComponent(id)}`),
        teamsPromise,
      ]);
      teams = loadedTeams;
      for (const team of teams) names.set(team.scopeId, team.name);
      botAccess = response.persona.access ?? [];
      for (const entry of botAccess) if (entry.label) names.set(entry.scopeId, entry.label);
      publicAccess = false;
      externalSharing = false;
      offers = { org: true, manage: true, email: false, public: false };
      grantees = personaGrantsOf(botAccess, owner);
      loaded = true;
    } else {
      const [response, loadedTeams] = await Promise.all([
        api<{
          public?: boolean;
          externalSharing?: boolean;
          offers: typeof offers;
          grantees: Grant[];
          labels?: Record<string, string>;
        }>(endpoint),
        teamsPromise,
      ]);
      teams = loadedTeams;
      for (const team of teams) names.set(team.scopeId, team.name);
      publicAccess = response.public === true;
      externalSharing = response.externalSharing !== false;
      offers = response.offers;
      grantees = response.grantees;
      rememberScopeLabels(response.labels);
      loaded = true;
    }
  } catch (e) {
    error = errMessage(e, "Could not load permissions.");
  } finally {
    busy = false;
    if (dialog.isConnected) draw();
  }
}

export const shareButton = (target: Shareable): TemplateResult =>
  html`<button class="btn" type="button" @click=${() => void openShare(target)}>
    ${icon(Share2, 15)}<span>Share</span>
  </button>`;
