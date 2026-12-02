#!/usr/bin/env python3
"""Drive QM's live voice session with synthesized speech instead of a person.

Runs on a Mac: clips come from the built-in `say` command (or audio files you pass),
stream into the same /api/voice/sessions WebRTC path the iOS app uses, and the
script prints a timed log of transcripts, delegations and QM results. The voice
reply audio is saved to a WAV file.

Setup:   python3 -m venv .venv && .venv/bin/pip install aiortc aiohttp
Run:     QM_BASE_URL=https://qm.example QM_SESSION=<portal_session cookie> \\
           .venv/bin/python ios/scripts/voice-harness.py --say "What's on my calendar tomorrow?"
"""

import argparse
import asyncio
import fractions
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import uuid

import aiohttp
import av
import numpy as np
from aiortc import MediaStreamTrack, RTCPeerConnection, RTCSessionDescription
from aiortc.contrib.media import MediaRecorder

RATE = 48000
FRAME = 960
REQUEST_PREFIX = "Voice request (speech transcript; may contain recognition errors): "
SPOKEN_NOTE = (
    "\n\nYour final answer will be read aloud: give the outcome first in one to three sentences, "
    "with no code, links, tables, or long lists."
)
GREETING = "Greet the user briefly and ask what they want to work on."
STARTED = "I've started on it. The result arrives as an update; do not state any result before that."
TURN_DETECTION = {"audio": {"input": {"turn_detection": {"type": "semantic_vad", "eagerness": "high"}}}}


def log(t0, what, detail=""):
    print(f"{time.monotonic() - t0:7.2f}s  {what:<22} {detail}", flush=True)


def load_pcm(path):
    container = av.open(path)
    resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
    chunks = []
    for frame in container.decode(audio=0):
        for out in resampler.resample(frame):
            chunks.append(out.to_ndarray().reshape(-1))
    for out in resampler.resample(None):
        chunks.append(out.to_ndarray().reshape(-1))
    return np.concatenate(chunks).astype(np.int16) if chunks else np.zeros(0, np.int16)


def synthesize(text, voice, directory):
    path = os.path.join(directory, f"{uuid.uuid4().hex}.wav")
    command = ["say", "-o", path, "--file-format=WAVE", f"--data-format=LEI16@{RATE}"]
    if voice:
        command += ["-v", voice]
    subprocess.run(command + [text], check=True)
    return path


def silence(seconds):
    return np.zeros(int(seconds * RATE), np.int16)


