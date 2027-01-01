#!/usr/bin/env python3
"""The app with made-up Macs, one in each state a person can meet, a still screen and a Housesitter that says little, on
http://127.0.0.1:<port> (default 4173; 0 for any free one), which it prints: for Ouro check and for looking at it. Only
here does it answer without Tailscale's sign-in, and anyone is the owner.
With --config '<json>', the sitter's config, its controls work a KVM (test/page-control.test.mjs: the fake one)."""
import base64
import hashlib
import importlib.util
import itertools
import json
import os
from pathlib import Path
import re
import signal
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
native_results = os.environ.get("HOUSESITTER_FIXTURE_RESULTS")
fixture_owner = os.environ.get("HOUSESITTER_FIXTURE_OWNER") or native_results
if fixture_owner:
    fields = ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_JOB", "GITHUB_SHA")
    fixture_context = {field: os.environ.get(field, "") for field in fields}
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or not all(fixture_context.values()):
        raise ValueError("Fixture ownership requires a complete GitHub-hosted job identity.")
    fixture_owner = Path(fixture_owner).resolve()
    fixture_owner.relative_to(Path(os.environ["RUNNER_TEMP"]).resolve())
    owner_file = fixture_owner / "page-sample-owner.log"
    if os.environ.get("HOUSESITTER_FIXTURE_FINISH") == "1":
        if not owner_file.exists():
            if (fixture_owner / "page-sample.log").exists() and (fixture_owner / "page-sample.log").stat().st_size:
                raise RuntimeError("The fixture failed before recording its process identity; retain page-sample.log.")
            print("No fixture was started; no process was signalled.")
            sys.exit()
        owned = json.loads(owner_file.read_text())
        if owned.get("context") != fixture_context or type(owned.get("pid")) is not int or owned["pid"] <= 0 or not isinstance(owned.get("identity"), str) or not owned["identity"]:
            raise ValueError("This fixture record does not belong to the current native job.")
        pid = owned["pid"]
        def observe():
            result = subprocess.run(["ps", "-p", str(pid), "-o", "lstart=", "-o", "command="], text=True, capture_output=True, timeout=5)
            if result.returncode:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return False
                raise RuntimeError("The fixture PID still exists, but its identity could not be observed.")
            if result.stdout.strip() != owned["identity"]:
                raise RuntimeError("The fixture PID was reused or belongs to another process.")
            return True
        signals = []
        try:
            indexes = sorted(fixture_owner.glob("**/native-metadata/index.json"))
            if native_results and indexes:
                records = [(path, json.loads(path.read_text())) for path in indexes]
                if any(not isinstance(value, dict) or not isinstance(value.get("bundle"), str) or not isinstance(value.get("cases"), list) for _, value in records):
                    raise ValueError("The completed native export has a malformed SDK index.")
                latest = max(records, key=lambda value: value[0].stat().st_mtime_ns)[0]
                (fixture_owner / "native-exports-complete.log").write_text(json.dumps({"metadata": str(latest)}))
                until = time.monotonic() + 5
                while observe() and time.monotonic() < until:
                    time.sleep(0.1)
                if observe():
                    raise TimeoutError("The fixture did not retire after all native exports completed.")
            elif native_results:
                raise RuntimeError("The native test phase produced no exported SDK index.")
        finally:
            for name, sig in (("TERM", signal.SIGTERM), ("KILL", signal.SIGKILL)):
                if not observe():
                    break
                os.kill(pid, sig)
                signals.append(name)
                until = time.monotonic() + 4
                while observe() and time.monotonic() < until:
                    time.sleep(0.1)
            absent = not observe()
            print("Fixture cleanup: " + json.dumps({"context": fixture_context, "pid": pid,
                "identity": owned["identity"], "signals": signals, "absent": absent}), flush=True)
            if not absent:
                raise RuntimeError("The owned fixture is still running after bounded cleanup.")
        sys.exit()
    fixture_owner.mkdir(parents=True, exist_ok=True)
    if owner_file.exists():
        raise RuntimeError("This native job already has a fixture process record; do not replace its ownership.")
    identity = subprocess.check_output(["ps", "-p", str(os.getpid()), "-o", "lstart=", "-o", "command="], text=True, timeout=5).strip()
    if not identity:
        raise RuntimeError("The fixture could not record its actual process start identity.")
    owner_file.write_text(json.dumps({"context": fixture_context, "pid": os.getpid(), "identity": identity}))
