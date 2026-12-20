import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Cron, CronFireLogEntry, CronSchedule } from "../../triggers/types.ts";
import { submissionHead, WATCH_KEY_MAX_LENGTH } from "../../cron/watch.ts";
import { effectiveFire, isPullKey, WATCH_ID_LENGTH } from "../../auto-pilot/pull-watch.ts";
import { intervalEnd } from "../../cron/schedule.ts";
import { formatCronRuntime } from "../../cron/runtime.ts";
import { CRON_FIRE_NOTE_MAX_CHARS } from "../../api/control-service.ts";
import { utcMinute } from "../../util/time.ts";
import { text, type ToolKit } from "./kit.ts";
import { listOrder, pageOf, previewText, previewTrims } from "./listing.ts";

function fmtCronSchedule(c: { schedule: CronSchedule }): string {
  const s = c.schedule;
  if (s.cron) return `${s.cron}${s.timezone ? ` (${s.timezone})` : ""}`;
  if (s.everyMs != null) return `every ${Math.max(1, Math.round(s.everyMs / 60_000))}m${intervalEnd(s)}`;
  if (s.firstFireAt != null) return `once at ${new Date(s.firstFireAt).toISOString()}`;
  return "no schedule";
}

interface CronLike extends Pick<Cron, "watchKey" | "watchSubmitSha" | "watchedHeadSha" | "directMergeClaimed"> {
  runtime?: import("../agent.ts").RuntimeChoice | null;
  id: string;
  title?: string;
  enabled: boolean;
  archived?: boolean;
  schedule: CronSchedule;
  action?: string;
  message?: string;
  nextFireAt?: number;
  deferUntil?: number;
  destination?: { type: string; target: string };
  lastFireNote?: { text: string; at: number; by?: string };
  script?: { command: string };
  botActor?: boolean;
  loopId?: string;
  sharedFrom?: string;
  sharedBy?: string;
  forkedAt?: number;
  copies?: Array<{ id: string; owner: string; status: string }>;
}

function fmtSharing(c: CronLike): string {
  let out = "";
  if (c.sharedFrom)
    out += c.forkedAt
      ? `\n    shared copy of ${c.sharedFrom}${c.sharedBy ? ` (${c.sharedBy})` : ""}, since edited here: the original's edits no longer reach it`
      : `\n    linked copy of ${c.sharedFrom}${c.sharedBy ? ` (${c.sharedBy})` : ""}: source edits update and pause it until edited here${c.enabled ? "" : "; paused until its owner turns it on"}`;
  if (c.copies?.length) out += `\n    shared with: ${c.copies.map((k) => `${k.owner} (${k.status})`).join(", ")}`;
  return out;
}

function fmtCronLine(c: CronLike, preview = false): string {
  const body = c.action || c.message;
  let shown: string | undefined;
  if (body) shown = preview ? previewText(body) : body;
  const what = shown ? `${c.action ? "task" : "text"}: ${shown}` : "";
  let state = " [paused]";
  if (c.archived) state = " [archived]";
  else if (c.enabled) state = "";
  let limit = "read-only";
  if (submissionHead(c)) limit = `submit only ${c.watchSubmitSha}`;
  else if (c.directMergeClaimed) limit += `, direct merge already attempted for ${c.watchSubmitSha}`;
  else if (c.watchKey && isPullKey(c.watchKey)) limit += `, head ${c.watchedHeadSha ?? "unverified"}`;
  const watch = c.watchKey ? ` [watch ${c.watchKey}, ${limit}]` : "";
  const dest = c.destination ? ` → ${c.destination.type}:${c.destination.target}` : "";
  let fire = c.nextFireAt;
  if (c.watchKey && isPullKey(c.watchKey)) fire = c.enabled && !c.archived ? effectiveFire(c) : undefined;
  const next = fire ? ` (next ${new Date(fire).toISOString()})` : "";
  const note =
    !preview && c.lastFireNote && Number.isFinite(c.lastFireNote.at)
      ? `\n    shift-change note (${utcMinute(c.lastFireNote.at)}${c.lastFireNote.by ? `, by ${c.lastFireNote.by}` : ""}): ${c.lastFireNote.text}`
      : "";
  const runtime = c.runtime ? `\n    runtime: ${formatCronRuntime(c.runtime)}` : "";
  const script = c.script && !preview ? `\n    script: ${c.script.command}` : "";
  const authority =
    !preview && c.botActor
      ? `\n    bot-made: bot work made or edited this ${c.loopId ? "loop" : "cron"}, so it carries no person's authority; its owner can recreate it to run it as themselves`
      : "";
  return `${c.id}${c.title ? ` "${c.title}"` : ""} — ${fmtCronSchedule(c)}${dest}${state}${watch}${next}${what ? `\n    ${what}` : ""}${runtime}${script}${authority}${preview ? "" : fmtSharing(c)}${note}`;
}

