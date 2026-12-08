import { marked } from "marked";
import { piGoalWork } from "../agent/pi-messages.ts";
import type { AuditLog } from "../audit/audit-log.ts";
import type { SkillResolution } from "../skills/skill-store.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { MAX_STATE_CHARS, runHook, type DecisionBackend, type DecisionQuestion } from "./decisions.ts";
import { auditDecision, HOOK_TIMEOUT_MS, type DecisionTurn } from "./hooks.ts";
import type { DecisionStore } from "./store.ts";

export interface Guardrail {
  id: string;
  title: string;
  severity: string;
  appliesTo: string;
  do: string;
  never: string;
  source: string;
}

export interface SteerNote {
  text: string;
  guides: string[];
}

export type Steer = (messages: readonly unknown[]) => Promise<SteerNote | undefined>;

const PACK = { skill: "auto-pilot", file: "generic-guardrails.md" };
const CHOSEN = "guardrails chosen";
const MAX_PICKS = 3;
const PICK_AT = 0.5;
const BASIS_CHARS = 2_500;
const SINCE_CHARS = MAX_STATE_CHARS - BASIS_CHARS - 500;
const guideId = (g: Guardrail) => `guardrail ${g.id}`;

export function parseGuardrails(markdown: string, source: string): Guardrail[] {
  const tokens = marked.lexer(markdown).filter((token) => token.type !== "space");
  return tokens.flatMap((token, i) => {
    const body = tokens[i + 1];
    if (token.type !== "heading" || token.depth !== 3 || body?.type !== "paragraph") return [];
    const heading = String(token.text).trim();
    const space = heading.indexOf(" ");
    const open = heading.lastIndexOf(" (");
    if (space < 0 || open <= space || !heading.endsWith(")")) return [];
    const lines = String(body.text).split("\n");
    const field = (name: string) =>
      lines
        .find((line) => line.startsWith(`${name}: `))
        ?.slice(name.length + 2)
        .trim() ?? "";
    const rule = {
      id: heading.slice(0, space),
      title: heading.slice(space + 1, open),
      severity: heading.slice(open + 2, -1),
      appliesTo: field("Applies to"),
      do: field("Do"),
      never: field("Never"),
      source,
    };
    return rule.appliesTo && rule.do && rule.never ? [rule] : [];
  });
}

export function skillGuardrails(skills: readonly SkillResolution[]): Guardrail[] {
  const file = skills
    .find((r) => r.skill?.manifest.name === PACK.skill)
    ?.skill?.manifest.files?.find((f) => f.path === PACK.file);
  return file ? parseGuardrails(file.content, `skill ${PACK.skill}, ${PACK.file}`) : [];
}

const guidesOf = (message: unknown): readonly unknown[] => {
  const guides = (message as { details?: { guides?: unknown } }).details?.guides;
  return Array.isArray(guides) ? guides : [];
};

const question = (g: Guardrail): DecisionQuestion => ({
  question: `Does the agent need guardrail ${g.id}, "${g.title}", for the work it is doing now or is about to do? The guardrail applies to: ${g.appliesTo}`,
  options: {
    yes: "Yes: the agent's current or next work is the kind of work this guardrail applies to",
    no: "No: the work does not touch what this guardrail applies to",
  },
});

const render = (picks: readonly Guardrail[]) =>
  [
    `[guardrails for this work, chosen by QM from ${[...new Set(picks.map((g) => g.source))].join("; ")}; apply them to what you write or change from here on]`,
    ...picks.map((g) => `${g.id} (${g.severity}) ${g.title}\nDo: ${g.do}\nNever: ${g.never}`),
  ].join("\n");

