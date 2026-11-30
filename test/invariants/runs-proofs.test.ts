import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createPostgresRunStore } from "../../src/runs/postgres-run-store.ts";
import type { OrchestratorInput } from "../../src/core/orchestrator.ts";
import type { Principal } from "../../src/types.ts";
import type { Run, RunStore } from "../../src/runs/run-store.ts";
import { testDatabaseUrl } from "../support/test-database.ts";
import { ownerUrl, TEST_TENANT } from "../support/test-tenant.ts";

const actor: Principal = { id: "internal:U1", type: "internal" };
const turn = (threadRef: string): OrchestratorInput => ({
  actor,
  conversation: { kind: "dm", threadRef, audience: [actor] },
  origin: { kind: "direct" },
  text: "x",
});

interface ModelRun {
  key: number;
  prio: 0 | 1 | 2;
  parkedStop: boolean;
}

const isParked = (r: ModelRun) => r.prio > 0 && r.parkedStop;
function turnOrder(r: ModelRun, all: readonly ModelRun[]): number {
  if (r.prio !== 0) return 1;
  return all.some((a) => a.prio > 0 && !isParked(a) && a.key < r.key) ? 1 : 0;
}
function before(s: ModelRun, c: ModelRun, all: readonly ModelRun[]): boolean {
  if (!isParked(s) && !isParked(c)) return s.key < c.key;
  const ts = turnOrder(s, all);
  const tc = turnOrder(c, all);
  return ts !== tc ? ts < tc : s.key < c.key;
}
function modelHeads(all: readonly ModelRun[]): ModelRun[] {
  return all.filter((c) => !all.some((s) => before(s, c, all)));
}

const KINDS: Array<Omit<ModelRun, "key">> = [
  { prio: 0, parkedStop: false },
  { prio: 0, parkedStop: true },
  { prio: 1, parkedStop: false },
  { prio: 1, parkedStop: true },
  { prio: 2, parkedStop: false },
  { prio: 2, parkedStop: true },
];

function* configs(n: number): Generator<ModelRun[]> {
  const idx = Array.from({ length: n }, () => 0);
  for (;;) {
    yield idx.map((k, i) => ({ key: i, ...KINDS[k]! }));
    let i = 0;
    while (i < n && ++idx[i]! === KINDS.length) idx[i++] = 0;
    if (i === n) return;
  }
}

test("RUNS-1 (model): every session configuration of up to 6 pending runs has exactly one claimable head", () => {
  let checked = 0;
  for (let n = 1; n <= 6; n++) {
    for (const cfg of configs(n)) {
      const heads = modelHeads(cfg);
      assert.equal(heads.length, 1, `config ${JSON.stringify(cfg)} has ${heads.length} heads`);
      checked++;
    }
  }
  assert.equal(checked, 6 + 36 + 216 + 1296 + 7776 + 46656);
});

test("RUNS-1/2 (Postgres): for all 3-run configurations, claim_runs and claimById pick exactly the model's head", async () => {
  const url = testDatabaseUrl();
  const store = createPostgresRunStore(url);
  const db = new pg.Client({ connectionString: ownerUrl(url).toString() });
  await db.connect();
  try {
    await store.runs.enqueue({ sessionId: "warmup", request: turn("warmup") });
    await db.query("DELETE FROM runs");
    const base = Date.now() - 60_000;
    let n = 0;
    for (const cfg of configs(3)) {
      const session = `s-${n++}`;
      const ids = cfg.map(() => randomUUID());
      for (const [i, r] of cfg.entries()) {
        await db.query(
          `INSERT INTO runs(tenant_id, id, session_id, status, request, attempts, max_attempts, created_at, claim_priority, last_stop, retry_after, seq)
           VALUES ($1,$2,$3,'pending',$4,0,3,$5,$6,$7,0,nextval('runs_seq_seq'))`,
          [
            TEST_TENANT,
            ids[i],
            session,
            JSON.stringify(turn(session)),
            base + r.key,
            r.prio,
            r.parkedStop ? JSON.stringify({ kind: "parked" }) : null,
          ],
        );
      }
      const head = ids[cfg.indexOf(modelHeads(cfg)[0]!)]!;
      for (const id of ids) {
        if (id === head) continue;
        assert.equal(
          await store.runs.claimById(id, "probe", 60_000),
          null,
          `non-head claimable in ${JSON.stringify(cfg)}`,
        );
      }
      const claimed = (await store.runs.claim("w", 60_000, 10)).filter((r: Run) => r.sessionId === session);
      assert.deepEqual(
        claimed.map((r) => r.id),
        [head],
        `claim_runs head mismatch for ${JSON.stringify(cfg)}`,
      );
      await db.query("DELETE FROM runs WHERE session_id = $1", [session]);
    }
  } finally {
    await db.end();
    await store.close();
  }
});

const CHECK_TRIGGER = `
CREATE OR REPLACE FUNCTION qm_test_runs_invariants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.lease_token IS NOT NULL) <> (NEW.status = 'running') THEN
    RAISE EXCEPTION 'INVARIANT lease_token/status mismatch: run % status % token %', NEW.id, NEW.status, NEW.lease_token;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('done','failed') AND NEW.status <> OLD.status THEN
      RAISE EXCEPTION 'INVARIANT terminal run % resurrected % -> %', NEW.id, OLD.status, NEW.status;
    END IF;
    IF NEW.attempts < OLD.attempts THEN
      RAISE EXCEPTION 'INVARIANT attempts decreased on run %', NEW.id;
    END IF;
    IF OLD.status <> 'running' AND NEW.status IN ('done','failed') THEN
      RAISE EXCEPTION 'INVARIANT run % finished without being running (% -> %)', NEW.id, OLD.status, NEW.status;
    END IF;
    IF NEW.status IN ('done','failed') AND OLD.status = 'running' THEN
      INSERT INTO qm_test_terminal_log(run_id) VALUES (NEW.id);
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TABLE IF NOT EXISTS qm_test_terminal_log(run_id text NOT NULL);
DROP TRIGGER IF EXISTS qm_test_runs_invariants ON runs;
CREATE TRIGGER qm_test_runs_invariants BEFORE INSERT OR UPDATE ON runs FOR EACH ROW EXECUTE FUNCTION qm_test_runs_invariants();
`;

