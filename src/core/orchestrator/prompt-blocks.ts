import type { ClientSurface } from "../../../plugins/chassis/src/client-surface.ts";
import cronstrue from "cronstrue";
import { CronPattern } from "croner";
import { retainedSnapshot } from "../../agent/context-snapshot.ts";
import { DEFAULT_CRON_TIMEZONE } from "../../cron/schedule.ts";
import {
  isSystemActor,
  type CandidateDestination,
  type GatewayContext,
  type GrantedHandle,
  type ScopeId,
} from "../../types.ts";
import type { SandboxResource, SandboxResources } from "../../sandbox/sandbox-resources.ts";
import { IO_SATURATED_FULL60, type LoadSample } from "../../sandbox/load-probe.ts";
import { isUserItem, type Item } from "../../sessions/items.ts";
import type { EnvironmentLabels, ScreenedLabels } from "../../sessions/session-store.ts";
import type { Cron, Monitor, Webhook } from "../../triggers/types.ts";
import type { DirectoryMember } from "../../directory/directory-store.ts";
import { personKey, samePerson } from "../../directory/person.ts";
import type { AskResolutionNotice, KeychainManifestEntry } from "../../credentials/keychain.ts";
import type { PersistedSoulRevision } from "../../resolution/config-store.ts";
import { promptSectionLabel, type LabeledLine } from "./prompt-snapshot.ts";

const memberLabel = (m: { principalId: string; displayName: string; slackId?: string }): string =>
  `${m.displayName} (${[m.principalId, m.slackId].filter(Boolean).join(", ")})`;

const rosterMemberLine = (m: { principalId: string; displayName: string; slackId?: string }): string =>
  `- ${memberLabel(m)}`;

export function renderSandboxProviders(
  names: readonly string[],
  defaultName?: string,
  listable = true,
  proxied: readonly string[] = [],
): string {
  if (!names.length) return "";
  const listed = [
    ...names.filter((name) => name === defaultName).map((name) => `${name} (default)`),
    ...names.filter((name) => name !== defaultName).toSorted(),
  ];
  const behindProxy = names.filter((name) => proxied.includes(name)).toSorted();
  const network = behindProxy.length
    ? `\nComputers on ${behindProxy.join(", ")} reach the network only through the egress proxy in $HTTPS_PROXY. If it is https://, Python's urllib and http.client fail there (BadStatusLine, RemoteDisconnected); use curl, git, Python requests, or Node's fetch.`
    : "";
  return `## Sandboxes\n${listed.join(", ")}.${listable ? " `sandbox list` for details." : ""}${network}`;
}

interface RosterSnapshot {
  roster: Array<{ id: string; name: string }>;
  sessionId: string;
}

export function previousRoster(history: readonly Item[]): RosterSnapshot | undefined {
  return retainedSnapshot(history, rosterOf).previous;
}

function rosterChanges<M extends { principalId: string }>(roster: readonly M[], previous: RosterSnapshot) {
  const before = new Set(previous.roster.map((o) => o.id));
  const current = new Set(roster.map((m) => m.principalId));
  return {
    joined: roster.filter((m) => !before.has(m.principalId)),
    left: previous.roster.filter((o) => !current.has(o.id)),
  };
}

const pairKey = (id: string, value: string): string => `${id}\0${value}`;

function validScreenedPairs<K extends "name" | "label">(
  list: unknown,
  field: K,
): Array<{ id: string } & Record<K, string>> {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const id = (entry as Record<string, unknown>).id;
    const value = (entry as Record<string, unknown>)[field];
    return typeof id === "string" && id.trim() && typeof value === "string" && value.trim()
      ? ([{ id, [field]: value.trim() }] as Array<{ id: string } & Record<K, string>>)
      : [];
  });
}

function mergeScreenedPairs<K extends "name" | "label">(
  field: K,
  previous: unknown,
  retained: ReadonlyArray<{ id: string } & Record<K, string>>,
  screenedNow: ReadonlyArray<{ id: string } & Record<K, string>>,
  normalizeId: (id: string) => string,
): Array<{ id: string } & Record<K, string>> {
  const keep = new Set(retained.map((entry) => pairKey(normalizeId(entry.id), entry[field].trim())));
  const byKey = new Map<string, { id: string } & Record<K, string>>();
  for (const entry of [...validScreenedPairs(previous, field), ...screenedNow]) {
    const value = entry[field].trim();
    const key = pairKey(normalizeId(entry.id), value);
    if (value && keep.has(key) && !byKey.has(key))
      byKey.set(key, { id: entry.id, [field]: value } as { id: string } & Record<K, string>);
  }
  return [...byKey.values()].sort((a, b) => a.id.localeCompare(b.id) || a[field].localeCompare(b[field]));
}

