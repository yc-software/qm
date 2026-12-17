import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionedPeopleOf, wirePeople } from "../plugins/chassis/src/mention-wire.ts";

test("a turn's mentioned people are wired as id mentions where they stand alone", () => {
  const people = mentionedPeopleOf([
    { principalId: "carol@example.com", label: "Carol <Demo>" },
    { principalId: "cal@example.com", label: "Carol" },
  ]);
  assert.equal(
    wirePeople("@Carol <Demo> and (@Carol), x@Carol, @Carols", people!),
    "<@carol@example.com|Carol Demo> and (<@cal@example.com|Carol>), x@Carol, @Carols",
  );
  assert.deepEqual(mentionedPeopleOf(undefined), []);
  assert.equal(mentionedPeopleOf([{ principalId: "carol@example.com" }]), null);
  assert.equal(mentionedPeopleOf({ principalId: "carol@example.com", label: "Carol" }), null);
});
