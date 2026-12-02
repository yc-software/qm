#!/usr/bin/env python3
"""Talk to QM's live voice session with macOS `say` instead of a person.

Streams synthesized speech through the same /api/voice/sessions WebRTC path the iOS
app uses and prints a timed log of transcripts and hand-offs. Hand-offs are answered
locally; no QM task runs. The voice's audio is saved to voice-harness-reply.wav.

Setup:   python3 -m venv .venv && .venv/bin/pip install aiortc aiohttp
Run:     QM_BASE_URL=https://qm.example QM_SESSION=<portal_session cookie> \\
           .venv/bin/python ios/scripts/voice-harness.py "What's on my calendar tomorrow?"
"""

import asyncio
import fractions
import json
import os
import subprocess
import sys
import tempfile
import time
import wave

import aiohttp
import av
import numpy as np
from aiortc import MediaStreamTrack, RTCPeerConnection, RTCSessionDescription
from aiortc.contrib.media import MediaRecorder

RATE = 48000
FRAME = 960
GAP_SECONDS = 8
TURN_DETECTION = {"audio": {"input": {"turn_detection": {"type": "semantic_vad", "eagerness": "high"}}}}
T0 = time.monotonic()


def log(what, detail=""):
    print(f"{time.monotonic() - T0:7.2f}s  {what:<20} {detail}", flush=True)


def speech(text, directory):
    path = os.path.join(directory, "clip.wav")
    subprocess.run(["say", "-o", path, "--file-format=WAVE", f"--data-format=LEI16@{RATE}", text], check=True)
    with wave.open(path) as clip:
        return np.frombuffer(clip.readframes(clip.getnframes()), np.int16)


class Script(MediaStreamTrack):
    kind = "audio"

    def __init__(self, clips):
        super().__init__()
        gap = np.zeros(GAP_SECONDS * RATE, np.int16)
        self.ends, parts = [], [gap]
        for text, pcm in clips:
            parts += [pcm, gap]
            self.ends.append((sum(map(len, parts)) - len(gap), text))
        self.pcm = np.concatenate(parts)
        self.sent = 0
        self.start = None
        self.spoken_at = None

    async def recv(self):
        self.start = self.start or time.monotonic()
        await asyncio.sleep(max(0, self.start + self.sent / RATE - time.monotonic()))
        chunk = np.pad(self.pcm[self.sent : self.sent + FRAME], (0, FRAME))[:FRAME]
        if self.ends and self.sent >= self.ends[0][0]:
            self.spoken_at = time.monotonic()
            log("finished saying", repr(self.ends.pop(0)[1]))
        frame = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate, frame.pts, frame.time_base = RATE, self.sent, fractions.Fraction(1, RATE)
        self.sent += FRAME
        return frame


async def main(texts, base, session):
    with tempfile.TemporaryDirectory() as directory:
        script = Script([(text, speech(text, directory)) for text in texts])
    peer = RTCPeerConnection()
    peer.addTrack(script)
    recorder = MediaRecorder("voice-harness-reply.wav")
    peer.on("track", lambda track: track.kind == "audio" and recorder.addTrack(track))
    channel = peer.createDataChannel("oai-events")

    def send(kind, **fields):
        channel.send(json.dumps({"type": kind, **fields}))

    def on_message(message):
        event = json.loads(message)
        kind = event.get("type", "")
        if kind == "session.started":
            log("session started")
            send("session.update", session=TURN_DETECTION)
        elif kind in ("session.input_transcript.delta", "session.output_transcript.delta"):
            log("heard" if "input" in kind else "voice said", repr(event.get("delta", "")))
        elif kind == "session.delegation.created":
            delegation = (event.get("delegation") or {}).get("id")
            since = f"{time.monotonic() - script.spoken_at:.2f}s after speech" if script.spoken_at else ""
            log("hand-off", since)
            send("session.commentary.append", delegation_id=delegation, content="Test harness: no QM task ran.")
        elif kind == "error":
            log("ERROR", json.dumps(event.get("error")))

    channel.on("message", on_message)
    await peer.setLocalDescription(await peer.createOffer())
    headers = {"X-QM-Client": "ios", "Origin": base, "Cookie": f"portal_session={session}"}
    async with aiohttp.ClientSession() as http:
        async with http.post(f"{base}/api/voice/sessions", headers=headers, json={"sdp": peer.localDescription.sdp}) as response:
            if response.status >= 400:
                sys.exit(f"voice session failed: HTTP {response.status} {await response.text()}")
            answer = (await response.json())["transport"]["sdp"]
    log("session created")
    await peer.setRemoteDescription(RTCSessionDescription(answer, "answer"))
    await recorder.start()
    while script.sent < len(script.pcm):
        await asyncio.sleep(0.2)
    await recorder.stop()
    await peer.close()


if __name__ == "__main__":
    base, session = os.environ.get("QM_BASE_URL", "").rstrip("/"), os.environ.get("QM_SESSION")
    if not base or not session or len(sys.argv) < 2:
        sys.exit(__doc__)
    asyncio.run(main(sys.argv[1:], base, session))
