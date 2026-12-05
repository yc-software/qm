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
import { ensureContexts, scopeGlyph, scopeTitle } from "./contexts";
import { friendlyPrincipal } from "./app-view";
import { rememberScopeLabels, scopePerson } from "./scope-labels";
import { errMessage, swallow } from "../../chassis/src/errors";
import type { DirectoryMatch } from "./people-results";
import { appState } from "./shell-state";
import { COPY_STATUS } from "./cron-delivery";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { ROLE_HINTS, ROLE_LABELS } from "./bot-types";

export interface Grant {
  scope: string;
  permission: "read" | "write";
  badge?: string;
  fixed?: boolean;
}

export interface Offers {
  org: boolean;
  manage: boolean;
  email: boolean;
  public: boolean;
  people?: boolean;
  places?: boolean;
  restricted?: boolean;
}

interface Known {
  name: string;
  avatarUrl?: string;
}

export interface ShareView {
  public?: boolean;
  externalSharing?: boolean;
  grantees: Grant[];
  labels?: Record<string, string>;
  people?: Record<string, Known>;
  url?: string;
  target?: { scope: string };
  invitation?: { emailProblem?: string };
}

export interface ShareChange {
  scope?: string;
  email?: string;
  access?: string;
  public?: boolean;
  principalId?: string;
}

type Role = "view" | "manage";

export interface ShareSource {
  noun: string;
  title: string;
  owner: string;
  link: string;
  roles?: Record<Role, { label: string; description?: string }>;
  load(): Promise<ShareView & { offers: Offers }>;
  send(change: ShareChange): Promise<ShareView>;
  note?(level: GeneralAccess): string;
  copyLink?(level: GeneralAccess): Promise<string>;
}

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

interface Candidate {
  scope: string;
  name: string;
  detail: string;
  avatarUrl?: string;
  glyph?: IconNode;
  email?: string;
  principalId?: string;
}

const NOUN = { deploy: "app", cron: "cron", skill: "skill", file: "file", bot: "bot" };
const LINK_VIEW = { deploy: "apps", cron: "crons", skill: "skills", file: "files", bot: "personas" };
const GENERAL_GLYPH = { restricted: Lock, org: Building2, public: Globe };
const ROLES: NonNullable<ShareSource["roles"]> = {
  view: { label: "Can view", description: "Open and use it" },
  manage: { label: "Can manage", description: "Edit it and choose who has access" },
};
const BOT_ROLES: NonNullable<ShareSource["roles"]> = {
  view: { label: ROLE_LABELS.read, description: ROLE_HINTS.read },
  manage: { label: ROLE_LABELS.write, description: ROLE_HINTS.write },
};
const permissionOf = (access: string): Grant["permission"] => (access === "manage" ? "write" : "read");
const accessOf = (grant: Grant): Role => (grant.permission === "write" ? "manage" : "view");
const linkTo = (view: string, id: string): string =>
  new URL(deepLinkPath(UI_BASE, view, null, null, id), location.origin).href;

function artifactSource({ type, id, title, owner }: Shareable): ShareSource {
  const endpoint = `/api/shares/${type}/${encodeURIComponent(id)}`;
  const badged = <T extends { grantees: Array<Grant & { status?: keyof typeof COPY_STATUS }> }>(view: T): T => ({
    ...view,
    grantees: view.grantees.map(({ status, ...grant }) =>
      status ? { ...grant, badge: COPY_STATUS[status].label } : grant,
    ),
  });
  return {
    noun: NOUN[type],
    title,
    owner,
    link: linkTo(LINK_VIEW[type], id),
    load: async () => badged(await api<ShareView & { offers: Offers }>(endpoint)),
    send: async ({ principalId: _person, ...change }) =>
      badged(await api<ShareView>(endpoint, { method: "POST", body: JSON.stringify(change) })),
  };
}

