import asyncio
import json
import sys
import time

LISTEN, TARGET, LOG = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
WATCH = ("/api/turn", "/api/voice")
OUT = open(LOG, "a", buffering=1)
count = 0


def record(conn, head, body):
    lines = head.decode("latin-1").split("\r\n")
    method, path = (lines[0].split(" ") + ["", ""])[:2]
    entry = dict(t=round(time.time(), 3), conn=conn, method=method, path=path, body_bytes=len(body))
    if path.split("?")[0] in ("/api/turn",):
        entry["raw_body"] = body.decode("utf-8", errors="replace")
    elif path.startswith("/api/voice/sessions"):
        try:
            entry["offer_keys"] = sorted(json.loads(body))
        except ValueError:
            pass
    if path.startswith(WATCH) or method != "GET":
        OUT.write(json.dumps(entry) + "\n")


async def pipe(reader, writer, conn=None):
    buffer = b""
    parsing = conn is not None
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
            if not parsing:
                continue
            buffer += data
            while True:
                end = buffer.find(b"\r\n\r\n")
                if end < 0:
                    break
                head = buffer[:end]
                lowered = head.lower()
                if b"transfer-encoding: chunked" in lowered:
                    record(conn, head, b"[chunked, not parsed]")
                    parsing = False
                    break
                length = 0
                for line in lowered.split(b"\r\n")[1:]:
                    if line.startswith(b"content-length:"):
                        length = int(line.split(b":", 1)[1])
                if len(buffer) < end + 4 + length:
                    break
                record(conn, head, buffer[end + 4:end + 4 + length])
                buffer = buffer[end + 4 + length:]
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        writer.close()


async def handle(client_reader, client_writer):
    global count
    count += 1
    try:
        server_reader, server_writer = await asyncio.open_connection("127.0.0.1", TARGET)
    except OSError:
        client_writer.close()
        return
    await asyncio.gather(pipe(client_reader, server_writer, count), pipe(server_reader, client_writer))


async def main():
    servers = [await asyncio.start_server(handle, host, LISTEN) for host in ("127.0.0.1", "::1")]
    OUT.write(json.dumps(dict(t=round(time.time(), 3), listening=LISTEN, target=TARGET)) + "\n")
    await asyncio.gather(*(s.serve_forever() for s in servers))


asyncio.run(main())
