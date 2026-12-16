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
import { Building2, Globe, Lock, Search, Share2, X } from "lucide";
import { isSharedScopeId } from "./core-bridge";
import { api } from "./core-fetch";
import { closeFormMenus, menuSelect } from "./ui";
import { icon } from "./icons";
import { loadPersonas, personaById, personaGlyph, personaSeeds } from "./personas";
import { ensureContexts, scopeGlyph, scopeTitle } from "./contexts";
import { isOpaquePersonId, rememberScopeLabels, scopeName, scopePerson, scopePersonLabel } from "./scope-labels";
import { errMessage, swallowAs } from "../../chassis/src/errors";
import {
  createTeamDirectory,
  peopleResults,
  peopleSearch,
  scopeAvatarTpl,
  teamToMatch,
  type DirectoryMatch,
  type TeamMatch,
} from "./people-results";
import { credentialExposureMessage, exposureConfirmTpl, updatePersonaAccess } from "./bot-pickers";
import { personaRoleMenuOptions, type PersonaAccessInput, type PersonaRole } from "./bot-types";
import { appState } from "./shell-state";
import { COPY_STATUS } from "./cron-delivery";

interface Grant {
  scope: string;
  permission: "read" | "write";
  status?: "on" | "paused" | "edited";
}

const isOrgGrant = (grant: Grant): boolean => isOrgScope(grant.scope);

interface Shareable {
  type: "deploy" | "cron" | "skill" | "file" | "meeting" | "bot";
  id: string;
  title: string;
  owner?: string;
}

const NOUN = { deploy: "app", cron: "cron", skill: "skill", file: "file", meeting: "meeting", bot: "bot" };

const grantOf = (entry: PersonaAccessInput): Grant => ({
  scope: entry.scopeId,
  permission: entry.role === "read" ? "read" : "write",
});

function personaGrantsOf(access: PersonaAccessInput[]): Grant[] {
  return access.filter((entry) => entry.role !== "owner").map(grantOf);
}

export function disambiguateScopeLabels(
  entries: ReadonlyArray<{ scope: string; label: string }>,
): ReadonlyMap<string, string> {
  const counts = new Map<string, number>();
  for (const { label } of entries) counts.set(label, (counts.get(label) ?? 0) + 1);
  const rows = entries.map(({ scope, label }) => {
    if (!scope.startsWith("personal:") || (counts.get(label) ?? 0) <= 1) return { scope, label, person: "", tag: "" };
    const person = scopePerson(scope);
    if (!person) return { scope, label, person: "", tag: "" };
    const tag = !isOpaquePersonId(person) && person.toLowerCase() !== label.toLowerCase() ? person : person.slice(-6);
    return { scope, label, person, tag };
  });
  const tagCounts = new Map<string, number>();
  for (const { label, tag } of rows)
    if (tag) tagCounts.set(`${label}\0${tag}`, (tagCounts.get(`${label}\0${tag}`) ?? 0) + 1);
  return new Map(
    rows.map(({ scope, label, person, tag }) => {
      if (!tag) return [scope, label];
      return [scope, `${label} (${(tagCounts.get(`${label}\0${tag}`) ?? 0) > 1 ? person : tag})`];
    }),
  );
}

