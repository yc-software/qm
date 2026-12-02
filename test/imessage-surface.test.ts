import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createApiServer } from "../src/api/server.ts";
import type { AddressInfo } from "node:net";
import type { IMessageConfig } from "../src/config.ts";
import { loadConfig } from "../src/config.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { settle } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";

const SECRET = "imessage-webhook-secret";
const PERSON = "+15551230000";
const STRANGER = "+15559990000";

async function fakeProvider() {
  const received: { path: string; headers: Record<string, unknown>; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received.push({ path: req.url ?? "", headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, received, close: () => new Promise((r) => server.close(r)) };
}

const providers = [
  {
    config: (url: string): IMessageConfig => ({
      provider: "bluebubbles",
      url,
      apiKey: "bb-pass",
      webhookSecret: SECRET,
    }),
    request: (from: string, text: string, secret = SECRET) => ({
      headers: {},
      url: new URL(`https://qm.test/v1/surfaces/imessage/events?token=${secret}`),
      body: {
        type: "new-message",
        data: {
          guid: `bb-${from}-${text}`,
          text,
          isFromMe: false,
          handle: { address: from, service: "iMessage" },
          chats: [{ guid: `iMessage;-;${from}`, style: 45 }],
          dateCreated: 1764640000000,
        },
      },
    }),
    reply: { path: "/api/v1/message/text?password=bb-pass", to: { chatGuid: `iMessage;-;${PERSON}` }, text: "message" },
  },
  {
    config: (url: string): IMessageConfig => ({
      provider: "sendblue",
      url,
      apiKey: "sb-id",
      apiSecret: "sb-key",
      webhookSecret: SECRET,
    }),
    request: (from: string, text: string, secret = SECRET) => ({
      headers: { "sb-signing-secret": secret },
      url: new URL("https://qm.test/v1/surfaces/imessage/events"),
      body: {
        accountEmail: "ops@example.test",
        content: text,
        is_outbound: false,
        status: "RECEIVED",
        message_handle: `sb-${from}-${text}`,
        from_number: from,
        number: from,
        to_number: "+15550001111",
        sendblue_number: "+15550001111",
        group_id: "",
        service: "iMessage",
      },
    }),
    reply: {
      path: "/api/send-message",
      to: { number: PERSON, from_number: "+15550001111", "sb-api-key-id": "sb-id", "sb-api-secret-key": "sb-key" },
      text: "content",
    },
  },
  {
    config: (url: string): IMessageConfig => ({
      provider: "loopmessage",
      url,
      apiKey: "lm-key",
      webhookSecret: SECRET,
    }),
    request: (from: string, text: string, secret = SECRET) => ({
      headers: { authorization: secret },
      url: new URL("https://qm.test/v1/surfaces/imessage/events"),
      body: {
        event: "message_inbound",
        contact: from,
        text,
        message_type: "text",
        message_id: `lm-${from}-${text}`,
        webhook_id: `wh-${from}-${text}`,
        api_version: "1.0",
      },
    }),
    reply: { path: "/api/v1/message/send/", to: { contact: PERSON, authorization: "lm-key" }, text: "text" },
  },
];

for (const p of providers) {
  const name = p.config("x").provider;
  test(`${name}: a linked number's text starts a turn whose reply is sent back once, and anything else is turned away`, async (t) => {
    const fake = await fakeProvider();
    const built = buildApp(testConfig({ imessage: p.config(fake.url) }));
    built.runtime.start();
    try {
      await built.principalLinks.link({
        principalId: `imessage:${PERSON}`,
        canonicalId: "ada@example.com",
        evidence: "test: verified number",
        linkedBy: "ada@example.com",
      });
      const api = createApiServer(built.app, { ...testCore(built), signingSecret: "s".repeat(32) });
      await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
      t.after(() => new Promise((r) => api.close(r)));
      const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
      const deliver = async (r: ReturnType<typeof p.request>) => {
        const res = await fetch(`${base}${r.url.pathname}${r.url.search}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...r.headers },
          body: JSON.stringify(r.body),
        });
        return { status: res.status, body: await res.json() };
      };
      assert.equal((await deliver(p.request(PERSON, "hello", "wrong"))).status, 401);
      assert.deepEqual((await deliver(p.request(STRANGER, "hello"))).body, { ok: true, ignored: "unlinked_sender" });
      assert.deepEqual((await deliver(p.request(PERSON, "hello"))).body, { ok: true });
      assert.deepEqual((await deliver(p.request(PERSON, "hello"))).body, { ok: true });
      await settle(async () => fake.received.length > 0);
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(fake.received.length, 1);
      const sent = fake.received[0]!;
      const fields: Record<string, unknown> = { ...sent.headers, ...sent.body };
      assert.equal(sent.path, p.reply.path);
      for (const [k, v] of Object.entries(p.reply.to)) assert.equal(fields[k], v);
      assert.ok(String(sent.body[p.reply.text]).startsWith("You said: hello"));
    } finally {
      await built.runtime.stop();
      await fake.close();
    }
  });
}

test("iMessage config names one provider and requires what that provider needs", () => {
  const env = { IMESSAGE_API_KEY: "k", IMESSAGE_WEBHOOK_SECRET: "s" };
  assert.equal(loadConfig({}).imessage, undefined);
  assert.throws(() => loadConfig(env), /IMESSAGE_API_KEY is set without IMESSAGE_PROVIDER/);
  assert.throws(() => loadConfig({ ...env, IMESSAGE_PROVIDER: "whatsapp" }), /IMESSAGE_PROVIDER/);
  assert.throws(() => loadConfig({ ...env, IMESSAGE_PROVIDER: "bluebubbles" }), /IMESSAGE_API_URL is required/);
  assert.throws(() => loadConfig({ ...env, IMESSAGE_PROVIDER: "sendblue" }), /IMESSAGE_API_SECRET is required/);
  assert.deepEqual(loadConfig({ ...env, IMESSAGE_PROVIDER: "loopmessage" }).imessage, {
    provider: "loopmessage",
    apiKey: "k",
    webhookSecret: "s",
  });
});
