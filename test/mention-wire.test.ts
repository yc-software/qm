import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionedPeopleOf, toSlackWire, wirePeople } from "../plugins/chassis/src/mention-wire.ts";

test("picked mentions become Slack wire tokens", () => {
  const wires = new Map([
    ["Alice Smith", "<@U1234567>"],
    ["here", "<!here>"],
  ]);
  assert.equal(
    toSlackWire("@Alice Smith and @here, see (@Alice Smith)", wires),
    "<@U1234567> and <!here>, see (<@U1234567>)",
  );
  assert.equal(toSlackWire("mail alice@here.com @Alice Smithers", wires), "mail alice@here.com @Alice Smithers");
});

test("a turn's mentioned people are wired as id mentions", () => {
  const people = mentionedPeopleOf([{ principalId: "carol@example.com", label: "Carol <Demo>" }]);
  assert.equal(
    wirePeople("hi @Carol <Demo>, x@Carol <Demo>", people!),
    "hi <@carol@example.com|Carol Demo>, x@Carol <Demo>",
  );
  assert.deepEqual(mentionedPeopleOf(undefined), []);
  assert.equal(mentionedPeopleOf([{ principalId: "carol@example.com" }]), null);
  assert.equal(mentionedPeopleOf({ principalId: "carol@example.com", label: "Carol" }), null);
});
