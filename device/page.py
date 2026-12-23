#!/usr/bin/env python3
"""The fleet page: every Mac on one screen, served by each KVM to your phone over Tailscale.

The sitter starts this and starts it again if it ends (keep_page in sitter.py), so a fault here never stops the sitter.
It listens on loopback only. `tailscale serve` puts it at https://<this KVM>:8443 with a certificate, and adds the
identity header of the person asking; a request without one is refused. Python 3 standard library only.

Reading is for anyone signed in to the tailnet. The screen and the controls are for the KVM's owner (config.json's
"owner"), on a phone or tablet: every Mac's agents carry the same sign-in as the person, on a Mac.

What it knows: this KVM's own Mac, from the sitter's status.json, and the Macs that check in (`housesitter fleet
check-in`, every minute), one record for each tailnet device, kept in macs.json. A KVM never asks another device for
anything: each Mac also says which KVMs it sees on the tailnet and what their pages say, kept in kvms.json."""
import http.server
import json
import math
import os
import re
import subprocess
import sys
import threading
import time

HOME = os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")
FILES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "page")
PORT = 8787
HTTPS_PORT = 8443
QUIET_MS = 5 * 60000  # the sitter and the Macs both report every minute
GONE_MS = 30 * 86400000  # a Mac that is never seen again leaves the page
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
SAVING = threading.Lock()
TURN = threading.Lock()  # one sitter process at a time: this KVM has 1 GB of memory

# The watchdog's states (src/watchdog.mjs) in a person's words: what to call it, how it reads, and what to know.
WORDS = {
    "healthy": ("Awake", "good", None),
    "degraded": ("Needs a look", "warn", "Its screen is alive, but something on it isn't answering."),
    "filevault": ("Waiting for its password", "warn", None),
    "hung": ("Frozen", "bad", "It has power but isn't answering."),
    "off": ("Off", "bad", None),
    "down": ("Not answering", "bad", None),
    "awaited": ("Not plugged in yet", "warn", "Its KVM is ready and waiting for the Mac's cables."),
    "unknown": ("Can't tell", "warn", "Its KVM can't see it right now."),
}

NO_KVM = "Its KVM isn't answering."
FACTS = ("name", "kind", "agent", "word", "tone", "note", "at", "watts", "since")  # what one KVM's page passes on about its Mac


