#!/usr/bin/env python3
"""One KVM with Housesitter on it, for tests that need two: device/page.py as it is, and a stand-in for the agent's daemon,
in one process, so stopping it is that KVM losing power. It keeps its records in <folder>, its port too, and prints its address.
    strand.py <folder> <name>
What the agent does goes by the owner's words: "slowly" is work that never ends, "may you" asks leave first, and with
"then <name> loses power" that KVM takes the message and is gone before it says so. A file called `down` in <folder> stops the agent
alone, `older` makes the page one that can't give a message back, `broken` makes everything answer 502, as when only the page is
down, `unknown` makes it unable to tell who asks, `slow` holds the number of seconds it takes to read out the conversation, and `heavy`
how many the agent takes to look something up, when it takes nothing into its job either. With `sure` it says it has every message it is asked to give back. With `frozen` the agent takes what it is asked and never replies. "then the agent dies" stops the agent as it is told."""
import importlib.util
import json
import os
import socketserver
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
home, name = sys.argv[1:3]
page.HOME = home
page.socket.getfqdn = lambda host="": "localhost"
page.Handler.person = lambda self: True
page.Handler.owner = lambda self: None if os.path.exists(os.path.join(home, "unknown")) else True
page.Handler.from_app = lambda self: self.headers.get("Origin", "").startswith("http://127.0.0.1:")
page.tell_phones = lambda *a: None
page.AGENTS = os.path.join(home, "agents")
os.makedirs(os.path.join(page.AGENTS, "Housesitter.ouro"), exist_ok=True)
with open(os.path.join(page.AGENTS, "Housesitter.ouro", "agent.json"), "w") as f:
    json.dump({"enabled": True}, f)
page.save("config.json", {"name": name, "about": {"name": name}})
page.save("status.json", {"state": "healthy", "at": int(time.time() * 1000), "obs": {}})
JOURNAL, WRITING, LEAVE = page.load("journal.json", []), threading.Lock(), {}


class Daemon(socketserver.StreamRequestHandler):
    def out(self, **row):
        self.wfile.write(json.dumps(row).encode("utf-8") + b"\n")

    def note(self, kind, turn, **data):
        with WRITING:
            JOURNAL.append({"sequence": len(JOURNAL) + 1, "turnId": turn, "type": kind, "occurredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "data": data})
            page.save("journal.json", JOURNAL)
        self.out(event=kind.replace("_", "."), turnId=turn, **data)

    def handle(self):
        if os.path.exists(os.path.join(home, "down")):
            return
        if os.path.exists(os.path.join(home, "frozen")):
            threading.Event().wait()
        for raw in self.rfile:
            q = json.loads(raw)
            p, result = q["params"], {}
            heavy = page.load("heavy", 0)
            if q["method"] == "session.load":
                time.sleep(heavy / 2)  # the page asks twice for each look
                result = {"events": [e for e in JOURNAL if e["sequence"] > p.get("afterSequence", 0)][:p["limit"]], "lastSequence": len(JOURNAL),
                          "pendingPermissions": [{"requestId": k, "title": "Restart it"} for k, v in LEAVE.items() if not v.is_set()]}
            if q["method"] == "permission.resolve":
                LEAVE[p["requestId"]].set()
            if q["method"] == "turn.say":
                result = {"accepted": not heavy}
            if q["method"] == "turn.start" and "then the agent dies" in page.about_and_words(p["message"])[1]:
                page.save("down", 1)
                return
            self.out(id=q["id"], ok=True, result=result)
            if q["method"] == "turn.start":
                self.note("user_message", p["turnId"], text=p["message"])
                words = page.about_and_words(p["message"])[1]
                if "slowly" in words:
                    threading.Event().wait()
                if "may you" in words:
                    LEAVE["leave-" + name] = threading.Event()
                    LEAVE["leave-" + name].wait()
                time.sleep(0.5)
                self.note("assistant_delivery", p["turnId"], text="%s answers: %s" % (name, words))
                self.note("turn_completed", p["turnId"])


def reply(text):
    """What the model behind a real ouro-v2 says."""
    text = text.rsplit("</turn_context>\n", 1)[-1]
    words = page.about_and_words(text)[1]
    with WRITING:
        JOURNAL.append({"type": "user_message", "data": {"text": text}})
        page.save("journal.json", JOURNAL)
    if "slowly" in words:
        threading.Event().wait()
    time.sleep(0.5)
    return "%s answers: %s" % (name, words)


class Socket(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


say = page.say


def cut(body, *more):
    said = say(body, *more)
    if "then %s loses power" % name in str(body.get("text")) and not page.load("cut.json", False):
        page.save("cut.json", True)
        os._exit(1)
    return said


page.say = cut
conversation = page.conversation
page.conversation = lambda: {k: v for k, v in conversation().items() if k != "moves" or not os.path.exists(os.path.join(home, "older"))}
page.offline = lambda: False
take_back = page.take_back
page.take_back = lambda turn: os.path.exists(os.path.join(home, "sure")) or take_back(turn)


def unless_broken(answer):
    def do(self):
        if os.path.exists(os.path.join(home, "broken")):
            return self.send_error(502)
        if engine and os.path.exists(os.path.join(home, "down")) and not engine.stdin.closed:
            engine.stdin.close()
            engine.wait()
        if self.command == "GET" and self.path.startswith("/api/talk"):
            time.sleep(page.load("slow", 0))
        answer(self)
    return do


page.Handler.do_GET, page.Handler.do_POST = unless_broken(page.Handler.do_GET), unless_broken(page.Handler.do_POST)
engine = None
if os.environ.get("OURO_V2"):
    import real_v2
    boot = subprocess.run(["sysctl", "-n", "kern.bootsessionuuid"], capture_output=True, text=True).stdout.strip()
    page.boot_id = lambda: boot
    engine = real_v2.start(os.environ["OURO_V2"], home, page.AGENTS, reply, boot)
else:
    page.AGENT_SOCKET = os.path.join(tempfile.mkdtemp(dir="/tmp"), "agent")  # a socket's address must be short
    threading.Thread(target=Socket(page.AGENT_SOCKET, Daemon).serve_forever, daemon=True).start()
server = page.serve(page.load("port.json", 0))
page.save("port.json", server.server_address[1])
page.wake()
print("http://127.0.0.1:%d" % server.server_address[1], flush=True)
server.serve_forever()
