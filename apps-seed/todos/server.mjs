import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const PUBLIC_DIR = join(import.meta.dirname, "public");
const assets = new Map(
  readdirSync(PUBLIC_DIR).map((name) => [
    name === "index.html" ? "/" : `/${name}`,
    { body: readFileSync(join(PUBLIC_DIR, name)), type: `${TYPES[extname(name)] ?? "text/plain"}; charset=utf-8` },
  ]),
);

const server = createServer((req, res) => {
  const asset = assets.get(new URL(req.url ?? "/", "http://app").pathname);
  if (!asset || req.method !== "GET") {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  res.writeHead(200, { "content-type": asset.type, "cache-control": "no-cache" });
  res.end(asset.body);
});

if (process.env.PORT) server.listen(Number(process.env.PORT));