def load(name, default):
    try:
        with open(os.path.join(HOME, name)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def action(s):
    """The one thing this Mac needs a person to start, as (op, the button's word), or None."""
    can, state = s.get("can") or {}, s.get("state")
    power = can.get("plug") or can.get("fingerbot")
    if s.get("setup"):
        return None
    if state == "filevault" or (s.get("obs") or {}).get("screen") == "login":
        return ("unlock", "Unlock") if s.get("password") in ("verified", "trial") else None
    return ("power_cycle", "Restart") if state == "hung" and power else ("power_on", "Turn on") if state == "off" and power else None


def own_mac(now):
    """This KVM's Mac, as the sitter last saw it."""
    cfg, s = load("config.json", {}), load("status.json", {})
    about, setup = cfg.get("about") or {}, s.get("setup")
    at = s.get("at") or 0
    word, tone, note = WORDS.get(s.get("state"), WORDS["unknown"])
    if now - at > QUIET_MS:
        word, tone, note = "No news", "bad", "Its KVM is up, but the sitter on it has stopped looking."
    elif setup:
        word, tone, note = "Being set up", "good", None
    return {"name": (setup or {}).get("mac") or about.get("name") or cfg.get("name", "Mac"),
            "kind": about.get("kind"), "agent": about.get("agent"), "word": word, "tone": tone, "note": note, "at": at,
            "watts": (s.get("obs") or {}).get("watts"), "since": None if setup or tone == "good" else at if word == "No news" else s.get("since"), "action": None if word == "No news" else action(s)}


def sentences(problems):
    return " ".join(p[0].upper() + p[1:] + "." for p in problems)


def other_macs(now):
    out = []
    for m in load("macs.json", {}).values():
        quiet = now - m["at"] > QUIET_MS
        problems = m.get("problems") or []
        if quiet and m.get("sleeps"):
            word, tone, note = "Asleep or off", "quiet", None
        elif quiet:
            word, tone, note = "Not answering", "bad", "It has stopped checking in."
        elif problems:
            word, tone, note = "Needs a look", "warn", sentences(problems)
        else:
            word, tone, note = "Awake", "good", None
        out.append({"name": m["name"], "kind": m.get("kind"), "agent": m.get("agent"), "word": word, "tone": tone, "note": note, "at": m["at"], "problems": [] if quiet else problems})
    return out


def kvm_macs(now):
    """The other KVMs on the tailnet, each as the Mac on it. `page` is where that Mac's own controls are."""
    out = []
    for kvm, k in load("kvms.json", {}).items():
        m = k["mac"]
        if m and now - k["read"] <= QUIET_MS:
            out.append(dict(m, page="https://%s:%d/" % (kvm, HTTPS_PORT)))
        elif m:
            out.append(dict(m, word="No news", tone="bad", note=NO_KVM if now - k["listed"] <= QUIET_MS else "No Mac has passed on what its KVM sees.", since=None, watts=None))
        elif k["online"]:
            out.append({"name": kvm.split(".")[0], "word": "No Mac yet", "tone": "warn", "note": "This KVM is on your tailnet. If it's new, ask your agent to set up the Mac it's plugged into.", "at": k["listed"]})
    return out


def macs(now=None):
    """Every Mac this KVM knows of, the ones that need a person first."""
    now = now or int(time.time() * 1000)
    order = {"bad": 0, "warn": 1, "good": 2, "quiet": 3}
    out = [own_mac(now)] + kvm_macs(now)
    seen = list(out)
    for m in other_macs(now):
        problems = m.pop("problems")
        same = [k for k in seen if k["name"] == m["name"]]
        kvm = same[0] if len(same) == 1 else None
        if not kvm:
            out.append(m)
        elif problems and kvm["tone"] == "good":  # its KVM sees it awake; the Mac itself says what is wrong inside
            kvm.update(word="Needs a look", tone="warn", note=sentences(problems))
        elif kvm["note"] == NO_KVM and m["word"] in ("Awake", "Needs a look"):  # the Mac is fine without its KVM
            kvm.update(word=m["word"], tone="warn", at=m["at"], note=sentences(problems + [NO_KVM[:-1]]))
    return sorted(out, key=lambda m: (order[m["tone"]], m["name"].lower()))


def line(v, most):
    return isinstance(v, str) and 0 < len(v) <= most and v.isprintable()


def not_json(word):
    raise ValueError(word)  # NaN and Infinity: Python reads them, but the phone's JSON.parse stops at them


def number(v):
    return v is None or type(v) in (int, float) and math.isfinite(v)


def hear(kvms, here, now):
    """The KVMs one Mac sees on this tailnet, and what their pages said. Another Mac may see more, or reach one this Mac
    can't, so a good reading stands until it is old, and a KVM leaves once no Mac has listed it for as long. What was last
    said of its Mac is kept while a KVM is silent. `here` is this KVM's own address, left out."""
    tailnet = here.partition(".")[2]
    known = {kvm: k for kvm, k in load("kvms.json", {}).items() if now - k["listed"] <= QUIET_MS}
    for k in kvms if isinstance(kvms, list) else []:
        kvm = k.get("kvm") if isinstance(k, dict) else None
        if not tailnet or not isinstance(kvm, str) or not re.fullmatch(r"[a-z0-9-]+\." + re.escape(tailnet), kvm) or kvm == here:
            continue
        m, it = k.get("mac"), known.setdefault(kvm, {"read": 0, "mac": None})
        it.update(listed=now, online=k.get("online") is True)
        if isinstance(m, dict) and line(m.get("name"), 64) and m.get("kind") in (None, "personal", "work") and m.get("tone") in ("good", "warn", "bad") and line(m.get("word"), 64) \
                and all(m.get(f) is None or line(m[f], 1000) for f in ("agent", "note")) and number(m.get("watts")) and number(m.get("since")) and type(m.get("at")) is int:
            it.update(read=now, mac={f: m.get(f) for f in FACTS})
    save("kvms.json", known)


def save(name, value):
    path = os.path.join(HOME, name)
    with open(path + ".new", "w") as f:
        json.dump(value, f)
    os.replace(path + ".new", path)


def check_in(body, device, now=None, here=""):
    """The Mac at this tailnet address says it's here, or that it's leaving. Returns None, or what is wrong with what it sent."""
    now = now or int(time.time() * 1000)
    if not isinstance(body, dict) or not line(body.get("name"), 64):
        return "name: the Mac's name, one line up to 64 characters"
    if body.get("kind") not in (None, "personal", "work"):
        return "kind: personal or work"
    if body.get("agent") is not None and not line(body["agent"], 64):
        return "agent: one line up to 64 characters"
    problems = body.get("problems") or []
    if not isinstance(problems, list) or not all(line(p, 300) for p in problems):
        return "problems: a list of sentences, each up to 300 characters"
    with SAVING:
        known = {k: v for k, v in load("macs.json", {}).items() if now - v["at"] < GONE_MS}
        known[device] = {"at": now, "name": body["name"], "kind": body.get("kind"), "agent": body.get("agent"), "sleeps": body.get("sleeps") is True, "problems": problems}
        if body.get("gone") is True:
            del known[device]
        save("macs.json", known)
        if "kvms" in body:
            hear(body["kvms"], here, now)
    return None


def may_control(login, address, run=subprocess.run):
    """Is this the owner, on a phone or tablet? Tailscale answers for the address: whose device it is, and its system."""
    owner = load("config.json", {}).get("owner")
    if not owner or login != owner or not re.fullmatch(r"[0-9a-fA-F.:]+", address or ""):
        return False
    try:
        who = json.loads(run(["tailscale", "whois", "--json", address], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10).stdout)
        return who["UserProfile"]["LoginName"] == owner and who["Node"]["Hostinfo"]["OS"] in ("iOS", "android")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return False


# What the sitter says (device/sitter.py), in words for a phone.
SAID = (
    ("desktop is back", "Unlocked."),
    ("no password prompt", "There's no password field on its screen that it knows."),
    ("typed the password", "Password typed. It may still be starting."),
    ("already at the desktop", "It's already unlocked."),
    ("budget used", "Not done: it was restarted too recently, or too often today."),
    ("switched on less than", "Not done: it was turned on a few minutes ago. Give it time to start."),
    ("still moving", "Not restarted: it doesn't look frozen."),
    ("still answers on the network", "Not done: it still answers on the network, so it's running."),
    ("only a frozen desktop", "Not restarted: its screen isn't a frozen desktop. It may be starting, updating or waiting for its password."),
    ("is booting", "Not restarted: it's already starting."),
    ("nothing confirms the hang", "Not restarted: nothing but its picture says it's frozen."),
    ("still sees a picture", "Not turned on: it already shows a picture."),
    ("setup mode", "Not done: a Mac is being set up on this KVM."),
)
LONG = {"unlock": None, "power_cycle": "Its power went off and on. It's starting.", "power_on": "Its power is on. It's starting."}
JOB = {}  # the one long action under way ("doing"), or how the last one ended ("did")


def in_words(op, rep):
    text = str(rep.get("result"))
    return next((say for part, say in SAID if part in text), LONG.get(op) if rep.get("ok") else "It didn't work: %s." % text.rstrip("."))


def do(cmd, start=lambda work: threading.Thread(target=work).start()):
    """One command from the phone. Unlock, restart and turn on take longer than a phone stays awake, so they run here
    whoever is still looking: every answer says what is under way, then how it ended. Meanwhile nothing else is done."""
    op = cmd.get("op")
    with TURN:
        if not JOB.get("doing") and op in LONG:
            JOB.update(doing=op)

            def work():
                rep = ask_sitter(cmd)
                JOB.update(doing=None, did={"text": in_words(op, rep), "at": int(time.time() * 1000)})
            start(work)
        if JOB.get("doing"):
            return {"ok": op in (None, JOB["doing"]), "doing": JOB["doing"]}
        rep = ask_sitter(cmd)
    did = JOB.get("did")
    return dict(rep, result=None if rep.get("ok") else in_words(op, rep), did=dict(did, ago=int(time.time() * 1000) - did["at"]) if did else None)


def ask_sitter(cmd):
    """One command to the sitter, in a process of its own. It has no time limit here: a restart looks at the screen for two
    minutes first, and cutting it off halfway could leave the plug off."""
    try:
        r = subprocess.run([sys.executable, "-B", os.path.join(os.path.dirname(os.path.abspath(__file__)), "sitter.py"), "page"],
                           input=json.dumps(cmd).encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        return json.loads(r.stdout)
    except (OSError, ValueError):
        return {"ok": False, "result": "the sitter gave no answer"}


def page_files(root=FILES):
    """Every file the page may serve, by its address. Nothing else on this KVM has an address."""
    out = {}
    for d, _, names in os.walk(root):
        for n in names:
            p = os.path.join(d, n)
            if os.path.splitext(n)[1] in TYPES:
                out["/" + os.path.relpath(p, root).replace(os.sep, "/")] = p
    out["/"] = out.get("/index.html")
    return out


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, *a):
        pass

    def answer(self, code, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(code)
        for k, v in (("Content-Type", kind), ("Content-Length", str(len(data))), ("Cache-Control", "no-store"), ("Content-Security-Policy", CSP),
                     ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer")):
            self.send_header(k, v)
        if self.close_connection:  # say so, or the next request goes out on a connection that is closing and is lost
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def person(self):
        """Who `tailscale serve` says is asking. It strips this header from what a client sends, so it can't be forged from
        the tailnet, and a tagged device (another KVM) has none."""
        if self.headers.get("Tailscale-User-Login"):
            return True
        self.close_connection = True
        self.answer(403, {"error": "Open this page over Tailscale, signed in as a person."})
        return False

    def owner(self):
        return may_control(self.headers.get("Tailscale-User-Login"), self.headers.get("X-Forwarded-For"))

    def seen(self):
        """The Macs, with this KVM's own marked for the person who may control it."""
        out = {"macs": macs()}
        owner = self.owner()
        for m in out["macs"]:
            if not owner:
                m.pop("action", None)
            elif "action" in m:
                m["doing"] = JOB.get("doing")
        return out

    def do_GET(self):
        if not self.person():
            return
        path = self.path.split("?")[0]
        if path == "/api/macs":
            return self.answer(200, dict(self.seen(), own={f: v for f, v in own_mac(int(time.time() * 1000)).items() if f in FACTS}))
        file = self.server.files.get(path)
        if not file:
            return self.answer(404, {"error": "no such page"})
        with open(file, "rb") as f:
            data = f.read()
        if path in ("/", "/index.html"):  # what it knows comes with the page, so the first thing drawn is the Macs
            data = data.replace(b"{{macs}}", json.dumps(self.seen()).replace("<", "\\u003c").encode("utf-8"))
        self.answer(200, data, TYPES[os.path.splitext(file)[1]])

    def do_POST(self):
        self.close_connection = True
        if not self.person():
            return
        # A browser always sends Origin with a POST. Control comes from this page alone; Macs check in from the command
        # line, so any page doing that is refused.
        origin = self.headers.get("Origin")
        if self.path == "/api/do":
            if origin != "https://%s" % self.headers.get("X-Forwarded-Host") or not self.owner():
                return self.answer(403, {"error": "Control is for this KVM's owner, on a phone or tablet."})
        elif self.path != "/api/check-in":
            return self.answer(404, {"error": "no such page"})
        elif origin:
            return self.answer(403, {"error": "not from a web page"})
        try:
            size = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(size), parse_constant=not_json) if 0 <= size <= 65536 else None
            if self.path == "/api/do" and isinstance(body, dict):
                return self.answer(200, do(body))
            # Tailscale sets X-Forwarded-For to the caller's tailnet address, whatever the client sent.
            wrong = check_in(body, self.headers.get("X-Forwarded-For", ""), here=self.headers.get("X-Forwarded-Host", "").partition(":")[0])
        except (ValueError, RecursionError):
            wrong = "the body must be JSON"
        self.answer(400 if wrong else 200, {"error": wrong} if wrong else {"ok": True})


class Server(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        pass  # a phone that left mid-answer is not worth a line in page.log


def serve(port=PORT):
    s = Server(("127.0.0.1", port), Handler)
    s.daemon_threads = True
    s.files = page_files()
    return s


def share(run=subprocess.run):
    """Put the page on the tailnet. Returns None, or why not: with HTTPS off, Tailscale prints a link to turn it on and waits."""
    try:
        r = run(["tailscale", "serve", "--bg", "--https=%d" % HTTPS_PORT, "http://127.0.0.1:%d" % PORT], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        said, ok = r.stdout, r.returncode == 0
    except subprocess.TimeoutExpired as e:
        said, ok = e.stdout or b"no answer in 30 s", False
    except OSError as e:
        said, ok = str(e).encode("utf-8"), False
    return None if ok else said.decode("utf-8", "replace").strip()[:300] or "no reason given"


def main():
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("1000")  # if the KVM runs out of memory, this goes first
    except OSError:
        pass
    s = serve()
    why = share()
    if why:
        print("page: tailscale serve failed: %s" % why, file=sys.stderr)
        return 1
    parent = os.getppid()

    def with_sitter():
        while os.getppid() == parent:
            time.sleep(5)
        os._exit(0)  # the sitter that started it is gone; the next one starts its own
    threading.Thread(target=with_sitter, daemon=True).start()
    s.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
