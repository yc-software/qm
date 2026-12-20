import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";

const objects = new Map<string, Buffer>();
const uploads = new Map<string, Map<number, Buffer>>();
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url!, "http://localhost");
  const id = searchParams.get("uploadId");
  const body = Buffer.concat(await Array.fromAsync(req));
  if (req.method === "POST" && searchParams.has("uploads")) {
    const upload = randomUUID();
    uploads.set(upload, new Map());
    res.end(`<InitiateMultipartUploadResult><UploadId>${upload}</UploadId></InitiateMultipartUploadResult>`);
  } else if (id && req.method === "PUT") {
    const part = Number(searchParams.get("partNumber"));
    if (!uploads.has(id) || !searchParams.has("X-Amz-Signature") || searchParams.has("x-amz-checksum-crc32")) {
      res.writeHead(403).end();
      return;
    }
    uploads.get(id)!.set(part, body);
    res.writeHead(200, { ETag: `"part-${part}"` }).end();
  } else if (id && req.method === "POST") {
    const parts = uploads.get(id)!;
    const all = [...parts.keys()].sort((a, b) => a - b);
    if (!all.every((i) => body.toString().includes(`part-${i}`))) {
      res.writeHead(400).end();
      return;
    }
    objects.set(pathname, Buffer.concat(all.map((n) => parts.get(n)!)));
    uploads.delete(id);
    res.end("<CompleteMultipartUploadResult><ETag>done</ETag></CompleteMultipartUploadResult>");
  } else if (id && req.method === "DELETE") {
    uploads.delete(id);
    res.writeHead(204).end();
  } else if (req.method === "DELETE") {
    objects.delete(pathname);
    res.writeHead(204).end();
  } else if (req.method === "PUT") {
    objects.set(pathname, body);
    res.end();
  } else if (!objects.has(pathname)) {
    res.writeHead(404).end();
  } else if (req.method === "GET" && (!searchParams.has("X-Amz-Signature") || req.headers["if-match"] !== '"home"')) {
    res.writeHead(412).end();
  } else {
    const data = objects.get(pathname)!;
    res.writeHead(200, { "content-length": data.length, ETag: '"home"' }).end(data);
  }
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") parentPort!.postMessage(`http://127.0.0.1:${address.port}`);
});
