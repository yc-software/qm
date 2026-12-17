import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { createAgent, agentConfigOptions } from "../src/agent/agent-run.ts";
import { configRouteOptions, createModelRoutes } from "../src/model/model-route.ts";
import { loadConfig } from "../src/config.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { readBootTenant } from "../src/tenants/boot.ts";
import { withTenant } from "../src/tenants/context.ts";
import { createMemoryStrategy, DEFAULT_MEMORY_STRATEGY, type MemoryStrategyKind } from "../src/memory/strategy.ts";
import {
  DEFAULT_STRATEGY_FLOORS,
  JUDGE_PROMPT,
  MEMORY_AXES,
  parseBenchConversation,
  renderJudgeInput,
  replayConversation,
} from "../src/memory/bench.ts";
import {
  floorFailures,
  formatScoreTable,
  judge,
  readFixtures,
  summarizeVerdicts,
  verdictLine,
} from "../src/util/judge-bench.ts";

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY not set — the benchmark replays extraction and judges with a live model.");
  process.exit(1);
}

const KNOWN_KINDS: MemoryStrategyKind[] = ["per-turn", "agent-only"];
const requested = (process.env.MEMORY_BENCH_KINDS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const kinds: MemoryStrategyKind[] = requested.length ? (requested as MemoryStrategyKind[]) : KNOWN_KINDS;
for (const k of kinds) {
  if (!KNOWN_KINDS.includes(k)) {
    console.error(`unknown strategy kind '${k}' (known: ${KNOWN_KINDS.join(", ")})`);
    process.exit(1);
  }
}

const fixtureDir = fileURLToPath(new URL("../test/memory-bench/conversations/", import.meta.url));
const conversations = readFixtures(fixtureDir, parseBenchConversation);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const config = loadConfig();
const agent = createAgent({
  ...agentConfigOptions(config),
  routes: createModelRoutes(configRouteOptions(config)),
  tempDirPrefix: "membench",
});
if (!agent.oneShot) {
  console.error("agent has no oneShot — cannot judge");
  process.exit(1);
}
const oneShot = agent.oneShot.bind(agent);

const tenant = await readBootTenant(databaseUrl);
if (!tenant) throw new Error("the database has no single boot tenant to run the bench as");

const results = await withTenant(tenant, async () => {
  const out = [];
  for (const kind of kinds) {
    for (const conversation of conversations) {
      const memory = createPostgresMemoryService(databaseUrl);
      const { strategy } = createMemoryStrategy(kind, { agent, memory });
      const scopeId = `user:bench-${kind}-${conversation.id}-${Date.now()}`;
      if (!strategy.onTurnEnd) {
        console.log(`[${kind}] ${conversation.id}: no automatic capture — judging empty notebook`);
      }
      await replayConversation(strategy, scopeId, conversation);
      const notebook = await memory.read(scopeId);
      const verdict = await judge(oneShot, JUDGE_PROMPT, renderJudgeInput(conversation, notebook), MEMORY_AXES);
      out.push({ group: kind, conversationId: conversation.id, notebook, verdict });
      console.log(verdictLine(`[${kind}] ${conversation.id}`, verdict));
    }
  }
  return out;
});

const rows = summarizeVerdicts(results, MEMORY_AXES);
console.log(`\n${formatScoreTable(rows, MEMORY_AXES, "strategy")}\n`);

const outPath = process.env.MEMORY_BENCH_OUT;
if (outPath) {
  writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), rows, results }, null, 2));
  console.log(`report written to ${outPath}`);
}

const defaultRow = rows.find((r) => r.group === DEFAULT_MEMORY_STRATEGY);
if (defaultRow) {
  const failures = floorFailures(defaultRow.scores, DEFAULT_STRATEGY_FLOORS);
  if (failures.length) {
    console.error(
      `default strategy '${DEFAULT_MEMORY_STRATEGY}' is below its quality floors ` +
        `(${JSON.stringify(DEFAULT_STRATEGY_FLOORS)}): ${failures.join("; ")}`,
    );
    process.exit(2);
  }
}
