import {
  decisionCatalog,
  parseDecisionProvider,
  parseDecisionRule,
  type DecisionProvider,
  type DecisionRule,
} from "../../decisions/decisions.ts";
import { selectableBaseModels } from "../../model/pi-models.ts";
import { parseScopeId } from "../../types.ts";
import { errMessage } from "../../util/errors.ts";
import type { AdminResource } from "./admin-resources.ts";
import { tenantOf, type ApiCtx } from "./route.ts";
import { audit } from "./shared.ts";

type DecisionChange =
  | { kind: "removeProvider"; id: string }
  | { kind: "removeRule"; id: string }
  | { kind: "provider"; provider: DecisionProvider }
  | { kind: "rule"; rule: DecisionRule };

async function planDecisionChange(ctx: ApiCtx, scope: string): Promise<DecisionChange | { error: string }> {
  if (parseScopeId(scope).kind !== "org") return { error: "decisions are org-wide; target an org scope" };
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  if (typeof body.removeProvider === "string") return { kind: "removeProvider", id: body.removeProvider };
  if (typeof body.removeRule === "string") return { kind: "removeRule", id: body.removeRule };
  if (body.provider !== undefined) {
    const parsed = parseDecisionProvider(body.provider);
    if ("error" in parsed) return parsed;
    const credential = parsed.provider.credential;
    const credentials = credential ? await ctx.deps.serviceCreds.listServiceCredentials(scope) : [];
    if (credentials.some((c) => c.slug === credential && c.source === "deployment"))
      return { error: `credential ${credential} is supplied by this deployment for the broker only` };
    return { kind: "provider", provider: parsed.provider };
  }
  if (body.rule !== undefined) {
    const models = new Set(selectableBaseModels().map((m) => m.id));
    const named = (body.rule as { model?: { provider?: unknown } } | null)?.model?.provider;
    const providers = typeof named === "string" ? await ctx.deps.decisions.providers(tenantOf(ctx), [named]) : [];
    const parsed = parseDecisionRule(body.rule, providers, models);
    if ("error" in parsed) return parsed;
    return { kind: "rule", rule: parsed.rule };
  }
  return {
    error:
      "send provider, removeProvider, rule or removeRule; decision providers only back classifier rules and never add models to the model picker",
  };
}

function describeDecisionChange(change: DecisionChange): string {
  if (change.kind === "removeProvider") return `Remove decision classifier provider ${change.id}`;
  if (change.kind === "removeRule") return `Remove decision rule ${change.id}`;
  if (change.kind === "provider")
    return `Save decision classifier provider ${change.provider.id} (used only by decision rules; adds no models to the model picker)`;
  return `Save decision rule ${change.rule.id} at ${change.rule.hook} (${change.rule.mode})`;
}

export const decisionsResource: AdminResource = {
  id: "decisions",
  kind: "custom",
  target: "org",
  label:
    "Decision providers and rules: classifiers that answer a question at a turn hook. Send { provider }, { removeProvider: id }, { rule } or { removeRule: id }. A provider is only a classifier backend for rules: { id, protocol (chat-completions, decisions or systemone), baseUrl?, credential? }; leave baseUrl unset to use the model gateway, or set baseUrl plus an org service credential. It lists no models and never adds any to the model picker; chat-model providers are custom providers, which a person registers in the admin portal. A rule asks a classifier a question at a hook and applies the chosen option's action. Rule mode is off, observe or enforce.",
  readKey: "decisions",
  get: async (deps, scope, tenant) => ({
    ...decisionCatalog(),
    models: selectableBaseModels().map((m) => m.id),
    credentials: (await deps.serviceCreds.listServiceCredentials(scope))
      .filter((c) => c.source !== "deployment")
      .map((c) => c.slug),
    providers: await deps.decisions.providers(tenant),
    rules: await deps.decisions.rules(tenant),
  }),
  check: async (ctx, scope) => {
    const change = await planDecisionChange(ctx, scope);
    return "error" in change ? change : { ok: true, summary: describeDecisionChange(change) };
  },
  apply: async (ctx, actor, scope) => {
    const store = ctx.deps.decisions;
    const tenant = tenantOf(ctx);
    const by = { actorId: actor.id };
    let audited: [string, string];
    try {
      const change = await planDecisionChange(ctx, scope);
      if ("error" in change) return change;
      if (change.kind === "removeProvider") {
        await store.removeProvider(tenant, change.id);
        audited = ["decision.provider.remove", change.id];
      } else if (change.kind === "removeRule") {
        await store.removeRule(tenant, change.id);
        audited = ["decision.rule.remove", change.id];
      } else if (change.kind === "provider") {
        await store.saveProvider(tenant, change.provider, by);
        audited = ["decision.provider.save", change.provider.id];
      } else {
        await store.saveRule(tenant, change.rule, by);
        audited = ["decision.rule.save", `${change.rule.id}:${change.rule.mode}`];
      }
    } catch (error) {
      return { error: errMessage(error) };
    }
    audit(ctx, { principalId: actor.id, action: audited[0], resource: audited[1], scopeLabel: scope });
    return { ok: true };
  },
};
