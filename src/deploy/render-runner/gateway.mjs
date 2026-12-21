import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, request, ServerResponse } from "node:http";
import { reportError } from "./source.mjs";

function reportWebSocketError(operation, error) {
  console.error(`Render app WebSocket ${operation} failed`, {
    name: error.name,
    message: error.message,
    code: error.code ?? error.cause?.code,
    syscall: error.syscall,
  });
}

export function createRenderAppGateway(getTarget) {
  const authorized = (req, token) => {
    const value = req.headers["x-qm-render-app-token"];
    if (typeof value !== "string") return false;
    const [expiresAt, signature = ""] = value.split(".");
    if (!/^[0-9]{1,15}$/.test(expiresAt) || Number(expiresAt) <= Date.now()) return false;
    const expected = createHmac("sha256", token).update(expiresAt).digest("base64url");
    return (
      Buffer.byteLength(signature) === Buffer.byteLength(expected) &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    );
  };
  const options = (req, appPort) => {
    const headers = { ...req.headers };
    delete headers["x-qm-render-app-token"];
    return {
      hostname: "127.0.0.1",
      port: appPort,
      method: req.method,
      path: req.url,
      headers,
    };
  };
  const server = createServer((req, res) => {
    const { token, readinessNonce, appPort, isReady } = getTarget();
    if (req.url === "/__qm_ready") {
      const ready = isReady();
      const headers = { "cache-control": "no-store" };
      if (ready && authorized(req, token)) headers["x-qm-render-app-ready"] = readinessNonce;
      res.writeHead(ready ? 204 : 503, headers).end();
      return;
    }
    if (!authorized(req, token)) {
      res.writeHead(403).end();
      return;
    }
    if (!isReady()) {
      res.writeHead(503).end();
      return;
    }
    const upstream = request(options(req, appPort), (response) => {
      res.once("finish", () => {
        if (!server.listening) res.socket?.end();
      });
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.on("aborted", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", (error) => {
      if (req.aborted || res.destroyed) return;
      reportError("upstream HTTP request", error);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on("aborted", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    const { token, appPort, isReady } = getTarget();
    socket.on("error", (error) => {
      reportWebSocketError("client transport", error);
      socket.destroy();
    });
    if (!authorized(req, token)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!isReady()) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    const forwardRejection = (res) => {
      const response = new ServerResponse(req);
      response.assignSocket(socket);
      const onClientClose = () => res.destroy();
      socket.once("close", onClientClose);
      response.once("finish", () => {
        socket.off("close", onClientClose);
        socket.end();
      });
      response.on("error", (error) => {
        reportWebSocketError("forward rejection to client", error);
        socket.destroy();
      });
      res.once("aborted", () => socket.destroy());
      res.on("error", (error) => {
        reportWebSocketError("read upstream rejection", error);
        socket.destroy();
      });
      response.writeHead(res.statusCode ?? 502, { ...res.headers, connection: "close" });
      res.pipe(response);
    };
    const target = options(req, appPort);
    let upgraded = false;
    let clientClosed = false;
    const upstream = request(target);
    upstream.on("error", (error) => {
      if (clientClosed || socket.destroyed) return;
      reportWebSocketError("upstream handshake", error);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    upstream.on("response", (res) => {
      forwardRejection(res);
    });
    upstream.on("upgrade", (res, connection, upstreamHead) => {
      upgraded = true;
      socket.write(
        `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n${Object.entries(res.headers)
          .flatMap(([key, value]) => (Array.isArray(value) ? value : [value]).map((part) => `${key}: ${part}\r\n`))
          .join("")}\r\n`,
      );
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) connection.write(head);
      socket.on("error", () => connection.destroy());
      socket.on("close", () => connection.end());
      connection.on("error", (error) => {
        reportWebSocketError("upstream transport", error);
        socket.destroy();
      });
      connection.on("close", () => socket.end());
      socket.pipe(connection).pipe(socket);
    });
    socket.on("end", () => {
      clientClosed = true;
      if (!upgraded) {
        upstream.destroy();
        socket.end();
      }
    });
    socket.on("close", () => {
      clientClosed = true;
      upstream.destroy();
    });
    upstream.end();
  });
  return server;
}
