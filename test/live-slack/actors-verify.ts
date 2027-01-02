import { actorTokens, SlackClient } from "./slack.ts";

const all = actorTokens();
if (!all.size) {
  console.error('no actor tokens set (LIVE_E2E_ACTOR_TOKENS=\'{"alice":"xoxp-…"}\')');
  process.exit(1);
}
let ok = 0;
for (const [name, token] of all) {
  try {
    const a = await new SlackClient(token).authTest();
    console.log(`  ✅ ${name}: @${a.user} (${a.userId}) in ${a.teamId}`);
    ok++;
  } catch (err) {
    console.error(`  ❌ ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(`\n${ok}/${all.size} actor tokens valid`);
process.exitCode = ok === all.size ? 0 : 1;