function fmtCronCreated(r: {
  cron: CronLike;
  recipient?: { displayName: string };
  channel?: { name: string };
  group?: { groupId: string };
}): string {
  let to = "";
  if (r.recipient) to = `\nAddressed to ${r.recipient.displayName} (DM).`;
  else if (r.channel) to = `\nAddressed to #${r.channel.name}.`;
  else if (r.group) to = `\nAddressed to a group DM.`;
  return `Created cron ${fmtCronLine(r.cron)}${to}`;
}

function fmtCronRunLine(entry: CronFireLogEntry): string {
  let lifecycle: string | null = null;
  if (entry.status === "running") {
    lifecycle = `in flight for ${Math.max(0, Math.round((Date.now() - entry.firedAt) / 60_000))}m`;
  } else if (entry.endedAt !== undefined) {
    lifecycle = `took ${Math.max(0, Math.round((entry.endedAt - entry.firedAt) / 1000))}s`;
  }
  const bits = [
    new Date(entry.firedAt).toISOString(),
    `status=${entry.status ?? "unknown"}`,
    lifecycle,
    `fireKey=${entry.fireKey}`,
    entry.sessionId ? `session=${entry.sessionId}` : null,
    entry.note ? `note=${entry.note}` : null,
    entry.reply ? `reply=${entry.reply}` : null,
  ].filter((bit): bit is string => bit !== null);
  return `- ${bits.join("; ")}`;
}

