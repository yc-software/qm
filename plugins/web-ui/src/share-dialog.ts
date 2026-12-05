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
import { repeat } from "lit/directives/repeat.js";
import {
  ArrowDown,
  ArrowUp,
  Building2,
  Check,
  CornerDownLeft,
  Globe,
  Link,
  Lock,
  Mail,
  Search,
  Share2,
  X,
  type IconNode,
} from "lucide";
import { api, type CoreContext } from "./core-bridge";
import { avatarTpl, closeFormMenus, menuSelect } from "./ui";
import { icon } from "./icons";
import { tip } from "./tooltip";
import { ensureContexts, scopeGlyph, scopeTitle } from "./contexts";
import { friendlyPrincipal } from "./app-view";
import { rememberScopeLabels, scopePerson } from "./scope-labels";
import { errMessage, swallow } from "../../chassis/src/errors";
import type { DirectoryMatch } from "./people-results";
import { appState } from "./shell-state";
import { COPY_STATUS } from "./cron-delivery";
import { deepLinkPath, UI_BASE } from "./deep-link";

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
  role: "owner" | "write" | "read";
  pinned?: boolean;
  label?: string;
  avatarUrl?: string;
}

interface Known {
  name: string;
  avatarUrl?: string;
}

interface Offers {
  org: boolean;
  manage: boolean;
  email: boolean;
  public: boolean;
}

interface ShareView {
  public?: boolean;
  externalSharing?: boolean;
  grantees: Grant[];
  labels?: Record<string, string>;
  people?: Record<string, Known>;
  url?: string;
  target?: { scope: string };
  invitation?: { emailProblem?: string };
}

interface Candidate {
  scope: string;
  name: string;
  detail: string;
  avatarUrl?: string;
  glyph?: IconNode;
  email?: string;
}