export function createSteering(
  store: Pick<DecisionStore, "rules"> | undefined,
  backend: DecisionBackend,
  audit: AuditLog,
) {
  return async (turn: DecisionTurn, guardrails: () => Promise<Guardrail[]>): Promise<Steer | undefined> => {
    const rules = (await store?.rules(turn.tenant, "steer")) ?? [];
    if (!rules.length) return undefined;
    let candidates: Promise<Guardrail[]> | undefined;
    return async (messages) => {
      const all = await (candidates ??= guardrails());
      if (!all.length) return undefined;
      const shown = new Set(messages.flatMap(guidesOf));
      const last = messages.findLastIndex((m) => guidesOf(m).includes(CHOSEN));
      if (last === messages.length - 1) return undefined;
      const signal = AbortSignal.any([AbortSignal.timeout(HOOK_TIMEOUT_MS), ...(turn.cancel ? [turn.cancel] : [])]);
      let enforce = rules.some((r) => r.mode === "enforce");
      if (last >= 0) {
        const inContext = all.filter((g) => shown.has(guideId(g)));
        const state = [
          "Guardrails now in the agent's context:",
          ...(inContext.length ? inContext.map((g) => `- ${g.id} ${g.title}`) : ["(none)"]),
          "",
          "The work when guardrails were last chosen:",
          piGoalWork(messages.slice(0, last + 1), BASIS_CHARS),
          "",
          "The work since then:",
          piGoalWork(messages.slice(last + 1), SINCE_CHARS),
        ].join("\n");
        const { results } = await runHook(turn.tenant, rules, "steer", state, backend, signal);
        for (const result of results) auditDecision(audit, "steer", result, turn);
        const selecting = results.filter((r) => r.action === "select" && !r.error);
        if (!selecting.length) return undefined;
        enforce = selecting.some((r) => r.mode === "enforce");
      }
      const open = all.filter((g) => !shown.has(guideId(g)));
      const started = Date.now();
      const yes: Record<string, number> = {};
      let error: string | undefined;
      if (open.length)
        try {
          const answers = await backend.choose({
            tenant: turn.tenant,
            questions: Object.fromEntries(open.map((g, i) => [`g${i}`, question(g)])),
            state: piGoalWork(messages, MAX_STATE_CHARS),
            model: (rules.find((r) => r.mode === "enforce") ?? rules[0]!).model,
            signal,
          });
          const failures: string[] = [];
          open.forEach((g, i) => {
            const answer = answers[`g${i}`];
            if (answer instanceof Error) failures.push(`${g.id}: ${errMessage(answer)}`);
            else yes[g.id] = answer?.yes ?? 0;
          });
          if (failures.length === open.length) error = failures.join("; ");
        } catch (e) {
          error = errMessage(e);
        }
      const outcome = enforce ? "injected" : "observed";
      const picks = open
        .filter((g) => (yes[g.id] ?? 0) >= PICK_AT)
        .sort((a, b) => yes[b.id]! - yes[a.id]!)
        .slice(0, MAX_PICKS);
      audit.record(turn.tenant, {
        at: Date.now(),
        principalId: turn.actorId ?? "system",
        action: "steering.select",
        resource: "steer",
        scopeLabel: turn.scopeLabel,
        status: error ? "error" : outcome,
        detail: JSON.stringify({
          trigger: last >= 0 ? "changed" : "first",
          ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
          ...(turn.runId ? { runId: turn.runId } : {}),
          candidates: open.length,
          picks: picks.map((g) => ({ id: g.id, p: yes[g.id] })),
          ms: Date.now() - started,
          ...(error ? { error } : {}),
        }),
      });
      if (error) return undefined;
      return enforce && picks.length
        ? { text: render(picks), guides: [CHOSEN, ...picks.map(guideId)] }
        : { text: "", guides: [CHOSEN] };
    };
  };
}

export function steeringCheckpoints(steer: Steer, messages: () => readonly unknown[]) {
  let running = false;
  let ready: SteerNote | undefined;
  return {
    start(): void {
      if (running || ready) return;
      running = true;
      void steer([...messages()])
        .then(
          (note) => {
            ready = note;
          },
          swallowAs("steering: checkpoint", undefined),
        )
        .finally(() => {
          running = false;
        });
    },
    take(): SteerNote | undefined {
      const note = ready;
      ready = undefined;
      return note;
    },
  };
}
