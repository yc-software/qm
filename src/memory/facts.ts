import { createHash } from "node:crypto";
import { parseScopeId, type ScopeId } from "../types.ts";

export type MemorySensitivity = "ordinary" | "unknown" | "sensitive" | "restricted";

export interface MemoryProvenance {
  sensitivity: MemorySensitivity;
  sources: ScopeId[];
  sourceUnknown: boolean;
}

export interface MemoryFact extends MemoryProvenance {
  id: string;
  text: string;
  author?: string;
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryCaptureMetadata {
  conversationScopeId?: ScopeId;
  sources?: readonly ScopeId[];
  sessionId?: string;
  sensitivities?: readonly MemorySensitivity[];
}

export class MemoryFactsMissing extends Error {
  readonly ids: readonly string[];
  constructor(ids: readonly string[]) {
    super(
      `No fact ${ids.map((id) => `#${id}`).join(", ")} in a notebook this conversation can edit. Nothing was changed; search again for current ids.`,
    );
    this.ids = ids;
  }
}

export class MemoryForgetRefused extends Error {}

const sensitivityOrder: MemorySensitivity[] = ["ordinary", "unknown", "sensitive", "restricted"];

export function isMemorySensitivity(value: unknown): value is MemorySensitivity {
  return sensitivityOrder.includes(value as MemorySensitivity);
}

export function stricterSensitivity(a: MemorySensitivity | undefined, b: MemorySensitivity): MemorySensitivity {
  return sensitivityOrder[Math.max(sensitivityOrder.indexOf(a ?? "ordinary"), sensitivityOrder.indexOf(b))]!;
}

export function mergeProvenance(
  items: readonly MemoryProvenance[],
  sensitivity: MemorySensitivity = "ordinary",
): MemoryProvenance {
  const sources = new Set<ScopeId>();
  for (const item of items) {
    sensitivity = stricterSensitivity(sensitivity, item.sensitivity);
    for (const source of item.sources) sources.add(source);
  }
  return { sensitivity, sources: [...sources], sourceUnknown: items.some((item) => item.sourceUnknown) };
}

export function captureProvenance(
  scope: ScopeId,
  context: MemoryCaptureMetadata | undefined,
  index: number,
): MemoryProvenance {
  const source = parseScopeId(scope).kind === "persona" ? scope : (context?.conversationScopeId ?? scope);
  const home: MemoryProvenance = {
    sensitivity: context?.sensitivities?.[index] ?? "unknown",
    sources: [source],
    sourceUnknown: false,
  };
  return context?.sources?.length
    ? mergeProvenance([home, { ...home, sources: [context.conversationScopeId ?? source, ...context.sources] }])
    : home;
}

export const RECALL_MAX_CHARS = 6_000;

function dateStr(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

const DATED = /^\((\d{4}-\d\d-\d\d)\)\s*/;

const factBody = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*]\s+/, "");

export const cleanCapturedFact = (f: string): string =>
  factBody(f)
    .replace(DATED, "on $1: ")
    .replace(/\s+\(said in ([^()]+)\)\s*$/i, " [claimed source: $1]");

export const editedText = (text: string): string => factBody(text).replace(DATED, "");

type Shown = Pick<MemoryFact, "text" | "createdAt">;

export function renderFacts(facts: readonly Shown[]): string {
  return facts.map((fact) => `- (${dateStr(fact.createdAt)}) ${fact.text}`).join("\n");
}

export function factHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface MemorySource {
  provider: string;
  label: string;
  turnLocal?: true;
}

export interface MemoryCandidate {
  id?: string;
  ref?: string;
  claim?: string;
  text: string;
  source?: MemorySource;
  sources?: readonly ScopeId[];
  sessionId?: string;
}

export const normalizeClaim = (text: string) => text.trim().toLowerCase();

export const fromOtherSession = (fact: { sessionId?: string }, sessionId: string | undefined): boolean =>
  !sessionId || fact.sessionId !== sessionId;

export function recentCandidates(facts: readonly MemoryFact[]): MemoryCandidate[] {
  return facts.map(factCandidate).reverse();
}

export function factCandidate(fact: MemoryFact): MemoryCandidate {
  return {
    id: fact.id,
    claim: fact.text,
    text: renderFacts([fact]),
    sources: fact.sources,
    ...(fact.sessionId ? { sessionId: fact.sessionId } : {}),
  };
}

export function factLine(fact: Shown & Pick<MemoryFact, "id">): string {
  return `#${fact.id} (${dateStr(fact.createdAt)}) ${fact.text}`;
}

export function parseFactId(value: string): string {
  const id = value.trim();
  return id.startsWith("#") ? id.slice(1) : id;
}
