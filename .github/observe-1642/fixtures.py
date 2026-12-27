"""Loopback only. A made-up daemon supplies events, not rendered chat or phone state."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socketserver
import struct
import sys
import tempfile
import threading
import time

root = Path(tempfile.mkdtemp(prefix="obs1642-", dir="/tmp"))
os.environ["HOUSESITTER_HOME"] = str(root)
sys.path.insert(0, str(Path("mac/device").resolve()))
import page

page.AGENTS = str(root)
page.AGENT_SOCKET = str(root / "agent.sock")
page.JOURNAL = str(root / "activity")
page.PEER_LOG = str(root / "peers")
page.VIDEO = str(root / "no-video")
(root / "Housesitter.ouro").mkdir()
(root / "Housesitter.ouro" / "agent.json").write_text('{"enabled":true}')

me = "**Literal** _mine_ [North](https://example.invalid) `x_y`"
rich = "## North report\n\n**Bold** and *italic* with `let x = 7`.\n\n- Cedar\n- Maple\n  - Birch\n\n[Guide](https://example.invalid)\n\n```\nprint(42)\n```\n\nFinish"
answers = {
    "rich": rich,
    "odd": "Odd **unfinished and _open [partial]( here — café 🪴\n\n```swift\nstillVisible\nlastOdd",
    "long": "FirstWord\n\n" + "\n\n".join(f"**Section {n}**: keep every leaf, bark and branch." for n in range(1, 25)) + "\n\n" + "z" * 120 + "\n\nFinalWord",
}
current = "rich"
offline = False


class Events(socketserver.StreamRequestHandler):
    def handle(self):
        for raw in self.rfile:
            q = json.loads(raw)
            assert q["method"] == "session.load"
            p = q["params"]
            key = current
            events = [
                dict(sequence=i, turnId="turn-" + key, type=kind, occurredAt="2026-12-24T12:00:0%dZ" % i, data={"text": text})
                for i, (kind, text) in enumerate([("user_message", me), ("assistant_delivery", answers[key]), ("turn_completed", "")], 1)
            ]
            start = p.get("afterSequence", 0)
            result = dict(events=events[start:start + p["limit"]], lastSequence=len(events))
            self.wfile.write(json.dumps(dict(id=q["id"], ok=True, result=result)).encode() + b"\n")


class Screen(socketserver.StreamRequestHandler):
    def handle(self):
        key = next(line.split(b": ")[1].strip() for line in iter(self.rfile.readline, b"\r\n")
                   if line.lower().startswith(b"sec-websocket-key:"))
        accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
        self.wfile.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
        event = b'{"event_type":"media","event":{"video":{"h264":{}}}}'
        self.wfile.write(bytes([129, len(event)]) + event)
        data = b"\x01\x01" + self.server.frame
        print("stream", self.server.server_address, len(data))
        try:
            while True:
                self.wfile.write(b"\x82\x7e" + struct.pack(">H", len(data)) + data)
                time.sleep(1)
        except (ConnectionResetError, BrokenPipeError):
            return


def background(server):
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()


pages = [page]
checks = json.loads(Path("evidence/checks.json").read_text())["result"]
for i in range(3):
    if i:
        spec = importlib.util.spec_from_file_location("sample%d" % i, page.__file__)
        other = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(other)
        other.HOME = str(root / str(i))
        Path(other.HOME).mkdir()
        other.AGENTS, other.AGENT_SOCKET = page.AGENTS, page.AGENT_SOCKET
        other.JOURNAL, other.PEER_LOG = page.JOURNAL, page.PEER_LOG
        pages.append(other)
    unit = pages[i]
    unit.VIDEO = str(root / ("video%d" % i))
    frame = Path(os.environ["RUNNER_TEMP"]) / ("%d.h264" % i)
    if frame.exists():
        stream = socketserver.ThreadingUnixStreamServer(unit.VIDEO, Screen)
        stream.frame = frame.read_bytes()
        background(stream)


def house(key):
    now = int(time.time() * 1000)
    for i, unit in enumerate(pages):
        rec = checks[key][i]["posted"].copy()
        rec.pop("kvms")  # transport already terminated at this fake KVM
        unit.save("config.json", {"name": "lab-%d" % i, "about": {k: rec[k] for k in ("name", "kind", "agent")}})
        unit.save("status.json", {"state": "healthy", "at": now, "since": now})
        error = unit.check_in(rec, str(i), now)
        assert not error, error
        print(key, i, [(m["name"], m["word"], m["tone"], m["note"]) for m in unit.macs()])


class Sample:
    def owner(self):
        return True

    def person(self):
        return True

    def from_app(self):
        return self.headers.get("Origin", "").startswith("http://127.0.0.1:")

    def do_GET(self):
        global current, offline
        if self.path.startswith("/case/"):
            key = self.path.split("/")[-1]
            offline = key == "offline"
            if offline:
                print("one loopback page offline")
            elif key in answers:
                current = key
            else:
                house(key)
            return self.answer(200, {"case": key})
        if offline and self.server.server_port == 4174:
            return self.answer(503, {"error": "fake Mac offline"})
        if self.path in ("/api/macs", "/api/talk", "/api/talk?notice", "/api/work", "/api/screen"):
            return super().do_GET()
        self.answer(404, {"error": "fixture: GET not in scenario"})

    def do_POST(self):
        self.answer(405, {"error": "read-only synthetic input"})


house("healthy")
background(socketserver.ThreadingUnixStreamServer(page.AGENT_SOCKET, Events))
for i, unit in enumerate(pages):
    handler = type("Loopback%d" % i, (Sample, unit.Handler), {})
    background(unit.Server(("127.0.0.1", 4173 + i), handler))
threading.Event().wait()