export function cronTools(kit: ToolKit) {
  const { ref, recordCall, recordResult, unavailable, isUnavailable } = kit;
  const cron = defineTool({
    name: "cron",
    label: "cron",
    description:
      "Schedule future or recurring work and manage it. Confirm the timing with the user before creating. One job = one cron: use watchKey for a bounded watch; otherwise list first and patch an existing job.\n" +
      'create: always set `title`, a distinctive 2-5 word label for what the cron is FOR (e.g. "Gmail unread digest"), never the command or a generic word. ' +
      "Give either `task` (a prompt re-evaluated at each fire) or `text` (exact words to relay). " +
      "When a cron posts something the user reads for its content, like a digest or report, show them a sample right after creating it (a test run, or a preview of what a fire would post, with anything consequential stubbed) so they approve the format before the first real fire; watches, reminders and follow-ups need no demo. When a task runs a script, first run that exact command once end to end without marking its work done by other means. " +
      "`script` hands a task cron's routine work to a command run first at each fire, leaving the agent turn for judgment: exit 0 means it handled the fire and no agent turn runs; exit 1 wakes the agent with its output. " +
      "Setting a script runs it once for real right away, and it is refused unless that run exits 0 or 1. " +
      "Neither `script` nor `task` may run code from a sandbox disk (no `python3 /home/…/x.py`, no `cd ~/workspace/…`): sandboxes get recreated and are per-conversation. " +
      'Keep script code inline in the command, or save it to Files and fetch it at run time: `curl -fsS -H "x-agent-capability: $AGENT_API_TOKEN" "$AGENT_API_URL/v1/files/<id>/content"`. ' +
      "Scripts use only POSIX tools, curl, /proc and the python3 standard library, and never install packages. " +
      "Name every handle in `script.credentials`; a script gets only the handles this cron's agent turn could use. On any error or doubt, exit 1. " +
      "`schedule`: {cron,timezone} for anything tied to a time of day or calendar (IANA timezone: the user's local one unless they name another; omit for this turn's), {everyMs} for sub-day polling only (first run one interval from now), or {firstFireAt} (epoch ms, one-shot; Date.now() means now). Never compute future epochs for calendar times.\n" +
      "DELIVERY: by default a cron posts back to this conversation; keep that for watches and follow-ups on work started here, and don't pick a DM just because this is one. " +
      'Otherwise set `recipient` (teammate → DM), `channel`, `participants` (member ids → an existing group DM; reach it once first), or `destinationKey` (from the "Where scheduled tasks post" menu); ' +
      'scope="personal" runs it at the asker\'s own scope and DMs them. Never put the destination inside `task`. retarget changes the destinationKey.\n' +
      "AUTHORITY: a fire runs as its owner with the owner's own standing — the same credentials, connections and (for org admins) admin authority the owner has; private-content admin reads still need the cron to live in the owner's DM or an Open conversation. Before a cron that will read admin data posts anywhere but its owner's DM, tell the owner who will see that output and act only on their explicit yes. Whoever rewrites a shared cron's task becomes its owner, except an org admin, whose rewrite keeps the owner. A cron bot work made or edited carries no person's authority.\n" +
      "ACCESS: a cron belongs to its creator (or active persona) and runs as its owner; everyone here can see it, only the owner, a persona write/owner holder, or an org admin can change it unless shared with permission=write; deleted at its next fire if the owner has left its private channel or group.\n" +
      'list: 25 per page. get: one in full. runs: the fire log (a fire shows as "running" from the moment it starts). ' +
      "patch: edit in place; it keeps its destination (after →), so retarget it or create one to post here instead. `task` is the standing instructions; durable run-state goes in this conversation's Files with the file ID left in the note (recurring non-loop crons only), never only in `task` or on sandbox disk; small progress state can live in the note itself. " +
      "delete: remove for good. run: fire once now (refused while a fire is running). disable: pause.\n" +
      `note (inside a fire): a one- or two-sentence shift-change note (max ${CRON_FIRE_NOTE_MAX_CHARS} chars) the next fire reads first; overwrites the previous one; never secret values (credential handles are fine).`,
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("create"),
        Type.Literal("list"),
        Type.Literal("get"),
        Type.Literal("runs"),
        Type.Literal("patch"),
        Type.Literal("delete"),
        Type.Literal("run"),
        Type.Literal("disable"),
        Type.Literal("retarget"),
        Type.Literal("note"),
      ]),
      id: Type.Optional(Type.String({ description: "The cron id (all actions except create/list)." })),
      distinctFromWatchIds: Type.Optional(
        Type.Array(Type.String({ minLength: WATCH_ID_LENGTH, maxLength: WATCH_ID_LENGTH, pattern: "^[0-9a-f]+$" }), {
          minItems: 1,
          uniqueItems: true,
          description:
            "Create retry only: exact pending watch IDs returned for unrelated work. Never for another check of those PRs.",
        }),
      ),
      watchSubmitSha: Type.Optional(
        Type.String({
          description:
            "create with watchKey: immutable full reviewed head for authorized PR submission only. Omit for PR-only or draft work.",
        }),
      ),
      watchKey: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: WATCH_KEY_MAX_LENGTH,
          description:
            "create: stable printable ASCII key without spaces for one bounded task requiring a final report. Silence on the last check sends a missing-result notice. Reuses the original watch unchanged; check returned task and schedule. No scripts.",
        }),
      ),
      title: Type.Optional(
        Type.String({
          description: 'create/patch: distinctive 2-5 word label for what it is FOR, e.g. "Gmail unread digest".',
        }),
      ),
      schedule: Type.Optional(
        Type.Object(
          {
            cron: Type.Optional(
              Type.String({ description: "5-field cron expression: minute hour day-of-month month day-of-week." }),
            ),
            timezone: Type.Optional(Type.String({ description: 'IANA timezone, e.g. "America/Los_Angeles".' })),
            everyMs: Type.Optional(
              Type.Integer({
                description: "Interval in ms for sub-day polling; >= 24h rejected.",
              }),
            ),
            until: Type.Optional(
              Type.Integer({
                description:
                  "With watchKey and everyMs only: last allowed scheduled slot (inclusive epoch ms). Late delivery is possible.",
              }),
            ),
            firstFireAt: Type.Optional(Type.Integer({ description: "Epoch ms for a one-shot; past times rejected." })),
          },
          { description: "create/patch: {cron,timezone} | {everyMs,until?} | {firstFireAt}." },
        ),
      ),
      task: Type.Optional(
        Type.String({ description: "create/patch: prompt re-evaluated at fire time. Use this OR text." }),
      ),
      text: Type.Optional(
        Type.String({ description: "create/patch: exact words to send verbatim. Use this OR task." }),
      ),
      recipient: Type.Optional(Type.String({ description: "create: a teammate's name to DM." })),
      channel: Type.Optional(Type.String({ description: "create: a channel name to post to." })),
      scope: Type.Optional(
        Type.Literal("personal", {
          description: "create: run at the asker's own scope and DM them; not with other destinations.",
        }),
      ),
      participants: Type.Optional(
        Type.Array(Type.String(), {
          description: "create: the other member ids of an existing group DM.",
        }),
      ),
      destinationKey: Type.Optional(
        Type.String({ description: 'create/retarget: a key from the "Where scheduled tasks post" menu.' }),
      ),
      session: Type.Optional(
        Type.Boolean({
          description: "Show as ongoing work in this conversation. create: default true; patch: omit to keep.",
        }),
      ),
      unfurlLinks: Type.Optional(Type.Boolean({ description: "create/patch: false suppresses Slack link previews." })),
      note: Type.Optional(
        Type.String({
          maxLength: CRON_FIRE_NOTE_MAX_CHARS,
          description: `note: the shift-change note (max ${CRON_FIRE_NOTE_MAX_CHARS} chars).`,
        }),
      ),
      runtime: Type.Optional(
        Type.Union(
          [
            Type.Null(),
            Type.Object({
              modelId: Type.String(),
              effortLevel: Type.Optional(Type.String()),
              fastMode: Type.Optional(Type.Boolean()),
            }),
          ],
          {
            description:
              "create/patch: runtime override for an agent task (null clears). Use runtime get for approved models; auto effort unsupported. Prefer a cheap model and low effort for simple tasks.",
          },
        ),
      ),
      script: Type.Optional(
        Type.Union(
          [
            Type.Null(),
            Type.Object({
              command: Type.String({ description: "Shell command run on the cron owner's computer." }),
              credentials: Type.Optional(
                Type.Array(Type.String(), { description: "Credential handles the command needs, as for execute." }),
              ),
              sandboxId: Type.Optional(Type.String({ description: "Run on this computer instead of the default." })),
            }),
          ],
          { description: "create/patch: the task cron's script (patch replaces; null removes)." },
        ),
      ),
      persona: Type.Optional(
        Type.Union([Type.Null(), Type.String()], {
          description:
            "create: persona (name, id or persona:<id>) owning the cron; defaults to the chat's active persona in a DM when you hold write/owner on it (pass null to keep your personal scope).",
        }),
      ),
      enabled: Type.Optional(Type.Boolean({ description: "patch: false pauses, true resumes." })),
      archived: Type.Optional(Type.Boolean({ description: "patch: true archives the cron." })),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "list: page size (default 25, max 100). runs: latest N entries (default 100).",
        }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "list: page offset from the previous footer." })),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      await recordCall(callId, { tool: "cron", action: params.action, ...(params.id ? { id: params.id } : {}) });
      const needId = (): string | null => (typeof params.id === "string" && params.id ? params.id : null);
      const missingId = () =>
        recordResult(
          callId,
          { tool: "cron", error: "id required" },
          text(`[error] cron ${params.action} requires \`id\`.`),
          true,
        );
      switch (params.action) {
        case "create": {
          if (!params.schedule)
            return recordResult(
              callId,
              { tool: "cron", error: "schedule required" },
              text("[error] cron create requires `schedule` ({cron,timezone} | {everyMs} | {firstFireAt})."),
              true,
            );
          if (params.task === undefined && params.text === undefined) {
            return recordResult(
              callId,
              { tool: "cron", error: "task or text required" },
              text("[error] cron create requires `task` (a prompt) or `text` (exact words)."),
              true,
            );
          }
          const r = await tc.cronCreate({
            ...(params.distinctFromWatchIds !== undefined ? { distinctFromWatchIds: params.distinctFromWatchIds } : {}),
            ...(params.watchKey !== undefined ? { watchKey: params.watchKey } : {}),
            ...(params.watchSubmitSha !== undefined ? { watchSubmitSha: params.watchSubmitSha } : {}),
            schedule: params.schedule,
            ...(params.runtime !== undefined ? { runtime: params.runtime } : {}),
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.task !== undefined ? { action: params.task } : {}),
            ...(params.text !== undefined ? { text: params.text } : {}),
            ...(params.recipient !== undefined ? { recipient: params.recipient } : {}),
            ...(params.channel !== undefined ? { channel: params.channel } : {}),
            ...(params.scope !== undefined ? { scope: params.scope } : {}),
            ...(Array.isArray(params.participants) ? { participants: params.participants } : {}),
            ...(params.destinationKey !== undefined ? { destinationKey: params.destinationKey } : {}),
            ...(params.unfurlLinks !== undefined ? { unfurlLinks: params.unfurlLinks } : {}),
            ...(params.session !== undefined ? { session: params.session } : {}),
            ...(params.script ? { script: params.script } : {}),
            ...(params.persona !== undefined ? { persona: params.persona } : {}),
          });
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) {
            const cand = r.candidates?.length
              ? `\nCandidates: ${r.candidates.map((c) => `${c.label} (${c.id})`).join(", ")}`
              : "";
            return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}${cand}`), true);
          }
          return recordResult(
            callId,
            {
              tool: "cron",
              id: r.cron.id,
              ...(params.watchKey === undefined ? { created: true } : {}),
              ...(r.recipient ? { recipient: r.recipient } : {}),
              ...(r.channel ? { channel: r.channel } : {}),
              ...(r.group ? { group: r.group } : {}),
            },
            text(
              params.watchKey === undefined ? fmtCronCreated(r) : `Watch (created or reused) ${fmtCronLine(r.cron)}`,
            ),
          );
        }
        case "list": {
          const r = await tc.cronList();
          if (isUnavailable(r)) return unavailable(callId, "cron");
          const items = [
            ...r.crons.map((c) => ({ c, prefix: "" })),
            ...r.visible.map((c) => ({ c, prefix: `(read-only, ${c.scopeName ?? c.ownerScopeId}) ` })),
          ].sort((a, b) => listOrder(a.c, b.c));
          if (!items.length)
            return recordResult(callId, { tool: "cron", count: 0, visible: 0 }, text("(no crons scheduled here)"));
          const { page, offset, note } = pageOf(items, params);
          const trimmed = page.some(({ c }) => previewTrims(c.action || c.message));
          const lines = page.map(({ c, prefix }) => `- ${prefix}${fmtCronLine(c, true)}`);
          const footer = [note, trimmed ? "task text is trimmed — action=get shows a cron in full" : null]
            .filter(Boolean)
            .join("; ");
          return recordResult(
            callId,
            {
              tool: "cron",
              count: r.crons.length,
              visible: r.visible.length,
              shown: page.length,
              ...(offset > 0 ? { offset } : {}),
            },
            text([...lines, ...(footer ? [`(${footer})`] : [])].join("\n")),
            false,
            undefined,
            false,
            r.visible.length ? { provenance: "external", source: "shared crons" } : undefined,
          );
        }
        case "get": {
          const id = needId();
          if (!id) return missingId();
          const r = await tc.cronGet(id);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          let origin = "";
          if (r.cron.watchKey && isPullKey(r.cron.watchKey))
            origin = r.watchHere ? "[same requester, scope and session] " : "[different watch origin] ";
          return recordResult(
            callId,
            { tool: "cron", id },
            text(origin + fmtCronLine(r.cron)),
            false,
            undefined,
            false,
            {
              provenance: "external",
              source: "shared crons",
            },
          );
        }
        case "runs": {
          const id = needId();
          if (!id) return missingId();
          const r = await tc.cronRuns(id, params.limit !== undefined ? { limit: params.limit } : undefined);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          const lines = r.runs.map(fmtCronRunLine);
          const suffix =
            r.runs.length === r.total
              ? ""
              : `\n(showing the latest ${r.runs.length} of ${r.total}; pass a larger limit for more)`;
          const noteLine =
            r.cron.lastFireNote && Number.isFinite(r.cron.lastFireNote.at)
              ? `\n(shift-change note (${utcMinute(r.cron.lastFireNote.at)}${r.cron.lastFireNote.by ? `, by ${r.cron.lastFireNote.by}` : ""}): ${r.cron.lastFireNote.text})`
              : "";
          return recordResult(
            callId,
            { tool: "cron", id, count: r.runs.length, total: r.total },
            text(lines.length ? `${lines.join("\n")}${suffix}${noteLine}` : "(no recorded fires for this cron)"),
            false,
            undefined,
            false,
            { provenance: "external", source: "shared crons" },
          );
        }
        case "patch": {
          const id = needId();
          if (!id) return missingId();
          const r = await tc.cronPatch(id, {
            ...(params.runtime !== undefined ? { runtime: params.runtime } : {}),
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.task !== undefined ? { action: params.task } : {}),
            ...(params.text !== undefined ? { text: params.text } : {}),
            ...(params.schedule !== undefined ? { schedule: params.schedule } : {}),
            ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
            ...(params.archived !== undefined ? { archived: params.archived } : {}),
            ...(params.unfurlLinks !== undefined ? { unfurlLinks: params.unfurlLinks } : {}),
            ...(params.session !== undefined ? { session: params.session } : {}),
            ...(params.script !== undefined ? { script: params.script } : {}),
          });
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(callId, { tool: "cron", id }, text(`Updated cron ${fmtCronLine(r.cron)}`));
        }
        case "delete": {
          const id = needId();
          if (!id) return missingId();
          const r = await tc.cronDelete(id);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(callId, { tool: "cron", id, deleted: true }, text(`Deleted cron ${id}.`));
        }
        case "disable": {
          const id = needId();
          if (!id) return missingId();
          const r = await tc.cronSetEnabled(id, false);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(callId, { tool: "cron", id, enabled: false }, text(`Paused cron ${id}.`));
        }
        case "run": {
          const id = needId();
          if (!id) return missingId();
          const r = await tc.cronRun(id);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(
            callId,
            { tool: "cron", id, ran: true },
            text(`Fired cron ${id} — the run is starting now and delivers on its own when it finishes.`),
          );
        }
        case "note": {
          const id = needId();
          if (!id) return missingId();
          if (typeof params.note !== "string" || !params.note.trim()) {
            return recordResult(
              callId,
              { tool: "cron", error: "note required" },
              text("[error] cron note requires `note` (the short message the next fire reads)."),
              true,
            );
          }
          const r = await tc.cronNote(id, params.note);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(
            callId,
            { tool: "cron", id, noted: r.applied },
            text(
              r.applied
                ? `Noted — the next fire of ${id} will see it.`
                : `[not stored] a newer shift-change note for ${id} already exists — the next fire will see that one instead.`,
            ),
          );
        }
        case "retarget": {
          const id = needId();
          if (!id) return missingId();
          if (typeof params.destinationKey !== "string" || !params.destinationKey) {
            return recordResult(
              callId,
              { tool: "cron", error: "destinationKey required" },
              text("[error] cron retarget requires `destinationKey` (a key from the delivery menu)."),
              true,
            );
          }
          const r = await tc.cronRetarget(id, params.destinationKey);
          if (isUnavailable(r)) return unavailable(callId, "cron");
          if (!r.ok) return recordResult(callId, { tool: "cron", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(callId, { tool: "cron", id }, text(`Retargeted cron ${fmtCronLine(r.cron)}`));
        }
      }
    },
  });

  return { cron };
}
