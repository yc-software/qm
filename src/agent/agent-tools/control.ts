import { OWNER_ADMIN_ACTIONS, adminOperations } from "../../tools/admin.ts";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ARTIFACT_NOUN, splitToScope } from "../../api/artifact-share.ts";
import { errMessage } from "../../util/errors.ts";
import { replaceUnique } from "../../util/text.ts";
import { redactSecrets } from "../../../plugins/chassis/src/redact-secrets.ts";
import { WEBHOOK_SCHEMES } from "../../webhooks/verifiers.ts";
import { NeedsApproval } from "../../tools/primitives.ts";
import { text, type ToolKit } from "./kit.ts";
import { listOrder, pageOf, previewText } from "./listing.ts";

const WEBHOOK_ACTION_PREVIEW_CHARS = 2000;

export function controlPlaneTools(kit: ToolKit) {
  const { ref, recordCall, recordResult, unavailable, isUnavailable, resourceTool } = kit;
  const webhook = defineTool({
    name: "webhook",
    label: "webhook",
    description:
      "Inbound webhooks: a turn runs whenever an external system POSTs to the URL. Confirm with the user before creating one.\n" +
      'create: always set `title`, a distinctive 2-5 word label for what the webhook is FOR (e.g. "GitHub PR review"), never the command or a generic word; `task` (what to do per event; the payload is appended), `verification`, optional `filters` and `destinationKey` (same delivery menu as crons). ' +
      "For hmac-sha256 and token (senders that cannot sign) generate a strong random secret; for every other scheme the user supplies the sender's signing secret. " +
      "The result shows the public `url` and `secret` once; relay both verbatim to the user, who must configure the sender before it fires.\n" +
      "list: 25 per page, secrets elided. update: replace one's title, task and/or filters (same URL and secret; `filters: []` removes them). disable: pause one.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("create"),
        Type.Literal("list"),
        Type.Literal("update"),
        Type.Literal("disable"),
      ]),
      id: Type.Optional(Type.String({ description: "update/disable: the webhook id." })),
      title: Type.Optional(
        Type.String({
          description: "create/update: the webhook's label.",
        }),
      ),
      task: Type.Optional(Type.String({ description: "create/update: what to do on each event." })),
      verification: Type.Optional(
        Type.Object(
          {
            scheme: Type.Union(WEBHOOK_SCHEMES.map((scheme) => Type.Literal(scheme))),
            secret: Type.String({ description: "The signing secret or token." }),
          },
          { description: "create: request authentication." },
        ),
      ),
      filters: Type.Optional(
        Type.Array(
          Type.Object({
            path: Type.String({ description: "Dotted path into the payload." }),
            in: Type.Array(Type.String(), { description: "Values that pass." }),
          }),
          {
            description:
              'create/update: skip the turn unless the payload matches, e.g. [{path:"action",in:["opened"]}].',
          },
        ),
      ),
      destinationKey: Type.Optional(
        Type.String({ description: 'create: a key from the "Where scheduled tasks post" menu.' }),
      ),
      persona: Type.Optional(
        Type.Union([Type.Null(), Type.String()], {
          description: "create: persona (name, id or persona:<id>) that owns it.",
        }),
      ),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "list: page size (default 25, max 100)." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "list: page offset from the previous footer." })),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      await recordCall(callId, { tool: "webhook", action: params.action, ...(params.id ? { id: params.id } : {}) });
      switch (params.action) {
        case "create": {
          if (!params.verification || typeof params.task !== "string") {
            return recordResult(
              callId,
              { tool: "webhook", error: "verification and task required" },
              text(
                "[error] webhook create requires `task` (what to do per event) and `verification` ({scheme, secret?}).",
              ),
              true,
            );
          }
          const r = await tc
            .webhookCreate({
              ...(params.title !== undefined ? { title: params.title } : {}),
              action: params.task,
              verification: params.verification,
              ...(params.filters?.length ? { filters: params.filters } : {}),
              ...(params.destinationKey !== undefined ? { destinationKey: params.destinationKey } : {}),
              ...(params.persona !== undefined ? { persona: params.persona } : {}),
            })
            .catch((e: unknown) => {
              if (e instanceof NeedsApproval) return e;
              throw e;
            });
          if (r instanceof NeedsApproval) return kit.blockOnApproval(callId, r, undefined, { tool: "webhook" });
          if (isUnavailable(r)) return unavailable(callId, "webhook");
          if (!r.ok)
            return recordResult(callId, { tool: "webhook", error: r.code }, text(`[error] ${r.message}`), true);

          const secretLine = `\nSecret (shown once — store it): ${r.secret}`;
          const tokenUse =
            r.webhook.verification.scheme === "token"
              ? "\nThe sender sends the secret as `Authorization: Bearer <secret>`, or adds `?token=<secret>` to the URL if it cannot set headers."
              : "";
          return recordResult(
            callId,
            { tool: "webhook", id: r.webhook.id, url: r.url, secretShown: !!r.secret },
            text(
              `Registered webhook ${r.webhook.id}.\nInbound URL (give to the sender verbatim): ${r.url}${secretLine}${tokenUse}\nIt won't fire until the sender is pointed at this URL.`,
            ),
          );
        }
        case "list": {
          const r = await tc.webhookList();
          if (isUnavailable(r)) return unavailable(callId, "webhook");
          if (!r.length)
            return recordResult(callId, { tool: "webhook", count: 0 }, text("(no webhooks registered here)"));
          const { page, offset, note } = pageOf([...r].sort(listOrder), params);
          const lines = page.map(
            (w) =>
              `- ${w.id}${w.title ? ` "${w.title}"` : ""} (${w.verification.scheme}${w.enabled ? "" : ", paused"}): ${previewText(w.action, WEBHOOK_ACTION_PREVIEW_CHARS)}`,
          );
          return recordResult(
            callId,
            { tool: "webhook", count: r.length, shown: page.length, ...(offset > 0 ? { offset } : {}) },
            text([...lines, ...(note ? [`(${note})`] : [])].join("\n")),
          );
        }
        case "disable": {
          const id = typeof params.id === "string" && params.id ? params.id : null;
          if (!id)
            return recordResult(
              callId,
              { tool: "webhook", error: "id required" },
              text("[error] webhook disable requires `id`."),
              true,
            );
          const r = await tc.webhookDisable(id);
          if (isUnavailable(r)) return unavailable(callId, "webhook");
          if (!r.ok)
            return recordResult(callId, { tool: "webhook", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(callId, { tool: "webhook", id, enabled: false }, text(`Disabled webhook ${id}.`));
        }
        case "update": {
          const id = typeof params.id === "string" && params.id ? params.id : null;
          if (!id)
            return recordResult(
              callId,
              { tool: "webhook", error: "id required" },
              text("[error] webhook update requires `id` and a new `title`, `task` and/or `filters`."),
              true,
            );
          const r = await tc.webhookUpdate(id, {
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.task !== undefined ? { action: params.task } : {}),
            ...(params.filters !== undefined ? { filters: params.filters } : {}),
          });
          if (isUnavailable(r)) return unavailable(callId, "webhook");
          if (!r.ok)
            return recordResult(callId, { tool: "webhook", error: r.code }, text(`[error] ${r.message}`), true);
          return recordResult(
            callId,
            { tool: "webhook", id, updated: true },
            text(`Updated webhook ${id}. The next delivery uses the change; URL and secret are unchanged.`),
          );
        }
      }
    },
  });

  const guidance = defineTool({
    name: "guidance",
    label: "guidance",
    description:
      "Read or change your durable guidance: standing instructions for future turns. " +
      "Scope `channel`: how you behave in this channel (when to chime in unprompted, where replies land, 'whenever X, do Y' orders — evaluated on every message, so never build a poll or timer for them). " +
      "`conversation`: tone, defaults and preferences, shared by all of a person's sessions in a personal context. Default: channel if in one, else conversation. " +
      "Not for session pins (POST /v1/pins) or one-off facts (memory). " +
      "edit swaps one exact passage `old` for `new`; replace overwrites the scope's whole guidance with `content`. Org-wide policy sits above and cannot be overridden.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("read"), Type.Literal("replace"), Type.Literal("edit")]),
      scope: Type.Optional(Type.Union([Type.Literal("channel"), Type.Literal("conversation")])),
      content: Type.Optional(Type.String({ description: "replace: the full guidance." })),
      old: Type.Optional(Type.String({ description: "edit: exact passage appearing once." })),
      new: Type.Optional(Type.String({ description: "edit: replacement for `old`." })),
      ambientEnabled: Type.Optional(
        Type.Union([Type.Boolean(), Type.Null()], {
          description:
            "Channel only. true: judge every message for a reply; false: only when addressed; null: default.",
        }),
      ),
      bots: Type.Optional(
        Type.Record(Type.String(), Type.Boolean(), {
          description:
            "Channel only, keyed by Slack bot ID (read lists bots seen here): true lets that bot's posts wake you, false stops it. Other bots' posts are only context when a person speaks.",
        }),
      ),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      await recordCall(callId, {
        tool: "guidance",
        action: params.action,
        ...(params.scope ? { scope: params.scope } : {}),
      });

      const editError = (message: string) =>
        recordResult(
          callId,
          { tool: "guidance", scope, error: message },
          text(`[error] guidance edit ${message}.`),
          true,
        );
      const applyEdit = (current: string): { ok: true; next: string } | { ok: false; message: string } => {
        if (typeof params.old !== "string" || !params.old || typeof params.new !== "string")
          return { ok: false, message: "requires `old` (an exact passage of the current guidance) and `new`" };
        const replaced = replaceUnique(current, params.old, params.new);
        if (replaced.ok) return { ok: true, next: replaced.text };
        return replaced.reason === "missing"
          ? {
              ok: false,
              message:
                "found no exact match for `old` in this scope's own guidance; org policy layered above it cannot be edited",
            }
          : { ok: false, message: "found `old` more than once; include more surrounding text so it is unique" };
      };

      let scope = params.scope;
      let channel: Awaited<ReturnType<typeof tc.getStandingOrder>> | undefined;
      if (scope !== "conversation") {
        channel = await tc.getStandingOrder();
        if (!scope) scope = channel.ok ? "channel" : "conversation";
      }

      if (scope === "channel") {
        if (!channel!.ok) {
          return recordResult(
            callId,
            { tool: "guidance", scope, ok: false },
            text("[no channel scope here; use scope=conversation]"),
            true,
          );
        }
        if (params.action === "read") {
          const soul = tc.soulRead();
          const convoExists = !isUnavailable(soul) && !!soul.soul && soul.soul.trim().length > 0;
          const triggers = channel!.bots ?? {};
          const botLine = (id: string, name?: string) => `- ${id}${name ? ` (${name})` : ""}`;
          const enabled = Object.entries(triggers).map(([id, b]) => botLine(id, b.name));
          const others = channel!.otherBots ?? [];
          const ledger =
            (enabled.length ? "\n\nTrigger bots (their posts can wake you here):\n" + enabled.join("\n") : "") +
            (others.length
              ? "\n\nOther bots posting here recently (context only; enable with `bots`):\n" +
                others.map((b) => botLine(b.id, b.name)).join("\n")
              : "");
          const note = convoExists
            ? "\n\n(conversation-scope guidance also exists — read with scope=conversation)"
            : "";
          let ambientState = "default";
          if (channel!.ambientEnabled !== undefined) ambientState = channel!.ambientEnabled ? "on" : "off";
          const ambient = `\n\nAmbient replies: ${ambientState}`;
          const body =
            (channel!.orders.trim() ? channel!.orders : "[no channel guidance set]") + ambient + ledger + note;
          return recordResult(callId, { tool: "guidance", scope, ok: true }, text(body));
        }
        let orders = typeof params.content === "string" ? params.content : undefined;
        if (params.action === "edit") {
          const edited = applyEdit(channel!.orders);
          if (!edited.ok) return editError(edited.message);
          orders = edited.next;
        } else if (typeof orders !== "string" && params.bots === undefined && params.ambientEnabled === undefined) {
          return recordResult(
            callId,
            { tool: "guidance", scope, error: "content, bots, or ambientEnabled required" },
            text(
              "[error] guidance replace needs `content` (the full new channel guidance), `bots`, and/or `ambientEnabled`.",
            ),
            true,
          );
        }
        const r = await tc.setStandingOrder(
          orders,
          params.bots,
          params.ambientEnabled,
          params.action === "edit" ? channel!.orders : undefined,
        );
        if (!r.ok)
          return recordResult(callId, { tool: "guidance", scope, ok: false }, text(`[error] ${r.message}`), true);
        return recordResult(callId, { tool: "guidance", scope, ok: true }, text("[channel guidance updated]"));
      }

      if (params.ambientEnabled !== undefined) {
        return recordResult(
          callId,
          { tool: "guidance", scope, error: "ambientEnabled is channel scope only" },
          text("[error] `ambientEnabled` applies only to channel scope."),
          true,
        );
      }

      if (params.action === "read") {
        const r = tc.soulRead();
        if (isUnavailable(r)) return unavailable(callId, "guidance");
        return recordResult(
          callId,
          { tool: "guidance", scope, soulVersion: r.soulVersion },
          text(r.soul ? r.soul : "(no standing instructions set)"),
        );
      }
      let content = params.content;
      let expectedVersion: number | undefined;
      if (params.action === "edit") {
        const current = tc.soulRead();
        if (isUnavailable(current)) return unavailable(callId, "guidance");
        const edited = applyEdit(current.soul ?? "");
        if (!edited.ok) return editError(edited.message);
        content = edited.next;
        expectedVersion = current.soulVersion;
      } else if (typeof content !== "string") {
        return recordResult(
          callId,
          { tool: "guidance", scope, error: "content required" },
          text("[error] guidance replace requires `content` (the full new standing instructions)."),
          true,
        );
      }
      const r = await tc.soulWrite(content, expectedVersion);
      if (isUnavailable(r)) return unavailable(callId, "guidance");
      if (!r.ok)
        return recordResult(callId, { tool: "guidance", scope, error: r.code }, text(`[error] ${r.message}`), true);
      return recordResult(
        callId,
        { tool: "guidance", scope, version: r.version },
        text(`Updated your standing instructions (now version ${r.version}).`),
      );
    },
  });

  const ARTIFACT_ID_DESCRIPTIONS = {
    file: "Artifact ID.",
    skill: "Skill id from skills list or search.",
    deploy: "App ID or handle.",
    cron: "Artifact ID.",
  };
  function sharingTool(type: "file" | "skill" | "deploy" | "cron"): ToolDefinition {
    const tool = { file: "files", skill: "skills", deploy: "apps", cron: "cron" }[type];
    let description = "Grant access to an artifact you own or can manage; write grantees can reshare too.";
    if (type === "cron")
      description =
        "Share a cron you own, manage via its persona, or hold write on. Unless it posts to a channel or group, a teammate (name or personal:<id>) gets a paused linked copy that runs as them, posts to their DM and keeps its persona until they turn it on (accept) or delete it (decline). Later edits update every unedited copy and pause it until its owner turns it back on. Channel/group crons, permission=write, or other scopes grant access to this cron itself.";
    if (type === "file")
      description =
        "Share a Files record by ID (upload a sandbox path with the helper from GET /v1/files/upload-client first).";
    if (type === "deploy")
      description =
        "Change access to an app you own or can manage: `public` (owner only), or toScope/email for signed-in access (external emails view-only).";
    return defineTool({
      name: "share",
      label: "share",
      description,
      parameters: Type.Object({
        id: Type.String({ description: ARTIFACT_ID_DESCRIPTIONS[type] }),
        toScope:
          type === "deploy"
            ? Type.Optional(
                Type.String({
                  description: '"org", channel:<id>, team:<id>, personal:<id>, persona:<id>, or a teammate name.',
                }),
              )
            : Type.String({
                description: '"org", channel:<id>, team:<id>, personal:<id>, persona:<id>, or a teammate name.',
              }),
        ...(type === "deploy"
          ? {
              email: Type.Optional(
                Type.String({
                  description: "Email granted view access; alternative to toScope.",
                }),
              ),
              public: Type.Optional(
                Type.Boolean({
                  description: "true: anyone with the link; false: restricted.",
                }),
              ),
              notify: Type.Optional(
                Type.Boolean({
                  description: "false: skip the access DM and invite email.",
                }),
              ),
            }
          : {}),
        permission: Type.Optional(
          Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("none")], {
            description: "read (default), write (manage), or none (remove their access).",
          }),
        ),
        ...(type === "cron"
          ? {}
          : {
              move: Type.Optional(
                Type.Boolean({ description: "true: move it into toScope instead of sharing (owner only)." }),
              ),
            }),
      }),
      async execute(callId, args) {
        const params = args as {
          id: string;
          toScope?: string;
          email?: string;
          public?: boolean;
          permission?: "read" | "write" | "none";
          notify?: boolean;
          move?: boolean;
        };
        const tc = ref.current;
        if (!tc) return text("[error] no active tool context");
        const id = params.id;
        await recordCall(callId, { tool, action: "share", type, id });
        if (type === "deploy" && params.public !== undefined) {
          if (params.toScope !== undefined || params.email !== undefined)
            return recordResult(
              callId,
              { tool, action: "share", error: "bad_request" },
              text("[error] set public, email, or toScope, not more than one"),
              true,
            );
          const d = await tc.setAppPublic(id, params.public);
          return recordResult(
            callId,
            { tool, action: "share", type, id: d.id, public: d.public },
            text(`${d.name ?? d.id} is now ${d.public ? "public — anyone with the link can open it" : "restricted"}.`),
          );
        }
        if (!params.toScope && !params.email)
          return recordResult(
            callId,
            { tool, action: "share", error: "bad_request" },
            text("[error] toScope or email is required unless public is set"),
            true,
          );
        const r = await tc.shareArtifact({
          type,
          id,
          ...(params.toScope ? splitToScope(params.toScope) : {}),
          ...(params.email !== undefined ? { email: params.email } : {}),
          ...(params.permission !== undefined ? { permission: params.permission } : {}),
          ...(params.notify !== undefined ? { notify: params.notify } : {}),
          ...(params.move ? { move: true } : {}),
        });
        if (isUnavailable(r)) return unavailable(callId, tool);
        if (!r.ok) {
          const candidates = r.candidates?.length
            ? `\nCandidates: ${r.candidates.map((c) => `${c.label} (${c.id})`).join(", ")}`
            : "";
          return recordResult(
            callId,
            { tool, action: "share", error: r.code },
            text(`[error] ${r.message}${candidates}`),
            true,
          );
        }
        let invitationNote = "";
        if (params.notify === false) invitationNote = " No DM or invitation email sent.";
        else if (r.invitation?.emailSent) invitationNote = " App invitation email sent.";
        else if (r.invitation?.alreadyShared) invitationNote = " Already shared; no duplicate email sent.";
        else if (r.invitation)
          invitationNote = ` Access granted, but invitation email was not sent: ${r.invitation.emailProblem ?? "delivery unavailable"}`;
        if (r.invitation?.appUrl) invitationNote += ` App link: ${r.invitation.appUrl}`;
        if (r.copy?.existed) invitationNote = ` They already have linked copy ${r.copy.id}.`;
        else if (r.copy)
          invitationNote = ` Their linked copy ${r.copy.id} waits, paused, until they accept it; they were told in their DM.${r.copy.note ? ` ${r.copy.note}` : ""}`;
        return recordResult(
          callId,
          { tool, action: "share", verb: r.verb, type: r.type, id: r.id, target: r.target.scope },
          text(
            r.verb === "unshare"
              ? `Removed ${r.target.label}'s access to ${ARTIFACT_NOUN[type]} ${r.id}.`
              : `${r.verb === "move" ? "Moved" : "Shared"} ${ARTIFACT_NOUN[type]} ${r.id} → ${r.target.label}${r.verb === "share" ? ` (${r.permission})` : ""}.${invitationNote}`,
          ),
        );
      },
    });
  }

  const adminRole = ref.current?.admin?.role;
  let exposedAdminOps: Record<string, (typeof adminOperations)[keyof typeof adminOperations]> = {
    whoami: adminOperations.whoami,
  };
  if (ref.current === null || (ref.current.admin?.operationsAvailable && adminRole !== "owner")) {
    exposedAdminOps = adminOperations;
  } else if (ref.current.admin?.operationsAvailable) {
    exposedAdminOps = Object.fromEntries(
      Object.entries(adminOperations).filter(([action]) => OWNER_ADMIN_ACTIONS.has(action)),
    );
  }

  const admin = resourceTool(
    "admin",
    Object.fromEntries(
      Object.entries(exposedAdminOps).map(([action, operation]) => [
        action,
        defineTool({
          name: action,
          label: action,
          description: operation.description,
          parameters: operation.parameters,
          async execute(callId, params) {
            await recordCall(callId, { tool: "admin", action });
            try {
              const result = await ref.current?.admin?.call({ ...params, action }, ref.abortSignal);
              if (!result) throw new Error("Admin API is not available on this turn");
              return recordResult(
                callId,
                { tool: "admin", action, status: result.status },
                {
                  ...text(result.status >= 400 ? redactSecrets(JSON.stringify(result)) : JSON.stringify(result)),
                  isError: result.status >= 400,
                },
                result.status >= 400,
              );
            } catch (error) {
              return recordResult(
                callId,
                { tool: "admin", action, error: redactSecrets(errMessage(error)) },
                { ...text(redactSecrets(errMessage(error))), isError: true },
                true,
              );
            }
          },
        }),
      ]),
    ),
  );

  if (ref.current === null || ref.current.admin?.operationsAvailable)
    admin.description =
      (adminRole === "owner"
        ? "Admin API (org owner); authority is rechecked on every call and audited. Org-wide settings, org memory, models, connectors, spend, and member roster/external invites are available; reading other people's private content requires org_admin. Teammate invitations are portal-only. Confirm every mutation and report exactly what changed. Never put secrets in arguments.\n\n"
        : "Admin API; authority is rechecked on every call and audited. Private content needs the admin in a DM or Open conversation; a cron, webhook or loop fire carries its owner's authority. Impersonation, identity links and teammate invitations are portal-only. Confirm every mutation, report exactly what changed, and disclose only what this conversation needs. Never put secrets in arguments.\n\n") +
      admin.description;

  return { webhook, guidance, sharingTool, admin };
}
