import { test } from "node:test";
import assert from "node:assert/strict";
import { openaiFederatedCredential } from "../src/voice/openai-credential.ts";

function federation(responses: Array<() => Response>) {
  const minted: Array<[string, number]> = [];
  const exchanged: unknown[] = [];
  const credential = openaiFederatedCredential(
    { identityProviderId: "idp_test", serviceAccountId: "user-test" },
    {
      identityToken: async (audience, seconds) => {
        minted.push([audience, seconds]);
        return `aws-token-${minted.length}`;
      },
      fetch: async (url, init) => {
        exchanged.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return responses.shift()!();
      },
    },
  );
  return { credential, minted, exchanged };
}

const token = (name: string) => () =>
  Response.json({ access_token: name, issued_token_type: "x", token_type: "Bearer", expires_in: 1800 });
const signal = new AbortController().signal;

test("exchanges one AWS identity token for an OpenAI token and reuses it", async () => {
  const { credential, minted, exchanged } = federation([token("first")]);
  assert.deepEqual(await Promise.all([credential(signal), credential(signal)]), ["first", "first"]);
  assert.equal(await credential(signal), "first");
  assert.deepEqual(minted, [["https://api.openai.com/v1", 1800]]);
  assert.deepEqual(exchanged, [
    {
      url: "https://auth.openai.com/oauth/token",
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: "aws-token-1",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        identity_provider_id: "idp_test",
        service_account_id: "user-test",
      },
    },
  ]);
});

test("a refused exchange fails the request and is retried on the next one", async () => {
  const { credential } = federation([
    () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    token("recovered"),
  ]);
  await assert.rejects(credential(signal), /400 .*invalid_grant/);
  assert.equal(await credential(signal), "recovered");
});