function botSource({ id, title, owner }: Shareable): ShareSource {
  let access: PersonaAccessEntry[] = [];
  const named = (personal: boolean) =>
    access.flatMap((entry) => (entry.label && entry.scopeId.startsWith("personal:") === personal ? [entry] : []));
  const view = (): ShareView & { offers: Offers } => ({
    offers: { org: true, manage: true, email: false, public: false },
    externalSharing: false,
    grantees: access
      .filter((entry) => entry.scopeId !== owner)
      .map((entry) => ({ scope: entry.scopeId, permission: entry.role === "read" ? "read" : "write" })),
    labels: Object.fromEntries(named(false).map((entry) => [entry.scopeId, entry.label!])),
    people: Object.fromEntries(
      named(true).map((entry) => [
        entry.scopeId,
        { name: entry.label!, ...(entry.avatarUrl ? { avatarUrl: entry.avatarUrl } : {}) },
      ]),
    ),
  });
  return {
    noun: "bot",
    title,
    owner,
    link: linkTo("personas", id),
    roles: BOT_ROLES,
    note: (level) => {
      if (level === "org")
        return `Everyone at ${appState.me?.companyName?.trim() || "your organization"} can chat with it`;
      return "Only people with access can chat with it";
    },
    load: async () => {
      const response = await api<{ persona: { access?: PersonaAccessEntry[] } }>(
        `/api/personas/${encodeURIComponent(id)}`,
      );
      access = response.persona.access ?? [];
      return view();
    },
    send: async ({ scope = "org", access: value = "view" }) => {
      const target =
        scope === "org"
          ? (access.find((entry) => isOrgScope(entry.scopeId))?.scopeId ?? `org:${appState.me?.org ?? "default"}`)
          : scope;
      const prev = access.find((entry) => entry.scopeId === target);
      const shared = target.startsWith("channel:") || target.startsWith("group:");
      const role: PersonaAccessEntry["role"] = shared || value !== "manage" ? "read" : "write";
      const updated: PersonaAccessEntry = {
        scopeId: target,
        role: prev?.role === "owner" && role === "write" ? "owner" : role,
        ...(prev?.pinned ? { pinned: true } : {}),
      };
      let next = access.filter((entry) => entry.scopeId !== target);
      if (value !== "none")
        next = prev ? access.map((entry) => (entry === prev ? updated : entry)) : [...access, updated];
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
      access = next;
      return { ...view(), target: { scope: target } };
    },
  };
}

export function openShare(
  target: Shareable,
  hooks: { onChange?: () => void; onClose?: () => void } = {},
): Promise<void> {
  return openShareDialog(target.type === "bot" ? botSource(target) : artifactSource(target), hooks);
}

