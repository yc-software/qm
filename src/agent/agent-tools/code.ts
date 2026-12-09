import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
  createEditTool,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  type ToolDefinition,
  truncateHead,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isVisionAttachment, MAX_VISION_IMAGE_BYTES } from "../../core/attachments.ts";
import { downscaleVisionImage, isCompleteImage, sniffImageDimensions } from "../../core/image-downscale.ts";
import { CommandDenied } from "../../tools/primitives.ts";
import { MaskedExecutionError } from "../../security/secret-masking.ts";
import { tempPathBeside } from "../../sandbox/exec-file-ops.ts";
import { errMessage } from "../../util/errors.ts";
import { shq } from "../../util/shell.ts";
import { sandboxSelector, text, type ToolKit } from "./kit.ts";

const EDIT_ROOT = "/code";
const SHELL_ARG_MAX_BYTES = 128 * 1024;
const PAYLOAD_CHUNK_BYTES = SHELL_ARG_MAX_BYTES / 2;
const GUIDE_NAMES = ["AGENTS.md", "CLAUDE.md"];

class CodeError extends Error {}

const failed = (r: { stderr: string; code: number; timedOut?: boolean }) =>
  new CodeError(r.stderr.trim() || `exit ${r.code}${r.timedOut ? " (timed out)" : ""}`);

type Attached = { guides: string; ids: string[] };

const sandboxParam = sandboxSelector("Sandbox; omit for the default.");
const pathParam = Type.String({
  description: "File path: absolute, relative to the working directory `execute` uses, or starting with `~/`.",
});

function guideScript(dir: string, marker: string): string {
  const names = GUIDE_NAMES.map(shq).join(" ");
  return [
    cdNearest(dir),
    `top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0`,
    `d=$(pwd -P)`,
    `while :; do for n in ${names}; do if [ -f "$d/$n" ]; then printf '%s\\n%s\\n' ${shq(marker)} "$d/$n"; cat "$d/$n"; echo; break; fi; done; [ "$d" = "$top" ] || [ "$d" = / ] && break; d=$(dirname "$d"); done`,
  ].join("\n");
}

function withGuides(action: string, dir: string, marker: string): string {
  return `( ${action}\n); rc=$?\necho ${shq(marker)}\n( ${guideScript(dir, `${marker}-guide`)}\n) 2>&1 || echo "instruction lookup exited $?"\nexit $rc`;
}

function guidesIn(listed: string, marker: string): { path: string; body: string }[] {
  return listed
    .split(`${marker}-guide\n`)
    .slice(1)
    .map((chunk) => {
      const nl = chunk.indexOf("\n");
      return { path: chunk.slice(0, nl), body: chunk.slice(nl + 1, -1) };
    })
    .reverse();
}

