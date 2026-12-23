#!/usr/bin/env python3
"""The fleet page: every Mac on one screen, served by each KVM to your phone over Tailscale.

The sitter starts this and starts it again if it ends (keep_page in sitter.py), so a fault here never stops the sitter.
It listens on loopback only. `tailscale serve` puts it at https://<this KVM>:8443 with a certificate, and adds the
identity header of the person asking; a request without one is refused. Python 3 standard library only.

What it knows: this KVM's own Mac, from the sitter's status.json, and the Macs that check in (`housesitter fleet
check-in`, every minute), kept in macs.json. A KVM never asks another device for anything."""
import http.server
import json
import os
import subprocess
import sys
import threading
import time

HOME = os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")
FILES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "page")
PORT = 8787
HTTPS_PORT = 8443
QUIET_MS = 5 * 60000  # the sitter and the Macs both report every minute
GONE_MS = 30 * 86400000  # a renamed or retired Mac leaves the page
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
SAVING = threading.Lock()

# The watchdog's states (src/watchdog.mjs) in a person's words: what to call it, how it reads, and what to know.
WORDS = {
    "healthy": ("Awake", "good", None),
    "degraded": ("Needs a look", "warn", "Its screen is alive, but something on it isn't answering."),
    "filevault": ("Waiting for its password", "warn", None),
    "hung": ("Frozen", "bad", "It has power but isn't answering."),
    "off": ("Off", "bad", None),
    "down": ("Not answering", "bad", None),
    "unknown": ("Can't tell", "warn", "Its KVM can't see it right now."),
}


def load(name, default):
    try:
        with open(os.path.join(HOME, name)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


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
            "watts": (s.get("obs") or {}).get("watts")}


def other_macs(now):
    out = []
    for name, m in load("macs.json", {}).items():
        quiet = now - m["at"] > QUIET_MS
        problems = m.get("problems") or []
        if quiet and m.get("laptop"):
            word, tone, note = "Asleep or off", "quiet", None
        elif quiet:
            word, tone, note = "Not answering", "bad", "It has stopped checking in, and it has no KVM to look through."
        elif problems:
            word, tone, note = "Needs a look", "warn", " ".join(p[0].upper() + p[1:] + "." for p in problems)
        else:
            word, tone, note = "Awake", "good", None
        out.append({"name": name, "kind": m.get("kind"), "agent": m.get("agent"), "word": word, "tone": tone, "note": note, "at": m["at"]})
    return out


def macs(now=None):
    """Every Mac this KVM knows of, the ones that need a person first."""
    now = now or int(time.time() * 1000)
    order = {"bad": 0, "warn": 1, "good": 2, "quiet": 3}
    return sorted([own_mac(now)] + other_macs(now), key=lambda m: (order[m["tone"]], m["name"].lower()))


def check_in(body, now=None):
    """A Mac says it's here. Returns None, or what is wrong with what it sent."""
    now = now or int(time.time() * 1000)

    def line(v, most):
        return isinstance(v, str) and 0 < len(v) <= most and v.isprintable()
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
        known[body["name"]] = {"at": now, "kind": body.get("kind"), "agent": body.get("agent"), "laptop": body.get("laptop") is True, "problems": problems}
        path = os.path.join(HOME, "macs.json")
        with open(path + ".new", "w") as f:
            json.dump(known, f)
        os.replace(path + ".new", path)
    return None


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

    def do_GET(self):
        if not self.person():
            return
        path = self.path.split("?")[0]
        if path == "/api/macs":
            return self.answer(200, {"macs": macs()})
        file = self.server.files.get(path)
        if not file:
            return self.answer(404, {"error": "no such page"})
        with open(file, "rb") as f:
            data = f.read()
        if path in ("/", "/index.html"):  # what it knows comes with the page, so the first thing drawn is the Macs
            data = data.replace(b"{{macs}}", json.dumps({"macs": macs()}).replace("<", "\\u003c").encode("utf-8"))
        self.answer(200, data, TYPES[os.path.splitext(file)[1]])

    def do_POST(self):
        self.close_connection = True
        if not self.person():
            return
        # A browser always sends Origin with a POST. Macs check in from the command line, so any page doing it is refused.
        if self.headers.get("Origin"):
            return self.answer(403, {"error": "not from a web page"})
        if self.path != "/api/check-in":
            return self.answer(404, {"error": "no such page"})
        try:
            size = int(self.headers.get("Content-Length") or 0)
            wrong = check_in(json.loads(self.rfile.read(size))) if size <= 65536 else "too long"
        except ValueError:
            wrong = "the body must be JSON"
        self.answer(400 if wrong else 200, {"error": wrong} if wrong else {"ok": True})


def serve(port=PORT):
    s = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    s.daemon_threads = True
    s.files = page_files()
    return s


def main():
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("1000")  # if the KVM runs out of memory, this goes first
    except OSError:
        pass
    s = serve()
    r = subprocess.run(["tailscale", "serve", "--bg", "--https=%d" % HTTPS_PORT, "http://127.0.0.1:%d" % PORT], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    if r.returncode:
        print("page: tailscale serve failed: %s" % (r.stderr or r.stdout).strip()[:300], file=sys.stderr)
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
