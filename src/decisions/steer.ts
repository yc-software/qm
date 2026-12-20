import { marked } from "marked";
import { guidesOf, piGoalWork } from "../agent/pi-messages.ts";
import type { MemoryPage } from "../memory/pages.ts";
import type { AuditLog } from "../audit/audit-log.ts";
import type { SkillResolution } from "../skills/skill-store.ts";
import { withTimeout } from "../util/async.ts";
import { swallowAs } from "../util/errors.ts";
import {
  errorChain,
  MAX_STATE_CHARS,
  runHook,
  type DecisionBackend,
  type DecisionProvider,
  type DecisionQuestion,
  type DecisionRule,
} from "./decisions.ts";
import { auditDecision, hookSignal, type DecisionTurn } from "./hooks.ts";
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

export type Steer = (messages: readonly unknown[], selecting?: () => void) => Promise<SteerNote | undefined>;

const PACK = { skill: "auto-pilot", file: "generic-guardrails.md" };
const CHOSEN = "guardrails chosen";
const PICK_AT = 0.9;
const SELECT_TIMEOUT_MS = 30_000;
const WAIT_MS = 15_000;
const RECENT_MESSAGES = 80;
const BASIS_CHARS = 2_500;
const SINCE_CHARS = MAX_STATE_CHARS - BASIS_CHARS - 500;
const guideId = (g: Guardrail) => `guardrail ${g.id}`;

export const STEER_GATEWAY_PROVIDER: DecisionProvider = { id: "steer-gateway", protocol: "chat-json" };

export const builtInSteerRule = (model: string): DecisionRule => ({
  id: "steer-guardrails",
  hook: "steer",
  question:
    "Has the work changed since guardrails were last chosen, so that rules not yet in the agent's context may apply?",
  options: {
    same: {
      action: "keep",
      description: "The same work, or routine steps within it such as reading files or running tests",
    },
    changed: {
      action: "select",
      description: "The person changed the goal, or the agent moved to a different kind of work or part of the system",
    },
  },
  model: { provider: STEER_GATEWAY_PROVIDER.id, model },
  mode: "enforce",
  onError: "same",
});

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

const question = (g: Guardrail): DecisionQuestion => ({
  question: `Does the agent need guardrail ${g.id}, "${g.title}", for the work it is doing now or is about to do? The guardrail applies to: ${g.appliesTo}`,
  options: {
    yes: "Yes: the agent's current or next work is the kind of work this guardrail applies to",
    no: "No: the work does not touch what this guardrail applies to",
  },
});

const packRead = (messages: readonly unknown[]) =>
  messages.some((m) => {
    const content = (m as { role?: string; content?: unknown }).content;
    return (
      Array.isArray(content) &&
      content.some((c: { type?: string; name?: string; arguments?: Record<string, unknown> }) => {
        const args = c.arguments ?? {};
        return (
          c.type === "toolCall" &&
          c.name === "skills" &&
          args.action === "read" &&
          args.name === PACK.skill &&
          args.path === PACK.file
        );
      })
    );
  });

const render = (picks: readonly Guardrail[], read: boolean) =>
  [
    `[guardrails for this work, chosen by QM from ${[...new Set(picks.map((g) => g.source))].join("; ")}${read ? ", which you read earlier" : ""}; check what you already changed in this turn against them, and hold every later change to them]`,
    ...picks.map((g) =>
      read
        ? `${g.id} (${g.severity}) ${g.title}`
        : `${g.id} (${g.severity}) ${g.title}\nDo: ${g.do}\nNever: ${g.never}`,
    ),
  ].join("\n");