native_context = None
if native_results:
    fields = ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_JOB", "GITHUB_SHA")
    native_context = {field: os.environ.get(field, "") for field in fields}
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or not all(native_context.values()):
        raise ValueError("Native fixture lifetime requires a complete GitHub-hosted job identity.")
    native_results = Path(native_results).resolve()
    native_results.relative_to(Path(os.environ["RUNNER_TEMP"]).resolve())
    native_uid = str(uuid.UUID(os.environ["UDID"]))
    native_limit = int(os.environ["HOUSESITTER_FIXTURE_SECONDS"])
    if native_limit <= 0:
        raise ValueError("Native fixture lifetime must have a positive deadline.")
    native_began, native_clock = time.time(), time.monotonic()
    print("Native fixture started: " + json.dumps({
        "context": native_context, "udid": native_uid, "pid": os.getpid(),
        "started_at": native_began, "deadline": native_began + native_limit,
    }), file=sys.stderr, flush=True)
spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
page.socket.getfqdn = lambda host="": "localhost"  # a server asks for its own name, which macOS may stop with a dialog about the local network
page.HOME = tempfile.mkdtemp(prefix="page-sample-")
page.Handler.person = page.Handler.owner = lambda self: True
args = sys.argv[1:]
real = page.Handler.from_app
page.Handler.from_app = lambda self: self.headers.get("Origin", "").startswith("http://127.0.0.1:") or real(self)  # its own page in a browser, with no Tailscale in front
config = json.loads(args.pop(args.index("--config") + 1)) if "--config" in args else {}

now = int(time.time() * 1000)
wait_sample = json.loads(subprocess.check_output(
    ["node", os.path.join(ROOT, "scripts", "asked-waits-sample.mjs")], text=True,
    timeout=max(0.01, native_limit - time.monotonic() + native_clock) if native_context else None,
))
ago = lambda minutes: now - minutes * 60000
for name, value in {
    "state.json": {"plug_feeds": "studio-plug", "ledger": [
        {"at": ago(3 * 1440), "kind": "type_secret", "by": "ssh:builder", "prompt": "Allow the screen recorder in Privacy & Security", "result": "typed mac and Return"},
        {"at": ago(26 * 60), "kind": "unlock", "by": "boot-watch", "result": "typed the password"},
        {"at": ago(24), "kind": "notify", "state": "hung", "result": "posted 200"},
    ]},
    "config.json": {"name": "studio", "power": {"mac": "studio-plug"}, "about": {"name": "Studio", "kind": "personal", "agent": "Ada's agent"}, **config},
}.items():
    with open(os.path.join(page.HOME, name), "w") as f:
        json.dump(value, f)
if config:
    os.environ["HOUSESITTER_HOME"] = page.HOME
page.JOURNAL = os.path.join(page.HOME, "action-journal.jsonl")
with open(page.JOURNAL, "w") as f:
    for minutes, why in ((95, "Closing the update window it left open"), (1, "Checking whether the pointer still moves")):
        f.write(json.dumps({"ts": ago(minutes) / 1000, "started_ts": ago(minutes) / 1000 - 2, "tool": "sitter_click", "ok": True, "note": why}) + "\n")
page.check_in({"name": "MacBook Pro", "kind": "work", "sleeps": True}, "3", now - 9 * 3600000)
page.check_in({"name": "Garage mini", "kind": "personal", "agent": "Ada's agent", "takes": True}, "4", now - 40 * 60000)
frozen = {"name": "Garage mini", "kind": "personal", "agent": "Ada's agent", "word": "Frozen", "tone": "bad", "note": "It has power but isn't answering.", "at": now, "since": now - 40 * 60000}


