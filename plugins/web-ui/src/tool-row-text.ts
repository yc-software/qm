import { activityDescription, activityLabel } from "./activity-presentation.ts";
import type { WorkBlock } from "./core-bridge.ts";
import {
  rowArgs,
  rowTool,
  toolBody,
  toolCategory,
  toolRowKind,
  type ToolPayload,
  type ToolRowModel,
} from "./timeline.ts";
import { formatBytes } from "./format-bytes.ts";

export const TOOL_VERBS: Record<string, { active: string; attempted: string; icon: string }> = {
  execute: { active: "Running command", attempted: "Tried running command", icon: "terminal" },
  read: { active: "Reading file", attempted: "Tried reading file", icon: "book-open" },
  skill: { active: "Loading skill", attempted: "Tried loading skill", icon: "book-open" },
  write: { active: "Writing file", attempted: "Tried writing file", icon: "pencil" },
  publish: { active: "Publishing", attempted: "Tried publishing", icon: "rocket" },
  recall: { active: "Searching memory", attempted: "Tried searching memory", icon: "brain" },
  memory: { active: "Using memory", attempted: "Tried using memory", icon: "brain" },
  history: { active: "Searching history", attempted: "Tried searching history", icon: "scroll-text" },
  background: { active: "Managing process", attempted: "Tried managing process", icon: "terminal" },
};
export const UNKNOWN_TOOL_VERBS = { active: "Working", attempted: "Tried step" };

function toolName(tool: string): string {
  const parts = tool.split(/__|[/:.]/).filter(Boolean);
  const meaningful = ["mcp", "connector"].includes(parts[0]?.toLowerCase() ?? "") ? parts.slice(1) : parts;
  const names: Record<string, string> = { github: "GitHub", api: "API", url: "URL", id: "ID" };
  return meaningful
    .flatMap((part) => part.split(/[-_]/))
    .filter(Boolean)
    .map((part) => names[part.toLowerCase()] ?? part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
}

export function firstLine(s: string, max?: number): string {
  const line = s.split("\n")[0] ?? "";
  return max !== undefined && line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function toolDetail(tool: string, call: ToolPayload, result: ToolPayload): string {
  if (typeof call.purpose === "string" && call.purpose.trim()) return call.purpose.trim();
  switch (toolCategory(tool, { ...result, ...call })) {
    case "execute":
      return call.command ? firstLine(call.command) : "";
    case "read":
      return call.path ?? result.path ?? "";
    case "skill": {
      const name = call.name ?? result.name ?? "";
      const path = call.path ?? result.path ?? "SKILL.md";
      return path === "SKILL.md" ? name : `${name}/${path}`;
    }
    case "write": {
      const path = call.path ?? result.path ?? "";
      const bytes = result.bytes ?? call.bytes;
      return bytes !== undefined ? `${path} · ${formatBytes(bytes)}` : path;
    }
    case "publish":
      return result.url ?? result.name ?? call.name ?? "";
    case "recall":
    case "history": {
      const seq = call.seq ?? result.seq;
      if (seq !== undefined) return result.found === false ? `entry #${seq} · not found` : `entry #${seq}`;
      const q = call.query ?? result.query ?? "";
      return result.count !== undefined ? `${q} · ${result.count} result${result.count === 1 ? "" : "s"}` : q;
    }
    case "memory": {
      const action = call.action ?? result.action ?? "";
      const q = call.query ?? result.query ?? "";
      let detail = q;
      if (result.count !== undefined) {
        detail = `${q} · ${result.count} result${result.count === 1 ? "" : "s"}`;
      } else if (result.added !== undefined) {
        detail = `${result.added} saved`;
      }
      return [action, detail].filter(Boolean).join(" ");
    }
    case "background": {
      const action = call.action ?? result.action ?? "";
      const target = call.command ? firstLine(call.command, 48) : (call.process_id ?? call.monitor_id ?? "");
      return [action, target].filter(Boolean).join(" ");
    }
    default:
      return genericToolDetail(call, result);
  }
}

function genericToolDetail(call: ToolPayload, result: ToolPayload): string {
  const keys = [
    "command",
    "path",
    "query",
    "pattern",
    "glob",
    "url",
    "name",
    "action",
    "file",
    "filename",
    "database",
    "filter",
    "repository",
    "resource",
    "title",
  ];
  for (const source of [call, nestedToolInput(call), result, nestedToolInput(result)]) {
    for (const key of keys) {
      const value = (source as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) return firstLine(value.trim());
    }
  }
  return "";
}

function nestedToolInput(payload: ToolPayload): ToolPayload {
  const record = payload as Record<string, unknown>;
  for (const key of ["input", "arguments", "args"]) {
    const value = record[key];
    if (value && typeof value === "object" && !Array.isArray(value)) return value as ToolPayload;
  }
  return {};
}

export function toolRowText(
  row: ToolRowModel,
  status: WorkBlock["status"],
  stale = false,
): { label: string; detail: string; visible: string } {
  const call = toolBody(row.call);
  const result = toolBody(row.result);
  const tool = rowTool(row) ?? "unknown";
  const known = TOOL_VERBS[toolCategory(tool, rowArgs(row))];
  const name = toolName(tool) || "Tool";
  const kind = toolRowKind(row, status);
  let label = known ? known.attempted : `Tried ${name}`;
  if (kind === "approval")
    label = `${row.pending ? "Waiting for approval" : "Approval requested"}${row.waiting && row.waiting > 1 ? ` · ${row.waiting} calls` : ""}`;
  else if (kind === "running") {
    const active = known ? known.active : name;
    label = stale ? `${active} — interrupted` : active;
  } else if (kind === "ok") label = known ? known.active : name;
  else if (kind === "failed") label = `Failed ${name}`;
  let why = "";
  if (kind === "failed") why = firstLine(result.error ?? result.reason ?? "", 90);
  const base = kind === "approval" ? "" : toolDetail(tool, call, result);
  const attempts = row.attempts && row.attempts > 1 ? `${row.attempts} attempts` : "";
  const detail = [base, why, attempts].filter(Boolean).join(" · ");
  const semantic = activityLabel(row, status);
  const visible = semantic
    ? [semantic, why, attempts, stale && kind === "running" ? "interrupted" : ""].filter(Boolean).join(" · ")
    : [label, detail].filter(Boolean).join(" ");
  return { label, detail, visible };
}

export function toolIconName(row: ToolRowModel, session: boolean): string {
  if (session) return "bot";
  const category = activityDescription(row).category;
  if (category === "search") return "search";
  if (category === "read") return "book-open";
  return TOOL_VERBS[toolCategory(rowTool(row), rowArgs(row))]?.icon ?? "wrench";
}