export function createSteering(
  store: Pick<DecisionStore, "rules"> | undefined,
  backend: DecisionBackend,
  audit: AuditLog,
  builtIn: () => DecisionRule | undefined = () => undefined,
) {
  return async (turn: DecisionTurn, guardrails: () => Promise<Guardrail[]>): Promise<Steer | undefined> => {
    const saved = (await store?.rules(turn.tenant, "steer")) ?? [];
    const fallback = saved.length ? undefined : builtIn();
    const rules = fallback ? [fallback] : saved;
    if (!rules.length) return undefined;
    let candidates: Promise<Guardrail[]> | undefined;
    return async (messages, selecting) => {
      const all = await (candidates ??= guardrails());
      if (!all.length) return undefined;
      const shown = new Set(messages.flatMap(guidesOf));
      const last = messages.findLastIndex((m) => guidesOf(m).includes(CHOSEN));
      if (last === messages.length - 1) return undefined;
      if (last >= 0) {
        const inContext = all.filter((g) => shown.has(guideId(g)));
        const state = [
          "Guardrails now in the agent's context:",
          ...(inContext.length ? inContext.map((g) => `- ${g.id} ${g.title}`) : ["(none)"]),
          "",
          "The work when guardrails were last chosen:",
          piGoalWork(messages.slice(Math.max(0, last + 1 - RECENT_MESSAGES), last + 1), BASIS_CHARS),
          "",
          "The work since then:",
          piGoalWork(messages.slice(last + 1).slice(-RECENT_MESSAGES), SINCE_CHARS),
        ].join("\n");
        const { results } = await runHook(turn.tenant, rules, "steer", state, backend, hookSignal(turn));
        for (const result of results) auditDecision(audit, "steer", result, turn);
        const selecting = results.filter((r) => r.action === "select" && !r.error);
        if (!selecting.length) return undefined;
      }
      const open = all.filter((g) => !shown.has(guideId(g)));
      selecting?.();
      const started = Date.now();
      const yes: Record<string, number> = {};
      const failed: string[] = [];
      if (open.length)
        try {
          const answers = await backend.choose({
            tenant: turn.tenant,
            questions: Object.fromEntries(open.map((g, i) => [`g${i}`, question(g)])),
            state: piGoalWork(messages.slice(-RECENT_MESSAGES), MAX_STATE_CHARS).toWellFormed(),
            model: rules[0]!.model,
            signal: hookSignal(turn, SELECT_TIMEOUT_MS),
          });
          open.forEach((g, i) => {
            const answer = answers[`g${i}`];
            if (answer instanceof Error || answer === undefined)
              failed.push(`${g.id}: ${answer ? errorChain(answer) : "no answer"}`);
            else yes[g.id] = answer.yes ?? 0;
          });
        } catch (e) {
          failed.push(errorChain(e));
        }
      const error = open.length > 0 && !Object.keys(yes).length;
      const picks = open.filter((g) => (yes[g.id] ?? 0) >= PICK_AT).sort((a, b) => yes[b.id]! - yes[a.id]!);
      audit.record(turn.tenant, {
        at: Date.now(),
        principalId: turn.actorId ?? "system",
        action: "steering.select",
        resource: "steer",
        scopeLabel: turn.scopeLabel,
        status: error ? "error" : "injected",
        detail: JSON.stringify({
          trigger: last >= 0 ? "changed" : "first",
          ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
          ...(turn.runId ? { runId: turn.runId } : {}),
          candidates: open.length,
          picks: picks.map((g) => ({ id: g.id, p: yes[g.id] })),
          ms: Date.now() - started,
          ...(failed.length ? { failed } : {}),
        }),
      });
      return picks.length
        ? { text: render(picks, packRead(messages)), guides: [CHOSEN, ...picks.map(guideId)] }
        : { text: "", guides: [CHOSEN] };
    };
  };
}

export function steeringCheckpoint<T>(select: (selecting: () => void) => Promise<T | undefined>, wait = 0) {
  let running: Promise<void> | undefined;
  let selecting = false;
  let ready: T | undefined;
  return {
    start(): void {
      if (running || ready) return;
      running = select(() => {
        selecting = true;
      })
        .then(
          (note) => {
            ready = note;
          },
          swallowAs("steering: checkpoint", undefined),
        )
        .finally(() => {
          running = undefined;
          selecting = false;
        });
    },
    async take(): Promise<T | undefined> {
      const choosing = wait && selecting ? running : undefined;
      if (choosing)
        await withTimeout(() => choosing, wait, "steering: waiting for guardrails").catch(
          swallowAs("steering: waiting for guardrails", undefined),
        );
      const note = ready;
      ready = undefined;
      return note;
    },
  };
}

type PageVersions = Pick<MemoryPage, "scope" | "slug" | "version">[];
export type PendingMemory = () => Promise<{ text: string; body: { memoryPages: PageVersions } } | undefined>;

export function steeringCheckpoints(
  steer: Steer | undefined,
  messages: () => readonly unknown[],
  wait = WAIT_MS,
  memory?: PendingMemory,
) {
  const rules = steer && steeringCheckpoint((selecting) => steer([...messages()], selecting), wait);
  return {
    start: () => rules?.start(),
    async take(
      at: "tool" | "model" | "transient" = "tool",
    ): Promise<(SteerNote & { memoryPages?: PageVersions }) | undefined> {
      const rule = at !== "model" ? await rules?.take() : undefined;
      const pages =
        at !== "transient" ? await memory?.().catch(swallowAs("steering: memory pages", undefined)) : undefined;
      if (!pages) return rule;
      return {
        text: [rule?.text, pages.text].filter(Boolean).join("\n\n"),
        guides: rule?.guides ?? [],
        memoryPages: pages.body.memoryPages,
      };
    },
  };
}