export function unscreenedCredentialLabels(
  credentials: ReadonlyArray<{ id: string; label: string }>,
  previous: ScreenedLabels | undefined,
): Array<{ id: string; label: string }> {
  const cleared = new Set(validScreenedPairs(previous?.credentials, "label").map((c) => pairKey(c.id, c.label)));
  return credentials.filter((c) => !cleared.has(pairKey(c.id, c.label)));
}

export function nextScreenedLabels(
  previous: ScreenedLabels | undefined,
  retained: {
    speakers: ReadonlyArray<{ id: string; name: string }>;
    credentials: ReadonlyArray<{ id: string; label: string }>;
  },
  screenedNow: {
    speakers: ReadonlyArray<{ id: string; name: string }>;
    credentials: ReadonlyArray<{ id: string; label: string }>;
  },
): ScreenedLabels | undefined {
  const speakers = mergeScreenedPairs("name", previous?.speakers, retained.speakers, screenedNow.speakers, personKey);
  const credentials = mergeScreenedPairs(
    "label",
    previous?.credentials,
    retained.credentials,
    screenedNow.credentials,
    (id) => id,
  );
  if (!speakers.length && !credentials.length) return undefined;
  return { ...(speakers.length ? { speakers } : {}), ...(credentials.length ? { credentials } : {}) };
}

export function peopleToScreen(
  actorId: string,
  roster: readonly DirectoryMember[] | undefined,
  previous: RosterSnapshot | undefined,
  owners: ReadonlyArray<{ id: string; name?: string }>,
  priorSpeakers: ReadonlyArray<{ id: string; name: string }> = [],
  previousScreened?: ScreenedLabels,
): Array<{ id: string; name: string }> {
  const clearedSpeakers = new Set(
    validScreenedPairs(previousScreened?.speakers, "name").map((s) => pairKey(personKey(s.id), s.name)),
  );
  const { joined, left } = roster && previous ? rosterChanges(roster, previous) : { joined: [], left: [] };
  return [
    ...[...rosterShown(roster ?? []), ...joined].map((m) => ({ id: m.principalId, name: m.displayName })),
    ...left,
    ...owners,
    ...priorSpeakers,
  ].flatMap(({ id, name }) => {
    const trimmed = name?.trim();
    const key = personKey(id);
    if (!trimmed || isSystemActor(id) || samePerson(id, actorId)) return [];
    if (clearedSpeakers.has(pairKey(key, trimmed))) return [];
    return [{ id, name: trimmed }];
  });
}

const ROSTER_SECTION = "Who's in this conversation";
const CREDENTIALS_SECTION = "Credentials";

