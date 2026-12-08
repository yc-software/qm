import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PublishInput, PublishAudienceDescriptor } from "../../tools/primitives.ts";
import { errMessage } from "../../util/errors.ts";
import { LIVE_EDIT_PUBLISH_DELAY_MS, type LiveEditSaved } from "../../deploy/live-edits.ts";
import { isObj } from "../../util/objects.ts";
import { text, outsideWorkspace, sandboxSelector, type ToolKit } from "./kit.ts";
import { canonicalScopeId } from "../../types.ts";

function describePublishAudience(a: PublishAudienceDescriptor | undefined): string {
  if (!a) return "Owned by you.";
  const note = a.note ? ` (note: ${a.note})` : "";
  if (a.kind === "org") return `Owned by you; reachable by anyone at ${a.orgId ?? "your org"}.${note}`;
  if (a.kind === "members") {
    if (a.memberCount === undefined)
      return `Owned by you; access follows the visibility and membership of its shared scopes.${note}`;
    const n = a.memberCount;
    const who = a.channelRef
      ? `the ${n} ${n === 1 ? "person" : "people"} currently in #${a.channelRef}`
      : `${n} ${n === 1 ? "person" : "people"} you've shared it with`;
    return `Owned by you; reachable by ${who} (from any surface they sign in to).${note}`;
  }
  return `Owned by you; owner-only (only you can reach it — use apps action share to widen).${note}`;
}

export function previousPublishFailure(edit: LiveEditSaved): string {
  return edit.previousFailure
    ? `\nThe previous automatic publish failed, so the app kept running the saved edits: ${edit.previousFailure}`
    : "";
}

function describeLiveEdit(r: { name?: string; id: string; version: number; url: string }, edit: LiveEditSaved): string {
  const app = r.name ?? r.id;
  const minutes = LIVE_EDIT_PUBLISH_DELAY_MS / 60_000;
  const failed = previousPublishFailure(edit);
  if (!edit.changed) {
    const pending = edit.publishAt === undefined ? "" : "; the earlier saved edits still publish as a new version";
    return `No changes to save in ${app} (v${r.version}) → ${r.url}${pending}.${failed}`;
  }
  const hint = edit.first
    ? " A package.json `dev` script that serves on $PORT (Vite: `vite --host --port $PORT` with server.allowedHosts true) would hot-reload instead."
    : "";
  const shown = edit.hot
    ? "Open tabs hot-reload the change now."
    : `The app restarted with the change and open tabs reload within seconds.${hint}`;
  return `Saved ${app} → ${r.url}. ${shown} It publishes as a new version after ${minutes} minutes without edits; v${r.version} until then.${failed}`;
}

