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
import { api, isSharedScopeId } from "./core-bridge";
import { avatarTpl, closeFormMenus, menuSelect } from "./ui";
import { icon } from "./icons";
import { ensureContexts, scopeGlyph, scopeTitle } from "./contexts";
import { rememberScopeLabels, scopePerson, scopePersonLabel } from "./scope-labels";
import { errMessage } from "../../chassis/src/errors";
import { isUuid } from "../../chassis/src/uuid";
import { peopleResults, peopleSearch, type DirectoryMatch } from "./people-results";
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
  owner?: string;
}

interface PersonaAccessEntry {
  scopeId: string;
  role: "owner" | "write" | "read";
  label?: string;
  pinned?: boolean;
}

const NOUN = { deploy: "app", cron: "cron", skill: "skill", file: "file", bot: "bot" };

const grantOf = (entry: PersonaAccessEntry): Grant => ({
  scope: entry.scopeId,
  permission: entry.role === "read" ? "read" : "write",
});

function personaGrantsOf(access: PersonaAccessEntry[]): Grant[] {
  return access.filter((entry) => entry.role !== "owner").map(grantOf);
}

export function disambiguateScopeLabels(
  entries: ReadonlyArray<{ scope: string; label: string }>,
): ReadonlyMap<string, string> {
  const byLabel = new Map<string, string[]>();
  for (const { scope, label } of entries) {
    const group = byLabel.get(label) ?? [];
    group.push(scope);
    byLabel.set(label, group);
  }
  const out = new Map<string, string>();
  for (const [label, scopes] of byLabel) {
    if (scopes.length <= 1) {
      for (const scope of scopes) out.set(scope, label);
      continue;
    }
    const candidates = scopes.map((scope) => {
      const person = scope.startsWith("personal:") ? scopePerson(scope) : "";
      const readable = person && !person.includes(":") && !isUuid(person);
      return { scope, person, readable };
    });
    const opaque = candidates.filter(
      (c) => c.person && (!c.readable || c.person.toLowerCase() === label.toLowerCase()),
    );
    let suffixLen = 6;
    while (
      opaque.length > 1 &&
      new Set(opaque.map((c) => c.person.slice(-suffixLen))).size < new Set(opaque.map((c) => c.person)).size
    ) {
      suffixLen += 4;
    }
    for (const { scope, person, readable } of candidates) {
      if (!person) {
        out.set(scope, label);
      } else if (readable && person.toLowerCase() !== label.toLowerCase()) {
        out.set(scope, `${label} (${person})`);
      } else {
        out.set(scope, `${label} (${person.slice(-suffixLen)})`);
      }
    }
  }
  return out;
}