def tell_asked(now):
    """What the owner asked for: something at each point, on Macs that say so now and one that went quiet."""
    job = lambda at=False, next=None: {"now": at, "next": next}
    part = lambda text, who=None, **more: dict({"text": text, "done": bool(more), "who": who}, **more)
    ask = lambda key, words, days, parts, waits=False: {"id": key, "words": words, "asked": ago(days * 1440), "changed": ago(30), "waits": waits, "parts": parts}
    own = [
        ask("paint", "Pick a colour for the garden shed and order the paint", 2, [part("Find three colours", at=ago(200)), part("Order the one you pick")], waits=True),
        ask("photos", "Put last summer's photos in one album, without the doubles", 3, [part("Find the doubles", at=ago(25)), part("Make the album", job(True)), part("Share it with the family")]),
        ask("bills", "Tell me when the power bill is in", 6, [part("Look for the bill every morning", job(next=now + 26 * 3600000))]),
        ask("recipes", "Scan grandma's recipe cards so I can search them", 9, [part("Scan the cards", by=ago(4 * 1440)), part("Make them searchable")]),
        dict(ask("fence", "Find out who mends the garden fence and get a price", 2, [part("Ask the neighbours", by=ago(600)), part("Get two prices"), part("Pick a day")]), working="this"),
        dict(ask("hedge", "Trim the hedge before the birds nest", 2, [part("Borrow the long shears")]), working="several"),
        ask("boiler", "Book someone to look at the boiler", 1, [part("Book a visit")]),
    ] + wait_sample["asks"]
    there = [ask("backup", "Check that the backups really open again", 4, [part("Open last week's backup", at=ago(90)), part("Do the same for the old laptop", job(True))]), dict(own[1], parts=[dict(p, who=None) for p in own[1]["parts"]])]
    away = [ask("trip", "Find a train to the coast for the long weekend", 5, [part("Compare the trains", by=ago(3 * 1440)), part("Hold two seats", job(True))])]
    page.check_in({"name": "Studio", "kind": "personal", "agent": "Ada's agent", "takes": True}, "5", now)
    for device, agent, asks, leave, at in (("5", "Ada's agent", own, [], now), ("2", "Build agent", there, [{"id": "leave", "tool": "shell", "until": now + 3600000}], now), ("4", "Ada's agent", away, [], ago(40)), ("1", "Build agent", [], [], now)):
        wrong = page.hear_asked({"agent": agent, "asks": asks, "leave": leave}, device, at)
        assert not wrong, wrong


def report():
    """Each says how it is every half minute, as real ones do, so they don't all go quiet a few minutes in."""
    while True:
        now = frozen["at"] = int(time.time() * 1000)
        page.save("status.json", {"state": "hung", "at": now, "since": ago(25), "obs": {"watts": 11.6, "plug_on": True}, "can": {"plug": True}})
        page.check_in({"name": "Mac mini", "kind": "work", "agent": "Build agent", "takes": True}, "1", now)
        page.check_in({"name": "Kitchen iMac with a rather long name", "kind": "personal", "agent": "Build agent", "takes": True, "problems": ["disk 3 GB free, below 20 GB"]}, "2", now)
        tell_asked(now)
        page.hear([{"kvm": "kvm-garage.example.ts.net", "online": True, "mac": frozen}, {"kvm": "kvm-new.example.ts.net", "online": True}], "kvm-studio.example.ts.net", now)
        reported.set()
        time.sleep(30)


reported = threading.Event()
threading.Thread(target=report, daemon=True).start()
reported.wait()


def listen(name, handler):
    """Serves one made-up socket of the KVM, in a folder with a name short enough for a socket."""
    path = os.path.join(tempfile.mkdtemp(prefix="p-", dir="/tmp"), name)
    unix = socketserver.ThreadingUnixStreamServer(path, handler)
    unix.daemon_threads = True
    threading.Thread(target=unix.serve_forever, daemon=True).start()
    return path


