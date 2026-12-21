import { createServer } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";

const PORT = Number(process.env.STUB_PORT || 8951);
const LOG = process.env.STUB_LOG || "/tmp/stub-model.log";
const REPLY =
  "Fun fact: Canberra was designed by Walter Burley Griffin and Marion Mahony Griffin after an international competition.";
const log = (...a) => appendFileSync(LOG, new Date().toISOString() + " " + a.join(" ") + "\n");
let n = 0;
const SLOW_FILE = "/tmp/voiceqa-slow";
function slowMs() {
  try {
    const [until, seconds] = readFileSync(SLOW_FILE, "utf8").trim().split(/\s+/).map(Number);
    return Date.now() / 1000 < until ? seconds * 1000 : 0;
  } catch {
    return 0;
  }
}

const frame = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
function stream(text) {
  const id = "msg_" + ++n;
  return [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        content: [],
        model: "stub",
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]
    .map(frame)
    .join("");
}

const textOf = (m) =>
  typeof m?.content === "string"
    ? m.content
    : (m?.content || []).map((c) => (c.type === "text" ? c.text : "")).join("\n");

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (!req.url.includes("/messages")) {
      log("other", req.method, req.url);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "stub", type: "model" }] }));
    }
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    const msgs = body.messages || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    const tools = (body.tools || []).length;
    const text = tools ? REPLY : "Canberra fun fact";
    log(
      "messages",
      "stream",
      body.stream,
      "tools",
      tools,
      "last_user",
      JSON.stringify(textOf(lastUser)).slice(0, 300),
      "->",
      JSON.stringify(text),
    );
    if (body.stream === false || body.stream === undefined) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          id: "msg_" + ++n,
          type: "message",
          role: "assistant",
          model: "stub",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 3 },
        }),
      );
    }
    const delay = tools ? slowMs() : 0;
    if (delay) log("holding the reply", delay, "ms");
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(stream(text));
    }, delay);
  });
}).listen(PORT, "127.0.0.1", () => log("stub listening", PORT));