export function scopeIdentity(scope: string, fallbackLabel?: string | null): { avatar: TemplateResult; label: string } {
  if (isOrgScope(scope)) {
    const name = orgDisplayName(appState.me?.companyName);
    return {
      avatar: html`<span class="project-member-avatar" aria-hidden="true">${icon(Building2, 16)}</span>`,
      label: name,
    };
  }
  if (scope.startsWith("personal:")) {
    const name = fallbackLabel?.trim() || scopePersonLabel(scope);
    return { avatar: avatarTpl({ key: scope, name }), label: name };
  }
  if (scope.startsWith("team:")) {
    const name = fallbackLabel?.trim() || `Team ${scope.slice("team:".length)}`;
    return { avatar: avatarTpl({ key: scope, name }), label: name };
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
  return { avatar: avatarTpl({ key: scope, name }), label: name };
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
  let access = "view";
  let selected: (DirectoryMatch & { email?: string }) | null = null;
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
  let botAccess: PersonaAccessEntry[] = [];
  const resolveBotScope = (scope: string): string => {
    if (scope !== "org") return scope;
    const existing = botAccess.find((e) => isOrgScope(e.scopeId));
    if (existing) return existing.scopeId;
    return `org:${appState.me?.org ?? "default"}`;
  };
  const rememberBotAccess = (entries: readonly PersonaAccessEntry[]) => {
    const botLabels: Record<string, string> = {};
    const botNames: Record<string, string> = {};
    for (const entry of entries) {
      const label = entry.label?.trim();
      if (!label) continue;
      if (entry.scopeId.startsWith("personal:")) botNames[entry.scopeId] = label;
      else if (entry.scopeId.startsWith("channel:")) botLabels[entry.scopeId] = label;
    }
    rememberScopeLabels(botLabels, botNames);
  };
  const updateBotShare = async (scope: string, value: string): Promise<Grant[]> => {
    const target = resolveBotScope(scope);
    const isChannelOrGroup = target.startsWith("channel:") || target.startsWith("group:");
    let next: PersonaAccessEntry[];
    if (value === "none") {
      next = botAccess.filter((entry) => entry.scopeId !== target);
    } else {
      const role: PersonaAccessEntry["role"] = isChannelOrGroup || value !== "manage" ? "read" : "write";
      const prev = botAccess.find((entry) => entry.scopeId === target);
      const keptRole = prev?.role === "owner" && role === "write" ? "owner" : role;
      const updated: PersonaAccessEntry = {
        scopeId: target,
        role: keptRole,
        ...(prev?.pinned ? { pinned: true } : {}),
      };
      next = prev ? botAccess.map((entry) => (entry.scopeId === target ? updated : entry)) : [...botAccess, updated];
    }
    const response = await api<{ access?: PersonaAccessEntry[] }>(`/api/personas/${encodeURIComponent(id)}/access`, {
      method: "PUT",
      body: JSON.stringify({
        access: next.map(({ scopeId, role, pinned }) => ({ scopeId, role, ...(pinned ? { pinned } : {}) })),
      }),
    });
    botAccess = response.access ?? next;
    rememberBotAccess(botAccess);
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
  const change = async (scope: string, value: string, email?: string) => {
    if (busy) return;
    closeFormMenus();
    busy = true;
    error = "";
    draw();
    try {
      if (type === "bot") {
        grantees = await updateBotShare(scope, value);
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
      error = errMessage(e, "Could not update permissions.");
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
  const post = async (body: Record<string, unknown>) => {
    if (type === "bot") {
      grantees = await updateBotShare(String(body.scope ?? "org"), String(body.access ?? "view"));
      hooks.onChange?.();
      return;
    }
    applyShareResponse(await api<ShareResponse>(endpoint, { method: "POST", body: JSON.stringify(body) }));
    hooks.onChange?.();
  };
  const changeGeneral = async (next: GeneralAccess) => {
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
      if (next === "public") await post({ public: true });
      else {
        if (publicAccess) await post({ public: false });
        const grant = orgGrant();
        if (next === "org" && !grant) await post({ scope: "org", access: "view" });
        if (next === "restricted" && grant) await post({ scope: grant.scope, access: "none" });
      }
    } catch (e) {
      error = errMessage(e, "Could not update general access.");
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
      const places = contexts
        .filter((c) => c.kind !== "personal" && c.name?.toLowerCase().includes(term.toLowerCase()))
        .map((c) => ({ principalId: c.scopeId, scopeId: c.scopeId, displayName: c.name!, type: "context" }));
      const owned = new Set(ownerScopes());
      return [...(response.matches ?? []), ...places]
        .filter((match) => !owned.has(match.scopeId) && !grantees.some((grant) => grant.scope === match.scopeId))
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
    if (
      ownerScopes().some((scope) => person(scope).toLowerCase() === email) ||
      grantees.some((g) => person(g.scope).toLowerCase() === email)
    )
      return null;
    if (people.matches.some((m) => m.principalId.toLowerCase() === email)) return null;
    return email;
  };

  const permissionMenu = (value: string, label: string, update: (value: string) => void, removable = false) =>
    html`<fieldset class="permission-control" ?disabled=${busy}>
      ${menuSelect({
        value,
        ariaLabel: label,
        options: [
          { value: "view", label: "Can view" },
          ...(offers.manage ? [{ value: "manage", label: "Can manage" }] : []),
          ...(removable ? [{ value: "none", label: "Remove access" }] : []),
        ],
        onSelect: (next) => {
          if (next) update(next);
        },
      })}
    </fieldset>`;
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
                          ${avatarTpl({
                            key: selected.principalId,
                            name: selected.displayName,
                            avatarUrl: selected.avatarUrl,
                          })}<span class="permission-person-label"
                            >${selected.displayName}<small>${selected.principalId}</small></span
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
                              : permissionMenu(access, "New person's access", (value) => {
                                  access = value;
                                  draw();
                                })
                          }<button
                            class="btn primary"
                            ?disabled=${busy}
                            @click=${() => {
                              if (selected) {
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
                            placeholder=${offers.email ? "Add people or channels by name or email" : "Add people or channels by name"}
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
          ${(() => {
            const owners = ownerScopes().map((scope) => ({ scope, ...scopeIdentity(scope) }));
            const rows = grantees
              .filter((grant) => generalAccess() !== "org" || !isOrgGrant(grant))
              .map((grant) => ({ grant, ...scopeIdentity(grant.scope) }));
            const shownByScope = disambiguateScopeLabels([
              ...owners.map(({ scope, label }) => ({ scope, label })),
              ...rows.map(({ grant, label }) => ({ scope: grant.scope, label })),
            ]);
            return html`${owners.map(({ scope, avatar, label }) => {
              const shown = shownByScope.get(scope) ?? label;
              return html`<div class="permission-row">
                ${avatar}<span class="permission-person-label" dir="auto">${shown}</span
                ><span class="permission-owner">Owner</span>
              </div>`;
            })}${rows.map(({ grant, avatar, label }) => {
              const shown = shownByScope.get(grant.scope) ?? label;
              return html`<div class="permission-row">
                ${avatar}<span class="permission-person-label" dir="auto">${shown}</span
                >${grant.status ? html`<span class="badge">${COPY_STATUS[grant.status].label}</span>` : nothing}${permissionMenu(
                  grant.permission === "write" ? "manage" : "view",
                  `Access for ${shown}`,
                  (value) => void change(grant.scope, value),
                  true,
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
                      if (grant)
                        return permissionMenu(
                          grant.permission === "write" ? "manage" : "view",
                          `Access for ${orgName()}`,
                          (value) => void change(grant.scope, value),
                        );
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
      const response = await api<{ persona: { access?: PersonaAccessEntry[] } }>(
        `/api/personas/${encodeURIComponent(id)}`,
      );
      botAccess = response.persona.access ?? [];
      rememberBotAccess(botAccess);
      publicAccess = false;
      externalSharing = false;
      offers = { org: true, manage: true, email: false, public: false };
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