class Socket(socketserver.StreamRequestHandler):
    """A WebSocket of the KVM's."""
    def open(self):
        key = next(x.split(b": ")[1].strip() for x in iter(self.rfile.readline, b"\r\n") if x.lower().startswith(b"sec-websocket-key"))
        self.wfile.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n"
                         % base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest()))

    def send(self, kind, data):
        self.wfile.write(bytes([kind]) + (bytes([len(data)]) if len(data) < 126 else b"\x7e" + struct.pack(">H", len(data))) + data)


TOOK = [0]  # how often anything has reached for a Mac's keyboard and mouse


class Hands(Socket):
    """kvmd: it says it is there, and takes what comes."""
    def handle(self):
        TOOK[0] += 1
        self.open()
        self.send(0x81, b'{"event_type": "loop", "event": {}}')
        while self.connection.recv(65536):
            pass


class Video(Socket):
    """kvmd-media, with one frame: a key frame every second."""
    screen = "screen.h264"

    def handle(self):
        self.open()
        self.send(0x81, b'{"event_type": "media", "event": {"video": {"h264": {}}}}')
        with open(os.path.join(ROOT, "test", self.screen), "rb") as f:
            frame = b"\x01\x01" + f.read()
        try:
            while True:
                self.send(0x82, frame)
                time.sleep(1)
        except OSError:
            pass


SAID, SAYS = [], []
READS = threading.Event()  # cleared while a test keeps the agent from reading what is said during a long job
READS.set()
LATE, TOOK_LATE = threading.Event(), [0]


class Daemon(socketserver.StreamRequestHandler):
    """The agent's daemon: it hears you out, thinks for a moment, and has one answer."""
    def note(self, kind, turn, **data):
        SAID.append({"sequence": len(SAID) + 1, "turnId": turn, "type": kind, "occurredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "data": data})
        self.out(event=kind.replace("_", "."), turnId=turn)

    def out(self, **row):
        self.wfile.write(json.dumps(row).encode("utf-8") + b"\n")

    def handle(self):
        for raw in self.rfile:
            q = json.loads(raw)
            p = q["params"]
            result = {}
            if q["method"] == "session.load":
                result = {"events": [e for e in SAID if e["sequence"] > p.get("afterSequence", 0)][:p["limit"]], "lastSequence": len(SAID)}
            if q["method"] == "turn.say":
                SAYS.append(p)
                result = {"accepted": True}
            if q["method"] == "turn.start" and LATE.is_set():
                LATE.clear()
                time.sleep(3)
                TOOK_LATE[0] += 1
            self.out(id=q["id"], ok=True, result=result)
            if q["method"] == "turn.start":
                self.note("user_message", p["turnId"], text=p["message"])
                if "one by one" in p["message"]:  # a long job: ten Macs, a few seconds each, and it hears you before each
                    done, began = 0, time.time()
                    while not SAYS and time.time() - began < (40 if READS.is_set() else 300):
                        time.sleep(4)
                        done += 1
                    if SAYS and not READS.is_set():
                        READS.wait(300)  # until the test has seen it unread
                    elif SAYS:
                        time.sleep(4)  # or one said just before it looks is read before a person can see it unread
                    for said in SAYS:
                        self.note("user_message", p["turnId"], text=said["message"], messageId=said["messageId"])
                    del SAYS[:]
                    self.note("assistant_delivery", p["turnId"], text="Stopped. I had looked at %d of 10." % min(done, 10))
                    self.note("turn_completed", p["turnId"])
                    continue
                time.sleep(2)
                answer = "Studio froze at 9:16. It still has power, so I'm checking the network before I restart it."
                if "Tidy it up" in p["message"]:  # said of another Mac than the one beside this KVM
                    answer = "It's tidy: **7 windows** closed, and nothing deleted."
                if "in full" in p["message"]:
                    answer = LONG[3][1] + " That is all of it."  # words no older answer has, so a test can find this one
                self.note("assistant_delivery", p["turnId"], text=answer)
                self.note("turn_completed", p["turnId"])


page.VIDEO = listen("video", Video)
page.AGENT_SOCKET = listen("agent", Daemon)
page.AGENTS = tempfile.mkdtemp(prefix="page-agents-")
os.makedirs(os.path.join(page.AGENTS, "Housesitter.ouro"))
with open(os.path.join(page.AGENTS, "Housesitter.ouro", "agent.json"), "w") as f:
    json.dump({"enabled": True}, f)
stamp = lambda minutes: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ago(minutes) / 1000))
for slug, title, status, minutes, why in (
    ("room", "Making room for my own records", "processing", 12, "My disk was nearly full, and a full one stops me from keeping records."),
    ("cord", "Setting up the kitchen iMac", "blocked", 3 * 60, "It can't be restarted from here if it freezes.\n\nBlocker: Its power cord has to go in the smart plug."),
    ("clock", "Found out why the clock was wrong after a restart", "done", 26 * 60, "It said 1970, and the unlock depends on the right time."),
    ("camera", "Started looking after the garage Mac", "done", 5 * 1440, ""),
):
    os.makedirs(os.path.join(page.AGENTS, "Housesitter.ouro", "desk", "house", slug))
    with open(os.path.join(page.AGENTS, "Housesitter.ouro", "desk", "house", slug, "task.md"), "w") as f:
        f.write("---\ntitle: %s\nstatus: %s\ncreated: '%s'\nupdated: '%s'\n---\n\n%s\n" % (title, status, stamp(minutes + 30), stamp(minutes), why))
