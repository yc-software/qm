#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";

const state = join(process.env.HOME, ".fake-agy");
const has = (name) => existsSync(join(state, name));
const [command] = process.argv.slice(2);

if (command === "--version") console.log("9.9.9");
else if (command === "login") process.exit(has("signed-in") ? 0 : 1);
else if (command === "usage") {
  const buckets = (bucket) => (has("no-quota") ? [] : [bucket]);
  const groups = [
    { name: "Gemini Models", buckets: buckets({ window: "5h", reset_time: "2027-01-01T05:00:00Z" }) },
    { name: "Claude and GPT models", buckets: buckets({ window: "weekly", remaining_fraction: 1 }) },
  ];
  console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }));
} else if (command === "models") console.log("Gemini Carbon\nGemini Neon");
else if (command === "acp") serve();
else process.exit(2);

function serve() {
  writeFileSync(join(state, "env.json"), JSON.stringify(Object.keys(process.env)));
  const current = { model: "gemini-neon", thought_level: "low", mode: "auto" };
  const tier = has("team-plan") ? "Gemini Team" : "Google AI Ultra";
  const _meta = { antigravity: { tier: { name: tier, id: "g1-ultra-tier" } } };
  const values = {
    model: [
      ["gemini-neon", "Gemini Neon"],
      ["gemini-carbon", "Gemini Carbon"],
    ],
    thought_level: [
      ["low", "Low"],
      ["high", "High"],
    ],
    mode: [
      ["default", "Default"],
      ["accept-edits", "Accept edits"],
      ["auto", "Auto"],
      ["plan", "Plan"],
    ],
  };
  const configOptions = () =>
    Object.entries(values).map(([id, options]) => ({
      id,
      name: id,
      type: "select",
      currentValue: current[id],
      options: options.map(([value, name]) => ({ value, name })),
    }));
  let cancelTurn = () => {};
  const authed = () => {
    if (!has("signed-in")) throw new acp.RequestError(-32000, "Authentication required");
  };
  acp
    .agent({ name: "fake-agy" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: has("protocol-2") ? 2 : 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: "Antigravity ACP Server", version: "9.9.9" },
    }))
    .onRequest(acp.methods.agent.session.new, () => {
      authed();
      return { sessionId: "ag-1", configOptions: configOptions(), _meta };
    })
    .onRequest(acp.methods.agent.session.resume, ({ params }) => {
      authed();
      if (params.sessionId !== "ag-1") throw new acp.RequestError(-32002, `Session not found: ${params.sessionId}`);
      appendFileSync(join(state, "resumed.log"), `${params.sessionId}\n`);
      return { configOptions: configOptions(), _meta };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
      current[params.configId] = params.value;
      return { configOptions: configOptions() };
    })
    .onRequest(acp.methods.agent.session.close, () => ({}))
    .onNotification(acp.methods.agent.session.cancel, () => cancelTurn())
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
      const text = params.prompt[0].text;
      appendFileSync(join(state, "prompts.log"), `${text}\n`);
      const update = (u) =>
        client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: u });
      const say = (t) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
      if (text === "crash" && (!has("crashed") || has("always-crash"))) {
        writeFileSync(join(state, "crashed"), "");
        process.exit(1);
      }
      if (text === "quota")
        throw new acp.RequestError(-32003, "Model quota exhausted", { resetsAt: "2027-01-01T05:00:00Z" });
      if (text === "wait") return new Promise((resolve) => (cancelTurn = () => resolve({ stopReason: "cancelled" })));
      if (text === "credits") {
        const choice = await client.request(acp.methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: "q1", title: "Quota reached" },
          options: [
            { optionId: "credits", name: "Use AI credits", kind: "allow_once" },
            { optionId: "wait", name: "Wait for quota", kind: "reject_once" },
          ],
        });
        await say(`chose=${choice.outcome.optionId}\n\n`);
        return { stopReason: "end_turn" };
      }
      if (text === "ask") {
        const answer = await client.request(acp.methods.client.elicitation.create, {
          sessionId: params.sessionId,
          mode: "form",
          message: "Which color?",
          requestedSchema: { type: "object", properties: { color: { type: "string", enum: ["red", "blue"] } } },
        });
        await say(`color=${answer.content?.color}\n\n`);
        return { stopReason: "end_turn" };
      }
      await say("Writing ");
      await say(`${text}\n\n`);
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "Write hello.txt",
        kind: "edit",
        status: "pending",
      });
      const decision = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "t1", title: "Write hello.txt", kind: "edit" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "no", name: "Deny", kind: "reject_once" },
        ],
      });
      const allowed = decision.outcome.outcome === "selected" && decision.outcome.optionId === "yes";
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: allowed ? "completed" : "failed",
        content: allowed ? [{ type: "diff", path: "hello.txt", oldText: null, newText: `${text}\n` }] : [],
      });
      await update({ sessionUpdate: "usage_update", used: 1200, size: 1000000 });
      return { stopReason: "end_turn" };
    })
    .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
}
