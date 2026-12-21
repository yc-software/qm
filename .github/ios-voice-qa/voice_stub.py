import asyncio
import ipaddress
import json
import ssl
import sys
import time

from aiohttp import web
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import AudioStreamTrack

FIXTURE, CERT, KEY, LOG, STATUS_PORT = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])
EVENTS = json.load(open(FIXTURE))
OUT = open(LOG, "a", buffering=1)
STATE = {"negotiations": 0, "channel": None, "replay": "waiting", "sent": 0, "client_events": 0, "ice": None}
PEERS = set()


def candidates(sdp):
    out = []
    for line in sdp.splitlines():
        if not line.startswith("a=candidate:"):
            continue
        parts = line.split()
        address = parts[4]
        try:
            ip = ipaddress.ip_address(address)
            kind = "loopback" if ip.is_loopback else "link-local" if ip.is_link_local else "private" if ip.is_private else "public"
            family = "ipv%d" % ip.version
        except ValueError:
            kind, family = ("mdns" if address.endswith(".local") else "name"), "?"
        out.append("%s %s %s typ %s" % (parts[2].lower(), family, kind, parts[7] if len(parts) > 7 else "?"))
    return out


def log(kind, **fields):
    OUT.write(json.dumps(dict(t=round(time.time(), 3), kind=kind, **fields)) + "\n")


async def replay(channel):
    STATE["replay"] = "running"
    start = time.monotonic()
    log("replay_start", events=sum(1 for e in EVENTS if e["dir"] == "in"))
    for entry in EVENTS:
        if entry["dir"] != "in":
            continue
        delay = start + entry["at_ms"] / 1000 - time.monotonic()
        if delay > 0:
            await asyncio.sleep(delay)
        if channel.readyState != "open":
            log("replay_abort", state=channel.readyState, at_ms=entry["at_ms"])
            STATE["replay"] = "aborted"
            return
        channel.send(json.dumps(entry["event"]))
        STATE["sent"] += 1
        log("sent", at_ms=entry["at_ms"], actual_ms=round((time.monotonic() - start) * 1000), event=entry["event"])
    STATE["replay"] = "done"
    log("replay_done", sent=STATE["sent"])


async def sessions(request):
    STATE["negotiations"] += 1
    body = await request.json()
    session = body.get("session") or {}
    offer = (body.get("transport") or {}).get("sdp") or ""
    log("negotiate", method=request.method, path=request.path, authorization_present=bool(request.headers.get("authorization")),
        session_keys=sorted(session), model=session.get("model"), voice=((session.get("audio") or {}).get("output") or {}).get("voice"),
        delegation=session.get("delegation"), transport_type=(body.get("transport") or {}).get("type"),
        offer_media=[line.split(" ")[0] for line in offer.splitlines() if line.startswith("m=")],
        offer_candidates=candidates(offer))
    peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    PEERS.add(peer)

    @peer.on("datachannel")
    def on_channel(channel):
        STATE["channel"] = channel.label
        log("datachannel", label=channel.label, state=channel.readyState)

        @channel.on("message")
        def on_message(message):
            STATE["client_events"] += 1
            try:
                event = json.loads(message)
            except ValueError:
                event = {"unparsed": str(message)[:200]}
            log("client_event", event=event)

        asyncio.ensure_future(replay(channel))

    @peer.on("iceconnectionstatechange")
    def on_ice():
        STATE["ice"] = peer.iceConnectionState
        log("ice", state=peer.iceConnectionState)

    @peer.on("connectionstatechange")
    def on_state():
        log("connection", state=peer.connectionState)

    await peer.setRemoteDescription(RTCSessionDescription(sdp=offer, type="offer"))
    for transceiver in peer.getTransceivers():
        if transceiver.kind == "audio":
            transceiver.sender.replaceTrack(AudioStreamTrack())
            transceiver.direction = "sendrecv"
    answer = await peer.createAnswer()
    await peer.setLocalDescription(answer)
    sdp = peer.localDescription.sdp
    log("answer", media=[line.split(" ")[0] for line in sdp.splitlines() if line.startswith("m=")],
        candidates=candidates(sdp))
    return web.json_response({"session": {"id": "sess_qa_stub_%d" % STATE["negotiations"], "object": "live.session"},
                              "transport": {"type": "webrtc", "sdp": sdp}})


async def other(request):
    log("unexpected", method=request.method, path=request.path)
    return web.json_response({"error": {"type": "invalid_request_error", "message": "stub"}}, status=404)


async def status(_request):
    return web.json_response(STATE | {"channel": STATE["channel"]})


async def main():
    app = web.Application()
    app.router.add_post("/v1/live/sessions", sessions)
    app.router.add_route("*", "/{tail:.*}", other)
    tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    tls.load_cert_chain(CERT, KEY)
    runner = web.AppRunner(app)
    await runner.setup()
    for host in ("127.0.0.1", "::1"):
        await web.TCPSite(runner, host, 443, ssl_context=tls).start()
    side = web.Application()
    side.router.add_get("/status", status)
    side_runner = web.AppRunner(side)
    await side_runner.setup()
    await web.TCPSite(side_runner, "127.0.0.1", STATUS_PORT).start()
    log("listening", tls_port=443, status_port=STATUS_PORT, fixture=FIXTURE)
    await asyncio.Event().wait()


asyncio.run(main())