page.HANDS[:] = [config.get("kvmd_socket") or listen("hands", Hands), "admin", "Fake-admin-pw-1"]



class GarageVideo(Video):
    """Another Mac's screen, so a test can tell the two apart. Encoded as screen.h264 is, with B-frames declared, or a browser draws it
    two seconds sooner and the web page's rows change while it still loads."""
    screen = "screen-garage.h264"


GARAGE_VIDEO = listen("garage", GarageVideo)


class Garage(page.Handler):
    """The other KVM, at an address of its own that this page reaches as it would one on the tailnet."""
    def relay(self, path, *more):
        return super().relay(GARAGE_VIDEO if path == page.VIDEO else path, *more)

    def seen(self, owner):
        return {"macs": [dict(frozen, here=True, action=["power_cycle", "Restart"], housesitter="Housesitter")]}


garage = page.http.server.ThreadingHTTPServer(("127.0.0.1", 0), Garage)
threading.Thread(target=garage.serve_forever, daemon=True).start()
at = "http://127.0.0.1:%d" % garage.server_address[1]
page.CSP = page.CSP.replace("connect-src 'self'", "connect-src 'self' %s ws%s" % (at, at[4:]))
heard = page.kvm_macs
page.kvm_macs = lambda now: [dict(m, page=at + "/") if m["name"] == frozen["name"] else m for m in heard(now)]


def house(port, *macs, guest=False):
    """A house of its own for the app's pictures: its first Mac's KVM is at `port`, and every other Mac's at one of its own,
    unless nothing answers there or the Mac has no KVM. To a `guest`, who isn't their owner, no KVM says what may be done."""
    def tell(at, rows):
        class Kvm(page.Handler):
            def seen(self, owner):
                now = int(time.time() * 1000)
                return {"macs": [dict(m, at=now) for m in rows()]}

            def do_GET(self):  # nothing was asked for here
                return self.answer(200, {"macs": []}) if self.path == "/api/asked" else super().do_GET()
        kvm = page.http.server.ThreadingHTTPServer(("127.0.0.1", at), Kvm)
        threading.Thread(target=kvm.serve_forever, daemon=True).start()
        return "http://127.0.0.1:%d/" % kvm.server_address[1]

    def own(m):
        seen = dict({k: v for k, v in m.items() if k != "kvm"}, here=True)
        return seen if guest else dict(seen, action=["power_cycle", "Restart"] if m["word"] == "Frozen" else None, housesitter="Housesitter")

    rows = [own(macs[0])]
    for m in macs[1:]:
        kvm = m.pop("kvm")
        rows.append(dict(m, page="http://127.0.0.1:9/" if kvm == "gone" else tell(0, lambda m=m: [own(m)])) if kvm else m)
    tell(port, lambda: rows)


