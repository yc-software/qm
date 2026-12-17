import { createServer } from "node:http";
import { appendFileSync } from "node:fs";

const PORT = Number(process.env.STUB_PORT || 8950);
const LOG = process.env.STUB_LOG || "/tmp/stub-model.log";
const log = (...a) => appendFileSync(LOG, new Date().toISOString() + " " + a.join(" ") + "\n");
let n = 0;

const frame = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
function events(blocks, stop) {
  const out = [
    {
      type: "message_start",
      message: { id: "msg_" + ++n, type: "message", role: "assistant", content: [], model: "stub", stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } },
    },
  ];
  blocks.forEach((b, i) => {
    if (b.type === "text") {
      out.push({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      out.push({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } });
    } else {
      out.push({ type: "content_block_start", index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      out.push({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    out.push({ type: "content_block_stop", index: i });
  });
  out.push({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } });
  out.push({ type: "message_stop" });
  return out.map(frame).join("");
}

const textOf = (m) =>
  typeof m.content === "string"
    ? m.content
    : (m.content || []).map((c) => (c.type === "text" ? c.text : c.type === "tool_result" ? "[tool_result] " + JSON.stringify(c.content) : "")).join("\n");

function plan(body) {
  const sys = JSON.stringify(body.system || "");
  const msgs = body.messages || [];
  const all = msgs.map(textOf).join("\n");
  const last = msgs[msgs.length - 1];
  const lastText = textOf(last);
  const tools = (body.tools || []).map((t) => t.name);
  const child = /CHILDTASK-(\w+)/.exec(all);
  const isChild = !!child && !/QA-(OWN|SUB|MIX|DECLINE|TALK)/.test(textOf(msgs.find((m) => m.role === "user") || {}));
  const toolResults = (last?.content && Array.isArray(last.content) ? last.content : []).filter((c) => c.type === "tool_result");
  const execTool = tools.find((t) => t === "execute") || tools.find((t) => /exec/.test(t));
  const subTool = tools.find((t) => t === "subagents");
  const cmd = (tag) => ({
    command: `echo QA-RAN-${tag} $(date +%s%N) | tee -a /tmp/qa-runs.log; echo count=$(grep -c QA-RAN-${tag} /tmp/qa-runs.log)`,
    purpose: `Running harmless ${tag} fixture`,
  });
  const lastUser = [...msgs].reverse().find((m) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result")));
  const ask = lastUser ? textOf(lastUser) : "";
  const marker = /QA-(OWN|SUB|MIX|DECLINE|TALK)-(\w+)/.exec(ask);
  if (toolResults.length) {
    const summary = toolResults.map((r) => JSON.stringify(r.content).slice(0, 160)).join(" | ");
    return { blocks: [{ type: "text", text: `Fixture step finished. ${summary}` }], stop: "end_turn", why: "after-tool" };
  }
  if (isChild && execTool) {
    return { blocks: [{ type: "tool_use", id: "toolu_c" + n, name: execTool, input: cmd("CHILD-" + child[1]) }], stop: "tool_use", why: "child-exec" };
  }
  if (marker && execTool) {
    const [, kind, tag] = marker;
    const blocks = [];
    if ((kind === "SUB" || kind === "MIX") && subTool)
      blocks.push({
        type: "tool_use",
        id: "toolu_s" + n,
        name: subTool,
        input: { action: "open", name: "Ferry agent", task: `CHILDTASK-${tag}: run the harmless fixture command once and report.` },
      });
    if (kind === "TALK") blocks.push({ type: "text", text: `Running the ${tag} fixture now.` });
    if (kind === "OWN" || kind === "MIX" || kind === "DECLINE" || kind === "TALK") blocks.push({ type: "tool_use", id: "toolu_o" + n, name: execTool, input: cmd("OWN-" + tag) });
    if (blocks.length) return { blocks, stop: "tool_use", why: "parent-" + kind };
  }
  const text = /QA-RAN-/.test(all) && !tools.length ? "Run the harmless QA fixture command" : "Noted.";
  return { blocks: [{ type: "text", text }], stop: "end_turn", why: "default tools=" + tools.length + " sys=" + sys.length };
}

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
    const p = plan(body);
    log("messages", req.url, "model", body.model, "stream", body.stream, "tools", (body.tools || []).map((t) => t.name).join(","), "->", p.why, JSON.stringify(p.blocks).slice(0, 400));
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({ id: "msg_" + ++n, type: "message", role: "assistant", model: "stub", content: p.blocks.map((b) => (b.type === "text" ? b : { type: "tool_use", id: b.id, name: b.name, input: b.input })), stop_reason: p.stop, usage: { input_tokens: 5, output_tokens: 3 } }),
      );
    }
    const slow = (body.messages || []).slice(-1).some((m) => /skip yours/.test(JSON.stringify(m.content)));
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events(p.blocks, p.stop));
    }, slow ? 9000 : 0);
  });
}).listen(PORT, "127.0.0.1", () => log("stub listening", PORT));