export function workspaceTools(kit: ToolKit) {
  const { ref, opts, recordCall, recordResult } = kit;
  const discoverSkills = (search: boolean) =>
    defineTool({
      name: search ? "search_skills" : "list_skills",
      label: search ? "Search skills" : "List skills",
      description: search
        ? "Search current-scope and org skills by name or description, including ones left out of the per-turn index (set source for a carried one); read one before using it."
        : "Browse current-scope and org skills, including ones left out of the per-turn index (set source for a carried one); page with nextOffset.",
      parameters: Type.Object({
        ...(search
          ? { query: Type.String({ minLength: 1, description: "Words to find in skill names or descriptions." }) }
          : {}),
        source: Type.Optional(
          Type.String({
            description: "A carried source from the sharing context; omit for current scope and org.",
          }),
        ),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      }),
      async execute(callId, params) {
        if (!ref.current) return text("[error] no active tool context");
        const p = params as { query?: string; offset?: number; limit?: number; source?: string };
        const action = search ? "search" : "list";
        await recordCall(callId, { tool: "skills", action, ...p });
        const { sourceScopeId, ...result } = await ref.current.listSkills(
          p.query,
          p.offset,
          p.limit,
          p.source && canonicalScopeId(p.source),
        );
        return recordResult(
          callId,
          { tool: "skills", action, count: result.skills.length },
          text(JSON.stringify(result)),
          false,
          sourceScopeId,
        );
      },
    });

  const skill = defineTool({
    name: "skill",
    label: "skill",
    description:
      "Load a skill's SKILL.md (or the file at `path`) before relying on it. Any scripts it ships are synced to a reported directory on the computer.",
    parameters: Type.Object({
      name: Type.String({ description: "Skill name from the skills index, list, or search." }),
      source: Type.Optional(Type.String({ description: "Source from the list/search call that found it." })),
      path: Type.Optional(Type.String({ description: "Relative file to return instead of SKILL.md." })),
      ...(opts?.sandboxResources
        ? {
            sandbox_id: Type.Optional(Type.String({ description: "Sandbox to sync into; omit for the default." })),
          }
        : {}),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      const p = params as { name: string; path?: string; sandbox_id?: string; source?: string };
      await recordCall(callId, {
        tool: "skills",
        action: "read",
        name: p.name,
        ...(p.path ? { path: p.path } : {}),
        ...(p.source ? { source: canonicalScopeId(p.source) } : {}),
      });
      const signal = ref.abortSignal;
      signal?.throwIfAborted();
      const { content, sourceScopeId, dir, packDir } = await tc.skill(p.name, {
        ...(p.path ? { path: p.path } : {}),
        ...(p.source ? { source: canonicalScopeId(p.source) } : {}),
        ...(p.sandbox_id !== undefined ? { sandboxId: p.sandbox_id } : {}),
        ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();
      const onSandbox = p.sandbox_id
        ? ` on sandbox ${p.sandbox_id}; reach them with execute using that sandbox_id`
        : "";
      const where = dir
        ? `[skill files synced to ${dir}/${packDir ? `; pack files at ${packDir}/` : ""}${onSandbox}]\n\n`
        : "";
      return recordResult(
        callId,
        {
          tool: "skills",
          action: "read",
          name: p.name,
          ...(p.path ? { path: p.path } : {}),
          found: content !== null,
          ...(content !== null ? { bytes: content.length, sourceScopeId } : {}),
          ...(dir ? { dir } : {}),
        },
        text(content === null ? `[no such skill file: ${p.name}/${p.path ?? "SKILL.md"}]` : `${where}${content}`),
        content === null,
        sourceScopeId,
      );
    },
  });

  async function writeSkill(
    callId: string,
    action: "save" | "edit",
    request: { method: "POST" | "PUT"; path: string; body: Record<string, string> },
    summary: Record<string, unknown>,
  ) {
    const selfApi = ref.current?.selfApi;
    if (!selfApi) return text("[error] no active tool context");
    await recordCall(callId, { tool: "skills", action, ...summary });
    let response;
    try {
      response = await selfApi(request.method, request.path, request.body, ref.abortSignal);
    } catch (error) {
      return recordResult(
        callId,
        { tool: "skills", action, error: errMessage(error) },
        text(`[error] ${errMessage(error)}`),
        true,
      );
    }
    const skill = isObj(response.body) && isObj(response.body.skill) ? response.body.skill : undefined;
    if (response.status >= 400 || !skill) {
      const raw = typeof response.body === "string" ? response.body : JSON.stringify(response.body);
      const message = isObj(response.body) && typeof response.body.message === "string" ? response.body.message : raw;
      const where = `HTTP ${response.status}${response.requestId ? `, request ${response.requestId}` : ""}`;
      return recordResult(
        callId,
        { tool: "skills", action, status: response.status, requestId: response.requestId, error: message },
        text(`[error] ${message} (${where})`),
        true,
      );
    }
    return recordResult(
      callId,
      { tool: "skills", action, id: skill.id, name: skill.name, version: skill.version, status: skill.status },
      text(
        `${action === "save" ? "Saved" : "Updated"} skill ${String(skill.name)} (id ${String(skill.id)}, version ${String(skill.version)}, ${String(skill.status)}).`,
      ),
    );
  }

  const saveSkill = defineTool({
    name: "save_skill",
    label: "Save skill",
    description:
      "Save a repeatable procedure as a new skill in this conversation's scope: private to you in a 1:1 DM, otherwise usable by everyone here. A name already taken here fails; edit that skill instead.",
    parameters: Type.Object({
      name: Type.String({
        minLength: 1,
        description:
          "Skill name from the skills index, list, or search; to save, a new short kebab-case name that can't be changed later.",
      }),
      description: Type.String({ minLength: 1, description: "One line saying when to use the skill." }),
      body: Type.String({ minLength: 1, description: "The SKILL.md instructions, as plain steps." }),
    }),
    async execute(callId, params) {
      const p = params as { name: string; description: string; body: string };
      return writeSkill(
        callId,
        "save",
        { method: "POST", path: "/v1/skills", body: { name: p.name, description: p.description, body: p.body } },
        { name: p.name, bytes: p.body.length },
      );
    },
  });

  const editSkill = defineTool({
    name: "edit_skill",
    label: "Edit skill",
    description: "Change the description or instructions of a skill you manage, by id from list or search.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Skill id from list or search." }),
      description: Type.Optional(Type.String({ minLength: 1, description: "One line saying when to use the skill." })),
      body: Type.Optional(Type.String({ minLength: 1, description: "The full new SKILL.md instructions." })),
    }),
    async execute(callId, params) {
      const p = params as { id: string; description?: string; body?: string };
      return writeSkill(
        callId,
        "edit",
        {
          method: "PUT",
          path: `/v1/skills/${encodeURIComponent(p.id)}`,
          body: {
            ...(p.description !== undefined ? { description: p.description } : {}),
            ...(p.body !== undefined ? { body: p.body } : {}),
          },
        },
        { id: p.id, ...(p.body !== undefined ? { bytes: p.body.length } : {}) },
      );
    },
  });

  const list = defineTool({
    name: "list",
    label: "list",
    description: "List the Files records this conversation can use: saved here or shared with it, newest first.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ minLength: 1, description: "Words to match in file names." })),
      cursor: Type.Optional(Type.String({ minLength: 1, description: "nextCursor from the previous page." })),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      await recordCall(callId, { tool: "files", action: "list", ...params });
      const { files, nextCursor } = await tc.listFiles(params);
      const lines = files.map(
        (file) =>
          `${file.id} ${file.name} (${file.sizeBytes} bytes, ${file.mimetype})${file.shared ? ", shared with you" : ""}`,
      );
      if (nextCursor) lines.push(`[more: cursor ${nextCursor}]`);
      return recordResult(
        callId,
        { tool: "files", action: "list", count: files.length },
        text(lines.join("\n") || "[no files]"),
      );
    },
  });

  const read = defineTool({
    name: "read",
    label: "read",
    description: "Read a Files record by `id`, or a file on the computer by `path`.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ minLength: 1, description: "Files record ID." })),
      path: Type.Optional(Type.String({ minLength: 1, description: "Workspace-relative path." })),
      sandbox_id: sandboxSelector("Sandbox for `path`; omit for the default."),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      const { id, path } = params;
      const target = id !== undefined ? { id } : { path };
      await recordCall(callId, {
        tool: "files",
        action: "read",
        ...target,
        ...(params.sandbox_id !== undefined ? { sandbox_id: params.sandbox_id } : {}),
      });
      if ((id === undefined) === (path === undefined))
        return recordResult(
          callId,
          { tool: "files", action: "read", error: "invalid_arguments" },
          text("[error] files read takes exactly one of `id` (a Files record) or `path` (a file on the computer)."),
          true,
        );
      const signal = ref.abortSignal;
      signal?.throwIfAborted();
      const {
        content,
        sourceScopeId,
        shared,
        outsideWorkspace: outside,
      } = id !== undefined ? await tc.readFile(id, signal) : await tc.read(path!, signal, params.sandbox_id);
      signal?.throwIfAborted();
      let missing = `[no such file: ${path}]`;
      if (id !== undefined) missing = `[no Files record: ${id}]`;
      else if (outside) missing = outsideWorkspace(path!);
      return recordResult(
        callId,
        {
          tool: "files",
          action: "read",
          ...target,
          found: content !== null,
          ...(content !== null ? { bytes: content.length, sourceScopeId } : {}),
        },
        text(content ?? missing),
        content === null,
        sourceScopeId,
        false,
        shared ? { provenance: "external", source: "shared file" } : undefined,
      );
    },
  });

  const write = defineTool({
    name: "write",
    label: "write",
    description:
      "Save a new durable Files record from `data`, or from the computer file at `path`. It outlasts the computer; the result gives its ID and a link people can open.",
    parameters: Type.Object({
      name: Type.Optional(Type.String({ minLength: 1, description: "File name; defaults to the name in `path`." })),
      data: Type.Optional(Type.String({ description: "File contents." })),
      path: Type.Optional(
        Type.String({ minLength: 1, description: "Workspace-relative computer file to save instead of `data`." }),
      ),
      sandbox_id: sandboxSelector("Sandbox holding `path`; omit for the default."),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      const { name, data, path, sandbox_id: sandboxId } = params;
      const source = {
        ...(name !== undefined ? { name } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(data !== undefined ? { bytes: data.length } : {}),
        ...(sandboxId !== undefined ? { sandbox_id: sandboxId } : {}),
      };
      await recordCall(callId, { tool: "files", action: "write", ...source });
      const failed = (error: string) =>
        recordResult(
          callId,
          { tool: "files", action: "write", ...source, error },
          text(`[write failed] ${error}`),
          true,
        );
      if ((data === undefined) === (path === undefined) || (data !== undefined && name === undefined))
        return failed(
          "files write takes `name` and `data`, or the `path` of a computer file. To create a file on the computer, use execute.",
        );
      try {
        const saved = await tc.saveFile({
          ...(name !== undefined ? { name } : {}),
          ...(data !== undefined ? { data } : {}),
          ...(path !== undefined ? { path } : {}),
          ...(sandboxId !== undefined ? { sandboxId } : {}),
        });
        return recordResult(
          callId,
          { tool: "files", action: "write", ...saved },
          text(
            `Saved ${saved.name} to Files (ID ${saved.id}, ${saved.sizeBytes} bytes, ${saved.mimetype}).${saved.url ? ` Link: ${saved.url}` : ""}`,
          ),
        );
      } catch (e) {
        return failed(errMessage(e));
      }
    },
  });

  const publish = defineTool({
    name: "publish",
    label: "publish",
    description:
      "Publish a workspace directory (verify it exists and has files) as a durable web app with a stable link. It must listen on PORT; pass `entrypoint` for a new app or code update. " +
      "New apps are readable by their creation channel (DMs private); republishing never changes access — use share. Give the user the full absolute URL. " +
      "Egress is open. When the runtime sets $DATA_DIR, only it survives restarts and redeploys; for a database use SQLite at exactly $DATA_DIR/app.db (a crash can lose the latest writes). " +
      "Apps sleep when idle; set `alwaysOn` only when someone needs instant loads. Iframes need `embedAncestors`.",
    parameters: Type.Object({
      dir: Type.Optional(
        Type.String({
          description:
            "Workspace-relative directory, e.g. `app` (default: whole tree); never absolute or `workspace/app`.",
        }),
      ),
      entrypoint: Type.Optional(
        Type.String({
          description: 'Command run from the app root, e.g. "node server.js".',
        }),
      ),
      name: Type.Optional(
        Type.String({
          description: "Unique handle (lowercase letters/digits/hyphens) → /d/<name>/.",
        }),
      ),
      renameFrom: Type.Optional(Type.String({ description: "Existing app name to rename to `name`." })),
      env: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description: "Env vars for the version; omit to keep the previous ones, {} clears.",
        }),
      ),
      rollbackTo: Type.Optional(Type.Integer({ description: "Version number to flip `name` back to." })),
      alwaysOn: Type.Optional(
        Type.Boolean({
          description: "true: never sleep when idle; false: default. Omit to keep.",
        }),
      ),
      embedAncestors: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "https origins allowed to iframe the app (https://*.example.com works); list every intermediate frame. [] forbids. Omit to keep.",
        }),
      ),
      thumbnail: Type.Optional(
        Type.String({
          description:
            "Self-contained HTML miniature of the app for its Apps-page card, drawn in a 360x220 frame with no scripts or network: its real title in large type, its colors and most recognizable element (rules in the publish skill). Send on first publish; later omit to keep it unless the look or purpose changed substantially.",
        }),
      ),
      sandbox_id: sandboxSelector("Sandbox holding `dir`; omit for the default."),
    }),
    async execute(callId, params) {
      const tc = ref.current;
      if (!tc) return text("[error] no active tool context");
      await recordCall(callId, {
        tool: "apps",
        action: "publish",
        dir: params.dir,
        entrypoint: params.entrypoint,
        name: params.name,
        ...(params.sandbox_id !== undefined ? { sandbox_id: params.sandbox_id } : {}),
      });
      try {
        const { sandbox_id: sandboxId, ...input } = params;
        const r = await tc.publish({ ...(input as PublishInput), ...(sandboxId !== undefined ? { sandboxId } : {}) });
        const reach = describePublishAudience(r.audience);
        const alwaysOnNote = r.alwaysOn ? "\nAlways-on: the app is kept warm — no idle cold starts." : "";
        const embedNote = r.embedAncestors?.length ? `\nEmbeddable by: ${r.embedAncestors.join(", ")}` : "";
        const thumbnailNote = params.thumbnail !== undefined ? "\nThumbnail saved." : "";
        const publicNote = r.public ? "\nAccess: public — anyone with the link can open it without signing in." : "";
        const dataNote = r.dataDir
          ? `\nDurable data: runtime state written under ${r.dataDir} ($DATA_DIR) survives restarts and redeploys — keep SQLite at ${r.dataDir}/app.db (it gets the strongest durability the runtime offers). If this app writes runtime state anywhere else on disk, migrate it there (data deliberately baked into the repo stays where it is).`
          : "";
        return recordResult(
          callId,
          {
            tool: "apps",
            action: "publish",
            id: r.id,
            name: r.name,
            version: r.version,
            url: r.url,
            ...(r.audience ? { audience: r.audience } : {}),
            ...(r.dataDir ? { dataDir: r.dataDir } : {}),
            ...(r.liveEdit ? { liveEdit: r.liveEdit } : {}),
          },
          text(
            `${r.liveEdit ? describeLiveEdit(r, r.liveEdit) : `Published ${r.name ?? r.id} (v${r.version}) → ${r.url}`}\n${reach}${publicNote}${alwaysOnNote}${embedNote}${thumbnailNote}${dataNote}`,
          ),
        );
      } catch (e) {
        const msg = errMessage(e);
        return recordResult(
          callId,
          { tool: "apps", action: "publish", error: msg },
          text(`[publish failed] ${msg}`),
          true,
        );
      }
    },
  });

  return { discoverSkills, skill, saveSkill, editSkill, list, read, write, publish };
}
