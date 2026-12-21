import { html, render } from "lit";
import { formatMessageTime } from "../message-time.ts";
import type { AdminPage } from "./sections.ts";
import { pageHeader, card, table, stacked, subline, matches } from "./shared.ts";
import { userHref } from "./user-detail.ts";

const mono = (primary: unknown, secondary: unknown) => ({ node: stacked(primary, secondary), cls: "mono" });
const muted = (text: string) => ({ node: subline(text) });
const expiry = (ts: number) =>
  !ts ? "No expiry" : (ts <= Date.now() ? "Expired " : "Expires ") + formatMessageTime(ts);
const grantStatus = (g: any) =>
  g.expiresAt && g.expiresAt <= Date.now() && g.status === "active" ? "expired" : g.status || "unknown";

const section = (
  filter: string,
  [title, note, none]: string[],
  headers: string[],
  items: any[],
  text: (item: any) => unknown[],
  cells: (item: any) => unknown[],
) => card(title, note, table(headers, items.filter((item) => matches(filter, ...text(item))).map(cells), none));

export function keychain(page: AdminPage, d: any) {
  const tabs = [
    { label: "Users", href: page.href("users") },
    { label: "Keychain", href: page.href("keychain"), active: true },
  ];
  if (d.enabled === false)
    return render(
      html`${pageHeader({ tabs })}${card(
        "Keychain unavailable",
        "Stable key material is required before the core can store keychain records.",
        html`<p class="empty">Keychain is not configured for this deployment.</p>`,
      )}`,
      page.host,
    );
  const [people, credentials, grants, asks] = [d.people || [], d.credentials || [], d.grants || [], d.asks || []];
  let filter = "";
  const personName = (id: string) => {
    const p = people.find((p: any) => p.principalId === id);
    return p?.displayName ? `${p.displayName} (${id})` : id;
  };
  const credName = (id: string) => {
    const c = credentials.find((c: any) => c.id === id);
    return c ? c.service + (c.accountLabel ? " - " + c.accountLabel : "") : id;
  };
  function draw() {
    render(
      html`${pageHeader({
          tabs,
          count: `${people.length} people · ${credentials.length} credentials`,
          search: {
            value: filter,
            placeholder: "person, service, audience, purpose",
            onInput: (v) => ((filter = v), draw()),
          },
        })}
        <div class="list-root">
          ${section(
            filter,
            [
              "People",
              "Everyone on the Users roster, plus anyone named in admin grants, keychain records, grants, or asks.",
              "No people match.",
            ],
            ["Person", "Keychain", "Active grants", "Pending asks"],
            people,
            (p) => [p.principalId, p.displayName || ""],
            (p) => [
              {
                node: html`<a href=${userHref(page, p)}
                  >${stacked(p.displayName || p.principalId, p.displayName ? p.principalId : "")}</a
                >`,
                cls: "mono",
              },
              ...[p.credentialCount, p.activeGrantCount, p.pendingAskCount].map((n) => ({
                text: String(n || 0),
                cls: "num",
              })),
            ],
          )}${section(
            filter,
            [
              "Credentials",
              "Metadata only. Secret material and encrypted values are never returned to admin.",
              "No keychain credentials match.",
            ],
            ["Owner", "Credential", "Delivery", "Account", "Expiry"],
            credentials,
            (c) => [
              c.ownerId,
              personName(c.ownerId),
              c.service,
              c.kind,
              c.envKey,
              c.accountLabel,
              c.host,
              ...(c.targets || []),
            ],
            (c) => [
              mono(personName(c.ownerId), c.ownerId),
              mono(c.service, c.id),
              muted([c.kind || "unknown", c.envKey, ...(c.targets || []).slice(0, 2)].filter(Boolean).join(" · ")),
              c.accountLabel || c.host || "-",
              { text: expiry(c.expiresAt), cls: "num" },
            ],
          )}${section(
            filter,
            [
              "Grants",
              "Purpose-bound keychain grants from an owner to an audience scope.",
              "No keychain grants match.",
            ],
            ["Owner", "Credential", "Audience", "Mode", "Status", "Purpose"],
            grants,
            (g) => [
              g.ownerId,
              personName(g.ownerId),
              g.audienceScopeId,
              g.mode,
              g.status,
              g.purpose,
              credName(g.credentialId),
            ],
            (g) => [
              mono(personName(g.ownerId), g.ownerId),
              mono(credName(g.credentialId), g.credentialId),
              { text: g.audienceScopeId, cls: "mono" },
              muted(g.mode || "unknown"),
              muted(grantStatus(g)),
              {
                node: stacked(
                  g.purpose || "-",
                  (g.usedBy && "used by " + g.usedBy) || (g.askId && "ask " + g.askId) || "",
                ),
              },
            ],
          )}${section(
            filter,
            ["Asks", "Outstanding and resolved cross-conversation consent requests.", "No keychain asks match."],
            ["Owner", "Requester", "Credential", "Scope", "Status", "Purpose"],
            asks,
            (a) => [
              a.ownerId,
              personName(a.ownerId),
              a.requesterId,
              personName(a.requesterId),
              a.requesterScopeId,
              a.status,
              a.purpose,
              credName(a.credentialId),
            ],
            (a) => [
              mono(personName(a.ownerId), a.ownerId),
              mono(personName(a.requesterId), a.requesterId),
              mono(credName(a.credentialId), a.credentialId),
              { text: a.requesterScopeId, cls: "mono" },
              muted(a.status || "unknown"),
              { node: stacked(a.purpose || "-", a.expiresAt ? expiry(a.expiresAt) : "") },
            ],
          )}
        </div>`,
      page.host,
    );
  }
  draw();
}
