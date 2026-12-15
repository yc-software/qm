import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http2";
import { test } from "node:test";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { discordGatewayClient } from "../src/surfaces/discord/gateway.ts";
import { verifyDiscordInstallation } from "../src/surfaces/discord/rest.ts";

const guildId = "1580720845825773700";
const bot = { id: "1580720916135153600", username: "QM QA", bot: true };
const guild = { id: guildId, name: "QA" };
const message = { id: "1580720916135153601" };

test("Discord setup, gateway and file posts survive real HTTP/2 response headers", async () => {
  let guildStatus = 200;
  let sawFile = false;
  const server = createServer();
  server.on("stream", (stream, headers) => {
    const json = (status: number, data: unknown) => {
      stream.respond({ ":status": status, "content-type": "application/json" });
      stream.end(JSON.stringify(data));
    };
    if (headers[":path"] === "/api/v10/gateway") return json(200, { url: "wss://gateway.discord.gg" });
    if (headers.authorization !== "Bot qa-fixture-token") return json(401, { message: "401: Unauthorized", code: 0 });
    if (headers[":path"] === "/api/v10/users/@me") return json(200, bot);
    if (headers[":path"] === `/api/v10/guilds/${guildId}`)
      return guildStatus === 200
        ? json(200, guild)
        : json(guildStatus, { message: "Discord fixture error", code: 50001 });
    if (headers[":method"] !== "POST" || headers[":path"] !== `/api/v10/channels/${guildId}/messages`)
      return json(404, { message: "Unknown route", code: 0 });
    stream.setEncoding("utf8");
    let body = "";
    stream.on("data", (chunk: string) => (body += chunk));
    stream.on("end", () => {
      sawFile = String(headers["content-type"]).startsWith("multipart/form-data;") && body.includes("QA file sample");
      json(200, message);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const agentOptions = { allowH2: true, useH2c: true };
  const agent = new Agent(agentOptions);
  const previousDispatcher = getGlobalDispatcher();
  setGlobalDispatcher(agent);
  const rest = { api: `http://127.0.0.1:${address.port}/api`, timeout: 3_000, retries: 0 };
  const client = discordGatewayClient({ rest });
  try {
    assert.deepEqual(await verifyDiscordInstallation("qa-fixture-token", guildId, rest), { bot, guild });
    assert.deepEqual(await client.rest.get("/gateway", { auth: false }), { url: "wss://gateway.discord.gg" });
    client.rest.setToken("qa-fixture-token");
    assert.deepEqual(
      await client.rest.post(`/channels/${guildId}/messages`, {
        body: { content: "file test" },
        files: [{ name: "qa.txt", data: Buffer.from("QA file sample") }],
      }),
      message,
    );
    assert.equal(sawFile, true);
    await assert.rejects(
      verifyDiscordInstallation("qa-invalid-token", guildId, rest),
      /Discord rejected the bot token/,
    );
    guildStatus = 403;
    await assert.rejects(
      verifyDiscordInstallation("qa-fixture-token", guildId, rest),
      /valid, but that bot cannot access/,
    );
    guildStatus = 503;
    await assert.rejects(
      verifyDiscordInstallation("qa-fixture-token", guildId, rest),
      /could not verify the bot with Discord/,
    );
  } finally {
    await client.destroy();
    setGlobalDispatcher(previousDispatcher);
    await agent.destroy();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
