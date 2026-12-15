import { test } from "node:test";
import assert from "node:assert/strict";
import {
  answersPersonInChat,
  desktopClientForTurn,
  desktopInstallationForTurn,
  introducesUser,
  mayDriveDesktop,
  personSpokeTurn,
  runStarter,
  sessionTurnOrigin,
} from "../src/core/turn-origin.ts";

test("desktop execution requires a human web turn with a live desktop binding", () => {
  const human = { origin: { kind: "human" as const }, surface: "web", desktopClientId: "desktop-turn" };
  assert.equal(desktopClientForTurn(human), "desktop-turn");
  for (const kind of ["direct", "ambient", "automation"] as const)
    assert.equal(desktopClientForTurn({ ...human, origin: { kind } }), undefined);
  for (const patch of [
    { desktopClientId: undefined },
    { surface: "slack" },
    { proactiveOpener: true },
    { spawned: true },
    { botActor: true },
    { origin: undefined },
    { attempt: 2 },
  ])
    assert.equal(desktopClientForTurn({ ...human, ...patch }), undefined);
});

test("a turn keeps the Mac it was typed on across attempts, and a spawned turn carries none", () => {
  const retried = { origin: { kind: "human" as const }, desktopInstallationId: "mac", attempt: 2 };
  assert.equal(desktopInstallationForTurn(retried), "mac");
  assert.equal(desktopInstallationForTurn({ ...retried, spawned: true }), undefined);
});

test("only a person's own message introduces them to the roster", () => {
  assert.equal(introducesUser({ kind: "direct" }, {}), true);
  assert.equal(introducesUser({ kind: "human" }, {}), true);
  assert.equal(introducesUser({ kind: "automation" }, {}), false);
  assert.equal(introducesUser({ kind: "ambient", live: true }, {}), true, "a live reply in a thread QM follows counts");
  assert.equal(introducesUser({ kind: "ambient" }, {}), false);
  assert.equal(introducesUser({ kind: "direct" }, { sessionSenderId: "s1" }), false);
  assert.equal(
    introducesUser({ kind: "direct" }, { surfaceOrigin: { audience: "external" } as never }),
    false,
    "someone from another Slack workspace is not one of ours",
  );
});

test("only messages a person sent may drive their desktop, from any client", () => {
  assert.equal(mayDriveDesktop({ origin: { kind: "human" } }), true);
  for (const kind of ["direct", "ambient", "automation"] as const)
    assert.equal(mayDriveDesktop({ origin: { kind } }), false);
  for (const patch of [{ botActor: true }, { proactiveOpener: true }, { surfaceOrigin: { audience: "external" } }])
    assert.equal(mayDriveDesktop({ origin: { kind: "human" }, ...patch } as never), false);
});

test("a session message from a fire does not carry the fire marker", () => {
  assert.deepEqual(sessionTurnOrigin({ kind: "automation", fire: true }, "hi"), {
    kind: "automation",
    screenData: "hi",
  });
});

test("a session message does not carry the id of the message its sender was answering", () => {
  for (const kind of ["human", "ambient", "direct"] as const)
    assert.deepEqual(sessionTurnOrigin({ kind, id: "first" }, "hi"), { kind });
});

test("a run says whether a person, its parent session or another session started it", () => {
  assert.equal(runStarter({ origin: { kind: "human" } }, false), "person");
  assert.equal(
    runStarter({ origin: { kind: "human" }, sessionSenderId: "parent", delegatingRunId: "r1" }, true),
    "subagent",
  );
  assert.equal(
    runStarter({ origin: { kind: "human" }, sessionSenderId: "child", delegatingRunId: "r0" }, false),
    "wake",
  );
  assert.equal(runStarter({ origin: { kind: "automation" } }, false), undefined);
});

test("a turn names its sender only when a person spoke it themselves", () => {
  assert.equal(personSpokeTurn({ origin: { kind: "human" } }, "dm"), true);
  assert.equal(personSpokeTurn({ origin: { kind: "human" } }, "group"), true);
  assert.equal(
    personSpokeTurn({ origin: { kind: "ambient", live: true } }, "channel"),
    true,
    "a live reply QM follows",
  );
  assert.equal(personSpokeTurn({ origin: { kind: "ambient", live: true } }, "dm"), false);
  assert.equal(personSpokeTurn({ origin: { kind: "ambient" } }, "channel"), false);
  for (const kind of ["direct", "automation"] as const)
    assert.equal(personSpokeTurn({ origin: { kind } }, "group"), false);
  assert.equal(personSpokeTurn({ origin: { kind: "human" }, sessionSenderId: "s1" }, "group"), false);
  assert.equal(personSpokeTurn({ origin: { kind: "human" }, delegatingRunId: "r1" }, "group"), false);
});

test("only a person's own web or Slack message can answer a merge question", () => {
  const reply = { origin: { kind: "human" as const }, surface: "slack" };
  assert.equal(answersPersonInChat(reply, "dm"), true);
  assert.equal(answersPersonInChat({ ...reply, origin: { kind: "ambient", live: true } }, "channel"), true);
  for (const patch of [
    { origin: { kind: "automation" as const } },
    { surface: "teams" },
    { botActor: true },
    { approval: { id: "a", decision: "approve" } },
    { proactiveOpener: true },
    { envelopeWrapped: true },
    { delegatingRunId: "r1" },
  ])
    assert.equal(answersPersonInChat({ ...reply, ...patch } as never, "dm"), false, JSON.stringify(patch));
});
