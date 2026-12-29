import { SettingState } from "./setting-state.ts";
import { errChain } from "../../../chassis/src/errors.ts";
export type Rule = { id: number; pattern: string; decision: string; reason: string };
export type Bot = { id: number; botId: string; name: string; on: boolean };
let nextId = 0;
const collectors: Record<string, (s: GovernanceState, validate: boolean) => Record<string, any>> = {
  "command-policy": (s, validate) => ({
    mode: s.draft.mode || "denylist",
    rules: s.rules
      .filter((r) => r.pattern.trim())
      .map((r) => {
        const error = validate && patternError(r.pattern);
        if (error) throw new Error("Fix the highlighted regular expression before saving: " + error);
        return {
          pattern: r.pattern.trim(),
          decision: r.decision,
          ...(r.reason.trim() ? { reason: r.reason.trim() } : {}),
        };
      }),
  }),
  "ambient-policy": (s, validate) => {
    const bots: Record<string, any> = {};
    const seen = new Set<string>();
    for (const bot of s.bots) {
      const botId = bot.botId.trim();
      if (validate && seen.has(botId)) throw new Error(`Bot ${botId} is listed twice.`);
      seen.add(botId);
      if (!bot.on) continue;
      if (validate && !/^\S+$/.test(botId))
        throw new Error(`"${botId}" isn't a bot ID. Use the ID shown for the bot, like B0123456789.`);
      bots[botId] = bot.name ? { name: bot.name } : {};
    }
    return {
      orders: s.draft.orders || "",
      bots,
      ambientEnabled: s.draft.ambientEnabled ?? null,
      baseUpdatedAt: s.draft.baseUpdatedAt || 0,
    };
  },
  egress: (s, validate) => {
    const parse = (raw: string, label: string) =>
      [
        ...new Set(
          (raw || "")
            .split("\n")
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean),
        ),
      ].map((host) => {
        if (
          validate &&
          (/\s|:\/\/|[/@?#]/.test(host) ||
            host.startsWith(".") ||
            host.endsWith(".") ||
            !/^[a-z0-9:[\]._-]+$/.test(host))
        )
          throw new Error(label + ' contains invalid host "' + host + '". Use hostnames or IPs, not URLs.');
        return host;
      });
    const allowedHosts = parse(s.draft.allowedHosts, "Allowlist");
    const deniedHosts = parse(s.draft.deniedHosts, "Denylist");
    const overlap = allowedHosts.find((host) => deniedHosts.includes(host));
    if (validate && overlap)
      throw new Error(`Host "${overlap}" appears in both lists. Remove it from one list before saving.`);
    return { allowedHosts, deniedHosts };
  },
};
export class GovernanceState extends SettingState {
  rules: Rule[] = [];
  bots: Bot[] = [];
  expanded = false;
  disabled = false;
  allowEditor = false;
  denyEditor = false;
  scope = "";
  context: Record<string, any> = {};
  load(body: Record<string, any>, context = this.context, scope = this.scope) {
    this.context = context;
    this.scope = scope;
    this.draft = structuredClone(body);
    this.rules = (body.rules || []).map((r: any) => ({
      id: ++nextId,
      pattern: r.pattern || "",
      decision: r.decision || "deny",
      reason: r.reason || "",
    }));
    const enabled = Object.entries(body.bots || {}).map(([botId, b]: [string, any]) => ({
      id: ++nextId,
      botId,
      name: b.name || "",
      on: true,
    }));
    const others = (body.otherBots || []).map((b: any) => ({
      id: ++nextId,
      botId: b.id,
      name: b.name || "",
      on: false,
    }));
    this.bots = [...enabled, ...others];
    if (this.key === "egress") {
      this.draft.allowedHosts = (body.allowedHosts || []).join("\n");
      this.draft.deniedHosts = (body.deniedHosts || []).join("\n");
      this.allowEditor = !!this.draft.allowedHosts;
      this.denyEditor = !!this.draft.deniedHosts;
    }
    this.expanded = false;
    this.loaded();
  }
  collect(validate = true): Record<string, any> {
    return collectors[this.key]?.(this, validate) ?? structuredClone(this.draft);
  }
  get warnings(): string[] {
    if (this.key === "egress") {
      try {
        this.collect();
        return [];
      } catch (error) {
        return [errChain(error)];
      }
    }
    const warnings: string[] = [];
    const patterns = this.rules.map((r) => r.pattern.trim());
    patterns.forEach((pattern, i) => {
      if (!pattern) return;
      const duplicate = patterns.slice(0, i).indexOf(pattern);
      if (duplicate >= 0)
        warnings.push(`Rule ${i + 1} is unreachable because rule ${duplicate + 1} has the same pattern.`);
      const catchAll = patterns.slice(0, i).findIndex((p) => [".*", "^.*$", "[\\s\\S]*", "^[\\s\\S]*$"].includes(p));
      if (catchAll >= 0) warnings.push(`Rule ${i + 1} is shadowed by catch-all rule ${catchAll + 1}.`);
    });
    return warnings;
  }
}
export function patternError(pattern: string): string {
  try {
    new RegExp(pattern);
    return "";
  } catch (error) {
    return errChain(error);
  }
}
export const states = new Map(
  ["security-posture", "sharing-posture", "org-ambient", "ambient-policy", "command-policy", "egress"].map((key) => [
    key,
    new GovernanceState(key),
  ]),
);
export function load(data: Record<string, any>, scope: string, only?: string) {
  const resources: Record<string, [boolean, Record<string, any>]> = {
    "security-posture": ["securityPosture" in data, { posture: data.securityPosture || "auto" }],
    "sharing-posture": ["sharingPosture" in data, { posture: data.sharingPosture || "isolated" }],
    "command-policy": [true, data.commandPolicy || { mode: "denylist", rules: [] }],
    "org-ambient": [scope.startsWith("org:") && "orgAmbient" in data, { on: data.orgAmbient !== false }],
    "ambient-policy": [
      "ambientPolicy" in data,
      { ...data.ambientPolicy, baseUpdatedAt: data.ambientPolicy?.updatedAt || 0 },
    ],
    egress: [true, data.egress || { allowedHosts: [], deniedHosts: [] }],
  };
  for (const [key, [available, body]] of Object.entries(resources)) {
    if (only && key !== only) continue;
    const state = states.get(key)!;
    state.available = available;
    state.disabled = key === "egress" && !data.egressEnforcement?.active;
    state.load(body, data, scope);
  }
}
