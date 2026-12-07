import { test } from "node:test";
import assert from "node:assert/strict";
import { createPersonNames, personLabel, resolvePersonalScopes, UNKNOWN_PERSON } from "../src/identity/person-names.ts";
import type { UserRecord } from "../src/identity/user-store.ts";

const user = (principalId: string, extra: Partial<UserRecord> = {}): UserRecord => ({
  id: "00000000-0000-0000-0000-000000000000",
  principalId,
  aliases: [principalId],
  kind: "person",
  ...extra,
});

test("a person's label is their name, then an email, and never a raw sign-in id", () => {
  assert.equal(personLabel("oidc:issuer:ada", { displayName: " Ada Founder " }), "Ada Founder");
  assert.equal(personLabel("oidc:issuer:ada", { user: user("oidc:issuer:ada", { displayName: "Ada" }) }), "Ada");
  assert.equal(personLabel("Grace@Example.com"), "Grace@Example.com");
  assert.equal(
    personLabel("oidc:issuer:ada", {
      user: user("oidc:issuer:ada", { aliases: ["oidc:issuer:ada", "ada@example.com"] }),
    }),
    "ada@example.com",
  );
  assert.equal(personLabel("oidc:issuer:ada", { displayName: "oidc:issuer:ada" }), UNKNOWN_PERSON);
  assert.equal(personLabel("oidc:issuer:ada", { displayName: "oidc:other:x" }), UNKNOWN_PERSON);
  assert.equal(personLabel("9a4cc3d9-d316-43c8-a524-0282ec0aff08"), UNKNOWN_PERSON);
  assert.equal(
    personLabel("9a4cc3d9-d316-43c8-a524-0282ec0aff08", { displayName: "9a4cc3d9-d316-43c8-a524-0282ec0aff08" }),
    UNKNOWN_PERSON,
  );
  assert.equal(personLabel("U123"), "U123");
  assert.equal(personLabel("Organization"), "Organization");
  assert.equal(UNKNOWN_PERSON, "Unknown person");
});

test("labels prefer the directory, then the stored name, and survive a failing store", async () => {
  const names = createPersonNames({
    directory: {
      getMany: async (ids) =>
        new Map(ids.includes("U1") ? [["U1", { principalId: "U1", displayName: "Slack Sam" } as never]] : []),
    },
    users: {
      resolve: async (ids) =>
        new Map(ids.filter((id) => id === "oidc:issuer:ada").map((id) => [id, user(id, { displayName: "Ada" })])),
    },
  });
  assert.deepEqual(
    [...(await names.labels(["U1", "oidc:issuer:ada", "oidc:issuer:nobody", "U1"]))],
    [
      ["U1", "Slack Sam"],
      ["oidc:issuer:ada", "Ada"],
      ["oidc:issuer:nobody", UNKNOWN_PERSON],
    ],
  );
  assert.deepEqual([...(await names.storedNames(["oidc:issuer:ada", "U1"]))], [["oidc:issuer:ada", "Ada"]]);
  const uuid = "9a4cc3d9-d316-43c8-a524-0282ec0aff08";
  let getManyCalls = 0;
  const batched = createPersonNames({
    users: { resolve: async () => new Map([[uuid, user("ada@example.com", { aliases: ["ada@example.com", "U1"] })]]) },
    directory: {
      getMany: async (ids) => {
        getManyCalls++;
        return new Map(ids.includes("U1") ? [["U1", { principalId: "U1", displayName: "Ada Lovelace" } as never]] : []);
      },
    },
  });
  assert.deepEqual([...(await batched.labels([uuid]))], [[uuid, "Ada Lovelace"]]);
  assert.equal(getManyCalls, 1);
  assert.deepEqual(
    [...(await resolvePersonalScopes({}, ["personal:ada@acme.test", `personal:${uuid}`, "personal:U_UNLISTED"]))],
    [["personal:ada@acme.test", { name: "ada@acme.test" }]],
  );
  assert.equal(personLabel(uuid, { displayName: "Alex: Support" }), "Alex: Support");
  assert.equal(personLabel(uuid, { displayName: "Alex:Support" }), "Alex:Support");
  assert.equal(
    personLabel(uuid, { user: user("ada@example.com", { aliases: ["ada@example.com", "U1"], displayName: "U1" }) }),
    "ada@example.com",
  );
  assert.equal(personLabel(uuid, { displayName: "11111111-1111-4111-8111-111111111111" }), UNKNOWN_PERSON);
  const broken = createPersonNames({ users: { resolve: async () => Promise.reject(new Error("down")) } });
  assert.deepEqual([...(await broken.labels(["bo@example.com"]))], [["bo@example.com", "bo@example.com"]]);
});