test("RUNS-3 (Postgres fuzz): workers, zombies and a reaper racing never violate run lifecycle invariants", async () => {
  const url = testDatabaseUrl();
  const setup = createPostgresRunStore(url);
  await setup.runs.enqueue({ sessionId: "warmup", request: turn("warmup") });
  const db = new pg.Client({ connectionString: ownerUrl(url).toString() });
  await db.connect();
  await db.query(CHECK_TRIGGER);
  await db.query("GRANT ALL ON qm_test_terminal_log TO PUBLIC");
  const probe = (await setup.runs.claim("probe", 60_000))[0]!;
  await setup.runs.complete(probe.id, probe.leaseToken!, { status: "ok", sessionId: probe.sessionId });
  await assert.rejects(db.query("UPDATE runs SET status='pending' WHERE id=$1", [probe.id]), /INVARIANT terminal/);
  await db.query("DELETE FROM qm_test_terminal_log");

  const violations: string[] = [];
  const note = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("INVARIANT")) violations.push(msg);
  };
  const stores = Array.from({ length: 6 }, () => createPostgresRunStore(url));
  const stale: Array<{ id: string; token: string }> = [];
  const deadline = Date.now() + 6_000;
  const sessions = ["fa", "fb", "fc", "fd"];
  const rnd = (n: number) => Math.floor(Math.random() * n);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function enqueuer(runs: RunStore) {
    while (Date.now() < deadline) {
      const s = sessions[rnd(sessions.length)]!;
      await runs.enqueue({ sessionId: s, request: turn(s), maxAttempts: 2 }).catch(note);
      await sleep(rnd(15));
    }
  }
  async function worker(runs: RunStore, name: string) {
    while (Date.now() < deadline) {
      const batch = await runs.claim(name, 20 + rnd(40), 1 + rnd(3)).catch((e) => (note(e), [] as Run[]));
      await Promise.all(
        batch.map(async (run) => {
          const token = run.leaseToken!;
          stale.push({ id: run.id, token });
          await sleep(rnd(40));
          const action = rnd(6);
          try {
            if (action === 0) await runs.complete(run.id, token, { status: "ok", sessionId: run.sessionId });
            else if (action === 1) await runs.fail(run.id, token, "boom", { retry: true });
            else if (action === 2) await runs.fail(run.id, token, "fatal", { retry: false });
            else if (action === 3) await runs.releaseLease(run.id, token);
            else if (action === 4) {
              await runs.heartbeat(run.id, token, 30);
              await sleep(rnd(30));
              await runs.complete(run.id, token, { status: "ok", sessionId: run.sessionId });
            }
          } catch (e) {
            note(e);
          }
        }),
      );
      if (!batch.length) await sleep(5);
    }
  }
  async function zombie(runs: RunStore) {
    while (Date.now() < deadline) {
      const z = stale[rnd(Math.max(1, stale.length))];
      if (z) {
        const op = rnd(4);
        try {
          if (op === 0) await runs.complete(z.id, z.token, { status: "ok", sessionId: "z" });
          else if (op === 1) await runs.fail(z.id, z.token, "zombie", { retry: rnd(2) === 0 });
          else if (op === 2) await runs.releaseLease(z.id, z.token);
          else await runs.heartbeat(z.id, z.token, 50);
        } catch (e) {
          note(e);
        }
      }
      await sleep(rnd(10));
    }
  }
  async function reaper(runs: RunStore) {
    while (Date.now() < deadline) {
      await runs.reapExpired({ maxAgeMs: rnd(2) ? 200 : undefined }).catch(note);
      await sleep(rnd(20));
    }
  }
  async function withdrawer(runs: RunStore) {
    while (Date.now() < deadline) {
      const z = stale[rnd(Math.max(1, stale.length))];
      if (z && rnd(10) === 0) await runs.withdraw(z.id).catch(note);
      await sleep(20);
    }
  }

  try {
    await Promise.all([
      enqueuer(stores[0]!.runs),
      worker(stores[1]!.runs, "w1"),
      worker(stores[2]!.runs, "w2"),
      worker(stores[3]!.runs, "w3"),
      zombie(stores[4]!.runs),
      reaper(stores[5]!.runs),
      reaper(stores[0]!.runs),
      withdrawer(stores[4]!.runs),
    ]);
    assert.deepEqual(violations, []);
    const dupes = await db.query(
      "SELECT run_id, count(*)::int AS n FROM qm_test_terminal_log GROUP BY run_id HAVING count(*) > 1",
    );
    assert.deepEqual(dupes.rows, [], "every run reached a terminal state exactly once");
    const finished = await db.query("SELECT count(*)::int AS n FROM qm_test_terminal_log");
    assert.ok(finished.rows[0].n > 20, `the fuzz exercised enough terminal transitions (${finished.rows[0].n})`);
  } finally {
    await db.end();
    await Promise.all([setup.close(), ...stores.map((s) => s.close())]);
  }
});