function splitOnce(s: string, marker: string): [string, string] {
  const at = s.lastIndexOf(`${marker}\n`);
  return at < 0 ? [s, ""] : [s.slice(0, at), s.slice(at + marker.length + 1)];
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

function numbered(lines: string[], first: number): string {
  const width = String(first + lines.length - 1).length;
  return lines.map((line, i) => `${String(first + i).padStart(width)}\t${line}`).join("\n");
}

function globForFind(pattern: string): string {
  return pattern.replaceAll("**/", "").replaceAll("/**", "/*");
}

function readHeader(path: string, first: number, end: number, total: number): string {
  if (total === 0) return `[${path} is empty]`;
  if (end < first) return `[${path} has ${total} lines; offset ${first} is past the end]`;
  if (end >= total && first === 1) return "";
  return `[${path} lines ${first}-${end} of ${total}${end < total ? `; read on with offset ${end + 1}` : ""}]`;
}

function cdNearest(dir: string): string {
  return `d=${shq(dir)}; while [ ! -d "$d" ] && [ "$d" != / ] && [ "$d" != . ]; do d=$(dirname "$d"); done; cd "$d" 2>/dev/null || exit 0`;
}

function checkpointScript(dir: string, saved: Iterable<string>): string {
  return [
    cdNearest(dir),
    `top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0`,
    `printf '%s\\n' ${[...saved].map(shq).join(" ")} | grep -Fxq "$top" && exit 0`,
    `idx=$(mktemp) || exit 1`,
    `cp "$(git rev-parse --git-path index)" "$idx" 2>/dev/null || rm -f "$idx"`,
    `tree=$(cd "$top" && GIT_INDEX_FILE=$idx git add -A . && GIT_INDEX_FILE=$idx git write-tree); rc=$?; rm -f "$idx"; [ $rc -eq 0 ] || exit $rc`,
    `parent=$(git rev-parse -q --verify HEAD)`,
    `commit=$(GIT_AUTHOR_NAME=qm GIT_AUTHOR_EMAIL=qm@localhost GIT_COMMITTER_NAME=qm GIT_COMMITTER_EMAIL=qm@localhost git commit-tree "$tree" \${parent:+-p "$parent"} -m "checkpoint before edits") || exit 1`,
    `git update-ref "refs/qm/checkpoints/$(date +%s)-$$" "$commit" || exit 1`,
    `printf '%s\\n%s\\n' "$top" "$commit"`,
  ].join("\n");
}

const anywhere = (glob: string): string => (glob.includes("/") ? glob : `**/${glob}`);

export function codeTools(kit: ToolKit) {
  const { ref, recordCall, recordResult, codingSkill } = kit;

  async function sh(script: string, sandboxId: string | undefined) {
    const tc = ref.current;
    if (!tc) throw new CodeError("no active tool context");
    return tc.execute(script, {
      ...(sandboxId !== undefined ? { sandboxId } : {}),
      ...(ref.abortSignal ? { signal: ref.abortSignal } : {}),
    });
  }

  async function shOk(script: string, sandboxId: string | undefined): Promise<string> {
    const r = await sh(script, sandboxId);
    if (r.code !== 0) throw failed(r);
    return r.stdout;
  }

  async function runAction(action: string, dir: string, sandboxId: string | undefined, attached: Attached) {
    const marker = `--qm-guides-${randomBytes(8).toString("hex")}--`;
    const r = await sh(withGuides(action, dir, marker), sandboxId);
    const [stdout, listed] = splitOnce(r.stdout, marker);
    const stray = r.stdout.includes(`${marker}\n`)
      ? listed.split(`${marker}-guide\n`)[0]!.trim()
      : "no marker in output";
    if (stray) console.warn(`[code] repository instruction lookup in ${dir}: ${stray}`);
    for (const { path, body } of guidesIn(listed, marker)) {
      const id = `${path} sha256:${sha256(Buffer.from(body)).slice(0, 12)}`;
      const shown = (ref.repoGuidesShown ??= new Set());
      if (shown.has(id) || ref.guideInContext?.(id)) continue;
      shown.add(id);
      attached.ids.push(id);
      attached.guides += `\n\n[instructions from ${path}; follow them for work in this repository]\n${body}`;
    }
    return { stdout, stderr: r.stderr, code: r.timedOut ? 124 : r.code, timedOut: r.timedOut };
  }

  async function checkpoint(path: string, sandboxId: string | undefined): Promise<string> {
    const saved = (ref.repoCheckpoints ??= new Set());
    if ([...saved].some((top) => path.startsWith(`${top}/`))) return "";
    let out: string;
    try {
      out = await shOk(checkpointScript(posix.dirname(path), saved), sandboxId);
    } catch (e) {
      return `\n[checkpoint not saved before this edit: ${errMessage(e)}]`;
    }
    const [top, commit] = out.split("\n");
    if (!top || !commit) return "";
    saved.add(top);
    return `\n[checkpoint: ${top} as it was before this turn's first edit there is commit ${commit}; see this turn's changes with git diff ${commit}, restore a file with git checkout ${commit} -- <file>]`;
  }

  async function stage(payload: Buffer, tmp: string, sandboxId: string | undefined): Promise<string> {
    const b64 = payload.toString("base64");
    if (b64.length <= PAYLOAD_CHUNK_BYTES) return `printf '%s' '${b64}' | base64 -d`;
    await shOk(`mkdir -p ${shq(posix.dirname(tmp))}`, sandboxId);
    for (let at = 0; at < b64.length; at += PAYLOAD_CHUNK_BYTES)
      await shOk(`printf '%s' '${b64.slice(at, at + PAYLOAD_CHUNK_BYTES)}' >> ${shq(`${tmp}.b64`)}`, sandboxId);
    return `base64 -d < ${shq(`${tmp}.b64`)}`;
  }

  async function replaceFile(path: string, before: Buffer, after: Buffer, sandboxId: string | undefined) {
    const tmp = tempPathBeside(path);
    const content = await stage(after, tmp, sandboxId);
    const f = shq(path);
    const t = shq(tmp);
    await shOk(
      [
        `if [ "$(sha256sum < ${f} | cut -c1-64)" != ${shq(sha256(before))} ]; then rm -f ${shq(`${tmp}.b64`)}; echo ${shq(`${path} changed on the computer after it was read; read it again and redo the edit`)} >&2; exit 4; fi`,
        `${content} > ${t} && cat ${t} > ${f}; rc=$?; rm -f ${t} ${shq(`${tmp}.b64`)}; exit $rc`,
      ].join("\n"),
      sandboxId,
    );
  }

  const bytesScript = (f: string) => `sha256sum < ${f} | cut -c1-64\nbase64 < ${f}`;

  function verifiedBytes(out: string, path: string): Buffer {
    const newline = out.indexOf("\n");
    const data = Buffer.from(out.slice(newline + 1), "base64");
    if (sha256(data) !== out.slice(0, newline))
      throw new CodeError(`${path} did not come back whole from the computer; use execute instead`);
    return data;
  }

  async function readBytes(path: string, sandboxId: string | undefined, attached: Attached): Promise<Buffer> {
    const f = shq(path);
    const r = await runAction(
      `[ -f ${f} ] || { echo ${shq(`no such file: ${path}`)} >&2; exit 3; }\n${bytesScript(f)}`,
      posix.dirname(path),
      sandboxId,
      attached,
    );
    if (r.code !== 0) throw failed(r);
    return verifiedBytes(r.stdout, path);
  }

  async function readImage(path: string, sandboxId: string | undefined, attached: Attached) {
    const f = shq(path);
    const r = await runAction(
      [
        `[ -f ${f} ] || { echo ${shq(`no such file: ${path}`)} >&2; exit 3; }`,
        `n=$(wc -c < ${f}); [ "$n" -le ${MAX_VISION_IMAGE_BYTES} ] || { echo "$n" >&2; exit 5; }`,
        bytesScript(f),
      ].join("\n"),
      posix.dirname(path),
      sandboxId,
      attached,
    );
    if (r.code === 5)
      throw new CodeError(
        `${path} is ${r.stderr.trim()} bytes; images over ${MAX_VISION_IMAGE_BYTES} bytes cannot be shown, so shrink a copy with execute and read that`,
      );
    if (r.code !== 0) throw failed(r);
    const bytes = verifiedBytes(r.stdout, path);
    const size = sniffImageDimensions(bytes);
    if (!size) throw new CodeError(`${path} is not a readable png, jpeg, gif or webp image; inspect it with execute`);
    const mimeType = `image/${size.format}`;
    if (!isCompleteImage(bytes, size.format))
      throw new CodeError(
        `${path} is an incomplete ${size.format} image, so it was not shown; it may still be being written, so read it again once the program writing it has finished`,
      );
    const shown = await downscaleVisionImage(bytes, mimeType);
    if (!shown)
      throw new CodeError(
        `${path} is ${size.width}x${size.height} and could not be downscaled for viewing, so it was not shown; shrink a copy with execute and read that`,
      );
    const scaled = shown === bytes ? undefined : sniffImageDimensions(shown);
    const image: ImageContent = { type: "image", mimeType, data: Buffer.from(shown).toString("base64") };
    return {
      body: { image: { mimeType, width: size.width, height: size.height, bytes: bytes.length } },
      result: `[${path}: ${mimeType} image, ${size.width}x${size.height}${scaled ? `, shown at ${scaled.width}x${scaled.height}` : ""}]`,
      images: [image],
    };
  }

  async function settle(
    callId: string,
    summary: Record<string, unknown>,
    work: (attached: Attached) => Promise<{ result: string; body?: Record<string, unknown>; images?: ImageContent[] }>,
  ) {
    await recordCall(callId, summary);
    const attached: Attached = { guides: "", ids: [] };
    const finish = async (body: Record<string, unknown>, s: string, images: ImageContent[] = [], isError = false) => {
      const skill = await codingSkill();
      const ids = [...attached.ids, ...skill.ids];
      const guides = ids.length ? { guides: ids } : {};
      const result = text(`${s}${attached.guides}${skill.text}`);
      return recordResult(
        callId,
        { ...body, ...guides },
        { content: [...result.content, ...images], details: guides },
        isError,
      );
    };
    try {
      const done = await work(attached);
      return await finish({ ...summary, ...done.body }, done.result, done.images);
    } catch (e) {
      if (e instanceof CodeError || e instanceof CommandDenied || e instanceof MaskedExecutionError) {
        const msg = e instanceof CommandDenied ? `[denied by policy] ${e.message}` : `[code failed] ${e.message}`;
        return finish({ ...summary, error: e.message }, msg, [], true);
      }
      throw e;
    }
  }

  const read = defineTool({
    name: "read",
    label: "read",
    description: `Read a text file on the computer, with line numbers (a number and a tab start each line; they are not part of the file). Shows up to ${DEFAULT_MAX_LINES} lines from \`offset\`; continue with a larger offset for more. A png, jpeg, gif or webp file comes back as an image you can see.`,
    parameters: Type.Object({
      path: pathParam,
      offset: Type.Optional(Type.Integer({ minimum: 1, description: "First line to show, counting from 1." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "Most lines to show." })),
      sandbox_id: sandboxParam,
    }),
    execute: (callId, params) =>
      settle(callId, { tool: "code", action: "read", path: params.path }, async (attached) => {
        if (isVisionAttachment({ name: params.path, mimetype: "" }))
          return readImage(params.path, params.sandbox_id, attached);
        const first = params.offset ?? 1;
        const last = first + Math.min(params.limit ?? DEFAULT_MAX_LINES, DEFAULT_MAX_LINES) - 1;
        const f = shq(params.path);
        const r = await runAction(
          [
            `[ -e ${f} ] || { echo ${shq(`no such file: ${params.path}`)} >&2; exit 3; }`,
            `[ -d ${f} ] && { echo ${shq(`${params.path} is a directory; use find to list it`)} >&2; exit 3; }`,
            `[ -s ${f} ] && ! grep -qI '' ${f} && { echo ${shq(`${params.path} is binary; inspect it with execute`)} >&2; exit 3; }`,
            `awk -v a=${first} -v b=${last} 'NR >= a && NR <= b { print } END { printf "%d\\n", NR > "/dev/stderr" }' ${f}`,
          ].join("\n"),
          posix.dirname(params.path),
          params.sandbox_id,
          attached,
        );
        if (r.code !== 0) throw failed(r);
        const total = Number(r.stderr.trim().split("\n").pop());
        const lines = r.stdout.endsWith("\n") ? r.stdout.slice(0, -1).split("\n") : r.stdout.split("\n");
        const shownLines = r.stdout ? lines : [];
        const cut = truncateHead(numbered(shownLines, first), {
          maxBytes: DEFAULT_MAX_BYTES,
          maxLines: DEFAULT_MAX_LINES,
        });
        const shown = cut.truncated ? cut.outputLines : shownLines.length;
        const end = first + shown - 1;
        const header = readHeader(params.path, first, end, total);
        return {
          body: { lines: [first, end, total] },
          result: `${[header, cut.content].filter(Boolean).join("\n")}`,
        };
      }),
  });

  const edit = defineTool({
    name: "edit",
    label: "edit",
    description:
      "Replace exact text in one file on the computer. Each oldText must match one unique, non-overlapping span of the file as it was before the call; include enough surrounding lines to make it unique. Put every change to the file in one call. Returns a diff.",
    parameters: Type.Object({
      path: pathParam,
      edits: createEditTool(EDIT_ROOT).parameters.properties.edits,
      sandbox_id: sandboxParam,
    }),
    execute: (callId, params) =>
      settle(
        callId,
        { tool: "code", action: "edit", path: params.path, edits: params.edits.length },
        async (attached) => {
          const before = await readBytes(params.path, params.sandbox_id, attached);
          let after: Buffer | undefined;
          const replace = createEditTool(EDIT_ROOT, {
            operations: {
              access: async () => {},
              readFile: async () => before,
              writeFile: async (_path, content) => void (after = Buffer.from(content)),
            },
          });
          const done = await replace
            .execute(callId, { path: params.path, edits: params.edits })
            .catch((e: unknown) => Promise.reject(new CodeError(errMessage(e))));
          if (!after) throw new CodeError(`nothing changed in ${params.path}`);
          const saved = await checkpoint(params.path, params.sandbox_id);
          await replaceFile(params.path, before, after, params.sandbox_id);
          const diff = (done.details as { diff?: string } | undefined)?.diff ?? "";
          return {
            body: { bytes: after.length },
            result: `Edited ${params.path}.\n${diff}${saved}`,
          };
        },
      ),
  });

  const write = defineTool({
    name: "write",
    label: "write",
    description:
      "Create a file on the computer, or replace all of an existing one (keeping its permissions), making parent directories as needed. For changes to part of a file, use edit.",
    parameters: Type.Object({
      path: pathParam,
      content: Type.String({ description: "The whole file's contents." }),
      sandbox_id: sandboxParam,
    }),
    execute: (callId, params) =>
      settle(callId, { tool: "code", action: "write", path: params.path }, async (attached) => {
        const data = Buffer.from(params.content);
        const saved = await checkpoint(params.path, params.sandbox_id);
        const tmp = tempPathBeside(params.path);
        const f = shq(params.path);
        const t = shq(tmp);
        const r = await runAction(
          [
            `mkdir -p ${shq(posix.dirname(params.path))} || exit $?`,
            `${await stage(data, tmp, params.sandbox_id)} > ${t} || { rc=$?; rm -f ${t} ${shq(`${tmp}.b64`)}; exit $rc; }`,
            `rm -f ${shq(`${tmp}.b64`)}`,
            `if [ -e ${f} ]; then cat ${t} > ${f}; rc=$?; rm -f ${t}; exit $rc; else mv ${t} ${f}; fi`,
          ].join("\n"),
          posix.dirname(params.path),
          params.sandbox_id,
          attached,
        );
        if (r.code !== 0) throw failed(r);
        return {
          body: { bytes: data.length },
          result: `Wrote ${params.path} (${data.length} bytes).${saved}`,
        };
      }),
  });

  const grep = defineTool({
    name: "grep",
    label: "grep",
    description: `Search file contents under a directory (or in one file) with git grep, skipping ignored and binary files. Prints path:line:text, paths relative to \`path\`, up to ${DEFAULT_MAX_LINES} lines.`,
    parameters: Type.Object({
      pattern: Type.String({ description: "POSIX extended regex, or plain text with literal." }),
      path: Type.Optional(Type.String({ description: "Directory or file to search; default the working directory." })),
      glob: Type.Optional(Type.String({ description: "Only files matching this glob, e.g. *.ts or src/**/*.tsx." })),
      literal: Type.Optional(Type.Boolean({ description: "Match pattern as plain text." })),
      ignore_case: Type.Optional(Type.Boolean()),
      context: Type.Optional(Type.Integer({ minimum: 0, description: "Lines of context around each match." })),
      sandbox_id: sandboxParam,
    }),
    execute: (callId, params) =>
      settle(
        callId,
        { tool: "code", action: "grep", pattern: params.pattern, path: params.path ?? "." },
        async (attached) => {
          const path = params.path ?? ".";
          const flags = [
            params.literal ? "-F" : "-E",
            ...(params.ignore_case ? ["-i"] : []),
            ...(params.context ? [`-C${params.context}`] : []),
          ].join(" ");
          const spec = params.glob ? shq(`:(glob)${anywhere(params.glob)}`) : ".";
          const r = await runAction(
            [
              `p=${shq(path)}`,
              `if [ -d "$p" ]; then cd "$p" || exit 3; spec=${spec}; else cd "$(dirname "$p")" || exit 3; spec=$(basename "$p"); fi`,
              `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then mode=--untracked; else mode=--no-index; fi`,
              `out=$(git grep -n -I --no-color "$mode" --exclude-standard ${flags} -e ${shq(params.pattern)} -- "$spec" 2>/tmp/.qm-grep-err.$$); rc=$?`,
              `err=$(cat /tmp/.qm-grep-err.$$); rm -f /tmp/.qm-grep-err.$$`,
              `[ $rc -le 1 ] || { echo "$err" >&2; exit $rc; }`,
              `printf '%s\\n' "$out" | head -n ${DEFAULT_MAX_LINES + 1}`,
            ].join("\n"),
            path,
            params.sandbox_id,
            attached,
          );
          if (r.code !== 0) throw failed(r);
          const lines = r.stdout.split("\n").filter(Boolean);
          if (!lines.length) return { body: { matches: 0 }, result: `No matches.` };
          const cut = truncateHead(lines.map((line) => truncateLine(line).text).join("\n"), {
            maxBytes: DEFAULT_MAX_BYTES,
            maxLines: DEFAULT_MAX_LINES,
          });
          const more = cut.truncated ? `\n[more matches; narrow the path, glob or pattern]` : "";
          return { body: { lines: cut.outputLines }, result: `${cut.content}${more}` };
        },
      ),
  });

  const find = defineTool({
    name: "find",
    label: "find",
    description: `List files under a directory whose paths match a glob (e.g. **/*.test.ts, src/*.ts, package.json), skipping git-ignored files. Paths are relative to \`path\`, up to ${DEFAULT_MAX_LINES}.`,
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob; a pattern without / matches file names at any depth." }),
      path: Type.Optional(Type.String({ description: "Directory to search; default the working directory." })),
      sandbox_id: sandboxParam,
    }),
    execute: (callId, params) =>
      settle(
        callId,
        { tool: "code", action: "find", pattern: params.pattern, path: params.path ?? "." },
        async (attached) => {
          const path = params.path ?? ".";
          const test = params.pattern.includes("/")
            ? `-path ${shq(`./${globForFind(params.pattern)}`)}`
            : `-name ${shq(params.pattern)}`;
          const r = await runAction(
            [
              `cd ${shq(path)} || exit 3`,
              `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then git ls-files -co --exclude-standard -- ${shq(`:(glob)${anywhere(params.pattern)}`)} || echo "git ls-files exited $?" >&2; else find . \\( -name .git -o -name node_modules \\) -prune -o -type f ${test} -print | cut -c3-; fi | head -n ${DEFAULT_MAX_LINES + 1}`,
            ].join("\n"),
            path,
            params.sandbox_id,
            attached,
          );
          if (r.code !== 0) throw failed(r);
          const files = r.stdout.split("\n").filter(Boolean);
          const errors = r.stderr.trim() ? `\n[stderr]\n${r.stderr.trim()}` : "";
          if (!files.length) return { body: { files: 0 }, result: `No files match.${errors}` };
          const cut = truncateHead(files.join("\n"), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
          const more = cut.truncated ? `\n[more files; narrow the pattern or path]` : "";
          return { body: { files: cut.outputLines }, result: `${cut.content}${more}${errors}` };
        },
      ),
  });

  const homes = new Map<string, string>();

  async function homeResolved<P extends { path?: string; sandbox_id?: string }>(params: P): Promise<P> {
    const path = params.path;
    if (path === undefined || (path !== "~" && !path.startsWith("~/"))) return params;
    const key = params.sandbox_id ?? "";
    const home = homes.get(key) ?? (await shOk('printf %s "$HOME"', params.sandbox_id));
    homes.set(key, home);
    return { ...params, path: `${home}${path.slice(1)}` };
  }

  const resolvingHome = <T extends ToolDefinition>(tool: T): T =>
    ({
      ...tool,
      execute: async (callId: string, params: { path?: string; sandbox_id?: string }, ...rest: unknown[]) =>
        (tool.execute as (...a: unknown[]) => unknown)(callId, await homeResolved(params), ...rest),
    }) as T;

  return {
    read: resolvingHome(read),
    edit: resolvingHome(edit),
    write: resolvingHome(write),
    grep: resolvingHome(grep),
    find: resolvingHome(find),
  };
}