class Script(MediaStreamTrack):
    kind = "audio"

    def __init__(self, clips, lead, gap, tail, on_clip):
        super().__init__()
        self.marks = []
        parts, cursor = [silence(lead)], lead
        for label, pcm in clips:
            self.marks.append((cursor + len(pcm) / RATE, label))
            parts += [pcm, silence(gap)]
            cursor += len(pcm) / RATE + gap
        parts.append(silence(tail))
        self.pcm = np.concatenate(parts)
        self.sent = 0
        self.start = None
        self.on_clip = on_clip
        self.announced = 0

    @property
    def done(self):
        return self.sent >= len(self.pcm)

    async def recv(self):
        if self.start is None:
            self.start = time.monotonic()
        wait = self.start + self.sent / RATE - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        chunk = self.pcm[self.sent : self.sent + FRAME]
        if len(chunk) < FRAME:
            chunk = np.concatenate([chunk, np.zeros(FRAME - len(chunk), np.int16)])
        while self.announced < len(self.marks) and self.sent / RATE >= self.marks[self.announced][0]:
            self.on_clip(self.marks[self.announced][1])
            self.announced += 1
        frame = av.AudioFrame.from_ndarray(chunk.reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = RATE
        frame.pts = self.sent
        frame.time_base = fractions.Fraction(1, RATE)
        self.sent += FRAME
        return frame


class Harness:
    def __init__(self, args):
        self.args = args
        self.base = args.base_url.rstrip("/")
        self.headers = {
            "X-QM-Client": "ios",
            "Origin": self.base,
            "Cookie": f"portal_session={args.session}",
            "Accept": "application/json",
        }
        self.t0 = time.monotonic()
        self.heard = []
        self.channel = None
        self.sequence = 0
        self.clip_end = None
        self.revision = uuid.uuid4().hex

    def send(self, kind, **fields):
        self.sequence += 1
        event = {"type": kind, "event_id": f"harness_{self.sequence}", **fields}
        if self.channel and self.channel.readyState == "open":
            self.channel.send(json.dumps(event))

    async def api(self, http, method, path, body=None):
        async with http.request(method, f"{self.base}/{path}", headers=self.headers, json=body) as response:
            text = await response.text()
            if response.status >= 400:
                raise RuntimeError(f"{method} /{path} -> HTTP {response.status}: {text[:300]}")
            return json.loads(text) if text else {}

    async def hand_off(self, http, delegation):
        self.send("session.thinking.append", delegation_id=delegation, content="")
        await asyncio.sleep(0.35)
        words = " ".join("".join(self.heard).split())
        self.heard = []
        if not words:
            self.send(
                "session.thinking.append",
                delegation_id=delegation,
                content="No request was heard for this hand-off; ask the user to repeat it.",
            )
            return
        latency = f" ({time.monotonic() - self.clip_end:.2f}s after speech ended)" if self.clip_end else ""
        log(self.t0, "hand-off", f"{words!r}{latency}")
        if not self.args.submit:
            self.send(
                "session.commentary.append",
                delegation_id=delegation,
                content="This is a test harness; no QM task ran. Say that briefly.",
            )
            return
        body = {
            "text": REQUEST_PREFIX + words + SPOKEN_NOTE,
            "threadRef": self.args.thread_ref,
            "timezone": "America/Los_Angeles",
            "idempotencyKey": "voice-" + hashlib.sha256(f"{self.revision}:{delegation}".encode()).hexdigest(),
            "voice": True,
        }
        if self.args.model:
            body["model"] = self.args.model
        if self.args.scope:
            body["scopeId"] = self.args.scope
        submitted = time.monotonic()
        submission = await self.api(http, "POST", "api/turn", body)
        run = submission.get("runId")
        log(self.t0, "turn accepted", f"run={run} ({time.monotonic() - submitted:.2f}s)")
        self.send("session.thinking.append", delegation_id=delegation, content=STARTED)
        result = None if run else submission
        while result is None:
            await asyncio.sleep(0.5)
            state = await self.api(http, "GET", f"api/runs/{run}")
            if state.get("result") or state.get("status") in ("done", "failed"):
                result = state.get("result") or state
        reply = result.get("reply") or result.get("reason") or "QM finished without a reply."
        log(self.t0, "QM result", f"{result.get('status')} in {time.monotonic() - submitted:.2f}s: {reply[:160]!r}")
        self.send("session.commentary.append", delegation_id=delegation, content=reply[:1500])

    def clip_done(self, label):
        self.clip_end = time.monotonic()
        log(self.t0, "clip finished", repr(label))

    def on_event(self, event, http, pending, closed):
        kind = event.get("type", "")
        if kind == "session.started":
            log(self.t0, "session started")
            self.send("session.update", session=TURN_DETECTION)
            if not self.args.no_greeting:
                self.send("session.commentary.append", delegation_id=None, content=GREETING)
        elif kind == "session.input_transcript.delta":
            self.heard.append(event.get("delta", ""))
            log(self.t0, "heard", repr(event.get("delta", "")))
        elif kind == "session.output_transcript.delta":
            log(self.t0, "voice said", repr(event.get("delta", "")))
        elif kind == "session.delegation.created":
            delegation = (event.get("delegation") or {}).get("id")
            log(self.t0, "delegation created", f"{delegation} offset={event.get('offset_ms')}ms")
            task = asyncio.ensure_future(self.hand_off(http, delegation))
            pending.add(task)
            task.add_done_callback(pending.discard)
        elif kind == "session.closed":
            log(self.t0, "session closed")
            closed.set()
        elif kind == "error":
            log(self.t0, "ERROR", json.dumps(event.get("error")))
        elif self.args.verbose:
            log(self.t0, kind, json.dumps(event)[:200])

    async def run(self):
        args = self.args
        with tempfile.TemporaryDirectory() as directory:
            clips = [(text, load_pcm(synthesize(text, args.voice, directory))) for text in args.say]
        clips += [(os.path.basename(path), load_pcm(path)) for path in args.clip]
        if not clips:
            sys.exit("Pass at least one --say or --clip")
        script = Script(clips, args.lead, args.gap, args.tail, self.clip_done)
        peer = RTCPeerConnection()
        peer.addTrack(script)
        recorder = MediaRecorder(args.record)
        closed = asyncio.Event()
        pending = set()

        @peer.on("track")
        def on_track(track):
            if track.kind == "audio":
                recorder.addTrack(track)

        self.channel = peer.createDataChannel("oai-events")
        async with aiohttp.ClientSession() as http:
            self.channel.on("message", lambda message: self.on_event(json.loads(message), http, pending, closed))
            await peer.setLocalDescription(await peer.createOffer())
            while peer.iceGatheringState != "complete":
                await asyncio.sleep(0.05)
            session = await self.api(http, "POST", "api/voice/sessions", {"sdp": peer.localDescription.sdp})
            log(self.t0, "session created")
            await peer.setRemoteDescription(RTCSessionDescription(session["transport"]["sdp"], "answer"))
            await recorder.start()
            while not script.done or pending:
                await asyncio.sleep(0.2)
            self.send("session.close")
            try:
                await asyncio.wait_for(closed.wait(), 10)
            except asyncio.TimeoutError:
                log(self.t0, "close unconfirmed")
            await recorder.stop()
            await peer.close()
        print(f"Voice audio saved to {args.record}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--say", action="append", default=[], help="text to synthesize with macOS `say` (repeatable)")
    parser.add_argument("--clip", action="append", default=[], help="audio file to play instead (repeatable)")
    parser.add_argument("--voice", help="macOS `say` voice, e.g. Samantha")
    parser.add_argument("--lead", type=float, default=4.0, help="seconds of silence before the first clip")
    parser.add_argument("--gap", type=float, default=8.0, help="seconds of silence after each clip")
    parser.add_argument("--tail", type=float, default=6.0, help="extra silence after the last gap")
    parser.add_argument("--submit", action="store_true", help="send hand-offs to QM as real voice turns")
    parser.add_argument("--model", help="model for --submit turns (the conversation model when omitted)")
    parser.add_argument("--scope", help="scopeId for --submit turns")
    parser.add_argument("--thread-ref", help="threadRef for --submit turns, e.g. web:<you>:voice-harness")
    parser.add_argument("--no-greeting", action="store_true", help="skip the greeting prompt")
    parser.add_argument("--record", default="voice-harness-reply.wav", help="where to save the voice's audio")
    parser.add_argument("--verbose", action="store_true", help="print every other event")
    parser.add_argument("--base-url", default=os.environ.get("QM_BASE_URL"))
    parser.add_argument("--session", default=os.environ.get("QM_SESSION"))
    args = parser.parse_args()
    if not args.base_url or not args.session:
        sys.exit("Set QM_BASE_URL and QM_SESSION (the portal_session cookie from a signed-in browser)")
    if args.submit and not args.thread_ref:
        sys.exit("--submit needs --thread-ref, e.g. web:<you>:voice-harness")
    asyncio.run(Harness(args).run())


if __name__ == "__main__":
    main()