export async function openShareDialog(
  source: ShareSource,
  hooks: { onChange?: () => void; onClose?: () => void } = {},
): Promise<void> {
  const { owner } = source;
  const roles = source.roles ?? ROLES;
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog share-dialog";
  dialog.setAttribute("aria-labelledby", "share-heading");
  document.body.append(dialog);
  const people = new Map<string, Known>();
  const fresh = new Set<string>();
  const leaving = new Set<string>();
  let grantees: Grant[] = [];
  let publicAccess = false;
  let externalSharing = true;
  let offers: Offers = { org: false, manage: false, email: false, public: false };
  let link = source.link;
  let linkShown = false;
  let copied = false;
  let copying = false;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let contexts: CoreContext[] = [];
  let matches: Candidate[] = [];
  let query = "";
  let role: Role = "view";
  let active = 0;
  let stale = false;
  let eager = false;
  let searchSequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading = true;
  let saving = 0;
  let work: Promise<void> = Promise.resolve();
  let error = "";
  if (appState.me?.displayName) people.set(appState.me.personalScope, { name: appState.me.displayName });

  const me = (scope: string): boolean =>
    scope === appState.me?.personalScope || scope === `personal:${appState.me?.user}`;
  const inviting = (): boolean => offers.people !== false;
  const places = (): boolean => offers.places !== false;
  const principal = (scope: string): string => (scope.startsWith("personal:") ? scopePerson(scope) : scope);
  const orgName = (): string => orgDisplayName(appState.me?.companyName);
  const orgGrant = (): Grant | undefined => grantees.find((grant) => isOrgScope(grant.scope));
  const generalAccess = (): GeneralAccess => generalAccessOf({ public: publicAccess, grantees });
  const hasAccess = (scope: string): boolean =>
    scope === owner || grantees.some((grant) => grant.scope === scope && !leaving.has(scope));
  const holds = (candidate: Candidate): boolean =>
    hasAccess(candidate.scope) || (!!candidate.principalId && hasAccess(`personal:${candidate.principalId}`));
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
  const focusSearch = (): void => dialog.querySelector<HTMLInputElement>("#app-people-query")?.focus();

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

  const adopt = (view: ShareView): void => {
    publicAccess = view.public === true;
    grantees = view.grantees;
    rememberScopeLabels(view.labels);
    for (const [scope, known] of Object.entries(view.people ?? {})) people.set(scope, known);
    if (view.url) link = view.url;
  };
  const load = async (): Promise<() => void> => {
    const view = await source.load();
    return () => {
      externalSharing = view.externalSharing !== false;
      offers = view.offers;
      adopt(view);
    };
  };
  const send = async (change: ShareChange): Promise<() => void> => {
    const view = await source.send(change);
    const asked = change.email ? `personal:${change.email}` : change.scope;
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
      change.access !== "none" &&
      !view.grantees.some((grant) => grant.scope === landed)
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
    if (value === "none") focusSearch();
  };
  const add = (candidate: Candidate): void => {
    if (loading || holds(candidate)) return;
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
      () =>
        send({
          ...(candidate.email ? { email: candidate.email } : { scope: candidate.scope }),
          ...(candidate.principalId ? { principalId: candidate.principalId } : {}),
          access,
        }),
      "Could not update permissions.",
    );
    focusSearch();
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
        if (next === "restricted") grantees = grantees.filter((g) => !isOrgScope(g.scope));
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
      const found: Candidate[] = (response.matches ?? [])
        .filter((match) => places() || match.scopeId.startsWith("personal:"))
        .map((match) => ({
          scope: match.scopeId,
          name: match.displayName,
          detail: match.principalId.includes("@") ? match.principalId : "",
          principalId: match.principalId,
          ...(match.avatarUrl ? { avatarUrl: match.avatarUrl } : {}),
        }));
      const rooms: Candidate[] = places()
        ? contexts
            .filter((context) => context.kind !== "personal")
            .map((context) => ({
              scope: context.scopeId,
              name: placeName(context.scopeId, context.name),
              detail: placeDetail(context.scopeId),
              glyph: scopeGlyph(context.scopeId, context.name),
            }))
            .filter((place) => place.name.toLowerCase().includes(needle))
        : [];
      matches = [...found, ...rooms].filter((candidate) => candidate.scope !== owner).slice(0, 5);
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
  const choosable = (): Candidate[] => options().filter((option) => !holds(option));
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
    if (source.copyLink) {
      copying = true;
      error = "";
      draw();
      try {
        link = await source.copyLink(generalAccess());
      } catch (e) {
        error = errMessage(e, "Could not create the link.");
        return;
      } finally {
        copying = false;
        if (error) draw();
      }
    }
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

  const roleMenu = (value: Role, label: string, update: (value: string) => void, removable = false): TemplateResult =>
    html`<fieldset class="permission-control ${removable ? "removable" : ""}">
      ${menuSelect({
        value,
        ariaLabel: label,
        keyboardNavigation: true,
        options: [
          { value: "view", ...roles.view },
          ...(offers.manage ? [{ value: "manage", ...roles.manage }] : []),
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
      ${identity(markOf(scope), me(scope) ? "You" : nameOf(scope), detailOf(scope))}${control}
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
      .filter((grant) => !isOrgScope(grant.scope))
      .sort(
        (a, b) =>
          Number(fresh.has(b.scope)) - Number(fresh.has(a.scope)) ||
          nameOf(a.scope).localeCompare(nameOf(b.scope), undefined, { sensitivity: "base" }),
      );
  const noteOf = (level: GeneralAccess): string => {
    if (source.note) return source.note(level);
    if (level === "public") return `${PUBLIC_ACCESS_NOTE}, no sign-in required`;
    if (level === "org") return orgAccessNote(appState.me?.companyName);
    return "Only people with access can open";
  };
  const generalTpl = (): TemplateResult => {
    const level = generalAccess();
    const levels: GeneralAccess[] = [
      ...(offers.restricted === false ? [] : (["restricted"] as const)),
      ...(offers.org ? (["org"] as const) : []),
      ...(offers.public ? (["public"] as const) : []),
    ];
    const labels = { restricted: "Restricted", org: orgName(), public: "Public" };
    const grant = level === "org" ? orgGrant() : undefined;
    return html`<section class="share-general" data-level=${level} aria-label="General access">
      <span class="share-general-mark" aria-hidden="true">${icon(GENERAL_GLYPH[level], 16)}</span>
      <div class="share-general-text">
        ${menuSelect({
          value: level,
          ariaLabel: "General access",
          keyboardNavigation: true,
          className: "share-general-menu",
          options: levels.map((value) => ({
            value,
            label: labels[value],
            glyph: GENERAL_GLYPH[value],
            description: noteOf(value),
            ...(value === "public" && !externalSharing
              ? { disabledHint: "An org admin must turn on external app sharing first." }
              : {}),
          })),
          onSelect: (value) => {
            if (value) changeGeneral(value as GeneralAccess);
          },
        })}
        <small role="status">${noteOf(level)}</small>
      </div>
      ${grant && offers.manage ? roleMenu(accessOf(grant), `Access for ${orgName()}`, (value) => setAccess(grant.scope, value)) : nothing}
    </section>`;
  };
  const accessTpl = (): TemplateResult =>
    html`<div class="share-section-label">Who has access</div>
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
                    html`${grant.badge ? html`<span class="badge">${grant.badge}</span>` : nothing}${
                      grant.fixed
                        ? nothing
                        : roleMenu(
                            accessOf(grant),
                            `Access for ${nameOf(grant.scope)}`,
                            (value) => setAccess(grant.scope, value),
                            true,
                          )
                    }`,
                  ),
              )
        }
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
    if (!found.length)
      return stale
        ? html`${skeletonRows(2)}`
        : html`<p class="share-empty" role="status">
            No one matches
            “${query.trim()}”.${offers.email && externalSharing ? " Type a full email address to invite someone new." : ""}
          </p>`;
    return html`<div
      class="project-member-list"
      id="share-results"
      role="listbox"
      aria-label=${places() ? "People and channels" : "People"}
      aria-busy=${stale ? "true" : "false"}
    >
      ${found.map((option, index) => {
        const granted = holds(option);
        const person = option.scope.startsWith("personal:");
        const grouped =
          found.some((other) => other.scope.startsWith("personal:") !== person) &&
          found.findIndex((other) => other.scope.startsWith("personal:") === person) === index;
        return html`${grouped ? html`<div class="share-group-label" role="presentation">${person ? "People" : "Channels and groups"}</div>` : nothing}<button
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
            )}${
              granted
                ? html`<span class="permission-owner">${icon(Check, 14)}Has access</span>`
                : html`<span class="share-enter" aria-hidden="true">${icon(CornerDownLeft, 13)}</span>`
            }
          </button>`;
      })}
    </div>`;
  };
  const placeholder = (): string => {
    if (places()) return offers.email ? "Add people, channels or emails" : "Add people or channels";
    return offers.email ? "Add people or emails" : "Add people";
  };
  let searchedBefore = false;
  const morph = (from: number): void => {
    const body = dialog.querySelector<HTMLElement>(".share-body");
    if (!body || from === body.offsetHeight || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    body.animate(
      [from, body.offsetHeight].map((height) => ({ height: `${height}px`, overflow: "hidden" })),
      { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
  };
  const draw = (): void => {
    const searching = query.trim() !== "";
    const current = searching ? chosen() : undefined;
    const before = dialog.querySelector<HTMLElement>(".share-body")?.offsetHeight ?? 0;
    if (searching && !searchedBefore) dialog.style.setProperty("--share-body-height", `${before}px`);
    searchedBefore = searching;
    dialog.classList.toggle("is-saving", saving > 0 || copying);
    render(
      html`
        <header class="share-head">
          <div>
            <h2 id="share-heading">Share ${source.noun}</h2>
            <p dir="auto">${source.title}</p>
          </div>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </header>
        ${
          inviting()
            ? html`<div class="share-search">
                  ${icon(Search, 16)}<input
                    id="app-people-query"
                    role="combobox"
                    aria-label=${placeholder()}
                    aria-autocomplete="list"
                    aria-controls=${searching ? "share-results" : nothing}
                    aria-expanded=${searching ? "true" : "false"}
                    aria-activedescendant=${current ? `share-option-${options().findIndex((option) => option.scope === current.scope)}` : nothing}
                    placeholder=${placeholder()}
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
                          role = value as Role;
                          draw();
                          focusSearch();
                        })
                      : nothing
                  }
                </div>
                <div class="share-body ${searching ? "is-searching" : ""}">
                  ${searching ? resultsTpl() : accessTpl()}
                </div>`
            : nothing
        }
        ${!loading && (offers.org || offers.public) ? generalTpl() : nothing}
        ${
          linkShown
            ? html`<div class="share-link">
                <input aria-label="Link" readonly .value=${link} />
                <p class="composer-error" role="alert">Could not copy. Select and copy the link above.</p>
              </div>`
            : nothing
        }
        ${error ? html`<p class="composer-error share-error" role="alert">${error}</p>` : nothing}
        <footer class="share-foot">
          ${
            current
              ? html`<p class="share-keys" aria-hidden="true">
                  <kbd>${icon(ArrowUp, 11)}</kbd><kbd>${icon(ArrowDown, 11)}</kbd><span>to move</span
                  ><kbd>${icon(CornerDownLeft, 11)}</kbd><span>to add</span><kbd>esc</kbd><span>to clear</span>
                </p>`
              : nothing
          }
          <button
            class="btn share-copy ${copied ? "is-copied" : ""}"
            type="button"
            ?disabled=${loading || copying}
            @click=${() => void copy()}
          >
            ${icon(copied ? Check : Link, 14)}<span>${copied ? "Copied" : "Copy link"}</span>
          </button>
          <button class="btn primary" type="button" @click=${close}>Done</button>
        </footer>
      `,
      dialog,
    );
    if (before) morph(before);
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