const NOUN = { deploy: "app", cron: "cron", skill: "skill", file: "file", bot: "bot" };
const LINK_VIEW = { deploy: "apps", cron: "crons", skill: "skills", file: "files", bot: "personas" };
const GENERAL_GLYPH = { restricted: Lock, org: Building2, public: Globe };
const permissionOf = (access: string): Grant["permission"] => (access === "manage" ? "write" : "read");
const accessOf = (grant: Grant): string => (grant.permission === "write" ? "manage" : "view");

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
  const endpoint = `/api/shares/${type}/${encodeURIComponent(id)}`;
  const people = new Map<string, Known>();
  const fresh = new Set<string>();
  const leaving = new Set<string>();
  let grantees: Grant[] = [];
  let botAccess: PersonaAccessEntry[] = [];
  let publicAccess = false;
  let externalSharing = true;
  let offers: Offers = { org: true, manage: true, email: true, public: true };
  let link = new URL(deepLinkPath(UI_BASE, LINK_VIEW[type], null, null, id), location.origin).href;
  let linkShown = false;
  let copied = false;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let contexts: CoreContext[] = [];
  let matches: Candidate[] = [];
  let query = "";
  let role = "view";
  let active = 0;
  let stale = false;
  let eager = false;
  let shownSearching = false;
  let searchSequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading = true;
  let saving = 0;
  let work: Promise<void> = Promise.resolve();
  let error = "";
  if (appState.me?.displayName) people.set(appState.me.personalScope, { name: appState.me.displayName });

  const principal = (scope: string): string => (scope.startsWith("personal:") ? scopePerson(scope) : scope);
  const orgName = (): string => orgDisplayName(appState.me?.companyName);
  const orgGrant = (): Grant | undefined => grantees.find(isOrgGrant);
  const generalAccess = (): GeneralAccess => generalAccessOf({ public: publicAccess, grantees });
  const hasAccess = (scope: string): boolean =>
    scope === owner || grantees.some((grant) => grant.scope === scope && !leaving.has(scope));
  const placeName = (scope: string, name?: string | null): string => {
    const shown = scopeTitle(scope, name);
    return shown.startsWith("#") ? shown.slice(1) : shown;
  };
  const placeDetail = (scope: string): string => {
    if (contexts.find((context) => context.scopeId === scope)?.project) return "Project members";
    if (scope.startsWith("channel:")) return "Everyone in the channel";
    return scope.startsWith("group:") ? "Everyone in the group" : "";
  };
  const nameOf = (scope: string): string => {
    if (isOrgScope(scope)) return orgName();
    if (!scope.startsWith("personal:")) return placeName(scope);
    return people.get(scope)?.name ?? friendlyPrincipal(principal(scope));
  };
  const detailOf = (scope: string): string => {
    if (isOrgScope(scope)) return "";
    if (!scope.startsWith("personal:")) return placeDetail(scope);
    const address = principal(scope);
    return address.includes("@") && address !== nameOf(scope) ? address : "";
  };
  const glyphMark = (glyph: IconNode): TemplateResult =>
    html`<span class="project-member-avatar" aria-hidden="true">${icon(glyph, 15)}</span>`;
  const markOf = (scope: string): TemplateResult => {
    if (isOrgScope(scope)) return glyphMark(Building2);
    if (!scope.startsWith("personal:")) return glyphMark(scopeGlyph(scope));
    return avatarTpl({ key: scope, name: nameOf(scope), avatarUrl: people.get(scope)?.avatarUrl });
  };

  const resetSearch = (): void => {
    clearTimeout(timer);
    searchSequence++;
    query = "";
    matches = [];
    stale = false;
    eager = false;
    active = 0;
  };
  const close = (): void => {
    clearTimeout(timer);
    clearTimeout(copiedTimer);
    searchSequence++;
    closeFormMenus();
    dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
    void work.finally(() => hooks.onClose?.());
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (closeFormMenus()) return;
    if (query) {
      resetSearch();
      draw();
      return;
    }
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    if (closeFormMenus()) return;
    close();
  });

  const resolveBotScope = (scope: string): string => {
    if (scope !== "org") return scope;
    const existing = botAccess.find((e) => isOrgScope(e.scopeId));
    if (existing) return existing.scopeId;
    return `org:${appState.me?.org ?? "default"}`;
  };
  const updateBotShare = async (scope: string, value: string): Promise<Grant[]> => {
    const target = resolveBotScope(scope);
    const isChannelOrGroup = target.startsWith("channel:") || target.startsWith("group:");
    let next: PersonaAccessEntry[];
    if (value === "none") {
      next = botAccess.filter((entry) => entry.scopeId !== target);
    } else {
      const nextRole: PersonaAccessEntry["role"] = isChannelOrGroup || value !== "manage" ? "read" : "write";
      const prev = botAccess.find((entry) => entry.scopeId === target);
      const keptRole = prev?.role === "owner" && nextRole === "write" ? "owner" : nextRole;
      const updated: PersonaAccessEntry = {
        scopeId: target,
        role: keptRole,
        ...(prev?.pinned ? { pinned: true } : {}),
      };
      next = prev ? botAccess.map((entry) => (entry.scopeId === target ? updated : entry)) : [...botAccess, updated];
    }
    await api(`/api/personas/${encodeURIComponent(id)}/access`, {
      method: "PUT",
      body: JSON.stringify({
        access: next.map(({ scopeId, role: entryRole, pinned }) => ({
          scopeId,
          role: entryRole,
          ...(pinned ? { pinned } : {}),
        })),
      }),
    });
    botAccess = next;
    return personaGrantsOf(botAccess, owner);
  };

  const adopt = (view: ShareView): void => {
    publicAccess = view.public === true;
    grantees = view.grantees;
    rememberScopeLabels(view.labels);
    for (const [scope, known] of Object.entries(view.people ?? {})) people.set(scope, known);
    if (view.url) link = view.url;
  };
  const load = async (): Promise<() => void> => {
    if (type === "bot") {
      const response = await api<{ persona: { access?: PersonaAccessEntry[] } }>(
        `/api/personas/${encodeURIComponent(id)}`,
      );
      return () => {
        botAccess = response.persona.access ?? [];
        for (const { scopeId, label, avatarUrl } of botAccess) {
          if (!label) continue;
          if (scopeId.startsWith("personal:"))
            people.set(scopeId, { name: label, ...(avatarUrl ? { avatarUrl } : {}) });
          else rememberScopeLabels({ [scopeId]: label });
        }
        externalSharing = false;
        offers = { org: true, manage: true, email: false, public: false };
        grantees = personaGrantsOf(botAccess, owner);
      };
    }
    const view = await api<ShareView & { offers: Offers }>(endpoint);
    return () => {
      externalSharing = view.externalSharing !== false;
      offers = view.offers;
      adopt(view);
    };
  };
  const send = async (body: {
    scope?: string;
    email?: string;
    access?: string;
    public?: boolean;
  }): Promise<() => void> => {
    if (type === "bot") {
      const next = await updateBotShare(body.scope ?? "org", body.access ?? "view");
      return () => {
        grantees = next;
      };
    }
    const view = await api<ShareView>(endpoint, { method: "POST", body: JSON.stringify(body) });
    const asked = body.email ? `personal:${body.email}` : body.scope;
    const landed = view.target?.scope;
    if (asked && landed && landed !== asked) {
      const known = people.get(asked);
      if (known) people.set(landed, known);
      if (fresh.delete(asked)) fresh.add(landed);
    }
    if (view.invitation?.emailProblem)
      error = `Access granted, but no invitation email was sent: ${view.invitation.emailProblem}`;
    else if (
      landed?.startsWith("personal:") &&
      body.access !== "none" &&
      !view.grantees.some((g) => g.scope === landed)
    )
      error = `${nameOf(landed)} could not be added.`;
    return () => adopt(view);
  };
  const mutate = (optimistic: () => void, request: () => Promise<() => void>, failure: string): void => {
    closeFormMenus();
    optimistic();
    saving++;
    error = "";
    draw();
    work = work.then(async () => {
      try {
        const settle = await request();
        if (saving === 1) settle();
        hooks.onChange?.();
      } catch (e) {
        error = errMessage(e, failure);
        const restore = await load().catch((reloadError: unknown) => {
          error = `${error} ${errMessage(reloadError, "Could not reload permissions.")}`;
        });
        if (saving === 1) restore?.();
      } finally {
        saving--;
        if (!saving) leaving.clear();
        if (dialog.isConnected) draw();
      }
    });
  };
  const setAccess = (scope: string, value: string): void => {
    mutate(
      () => {
        if (value === "none") leaving.add(scope);
        else grantees = grantees.map((g) => (g.scope === scope ? { ...g, permission: permissionOf(value) } : g));
      },
      () => send({ scope, access: value }),
      "Could not update permissions.",
    );
    if (value === "none") dialog.querySelector<HTMLInputElement>("#app-people-query")?.focus();
  };
  const add = (candidate: Candidate): void => {
    if (loading || hasAccess(candidate.scope)) return;
    const access = candidate.email ? "view" : role;
    people.set(candidate.scope, {
      name: candidate.name,
      ...(candidate.avatarUrl ? { avatarUrl: candidate.avatarUrl } : {}),
    });
    resetSearch();
    fresh.add(candidate.scope);
    mutate(
      () => {
        leaving.delete(candidate.scope);
        grantees = [
          ...grantees.filter((grant) => grant.scope !== candidate.scope),
          { scope: candidate.scope, permission: permissionOf(access) },
        ];
      },
      () => send({ ...(candidate.email ? { email: candidate.email } : { scope: candidate.scope }), access }),
      "Could not update permissions.",
    );
    dialog.querySelector<HTMLInputElement>("#app-people-query")?.focus();
  };
  const changeGeneral = (next: GeneralAccess): void => {
    const current = generalAccess();
    if (next === current || (next === "public" && !externalSharing)) return;
    const wasPublic = publicAccess;
    const grant = orgGrant();
    mutate(
      () => {
        publicAccess = next === "public";
        if (next === "org" && !grant) grantees = [...grantees, { scope: "org", permission: "read" }];
        if (next === "restricted") grantees = grantees.filter((g) => !isOrgGrant(g));
      },
      async () => {
        if (next === "public") return send({ public: true });
        let settle = (): void => undefined;
        if (wasPublic) settle = await send({ public: false });
        if (next === "org" && !grant) settle = await send({ scope: "org", access: "view" });
        if (next === "restricted" && grant) settle = await send({ scope: grant.scope, access: "none" });
        return settle;
      },
      "Could not update general access.",
    );
  };

  const search = async (): Promise<void> => {
    const sequence = ++searchSequence;
    const term = query.trim();
    const needle = term.toLowerCase();
    try {
      const response = await api<{ matches?: DirectoryMatch[] }>(
        `/api/directory/resolve?q=${encodeURIComponent(term)}`,
      );
      if (sequence !== searchSequence || !dialog.isConnected) return;
      const found: Candidate[] = (response.matches ?? []).map((match) => ({
        scope: match.scopeId,
        name: match.displayName,
        detail: match.principalId.includes("@") ? match.principalId : "",
        ...(match.avatarUrl ? { avatarUrl: match.avatarUrl } : {}),
      }));
      const places: Candidate[] = contexts
        .filter((context) => context.kind !== "personal")
        .map((context) => ({
          scope: context.scopeId,
          name: placeName(context.scopeId, context.name),
          detail: placeDetail(context.scopeId),
          glyph: scopeGlyph(context.scopeId, context.name),
        }))
        .filter((place) => place.name.toLowerCase().includes(needle));
      matches = [...found, ...places].filter((candidate) => candidate.scope !== owner).slice(0, 5);
    } catch (e) {
      if (sequence !== searchSequence || !dialog.isConnected) return;
      matches = [];
      eager = false;
      error = errMessage(e, "Could not find people.");
    }
    stale = false;
    active = 0;
    const sole = eager ? choosable() : [];
    eager = false;
    if (sole.length === 1 && !sole[0]!.email) add(sole[0]!);
    else draw();
  };
  const emailCandidate = (): string | null => {
    const email = query.trim().toLowerCase();
    if (stale || !externalSharing || !offers.email) return null;
    if (email.length > 254 || !/^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(email)) return null;
    if (principal(owner).toLowerCase() === email || grantees.some((g) => principal(g.scope).toLowerCase() === email))
      return null;
    if (matches.some((match) => match.detail.toLowerCase() === email)) return null;
    return email;
  };
  const options = (): Candidate[] => {
    const email = emailCandidate();
    if (!email) return matches;
    return [
      ...matches,
      {
        scope: `personal:${email}`,
        name: email,
        detail: "Sends a view-only link. They won't join your organization.",
        glyph: Mail,
        email,
      },
    ];
  };
  const choosable = (): Candidate[] => options().filter((option) => !hasAccess(option.scope));
  const chosen = (): Candidate | undefined => {
    const list = choosable();
    return list[Math.min(active, list.length - 1)];
  };
  const typed = (event: Event): void => {
    query = (event.currentTarget as HTMLInputElement).value;
    clearTimeout(timer);
    searchSequence++;
    fresh.clear();
    error = "";
    active = 0;
    eager = false;
    const needle = query.trim().toLowerCase();
    stale = needle !== "";
    matches = needle
      ? matches.filter((m) => m.name.toLowerCase().includes(needle) || m.detail.toLowerCase().includes(needle))
      : [];
    if (stale) timer = setTimeout(() => void search(), 150);
    draw();
  };
  const steer = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      resetSearch();
      draw();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (stale) {
        clearTimeout(timer);
        eager = true;
        void search();
        return;
      }
      const choice = chosen();
      if (choice) add(choice);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const count = choosable().length;
    if (!count) return;
    event.preventDefault();
    active = (Math.min(active, count - 1) + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
    draw();
    dialog.querySelector(".share-result.active")?.scrollIntoView({ block: "nearest" });
  };
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(link);
      copied = true;
      linkShown = false;
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copied = false;
        if (dialog.isConnected) draw();
      }, 1600);
    } catch (e) {
      swallow("share dialog: copy link", e);
      linkShown = true;
    }
    draw();
    if (linkShown) dialog.querySelector<HTMLInputElement>(".share-link input")?.select();
  };

  const roleMenu = (value: string, label: string, update: (value: string) => void, removable = false): TemplateResult =>
    html`<fieldset class="permission-control ${removable ? "removable" : ""}">
      ${menuSelect({
        value,
        ariaLabel: label,
        keyboardNavigation: true,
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
  const identity = (mark: TemplateResult, name: string | TemplateResult, detail: string): TemplateResult =>
    html`${mark}<span class="permission-person-label" dir="auto"
        >${name}${detail ? html`<small>${detail}</small>` : nothing}</span
      >`;
  const rowTpl = (scope: string, control: TemplateResult): TemplateResult =>
    html`<div
      class="permission-row share-row ${fresh.has(scope) ? "is-fresh" : ""} ${leaving.has(scope) ? "is-leaving" : ""}"
      data-scope=${scope}
      ?inert=${leaving.has(scope)}
    >
      ${identity(
        markOf(scope),
        scope === appState.me?.personalScope
          ? html`${nameOf(scope)} <span class="share-you">(you)</span>`
          : nameOf(scope),
        detailOf(scope),
      )}${control}
    </div>`;
  const skeletonRows = (count: number): TemplateResult[] =>
    Array.from(
      { length: count },
      () =>
        html`<div class="permission-row share-row share-skeleton" aria-hidden="true">
          <span class="project-member-avatar"></span><span class="permission-person-label"><i></i><i></i></span>
        </div>`,
    );
  const shownGrants = (): Grant[] =>
    grantees
      .filter((grant) => generalAccess() !== "org" || !isOrgGrant(grant))
      .sort(
        (a, b) =>
          Number(fresh.has(b.scope)) - Number(fresh.has(a.scope)) ||
          nameOf(a.scope).localeCompare(nameOf(b.scope), undefined, { sensitivity: "base" }),
      );
  const generalNote = (level: GeneralAccess): string => {
    if (level === "public") return `${PUBLIC_ACCESS_NOTE}, no sign-in required`;
    if (level === "org") return orgAccessNote(appState.me?.companyName);
    return "Only people with access can open";
  };
  const generalTpl = (): TemplateResult => {
    const level = generalAccess();
    const levels: GeneralAccess[] = ["restricted", "org", ...(offers.public ? (["public"] as const) : [])];
    const labels = {
      restricted: "Restricted",
      org: appState.me?.companyName?.trim() || "Organization",
      public: "Public",
    };
    const grant = level === "org" ? orgGrant() : undefined;
    return html`<div class="permission-section-label permission-general-label" id="share-general-label">
        General access
      </div>
      <div
        class="settings-choice share-general"
        role="radiogroup"
        aria-labelledby="share-general-label"
        data-level=${level}
        style=${`--share-choices:${levels.length};--share-choice:${levels.indexOf(level)}`}
      >
        ${levels.map((value) => {
          const locked = value === "public" && !externalSharing;
          return html`<button
            class="settings-choice-option ${value === level ? "selected" : ""}"
            type="button"
            role="radio"
            data-level=${value}
            title=${labels[value]}
            aria-checked=${value === level ? "true" : "false"}
            aria-disabled=${locked ? "true" : nothing}
            ${tip(locked ? "An org admin must turn on external app sharing first." : "")}
            @click=${() => changeGeneral(value)}
          >
            <span dir="auto">${labels[value]}</span>
          </button>`;
        })}
      </div>
      <div class="share-general-note ${level === "public" ? "is-public" : ""}">
        ${icon(GENERAL_GLYPH[level], 14)}<span role="status">${generalNote(level)}</span>
        ${grant ? roleMenu(accessOf(grant), `Access for ${orgName()}`, (value) => setAccess(grant.scope, value)) : nothing}
      </div>`;
  };
  const accessTpl = (): TemplateResult =>
    html`<div class="share-pane">
      <div class="permission-section-label">Who has access</div>
      <div class="project-member-list">
        ${rowTpl(owner, html`<span class="permission-owner">Owner</span>`)}
        ${
          loading
            ? skeletonRows(2)
            : repeat(
                shownGrants(),
                (grant) => grant.scope,
                (grant) =>
                  rowTpl(
                    grant.scope,
                    html`${grant.status ? html`<span class="badge">${COPY_STATUS[grant.status].label}</span>` : nothing}${roleMenu(
                      accessOf(grant),
                      `Access for ${nameOf(grant.scope)}`,
                      (value) => setAccess(grant.scope, value),
                      true,
                    )}`,
                  ),
              )
        }
      </div>
      ${
        loading
          ? html`<div class="permission-section-label permission-general-label">General access</div>
              <div class="share-general-loading share-skeleton" aria-hidden="true"><i></i></div>`
          : nothing
      }
      ${!loading && offers.org ? generalTpl() : nothing}
    </div>`;
  const matched = (text: string): TemplateResult | string => {
    const needle = query.trim().toLowerCase();
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) return text;
    const end = at + needle.length;
    return html`${text.slice(0, at)}<mark>${text.slice(at, end)}</mark>${text.slice(end)}`;
  };
  const resultsTpl = (): TemplateResult => {
    const found = options();
    const current = chosen();
    const vacant = stale
      ? skeletonRows(2)
      : html`<p class="share-empty" role="status">
          No one matches
          “${query.trim()}”.${offers.email && externalSharing ? " Type a full email address to invite someone new." : ""}
        </p>`;
    const keys = html`<p class="share-keys" aria-hidden="true">
      <kbd>${icon(ArrowUp, 11)}</kbd><kbd>${icon(ArrowDown, 11)}</kbd><span>to move</span
      ><kbd>${icon(CornerDownLeft, 11)}</kbd><span>to add</span><kbd>esc</kbd><span>to clear</span>
    </p>`;
    return html`<div class="share-pane share-results">
      ${
        found.length
          ? html`<div
              class="project-member-list"
              id="share-results"
              role="listbox"
              aria-label="People and channels"
              aria-busy=${stale ? "true" : "false"}
            >
              ${found.map((option, index) => {
                const granted = hasAccess(option.scope);
                return html`<button
                  class="permission-row share-row share-result ${option.scope === current?.scope ? "active" : ""}"
                  type="button"
                  role="option"
                  tabindex="-1"
                  id=${`share-option-${index}`}
                  aria-selected=${option.scope === current?.scope ? "true" : "false"}
                  ?disabled=${granted}
                  @mousedown=${(event: Event) => event.preventDefault()}
                  @pointermove=${() => {
                    const at = choosable().findIndex((choice) => choice.scope === option.scope);
                    if (at < 0 || at === active) return;
                    active = at;
                    draw();
                  }}
                  @click=${() => add(option)}
                >
                  ${identity(
                    option.glyph
                      ? glyphMark(option.glyph)
                      : avatarTpl({ key: option.scope, name: option.name, avatarUrl: option.avatarUrl }),
                    option.email ? `Invite ${option.email}` : matched(option.name),
                    option.detail,
                  )}${granted ? html`<span class="permission-owner">Has access</span>` : html`<span class="share-enter" aria-hidden="true">${icon(CornerDownLeft, 13)}</span>`}
                </button>`;
              })}
            </div>`
          : vacant
      }
      ${current ? keys : nothing}
    </div>`;
  };
  const morph = (from: number): void => {
    const pane = dialog.querySelector<HTMLElement>(".share-pane");
    if (!pane || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    pane.animate(
      [from, pane.offsetHeight].map((height) => ({ height: `${height}px`, overflow: "hidden" })),
      { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
  };
  const draw = (): void => {
    const searching = query.trim() !== "";
    const current = searching ? chosen() : undefined;
    const before = dialog.querySelector<HTMLElement>(".share-pane")?.offsetHeight ?? 0;
    if (searching && !shownSearching) dialog.style.setProperty("--share-pane-height", `${before}px`);
    dialog.classList.toggle("is-saving", saving > 0);
    render(
      html`
        <div class="project-dialog-head">
          <div>
            <h2 id="share-heading">Share ${NOUN[type]}</h2>
            <p dir="auto">${title}</p>
          </div>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </div>
        <div class="project-member-search-row share-search">
          ${icon(Search, 16)}<input
            id="app-people-query"
            role="combobox"
            aria-label="Add people or channels"
            aria-autocomplete="list"
            aria-controls=${searching ? "share-results" : nothing}
            aria-expanded=${searching ? "true" : "false"}
            aria-activedescendant=${current ? `share-option-${options().findIndex((option) => option.scope === current.scope)}` : nothing}
            placeholder=${offers.email ? "Name, channel or email" : "Name or channel"}
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            enterkeyhint="search"
            maxlength="254"
            ?autofocus=${window.matchMedia("(hover: hover)").matches}
            .value=${live(query)}
            @input=${typed}
            @keydown=${steer}
          />${
            !loading && offers.manage && !current?.email
              ? roleMenu(role, "Access for people you add", (value) => {
                  role = value;
                  draw();
                  dialog.querySelector<HTMLInputElement>("#app-people-query")?.focus();
                })
              : nothing
          }
        </div>
        ${searching ? resultsTpl() : accessTpl()}
        ${
          linkShown
            ? html`<div class="share-link project-name-field">
                <input aria-label="Link" readonly .value=${link} />
                <p class="composer-error" role="alert">Could not copy. Select and copy the link above.</p>
              </div>`
            : nothing
        }
        ${error ? html`<p class="composer-error" role="alert">${error}</p>` : nothing}
        <div class="project-dialog-actions actions">
          <button
            class="btn share-copy ${copied ? "is-copied" : ""}"
            type="button"
            ?disabled=${loading}
            @click=${() => void copy()}
          >
            ${icon(copied ? Check : Link, 14)}<span>${copied ? "Copied" : "Copy link"}</span>
          </button>
          <button class="btn primary" type="button" @click=${close}>Done</button>
        </div>
      `,
      dialog,
    );
    if (before && searching !== shownSearching) morph(before);
    shownSearching = searching;
  };
  draw();
  dialog.showModal();
  work = Promise.all([load(), ensureContexts()])
    .then(
      ([apply, list]) => {
        apply();
        contexts = list;
      },
      (e: unknown) => {
        error = errMessage(e, "Could not load permissions.");
      },
    )
    .finally(() => {
      loading = false;
      if (dialog.isConnected) draw();
    });
  await work;
}

export const shareButton = (target: Shareable): TemplateResult =>
  html`<button class="btn" type="button" @click=${() => void openShare(target)}>
    ${icon(Share2, 15)}<span>Share</span>
  </button>`;
