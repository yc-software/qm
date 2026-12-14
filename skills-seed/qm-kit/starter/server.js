import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname, normalize, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

if (!process.env.DATA_DIR) throw new Error("DATA_DIR is unset: this runtime has no durable storage for app.db");
const db = new DatabaseSync(join(process.env.DATA_DIR, "app.db"));
db.exec(
  "CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
);

const PUBLIC = join(import.meta.dirname, "public");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const readBody = async (req) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
};

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://app");
  try {
    if (pathname === "/api/items" && req.method === "GET") {
      return json(res, 200, db.prepare("SELECT * FROM items ORDER BY id DESC").all());
    }
    if (pathname === "/api/items" && req.method === "POST") {
      const name = String((await readBody(req)).name ?? "").trim();
      if (!name) return json(res, 400, { error: "name is required" });
      const { lastInsertRowid } = db.prepare("INSERT INTO items (name) VALUES (?)").run(name);
      return json(res, 201, db.prepare("SELECT * FROM items WHERE id = ?").get(lastInsertRowid));
    }
    const file = normalize(join(PUBLIC, pathname === "/" ? "index.html" : pathname));
    if (!file.startsWith(PUBLIC + sep)) return json(res, 404, { error: "not found" });
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch (err) {
    if (err.code === "ENOENT") return json(res, 404, { error: "not found" });
    console.error(err);
    json(res, 500, { error: "server error" });
  }
}).listen(Number(process.env.PORT ?? 8080));
