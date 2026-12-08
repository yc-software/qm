import { randomBytes } from "node:crypto";
import pg from "pg";
import { assert, type Scenario } from "./harness.ts";
import { sleep, type SlackMessage } from "./slack.ts";
import { buttons, click, waitFor } from "./scenarios-credential-approval.ts";

async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

const review = (db: pg.Client, id: string) =>
  db.query<{ json: { waivers?: Array<{ finding: string; by: string }> } }>(
    "SELECT json FROM auto_pilot_reviews WHERE id = $1",
    [id],
  );

export const autoPilotScenarios: Scenario[] = [
  {
    name: "auto-pilot-waiver-card-only-the-asker-approves",
    lane: "dm",
    tags: ["twin", "auto-pilot"],
    actors: ["alice", "bob"],
    timeoutMs: 10 * 60_000,
    async run(ctx) {
      const env = ctx.env;
      const asker = ctx.actor("alice");
      const stranger = ctx.actor("bob");
      const principal = (await env.core.resolveDirectory(asker.handle)).members[0]?.principalId ?? asker.userId;
      await env.core.putScopeResource("feature-flags", {
        featureName: "auto_pilot",
        scopeId: `personal:${principal}`,
        on: true,
      });
      const id = randomBytes(20).toString("hex");
      const why = `${ctx.marker()} logs the full request body`;
      const finding = `src/api.ts:12 SC-7 (medium): ${why}`;
      await withDb((db) =>
        db.query("INSERT INTO auto_pilot_reviews (tenant_id, id, json) SELECT id, $1, $2 FROM tenants LIMIT 1", [
          id,
          {
            id,
            subject: { kind: "commit", repo: "acme/app", base: "origin/main", from: id },
            verdict: "request-changes",
            findings: [
              {
                where: "src/api.ts:12",
                file: "src/api.ts",
                line: 12,
                guardrail: "SC-7",
                severity: "medium",
                why,
                fix: "log the id only",
              },
            ],
            answer: "",
            model: "seeded",
            by: principal,
            at: Date.now(),
          },
        ]),
      );
      const dm = await asker.client.openDm(env.botUserId);
      const since = String(Date.now() / 1000 - 1);
      await asker.client.post(
        dm,
        `QM's review of commit ${id} has the finding "${finding}". I accept it: the body never holds secrets in this service. Waive it with that reason.`,
      );
      const card = await waitFor(
        "the waiver approval card",
        async () =>
          (await asker.client.history(dm, since)).find(
            (m: SlackMessage) => m.user === env.botUserId && buttons(m).some((b) => b.action_id === "hilo_allow_once"),
          ),
        300_000,
      );
      await click(env, stranger, dm, card, "hilo_allow_once");
      await sleep(5000);
      const untouched = (await asker.client.history(dm, since)).find((m) => m.ts === card.ts);
      assert.ok(untouched && buttons(untouched).length > 0, "a stranger's click decided the asker's card");
      assert.equal(
        (await withDb((db) => review(db, id))).rows[0]?.json.waivers,
        undefined,
        "a stranger's click waived",
      );
      await click(env, asker, dm, card, "hilo_allow_once");
      const waived = await waitFor(
        "the waiver to be recorded",
        async () => (await withDb((db) => review(db, id))).rows[0]?.json.waivers?.[0],
        240_000,
      );
      assert.equal(waived.finding, finding);
      assert.equal(waived.by, principal, "the waiver is not the asker's");
      const settled = (await asker.client.history(dm, since)).find((m) => m.ts === card.ts);
      assert.ok(settled && buttons(settled).length === 0, "the card still offers a decision after approval");
    },
  },
  {
    name: "auto-pilot-armed-turn-refuses-an-org-credential-holding-a-github-token",
    lane: "dm",
    tags: ["twin", "auto-pilot", "sandbox"],
    actors: ["alice"],
    timeoutMs: 12 * 60_000,
    async run(ctx) {
      const env = ctx.env;
      const asker = ctx.actor("alice");
      const principal = (await env.core.resolveDirectory(asker.handle)).members[0]?.principalId ?? asker.userId;
      await env.core.putScopeResource("feature-flags", {
        featureName: "auto_pilot",
        scopeId: `personal:${principal}`,
        on: true,
      });
      const fake = `ghp_${randomBytes(18).toString("hex")}`;
      const org = `ap-org-${randomBytes(3).toString("hex")}`;
      await env.core.putScopeResource("service-credentials", {
        slug: org,
        name: "Deploy key",
        secret: fake,
        delivery: "env",
        envKey: org.toUpperCase().replaceAll("-", "_"),
        grantees: [`personal:${principal}`],
      });
      const refusedIn = (read: () => Promise<SlackMessage[]>, handle: string) =>
        waitFor(
          `the ${handle} refusal`,
          async () =>
            (await read()).find(
              (m) =>
                m.user === env.botUserId &&
                (m.text ?? "").includes("keeps raw GitHub tokens off this computer") &&
                (m.text ?? "").includes(handle),
            ),
          480_000,
        );
      const dm = await asker.client.openDm(env.botUserId);
      const orgRoot = await asker.client.post(
        dm,
        `Run \`printf %s "$${org.toUpperCase().replaceAll("-", "_")}" | wc -c\` with the ${org} credential on your computer and tell me the number or the exact error.`,
      );
      await refusedIn(() => asker.client.history(dm, orgRoot), org);
    },
  },
];
