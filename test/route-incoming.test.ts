import { test } from "node:test";
import assert from "node:assert/strict";
import { liveTurnOf, routeIncoming, type Incoming, type LiveTurn } from "../src/wake/route-incoming.ts";
import type { Run } from "../src/runs/run-store.ts";

const person: Incoming = {
  origin: "human",
  person: true,
  text: "make it green",
  hasFiles: false,
  actorId: "U1",
  modelAccount: "company",
  routed: false,
};
const live: LiveTurn = {
  origin: "human",
  actorId: "U1",
  modelAccount: "company",
  handlesThisMessage: false,
};
const steer = { midTurn: "steer" } as const;

test("a message already routed once, or from automation or a direct caller, is always its own turn", () => {
  assert.deepEqual(routeIncoming({ ...person, routed: true }, live, steer), { kind: "turn", reason: "not-mid-turn" });
  for (const origin of ["automation", "direct"] as const)
    assert.deepEqual(routeIncoming({ ...person, origin }, live, steer), { kind: "turn", reason: "not-mid-turn" });
});

test("a different model account queues; a personal account steers only its owner's turn", () => {
  const personal = { ...live, modelAccount: "openai" };
  assert.equal(routeIncoming({ ...person, modelAccount: "openai" }, live, steer).kind, "turn");
  assert.equal(routeIncoming({ ...person, modelAccount: "openai" }, personal, steer).kind, "steer");
  assert.deepEqual(routeIncoming({ ...person, actorId: "U2", modelAccount: "openai" }, personal, steer), {
    kind: "turn",
    reason: "account",
  });
  assert.equal(routeIncoming({ ...person, actorId: "U2" }, live, steer).kind, "steer");
  const unrecorded = { request: { origin: { kind: "human" }, actor: { id: "U1" } }, dedupKey: null } as unknown as Run;
  assert.equal(routeIncoming(person, liveTurnOf(unrecorded), steer).kind, "steer");
});

test("the turn already handling this very message takes it past the origin gates and the Queue preference", () => {
  const worker = { ...live, origin: "automation" as const, handlesThisMessage: true };
  assert.deepEqual(routeIncoming(person, worker, { midTurn: "queue" }), { kind: "steer" });
  assert.deepEqual(routeIncoming(person, { ...worker, handlesThisMessage: false }, { midTurn: "queue" }), {
    kind: "turn",
    reason: "automation-live",
  });
});

test("an explicit Steer reaches a live automation turn; a message without that choice still runs as its own turn", () => {
  const automation = { ...live, origin: "automation" as const };
  assert.deepEqual(routeIncoming(person, automation, steer), { kind: "steer" });
  assert.deepEqual(routeIncoming(person, automation, {}), { kind: "turn", reason: "automation-live" });
  assert.deepEqual(routeIncoming(person, live, {}), { kind: "steer" });
});

test("an unprompted batch, or the turn already handling the message, still joins a bot's live turn", () => {
  const bot = { ...live, bot: true };
  assert.equal(routeIncoming({ ...person, origin: "ambient", person: false }, bot, {}).kind, "steer");
  assert.equal(routeIncoming(person, { ...bot, handlesThisMessage: true }, {}).kind, "steer");
});

test("a bare stop is an ordinary message, from the starter or anyone else", () => {
  assert.deepEqual(routeIncoming({ ...person, text: "stop" }, live, steer), { kind: "steer" });
  assert.deepEqual(routeIncoming({ ...person, origin: "ambient", actorId: "U2", text: "stop" }, live, steer), {
    kind: "steer",
  });
});

test("an empty message is dropped before any reason to run it as its own turn", () => {
  assert.deepEqual(routeIncoming({ ...person, text: " ", modelAccount: "openai" }, live, steer), {
    kind: "drop",
    reason: "empty",
  });
});