def mac(name, agent, word="Awake", tone="good", kind="personal", kvm="here", **more):
    return dict({"name": name, "agent": agent, "kind": kind, "word": word, "tone": tone, "note": None, "kvm": kvm}, **more)


def existing_macs():
    """The windows a pair of already-installed Macs get, not names chosen by the test."""
    sample = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sample)
    records = subprocess.check_output(
        ["node", os.path.join(ROOT, "test", "fixtures", "existing-macs.mjs")],
        timeout=min(50, max(0.01, native_limit - time.monotonic() + native_clock)) if native_context else 50,
    )
    for line in records.splitlines():
        body = json.loads(line)
        sample.HOME = tempfile.mkdtemp(prefix="existing-mac-")
        sample.save("config.json", {"name": body["agent"].lower() + "-mini", "about": {"agent": body["agent"], "kind": body["kind"]}})
        sample.save("status.json", {"state": "healthy", "at": now})
        error = sample.check_in(body, "sample", now)
        if error:
            raise ValueError(error)
        window, = sample.macs(now)
        yield dict(window, kvm="here")


if not config and args[:1] != ["0"]:  # on any free port others may run beside it, and these ports are fixed. Houses of one, two, three and five windows, named as real Macs are
    ADA, GRACE = mac("Ada's Mac mini", "Ada"), mac("Mac mini", "Grace", kind="work")
    LAPTOP = mac("Ada's old MacBook", "Ada", kvm=None)
    house(4181, dict(ADA))
    house(4182, dict(ADA), dict(GRACE), dict(LAPTOP))
    house(4183, dict(ADA), dict(GRACE), mac("Mac mini", "Evangeline", kvm="gone"))  # a long name
    house(4184, *existing_macs())
    house(4185, dict(ADA), dict(GRACE), mac("Studio", "Ada", "Frozen", "bad", note="It has power but isn't answering.", since=ago(40)),
          mac("Attic Mac", "Ada", kvm="gone"), mac("Kitchen iMac", "Grace"), dict(LAPTOP, word="Needs a look", tone="warn", note="Disk 3 GB free, below 20 GB."))
    house(4186, dict(ADA), dict(GRACE, plug={"on": False, "mac": True}))  # well by its own word, with its plug off
    house(4187, dict(ADA), guest=True)
    house(4193, mac("Studio", "Ada", "Frozen", "bad", since=ago(40)), mac("Attic", "Ada", "Off", "bad"),
          mac("Garage", "Grace", "Needs a look", "bad"), {"name": "kvm-new", "word": "No Mac yet", "tone": "warn", "kvm": None})

LONG = (  # as agents write: long, and in Markdown
    (None, "how's everything today?"),
    (None, "Two of your four Macs need something.\n\n**Garage mini** is frozen. It has power but hasn't answered since 9:16.\n\n**Kitchen iMac with a rather long name** is nearly full: 3 GB free. The biggest folders are:\n- `~/Library/Caches` with 41 GB\n- `~/Movies/Old projects` with 28 GB\n- `~/Downloads` with 12 GB\n\nStudio and MacBook Pro are fine.\n\n| Mac | Free | Up for |\n|---|--:|---|\n| Studio | 412 GB | 9 days |\n| MacBook Pro | 88 GB | since you last closed its lid, on Tuesday night |"),
    ("Studio", "can you tidy the desktop and tell me what you did?"),
    (None, "Done. On Studio I:\n\n1. Closed the update window that was left open\n2. Dismissed 7 notifications\n3. Moved nothing: the 14 files on the desktop are yours, so I left them\n\n### What I need from you\nThe screen recorder still asks for permission. Open **System Settings → Privacy & Security → Screen Recording** and turn it on, or [read how](https://support.apple.com/guide/mac-help/mchld6aa7d23/mac).\n\nTo check it yourself:\n```\nhousesitter status studio --verbose | grep recorder\n```\nNothing else changed: no settings touched, no apps quit."),
    (None, "and **exactly** what you did to me"),
    (None, "Nothing: I only touched the Mac."),
    ("Mac mini", "hello! is the build stuck? it's been a while :)"),
    (None, "The build isn't stuck: it has done 28 of its 40 steps, and the slowest one is behind it. I'll write here when it's done, or if it stops, and say what it stopped on."),
)


