import { isRecord } from "../agent/provider-payload.ts";
import type { McpRemoteTool } from "./mcp-client.ts";

const NAME_SEPARATORS = new Set([".", "_", "-", "/", ":", " "]);

function nameKey(name: string): string {
  return [...name.trim().toLowerCase()].map((c) => (NAME_SEPARATORS.has(c) ? "." : c)).join("");
}

function declares(tool: McpRemoteTool, param: string): boolean {
  const properties = tool.inputSchema.properties;
  return isRecord(properties) && Object.hasOwn(properties, param);
}

export function resolveCatalogCall<T extends McpRemoteTool>(
  tools: T[],
  name: string,
  args: Record<string, unknown>,
): { entry: T; args: Record<string, unknown> } | undefined {
  const exact = tools.find((t) => t.name === name);
  if (exact) return { entry: exact, args };
  const only = (key: string) => {
    const hits = tools.filter((t) => nameKey(t.name) === key);
    return hits.length === 1 ? hits[0] : undefined;
  };
  const key = nameKey(name);
  const same = only(key);
  if (same) return { entry: same, args };
  for (const [param, value] of Object.entries(args)) {
    if (typeof value !== "string") continue;
    const member = only(`${key}.${nameKey(value)}`);
    if (!member) continue;
    if (declares(member, param)) return { entry: member, args };
    return { entry: member, args: Object.fromEntries(Object.entries(args).filter(([p]) => p !== param)) };
  }
  return undefined;
}

export function unknownCatalogTool(serverName: string, tools: McpRemoteTool[], name: string): string {
  const family = nameKey(name).split(".")[0];
  const similar = tools.filter((t) => nameKey(t.name).split(".")[0] === family).map((t) => t.name);
  const hint = similar.length ? `Tools with that prefix: ${similar.join(", ")}.` : "Search for it first.";
  return `Unknown ${serverName} tool: ${name}. ${hint}`;
}

function coerced(property: unknown, value: unknown): unknown {
  if (!isRecord(property)) return value;
  if (property.type === "string") {
    if (Array.isArray(value) && value.every((v) => ["string", "number"].includes(typeof v))) return value.join(",");
    if (typeof value === "number" || typeof value === "boolean") return String(value);
  }
  if (property.type === "object" && typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : value;
    } catch {
      return value;
    }
  }
  if ((property.type === "integer" || property.type === "number") && typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (property.type === "integer" ? Number.isInteger(parsed) : Number.isFinite(parsed)) return parsed;
  }
  return value;
}

export function coerceCatalogArguments(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const properties = schema.properties;
  if (!isRecord(properties)) return args;
  return Object.fromEntries(Object.entries(args).map(([param, value]) => [param, coerced(properties[param], value)]));
}
