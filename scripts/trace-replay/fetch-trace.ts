import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Item } from "../../src/sessions/items.ts";
import type { Trace, TraceTool } from "./trace.ts";

const USAGE = `Save one turn of a QM conversation as a trace file you can replay.

  node scripts/trace-replay/fetch-trace.ts --session <session id> [--scope <scope id>]
      lists the turns of the conversation (their numbers and first words)

  node scripts/trace-replay/fetch-trace.ts --session <session id> --turn <number> --out trace.json [--scope <scope id>]
      saves that turn

Needs AGENT_API_URL and AGENT_API_TOKEN (an org admin's agent token: it reads /v1/admin/sessions).
A trace holds a real conversation. Keep it on your computer: never commit it or post it.`;

type Envelope = Record<string, unknown>;

async function get(path: string): Promise<Record<string, unknown>> {
  const base = process.env.AGENT_API_URL;
  const token = process.env.AGENT_API_TOKEN;
  if (!base || !token) throw new Error("AGENT_API_URL and AGENT_API_TOKEN must be set");
  const response = await fetch(`${base}${path}`, { headers: { "x-agent-capability": token } });
  const body = await response.text();
  if (!response.ok) throw new Error(`GET ${path} failed with HTTP ${response.status}: ${body.slice(0, 500)}`);
  return JSON.parse(body) as Record<string, unknown>;
}

function systemText(envelope: Envelope): string {
  const system = envelope.system ?? envelope.instructions;
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return system.map((block: { text?: string }) => block.text ?? "").join("");
  throw new Error("the captured request has no system prompt");
}

function tools(envelope: Envelope): TraceTool[] {
  const raw = Array.isArray(envelope.tools) ? (envelope.tools as Record<string, unknown>[]) : [];
  return raw.map((tool) => {
    const fn = (tool.function as Record<string, unknown> | undefined) ?? tool;
    return {
      name: String(fn.name),
      description: String(fn.description ?? ""),
      input_schema: (fn.input_schema ?? fn.parameters ?? { type: "object" }) as Record<string, unknown>,
    };
  });
}

const { values } = parseArgs({
  options: {
    session: { type: "string" },
    turn: { type: "string" },
    scope: { type: "string" },
    out: { type: "string" },
    help: { type: "boolean" },
  },
});
if (values.help || !values.session) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

const scope = values.scope ? `&scope=${encodeURIComponent(values.scope)}` : "";
const session = encodeURIComponent(values.session);
const transcript = await get(`/v1/admin/sessions/${session}?limit=50000${scope}`);
const items = transcript.items as Item[];

if (values.turn === undefined) {
  const turnStarts = items.filter(
    (item, index) => item.kind === "UserMessage" && items[index - 1]?.turnId !== item.turnId,
  );
  for (const item of turnStarts) console.log(`turn ${item.seq}: ${(item.text ?? "").slice(0, 100).split("\n")[0]}`);
  console.log(`\nSave one with: --turn <number> --out trace.json`);
  process.exit(0);
}

const turnSeq = Number(values.turn);
const captured = await get(`/v1/admin/sessions/${session}/llm?turnSeq=${turnSeq}${scope}`);
const requests = (captured.requests as { step: number; model: string; promptEnvelope?: Envelope }[])
  .filter((request) => request.promptEnvelope)
  .sort((a, b) => a.step - b.step);
const first = requests[0];
if (!first?.promptEnvelope)
  throw new Error(
    `turn ${turnSeq} has no captured model request (capture may be off for this deployment, or the turn is too old)`,
  );

const trace: Trace = {
  version: 1,
  sessionId: values.session,
  turnSeq,
  model: first.model,
  system: systemText(first.promptEnvelope),
  tools: tools(first.promptEnvelope),
  items,
};
const out = values.out ?? join(tmpdir(), `trace-${values.session.slice(0, 8)}-turn${turnSeq}.json`);
writeFileSync(out, JSON.stringify(trace, null, 2));
console.log(
  `Saved ${out}: turn ${turnSeq}, model ${trace.model}, ${trace.tools.length} tools, ${items.length} conversation items.`,
);