def chat(rows):
    """Puts a conversation there, as if it had been going on all day."""
    del SAID[:], SAYS[:]
    LATE.clear()
    TOOK_LATE[0] = 0
    for i, (about, text) in enumerate(rows):
        me, turn = i % 2 == 0, "sample-%d" % (i // 2)
        at = stamp((len(rows) - i // 2 * 2) * 47 - i % 2)
        SAID.append({"sequence": len(SAID) + 1, "turnId": turn, "type": "user_message" if me else "assistant_delivery", "occurredAt": at, "data": {"text": page.asked(text, about) if me else text}})
        if not me:
            SAID.append({"sequence": len(SAID) + 1, "turnId": turn, "type": "turn_completed", "occurredAt": at, "data": {}})


answer, BUSY, ASKED, TELLS = page.Handler.do_GET, [0.0], [None], threading.Event()
TELLS.set()
UNSURE = threading.Event()
checks = itertools.count(1)


def get(self):
    """Addresses for tests: how often a Mac's hands were reached for, how many seconds ago the Macs were asked for, a KVM too
    busy to give its conversation for 15 s, a conversation that is long, or not begun, answers that arrive all at
    once, and an agent that reads what is said during its next long job only once `/sample/reads` is asked for. After `/sample/macs/hold` no KVM says how its Mac is until
    `/sample/macs/go`, and after `/sample/macs/unsure` none can check who asks until `/sample/macs/sure`. `/sample/push/<simulator>/<how>` sends that simulator the notification of an answer, which a UI test
    can't: only the Mac has `simctl`. After `/sample/late` the next message
    that begins a job is taken 3 s after it is sent, and `/sample/took-late` says how many were; `/sample/chat` and `/sample/chat/long` start both over."""
    if self.path in ("/sample/macs/hold", "/sample/macs/go"):
        (TELLS.set if self.path.endswith("go") else TELLS.clear)()
        return self.answer(200, {"ok": True})
    if self.path in ("/sample/macs/unsure", "/sample/macs/sure"):
        (UNSURE.set if self.path.endswith("unsure") else UNSURE.clear)()
        return self.answer(200, {"ok": True})
    if self.path in ("/sample/unread", "/sample/reads"):
        (READS.set if self.path.endswith("reads") else READS.clear)()
        return self.answer(200, {"ok": True})
    if self.path in ("/sample/chat/long", "/sample/chat/new"):
        chat(LONG if self.path.endswith("long") else ())
        return self.answer(200, {"ok": True})
    if self.path == "/sample/chat/brief":  # so short that all the phone opens with may fit on its screen
        chat([(None, "Word %d" % i) for i in range(40)])
        return self.answer(200, {"ok": True})
    if self.path in ("/sample/chat/8", "/sample/chat/264"):
        # 33 copies use 396 of the 400 events the page reads. Even two visits to the same size must
        # end differently: the phone can show the last 60 saved messages while the rest are coming.
        rows = tuple((None, text) for _, text in LONG) * (33 if self.path.endswith("/264") else 1)
        check = next(checks)
        first, latest = "Start check number %d." % check, "Studio answered check number %d." % check
        earlier = "I checked the network for message %d." % check
        if len(rows) > 8:
            rows = rows[:-13] + ((None, earlier),) + rows[-12:]
        chat(((None, first),) + rows[1:-1] + ((None, latest),))
        return self.answer(200, {"first": first, "latest": latest, "earlier": earlier})
    if self.path.startswith("/sample/arrive/"):
        for n in range(1, int(self.path.rsplit("/", 1)[1]) + 1):
            turn, at = "arrival-%d" % len(SAID), stamp(0)
            SAID.append({"sequence": len(SAID) + 1, "turnId": turn, "type": "assistant_delivery", "occurredAt": at, "data": {"text": "Arrival number %d." % n}})
            SAID.append({"sequence": len(SAID) + 1, "turnId": turn, "type": "turn_completed", "occurredAt": at, "data": {}})
        return self.answer(200, {"ok": True})
    if self.path == "/sample/hands":
        return self.answer(200, {"took": TOOK[0]})
    push = re.fullmatch(r"/sample/push/([0-9A-F-]{36})/([a-z-]+)", self.path)
    if push:
        words = {"aps": {"alert": {"title": "Housesitter", "body": "Answered while the app was " + push[2].replace("-", " ")}}, "kind": "answer", "turn": "sample-1"}
        sent = subprocess.run(["xcrun", "simctl", "push", push[1], "bot.ouro.housesitter", "-"], input=json.dumps(words), capture_output=True, text=True)
        return self.answer(200, {"ok": sent.returncode == 0, "said": sent.stderr.strip()})
    if self.path == "/sample/asked":
        return self.answer(200, {"macs_asked_for_seconds_ago": ASKED[0] and round(time.time() - ASKED[0], 1)})
    if self.path == "/api/macs":
        ASKED[0] = time.time()
        TELLS.wait(120)
        if UNSURE.is_set():
            return self.answer(503, {"error": "Can't check your identity with Tailscale. Try again in a moment."})
    if self.path == "/sample/late":
        LATE.set()
        return self.answer(200, {"ok": True})
    if self.path == "/sample/took-late":
        return self.answer(200, {"late": TOOK_LATE[0]})
    if self.path == "/sample/busy":
        BUSY[0] = time.time() + 15
        return self.answer(200, {"ok": True})
    if self.path == "/api/talk":
        time.sleep(max(0, BUSY[0] - time.time()))
    answer(self)


page.Handler.do_GET = get

server = page.serve(int(args[0]) if args and args[0].isdigit() else 4173)
print("http://127.0.0.1:%d" % server.server_address[1], flush=True)
native_finished = {}
if native_context:
    def finish_native_fixture():
        try:
            while time.monotonic() - native_clock < native_limit:
                complete = native_results / "native-exports-complete.log"
                if complete.exists():
                    index_path = Path(json.loads(complete.read_text())["metadata"])
                    index_path.resolve().relative_to(native_results)
                    index = json.loads(index_path.read_text())
                    if not isinstance(index, dict) or not isinstance(index.get("bundle"), str) or not index["bundle"] or not isinstance(index.get("cases"), list):
                        raise ValueError("Native fixture received a malformed native result index.")
                    native_finished.update(status="stopped", metadata=str(index_path), reason="native tests exported")
                    return
                time.sleep(0.2)
            raise TimeoutError("Native fixture reached its deadline without exported test results.")
        except (OSError, ValueError, TimeoutError) as error:
            native_finished.update(status="failed", error=str(error))
        finally:
            server.shutdown()

    threading.Thread(target=finish_native_fixture, daemon=True).start()
try:
    server.serve_forever()
finally:
    server.server_close()
if native_context:
    print("Native fixture: " + json.dumps({
        **native_finished, "context": native_context, "udid": native_uid, "pid": os.getpid(),
        "started_at": native_began, "completed_at": time.time(),
    }), file=sys.stderr, flush=True)
    if native_finished["status"] != "stopped":
        raise RuntimeError(native_finished["error"])
