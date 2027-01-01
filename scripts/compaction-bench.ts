import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createAgent, agentConfigOptions } from "../src/agent/agent-run.ts";
import { configRouteOptions, createModelRoutes } from "../src/model/model-route.ts";
import { loadConfig } from "../src/config.ts";
import { withTenant } from "../src/tenants/context.ts";
import {
  COMPACTION_AXES,
  COMPACTION_FLOORS,
  JUDGE_PROMPT,
  parseCompactionCase,
  renderJudgeInput,
} from "../src/agent/compaction-bench.ts";
import {
  floorFailures,
  formatScoreTable,
  judge,
  readFixtures,
  summarizeVerdicts,
  verdictLine,
} from "../src/util/judge-bench.ts";

const config = loadConfig();
const routes = createModelRoutes(configRouteOptions(config));
const agent = createAgent({ ...agentConfigOptions(config), routes, tempDirPrefix: "compactbench" });
const compact = agent.compactHistory?.bind(agent);
const ask = agent.oneShot?.bind(agent);
if (!compact || !ask) throw new Error("agent cannot compact history or judge");

const model = routes.baseModelId();
const cases = readFixtures(
  fileURLToPath(new URL("../test/compaction-bench/cases/", import.meta.url)),
  parseCompactionCase,
);

const results = await withTenant(randomUUID(), async () => {
  const out = [];
  for (const c of cases) {
    const session = { id: c.id, type: "dm" as const, scopeId: "user:bench", threadRef: c.id, createdAt: 0 };
    const summary = await compact({ session, history: c.history, recordModelCall: () => {} });
    const verdict = await judge(ask, JUDGE_PROMPT, renderJudgeInput(c, summary), COMPACTION_AXES);
    out.push({ group: model, id: c.id, summary, verdict });
    console.log(verdictLine(c.id, verdict));
  }
  return out;
});

console.log(`\n${formatScoreTable(summarizeVerdicts(results, COMPACTION_AXES), COMPACTION_AXES, "model")}\n`);

let failed = false;
for (const r of results) {
  const failures = floorFailures(r.verdict.scores, COMPACTION_FLOORS);
  if (!failures.length) continue;
  failed = true;
  console.error(`--- ${r.id} is below the floors: ${failures.join("; ")} ---\n${r.summary}\n`);
}
if (failed) process.exit(2);
