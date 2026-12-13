import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { errMessage } from "../lib/util.ts";
import type { BootPhaseEvent } from "../lib/types.ts";

interface ControlApi {
  events: BootPhaseEvent[];
  subscribers: Set<(e: BootPhaseEvent) => void>;
  bootDone: () => boolean;
  routes: Record<string, (body: Record<string, unknown>) => Promise<unknown>>;
}

class BadRequest extends Error {}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (err) {
    throw new BadRequest(`malformed JSON body: ${errMessage(err)}`, { cause: err });
  }
}

function streamBootEvents(api: ControlApi, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  for (const e of api.events) res.write(JSON.stringify(e) + "\n");
  if (api.bootDone()) {
    res.end();
    return;
  }
  const sub = (e: BootPhaseEvent) => {
    res.write(JSON.stringify(e) + "\n");
    if (e.event === "done") {
      api.subscribers.delete(sub);
      res.end();
    }
  };
  api.subscribers.add(sub);
  req.on("close", () => api.subscribers.delete(sub));
}

export function serveControlApi(socketPath: string, api: ControlApi): Server {
  const server = createServer(async (req, res) => {
    const respond = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && req.url === "/boot-events") {
        streamBootEvents(api, req, res);
        return;
      }
      const route = api.routes[`${req.method} ${req.url}`];
      if (!route) {
        respond(404, { ok: false, reason: "not found" });
        return;
      }
      respond(200, await route(await readBody(req)));
    } catch (err) {
      respond(err instanceof BadRequest ? 400 : 500, { ok: false, reason: errMessage(err) });
    }
  });
  rmSync(socketPath, { force: true });
  server.listen(socketPath);
  return server;
}
