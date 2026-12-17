// Fault-injecting HTTP proxy between the app and the server, driven by the UI test.
// Every request the app makes is logged (one JSON object per line) with what the proxy did:
//   passed   forwarded and the server's response returned to the app
//   dropped  forwarded, the server's response read and logged, then the app got a 504 instead
//   held     not forwarded until /release (logged again as passed or client-gone when released)
//   failed   not forwarded; the app got a 503
// Bodies of /api/turn and /api/approvals/* requests and responses are logged in full.
import { createServer, request as upstream } from "node:http";
import { appendFileSync } from "node:fs";

const PORT = Number(process.env.PROXY_PORT || 8124);
const UP = Number(process.env.UPSTREAM_PORT || 8123);
const CTL = Number(process.env.PROXY_CONTROL_PORT || 8944);
const LOG = process.env.PROXY_LOG || "/tmp/proxy.jsonl";
const UP_ORIGIN = `http://localhost:${UP}`;

let seq = 0;
let reads = "pass"; // pass | hold | fail
let drop = null; // { method, path } — drop the next matching response
const held = [];
const lines = [];

const now = () => Date.now();
function log(entry) {
  const line = { t: new Date().toISOString(), ms: now(), ...entry };
  lines.push(line);
  appendFileSync(LOG, JSON.stringify(line) + "\n");
}
const loud = (path) => path.startsWith("/api/turn") || path.startsWith("/api/approvals/");
const isRead = (method) => method === "GET" || method === "HEAD";

function forward(job, how) {
  const { req, res, body, id, path } = job;
  const headers = { ...req.headers, host: `localhost:${UP}` };
  if (headers.origin) headers.origin = UP_ORIGIN;
  delete headers["content-length"];
  if (body.length) headers["content-length"] = String(body.length);
  const started = now();
  const out = upstream({ host: "127.0.0.1", port: UP, method: req.method, path: req.url, headers }, (up) => {
    const type = String(up.headers["content-type"] || "");
    const dropping = how === "dropped";
    if (type.includes("text/event-stream") && !dropping) {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
      log({ id, method: req.method, path, status: up.statusCode, action: how, stream: true, upstreamMs: now() - started });
      up.on("end", () => log({ id, method: req.method, path, event: "stream-end" }));
      return;
    }
    const chunks = [];
    up.on("data", (c) => chunks.push(c));
    up.on("end", () => {
      const data = Buffer.concat(chunks);
      const entry = {
        id,
        method: req.method,
        path,
        status: up.statusCode,
        action: how,
        upstreamMs: now() - started,
        ...(job.heldMs !== undefined ? { heldMs: job.heldMs } : {}),
        ...(loud(path) ? { requestBody: body.toString(), responseBody: data.toString() } : { bytes: data.length }),
      };
      if (dropping) {
        entry.appGot = 504;
        log(entry);
        const msg = Buffer.from(JSON.stringify({ error: "upstream response dropped by the QA proxy" }));
        res.writeHead(504, { "content-type": "application/json", "content-length": msg.length, connection: "close" });
        return res.end(msg);
      }
      if (res.destroyed || res.writableEnded) {
        entry.action = how + ":client-gone";
        return log(entry);
      }
      log(entry);
      const h = { ...up.headers };
      delete h["transfer-encoding"];
      h["content-length"] = String(data.length);
      res.writeHead(up.statusCode, h);
      res.end(data);
    });
  });
  out.on("error", (e) => {
    log({ id, method: req.method, path, action: how + ":upstream-error", error: String(e) });
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "proxy upstream error" }));
  });
  out.end(body);
}

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const id = ++seq;
    const path = req.url.split("?")[0];
    const job = { req, res, body: Buffer.concat(chunks), id, path, at: now() };
    if (drop && req.method === drop.method && path.startsWith(drop.path)) {
      drop = null;
      return forward(job, "dropped");
    }
    if (isRead(req.method) && reads === "fail") {
      log({ id, method: req.method, path, status: 503, action: "failed" });
      res.writeHead(503, { "content-type": "application/json", connection: "close" });
      return res.end(JSON.stringify({ error: "read failed by the QA proxy" }));
    }
    if (isRead(req.method) && reads === "hold") {
      log({ id, method: req.method, path, action: "held" });
      res.on("close", () => {
        if (!job.released) log({ id, method: req.method, path, event: "client-closed-while-held", afterMs: now() - job.at });
      });
      return held.push(job);
    }
    if (loud(path)) log({ id, method: req.method, path, event: "request", requestBody: job.body.toString() });
    forward(job, "passed");
  });
}).listen(PORT, "0.0.0.0", () => log({ event: "proxy listening", port: PORT, upstream: UP }));

function release() {
  reads = "pass";
  const jobs = held.splice(0);
  for (const job of jobs) {
    job.released = true;
    job.heldMs = now() - job.at;
    if (job.res.destroyed || job.res.writableEnded) {
      log({ id: job.id, method: job.req.method, path: job.path, action: "held:client-gone", heldMs: job.heldMs });
      continue;
    }
    forward(job, "passed-after-hold");
  }
  return jobs.length;
}

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let reply = { ok: true };
  if (url.pathname === "/reads") {
    const mode = url.searchParams.get("mode") || "pass";
    if (mode === "pass") reply.released = release();
    reads = mode;
  } else if (url.pathname === "/drop") {
    drop = { method: url.searchParams.get("method") || "POST", path: url.searchParams.get("path") || "/api/turn" };
  } else if (url.pathname === "/release") {
    reply.released = release();
  } else if (url.pathname !== "/state") {
    res.writeHead(404);
    return res.end();
  }
  const since = Number(url.searchParams.get("since") || 0);
  reply = { ...reply, reads, drop, held: held.length, requests: seq, recent: lines.filter((l) => l.ms >= since).slice(-40) };
  log({ event: "control", path: url.pathname, query: url.search, reads, drop, held: held.length });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(reply));
}).listen(CTL, "127.0.0.1");