export function environmentLabelsForTurn(input: {
  promptDeltaAdded: readonly LabeledLine[];
  rosterMembers?: readonly DirectoryMember[];
  manifestEntries?: readonly KeychainManifestEntry[];
  askNotice?: AskResolutionNotice;
}): EnvironmentLabels | undefined {
  const rosterHeading = promptSectionLabel(ROSTER_SECTION);
  const credentialsPrefix = `${promptSectionLabel(CREDENTIALS_SECTION)} › `;
  const addedRoster = new Set(
    input.promptDeltaAdded.filter((line) => line.label === rosterHeading).map((line) => line.text),
  );
  const addedCredentials = new Set(
    input.promptDeltaAdded
      .filter((line) => line.label.startsWith(credentialsPrefix))
      .map((line) => pairKey(line.label, line.text)),
  );
  const speakersByKey = new Map<string, { id: string; name: string }>();
  const addSpeaker = (id: string, name: string | undefined) => {
    const trimmed = name?.trim();
    if (!trimmed || isSystemActor(id) || samePerson(id, "Organization")) return;
    const key = pairKey(personKey(id), trimmed);
    if (!speakersByKey.has(key)) speakersByKey.set(key, { id, name: trimmed });
  };
  if (addedRoster.size) {
    for (const member of rosterShown(input.rosterMembers ?? [])) {
      if (addedRoster.has(rosterMemberLine(member))) addSpeaker(member.principalId, member.displayName);
    }
  }
  const credsByKey = new Map<string, { id: string; ownerId: string; label: string }>();
  const addCredential = (credential: { id: string; ownerId: string; label: string }) => {
    const label = credential.label.trim();
    if (!label) return;
    const key = pairKey(credential.id, label);
    if (!credsByKey.has(key)) credsByKey.set(key, { id: credential.id, ownerId: credential.ownerId, label });
  };
  if (addedCredentials.size) {
    for (const entry of input.manifestEntries ?? []) {
      if (!addedCredentials.has(pairKey(promptSectionLabel(CREDENTIALS_SECTION, entry.ownerName), entry.text)))
        continue;
      addSpeaker(entry.ownerId, entry.ownerName);
      if (entry.credential) addCredential(entry.credential);
    }
  }
  for (const owner of input.askNotice?.owners ?? []) addSpeaker(owner.id, owner.name);
  for (const credential of input.askNotice?.credentials ?? []) addCredential(credential);

  const speakers = [...speakersByKey.values()].sort((a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name));
  const credentials = [...credsByKey.values()].sort(
    (a, b) => a.id.localeCompare(b.id) || a.label.localeCompare(b.label),
  );
  if (!speakers.length && !credentials.length) return undefined;
  return { ...(speakers.length ? { speakers } : {}), ...(credentials.length ? { credentials } : {}) };
}

export function lastUserTimestamp(items: readonly Item[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (isUserItem(item) && item.body.overheard !== true && item.body.slackReplyReceipt !== true) return item.createdAt;
    if (item.kind === "ContextCompaction" && typeof item.body.lastUserAt === "number") return item.body.lastUserAt;
  }
  return undefined;
}

export function compactionScreeningCarry(items: readonly Item[]): {
  environmentLabels?: EnvironmentLabels;
  screenedLabels?: ScreenedLabels;
  lastUserAt?: number;
} {
  const speakersByKey = new Map<string, { id: string; name: string }>();
  const credsByKey = new Map<string, { id: string; ownerId: string; label: string }>();
  const addSpeaker = (id: unknown, name: unknown) => {
    const trimmedId = typeof id === "string" ? id.trim() : "";
    const trimmedName = typeof name === "string" ? name.trim() : "";
    if (!trimmedId || !trimmedName || isSystemActor(trimmedId)) return;
    const key = pairKey(personKey(trimmedId), trimmedName);
    if (!speakersByKey.has(key)) speakersByKey.set(key, { id: trimmedId, name: trimmedName });
  };
  const addCred = (id: unknown, ownerId: unknown, label: unknown) => {
    const tid = typeof id === "string" ? id.trim() : "";
    const towner = typeof ownerId === "string" ? ownerId.trim() : "";
    const tlabel = typeof label === "string" ? label.trim() : "";
    if (!tid || !towner || !tlabel) return;
    const key = pairKey(tid, tlabel);
    if (!credsByKey.has(key)) credsByKey.set(key, { id: tid, ownerId: towner, label: tlabel });
  };
  let screenedLabels: ScreenedLabels | undefined;
  let lastUserAt: number | undefined;
  for (const item of items) {
    if (item.body.overheard === true || item.body.slackReplyReceipt === true) continue;
    if (isUserItem(item)) {
      lastUserAt = Math.max(lastUserAt ?? -Infinity, item.createdAt);
      const name = typeof item.body.name === "string" ? item.body.name.trim() : "";
      const speakerId =
        (typeof item.body.speakerId === "string" && item.body.speakerId.trim()) ||
        (!item.hidden || name ? item.author : null);
      addSpeaker(speakerId, name);
    } else if (item.kind === "ContextCompaction" && typeof item.body.lastUserAt === "number") {
      lastUserAt = Math.max(lastUserAt ?? -Infinity, item.body.lastUserAt);
    }
    const env = item.body.environmentLabels as EnvironmentLabels | undefined;
    if (env && typeof env === "object") {
      for (const s of Array.isArray(env.speakers) ? env.speakers : []) addSpeaker(s?.id, s?.name);
      for (const c of Array.isArray(env.credentials) ? env.credentials : []) addCred(c?.id, c?.ownerId, c?.label);
    }
    if (
      (isUserItem(item) || item.kind === "ContextCompaction") &&
      item.body.screenedLabels &&
      typeof item.body.screenedLabels === "object"
    ) {
      screenedLabels = item.body.screenedLabels as ScreenedLabels;
    }
  }
  const speakers = [...speakersByKey.values()].sort((a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name));
  const credentials = [...credsByKey.values()].sort(
    (a, b) => a.id.localeCompare(b.id) || a.label.localeCompare(b.label),
  );
  const environmentLabels =
    speakers.length || credentials.length
      ? { ...(speakers.length ? { speakers } : {}), ...(credentials.length ? { credentials } : {}) }
      : undefined;
  return {
    ...(environmentLabels ? { environmentLabels } : {}),
    ...(screenedLabels ? { screenedLabels } : {}),
    ...(lastUserAt !== undefined ? { lastUserAt } : {}),
  };
}