export function scopeIdentity(scope: string, fallbackLabel?: string | null): { avatar: TemplateResult; label: string } {
  if (isOrgScope(scope)) {
    const name = orgDisplayName(appState.me?.companyName);
    return { avatar: scopeAvatarTpl(scope, name), label: name };
  }
  if (scope.startsWith("personal:")) {
    const name = fallbackLabel?.trim() || scopePersonLabel(scope);
    return { avatar: scopeAvatarTpl(scope, name), label: name };
  }
  if (scope.startsWith("persona:")) {
    const id = scope.slice("persona:".length);
    return {
      avatar: html`<span class="project-member-avatar" aria-hidden="true">${personaGlyph(id, 18)}</span>`,
      label: personaById(id)?.name ?? "Bot",
    };
  }
  if (scope.startsWith("team:")) {
    const name = fallbackLabel?.trim() || scopeName(scope) || `Team ${scope.slice("team:".length)}`;
    return { avatar: scopeAvatarTpl(scope, name), label: name };
  }
  if (isSharedScopeId(scope)) {
    return {
      avatar: html`<span class="project-member-avatar" aria-hidden="true"
        >${icon(scopeGlyph(scope, fallbackLabel ?? null), 16)}</span
      >`,
      label: scopeTitle(scope, fallbackLabel ?? null),
    };
  }
  const name = fallbackLabel?.trim() || scope;
  return { avatar: scopeAvatarTpl(scope, name), label: name };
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
  let pendingExposure: { message: string; confirmLabel: string; run: () => Promise<void> } | null = null;
  const person = (scope: string): string => (scope.startsWith("personal:") ? scopePerson(scope) : scope);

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
  let chatOnly = false;
  let botAccess: PersonaAccessInput[] = [];
  const fetchBot = async (personaId: string) => {
    const { persona } = await api<{ persona: { role: PersonaRole; access?: PersonaAccessInput[] } }>(
      `/api/personas/${encodeURIComponent(personaId)}`,
    );
    return { access: persona.access ?? [], role: persona.role };
  };
  const rememberBotAccess = (entries: readonly PersonaAccessInput[]) => {
    const botLabels: Record<string, string> = {};
    const botNames: Record<string, string> = {};
    for (const entry of entries) {
      const label = entry.label?.trim();
      if (!label) continue;
      if (entry.scopeId.startsWith("personal:")) botNames[entry.scopeId] = label;
      else if (entry.scopeId.startsWith("channel:") || entry.scopeId.startsWith("team:"))
        botLabels[entry.scopeId] = label;
    }
    rememberScopeLabels(botLabels, botNames);
  };
  const botRoleOf = (scope: string): PersonaRole => botAccess.find((entry) => entry.scopeId === scope)?.role ?? "read";
  const updateBotShare = async (scope: string, value: string, confirmed = false): Promise<Grant[]> => {
    if (chatOnly) {
      const response = await api<{ access: PersonaAccessInput[] }>(`/api/personas/${encodeURIComponent(id)}/access`, {
        method: "PUT",
        body: JSON.stringify({ chatBot: scope.slice("persona:".length) }),
      });
      botAccess = response.access;
      return personaGrantsOf(botAccess);
    }
    const next = await updatePersonaAccess(
      id,
      fetchBot,
      (current) => {
        const target =
          scope !== "org"
            ? scope
            : (current.find((entry) => isOrgScope(entry.scopeId))?.scopeId ?? `org:${appState.me?.org ?? "default"}`);
        if (value === "none") return current.filter((entry) => entry.scopeId !== target);
        let role: PersonaRole;
        if (isSharedScopeId(target)) role = "read";
        else if (value === "owner") role = "owner";
        else if (value === "write" || value === "manage") role = "write";
        else role = "read";
        const prev = current.find((entry) => entry.scopeId === target);
        const updated: PersonaAccessInput = {
          scopeId: target,
          role,
          ...(prev?.label ? { label: prev.label } : {}),
          ...(prev?.pinned ? { pinned: true } : {}),
        };
        return prev ? current.map((entry) => (entry.scopeId === target ? updated : entry)) : [...current, updated];
      },
      confirmed,
    );
    if (next) {
      botAccess = next;
      rememberBotAccess(botAccess);
    }
    return personaGrantsOf(botAccess);
  };
  type ShareResponse = {
    owner?: string;
    public?: boolean;
    externalSharing?: boolean;
    offers?: typeof offers;
    grantees: Grant[];
    labels?: Record<string, string>;
    names?: Record<string, string>;
    invitation?: { emailProblem?: string };
  };
  const applyShareResponse = (response: ShareResponse) => {
    if (response.owner) owner = response.owner;
    publicAccess = response.public === true;
    if (response.externalSharing !== undefined) externalSharing = response.externalSharing !== false;
    if (response.offers) offers = response.offers;
    grantees = response.grantees;
    rememberScopeLabels(response.labels, response.names);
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
        await loadPersonas();
        hooks.onChange?.();
      } else {
        const response = await api<ShareResponse>(endpoint, {
          method: "POST",
          body: JSON.stringify({ ...(email ? { email } : { scope }), access: value }),
        });
        applyShareResponse(response);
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
  const ownerScopes = (): string[] => {
    if (!loaded) return [];
    if (type === "bot") return botAccess.filter((entry) => entry.role === "owner").map((entry) => entry.scopeId);
    return owner ? [owner] : [];
  };
  const orgOwned = (): boolean => ownerScopes().some(isOrgScope);
  const orgGrant = (): Grant | undefined => grantees.find(isOrgGrant);
  const generalAccess = (): GeneralAccess => generalAccessOf({ public: publicAccess, grantees, owners: ownerScopes() });
  const post = async (body: Record<string, unknown>, confirmed = false) => {
    if (type === "bot") {
      grantees = await updateBotShare(String(body.scope ?? "org"), String(body.access ?? "read"), confirmed);
      hooks.onChange?.();
      return;
    }
    applyShareResponse(await api<ShareResponse>(endpoint, { method: "POST", body: JSON.stringify(body) }));
    hooks.onChange?.();
  };
  const changeGeneral = async (next: GeneralAccess, confirmed = false) => {
    if (
      busy ||
      orgOwned() ||
      next === generalAccess() ||
      (next === "public" && (!offers.public || !externalSharing)) ||
      (publicAccess && !offers.public)
    )
      return;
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
  const teamDir = createTeamDirectory({ memberOnly: type !== "bot" });
  const people = peopleSearch(
    async (term) => {
      error = "";
      const bots = type === "bot" ? personaSeeds().filter((p) => p.scopeId !== `persona:${id}`) : [];
      const [response, matchedTeams, contexts] = chatOnly
        ? ([{ matches: [] }, [], []] as const)
        : await Promise.all([
            api<{ matches?: DirectoryMatch[] }>(`/api/directory/resolve?q=${encodeURIComponent(term)}`),
            teamDir.match(term).catch(swallowAs("share dialog: teams", [] as TeamMatch[])),
            ensureContexts(),
          ]);
      const lower = term.toLowerCase();
      const teamMatches = matchedTeams.map(teamToMatch);
      const places = [...contexts, ...bots]
        .filter((c) => c.kind !== "personal" && c.name?.toLowerCase().includes(lower))
        .map((c) => ({ principalId: c.scopeId, scopeId: c.scopeId, displayName: c.name!, type: "context" }));
      const owned = new Set(ownerScopes());
      return [...teamMatches, ...(response.matches ?? []), ...places].filter(
        (match) => !owned.has(match.scopeId) && !grantees.some((grant) => grant.scope === match.scopeId),
      );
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
    if (
      ownerScopes().some((scope) => person(scope).toLowerCase() === email) ||
      grantees.some((g) => person(g.scope).toLowerCase() === email)
    )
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
    if (chatOnly) return html`<span class="permission-owner">${value === "write" ? "Can edit" : "Can chat"}</span>`;
    const options =
      type === "bot"
        ? personaRoleMenuOptions({ scopeId: scopeForRole, removable })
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
  const connections = (scope: string) => {
    const ids = scope.startsWith("persona:") ? personaById(scope.slice(8))?.chatBots : undefined;
    return ids?.length
      ? html`<span class="permission-bot-links" tabindex="0" aria-label="Can chat with"
          >${ids.map((id) => html`<span title=${personaById(id)?.name ?? ""} aria-label=${personaById(id)?.name ?? ""}>${personaGlyph(id, 18)}</span>`)}</span
        >`
      : nothing;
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
                          ${scopeAvatarTpl(selected.scopeId, selected.displayName, selected.avatarUrl)}<span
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
                                const chosen = selected;
                                if (chosen.scopeId.startsWith("personal:"))
                                  rememberScopeLabels(undefined, { [chosen.scopeId]: chosen.displayName });
                                else if (chosen.scopeId.startsWith("team:") || chosen.scopeId.startsWith("channel:"))
                                  rememberScopeLabels({ [chosen.scopeId]: chosen.displayName });
                                void change(chosen.scopeId, chosen.email ? "view" : access, chosen.email);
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
                            aria-label=${chatOnly ? "Add bots" : "Add people"}
                            placeholder=${chatOnly ? "Add bots by name" : `Add ${type === "bot" ? "people, bots, teams, or channels" : "people, teams, or channels"} by ${offers.email ? "name or email" : "name"}`}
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
                        ${!people.searching && people.searched && !people.matches.length && !emailCandidate() ? html`<p class="permission-note">No additional ${chatOnly ? "bots" : "people"} found.</p>` : nothing}
                      </form>`
                }
              </div>`
            : nothing
        }
        <div class="permission-section-label">People with access</div>
        <div class="project-member-list">
          ${(() => {
            const owners = ownerScopes().map((scope) => ({ scope, ...scopeIdentity(scope) }));
            const rows = grantees
              .filter((grant) => !offers.org || generalAccess() !== "org" || !isOrgGrant(grant))
              .map((grant) => ({ grant, ...scopeIdentity(grant.scope) }));
            const shownByScope = disambiguateScopeLabels([
              ...owners.map(({ scope, label }) => ({ scope, label })),
              ...rows.map(({ grant, label }) => ({ scope: grant.scope, label })),
            ]);
            return html`${owners.map(({ scope, avatar, label }) => {
              const shown = shownByScope.get(scope) ?? label;
              return html`<div class="permission-row">
                ${avatar}<span class="permission-person-label" dir="auto">${shown}</span>${connections(scope)}<span
                  class="permission-owner"
                  >Owner</span
                >
              </div>`;
            })}${rows.map(({ grant, avatar, label }) => {
              const shown = shownByScope.get(grant.scope) ?? label;
              const nonBotRole = grant.permission === "write" ? "manage" : "view";
              const roleValue = type === "bot" ? botRoleOf(grant.scope) : nonBotRole;
              return html`<div class="permission-row">
                ${avatar}<span class="permission-person-label" dir="auto">${shown}</span
                >${connections(grant.scope)}${grant.status ? html`<span class="badge">${COPY_STATUS[grant.status].label}</span>` : nothing}${permissionMenu(
                  roleValue,
                  `Access for ${shown}`,
                  (value) => void change(grant.scope, value),
                  true,
                  grant.scope,
                )}
              </div>`;
            })}`;
          })()}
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
                      <fieldset
                        class="permission-control general-access-control"
                        ?disabled=${busy || orgOwned() || (publicAccess && !offers.public)}
                      >
                        ${menuSelect({
                          value: generalAccess(),
                          ariaLabel: "General access",
                          className: "general-access-menu",
                          options: [
                            { value: "restricted", label: "Restricted" },
                            { value: "org", label: orgName() },
                            ...(offers.public || publicAccess
                              ? [
                                  {
                                    value: "public",
                                    label: "Anyone with the link",
                                    ...(offers.public && !externalSharing
                                      ? { disabledHint: "An org admin must turn on external app sharing first." }
                                      : {}),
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
                      if (grant) {
                        const nonBotRole = grant.permission === "write" ? "manage" : "view";
                        return permissionMenu(
                          type === "bot" ? botRoleOf(grant.scope) : nonBotRole,
                          `Access for ${orgName()}`,
                          (value) => void change(grant.scope, value),
                          false,
                          grant.scope,
                        );
                      }
                      return orgOwned() && generalAccess() === "org"
                        ? html`<span class="permission-owner">Owner</span>`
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
    if (type === "bot") {
      const bot = await fetchBot(id);
      chatOnly = bot.role !== "owner";
      botAccess = bot.access;
      rememberBotAccess(botAccess);
      publicAccess = false;
      externalSharing = false;
      offers = { org: !chatOnly, manage: !chatOnly, email: false, public: false };
      grantees = personaGrantsOf(botAccess);
      loaded = true;
    } else {
      applyShareResponse(await api<ShareResponse>(endpoint));
      loaded = true;
    }
  } catch (e) {
    error = errMessage(e, "Could not load permissions.");
  } finally {
    busy = false;
    if (dialog.isConnected) draw();
  }
}

export const shareButton = (target: Shareable, hooks?: Parameters<typeof openShare>[1]): TemplateResult =>
  html`<button class="btn" type="button" @click=${() => void openShare(target, hooks)}>
    ${icon(Share2, 15)}<span>Share</span>
  </button>`;
