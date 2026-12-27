"""Loopback only. A made-up daemon supplies events, not rendered chat or phone state."""
import json
import os
from pathlib import Path
import socketserver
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


def house(key):
    now = int(time.time() * 1000)
    page.save("config.json", {"name": "north-lab-01", "about": {"name": "North", "kind": "personal"}})
    page.save("status.json", {"state": "healthy", "at": now, "since": now})
    page.save("macs.json", {})
    for name in (["South"] if key == "two" else ["South", "South Studio With A Very Long Name"]):
        problems = ["a password prompt is open"] if key == "warning" and name == "South" else []
        error = page.check_in({"name": name, "kind": "personal", "problems": problems}, name, now)
        assert not error, error
    print(key, [(m["name"], m["word"], m["tone"]) for m in page.macs()])


class Sample(page.Handler):
    def owner(self):
        return True

    def person(self):
        return True

    def do_GET(self):
        global current
        if self.path.startswith("/case/"):
            key = self.path.split("/")[-1]
            if key in answers:
                current = key
            else:
                house(key)
            return self.answer(200, {"case": key})
        if self.path in ("/api/macs", "/api/talk", "/api/talk?notice", "/api/work"):
            return super().do_GET()
        self.answer(404, {"error": "fixture: GET not in scenario"})

    def do_POST(self):
        self.answer(405, {"error": "read-only synthetic input"})


house("two")
daemon = socketserver.ThreadingUnixStreamServer(page.AGENT_SOCKET, Events)
daemon.daemon_threads = True
threading.Thread(target=daemon.serve_forever, daemon=True).start()
page.Server(("127.0.0.1", 4173), Sample).serve_forever()