export function membershipEvent(
  current: ReadonlyArray<{ principalId: string; displayName: string; slackId?: string }> | undefined,
  history: readonly Item[],
  sessionId: string,
): { text: string; record?: RosterSnapshot } {
  if (!current) return { text: "" };
  const roster = current
    .map((m) => ({ id: m.principalId, name: m.displayName }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const record = { roster, sessionId };
  const previous = previousRoster(history);
  if (!previous) return { text: "", record };
  const changes = rosterChanges(current, previous);
  const joined = changes.joined.toSorted((a, b) => a.principalId.localeCompare(b.principalId)).map(memberLabel);
  const left = changes.left.map((m) => m.name);
  const parts = [
    joined.length ? `Joined: ${joined.join(", ")}.` : "",
    left.length ? `Left: ${left.join(", ")}.` : "",
  ].filter(Boolean);
  return { text: parts.join(" "), record };
}

function rosterOf(item: Item): RosterSnapshot | undefined {
  const snapshot = item.body.rosterSnapshot as Partial<RosterSnapshot> | undefined;
  return Array.isArray(snapshot?.roster) && typeof snapshot.sessionId === "string"
    ? (snapshot as RosterSnapshot)
    : undefined;
}

interface GuidanceSnapshot {
  version: number;
  sessionId: string;
}

export function guidanceUpdateEvent(
  guidance: { version: number; personal: boolean; revisions: readonly PersistedSoulRevision[] },
  history: readonly Item[],
  sessionId: string,
): { text: string; record: GuidanceSnapshot } {
  const record = { version: guidance.version, sessionId };
  const { previous } = retainedSnapshot(history, guidanceOf);
  if (!previous || previous.version >= guidance.version) return { text: "", record };
  const newer = guidance.revisions.filter((r) => r.version > previous.version);
  const sources = [...new Set(newer.map((r) => r.sessionId))];
  if (sources.length === 1 && sources[0] === sessionId) return { text: "", record };
  const elsewhere = sources.filter((s): s is string => !!s && s !== sessionId).map((s) => s.slice(0, 7));
  let where = "";
  if (elsewhere.length) where = `In a different session (${elsewhere.join(", ")}) `;
  else if (sources.includes(undefined)) where = "Outside this session ";
  const who = guidance.personal
    ? "the user updated their standing guidance"
    : "this conversation's standing guidance was updated";
  const content = (version: number) => guidance.revisions.find((r) => r.version === version)?.content;
  const lines = (text: string) =>
    new Set(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    );
  const baseline = previous.version === 0 ? "" : content(previous.version);
  let change = "; the current text is in your instructions";
  if (baseline !== undefined) {
    const before = lines(baseline);
    const after = lines(content(guidance.version) ?? "");
    const added = [...after].filter((line) => !before.has(line));
    const removed = [...before].filter((line) => !after.has(line));
    if (!added.length && !removed.length) return { text: "", record };
    change = [
      added.length ? `: "${added.join("\n")}"` : "",
      removed.length ? `${added.length ? ". It no longer says" : ", removing"}: "${removed.join("\n")}"` : "",
    ].join("");
  }
  const sentence = `${where}${who}${change}.`;
  return {
    text: `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)} Follow it moving forward but no need to directly mention you're doing so.`,
    record,
  };
}

function guidanceOf(item: Item): GuidanceSnapshot | undefined {
  const snapshot = item.body.guidanceSnapshot as Partial<GuidanceSnapshot> | undefined;
  return typeof snapshot?.version === "number" && typeof snapshot.sessionId === "string"
    ? (snapshot as GuidanceSnapshot)
    : undefined;
}

function trimmedEntries(record: Record<string, string> | undefined) {
  const entries = Object.entries(record ?? {})
    .map(([k, v]) => [k.trim(), String(v).trim()] as const)
    .filter(([k, v]) => k && v)
    .sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
  return [...new Map(entries)];
}

export function shownPlace(surface: string | undefined, ctx: GatewayContext | undefined, dm: boolean) {
  const location = ctx?.location?.trim();
  const details = trimmedEntries(ctx?.details);
  return {
    ...(location && !(dm && (surface ?? "").trim()) ? { location } : {}),
    ...(details.length ? { details: Object.fromEntries(details) } : {}),
  };
}

const CLIENT_LINES: Record<ClientSurface, string> = {
  desktop: "Client: desktop app",
  browser: "Client: browser",
  ios: "Client: iOS app",
};

interface ClientSurfaceSnapshot {
  client: ClientSurface;
  sessionId: string;
  desktopClientId?: string;
  desktopName?: string;
}

export function clientLine(snapshot: Pick<ClientSurfaceSnapshot, "client" | "desktopName">): string {
  const machine = snapshot.client === "desktop" && snapshot.desktopName ? ` on ${snapshot.desktopName}` : "";
  return `${CLIENT_LINES[snapshot.client]}${machine}.`;
}

export function clientSurfaceEvent(
  client: ClientSurface | undefined,
  history: readonly Item[],
  sessionId: string,
  turn: { desktopClientId?: string; desktopName?: string; resumed?: boolean },
): { text: string; record?: ClientSurfaceSnapshot } {
  if (!client) return { text: "" };
  const desktop = client === "desktop";
  const record: ClientSurfaceSnapshot = {
    client,
    sessionId,
    ...(desktop && turn.desktopClientId ? { desktopClientId: turn.desktopClientId } : {}),
    ...(desktop && turn.desktopName ? { desktopName: turn.desktopName } : {}),
  };
  const text = clientLine(record);
  if (turn.resumed) {
    const { previous } = retainedSnapshot(history, clientSurfaceOf);
    if (previous && clientLine(previous) === text) return { text: "" };
  }
  return { text, record };
}

export function conversationHeaderEvent(
  header: string | undefined,
  history: readonly Item[],
): { text: string; record?: string | null } {
  const text = header?.trim() ?? "";
  const previous = history.findLast((item) => isUserItem(item) && item.body.conversationHeader !== undefined)?.body
    .conversationHeader;
  if (text) return previous === text ? { text: "" } : { text, record: text };
  return typeof previous === "string" ? { text: "", record: null } : { text: "" };
}

function clientSurfaceOf(item: Item): ClientSurfaceSnapshot | undefined {
  const snapshot = item.body.clientSurface as Partial<ClientSurfaceSnapshot> | undefined;
  return snapshot?.client && snapshot.client in CLIENT_LINES && typeof snapshot.sessionId === "string"
    ? (snapshot as ClientSurfaceSnapshot)
    : undefined;
}

export function renderGatewayContext(
  surface: string | undefined,
  ctx?: GatewayContext,
  dmWith?: string,
  label?: string,
): string {
  const gateway = (surface ?? "").trim();
  const { location } = shownPlace(surface, ctx, dmWith !== undefined);
  const details = trimmedEntries({ ...ctx?.hostIds, ...ctx?.details });
  const instructions = ctx?.instructions?.trim();
  if (!gateway && !location && details.length === 0 && !instructions) return "";

  const lines = ["## Where you are"];
  const named = label ?? gateway;
  const place = named ? `${named.charAt(0).toUpperCase()}${named.slice(1)}` : "";
  if (place && dmWith) lines.push(`${place} DM with ${dmWith}.`);
  else if (place && location) lines.push(`${place}, in ${location}.`);
  else if (place) lines.push(`${place} conversation.`);
  else if (location) lines.push(`In ${location}.`);
  if (details.length) {
    lines.push("Identifiers for this conversation (use these if you need to act on it directly):");
    for (const [k, v] of details) lines.push(`- ${k}: ${v}`);
  }
  if (gateway.toLowerCase() === "web") lines.push("Crons you create here post back here.");
  if (instructions) lines.push(instructions);
  return lines.join("\n");
}

export function sharedFilesSystemSection(handles: readonly GrantedHandle[]): string {
  const total = new Set(handles.map((h) => h.handlePath)).size;
  if (!total) return "";
  return `## Files\n${total} ${total === 1 ? "file is" : "files are"} shared with you; list and read them with the \`files\` tool.`;
}

export function environmentNote(text: string): string {
  if (!text.trim()) return "";
  return `<environment>\n${text.trim()}\n</environment>`;
}

export function senderNote(name: string | undefined): string {
  const n = name?.trim();
  return n ? `This message is from @${n}.` : "";
}

export function deliveryMenu(candidates: CandidateDestination[], defaultKey: string | undefined): string {
  const lines = candidates
    .toSorted((a, b) => a.key.localeCompare(b.key))
    .map(
      (c) =>
        `- ${c.label}${c.key === defaultKey ? " (default — where we're talking now)" : ""}: destinationKey \`${c.key}\``,
    );
  return [
    "## Where scheduled tasks post",
    "When you schedule a cron here, it delivers to the default below unless you pass a different",
    "`destinationKey` to the `cron` tool on create, or move an existing one with `cron`",
    "action=retarget. A `destinationKey` may only come from this list — these are the destinations",
    "authenticated for this conversation. To schedule something privately for whoever asked instead,",
    'pass `scope:"personal"` (it runs at their personal scope and DMs them).',
    ...lines,
  ].join("\n");
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EVERY_WEEKDAY_OCCURRENCE = 63;

const clockTime = (hour: number, minute: number): string =>
  new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(
    Date.UTC(2000, 0, 1, hour, minute),
  );

const setIndexes = (field: number[]): number[] => field.flatMap((value, index) => (value ? [index] : []));

function shortCron(expression: string): string {
  const pattern = new CronPattern(expression);
  const [minute, ...moreMinutes] = setIndexes(pattern.minute);
  const weekdays = setIndexes(pattern.dayOfWeek);
  const hours = setIndexes(pattern.hour);
  const listedHours = expression.trim().split(" ")[1]?.split(",").length;
  const plain =
    minute !== undefined &&
    hours.length === listedHours &&
    !moreMinutes.length &&
    setIndexes(pattern.second).join() === "0" &&
    pattern.starDOM &&
    pattern.starYear &&
    pattern.month.every(Boolean) &&
    !pattern.lastDayOfMonth &&
    !pattern.lastWeekday &&
    weekdays.every((day) => pattern.dayOfWeek[day] === EVERY_WEEKDAY_OCCURRENCE);
  if (!plain) return cronstrue.toString(expression.replaceAll("#L", "L"));
  const days = pattern.starDOW ? "daily" : weekdays.map((day) => WEEKDAYS[day]).join("/");
  return `${hours.map((hour) => clockTime(hour, minute)).join(", ")} ${days}`;
}

function shortInterval(everyMs: number): string {
  for (const [size, unit] of [
    [3_600_000, "h"],
    [60_000, "min"],
    [1000, "s"],
  ] as const) {
    if (everyMs % size === 0) return `every ${everyMs / size} ${unit}`;
  }
  return `every ${everyMs} ms`;
}

function zonedParts(timezone: string, nowMs: number): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(nowMs);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function scheduleLabel(c: Cron): { label: string; timezone?: string } {
  const schedule = c.schedule;
  const timezone = schedule.timezone ?? DEFAULT_CRON_TIMEZONE;
  if (schedule.cron) return { label: shortCron(schedule.cron), timezone };
  if (schedule.everyMs != null) return { label: shortInterval(schedule.everyMs) };
  const at = zonedParts(timezone, schedule.firstFireAt ?? c.createdAt);
  return {
    label: `once at ${at.year}-${at.month}-${at.day} ${clockTime(Number(at.hour), Number(at.minute))}`,
    timezone,
  };
}

export function renderStandingObligations(crons: Cron[], webhooks: Webhook[], monitors: Monitor[]): string {
  const summary = (text: string) => (text.length > 100 ? `${text.slice(0, 97)}…` : text);
  const schedules = crons
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((c) => ({ title: summary(c.title || "Untitled scheduled task"), ...scheduleLabel(c) }));
  const zones = [...new Set(schedules.flatMap((s) => (s.timezone ? [s.timezone] : [])))];
  const lines = [
    ...schedules.map((s) => `- ${s.title} — ${s.label}${zones.length > 1 && s.timezone ? ` (${s.timezone})` : ""}`),
    ...webhooks.toSorted((a, b) => a.id.localeCompare(b.id)).map((w) => `- Webhook: ${summary(w.title || w.action)}`),
    ...monitors
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .map((m) => `- Job watch: ${summary(m.purpose ?? m.command)}`),
  ];
  return [
    `## Crons scheduled here${zones.length === 1 ? ` (${zones[0]})` : ""}`,
    ...(lines.length ? lines : ["Nothing is scheduled here."]),
  ].join("\n");
}

const ROSTER_CAP = 20;
function rosterShown(members: readonly DirectoryMember[]): DirectoryMember[] {
  return members.toSorted((a, b) => a.principalId.localeCompare(b.principalId)).slice(0, ROSTER_CAP);
}

export function renderConversationRoster(members: DirectoryMember[]): string | null {
  if (members.length === 0) return null;
  const lines = rosterShown(members).map(rosterMemberLine);
  const more = members.length > ROSTER_CAP ? `\n…and ${members.length - ROSTER_CAP} more in this conversation.` : "";
  return (
    [
      "## Who's in this conversation",
      "Each is a distinct, real person from the company directory; a request naming someone means this person.",
      ...lines,
    ].join("\n") + more
  );
}

export function currentTimeBlock(timezone: string, nowMs: number): string {
  const at = zonedParts(timezone, nowMs);
  return `Local time: ${at.year}-${at.month}-${at.day} ${at.hour!.padStart(2, "0")}:${at.minute} ${at.timeZoneName} (${timezone})`;
}

const SYSTEM_CONTEXT_ORDER = [
  "Where you are",
  "Ephemeral session",
  "Fire-and-forget session",
  "Where scheduled tasks post",
  "Who's in this conversation",
  "Files",
  "Sandboxes",
  "Model access",
  "Crons scheduled here",
  "Personas",
  "Credentials",
  "Skills",
] as const;

export type SystemContextBlocks = Partial<Record<(typeof SYSTEM_CONTEXT_ORDER)[number], string>>;

export function renderSystemContext(blocks: SystemContextBlocks): string {
  return SYSTEM_CONTEXT_ORDER.map((key) => blocks[key] ?? "")
    .filter((block) => block.trim())
    .join("\n\n");
}

const LOAD_STALE_MS = 60_000;
const LOAD_FULL_SIGNAL = 0.85;

const ageText = (ms: number): string => {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / 3600)}h`;
};

const gb = (mb: number): string => (mb / 1024).toFixed(1);

export function sandboxLoadLine(
  resource: Pick<SandboxResource, "id" | "name" | "backend" | "holders">,
  sample: LoadSample | null,
  nowMs: number,
): string {
  const sessions = resource.holders?.length ?? 0;
  const memShare = sample ? sample.memUsedMb / sample.memTotalMb : 0;
  const diskShare = sample ? sample.diskUsedGb / sample.diskTotalGb : 0;
  const signal =
    sessions >= 2 ||
    (sample?.ioFull60 ?? 0) >= IO_SATURATED_FULL60 ||
    diskShare >= LOAD_FULL_SIGNAL ||
    memShare >= LOAD_FULL_SIGNAL;
  if (!signal) return "";
  const head = `Sandboxes: default "${resource.name || resource.id.slice(0, 8)}" (${resource.backend}) — ${sessions} ${sessions === 1 ? "session" : "sessions"} active`;
  if (!sample) return `${head} (no load sample yet). Scratch: available.`;
  const age = nowMs - sample.sampledAt;
  const io = sample.ioFull60 === null ? "" : `, io ${Math.round(sample.ioFull60)}% saturated`;
  const when = `${age > LOAD_STALE_MS ? "stale, " : ""}sampled ${ageText(age)} ago`;
  return `${head}${io}, load ${sample.load1}, mem ${gb(sample.memUsedMb)}/${gb(sample.memTotalMb)} GB, disk ${Math.round(diskShare * 100)}% full (${when}). Scratch: available.`;
}

export async function defaultSandboxLoadLine(
  resources: SandboxResources,
  scopeId: ScopeId,
  runId: string | undefined,
): Promise<string> {
  const resource = await resources.resolve(scopeId);
  if (!resource) return "";
  const holders = [...new Set([...(resource.holders ?? []), ...(runId ? [runId] : [])])];
  return sandboxLoadLine({ ...resource, holders }, await resources.load(resource.id), Date.now());
}
