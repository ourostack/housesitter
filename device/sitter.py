#!/usr/bin/env python3
"""housesitter's sitter: the always-on watcher that runs on the KVM plugged into your Mac.

It needs nothing else to be up. Every minute it looks at the Mac, with no help from it:
  - the picture: kvmd's own OCR on a snapshot (FileVault/login prompt, desktop, blank), and whether the menu-bar
    clock still changes (a frozen desktop is a hang). Where the KVM has no working OCR (a GL.iNet Comet at 2560x1440),
    it decodes a frame on the device itself and reads it without OCR: a menu bar means a desktop, and a password prompt
    is one an operator taught it (learn-prompt), matched pixel by pixel (the boot watch, below);
  - the HDMI signal (kvmd /streamer);
  - the Mac's network stack, when the Mac is on this KVM's own network: one ping to make the kernel resolve ARP, then
    /proc/net/arp (macOS answers ARP even in stealth mode, and a hung kernel doesn't);
  - optionally a TCP port on the Mac (health), and the smart plug's relay and power draw.
It decides with the same rules as src/watchdog.mjs (both run spec/watchdog-cases.json) and acts locally:
  - unlock FileVault by typing the Mac's password, which it holds itself, sealed, so a panic at 3 am is unlocked in
    minutes with no laptop, cloud or internet. Only where the password field itself is on the KVM's own picture: read
    by OCR, or matched against a prompt an operator taught it from three frames (learn-prompt). By itself only after a
    boot (the screen went dark, then the Mac enumerated the KVM's keyboard again; or the prompt it was taught at a boot
    is on the picture of a KVM that has itself just started). A plain lock screen, or the login window's list of users
    (it clicks the account's tile it was taught), only once after it saw the Mac start (macOS's start-up picture, or
    FileVault) and the Mac's own watch, which runs once its user is logged in, then stayed silent for three minutes;
    when you ask over SSH; or when the config's unlock_lock_screen allows it
    ("on_request": while an agent's want_desktop request stands). Never blind: a settled screen without the field is
    reported, never typed into. At most twice a boot, three times an hour (attended tests have their own budget);
  - power-cycle a hung Mac through a smart plug (Shelly Switch.Set with toggle_after, so the plug switches itself
    back on even if this process dies), switch it on, or press its power button with a Fingerbot;
  - tell you when it's stuck (ntfy or any webhook), and once more when the Mac is back.

The outbox (optional): two secret gists. The sitter writes its status to the outbox and polls the inbox for
commands every couple of seconds, with ETags. That is how agents reach it from anywhere with only GitHub.

Secrets are root-only 0600 files, sealed with a key bound to this device's own ids, so a copied file is useless
elsewhere: mac.cred (the Mac's password), kvmd.cred (the KVM's admin password), outbox.cred (a gist-only token),
plug.cred (the smart plug's own password), and any other named secret an agent may need typed into the Mac (a
setup password, an Apple Account password: <name>.cred, the name lower-case letters, digits and dashes).
Written by `sitter.py store-secret <name>` from stdin; never in argv, logs or status. `type_secret` (over SSH or the
plugin's MCP, never the outbox) types the sitter's own copy of a named secret at a prompt an agent names, only while a
fresh picture still matches the frame the agent judged.

Files: $HOUSESITTER_HOME (default /etc/kvmd/user/housesitter): config.json, *.cred, state.json, status.json,
sitter.log. Python 3 standard library only: nothing to pip-install, so a firmware update can't break a dependency.
https://github.com/ourostack/housesitter
"""
import base64
import collections
import ctypes
import datetime
import errno
import fcntl
import hashlib
import hmac
import http.client
import json
import math
import os
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "0.3.33"
try:
    with open(__file__, "rb") as source:
        SITTER_SHA256 = hashlib.sha256(source.read()).hexdigest()
except OSError:
    SITTER_SHA256 = None
HOME = os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")

DEFAULTS = {
    "hung_min": 5, "off_min": 2, "down_min": 10, "filevault_min": 0, "filevault_wait_min": 10, "unlocks_per_hour": 3, "attended_test_unlocks_per_hour": 30, "settle_min": 4,
    "cycle_gap_min": 30, "cycles_per_day": 3, "on_gap_min": 10, "max_failed": 2, "remind_hours": 6, "idle_watts": 2,
    "revives_per_hour": 6,
}


# ---------- the rules (a port of src/watchdog.mjs; both run spec/watchdog-cases.json) ----------

REPLY_FRESH_MS = 180000


def reply_state(sample, now):
    checked, pending, oldest = (sample.get(k) for k in ("checked_at", "pending", "oldest_at"))
    if type(checked) is not int or not 0 <= now - checked <= REPLY_FRESH_MS:
        return "stale"
    if type(pending) is not int or pending < 0:
        return "unknown"
    if not pending:
        return "idle"
    if type(oldest) is not int or not 0 <= oldest <= checked:
        return "unknown"
    return "stalled" if now - oldest >= 600000 else "waiting"


def oom_response(agent, killed_at, now):
    if not agent or agent.get("state") == "stale" or type(killed_at) is not int or killed_at <= 0:
        return "unknown"
    state = reply_state(agent, now)
    if state in ("stale", "unknown") or agent["checked_at"] <= killed_at:
        return "unknown"
    if state == "stalled":
        return "stalled"
    created, delivered = agent.get("last_reply_created_at"), agent.get("last_reply_at")
    if (type(created) is int and type(delivered) is int
            and killed_at < created <= delivered <= agent["checked_at"] and now - created <= REPLY_FRESH_MS):
        return "replied"
    return "unknown"


def raw_state(o, cfg=DEFAULTS):
    g = o.get
    if g("awaited") is True:
        return "awaited"
    up = g("answers") is True or (g("beat_min") is not None and g("beat_min") <= 3 and g("presence") is not False)
    if up:
        return "degraded" if g("screen") == "filevault" or g("booting") is True else "healthy"
    if (all(g(k) is None for k in ("answers", "beat_min", "presence")) and g("screen") == "desktop" and g("clock_ticking") is True
            and g("arp") is not False):
        # No health probe and no heartbeat to ask: a desktop whose clock moves (and a network stack that answers, where
        # the KVM can see it) is as up as this watcher can know. Without this an incident would never close.
        return "healthy"
    if g("screen") in ("filevault", "login") or g("booting") is True:
        return "filevault"
    watts = g("watts")
    powered = (watts is not None and watts >= cfg["idle_watts"]) or g("video") is True or g("arp") is True
    unpowered = g("plug_on") is False or (watts is not None and watts < cfg["idle_watts"])
    if unpowered:
        return "off"
    if not any(g(k) is not None for k in ("answers", "beat_min", "presence", "screen", "video", "arp", "watts")):
        return "unknown"
    if g("video") is False and g("arp") is not True and not powered:
        return "off"
    if g("screen") == "desktop" and g("clock_ticking") is True:
        return "degraded"
    down = g("answers") is False or (g("beat_min") is not None and g("beat_min") > 3) or g("presence") is False or g("arp") is False
    if down and (powered or g("screen") in ("blank", "desktop")):
        return "hung"
    if down and all(g(k) is None for k in ("screen", "video", "watts", "arp")):
        return "down"
    if g("video") is False and powered and g("answers") is not True:
        return "down"
    return "degraded"


def advance(mem, raw, now, cfg=DEFAULTS):
    m = dict(mem or {})
    if m.get("raw") != raw:
        m["raw"], m["raw_since"] = raw, now
    held = (now - m["raw_since"]) / 60000
    need = {"hung": cfg["hung_min"], "off": cfg["off_min"], "filevault": cfg["filevault_min"], "down": cfg["down_min"]}.get(raw, 0)
    state = "degraded" if held < need else raw
    if state != m.get("state"):
        m["state"], m["since"] = state, now
    if state in ("healthy", "awaited"):
        m["incident"] = None
    elif not m.get("incident") and state != "degraded":
        m["incident"] = {"started": now, "notified_at": None, "failed": {}}
    return m


def _recent(ledger, kind, now, mins):
    return [a for a in ledger if a["kind"] == kind and now - a["at"] < mins * 60000]


def decide(mem, ledger, now, caps, cfg=DEFAULTS):
    s = mem["state"]
    acts = []
    non_notify = [a for a in ledger if a["kind"] != "notify"]
    last = non_notify[-1] if non_notify else None
    settling = last is not None and now - last["at"] < cfg["settle_min"] * 60000 and last.get("state") == s
    inc = mem.get("incident")

    def failed_twice(kind):
        return ((inc or {}).get("failed") or {}).get(kind, 0) >= cfg["max_failed"]

    def want(kind, why):
        if failed_twice(kind):
            return False
        acts.append({"kind": kind, "why": why})
        return True

    stuck = None
    if s == "healthy":
        if mem.get("recovered_pending"):
            acts.append({"kind": "notify", "why": "recovered", "recovered": True})
        return acts
    if settling and s != "degraded":
        return [{"kind": "wait", "why": "settling after %s" % last["kind"]}]
    if s == "filevault":
        if caps.get("unlock"):
            if len(_recent(ledger, "unlock", now, 60)) >= cfg["unlocks_per_hour"]:
                stuck = "unlock budget used (%d in the last hour): it keeps locking again" % cfg["unlocks_per_hour"]
            elif not want("unlock", "at the FileVault/login screen"):
                stuck = "the password was wrong twice. Fix: housesitter secret <mac> mac-password, then housesitter adopt <mac>"
        elif (now - mem["since"]) / 60000 >= cfg["filevault_wait_min"]:
            stuck = "waiting to be unlocked for %d+ min and the sitter has not unlocked it. Look: housesitter status <mac>" % cfg["filevault_wait_min"]
    elif s == "hung":
        cycles = len(_recent(ledger, "power_cycle", now, 24 * 60))
        gap_ok = not _recent(ledger, "power_cycle", now, cfg["cycle_gap_min"])
        if caps.get("plug") and caps.get("ask"):
            stuck = "powered but not answering for %d+ min. Restarting it cuts its power, and that waits for you: Restart in the app, or housesitter power-cycle <mac>" % cfg["hung_min"]
        elif caps.get("plug") and gap_ok and cycles < cfg["cycles_per_day"]:
            if not want("power_cycle", "powered but not answering for %d+ min" % cfg["hung_min"]):
                stuck = "power cycles did not bring it back"
        elif caps.get("fingerbot") and gap_ok and cycles < cfg["cycles_per_day"]:
            if not want("press_power", "hung; long press to force off, then press to start"):
                stuck = "Fingerbot presses did not bring it back"
        else:
            stuck = ("power-cycle budget used (%d today)" % cycles) if (caps.get("plug") or caps.get("fingerbot")) else "hung, and no smart plug or Fingerbot to restart it"
    elif s == "off":
        gap_ok = not _recent(ledger, "power_on", now, cfg["on_gap_min"])
        if (caps.get("plug") or caps.get("fingerbot")) and gap_ok:
            if not want("power_on", "no power or no signal"):
                stuck = "it does not come back on"
        elif not caps.get("plug") and not caps.get("fingerbot"):
            stuck = "off, and nothing here can switch it on (power outage, unplugged, or shut down)"
    elif s == "down":
        stuck = "not answering for %d+ min, and nothing here can see why (no picture on the KVM: is FileVault on another display, or did the display sleep?)" % cfg["down_min"]
    elif s == "unknown":
        if (now - mem["since"]) / 60000 >= 15:
            stuck = "this watcher has seen no sign of the Mac for 15 minutes"
    if stuck and caps.get("notify") and inc:
        due = inc.get("notified_at") is None or now - inc["notified_at"] >= cfg["remind_hours"] * 3600000
        if due:
            acts.append({"kind": "notify", "why": stuck})
    return acts


def judge(mem, ledger, now, cfg=DEFAULTS):
    m = dict(mem)
    if m.get("incident"):
        m["incident"] = dict(m["incident"], failed=dict(m["incident"].get("failed") or {}))
    acted = [a for a in ledger if a["kind"] not in ("notify", "wait")]
    last = acted[-1] if acted else None
    if not last or last.get("judged") or now - last["at"] < cfg["settle_min"] * 60000 or not m.get("incident") or last["at"] < m["incident"]["started"]:
        return m, None
    fixed = m["state"] == "healthy" or (last.get("state") != m["state"] and m["state"] not in ("off", "hung"))
    if not fixed:
        m["incident"]["failed"][last["kind"]] = m["incident"]["failed"].get(last["kind"], 0) + 1
    last["judged"], last["fixed"] = True, fixed
    return m, {"kind": last["kind"], "fixed": fixed}


def watch_notices(m, actions, at, told, now):
    """A missing check-in changes only what we tell the owner, never the evidence for typing or power."""
    if at is None or at > now:
        return actions
    quiet = m.get("watch_quiet_since")
    age = (now - at) // 60000
    if age >= 30 or quiet == at:
        # A moving clock alone cannot close this gap. Keep a new fault's more specific notice.
        actions = [a for a in actions if not a.get("recovered")]
        if any(a["kind"] == "notify" for a in actions):
            return actions
        if quiet != at and (told is None or told < at):
            actions.append({"kind": "notify", "watch": "quiet", "why": "No watch-kvm check-in for %d min." % age})
        m["watch_quiet_since"] = at
    elif quiet is not None and at > quiet:
        del m["watch_quiet_since"]
        actions = [a for a in actions if not a.get("recovered")]
        actions.append({"kind": "notify", "watch": "back", "why": "watch-kvm is checking in again."})
    return actions


def tick(mem, ledger, obs, now, caps, cfg=DEFAULTS):
    was_bad = (mem or {}).get("incident") is not None
    m = advance(mem, raw_state(obs, cfg), now, cfg)
    if m["state"] == "healthy" and was_bad and ((mem or {}).get("incident") or {}).get("notified_at") is not None:
        m["recovered_pending"] = True
    m, _ = judge(m, ledger, now, cfg)
    actions = decide(m, ledger, now, caps, cfg)
    if any(a.get("recovered") for a in actions):
        m["recovered_pending"] = False
    if caps.get("notify"):
        told = ((mem or {}).get("incident") or {}).get("notified_at")
        actions = watch_notices(m, actions, obs.get("watcher_at"), told, now)
    return m, actions


# ---------- what the screen is (a port of src/screen.mjs) ----------

MENU = re.compile(r"\b(Finder|File|Edit|View|Window|Help|Go)\b[\s\S]*\b(File|Edit|View|Window|Help)\b")
APPS = re.compile(r"\b(Terminal|Safari|Google Chrome|Microsoft Edge|Firefox|Slack|Mail|Messages|Xcode|Visual Studio Code|Ghostty|iTerm|Activity Monitor|System Settings)\b")


def classify_screen(text, user_names=()):
    if text is None:
        return "unknown"
    t = str(text)
    if not t.strip():
        return "blank"
    if MENU.search(t) or APPS.search(t):
        return "desktop"
    names = [re.escape(n) for n in user_names if n]
    around = r"(Restart|Shut Down|Sleep|FileVault|Other|Switch User%s)" % ("|" + "|".join(names) if names else "")
    if re.search(r"Enter Password|Password", t, re.I) and re.search(around, t, re.I):
        return "filevault" if re.search(r"FileVault|Disk Password", t, re.I) else "login"
    if re.search(r"Screen Time|Lock Screen|is locked", t, re.I):
        return "login"
    return "unknown"


# ---------- keys and pointer (the same tables as src/keys.mjs) ----------

KEY_ALIASES = {"cmd": "MetaLeft", "command": "MetaLeft", "meta": "MetaLeft", "super": "MetaLeft", "shift": "ShiftLeft", "ctrl": "ControlLeft",
               "control": "ControlLeft", "alt": "AltLeft", "option": "AltLeft", "opt": "AltLeft", "return": "Enter", "enter": "Enter",
               "esc": "Escape", "escape": "Escape", "tab": "Tab", "space": "Space", "delete": "Backspace", "backspace": "Backspace",
               "up": "ArrowUp", "down": "ArrowDown", "left": "ArrowLeft", "right": "ArrowRight", "home": "Home", "end": "End",
               "pageup": "PageUp", "pagedown": "PageDown", "page_up": "PageUp", "page_down": "PageDown"}


def key_names(combo):
    out = []
    for part in [p.strip() for p in str(combo).split("+") if p.strip()]:
        low = part.lower()
        if low in KEY_ALIASES:
            out.append(KEY_ALIASES[low])
        elif len(part) == 1 and part.isascii() and part.isalpha():
            out.append("Key" + part.upper())
        elif len(part) == 1 and part.isdigit():
            out.append("Digit" + part)
        elif re.fullmatch(r"[fF]([1-9]|1[0-2])", part):
            out.append(part.upper())
        elif re.fullmatch(r"[A-Z][A-Za-z0-9]+", part):
            out.append(part)
        else:
            raise ValueError('unknown key "%s"' % part)
    if not out:
        raise ValueError("empty key combo")
    return out


def abs_point(x, y, w, h):
    """Screen pixels -> kvmd's absolute mouse range (-32768..32767 on each axis)."""
    if not (0 <= x < w and 0 <= y < h):
        raise ValueError("point %d,%d is off the %dx%d screen" % (x, y, w, h))
    tx = int((x * 65535 / max(1, w - 1)) + 0.5) - 32768
    ty = int((y * 65535 / max(1, h - 1)) + 0.5) - 32768
    return max(-32768, min(32767, tx)), max(-32768, min(32767, ty))


# ---------- kvmd, over its own unix socket (paths without nginx's /api prefix) ----------

class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=10):
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._path)


def refuse_reshape(method, path):
    """Never reshape what the Mac sees: no EDID writes, no factory reset, no firmware upgrade through this sitter. An
    EDID change on a live Mac mini froze it (2026-11-08). Checked below every kvmd call, so nothing can get round it."""
    q = str(path).split("?")[0].lower()
    if "edid" in q and method != "GET":
        return "refused: %s changes the display the Mac sees; never reshape a live Mac's displays" % q
    if re.search(r"reset_default|factory|/upgrade(/|$)", q) and (method != "GET" or "reset" in q or "factory" in q):
        return "refused: %s resets or reflashes the KVM, EDID included; never from housesitter" % q
    return None


class Kvmd:
    def __init__(self, sock="/run/kvmd/kvmd.sock", user="admin", passwd=""):
        self.sock, self.user, self.passwd = sock, user, passwd

    def request(self, method, path, body=None, timeout=15):
        refused = refuse_reshape(method, path)
        if refused:
            raise RuntimeError("kvmd: %s" % refused)
        c = UnixHTTPConnection(self.sock, timeout)
        headers = {"X-KVMD-User": self.user, "X-KVMD-Passwd": self.passwd}
        if body is not None:
            headers["Content-Type"] = "text/plain"
        c.request(method, path, body=body, headers=headers)
        r = c.getresponse()
        data = r.read()
        c.close()
        if r.status != 200:
            raise RuntimeError("kvmd %s %s -> HTTP %d" % (method, path.split("?")[0], r.status))
        return data

    def get(self, path, timeout=15):
        return self.request("GET", path, timeout=timeout)

    def post(self, path, body=None, timeout=60):
        return self.request("POST", path, body=body, timeout=timeout)

    def json(self, path):
        j = json.loads(self.get(path).decode("utf-8"))
        return j.get("result", j)


# GLKVM runs its video encoder only while a video client is connected; with none, /streamer reports streamer=null
# and every snapshot (and so OCR) 503s. Holding kvmd's /ws open in stream mode starts it. At high resolutions it can
# hand back a lone H.264 NAL labelled JPEG; switching to MJPEG (video_format=1, GLKVM V1.9.1+) fixes that. Both
# findings are kvm-pilot's, from real GL-RM1PE units: https://github.com/DustinTrap/kvm-pilot (issues 142, 107, 187).

class StreamWarm:
    def __init__(self, kvmd, wait=10.0, sleep=time.sleep):
        self.kvmd, self.wait, self.sleep, self.sock = kvmd, wait, sleep, None

    def __enter__(self):
        if not isinstance(self.kvmd, Kvmd):
            return self
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(self.kvmd.sock)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        s.sendall(("GET /ws?stream=1 HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nX-KVMD-User: %s\r\nX-KVMD-Passwd: %s\r\n\r\n"
                   % (key, self.kvmd.user, self.kvmd.passwd)).encode("utf-8"))
        head = b""
        while b"\r\n\r\n" not in head and len(head) < 8192:
            chunk = s.recv(1024)
            if not chunk:
                break
            head += chunk
        if not head.startswith(b"HTTP/1.1 101"):
            s.close()
            raise RuntimeError("kvmd /ws refused a stream client: %s" % head[:40])
        self.sock = s
        end = time.time() + self.wait
        while time.time() < end:
            try:
                if self.kvmd.json("/streamer").get("streamer"):
                    break
            except Exception:  # noqa: BLE001
                pass
            self.sleep(0.5)
        return self

    def __exit__(self, *a):
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        return False


def ustreamer_pids(proc="/proc"):
    """The running ustreamer processes (kvmd's streamer), or None where there is no /proc to read."""
    try:
        names = os.listdir(proc)
    except OSError:
        return None
    out = []
    for n in names:
        if n.isdigit():
            try:
                with open(os.path.join(proc, n, "comm")) as f:
                    if f.read().strip() == "ustreamer":
                        out.append(int(n))
            except OSError:
                pass
    return sorted(out)


def note_streamer(st, now, pids):
    """Streamer restarts in the last hour, as the sitter sees them at its looks (a new ustreamer process since the last
    one): a lower bound, since several within a minute count once. None where it can't tell."""
    if pids is None:
        return None
    u = st.get("ustreamer") or {}
    seen = [t for t in u.get("restarts") or [] if now - t < 3600000][-60:]
    if u.get("pids") is not None and pids and pids != u["pids"]:
        seen.append(now)
    st["ustreamer"] = {"pids": pids, "restarts": seen}
    return len(seen)


def is_jpeg(b):
    return isinstance(b, (bytes, bytearray)) and b[:2] == b"\xff\xd8"


def run_group(cmd, timeout, input=None, **_):
    """subprocess.run in a process group of its own, so what a timeout ends is the whole pipeline. subprocess.run ends
    only the shell: on 2026-12-24 each timed-out grab left its ustreamer-dump running, 18 of them in four minutes."""
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE if input is not None else None, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        out, err = p.communicate(input, timeout)
    except BaseException as e:
        os.killpg(p.pid, signal.SIGKILL)
        out, _err = p.communicate()
        if isinstance(e, subprocess.TimeoutExpired):
            raise subprocess.TimeoutExpired("picture", timeout, out) from None
        raise
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)


def picture_bytes(run, cmd, timeout=20, **kwargs):
    """Make only the child expendable, before exec: both sides of a pipeline inherit the score."""
    run = run_group if run is subprocess.run else run
    if sys.platform == "linux":
        cmd = ["sh", "-c", 'echo 1000 > /proc/self/oom_score_adj || exit 1; exec "$@"', "picture", *cmd]
    result = run(cmd, capture_output=True, timeout=timeout, **kwargs)
    # A killed decoder's partial output can have the exact length of a smaller video mode.
    return result.stdout if result.returncode == 0 else b""


# Every snapshot asks kvmd the same thing, and nothing ever changes the streamer's parameters: a change (the old
# MJPEG/H.264 flip, a different preview size) restarts the streamer, and each start takes video-encoder memory from CMA,
# which fragmented and ran out on the Comet ("init venc failed", 2026-11-19: 41 starts in 5 minutes). Resizing is ours.
SNAPSHOT_QUERY = "allow_offline=1"


def snapshot_jpeg(kvmd, frame=None):
    """kvmd's JPEG of the running stream, as it is; where it has none (GL-RM1PE V1.7.1 answers HTTP 500 while its
    encoder is on H.264 at 2560x1440, seen 2026-11-10), a keyframe of the running H.264 stream, decoded here. Never
    change the streamer, the EDID or the Mac's display mode to get a picture."""
    with StreamWarm(kvmd):
        try:
            img = kvmd.get("/streamer/snapshot?%s" % SNAPSHOT_QUERY, timeout=20)
        except Exception:  # noqa: BLE001
            img = None
        if is_jpeg(img):
            return img
    return (frame or frame_jpeg)(kvmd)


def shrink_jpeg(jpg, width, run=subprocess.run):
    """The JPEG at most about `width` wide, shrunk in ffmpeg's decoder (-lowres: no filter, which the Comet's ffmpeg
    lacks, and no pixel-format conversion) and encoded again; the JPEG as it is if it already fits or that fails."""
    wh = jpeg_size(jpg) if is_jpeg(jpg) else None
    if not wh or wh[0] <= width:
        return jpg
    n = next((k for k in (1, 2, 3) if -((-wh[0]) >> k) <= width), 3)
    try:
        out = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "error", "-lowres", str(n), "-f", "image2pipe", "-i", "-", "-frames:v", "1",
                                  "-c:v", "mjpeg", "-q:v", "5", "-f", "image2pipe", "-"], input=jpg)
    except (OSError, subprocess.SubprocessError):
        return jpg
    return out if is_jpeg(out) else jpg


def no_ocr():
    return is_gl() and not os.path.isdir("/usr/share/tessdata")


def ocr_text(kvmd, box=None):
    if no_ocr():
        raise RuntimeError("no OCR on this KVM")  # GL.iNet's kvmd has the request and not the engine: it answered 500 at every look
    q = "ocr=1&allow_offline=1" + ("&ocr_left=%d&ocr_top=%d&ocr_right=%d&ocr_bottom=%d" % tuple(box) if box else "")
    with StreamWarm(kvmd):
        text = kvmd.json("/streamer/snapshot?%s" % q)
    return text if isinstance(text, str) else json.dumps(text)


def real_size(kvmd):
    try:
        src = (kvmd.json("/streamer").get("streamer") or {}).get("source") or {}
        r = src.get("resolution") or {}
        if r.get("width"):
            return {"width": int(r["width"]), "height": int(r["height"])}
    except Exception:  # noqa: BLE001
        pass
    return {"width": 1920, "height": 1080}


def is_gl(exists=os.path.exists):
    return exists("/proc/gl-hw-info")


def harden(kvmd, cfg=None, run=subprocess.run, gl=None):
    """GL.iNet's cloud binding (Astrowarp) off, read back as disabled or this fails; then ingress for where the KVM is
    (location "home": the LAN's private addresses and the tailnet may reach SSH, HTTP and HTTPS; anywhere else: only
    tailscale0)."""
    cfg = cfg or {}
    out = {}
    if gl if gl is not None else is_gl():
        kvmd.get("/astrowarp/enable?enable=false", timeout=20)
        st = kvmd.json("/astrowarp/status")
        if not isinstance(st, dict) or st.get("enabled") is not False:
            raise RuntimeError("GL.iNet's cloud binding did not read back as disabled (status: %s); not hardened" % json.dumps(st)[:80])
        out["gl_cloud"] = "off (read back)"
    else:
        out["gl_cloud"] = "n/a (not a GL.iNet KVM)"
    out["ingress"] = apply_ingress(ingress_mode(cfg), run=run)
    out["streamer"] = streamer_forever(run=run)
    return out


# kvmd's streamer stays up between looks. Started and stopped for each picture, the Comet's encoder ran out of CMA
# (2026-11-19) and type_secret's check picture failed. kvmd reads override.d/*.yaml, then override.yaml.
KVMD_ETC = "/etc/kvmd"
STREAMER_FILE = "0090-housesitter-streamer.yaml"
STREAMER_YAML = "kvmd:\n    streamer:\n        forever: true\n"


def restart_kvmd(run=subprocess.run):
    """Restart kvmd (and with it the ustreamer video encoder) on whatever init this KVM runs — systemd, or BusyBox init.
    True when a restart command ran and returned success. The sitter is root on the KVM, so it can do this itself: no
    controller Mac and no KVM root key are needed, which is the point when every Mac is down."""
    try:
        r = run(["sh", "-c", "r=1; if command -v systemctl >/dev/null && systemctl is-enabled kvmd >/dev/null 2>&1; then systemctl restart kvmd && r=0; "
                 "else for s in /etc/init.d/S*kvmd /etc/init.d/S*kvmd.sh; do [ -x \"$s\" ] && \"$s\" restart && r=0; done; fi; exit $r"], capture_output=True, timeout=120)
        return getattr(r, "returncode", 1) == 0
    except (OSError, subprocess.SubprocessError):
        return False


def streamer_forever_set(etc=None):
    """Does kvmd's config keep the streamer up (forever: true), in our override.d file or in override.yaml?"""
    etc = etc or KVMD_ETC
    try:
        with open(os.path.join(etc, "override.d", STREAMER_FILE)) as f:
            if f.read() == STREAMER_YAML:
                return True
    except OSError:
        pass
    try:
        with open(os.path.join(etc, "override.yaml")) as f:
            return bool(re.search(r"^\s+forever:\s*true\s*$", f.read(), re.M))
    except OSError:
        return False


def streamer_forever(run=subprocess.run, etc=None):
    """Set kvmd's streamer to stay up, read it back, and restart kvmd only when it changed. Its own file in override.d
    where kvmd has one; else appended to override.yaml when that has no kvmd section of its own; else it says what to
    add by hand."""
    etc = etc or KVMD_ETC
    pending = os.path.join(HOME, "streamer-restart.pending")
    if streamer_forever_set(etc) and not os.path.exists(pending):
        return "stays up (forever: true, read back)"
    d, ov = os.path.join(etc, "override.d"), os.path.join(etc, "override.yaml")
    if not os.path.isdir(etc):
        return "n/a (no %s: not kvmd)" % etc
    try:
        if streamer_forever_set(etc):
            pass  # set before; only kvmd's restart is still owed
        elif os.path.isdir(d):
            with open(os.path.join(d, STREAMER_FILE), "w") as f:
                f.write(STREAMER_YAML)
        else:
            try:
                with open(ov) as f:
                    text = f.read()
            except OSError:
                text = ""
            if re.search(r"^kvmd:", text, re.M):
                return "NOT set: %s has a kvmd section of its own; add streamer: forever: true under it by hand" % ov
            with open(ov, "a") as f:
                f.write(("\n" if text and not text.endswith("\n") else "") + STREAMER_YAML)
    except OSError as e:
        return "NOT set: %s" % str(e)[:120]
    if not streamer_forever_set(etc):
        return "NOT set: it did not read back from %s" % etc
    # Owed until a restart succeeds: a later harden restarts kvmd even though the setting already reads back.
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    open(pending, "w").close()
    ok = restart_kvmd(run)
    if not ok:
        return "NOT applied yet: set and read back, but kvmd didn't restart; housesitter adopt tries again (or restart kvmd)"
    os.remove(pending)
    return "stays up (forever: true, set and read back; kvmd restarted)"


# On GL.iNet Comet firmware (BusyBox init), rcS can skip added /etc/init.d/S99* scripts after a reboot (#47).
# `housesitter adopt` installs an every-minute root crontab self-heal beside S99housesitter; the sitter records its
# first daemon start per KVM boot_id in /run (tmpfs, cleared on reboot) so `housesitter doctor` reports honestly
# whether the sitter started at the last boot.
BOOT_START_WINDOW_SEC = 180
BOOT_RUN_FILE = "/run/housesitter-boot.json"
CRON_TAG = "# housesitter-boot-heal"
CRON_LINE = "* * * * * [ -x /etc/init.d/S99housesitter ] && { /etc/init.d/S99housesitter status >/dev/null 2>&1 || HOUSESITTER_START_SOURCE=cron /etc/init.d/S99housesitter start; } %s" % CRON_TAG
_NO_CRONTAB = ("no crontab", "no such file", "can't open")


def init_system(exists=os.path.exists):
    if exists("/run/systemd/system"):
        return "systemd"
    if exists("/etc/init.d/S99housesitter") or is_gl(exists):
        return "busybox"
    return None


def _read_crontab(run=subprocess.run):
    """Return (available, text_or_none, error_or_none) for root's crontab."""
    try:
        r = run(["crontab", "-l"], capture_output=True, text=True, timeout=15)
    except FileNotFoundError:
        return False, None, "no crontab command on this KVM"
    except (OSError, subprocess.SubprocessError) as e:
        return True, None, str(e)[:160]
    if r.returncode == 0:
        return True, r.stdout or "", None
    err = ((r.stderr or "") + " " + (r.stdout or "")).strip()
    if any(m in err.lower() for m in _NO_CRONTAB):
        return True, "", None
    return True, None, err[:160] or ("crontab -l exited %d" % r.returncode)


def _is_cron_heal_line(line):
    s = line.strip()
    return bool(s) and not s.startswith("#") and CRON_TAG in s


def cron_heal_installed(run=subprocess.run):
    avail, text, _ = _read_crontab(run=run)
    if not avail:
        return False
    if text is None:
        return None
    return any(_is_cron_heal_line(l) for l in text.splitlines())


def cron_heal_install(run=subprocess.run):
    """Install an idempotent every-minute root crontab entry that starts S99housesitter when down.
    Preserves all unrelated lines, replaces any earlier managed entry, and reads back to confirm."""
    avail, existing, err = _read_crontab(run=run)
    if not avail:
        return {"installed": False, "available": False, "changed": False, "detail": err}
    if existing is None:
        return {"installed": False, "available": True, "changed": False, "detail": "could not read crontab: %s" % err}
    old_lines = existing.splitlines()
    if sum(1 for l in old_lines if _is_cron_heal_line(l)) == 1 and CRON_LINE in old_lines:
        return {"installed": True, "available": True, "changed": False, "detail": "cron self-heal already installed (read back)"}
    kept = [l for l in old_lines if not _is_cron_heal_line(l)]
    body = "\n".join(kept + [CRON_LINE]) + "\n"
    try:
        w = run(["crontab", "-"], input=body, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as e:
        return {"installed": False, "available": True, "changed": False, "detail": "crontab write failed: %s" % str(e)[:160]}
    if w.returncode != 0:
        msg = ((w.stderr or "") + " " + (w.stdout or "")).strip()[:160]
        return {"installed": False, "available": True, "changed": False, "detail": "crontab write failed: %s" % (msg or "exit %d" % w.returncode)}
    _, after, rerr = _read_crontab(run=run)
    if after is None or CRON_LINE not in after.splitlines():
        return {"installed": False, "available": True, "changed": False, "detail": "cron self-heal did not read back from crontab%s" % (": " + rerr if rerr else "")}
    return {"installed": True, "available": True, "changed": True, "detail": "cron self-heal installed (read back)"}


def cron_heal_remove(run=subprocess.run):
    """Remove only housesitter's managed boot-heal entry from root's crontab, preserving all other lines."""
    avail, existing, err = _read_crontab(run=run)
    if not avail:
        return {"removed": False, "available": False, "changed": False, "detail": err}
    if existing is None:
        return {"removed": False, "available": True, "changed": False, "detail": "could not read crontab: %s" % err}
    old_lines = existing.splitlines()
    kept = [l for l in old_lines if not _is_cron_heal_line(l)]
    if len(kept) == len(old_lines):
        return {"removed": True, "available": True, "changed": False, "detail": "no cron self-heal entry was present"}
    try:
        if kept:
            w = run(["crontab", "-"], input="\n".join(kept) + "\n", capture_output=True, text=True, timeout=15)
        else:
            w = run(["crontab", "-r"], capture_output=True, text=True, timeout=15)
            if w.returncode != 0:
                w = run(["crontab", "-"], input="", capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as e:
        return {"removed": False, "available": True, "changed": False, "detail": "crontab update failed: %s" % str(e)[:160]}
    if w.returncode != 0:
        msg = ((w.stderr or "") + " " + (w.stdout or "")).strip()[:160]
        return {"removed": False, "available": True, "changed": False, "detail": "crontab update failed: %s" % (msg or "exit %d" % w.returncode)}
    return {"removed": True, "available": True, "changed": True, "detail": "cron self-heal removed"}


def _start_source(env=None):
    env = os.environ if env is None else env
    src = (env.get("HOUSESITTER_START_SOURCE") or "").strip().lower()
    if src in ("init", "cron", "systemd", "adopt", "manual"):
        return src
    if env.get("INVOCATION_ID"):
        return "systemd"
    return None


def _read_boot_record(boot_id, run_file=None):
    rf = BOOT_RUN_FILE if run_file is None else run_file
    for p in (rf, os.path.join(HOME, "boot-start.json")):
        if not p:
            continue
        try:
            with open(p) as f:
                rec = json.load(f)
            if isinstance(rec, dict) and rec.get("boot_id") == boot_id:
                return rec
        except (OSError, ValueError):
            continue
    return None


def _write_json_atomic(path, value):
    tmp = "%s.new.%d" % (path, os.getpid())
    try:
        with open(tmp, "w") as f:
            json.dump(value, f)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def record_boot_start(now=None, boot_id=None, uptime_s=None, via=None, env=None, run_file=None):
    """Record the sitter's first daemon start of this KVM boot, once per boot_id.
    Writes to /run (tmpfs, cleared on every reboot) with HOME/boot-start.json as fallback, so later restarts during
    the same boot (adopt, upgrades, crash restarts) never overwrite how the sitter came up after boot."""
    bid = kvm_boot_id() if boot_id is None else boot_id
    up = kvm_uptime_s() if uptime_s is None else uptime_s
    if not bid or up is None:
        return None
    rf = BOOT_RUN_FILE if run_file is None else run_file
    existing = _read_boot_record(bid, run_file=rf)
    if existing:
        return existing
    now = now if now is not None else int(time.time() * 1000)
    src = _start_source(env) if via is None else via
    rec = {"boot_id": bid, "uptime_sec": round(float(up), 1), "at": now, "via": src}
    for p in (rf, os.path.join(HOME, "boot-start.json")):
        if not p:
            continue
        try:
            _write_json_atomic(p, rec)
            return rec
        except OSError:
            continue
    return rec


def boot_status(boot_id=None, uptime_s=None, init=None, run_file=None, exists=os.path.exists, run=subprocess.run, window=BOOT_START_WINDOW_SEC):
    """Report whether the sitter started at the KVM's last boot, and whether BusyBox cron self-heal is installed."""
    bid = kvm_boot_id() if boot_id is None else boot_id
    up = kvm_uptime_s() if uptime_s is None else uptime_s
    if not bid or up is None:
        return None
    sys_init = init_system(exists=exists) if init is None else init
    rf = BOOT_RUN_FILE if run_file is None else run_file
    rec = _read_boot_record(bid, run_file=rf)
    up_r = round(float(up), 1)
    out = {"init": sys_init, "uptime_sec": up_r}
    if rec:
        start_up = rec.get("uptime_sec")
        via = rec.get("via")
        at_boot = False if via == "adopt" else (start_up is not None and start_up <= window)
        out.update(started=True, at_boot=at_boot, start_uptime_sec=start_up, at=rec.get("at"), via=via)
    else:
        out.update(started=False, at_boot=(None if up_r <= window else False))
    if sys_init == "busybox":
        out["cron_heal"] = cron_heal_installed(run=run)
    return out


INGRESS_PORTS = (22, 80, 443)  # 80 only redirects to 443, but it is still nginx answering whoever asks
CHAIN = "HOUSESITTER_IN"
INGRESS_RECHECK_SEC = 300
INGRESS_ALERT_SEC = 300


def ingress_mode(cfg):
    """At home, the LAN's private addresses and the tailnet may reach the KVM's SSH, HTTP and HTTPS (setup, and your own
    devices). Anywhere else (an office's guest network, a colo) only the tailnet may."""
    return "lan" if (cfg.get("location") or "home") == "home" else "tailnet"


PRIVATE_V4 = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
PRIVATE_V6 = ("fe80::/10", "fc00::/7")


def ingress_rules(mode, ports=INGRESS_PORTS):
    """The firewall commands for a mode, for iptables and ip6tables alike. Pure, so it is tested. Both modes end in a
    DROP for SSH, HTTP and HTTPS; home lets private (RFC 1918, link-local and ULA) sources through first."""
    rules = []
    for t in ("iptables", "ip6tables"):
        rules += [[t, "-N", CHAIN], [t, "-F", CHAIN]]
        rules += [[t, "-A", CHAIN, "-i", "lo", "-j", "RETURN"], [t, "-A", CHAIN, "-i", "tailscale0", "-j", "RETURN"],
                  [t, "-A", CHAIN, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "RETURN"]]
        if mode == "lan":
            rules += [[t, "-A", CHAIN, "-s", net, "-j", "RETURN"] for net in (PRIVATE_V4 if t == "iptables" else PRIVATE_V6)]
        rules += [[t, "-A", CHAIN, "-p", "tcp", "--dport", str(p), "-j", "DROP"] for p in ports]
        rules += [[t, "-C", "INPUT", "-j", CHAIN]]
    return rules


def ingress_expected(t, mode, track=True, ports=INGRESS_PORTS):
    """The chain's rules as `iptables -S` prints them back (`-m tcp` added, conntrack states reordered)."""
    out = []
    for cmd in ingress_rules(mode, ports):
        if cmd[0] != t or cmd[1] != "-A" or (not track and "conntrack" in cmd):
            continue
        spec = list(cmd[2:])
        if "--dport" in spec and "-m" not in spec:
            spec[spec.index("-p") + 2:spec.index("-p") + 2] = ["-m", "tcp"]
        out.append("-A " + " ".join(x.replace("ESTABLISHED,RELATED", "RELATED,ESTABLISHED") for x in spec))
    return out


def ingress_readback(t, mode, run=subprocess.run, ports=INGRESS_PORTS, track=True):
    """Read the chain back from the kernel and compare it, line for line, with what ingress_rules meant; INPUT must jump
    to it first, once. track=None accepts the chain with or without the replies rule. None when it holds, else why."""
    chain = (run([t, "-S", CHAIN], capture_output=True, text=True, timeout=10).stdout or "").splitlines()
    inp = [" ".join(x.split()) for x in (run([t, "-S", "INPUT"], capture_output=True, text=True, timeout=10).stdout or "").splitlines() if x.startswith("-A ")]
    jump = "-A INPUT -j %s" % CHAIN
    if jump not in inp:
        return "INPUT doesn't jump to %s" % CHAIN
    if inp[0] != jump:
        return "INPUT checks %s before jumping to %s" % (inp[0][len("-A INPUT "):], CHAIN)
    if inp.count(jump) > 1:
        return "INPUT jumps to %s %d times" % (CHAIN, inp.count(jump))
    have = [" ".join(x.split()) for x in chain if x.startswith("-A %s " % CHAIN)]
    options = [ingress_expected(t, mode, k, ports) for k in ((True, False) if track is None else (track,))]
    if have in options:
        return None
    want = options[0] if track is None and any(w in have for w in options[0] if w not in options[-1]) else options[-1]
    missing = [w[len("-A %s " % CHAIN):] for w in want if w not in have]
    extra = [h[len("-A %s " % CHAIN):] for h in have if h not in want]
    why = "; ".join(x for x in ("missing: %s" % ", ".join(missing) if missing else "", "rules we didn't write: %s" % ", ".join(extra) if extra else "") if x)
    return "%s %s doesn't read back as written (%s)" % (t, CHAIN, why[:240] or ("a rule twice" if len(have) != len(want) else "in another order"))


def ingress_restore(t, mode, current_input, track=True):
    """One iptables-restore transaction: the chain's rules, and INPUT jumping to it first, once. The kernel takes all of
    it or none of it, so a failure leaves the rules that were there (on the Comet: docs/proof/2026-11-09-ingress/7-…)."""
    jump = "-A INPUT -j %s" % CHAIN
    lines = ["*filter", ":%s - [0:0]" % CHAIN]
    lines += [" ".join(c[1:]) for c in ingress_rules(mode) if c[0] == t and c[1] == "-A" and (track or "conntrack" not in c)]
    lines += ["-D INPUT -j %s" % CHAIN] * sum(1 for x in current_input if " ".join(x.split()) == jump)
    lines += ["-I INPUT 1 -j %s" % CHAIN, "COMMIT", ""]
    return "\n".join(lines)


def apply_family(t, mode, run=subprocess.run):
    """Load the chain for one of iptables or ip6tables. Returns whether the replies rule is in (False on a kernel with no
    connection tracking). Raises, with the old rules still in force, if the kernel refused."""
    try:
        cur = (run([t, "-S", "INPUT"], capture_output=True, text=True, timeout=10).stdout or "").splitlines()
    except OSError as e:
        raise RuntimeError("%s-restore refused it (%s isn't installed: %s); the rules from before are still in force" % (t, t, e))
    err = ""
    for track in (True, False):
        try:
            r = run([t + "-restore", "--noflush"], input=ingress_restore(t, mode, cur, track), capture_output=True, text=True, timeout=10)
        except OSError as e:
            raise RuntimeError("%s-restore refused it (not installed: %s); the rules from before are still in force" % (t, e))
        if r.returncode == 0:
            return track
        err = ((r.stderr or "").strip().splitlines() or [""])[0][:120]
        if "conntrack" not in (r.stderr or ""):
            break
    raise RuntimeError("%s-restore refused it (%s); the rules from before are still in force" % (t, err))


def tailnet_running(run=subprocess.run):
    """Joined and running, with a tailnet address: only then can tailnet-only ingress still reach the KVM."""
    try:
        r = run(["tailscale", "status", "--json", "--peers=false"], capture_output=True, text=True, timeout=10)
        j = json.loads(r.stdout or "{}")
        return j.get("BackendState") == "Running" and bool((j.get("Self") or {}).get("TailscaleIPs") or j.get("TailscaleIPs"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def ipv6_present(exists=os.path.exists):
    """Does this kernel speak IPv6 at all? Without it there is nothing for ip6tables to filter."""
    return exists("/proc/net/if_inet6")


def ipv6_off_except_tailnet(run=subprocess.run, ifaces=None, read=None, write=None):
    """For a KVM whose ip6tables can't start (a GL-RM1PE has no modules.dep): turn IPv6 off on every interface except
    lo and tailscale0, then read each back. Returns (ok, what was found per interface)."""
    root = "/proc/sys/net/ipv6/conf"
    if ifaces is None:
        try:
            ifaces = sorted(os.listdir(root))
        except OSError:
            ifaces = []
    read = read or (lambda p: open(p).read())

    def _write(p, v):
        with open(p, "w") as f:
            f.write(v)
    write = write or _write
    seen = {}
    for i in ifaces:
        if i in ("lo", "tailscale0", "all", "default"):
            continue
        p = "%s/%s/disable_ipv6" % (root, i)
        try:
            write(p, "1")
        except OSError:
            pass
        try:
            seen[i] = read(p).strip() == "1"
        except OSError:
            seen[i] = False
    return all(seen.values()), seen


def ingress_drift(mode, run=subprocess.run, v6=None, read=None, ifaces=None):
    """What has changed since ingress was applied, or None. The iptables chain is read back as apply_ingress does; where
    there's no ip6tables, every interface but lo and tailscale0 must still read IPv6 off (a new interface counts)."""
    bad = ingress_readback("iptables", mode, run=run, track=None)
    if bad:
        return bad
    try:
        r = run(["ip6tables", "-S", CHAIN], capture_output=True, text=True, timeout=10)
    except OSError:
        r = None
    if r is not None and r.returncode == 0:
        return ingress_readback("ip6tables", mode, run=run, track=None)
    if not (v6 if v6 is not None else ipv6_present()):
        return None
    root = "/proc/sys/net/ipv6/conf"
    read = read or (lambda p: open(p).read())
    if ifaces is None:
        try:
            ifaces = sorted(os.listdir(root))
        except OSError:
            return "can't list %s" % root
    on = []
    for i in ifaces:
        if i in ("lo", "tailscale0", "all", "default"):
            continue
        try:
            if read("%s/%s/disable_ipv6" % (root, i)).strip() != "1":
                on.append(i)
        except OSError:
            on.append(i)
    return "IPv6 is on again for %s, and there's no ip6tables to filter it" % ", ".join(on) if on else None


def apply_ingress(mode, run=subprocess.run, iface_up=lambda i: os.path.exists("/sys/class/net/%s" % i), joined=None, v6=None, v6_off=None):
    """Put the firewall in place for a mode, in one transaction per family, and read it back. ip6tables is optional on
    some KVMs (GL.iNet's firmware can't load its module): then, home or away, it fails closed unless IPv6 is off, and
    read back as off, on every interface but lo and tailscale0."""
    if mode == "tailnet" and not (iface_up("tailscale0") and (joined if joined is not None else tailnet_running(run))):
        raise RuntimeError("refusing tailnet-only SSH, HTTP and HTTPS: this KVM hasn't joined a running tailnet, so nothing could reach it. Join first (adopt does, with a tagged auth key)")
    tracked = {"iptables": apply_family("iptables", mode, run)}
    v6note = None
    try:
        tracked["ip6tables"] = apply_family("ip6tables", mode, run)
    except RuntimeError as e:
        why = str(e)[len("ip6tables-restore refused it ("):].split(")")[0]
        if not (v6 if v6 is not None else ipv6_present()):
            v6note = "IPv6: this kernel has none, so nothing to filter"
        else:
            ok, seen = (v6_off or ipv6_off_except_tailnet)()
            if not ok:
                raise RuntimeError("ip6tables unavailable (%s) and IPv6 is still on for %s: refusing to call it filtered" % (why, ", ".join(i for i, v in seen.items() if not v) or "an interface"))
            v6note = "IPv6: off on %s (read back), so only lo and tailscale0 speak it; ip6tables unavailable" % (", ".join(sorted(seen)) or "every interface")
    for t, track in tracked.items():
        bad = ingress_readback(t, mode, run=run, track=track)
        if bad:
            raise RuntimeError("not filtered as meant (%s): refusing to call it done" % bad)
    out = "SSH, HTTP and HTTPS: %s" % ("home: the LAN's private addresses and the tailnet, read back" if mode == "lan" else "the tailnet only (tailscale0), read back")
    if not all(tracked.values()):
        # The GL-RM1PE's kernel has no connection tracking (2026-11-09, on the Comet: "Extension conntrack revision 0 not
        # supported"). Nothing is lost: the DROPs are for SSH, HTTP and HTTPS only, and replies to the KVM's own
        # connections arrive on other ports. A session open from where the new mode doesn't allow ends when it changes.
        out += "; no connection tracking in this kernel, so an open session from where this mode doesn't allow ends now"
    return "%s; %s" % (out, v6note) if v6note else out


def ingress_step(cfg, ing, now, log, apply=None, drift=None, tell=None, keep=None):
    """One turn of the sitter's ingress duty: put the rules in place (at start, and until they hold), read them back
    every 5 minutes and put them back if they changed, and tell you once if the KVM goes 5 minutes unfiltered. Its state
    goes to ingress.json, and from there into status.json, so `housesitter status` shows it. Returns the new state."""
    apply, drift = apply or apply_ingress, drift or ingress_drift
    tell = tell or (lambda subject, body, **how: notify(cfg, subject, body, **how))
    keep = keep or (lambda v: save("ingress.json", v))
    mode, ing = ingress_mode(cfg), dict(ing)
    if ing.get("ok"):
        try:
            why = drift(mode)
        except Exception as e:  # noqa: BLE001
            why = "couldn't read the rules back: %s" % str(e)[:120]
        if not why:
            ing.update(checked_at=now, next=now / 1000 + INGRESS_RECHECK_SEC)
            keep(ing)
            return ing
        log("ingress drifted (%s); putting it back" % why[:240])
        ing.update(ok=False, drifted=why[:240])
    try:
        detail = apply(mode)
        log("ingress: %s" % detail)
        if ing.get("alerted_at"):
            try:
                tell("%s's KVM filters again" % cfg.get("name", "the Mac"), "housesitter on the KVM has its rules for who may reach SSH, HTTP and HTTPS back in place, read back: %s." % detail, needs=False)
            except Exception as e:  # noqa: BLE001
                log("ingress: couldn't say it's back: %s" % str(e)[:120])
        ing = {"ok": True, "mode": mode, "detail": detail, "at": now, "checked_at": now, "next": now / 1000 + INGRESS_RECHECK_SEC}
    except Exception as e:  # noqa: BLE001
        log("ingress NOT applied (retrying every minute): %s" % str(e)[:160])
        ing.update(ok=False, mode=mode, detail=str(e)[:240], since=ing.get("since") or now, next=now / 1000 + 60)
        if not ing.get("alerted_at") and now - ing["since"] >= INGRESS_ALERT_SEC * 1000:
            try:
                r = tell("%s's KVM isn't filtering who reaches it" % cfg.get("name", "the Mac"),
                         "For %d min housesitter on the KVM couldn't put its rules for who may reach SSH, HTTP and HTTPS in place: %s. Whatever rules were there before are still in force; after the KVM restarts, that is none. It keeps trying every minute. Look: housesitter doctor %s." % ((now - ing["since"]) // 60000, str(e)[:160], cfg.get("name", "")))
                ing["alerted_at"] = now
                log("ingress: told you (%s)" % r)
            except Exception as e2:  # noqa: BLE001
                log("ingress: couldn't tell you: %s" % str(e2)[:120])
    keep(ing)
    return ing


CERT_PATHS = ("/etc/kvmd/nginx/ssl/server.crt", "/etc/kvmd/nginx/ssl/server.pem", "/etc/nginx/ssl/server.crt")


def cert_fingerprint(paths=CERT_PATHS, read=lambda p: open(p).read()):
    """The SHA-256 fingerprint of the KVM's own HTTPS certificate, read on the KVM itself: compare it, out of band,
    with the one adopt pinned on first contact."""
    for path in paths:
        try:
            pem = read(path)
        except OSError:
            continue
        m = re.search(r"-----BEGIN CERTIFICATE-----(.+?)-----END CERTIFICATE-----", pem, re.S)
        if m:
            der = base64.b64decode("".join(m.group(1).split()))
            h = hashlib.sha256(der).hexdigest().upper()
            return {"path": path, "sha256": ":".join(h[i:i + 2] for i in range(0, len(h), 2))}
    raise RuntimeError("no certificate found at %s" % ", ".join(paths))


NGINX_CONF = "/etc/kvmd/nginx-kvmd.conf"


def enable_api(path=NGINX_CONF):
    """GL.iNet ships the kvmd REST API off (every /api/* 404s): uncomment the commented `location /api...` blocks in
    nginx-kvmd.conf. Keeps a copy of the original; returns how many blocks it opened. Idempotent."""
    with open(path) as f:
        lines = f.read().split("\n")
    out, opened, depth, inside = [], 0, 0, False
    for line in lines:
        m = re.match(r"^(\s*)#(.*)$", line)
        body = m.group(2) if m else None
        if not inside and body is not None and re.match(r"location\s+(=\s*)?/api\b", body.strip()):
            inside, depth, opened = True, 0, opened + 1
        if inside and body is not None:
            out.append(m.group(1) + body)
            depth += body.count("{") - body.count("}")
            if depth <= 0 and "}" in body:
                inside = False
            continue
        inside = inside and body is not None
        out.append(line)
    if opened:
        if not os.path.exists(path + ".orig-housesitter"):
            with open(path + ".orig-housesitter", "w") as f:
                f.write("\n".join(lines))
        with open(path + ".new", "w") as f:
            f.write("\n".join(out))
        os.replace(path + ".new", path)
    return opened


# ---------- the Mac's network, when it's on ours ----------

def _ip(a):
    return int.from_bytes(socket.inet_aton(a), "big")


def local_ips(ips, read_route=lambda: open("/proc/net/route").read()):
    """The Mac addresses on a network this KVM is directly on. When the KVM sits on a different network from the Mac
    (a guest network at an office, say), ARP could only ever say "no", so it is skipped (None), never read as down."""
    nets = []
    for line in read_route().splitlines()[1:]:
        f = line.split()
        if len(f) >= 8 and f[2] == "00000000" and f[1] != "00000000":
            dest = int.from_bytes(bytes.fromhex(f[1])[::-1], "big")
            mask = int.from_bytes(bytes.fromhex(f[7])[::-1], "big")
            nets.append((dest, mask))
    return [ip for ip in ips if any((_ip(ip) & m) == d for d, m in nets)]


def arp_alive(ips, macs, run=subprocess.run, read=lambda: open("/proc/net/arp").read(), on_link=local_ips):
    if ips:
        try:
            ips = on_link(ips)
        except (OSError, ValueError):
            ips = []
    if not ips:
        return None
    for ip in ips:
        run(["ping", "-c", "1", "-W", "1", ip], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for line in read().splitlines()[1:]:
        f = line.split()
        if len(f) >= 4 and f[0] in ips and f[2] == "0x2" and (not macs or f[3].lower() in macs):
            return True
    return False


LAST_PROBE = {}


def tcp_answers(health, connect=socket.create_connection, opener=None, now=None):
    """The optional health probe: True if the Mac answers now, False if it doesn't, None when there is no probe or the
    probe itself can't tell. Two kinds:
      {"host": h, "port": p}: a TCP connection to the Mac (an SSH port, an agent's own health endpoint);
      {"kind": "json_age", "url": u, "field": "at", "max_age_min": 3}: a JSON document the Mac keeps rewriting (a
        heartbeat), counted as answering while the timestamp at `field` is under max_age_min old."""
    if (health or {}).get("kind") == "json_age":
        return json_age(health, opener=opener, now=now)
    if not health or not health.get("host") or not health.get("port"):
        return None
    try:
        s = connect((health["host"], int(health["port"])), timeout=3)
        s.close()
        return True
    except OSError:
        return False


def parse_when(v):
    """A timestamp as epoch ms: epoch seconds or ms, or an ISO 8601 string (with Z or an offset). None if it isn't one."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return int(v if v > 1e11 else v * 1000)
    if not isinstance(v, str) or not v:
        return None
    t = v.strip().replace("Z", "+00:00")
    m = re.match(r"^(.*T\d\d:\d\d:\d\d)(\.\d+)?(.*)$", t)
    if m and m.group(2):
        t = m.group(1) + (m.group(2) + "000000")[:7] + m.group(3)
    try:
        d = datetime.datetime.fromisoformat(t)
    except ValueError:
        return None
    if d.tzinfo is None:
        return None
    return int(d.timestamp() * 1000)


def json_age(health, opener=None, now=None):
    """The json_age probe. A stale timestamp is False (the Mac stopped beating); a probe that can't fetch or read the
    document is None (unknown), never False, so a dead internet link or a GitHub outage can't make a working Mac look
    hung. The URL may hold a secret (a secret gist's id): it is never logged, shown or returned."""
    now = now if now is not None else int(time.time() * 1000)
    LAST_PROBE.clear()
    url = health.get("url")
    if not url:
        return None
    if health.get("bust_cache"):
        url += ("&" if "?" in url else "?") + "hs=%d" % (now // 1000)
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "housesitter-sitter", "Cache-Control": "no-cache", "Accept": "application/json"})
        with (opener or urllib.request.urlopen)(req, timeout=5) as r:
            doc = json.loads(r.read(262144).decode("utf-8"))
    except Exception:  # noqa: BLE001
        LAST_PROBE["error"] = "couldn't fetch or read the heartbeat"
        return None
    v = doc
    for part in str(health.get("field") or "at").split("."):
        v = v.get(part) if isinstance(v, dict) else None
    at = parse_when(v)
    if at is None:
        LAST_PROBE["error"] = "no timestamp at %s" % (health.get("field") or "at")
        return None
    age = max(0.0, (now - at) / 60000)
    LAST_PROBE["age_min"] = round(age, 1)
    return age <= float(health.get("max_age_min", 3))


# ---------- power: pluggable adapters ----------

def _h(x):
    return hashlib.sha256(x.encode("utf-8")).hexdigest()


def shelly_rpc_auth(err, password, user="admin", cnonce=None):
    """The JSON-RPC "auth" object Shelly wants where there is no HTTP (Bluetooth), from a 401 error's message."""
    try:
        c = json.loads(err.get("message", "{}"))
    except ValueError:
        c = {}
    cnonce = cnonce or int.from_bytes(os.urandom(4), "big")
    # Firmware before 2.0 sends nc in the challenge (a number); 2.0+ doesn't, and wants 8 hex digits.
    nc = c["nc"] if "nc" in c else "00000001"
    ha1 = _h("%s:%s:%s" % (user, c.get("realm", ""), password))
    resp = _h("%s:%s:%s:%s:auth:%s" % (ha1, c.get("nonce", ""), nc, cnonce, _h("dummy_method:dummy_uri")))
    return {"realm": c.get("realm", ""), "username": user, "nonce": c.get("nonce", ""), "cnonce": cnonce, "nc": nc, "response": resp, "algorithm": "SHA-256"}


SHELLY = {
    "data": "5f6d4f53-5f52-5043-5f64-6174615f5f5f",
    "tx_ctl": "5f6d4f53-5f52-5043-5f74-785f63746c5f",
    "rx_ctl": "5f6d4f53-5f52-5043-5f72-785f63746c5f",
}


def bluetooth(down=False):
    """The KVM's Bluetooth adapter: on and ready for Low Energy, switched off first with `down`."""
    if not os.path.exists("/sys/class/bluetooth/hci0"):
        raise RuntimeError("this KVM has no Bluetooth adapter: put a USB one in it")
    if not _bt_ready():
        # After a KVM reboot: the kernel tried the adapter before the disk with its firmware was there, and gave up on it.
        port = os.path.basename(os.path.realpath("/sys/class/bluetooth/hci0/device"))
        for act in ("unbind", "bind"):
            with open("/sys/bus/usb/drivers/btusb/" + act, "w") as f:
                f.write(port)
        end = time.monotonic() + 15
        while not _bt_ready():
            if time.monotonic() > end:
                raise RuntimeError("the KVM's Bluetooth adapter doesn't start")
            SLEEP(0.5)
    with socket.socket(31, socket.SOCK_RAW, 1) as s:  # AF_BLUETOOTH, BTPROTO_HCI
        for req in ((0x400448CA,) if down else ()) + (0x400448C9,):  # HCIDEVDOWN, HCIDEVUP on hci0
            try:
                fcntl.ioctl(s, req, 0)
            except OSError as e:
                if e.errno != errno.EALREADY:
                    raise
    with _mgmt() as m:
        _mgmt_ask(m, 0x000D, b"\x01")  # Low Energy on: without it every connection is refused


def _bt_ready():
    try:
        with _mgmt() as m:
            return bool(_mgmt_ask(m, 0x0004))  # read its info; refused until the kernel has set it up
    except (RuntimeError, OSError):
        return False


def _mgmt():
    """The kernel's own Bluetooth control channel, the one bluetoothd uses."""
    s = socket.socket(31, socket.SOCK_RAW, 1)
    e = _bt_call(s, "bind", struct.pack("<HHH", 31, 0xFFFF, 3))  # HCI_CHANNEL_CONTROL, on no adapter in particular
    if e:
        s.close()
        raise OSError(e, os.strerror(e))
    s.settimeout(1)
    return s


def _mgmt_ask(s, op, data=b"", sec=5):
    """One command to hci0, and its answer."""
    s.send(struct.pack("<HHH", op, 0, len(data)) + data)
    end = time.monotonic() + sec
    while time.monotonic() < end:
        try:
            p = s.recv(1024)
        except socket.timeout:
            continue
        if len(p) >= 9 and p[:2] in (b"\x01\x00", b"\x02\x00") and struct.unpack("<H", p[6:8])[0] == op:  # complete, status
            if p[8]:
                raise RuntimeError("the Bluetooth adapter refused command 0x%04x: status %d" % (op, p[8]))
            return p[9:]
    raise TimeoutError("the Bluetooth adapter doesn't answer")


def _bt_call(sock, call, addr):
    """bind() or connect() with an address Python's own can't spell. Returns the error number, or 0."""
    libc = ctypes.CDLL(None, use_errno=True)
    return ctypes.get_errno() if getattr(libc, call)(sock.fileno(), addr, len(addr)) else 0


def find_plugs(sec=8):
    """The Shelly plugs in Bluetooth range: {address: name}. The kernel's own discovery: a scan of our own making leaves
    it unable to connect."""
    bluetooth()
    found, end = {}, time.monotonic() + sec
    with _mgmt() as s:
        s.send(struct.pack("<HHHB", 0x0023, 0, 1, 0x06))  # start discovery on hci0: LE, public and random addresses
        while time.monotonic() < end:
            try:
                p = s.recv(1024)
            except socket.timeout:
                continue
            if len(p) < 20 or p[:2] != b"\x12\x00":  # device found
                continue
            ad, i = p[20:], 0
            while i + 1 < len(ad) and ad[i]:
                name = ad[i + 2:i + 1 + ad[i]].decode("utf-8", "replace")
                if ad[i + 1] in (8, 9) and re.match(r"shelly.*plug", name, re.I):
                    found[":".join("%02X" % b for b in p[6:12][::-1])] = name
                i += 1 + ad[i]
        s.send(struct.pack("<HHHB", 0x0024, 0, 1, 0x06))  # stop
        SLEEP(0.5)
    return found


class BleLink:
    """Bluetooth LE attributes over the kernel's own socket: no BlueZ, no bleak. (A Comet's BlueZ is changed: its Connect
    takes an argument, which breaks both.) The plug takes one connection at a time, and the sitter reads it every minute: so
    wait and try again first, and turn the adapter off and on, which cuts any other connection, only after that."""

    def __init__(self, mac, timeout=8, once=False):
        bluetooth()
        for again in (None,) if once else (lambda: SLEEP(3), lambda: bluetooth(down=True), None):
            try:
                self.s = self._connect(mac, timeout)
                break
            except OSError:
                if not again:
                    raise
                again()
        try:
            self._ask(struct.pack("<BH", 0x02, 247), 0x03)  # MTU
            self.handles, at = {}, 1
            while True:  # every characteristic: its value's handle, by UUID
                r = self._ask(struct.pack("<BHHH", 0x08, at, 0xFFFF, 0x2803), 0x09)
                if not r:
                    break
                for i in range(2, len(r), r[1]):
                    at = int.from_bytes(r[i + 3:i + 5], "little")
                    self.handles[r[i + 5:i + r[1]][::-1].hex()] = at
        except BaseException:
            self.s.close()
            raise

    @staticmethod
    def _connect(mac, timeout):
        s = socket.socket(31, socket.SOCK_SEQPACKET, 0)  # BTPROTO_L2CAP
        try:
            s.settimeout(timeout)
            for call, addr in (("bind", "00:00:00:00:00:00"), ("connect", mac)):  # on the LE attribute channel (4)
                e = _bt_call(s, call, struct.pack("<HH6sHBx", 31, 0, bytes.fromhex(addr.replace(":", ""))[::-1], 4, 1))
                if e not in (0, errno.EINPROGRESS):
                    raise OSError(e, os.strerror(e))
            if not select.select([], [s], [], timeout)[1]:
                raise TimeoutError("the plug doesn't answer over Bluetooth")
            e = s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            if e:
                raise OSError(e, os.strerror(e))
            return s
        except BaseException:
            s.close()
            raise

    def _ask(self, pdu, want):
        self.s.send(pdu)
        while True:
            r = self.s.recv(512)
            if not r:
                raise ConnectionError("the plug hung up")
            if r[0] == want:
                return r
            if r[0] == 0x02:  # its own MTU request
                self.s.send(struct.pack("<BH", 0x03, 247))
            elif r[0] == 0x01 and r[1] == pdu[0]:
                if r[4] == 0x0A:  # attribute not found: the end of a list
                    return b""
                raise OSError("Bluetooth attribute error %d" % r[4])

    def _handle(self, uuid):
        return struct.pack("<H", self.handles[uuid.replace("-", "")])

    def write(self, uuid, data):
        self._ask(b"\x12" + self._handle(uuid) + data, 0x13)

    def read(self, uuid):
        return self._ask(b"\x0a" + self._handle(uuid), 0x0B)[1:]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.s.close()
        return False


class ShellyBle:
    """A Shelly Gen2+ plug over Bluetooth, with its own password. Shelly's documented RPC-over-GATT framing: write the
    request's length (4 bytes, big-endian) to tx_ctl and its JSON to data, then read the reply's length from rx_ctl and
    the reply from data. Switch.Set with toggle_after: the plug switches itself back on even if this process dies."""
    kind = "shelly-ble"

    def __init__(self, mac, password=None, link=BleLink, chunk=180):
        self.mac, self.password, self.link, self.chunk, self._id = mac, password, link, chunk, 0

    def rpc(self, method, _on=None, _auth=None, **params):
        if _on is None:
            with self.link(self.mac) as g:
                return self.rpc(method, g, **params)
        self._id += 1
        frame = {"id": self._id, "src": "housesitter", "method": method, "params": params}
        if _auth:
            frame["auth"] = _auth  # in the request frame, beside params (Shelly's Gen2 authentication docs)
        req = json.dumps(frame).encode("utf-8")
        _on.write(SHELLY["tx_ctl"], len(req).to_bytes(4, "big"))
        for i in range(0, len(req), self.chunk):
            _on.write(SHELLY["data"], req[i:i + self.chunk])
        n, end = 0, time.monotonic() + 8
        while not n and time.monotonic() < end:
            n = int.from_bytes(_on.read(SHELLY["rx_ctl"])[:4], "big")
        buf = b""
        while len(buf) < n:
            part = _on.read(SHELLY["data"])
            if not part:
                break
            buf += part
        if not n or len(buf) < n:
            raise RuntimeError("the plug didn't answer %s" % method)
        reply = json.loads(buf.decode("utf-8"))
        err = reply.get("error")
        if err and err.get("code") == 401 and self.password and _auth is None:
            return self.rpc(method, _on, shelly_rpc_auth(err, self.password), **params)
        if err:
            raise RuntimeError("the plug refused %s: %s" % (method, "wrong password" if err.get("code") == 401 else err.get("message", err)))
        return reply.get("result") or {}

    def status(self, on=None):
        s = self.rpc("Switch.GetStatus", on, id=0)
        return {"on": bool(s.get("output")), "watts": s.get("apower")}

    def glance(self):
        """status() for the look every minute: one short try, so a plug that's gone can't hold up the watch."""
        with self.link(self.mac, 4, True) as g:
            return self.status(g)

    def cycle(self, off_sec=10):
        return self.rpc("Switch.Set", id=0, on=False, toggle_after=off_sec)

    def on(self):
        return self.rpc("Switch.Set", id=0, on=True)


def adopt_plug(mac=None, find=find_plugs, link=BleLink, seal=None, name="mac"):
    """Make the plug safe on a Mac's cord, with no app and no Wi-Fi: its own password (made and sealed here, before the
    plug has it, so a crash can't lose it), on after an outage, never off by itself, and every other way in closed. Then
    each setting is read back, and with nothing drawing power it is switched off and seen to come back by itself."""
    if not mac:
        found = find()
        if len(found) != 1:
            raise RuntimeError("more than one plug answers (%s): name one" % ", ".join("%s %s" % f for f in found.items()) if found else "no Shelly plug answers over Bluetooth: is it plugged in, near this KVM?")
        mac = next(iter(found))
    password = load_secret("plug")
    if not password:
        password = base64.urlsafe_b64encode(os.urandom(18)).decode("ascii")
        (seal or store_secret)("plug", password)
    p = ShellyBle(mac, password, link)
    with link(mac) as g:
        dev = p.rpc("Shelly.GetDeviceInfo", g)
        try:
            idle = p.status(g)["watts"] == 0
        except RuntimeError as e:
            if "wrong password" not in str(e):
                raise
            raise RuntimeError("%s has a password this KVM doesn't hold. Reset the plug (hold its button for 10 seconds), then adopt it again" % dev["id"]) from None
        p.rpc("Switch.SetConfig", g, id=0, config={"name": "%s-power" % name, "initial_state": "on", "auto_on": False, "auto_off": False, "autorecover_voltage_errors": True})
        p.rpc("Cloud.SetConfig", g, config={"enable": False})
        p.rpc("WiFi.SetConfig", g, config={"ap": {"enable": False}})  # its own open network; plug_wifi may have joined it to yours
        if dev.get("matter"):
            p.rpc("Matter.SetConfig", g, config={"enable": False})
        p.rpc("Schedule.DeleteAll", g)
        if not dev.get("auth_en"):
            p.rpc("Shelly.SetAuth", g, user="admin", realm=dev["id"], ha1=_h("admin:%s:%s" % (dev["id"], password)))
        restart = idle and p.rpc("Sys.GetStatus", g).get("restart_required")
        if restart:
            p.rpc("Shelly.Reboot", g)
    if restart:
        SLEEP(8)
    with link(mac) as g:
        sw, wifi, dev = p.rpc("Switch.GetConfig", g, id=0), p.rpc("WiFi.GetConfig", g), p.rpc("Shelly.GetDeviceInfo", g)
        checks = {"password set": dev.get("auth_en") is True, "on after an outage": sw.get("initial_state") == "on", "no auto-off": sw.get("auto_off") is False,
                  "cloud off": p.rpc("Cloud.GetConfig", g).get("enable") is False, "its own open Wi-Fi off": not (wifi.get("ap") or {}).get("enable"),
                  "Matter off": not dev.get("matter"), "no schedule": not p.rpc("Schedule.List", g).get("jobs"), "no script": not p.rpc("Script.List", g).get("scripts")}
        try:
            ShellyBle(mac, None, link).rpc("Switch.GetStatus", g, id=0)
            checks["refuses anyone without the password"] = False
        except RuntimeError as e:
            checks["refuses anyone without the password"] = "wrong password" in str(e)
        if idle and all(checks.values()) and p.status(g)["watts"] == 0:  # again: a cord may have moved since
            p.rpc("Switch.Set", g, id=0, on=False, toggle_after=4)
            off = not p.status(g)["on"]
            SLEEP(6)
            checks["switches off and comes back by itself"] = off and p.status(g)["on"]
        now = p.status(g)
    return dict(now, ok=all(checks.values()), checks=checks, power={"kind": "shelly-ble", "mac": mac, "id": dev["id"], "model": dev.get("model")})


def plug_wifi(power, wifi=None, sec=40):
    """Join the plug to the Wi-Fi network the KVM's Mac is at (`wifi`: {"ssid", "pass"}), so a Mac can switch it when this
    KVM is down. Only a plug that already has its password, and one that can't join goes back to Bluetooth alone.
    Returns where it answers and its password, for the Mac that asked over root SSH."""
    with power.link(power.mac) as g:
        if not power.password or power.rpc("Shelly.GetDeviceInfo", g).get("auth_en") is not True:
            raise RuntimeError("the plug has no password yet: adopt it first")
        if wifi:
            power.rpc("WiFi.SetConfig", g, config={"sta": {"ssid": wifi["ssid"], "pass": wifi["pass"], "is_open": False, "enable": True, "ipv4mode": "dhcp"}})
    s, end = {}, time.monotonic() + (sec if wifi else 0)
    while True:  # a new connection each time: the plug can drop one while its radio joins a network
        try:
            s = power.rpc("WiFi.GetStatus")
        except (OSError, RuntimeError) as e:
            s = {"status": str(e)}
        if s.get("status") == "got ip" or time.monotonic() >= end:  # before that its address reads 0.0.0.0
            break
        SLEEP(3)
    if s.get("status") != "got ip":
        if wifi:
            power.rpc("WiFi.SetConfig", config={"sta": {"enable": False}})
        raise RuntimeError("the plug did not join the network in %d s (%s); its Wi-Fi is off again" % (sec, s.get("status")) if wifi else "the plug is on no Wi-Fi network")
    return {"ok": True, "ip": s["sta_ip"], "password": power.password}


class CommandPower:
    """Any plug or relay you can drive from a shell: {"kind": "command", "cycle": "...", "on": "...", "status": "..."}.
    status prints JSON {"on": bool, "watts": number} (optional). Commands run without a shell from a word list."""
    kind = "command"

    def __init__(self, cfg, run=subprocess.run):
        self.cfg, self.run = cfg, run

    def _do(self, key):
        cmd = self.cfg.get(key)
        if not cmd:
            raise RuntimeError("no %s command configured" % key)
        args = cmd if isinstance(cmd, list) else cmd.split()
        r = self.run(args, capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            raise RuntimeError("%s command failed: %s" % (key, (r.stderr or r.stdout)[:120]))
        return r.stdout

    def status(self):
        if not self.cfg.get("status"):
            raise RuntimeError("no status command")
        j = json.loads(self._do("status"))
        return {"on": j.get("on"), "watts": j.get("watts")}

    def cycle(self, off_sec=10):
        return self._do("cycle").strip()[:120]

    def on(self):
        return self._do("on").strip()[:120]


def make_power(cfg):
    p = cfg.get("power") or {}
    k = p.get("kind")
    if k == "shelly-ble" and p.get("mac"):
        return ShellyBle(p["mac"], load_secret("plug"))
    if k == "command":
        return CommandPower(p)
    return None


# ---------- secrets at rest ----------

HW_IDS = ("/sys/block/mmcblk0/device/cid", "/sys/block/mmcblk1/device/cid", "/proc/device-tree/serial-number")
SOFT_IDS = ("/etc/machine-id",)
SECRET_NAMES = ("mac", "kvmd", "outbox", "plug", "ntfy")
# Any other secret is named by its owner: lower-case letters, digits and dashes, starting with a letter.
SECRET_NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
# The KVM's own credentials: the sitter uses them itself and never types them into the Mac.
KVM_OWN_SECRETS = ("kvmd", "outbox", "plug", "ntfy")


def secret_name_ok(name):
    return isinstance(name, str) and bool(SECRET_NAME_RE.match(name))


def secret_names():
    """Every secret name this sitter knows of: the built-in ones, and each named <name>.cred stored here."""
    extra = []
    try:
        for f in os.listdir(HOME):
            if f.endswith(".cred") and secret_name_ok(f[:-5]) and f[:-5] not in SECRET_NAMES:
                extra.append(f[:-5])
    except OSError:
        pass
    return list(SECRET_NAMES) + sorted(extra)


def device_key(paths=None):
    """A key from this device's own ids: the eMMC CID and the SoC serial (hardware), else machine-id. Returns
    (key, binding). Not a defence against root on this KVM; it makes a copied file (a backup, a support bundle, a
    pulled card image) useless anywhere else."""
    found = []
    for group, label in ((paths or HW_IDS, "hardware"), (SOFT_IDS if paths is None else (), "machine-id")):
        for p in group:
            try:
                with open(p, "rb") as f:
                    v = f.read().strip(b"\x00\n ")
                if v:
                    found.append(v)
            except OSError:
                pass
        if found:
            return hashlib.sha256(b"housesitter secret v1\x00" + b"\x00".join(found)).digest(), label
    raise RuntimeError("no device id to bind secrets to")


def _stream(key, nonce, n):
    out, i = b"", 0
    while len(out) < n:
        out += hmac.new(key, nonce + i.to_bytes(4, "big"), hashlib.sha256).digest()
        i += 1
    return out[:n]


def seal(plain, key):
    """HMAC-SHA256 in counter mode, then encrypt-then-MAC: standard library only, because a KVM's Python may have no
    AES module and nothing should need installing on it."""
    ek = hmac.new(key, b"enc", hashlib.sha256).digest()
    mk = hmac.new(key, b"mac", hashlib.sha256).digest()
    nonce = os.urandom(16)
    ct = bytes(a ^ b for a, b in zip(plain, _stream(ek, nonce, len(plain))))
    tag = hmac.new(mk, nonce + ct, hashlib.sha256).digest()
    return "hs1:" + base64.b64encode(nonce + ct + tag).decode("ascii")


def unseal(text, key):
    if not text.startswith("hs1:"):
        raise ValueError("not a sealed secret")
    raw = base64.b64decode(text[4:])
    nonce, ct, tag = raw[:16], raw[16:-32], raw[-32:]
    ek = hmac.new(key, b"enc", hashlib.sha256).digest()
    mk = hmac.new(key, b"mac", hashlib.sha256).digest()
    if not hmac.compare_digest(tag, hmac.new(mk, nonce + ct, hashlib.sha256).digest()):
        raise ValueError("secret does not open on this device (moved, or the device ids changed)")
    return bytes(a ^ b for a, b in zip(ct, _stream(ek, nonce, len(ct))))


def store_secret(name, value, key=None):
    if not secret_name_ok(name):
        raise ValueError("a secret's name is 1-32 lower-case letters, digits and dashes, starting with a letter (like setup-password)")
    if not value or len(value) > 512 or "\n" in value:
        raise ValueError("refusing: empty, too long, or more than one line")
    key, binding = (key, "given") if key else device_key()
    p = os.path.join(HOME, name + ".cred")
    fd = os.open(p + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(seal(value.encode("utf-8"), key))
    os.chmod(p + ".new", 0o600)
    os.replace(p + ".new", p)
    if load_secret(name, key) != value:
        raise RuntimeError("stored secret did not read back")
    # The receipt says nothing about the value, not even its length.
    return {"stored": name, "bound_to": binding}


def load_secret(name, key=None):
    if not secret_name_ok(name):
        return None
    try:
        with open(os.path.join(HOME, name + ".cred")) as f:
            text = f.read().strip()
    except OSError:
        return None
    if not text.startswith("hs1:"):
        return None
    try:
        return unseal(text, key or device_key()[0]).decode("utf-8")
    except (ValueError, RuntimeError):
        return None


def has_secret(name):
    return load_secret(name) is not None


# ---------- the peer link: who signed a message, and what its owner has authorized ----------
# A message on the peer link is plain text in a gist, so anything on the Mac can say anything. Trust comes from a key:
# `adopt` seals one per controller Mac here (peer-<kid>.cred, as every secret) over root SSH, with the owner's standing
# authorization in peer-trust.json. A message signed by such a key, asking for an op the owner authorized, is the
# owner's own ask: no one has to confirm it at a console. The signature is HMAC-SHA256 over peer_canonical(), the same
# bytes src/peer-sign.mjs signs (spec/peer-sign-cases.json holds the vectors both read).
PEER_OPS = ("root-key", "seal-secret", "signin")
PEER_MAX_AGE_SEC = 24 * 3600


def peer_canonical(msg):
    for k in ("id", "at", "from", "to", "op", "re"):
        if "\n" in str(msg.get(k) or ""):
            raise ValueError("a newline in %s" % k)
    return "\n".join(["housesitter-peer-v1", str(msg.get("id") or ""), str(msg.get("at") or ""), str(msg.get("from") or ""),
                      str(msg.get("to") or ""), str(msg.get("op") or ""), str(msg.get("re") or ""), str(msg.get("text") or "")])


def peer_trust_path():
    return os.path.join(HOME, "peer-trust.json")


def peer_trust_load():
    try:
        with open(peer_trust_path()) as f:
            t = json.load(f)
    except (OSError, ValueError):
        t = {}
    t = t if isinstance(t, dict) else {}
    return {"keys": t.get("keys") if isinstance(t.get("keys"), dict) else {}, "standing_auth": t.get("standing_auth") if isinstance(t.get("standing_auth"), dict) else None}


def peer_trust_add(kid, key_hex, mac=None, standing_auth=None, role="controller"):
    """Seal one signer's key and record it (never the key) in peer-trust.json, with the standing authorization."""
    if not re.match(r"^[a-z][a-z0-9-]{0,26}$", kid or ""):
        raise ValueError("a key id is 1-27 lower-case letters, digits and dashes, starting with a letter")
    if not re.match(r"^[0-9a-f]{64}$", key_hex or ""):
        raise ValueError("a peer key is 64 hex characters")
    if standing_auth is not None:
        ops = standing_auth.get("ops") if isinstance(standing_auth, dict) else None
        if not isinstance(ops, list) or not ops or any(o not in PEER_OPS for o in ops):
            raise ValueError("standing_auth.ops must be a non-empty list of %s" % ", ".join(PEER_OPS))
    store_secret("peer-" + kid, key_hex)
    t = peer_trust_load()
    t["keys"][kid] = {"mac": mac, "role": role}
    if standing_auth is not None:
        t["standing_auth"] = {k: standing_auth.get(k) for k in ("by", "on", "ops", "quote")}
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    tmp = peer_trust_path() + ".new"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(t, f)
    os.replace(tmp, peer_trust_path())
    return {"kid": kid, "keys": sorted(t["keys"]), "standing_auth": t["standing_auth"]}


def secrets_held():
    """Each named secret and whether it can be used. A Mac's signing key also has to be in peer-trust.json, or
    peer_verify refuses it."""
    trusted = peer_trust_load()["keys"]
    return {n: has_secret(n) and (not n.startswith("peer-") or n[5:] in trusted) for n in secret_names()}


def peer_verify(msg, now=None):
    """Who really sent this message and whether its op is authorized: {verified, authorized, kid?, mac?, op?, reason?}.
    Unsigned, an unknown key, a bad signature, a stale message or an op nobody authorized: not authorized, never an
    error. The caller decides what to do with an unverified ask; a verified one needs no console confirmation."""
    now = time.time() if now is None else now
    sig = msg.get("sig") if isinstance(msg, dict) else None
    if not isinstance(sig, dict) or not sig.get("kid") or not sig.get("mac"):
        return {"verified": False, "authorized": False, "reason": "unsigned"}
    kid = str(sig["kid"])
    trust = peer_trust_load()
    if kid not in trust["keys"]:
        return {"verified": False, "authorized": False, "kid": kid, "reason": "unknown key"}
    key = load_secret("peer-" + kid) if re.match(r"^[a-z][a-z0-9-]{0,26}$", kid) else None
    if not key:
        return {"verified": False, "authorized": False, "kid": kid, "reason": "the key does not open on this KVM"}
    try:
        want = hmac.new(bytes.fromhex(key), peer_canonical(msg).encode("utf-8"), hashlib.sha256).hexdigest()
    except ValueError:
        return {"verified": False, "authorized": False, "kid": kid, "reason": "malformed message"}
    if not hmac.compare_digest(want, str(sig["mac"])):
        return {"verified": False, "authorized": False, "kid": kid, "reason": "bad signature"}
    try:
        at = datetime.datetime.fromisoformat(str(msg.get("at")).replace("Z", "+00:00")).timestamp()
    except ValueError:
        at = None
    if at is None or abs(now - at) > PEER_MAX_AGE_SEC:
        return {"verified": False, "authorized": False, "kid": kid, "reason": "stale"}
    out = {"verified": True, "authorized": False, "kid": kid, "mac": trust["keys"][kid].get("mac")}
    op = msg.get("op")
    if op:
        out["op"] = op
        sa = trust["standing_auth"]
        if op not in PEER_OPS:
            out["reason"] = "no such op"
        elif not sa or op not in (sa.get("ops") or []):
            out["reason"] = "the owner has not authorized %s" % op
        else:
            out["authorized"], out["by"] = True, sa.get("by")
    return out


# ---------- unlock: only at the password prompt, typed by the sitter itself ----------

def look_now(kvmd, cfg):
    """Wake the display with a lone Shift (it types nothing), then read the whole screen fresh."""
    try:
        kvmd.post("/hid/events/send_key?key=ShiftLeft", timeout=10)
    except Exception:  # noqa: BLE001
        pass
    SLEEP(1.5)
    return classify_screen(ocr_text(kvmd), cfg.get("user_names") or ())


SLEEP = time.sleep


LESSON = {"boot": "FileVault", "lock": "lock-screen", "grid": "user-list"}


def lock_policy(cfg):
    """unlock_lock_screen: false (the default: a plain lock screen is your lock, unlocked only when you ask over SSH; the
    login window a restart ends at is not, see restart_step),
    "on_request" (also while an agent's want-desktop request stands) or true (any lock screen it sees)."""
    p = cfg.get("unlock_lock_screen", False)
    return p if p in (True, "on_request") else False


OUTBOX_TTL_MS = 5 * 60000


def desktop_wanted(now=None, request=None):
    """The clock must be inside the saved window, including after a reboot before time sync."""
    now = now if now is not None else int(time.time() * 1000)
    w = load("desktop_wanted.json", {})
    if request is not None and request != w:
        return False
    if not isinstance(w, dict) or type(w.get("at")) is not int or type(w.get("until")) is not int:
        return False
    active = w["at"] <= now <= w["until"]
    if not str(w.get("by")).startswith("outbox:"):
        return active
    expires = w.get("expires_mono")
    if (active and now - w["at"] < OUTBOX_TTL_MS and w.get("boot") and w["boot"] == kvm_boot_id()
            and type(expires) in (float, int) and time.monotonic() < expires):
        return True
    # Never revive an expired window on a later clock correction, or erase a newer request.
    with _Locked():
        if load("desktop_wanted.json", None) == w:
            save("desktop_wanted.json", {})
    return False


def standing_expiry(cfg, by, now, expired, request=None):
    """A slow frame or disk write must not carry the lock watch past the original outbox deadline."""
    if by in ("request", "attended-test", "want-desktop", "restart") or lock_policy(cfg) != "on_request":
        return expired
    w = load("desktop_wanted.json", {}) if request is None else request
    if not desktop_wanted(now, w):
        return lambda: True
    if str(w.get("by")).startswith("outbox:"):
        return lambda: (expired and expired()) or not desktop_wanted(request=w)
    return expired


def want_desktop(minutes=10, by="agent", now=None, deadline=None):
    now = now if now is not None else int(time.time() * 1000)
    try:
        minutes = max(1, min(int(minutes), 60))
    except (TypeError, ValueError):
        minutes = 10
    until = now + minutes * 60000
    if deadline is None and str(by).startswith("outbox:"):
        deadline = now + OUTBOX_TTL_MS
    if deadline is not None:
        # desktop_wanted includes the final millisecond. A restart must never extend this request.
        until = min(until, deadline - 1)
        minutes = math.ceil((until - now) / 60000)
    w = {"until": until, "by": str(by)[:60], "at": now}
    if deadline is not None:
        w.update(boot=kvm_boot_id(), expires_mono=time.monotonic() + (until + 1 - now) / 1000)
    with _Locked():
        save("desktop_wanted.json", w)
    return {"until": until, "minutes": minutes}


def desktop_given(now):
    """An agent asks for the desktop once. When it has been there, the request is spent: a Mac locked after that was locked
    on purpose, and stays so until somebody asks again."""
    w = load("desktop_wanted.json", {})
    if isinstance(w, dict) and type(w.get("at")) is int and w["at"] <= now:  # not one made since that look at the screen
        with _Locked():
            if load("desktop_wanted.json", None) == w:
                save("desktop_wanted.json", {})


def lock_allowed(cfg, now=None, request=None):
    p = lock_policy(cfg)
    return p is True or (p == "on_request" and desktop_wanted(now, request))


def kinds_for(cfg, by, now=None, request=None):
    """The lessons the sitter may act on for this caller. You over SSH ("request", "attended-test"): every lesson.
    So does the boot watch once it has seen the Mac restart ("restart", see restart_step). Anyone else (the boot watch
    before that, the rules, the outbox): the FileVault lesson, plus the lock screen and the login window's user list
    only when unlock_lock_screen allows it right now."""
    if by in ("request", "attended-test", "restart") or lock_allowed(cfg, now, request):
        return ("boot", "lock", "grid")
    return ("boot",)


def see_field(cfg, kvmd, kinds=("boot",)):
    """A fresh look: is a password prompt the sitter may type at (a lesson of one of `kinds`) visible on the KVM's own
    picture? Returns (visible, what it is, how). With OCR, the field's own words; without, a match of a frame against a
    prompt an operator taught the sitter while looking at it (learn-prompt). Nothing else counts."""
    if second_lessons().get("second_form"):
        raw = frame_raw(kvmd)
        if raw and second_form_on(frame_features(*raw)):
            return False, "the second login's own form, where this Mac's password doesn't belong", "frame"
    try:
        kind = look_now(kvmd, cfg)
        ok = (kind == "filevault" and "boot" in kinds) or (kind == "login" and "lock" in kinds)
        return ok, kind, "ocr"
    except Exception:  # noqa: BLE001
        pass
    raw = frame_raw(kvmd)
    if not raw:
        return False, "unknown", "frame"
    f = frame_features(*raw)
    seen = prompt_seen(f)
    if seen[0] and seen[3] not in kinds:
        return False, "the lock screen it was taught (it types there only when you ask, or when unlock_lock_screen allows)", "frame"
    return seen[0], (LESSON[seen[3]] if seen[0] else classify_frame(f)), "frame"


# ---------- the password gate ----------
# A stored password is never typed until it has proven itself (a wrong password typed again and again risks a FileVault
# or account lockout). "unverified" is the default, and every new password starts there: never typed. "trial": an
# operator armed exactly one supervised try. "verified": that try was followed by the Mac's own desktop within
# VERIFY_SEC. A desktop that appears without our try (someone else unlocked it, or it never locked) never counts.
VERIFY_SEC = 120
TRUST = ("unverified", "trial", "verified")


def password_gate():
    g = load("password.json", {}) or {}
    return g if g.get("trust") in TRUST else {"trust": "unverified", "why": "never verified"}


def set_password_trust(trust, why, now=None, **extra):
    if trust not in TRUST:
        raise ValueError("trust must be one of %s" % ", ".join(TRUST))
    g = dict(trust=trust, why=why, at=now if now is not None else int(time.time() * 1000), **extra)
    save("password.json", g)
    return g


def gate_refusal(g):
    if g["trust"] == "verified":
        return None
    if g["trust"] == "trial" and not g.get("tried_at"):
        return None
    if g["trust"] == "trial":
        return "the one trial try is used; waiting to see whether it reached the desktop"
    return "the stored password is unverified, so it is never typed. Arm one supervised try: housesitter unlock <mac> --trial --why \"<who asked>\""


def settle_trial(now, desktop, log=None):
    """After the trial try: verified only when that try is followed by the desktop within VERIFY_SEC; back to
    unverified once the window passes without it."""
    g = password_gate()
    t = g.get("tried_at")
    if g["trust"] != "trial" or not t:
        return g["trust"]
    if desktop and 0 <= now - t <= VERIFY_SEC * 1000:
        set_password_trust("verified", "the trial try at %d reached the desktop at %d" % (t, now), now)
        if log:
            log("password verified: the trial try reached the desktop")
        return "verified"
    if now - t > VERIFY_SEC * 1000:
        set_password_trust("unverified", "the trial try at %d did not reach the desktop within %d s" % (t, VERIFY_SEC), now)
        if log:
            log("the trial password did not unlock the Mac: back to unverified, nothing more is typed")
        return "unverified"
    return "trial"


UNLOCK_KINDS = ("unlock", "unlock_test")
SWITCH_BACK = "unlock_back"  # from the second login back to this one: its own hourly budget, so FileVault's tries stay whole


def typing_budget(st, now, rules=DEFAULTS, bcfg=None, kind="unlock"):
    """Limits that live in state.json, so a KVM reboot can't reset them: tries since the Mac was last seen at its
    desktop (per boot, counting every kind of try), tries in the last hour, and a pause after each try. Write-ahead
    entries count too. An attended test ("unlock_test": you, over SSH, locking and unlocking on purpose) has its own
    hourly budget, so testing never uses up the tries a FileVault screen after a panic may need."""
    bcfg = bcfg or BOOT
    ledger = st.get("ledger") or []
    since = st.get("desktop_at") or 0
    tries = [e for e in ledger if e.get("kind") in UNLOCK_KINDS and e.get("at", 0) > since]
    if len(tries) >= bcfg["per_boot"]:
        return "%d tries since the Mac was last at its desktop, so it stops. Fix: housesitter secret <mac> mac-password, then housesitter adopt <mac>" % len(tries)
    limit = rules["attended_test_unlocks_per_hour"] if kind == "unlock_test" else rules["unlocks_per_hour"]
    if len(_recent(ledger, kind, now, 60)) >= limit:
        return "%s budget used (%d in the last hour)" % ("attended-test" if kind == "unlock_test" else "unlock", limit)
    if tries and now - tries[-1]["at"] < bcfg["retry_sec"] * 1000:
        return "waiting %d s after the last try" % bcfg["retry_sec"]
    return None


def budgets(st, now, rules=DEFAULTS, bcfg=None):
    """What `housesitter doctor` shows: each limit, how much of it is used, and when the hourly and daily ones free up."""
    bcfg = bcfg or BOOT
    ledger = st.get("ledger") or []
    since = st.get("desktop_at") or 0
    hour = _recent(ledger, "unlock", now, 60)
    test = _recent(ledger, "unlock_test", now, 60)
    day = _recent(ledger, "power_cycle", now, 24 * 60)
    return {"unlock_since_desktop": [len([e for e in ledger if e.get("kind") in UNLOCK_KINDS and e.get("at", 0) > since]), bcfg["per_boot"]],
            "unlock_hour": [len(hour), rules["unlocks_per_hour"]], "unlock_hour_frees_at": min(e["at"] for e in hour) + 3600000 if hour else None,
            "unlock_test_hour": [len(test), rules["attended_test_unlocks_per_hour"]],
            "cycles_day": [len(day), rules["cycles_per_day"]], "cycles_day_frees_at": min(e["at"] for e in day) + 86400000 if day else None,
            "type_secret_hour": [len(_recent(ledger, "type_secret", now, 60)), TYPE_SECRETS_PER_HOUR],
            "notify_hour": [len(_recent(ledger, "ping", now, 60)), PINGS_PER_HOUR],
            "revive_hour": [len(_recent(ledger, "revive", now, 60)), rules["revives_per_hour"]],
            "blocked": typing_budget(st, now, rules, bcfg)}


def merge_ledger(a, b):
    """Two copies of the ledger (the file's, then this process's) into one: by id where there is one, field by field
    (so `judged` and the like survive), a finished result beating "started" either way; oldest first, the last 200."""
    out, idx = [], {}
    for e in (a or []) + (b or []):
        k = e.get("id") or "%s@%s" % (e.get("kind"), e.get("at"))
        if k in idx:
            old = out[idx[k]]
            m = dict(old, **e)
            if e.get("result") == "started" and old.get("result") not in (None, "started"):
                m["result"] = old["result"]
                m["kind"] = old["kind"]
            out[idx[k]] = m
            continue
        idx[k] = len(out)
        out.append(dict(e))
    out.sort(key=lambda e: e.get("at", 0))
    return out[-200:]


class _Locked:
    """An exclusive lock on state.json's neighbour, so the daemon and `sitter.py do` never interleave a read-modify-write."""

    def __enter__(self):
        try:
            os.makedirs(HOME, mode=0o700, exist_ok=True)
            self.f = open(os.path.join(HOME, "state.lock"), "a")
            fcntl.flock(self.f, fcntl.LOCK_EX)
        except (ImportError, OSError):
            self.f = None
        return self

    def __exit__(self, *a):
        if self.f:
            self.f.close()
        return False


def save_state(st, keys=()):
    """Write back this process's ledger (merged with the file's) and only the other fields it owns (`keys`). Everything
    else in state.json stays as the file has it, so a slow writer can't roll back another's inbox ETag, seen ids,
    boot watch or rules memory."""
    with _Locked():
        _save_state(st, keys)


def _save_state(st, keys=()):
    disk = load("state.json", {"mem": None, "ledger": []})
    disk["ledger"] = merge_ledger(disk.get("ledger"), st.get("ledger"))
    for k in keys:
        if k in st:
            disk[k] = st[k]
    save("state.json", disk)
    st["ledger"] = disk["ledger"]


def write_ahead(st, entry, refusal=lambda ledger: None):
    """Record an unlock or power action as started, on disk, before doing it: a crash or a KVM reboot mid-action still
    counts it against every budget. `refusal` reads the ledger as it is on disk at that moment, with what another
    process has just started; if it gives a reason, nothing is recorded and the reason comes back instead."""
    entry = dict(entry, result="started", id="%s-%d-%s" % (entry["kind"], entry["at"], base64.b16encode(os.urandom(3)).decode("ascii").lower()))
    with _Locked():
        why = refusal(merge_ledger(load("state.json", {}).get("ledger"), st.get("ledger")))
        if why:
            return why
        st.setdefault("ledger", []).append(entry)
        _save_state(st)
    return entry


def finish(st, entry, result, refused=False):
    for e in st.get("ledger") or []:
        if e.get("id") == entry["id"]:
            e["result"] = result
            if refused:
                e["kind"] = entry["kind"] + "_refused"
    entry["result"] = result
    save_state(st)
    return result


NO_PASSWORD = "no password on the sitter (housesitter adopt <mac> provisions it)"


def typing_refusal(cfg, st, now, kind, gate=None):
    """Why it may not type the password now, whatever is on the screen, or None."""
    if cfg.get("unlock") is False:
        return "unlock is off in this sitter's config"
    return gate_refusal(gate or password_gate()) or typing_budget(st, now, dict(DEFAULTS, **cfg.get("rules", {})), dict(BOOT, **cfg.get("boot", {})), kind)


def type_at_field(cfg, kvmd, st, now, why, by, log=lambda m: None, secret=None, visible=None, expired=None):
    """The only way the password is typed. Gate, then budgets, then a fresh look for a prompt this caller may type at,
    then a write-ahead entry, then the keys. `visible` lets a caller pass the look it has just taken."""
    g = password_gate()
    test = by == "attended-test"
    if test and cfg.get("unlock") is not False and g["trust"] != "verified":
        return "refused: an attended test needs a verified password (arm and prove one try first: housesitter unlock <mac> --trial)"
    kind = "unlock_test" if test else SWITCH_BACK if by == "second-login" else "unlock"
    r = typing_refusal(cfg, st, now, kind, g)
    if r:
        return "refused: %s" % r
    pw = (secret or load_secret)("mac")
    if not pw:
        return "refused: %s" % NO_PASSWORD
    seen, what, how = visible if visible is not None else see_field(cfg, kvmd, kinds_for(cfg, by, now))
    if not seen:
        return "refused: no password prompt it may type at is on the KVM's own picture (it reads as %s, by %s); blind unlock is unsupported" % (what, how)
    if what not in ("filevault", "FileVault"):
        expired = standing_expiry(cfg, by, now, expired)
    if expired and expired():
        return "refused: request expired while checking the screen"
    if cfg.get("dry_run"):
        return "dry-run: would type at the %s prompt" % what
    if g["trust"] == "trial" and expired:
        # Reserve the one try without making it eligible for verification until input actually finishes.
        reserved = set_password_trust("unverified", "the trial has not finished", now)
    elif g["trust"] == "trial":
        set_password_trust("trial", g.get("why", "armed"), now, tried_at=now)
    entry = write_ahead(st, {"at": now, "kind": kind, "state": "filevault", "by": by, "why": why, "trust": g["trust"]})
    if expired and expired():
        return finish(st, entry, "refused: request expired before typing", refused=True)
    try:
        type_password(kvmd, pw)
        if g["trust"] == "trial" and expired and password_gate() == reserved:
            set_password_trust("trial", g.get("why", "armed"), now, tried_at=now)
        res = "typed the password at the %s prompt %s (%s, password %s)" % (what, "it was taught" if how == "frame" else "it read", how, g["trust"])
    except Exception as e:  # noqa: BLE001
        res = "failed: %s" % str(e)[:120]
    log("unlock: %s" % res)
    return finish(st, entry, res)


def click_at(kvmd, fx, fy, expired=None):
    """A left click at a fraction of the screen (the KVM's absolute mouse lands on the display it sees)."""
    x, y = max(-32768, min(32767, int(-32768 + fx * 65535))), max(-32768, min(32767, int(-32768 + fy * 65535)))
    kvmd.post("/hid/events/send_mouse_move?to_x=%d&to_y=%d" % (x, y), timeout=10)
    SLEEP(0.25)
    if expired and expired():
        return False
    kvmd.post("/hid/events/send_mouse_button?button=left&state=true", timeout=10)
    SLEEP(0.08)
    kvmd.post("/hid/events/send_mouse_button?button=left&state=false", timeout=10)


def wake(kvmd):
    """A lone Shift: wakes a sleeping display or a screen saver and types nothing."""
    try:
        kvmd.post("/hid/events/send_key?key=ShiftLeft", timeout=10)
    except Exception:  # noqa: BLE001
        pass


def show_field(kvmd):
    """A lone Backspace: shows a lock screen's hidden password field and types nothing. Only where field_hidden says so,
    because on a desktop it would delete something. Not Escape: at a login window it leaves the password field."""
    kvmd.post("/hid/events/send_key?key=Backspace", timeout=10)


def grab_frame(kvmd):
    raw = frame_raw(kvmd)
    return frame_features(*raw) if raw else None


OPENED = "something other than a login screen is up"
GLIMPSED = "something other than a login screen showed for a moment"


def unlock_steps(cfg, kvmd, st, now, why, by, log=lambda m: None, secret=None, grab=None, click=None, confirm_sec=20, tries=8, expired=None, unseen_sec=None, last_seen=None):
    """From whatever the KVM sees to the desktop, one step at a time, each from a fresh frame:
      - a dark display or a screen saver: Shift (wakes it, types nothing);
      - the login window's list of users, taught with its account tile (learn-prompt --grid): click that tile;
      - a password prompt this caller may type at: type (type_at_field's gates), then watch for the desktop;
      - a taught lock screen hiding its password field: Backspace (shows the field, types nothing);
      - anything else: Shift once more, then give up and say so.
    Never Escape: at a macOS login window it leaves the password field for the list of users (2026-11-08).
    `unseen_sec` is for a login after a restart: it wakes nothing, and stops at a screen it doesn't know that its own
    click didn't bring. No key or click comes later than that after the last look that showed a login screen began
    (`last_seen`, the KVM's uptime, to begin with), however slow a look or a match is: somebody may have logged in."""
    known = last_seen
    if unseen_sec is not None:
        asked = expired

        def expired():
            return not 0 <= uptime_s() - known <= unseen_sec or bool(asked and asked())
    request = load("desktop_wanted.json", {}) if lock_policy(cfg) == "on_request" else None
    kinds = kinds_for(cfg, by, now, request)
    if by == "lock-watch" and "lock" not in kinds:
        return "refused: request expired before checking the screen"
    if "lock" in kinds:
        expired = standing_expiry(cfg, by, now, expired, request)
    if grab is None:
        try:
            ocr_text(kvmd)
            # A KVM whose OCR works (PiKVM and most others) reads the prompt's own words instead: one gated try.
            return type_at_field(cfg, kvmd, st, now, why, by, log, secret, expired=expired)
        except Exception:  # noqa: BLE001  (no OCR here, as on a GL.iNet Comet: frames and lessons below)
            pass
    look = grab or (lambda: grab_frame(kvmd))

    def grab():
        try:
            return look()
        except Exception:  # noqa: BLE001
            if unseen_sec is None:
                raise
            return None
    click = click or (lambda fx, fy: click_at(kvmd, fx, fy, expired) if expired else click_at(kvmd, fx, fy))
    steps, clicks, shown, t = [], 0, 0, now

    def pause(sec):
        nonlocal t
        SLEEP(sec)
        t += int(sec * 1000)
    done = lambda: ", ".join(steps) or "no steps"  # noqa: E731
    for _ in range(tries):
        began = uptime_s()
        f = grab()
        if expired and expired():
            return "refused: request expired while checking the screen"
        k = classify_frame(f)
        if k == "desktop":
            return "already at the desktop (%s); nothing typed" % done()
        if unseen_sec is not None and k in ("none", "black"):
            pause(1)
            continue
        if k in ("none", "black"):
            if expired and expired():
                return "refused: request expired before waking the screen"
            wake(kvmd)
            steps.append("woke a dark screen")
            pause(2)
            continue
        seen = prompt_seen(f)
        if seen[0]:
            known = began
            if seen[3] not in kinds:
                return "refused: the %s prompt it was taught is on the picture, and unlock_lock_screen doesn't allow that for %s (%s)" % (LESSON[seen[3]], by, done())
            res = type_at_field(cfg, kvmd, st, t, why, by, log, secret, visible=(True, LESSON[seen[3]], "frame"), expired=expired)
            if not res.startswith("typed"):
                return "%s (%s)" % (res, done())
            steps.append("typed")
            waited, other, glimpsed = 0, 0, False
            while waited < confirm_sec:
                pause(2)
                waited += 2
                f = grab()
                k = classify_frame(f)
                if k == "desktop":
                    st["desktop_at"] = t
                    settle_trial(t, True, log)
                    return "%s; the desktop is back (%s)" % (res, done())
                other = other + 1 if unseen_sec is not None and k not in ("none", "black") and not login_seen(f) else 0
                glimpsed = glimpsed or other > 0 or k == "black"
                if other == 2:
                    return "%s; %s (%s)" % (res, OPENED, done())
            return "%s, but no desktop within %d s%s (%s)" % (res, confirm_sec, "; " + GLIMPSED if glimpsed else "", done())
        g = grid_seen(f)
        if g is not None:
            known = began
            if "grid" not in kinds:
                return "refused: the login window's list of users is on the picture, and unlock_lock_screen doesn't allow that for %s (%s)" % (by, done())
            if clicks >= 2:
                break
            if (expired and expired()) or click(*g["click"]) is False:
                return "refused: request expired before clicking"
            clicks += 1
            steps.append("clicked the account's tile")
            pause(1.5)
            continue
        hidden = "lock" in kinds and shown < 2 and field_hidden(f, seen=seen)
        # A key the Mac would act on, so nothing is pressed where the password would not be typed.
        if hidden and (cfg.get("unlock") is False or cfg.get("dry_run") or gate_refusal(password_gate())):
            return "refused: the lock screen hides its password field, and this sitter may not type there now (%s)" % done()
        # Matching is slow on a KVM, and somebody may have unlocked meanwhile: look once more.
        known = began if hidden else known
        again = grab() if hidden else None
        if hidden and again is None and unseen_sec is not None:
            pause(1)
            continue
        hidden = hidden and field_hidden(again)
        if expired and expired():
            return "refused: request expired before waking the screen"
        if hidden:
            show_field(kvmd)
            shown += 1
            steps.append("the lock screen hid its password field: Backspace")
            pause(1.5)
            continue
        if unseen_sec is not None:
            if not steps:
                return "refused: the login screen is gone, so somebody may be using the Mac"
            pause(1)
            continue
        wake(kvmd)
        steps.append("not a screen it was taught (%s): Shift" % k)
        pause(1.5)
    if unseen_sec is not None and k in ("none", "black") and not steps:
        return "refused: no picture just now"
    return "refused: no password prompt it was taught is on the KVM's own picture (it reads as %s; %s); blind unlock is unsupported" % (classify_frame(grab()), done())


def unlock(cfg, kvmd, st=None, now=None, by="rules", log=lambda m: None, secret=None):
    st = st if st is not None else load("state.json", {"mem": None, "ledger": []})
    now = now if now is not None else int(time.time() * 1000)
    return type_at_field(cfg, kvmd, st, now, "at the FileVault/login screen", by, log, secret)


# ---------- eyes without kvmd snapshots, and the boot watch ----------
# On a GL.iNet Comet (GL-RM1PE, firmware V1.7.1) driving 2560x1440, kvmd's snapshot hands back raw H.264 and its OCR
# answers HTTP 500 (no tesseract on the device). The Comet's own ffmpeg decodes one keyframe from ustreamer's H.264
# memory sink instead (about 2 s at 2560x1440). Without OCR, the FileVault prompt is recognised by when and what it is:
# the Mac has just booted (it enumerated the KVM's USB keyboard again; HDMI coming back alone doesn't count), the frame
# is not a desktop (no menu bar), and it has stopped changing. After a reboot with FileVault on, the unlock prompt is
# the only thing on screen that takes keys. Never reshape the picture to suit this: an EDID change on a live Mac mini
# hung it (2026-11-08). The sitter adapts to whatever arrives. Built and first armed on a real Comet by our own fleet
# tooling, from real frames of that day.

# A dump holds a picture only if a keyframe falls inside it, and --key-required doesn't make the Comet send one: at 60 fps
# they came every 60 frames, so dumps of 30 were blind half the time (2026-12-23, 4 of 16 decoded; 240 frames, 16 of 16).
# 90 always spans one there, in about 1.5 s. A dump with none is taken once more with LONG_DUMP, for a stream that spaces
# them wider.
KEY_DUMP, LONG_DUMP = 90, 240
H264_DUMP = "ustreamer-dump --sink kvmd::ustreamer::h264 --key-required --count %d --sink-timeout 3 --output - 2>/dev/null" % KEY_DUMP
FRAME_RAW = H264_DUMP + " | ffmpeg -hide_banner -loglevel quiet -f h264 -i - -frames:v 1 -f rawvideo -pix_fmt yuv420p -"
FRAME_JPEG = H264_DUMP + " | ffmpeg -hide_banner -loglevel quiet -f h264 -i - -frames:v 1 -c:v mjpeg -strict -1 -q:v 5 -f image2pipe -"
SIZES = {w * h * 3 // 2: (w, h) for w, h in ((2560, 1440), (1920, 1080), (1920, 1200), (3840, 2160), (1280, 720), (1680, 1050), (1440, 900), (2560, 1600), (3008, 1692))}

BOOT = {"tick_sec": 2, "frame_every_sec": 3, "armed_min": 15, "settle_sec": 20, "stable_frames": 2,
        "retry_sec": 40, "restart_wait_sec": 60, "restart_look_sec": 12, "restart_blind_sec": 60, "boot_dark_sec": 180, "restart_told_sec": 150, "restart_heard_sec": 300, "per_boot": 2, "desktop_edges": 40, "black_mean": 10, "video_black_mean": 20, "same_diff": 6}
# Many Macs send HDMI in the video range, where black is luma 16 and not 0. A pixel this bright is something drawn.
LIT_LUMA = 40
UNLIT = bytes(range(LIT_LUMA))


def hdmi_mode(read=lambda p: open(p).read(), kvmd=None):
    """(w, h) the KVM's HDMI receiver is locked on, or None with no signal. GL.iNet's receiver first, then kvmd."""
    try:
        dev = read("/proc/gl-hw-info/hdmipatch").strip()
        m = re.match(r"(\d+)x(\d+)", read("/sys/bus/i2c/devices/%s/resolution" % dev).strip())
        return (int(m.group(1)), int(m.group(2))) if m else None
    except OSError:
        pass
    if kvmd is None:
        return None
    try:
        src = ((kvmd.json("/streamer").get("streamer") or {}).get("source") or {})
        r = src.get("resolution") or {}
        return (int(r["width"]), int(r["height"])) if src.get("online") and r.get("width") else None
    except Exception:  # noqa: BLE001
        return None


def usb_last_enum(dmesg=None, run=subprocess.run):
    """Kernel time (s) of the last time the Mac (re)enumerated the KVM's USB gadget: a Mac boot shows up here."""
    text = dmesg if dmesg is not None else run(["dmesg"], capture_output=True, text=True, timeout=10).stdout
    last = 0.0
    for m in re.finditer(r"^\[\s*([\d.]+)\][^\n]*(?:dwc[23][^\n]*(?:device reset|USB RESET)|USB_STATE=CONFIGURED)", text, re.M):
        last = max(last, float(m.group(1)))
    return last


# Older kernels print "Killed process ... total-vm:" separately from the OOM decision. The candidate in
# "Kill process ... or sacrifice child" and the process that invoked the killer need not be the victim.
OOM_KILL = re.compile(
    r"^(?:<\d+>)?\[ *(\d{1,10}(?:\.\d{1,9})?)\] *(?:\[ *[TC]\d+\] *)?"
    r"(?:(?:Memory cgroup )?[Oo]ut of memory(?: \(oom_kill_allocating_task\))?: *|(?=Killed process .{1,50} total-vm:\d))"
    r"Killed process ([1-9]\d{0,7}) \(([^\r\n]{1,15})\)(?:\s|$)", re.M)


def check_oom(previous, now):
    """Keep only confirmed victims from this boot, even if their lines have left the ring."""
    boot_id = kvm_boot_id()
    if not boot_id or not previous or previous.get("boot_id") != boot_id:
        previous = {"boot_id": boot_id, "kills": []}
    up = kvm_uptime_s()
    try:
        result = subprocess.run(["dmesg", "-s", "262144"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, errors="replace", timeout=3)
    except (OSError, subprocess.SubprocessError):
        return dict(previous, error="kernel log unavailable")
    if result.returncode:
        return dict(previous, error="kernel log unavailable")
    kills = {(k["uptime_ms"], k["pid"]): k for k in previous["kills"]}
    for m in OOM_KILL.finditer(result.stdout):
        ms, pid = round(float(m[1]) * 1000), int(m[2])
        process = re.sub(r"[^a-zA-Z0-9 ._:/+()-]", "?", m[3])
        kills.setdefault((ms, pid), {"uptime_ms": ms, "pid": pid, "process": process, "at": None})
    recent = [kills[key] for key in sorted(kills)[-3:]]
    if up is not None and math.isfinite(up) and now >= CLOCK_SET:
        for kill in recent:
            # Estimate UTC once. Re-reading dmesg must not move an event or republish it every minute.
            if kill["at"] is None and kill["uptime_ms"] <= up * 1000:
                kill["at"] = now - round(up * 1000) + kill["uptime_ms"]
    return {"boot_id": boot_id, "kills": recent, "checked_at": now}


def add_oom_status(status, record, now, fresh=False):
    # status.json may still describe the previous boot until the resident's first successful look.
    if not record or (not fresh and (not record.get("boot_id") or record["boot_id"] != kvm_boot_id())):
        status.pop("oom", None)
        return
    oom = {k: v for k, v in record.items() if k != "boot_id"}
    if oom["kills"]:
        oom["agent_response"] = oom_response(status.get("agent"), oom["kills"][-1]["at"], now)
    status["oom"] = oom


def nudge_pointer(kvmd):
    """Jog the mouse a little, best effort. A static screen (a lock or login prompt, nothing moving) can leave the H.264
    encoder with no fresh keyframe, so a --key-required dump finds nothing and the sitter goes blind. A pointer move is a
    scene change that forces a keyframe; on a hung desktop the frozen WindowServer won't redraw, so it changes nothing and
    tells no lies. It types nothing and clicks nothing."""
    try:
        note_own_input()
        kvmd.post("/hid/events/send_mouse_move?to_x=-24000&to_y=-24000", timeout=10)
        kvmd.post("/hid/events/send_mouse_move?to_x=24000&to_y=24000", timeout=10)
    except Exception:  # noqa: BLE001
        pass


def longer(cmd):
    return cmd.replace("--count %d " % KEY_DUMP, "--count %d " % LONG_DUMP)


WAITS_FOR_NOBODY = False  # True in the resident sitter
LOOKS = "/run/housesitter-looks"  # in memory, for root only, and empty once everybody has their picture


def alive(pid, proc="/proc"):
    return os.path.exists(os.path.join(proc, str(pid)))


def taken_together(what, take, folder=LOOKS, longest=45, running=alive):
    """One decode for everybody who asked before it began. Each look is a process of its own and its decoder holds 65 MB, so eight at
    once ran a KVM out of memory (2026-12-31, 02:22Z). Nobody holds anything here: each asker leaves a note, the one that has waited
    longest and still runs takes the picture, and the others use it if it began after they asked, so nobody gets a screen from before
    their own click. A picture that fails is shared the same way, so a stuck decoder ends in one more, not in one for everybody who
    waited. One that has died is passed over, and so is any note older than `longest`, more than a picture can take: its decoder is
    ended after 20 s, and waking the stream before it takes up to 10. The resident sitter never comes here (WAITS_FOR_NOBODY): what it does after a restart has seconds to spare, not turns to wait."""
    asked = time.monotonic_ns()
    mine = os.path.join(folder, "%020d-%d.ask" % (asked, os.getpid()))
    kind = hashlib.sha256(what.encode("utf-8")).hexdigest()[:8]

    def notes(ending):
        """(when, whose or what, path), oldest first."""
        out = []
        for n in sorted(os.listdir(folder)):
            m = re.fullmatch(r"(\d{20})-(\w+)\.%s" % ending, n)
            if m:
                out.append((int(m[1]), m[2], os.path.join(folder, n)))
        return out

    def going(ending, within=1):
        now = time.monotonic_ns()
        return [n for n in notes(ending) if now - n[0] < within * longest * 1e9 and running(int(n[1])) or remove(n[2])]

    def remove(path):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    try:
        os.makedirs(folder, mode=0o700, exist_ok=True)
        with open(mine, "w"):
            pass
    except OSError:
        return take()
    try:
        while time.monotonic_ns() - asked < 3 * longest * 1e9:
            for began, of, path in notes("pic"):
                if began >= asked and of == kind:
                    try:
                        with open(path, "rb") as f:
                            well, got = f.read(1), f.read()
                    except FileNotFoundError:
                        continue
                    if well != b"1":
                        raise subprocess.TimeoutExpired("picture", longest)
                    return got
            # In this order: whoever begins leaves the second note before the first goes.
            if going("ask", within=4)[0][2] == mine and not going("now"):
                now = os.path.join(folder, "%020d-%d.now" % (time.monotonic_ns(), os.getpid()))
                with open(now, "w"):
                    pass
                os.unlink(mine)  # after the other note, so there is no moment in which nobody seems to be on it
                began, got, well = time.monotonic_ns(), b"", b"0"
                try:
                    got = take()
                    well = b"1"
                    return got
                finally:
                    if going("ask", within=4):
                        path = os.path.join(folder, "%020d-%s.pic" % (began, kind))
                        try:
                            with os.fdopen(os.open(path + ".part", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
                                f.write(well + got)
                            os.replace(path + ".part", path)
                        except OSError:
                            pass  # no room to share it: the others take their own, in turn
                    remove(now)
            time.sleep(0.1)
        remove(mine)  # never seen to come to this
        return take()
    finally:
        remove(mine)
        # A picture begun before the oldest of those still asking is no use to anybody. Each is 5 MB of memory.
        oldest = min((when for when, _pid, _path in going("ask", within=4)), default=None)
        for ending in ("pic", r"pic\.part"):
            for began, _of, path in notes(ending):
                if oldest is None or began < oldest:
                    remove(path)


def _dump(kvmd, run, cmd, **how):
    def take():
        with StreamWarm(kvmd):
            return picture_bytes(run, ["sh", "-c", cmd], **how)
    return taken_together(cmd, take) if run is subprocess.run and sys.platform == "linux" and not WAITS_FOR_NOBODY else take()


def _dump_frame(kvmd, run, cmd=FRAME_RAW, **how):
    return _dump(kvmd, run, cmd, **how)


def frame_raw(kvmd, run=subprocess.run, nudge=True):
    out = _dump_frame(kvmd, run)
    if not SIZES.get(len(out)):
        # No keyframe in that dump: read for longer, once. Unless this look must be passive, jog the pointer first, in case
        # a motionless screen is why.
        if nudge:
            nudge_pointer(kvmd)
        out = _dump_frame(kvmd, run, longer(FRAME_RAW))
    wh = SIZES.get(len(out))
    if not wh:
        return None
    global LAST_FRAME
    LAST_FRAME = (out, wh[0], wh[1])  # the whole yuv420p frame, for glimpse(): colour lives past the luma plane
    return (out[:wh[0] * wh[1]], wh[0], wh[1])


def stream_wedged(kvmd, run=subprocess.run):
    """Is the encoder dead rather than slow? Then two reads of its stream, seconds apart, give the same few bytes and no
    keyframe (no SPS): the last frame before HDMI dropped. A busy KVM's stream still moves, and restarting it won't help."""
    reads = []
    for _ in range(2):
        try:
            reads.append(_dump_frame(kvmd, run, H264_DUMP, timeout=5))
        except subprocess.TimeoutExpired as e:
            reads.append(e.output)
        except Exception:  # noqa: BLE001
            return False
    return bool(reads[0]) and reads[0] == reads[1] and not re.search(rb"\x00\x00\x01[\x07\x27\x47\x67]", reads[0])


def frame_or_revive(cfg, kvmd, st, now, log, run=subprocess.run):
    """frame_raw for the sitter's own looks, at a boot or any other time: if HDMI has a signal but the KVM's encoder has
    wedged, it restarts the stream itself (revive, with its budget) and looks again. It keeps when a look last failed,
    for the boot watch: a restart then goes unseen."""
    try:
        raw, failed = frame_raw(kvmd, run=run), None
    except Exception as e:  # noqa: BLE001
        raw, failed = None, e
    if not raw:
        st["look_failed_at"] = now
        save_state(st, ("look_failed_at",))
    if not raw and stream_wedged(kvmd, run):
        done = revive(cfg, kvmd, st, now, "sitter", run, log, why="video: HDMI has a signal, but the KVM's encoder repeats one old frame and no keyframe; restarting the stream")
        if not done["ok"]:
            raise RuntimeError("the KVM's video is wedged: %s" % done["result"])
        return frame_raw(kvmd, run=run)
    if failed:
        raise failed
    return raw


LAST_FRAME = None

GLIMPSE = (40, 22)  # cells x half-cells: `housesitter doctor` draws it as 40x11 characters, two pixels to a character


def glimpse(yuv, w, h, size=GLIMPSE):
    """A tiny colour picture of the frame (rgb24, gw*gh pixels), each pixel the average of a 4x4 sample of its cell.
    It is what `housesitter doctor` and `look` draw in the terminal: enough to see a lock screen, never enough to read."""
    gw, gh = size
    if not yuv or len(yuv) < w * h * 3 // 2:
        return None
    u0, v0, cw = w * h, w * h + (w // 2) * (h // 2), w // 2
    out = bytearray()
    for j in range(gh):
        for i in range(gw):
            r = g = b = 0
            for sy in range(4):
                for sx in range(4):
                    x = int((i + (sx + 0.5) / 4) * w / gw)
                    yy = int((j + (sy + 0.5) / 4) * h / gh)
                    Y = yuv[yy * w + x] - 16
                    U = yuv[u0 + (yy // 2) * cw + x // 2] - 128
                    V = yuv[v0 + (yy // 2) * cw + x // 2] - 128
                    r += 1.164 * Y + 1.596 * V
                    g += 1.164 * Y - 0.392 * U - 0.813 * V
                    b += 1.164 * Y + 2.017 * U
            out += bytes(max(0, min(255, int(c / 16))) for c in (r, g, b))
    return {"w": gw, "h": gh, "rgb": base64.b64encode(bytes(out)).decode("ascii")}


def shrink_yuv420(yuv, w, h, width):
    """A yuv420p frame cut down by a whole factor so it is at most `width` wide (every n-th pixel of every n-th row:
    the Comet's ffmpeg has no scaler). Returns (frame, w, h); the frame as it is when it already fits."""
    n = -(-w // max(1, int(width)))
    if n <= 1:
        return yuv, w, h
    nw, nh, cw, ch = w // n // 2 * 2, h // n // 2 * 2, w // 2, h // 2
    out = bytearray()
    for r in range(nh):
        out += yuv[r * n * w:r * n * w + w][::n][:nw]
    for base in (w * h, w * h + cw * ch):
        for r in range(nh // 2):
            out += yuv[base + r * n * cw:base + r * n * cw + cw][::n][:nw // 2]
    return bytes(out), nw, nh


SCREENS_KEPT = 20


def keep_screen(why, now=None, run=subprocess.run):
    """Save the frame just looked at, whole, next to the log (root only, the newest few): what was on the screen when
    the sitter refused to type is otherwise gone. Returns the path, or None; never raises, because the refusal stands."""
    try:
        yuv, w, h = LAST_FRAME
        jpg = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "quiet", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "%dx%d" % (w, h),
                                  "-i", "-", "-frames:v", "1", "-c:v", "mjpeg", "-strict", "-1", "-q:v", "2", "-f", "image2pipe", "-"], input=yuv)
        if not is_jpeg(jpg):
            return None
        d = os.path.join(HOME, "screens")
        os.makedirs(d, mode=0o700, exist_ok=True)
        path = os.path.join(d, "%d-%s.jpg" % (now if now is not None else int(time.time() * 1000), why))
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
            f.write(jpg)
        for old in sorted((n for n in os.listdir(d) if n.endswith(".jpg")), key=lambda n: int(n.split("-")[0]))[:-SCREENS_KEPT]:
            os.unlink(os.path.join(d, old))
        return path
    except Exception:  # noqa: BLE001
        return None


def frame_jpeg(kvmd, run=subprocess.run, width=None, nudge=True):
    global LAST_FRAME
    if width:
        got = frame_raw(kvmd, run=run, nudge=nudge)
        if got and LAST_FRAME:
            yuv, w, h = shrink_yuv420(*LAST_FRAME, width)
            out = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "quiet", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "%dx%d" % (w, h),
                                      "-i", "-", "-frames:v", "1", "-c:v", "mjpeg", "-strict", "-1", "-q:v", "5", "-f", "image2pipe", "-"], input=yuv)
            if is_jpeg(out):
                LAST_FRAME = (yuv, w, h)  # grid_of may need the pixels that went into this JPEG
                return out
    forget_frame()  # the pipeline below captures a different frame
    for cmd in (FRAME_JPEG, longer(FRAME_JPEG)):
        out = _dump(kvmd, run, cmd)
        if is_jpeg(out):
            break
    if not is_jpeg(out):
        raise RuntimeError("no picture: kvmd gave no JPEG and the KVM couldn't decode a frame itself (is ffmpeg there?)")
    return out


def frame_features(y, w, h):
    """Screen classification, a thumbnail, the legacy prompt grid and the in-memory luma plane for widget matching."""
    step = max(1, len(y) // 4000)
    sample = y[::step]
    mean = sum(sample) / max(1, len(sample))
    edges = 0
    # Only the left 40%: the Apple menu and the app's menus. A lock screen has its own status icons top right
    # (keyboard layout, Wi-Fi) and nothing top left. Real frames, 2026-11-08: desktop 458-498 edges, lock screen 0.
    for row in range(2, min(40, h), 2):
        r = y[row * w:row * w + int(w * 0.4):2]
        edges += sum(1 for a, b in zip(r, r[1:]) if abs(a - b) > 30)
    thumb = []
    for ty in range(18):
        for tx in range(32):
            yy, xx = int((ty + 0.5) * h / 18), int((tx + 0.5) * w / 32)
            thumb.append(y[yy * w + xx])
    return {"mean": round(mean, 1), "top_edges": edges, "thumb": thumb, "size": [w, h],
            "lit": len(y.translate(None, UNLIT)), "_lum": lum_grid(y, w, h), "_lock": y}


# The password prompt's own pixels: the avatar, the name and "Enter Password" are white and never move; an aerial
# wallpaper behind them does (two lock-screen frames 40 s apart differ by 17 in the thumbnail). Sampled on a fixed
# grid over the lower middle of the screen, so it doesn't depend on the resolution the Mac sends.
PROMPT_REGION = (0.30, 0.70, 0.40, 0.97)
PROMPT_GRID = (200, 150)
PROMPT_LEARN_LUMA, PROMPT_SEEN_LUMA, PROMPT_RECALL, PROMPT_MIN_POINTS = 200, 160, 0.9, 12
# Two-sided: the prompt is a little white on a darker screen. Real lock and FileVault frames have 0.1-1% of the grid
# that bright; a desktop has 62%. A frame brighter than this nearly everywhere (white, grey, a bright app) never matches.
PROMPT_MAX_BRIGHT = 0.15
LOCK_SHIFT = (0.012, 0.0456)


def strokes(lum, gx, box, d, contrast, luma=0):
    """Pixels of drawn text in a box: brighter than what is on both sides of them, across or down. The edges and gradients
    of a photo behind the text are bright on one side only."""
    x0, y0, x1, y1 = box
    for y in range(max(y0, d), y1):
        for i in range(y * gx + x0, y * gx + x1):
            v = lum[i]
            if v >= luma:
                for o in (d, d * gx):
                    if i + o < len(lum) and v - lum[i - o] >= contrast and v - lum[i + o] >= contrast:
                        yield i, o


def lock_form(lum, gx, gy):
    """Where macOS drew its password form: {"name", "field", "hint"} boxes in pixels, or None. The account's name and, below the
    field, the hint are near-white lines centred on the screen; the field is the gap between them. Real frames, 2026-12-23."""
    d = max(2, 2 * (gx // 1000))
    x0, x1, y0, y1 = int(gx * 0.42), int(gx * 0.58), int(gy * PROMPT_REGION[2]), int(gy * PROMPT_REGION[3])
    rows = {}
    for i, _ in strokes(lum, gx, (x0, y0, x1, y1), d, 48, 170):
        rows.setdefault(i // gx, set()).add(i % gx)
    lines, y = [], y0
    while y < y1:
        top = y
        while len(rows.get(y, ())) >= 4 or (y > top and len(rows.get(y + 1, ())) >= 4):
            y += 1
        if y - top >= 5:
            xs = set().union(*(rows.get(r, ()) for r in range(top, y)))
            left, right = min(xs), max(xs) + 1
            if abs(left + right - gx) <= gx * 0.01 and right - left >= gx * 0.01:
                lines.append((left, top, right, y))
        y += 1
    for n, (name, hint) in reversed(list(enumerate(zip(lines, lines[1:]), 2))):
        gap = hint[1] - name[3]
        if 2.5 * (name[3] - name[1]) <= gap <= gy * 0.08:
            inset = (hint[2] - hint[0]) // 20  # inside the field: its outline and the wallpaper around it are not its text
            return {"name": [name[0] - d, name[1] - d, name[2] + d, name[3] + d],
                    "field": [hint[0] + inset, name[3] + gap * 2 // 5, hint[2] - inset, name[3] + gap * 3 // 4],
                    # Every line of it: FileVault's and the lock screen's hints begin with the same words.
                    "hint": [hint[0] - d, hint[1] - d, hint[2] + d, max(ln[3] for ln in lines[n - 1:]) + d]}
    return None


def lock_lesson(frames):
    """Learn the password field's text and the hint from what macOS drew, never the wallpaper behind them."""
    if len(frames) < 3:
        raise ValueError("a lesson needs at least three fresh frames")
    size, lums = frames[0].get("size"), [f.get("_lock") for f in frames]
    if not size or any(f.get("size") != size for f in frames) or any(not l or len(l) != size[0] * size[1] for l in lums):
        raise ValueError("a lesson needs freshly decoded frames of one resolution")
    gx, gy = size
    boxes = lock_form(lums[0], gx, gy)
    if not boxes:
        raise ValueError("no password form found: the account's name, the empty password field and the hint below it must all be on the KVM's picture")
    x0, y0, x1, y1 = boxes["field"]
    end = sorted(lums[0][y * gx + x] for y in range(y0, y1) for x in range(x0 + (x1 - x0) * 3 // 4, x1 - (x1 - x0) // 20))
    if end[-len(end) // 20] - end[len(end) // 20] > 20:  # 3 to 5 on real fields; 27 and 77 on photos with texture there
        raise ValueError("no empty password field between the name and the hint: click the picture of the account so the field shows")
    widgets, d = [], max(2, 2 * (gx // 1000))
    for name in ("hint", "field"):
        seen = [set(strokes(l, gx, boxes[name], d, 24)) for l in lums]
        steady = sorted(set.intersection(*seen))
        if name == "field":  # the blinking cursor is taller than any letter
            tall, half = collections.Counter(i % gx for i, o in steady if o == d), (boxes[name][3] - boxes[name][1]) // 2
            steady = [(i, o) for i, o in steady if tall[i % gx] <= half]
        pairs = [p for i, o in steady for p in ([i, i - o, 1], [i + o, i, -1])]
        if len(pairs) < 48:
            raise ValueError("the %s has too little steady text; show the empty password field and its hint clearly" % name)
        # Bound both lesson size and work per look, sampling across the whole widget.
        pairs = [pairs[i * len(pairs) // 256] for i in range(256)] if len(pairs) > 256 else pairs
        widgets.append({"name": name, "box": boxes[name], "pairs": pairs})
    return {"v": 2, "size": size, "widgets": widgets}


def lock_match(ref, f, only=("field", "hint")):
    lum = (f or {}).get("_lock")
    size = (f or {}).get("size")
    source = ref.get("size")
    widgets = ref.get("widgets")
    if ref.get("v") != 2 or not lum or not size or not source or len(lum) != size[0] * size[1] or not widgets:
        return 0.0
    gx, gy = size
    sx, sy = source
    if len(widgets) != 2 or {w.get("name") for w in widgets} != {"field", "hint"}:
        return 0.0
    mapped = []
    for widget in (w for w in widgets if w["name"] in only):
        # Map reference pixel centres once, then search integer *HDMI* pixels. Resampling to a coarse grid loses
        # thin glyph strokes and makes even a one-pixel move depend on the sampling phase.
        index = lambda i: int((i // sx + 0.5) * gy / sy) * gx + int((i % sx + 0.5) * gx / sx)
        pairs = [(index(i), index(j), sign) for i, j, sign in widget["pairs"]]
        x0, y0, x1, y1 = widget["box"]
        mapped.append(([int(x0 * gx / sx), int(y0 * gy / sy), math.ceil(x1 * gx / sx), math.ceil(y1 * gy / sy)], pairs))
    best = 0.0
    mx, my = int(gx * LOCK_SHIFT[0]), int(gy * LOCK_SHIFT[1])
    for dy in range(-my, my + 1):
        for dx in range(-mx, mx + 1):
            score = 1.0
            for box, pairs in mapped:
                x0, y0, x1, y1 = box
                if x0 + dx < 0 or y0 + dy < 0 or x1 + dx > gx or y1 + dy > gy:
                    score = 0.0
                    break
                if len(pairs) < 24:
                    score = 0.0
                    break
                off = dy * gx + dx
                missed = 0
                for i, j, sign in pairs:
                    if sign * (lum[i + off] - lum[j + off]) < 12:
                        missed += 1
                        if missed > (1 - PROMPT_RECALL) * len(pairs):
                            break
                score = min(score, 1 - missed / len(pairs))
                if score < PROMPT_RECALL:
                    break
            best = max(best, score)
    return best if best >= PROMPT_RECALL else 0.0


def lesson_match(ref, f):
    return lock_match(ref, f) if "v" in ref else prompt_match(ref["points"], f)


def lum_grid(y, w, h, region=PROMPT_REGION, grid=PROMPT_GRID):
    x0, x1, y0, y1 = region[0] * w, region[1] * w, region[2] * h, region[3] * h
    gx, gy = grid
    xs = [int(x0 + (i + 0.5) * (x1 - x0) / gx) for i in range(gx)]
    out = bytearray(gx * gy)
    for j in range(gy):
        row = int(y0 + (j + 0.5) * (y1 - y0) / gy) * w
        for i, x in enumerate(xs):
            out[j * gx + i] = y[row + x]
    return bytes(out)


def prompt_points(frames):
    """Grid points bright in every frame: the prompt's own pixels, with the moving wallpaper dropped out."""
    lums = [f["_lum"] for f in frames if f and f.get("_lum")]
    if not lums:
        return []
    return [i for i in range(len(lums[0])) if all(l[i] >= PROMPT_LEARN_LUMA for l in lums)]


def prompt_match(points, f):
    """The share of a taught prompt's points that are bright in this frame (0..1)."""
    lum = (f or {}).get("_lum")
    if not lum or len(points) < PROMPT_MIN_POINTS:
        return 0.0
    if sum(1 for v in lum if v >= PROMPT_SEEN_LUMA) > PROMPT_MAX_BRIGHT * len(lum):
        return 0.0
    return sum(1 for i in points if i < len(lum) and lum[i] >= PROMPT_SEEN_LUMA) / len(points)


def clock_sig(y, w, h):
    """A fingerprint of the menu bar's right end, where the clock is: it changes every minute on a live desktop."""
    rows = max(2, int(h * 0.022))
    x0 = int(w * 0.8)
    return hashlib.sha256(b"".join(bytes(y[r * w + x0:(r + 1) * w]) for r in range(rows))).hexdigest()[:16]


def classify_frame(f, cfg=BOOT):
    if not f:
        return "none"
    # Near-black is black only with nothing drawn anywhere: one line of text or a logo hardly moves the mean.
    if f["mean"] < cfg["black_mean"] or (f["mean"] < cfg["video_black_mean"] and f.get("lit") == 0):
        return "black"
    if f["top_edges"] >= cfg["desktop_edges"]:
        return "desktop"
    return "prompt_like"


# Mission Control has no menu bar, but the strip across its top ends in the same plus, 26 points from the right edge: thin
# at first, taller once the pointer has been up there. Measured on macOS 27.3, light and dark. The lock screen, the login
# window and FileVault have their own icons there.
MISSION_PLUS_X, MISSION_PLUS_Y = 26, (20, 78)
MISSION_APART = 16  # grey levels between the plus and what is around it: 37 or more where it shows, even in a poor picture
MISSION_KEYS = ["ControlLeft", "ArrowUp"]
# How many points wide macOS may take the screen to be, whatever its pixels (System Settings > Displays).
MISSION_WIDTHS = (960, 1024, 1152, 1280, 1344, 1440, 1504, 1536, 1600, 1680, 1728, 1800, 1920, 2048, 2304, 2400, 2560, 2880, 3008, 3200, 3360, 3840)


def mission_control(y, w, h):
    """Is Mission Control open on this picture? Only by that plus, in its place: every pixel looked at on its arms is brighter
    than every one around it, or every one is darker, and what is around it is plain. Where the KVM's video has lost it
    (grey on grey, over a black wallpaper in light mode), the answer is no. An app that draws the same plus there passes too."""
    if len(y) < w * h:
        return False
    for s in [w / points for points in MISSION_WIDTHS if points <= w <= 3 * points]:
        x = w - MISSION_PLUS_X * s
        for cy in (py * s for py in MISSION_PLUS_Y):
            if x - 13 * s < 0 or cy + 13 * s >= h:
                continue

            def at(dx, dy):
                return y[int(cy + dy * s) * w + int(x + dx * s)]
            side = [o + 0.5 for o in range(-9, 9)]
            arm, gap = [o for o in side if abs(o) > 2], [o for o in side if abs(o) > 4]
            plus = [at(o, t) for o in arm for t in (-0.5, 0.5)] + [at(t, o) for o in arm for t in (-0.5, 0.5)]
            around = [at(a, b) for a in gap for b in gap] + [v for o in (-12.5, 12.5) for v in (at(o, 0), at(0, o))]
            apart = max(min(plus) - max(around), min(around) - max(plus))
            if apart >= MISSION_APART and apart > max(around) - min(around):
                return True
    return False


# macOS's start-up picture: the Apple logo in the middle of a dark screen and a thin progress bar below it. A Mac shows it
# only while it starts, installs an update or shuts down, never when it wakes or is locked. Measured on the recorded
# restart of 2026-11-09, which has it in two sizes. Each row is the logo's outline at 12 points across, 14 down.
APPLE_LOGO = (".......##...", "......###...", "......##....", "...##...##..", ".##########.", "###########.", "##########..",
              "##########..", "##########..", "###########.", ".###########", ".##########.", "..#########.", "...##..###..")
APPLE_LOGO_MISSES = 12


def startup_logo(f, bar=True):
    """Is this picture macOS's start-up picture, and nothing else? The whole screen is dark but for the two, each with
    its own shape, size and place, whatever the resolution. Text, a dialog or a wallpaper is not it, nor is a lone logo:
    `bar=False` asks for that one, which a Mac shows before its bar."""
    y, size = (f or {}).get("_lock"), (f or {}).get("size")
    if not y or not size or not 0 < f.get("lit", 0) <= len(y) * 0.03:
        return False
    w, h = size
    # The bar's unfilled part is a faint grey, so "drawn" is measured from this screen's own black (0 or 16).
    drawn = min(LIT_LUMA, sorted(y[:w])[w // 2] + 20)
    marks = bytes(0 if v < drawn else 1 for v in range(256))
    bands = []
    for r in range(h):
        row = y[r * w:(r + 1) * w].translate(marks)
        x0 = row.find(1)
        if x0 < 0:
            continue
        x1 = row.rfind(1) + 1
        if bands and r - bands[-1][3] <= h // 300:
            b = bands[-1]
            bands[-1] = (min(b[0], x0), b[1], max(b[2], x1), r + 1)
        elif len(bands) == 2:
            return False
        else:
            bands.append((x0, r, x1, r + 1))
    if len(bands) != (2 if bar else 1):
        return False
    lx0, ly0, lx1, ly1 = bands[0]
    lw, lh = lx1 - lx0, ly1 - ly0
    if not (abs(lx0 + lx1 - w) <= w * 0.01 and abs(ly0 + ly1 - h) <= h * 0.05 and h * 0.05 <= lh <= h * 0.2 and 0.75 <= lw / lh <= 0.9):
        return False
    if bar:
        bx0, by0, bx1, by1 = bands[1]
        bw, bh, middle = bx1 - bx0, by1 - by0, (by0 + by1) // 2 * w
        if not (abs(bx0 + bx1 - w) <= w * 0.01 and 2.7 <= bw / lw <= 3.5 and bh * 20 <= bw and h * 0.84 <= by0 and by1 <= h * 0.96
                and y[middle + bx0:middle + bx1].translate(marks).count(1) >= bw * 0.95):
            return False
    misses = sum((y[int(ly0 + (j + 0.5) * lh / 14) * w + int(lx0 + (i + 0.5) * lw / 12)] >= 128) != (c == "#")
                 for j, line in enumerate(APPLE_LOGO) for i, c in enumerate(line))
    return misses <= APPLE_LOGO_MISSES


def thumb_diff(a, b):
    if not a or not b or len(a) != len(b):
        return 255
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


PASSWORD_KINDS = ("boot", "lock")


def lessons():
    return [r for r in (load("prompt_refs.json", []) or []) if r.get("points") or r.get("v") == 2]


def prompt_seen(f, refs=None):
    """(visible, best match 0..1, password lessons taught, the best one's kind) for this frame against the password
    prompts an operator taught. kind "boot" was taught while a boot was pending (the FileVault screen); "lock" any other
    time. The login window's list of users ("grid") is never a password prompt: see grid_seen."""
    refs = [r for r in (lessons() if refs is None else refs) if (r.get("kind") or "lock") in PASSWORD_KINDS]
    taught = len(refs)
    if not f or not f.get("_lum") or classify_frame(f) != "prompt_like" or second_form_on(f):
        return False, 0.0, len(refs), None
    # A contrast lesson replaces the bright-pixel lessons of its own kind.
    newer = {r.get("kind") or "lock" for r in refs if r.get("v") == 2}
    refs = [r for r in refs if (r.get("kind") or "lock") not in newer or r.get("v") == 2]
    scored = sorted(((lesson_match(r, f), r.get("kind") or "lock") for r in refs), key=lambda m: -m[0])
    best, kind = scored[0] if scored else (0.0, None)
    return best >= PROMPT_RECALL, round(best, 3), taught, (kind if best >= PROMPT_RECALL else None)


def field_hidden(f, refs=None, seen=None):
    """A taught lock screen that is not showing its password field yet: macOS hides it until a key is pressed, and Shift
    is not enough. Its hint is there, where it was taught, and the field is not. Never enough to type a password.
    `seen` is prompt_seen's answer for this frame, when the caller has it."""
    if not f or not f.get("_lock") or classify_frame(f) != "prompt_like" or (seen or prompt_seen(f, refs))[0] or second_form_on(f):
        return False
    return any(lock_match(r, f, ("hint",)) >= PROMPT_RECALL for r in (lessons() if refs is None else refs)
               if r.get("v") == 2 and (r.get("kind") or "lock") == "lock")


def grid_seen(f, refs=None):
    """The taught list of users (with the account tile to click) when it is on this frame, else None."""
    if not f or not f.get("_lum") or classify_frame(f) != "prompt_like":
        return None
    hits = [(prompt_match(r["points"], f), r) for r in (lessons() if refs is None else refs) if r.get("kind") == "grid" and r.get("click")]
    hits = [h for h in hits if h[0] >= PROMPT_RECALL]
    return max(hits, key=lambda h: h[0])[1] if hits else None


def lesson_counts(refs=None):
    out = {"boot": 0, "lock": 0, "grid": 0}
    for r in (lessons() if refs is None else refs):
        out[r.get("kind") or "lock"] = out.get(r.get("kind") or "lock", 0) + 1
    return out


def prompt_visible(f):
    """Does this frame show the password prompt an operator taught the sitter (learn-prompt) while looking at the KVM's
    own picture? A desktop or a black frame never does. So a prompt drawn on another display never matches."""
    return prompt_seen(f)[0]


def learn_prompt(frames, why, now=None, kind="lock", click=None):
    """Keep a screen from several frames a few seconds apart as a lesson: a password form's own text (lock_lesson), or the
    steady bright pixels of the list of users. Only an operator who is looking at the KVM's picture runs this (housesitter learn-prompt <mac>).
    kind "boot": the FileVault screen; "lock": the lock screen's password prompt; "grid": the login window's list of
    users, with `click` the account's tile as [fx, fy] fractions of the screen (a grid lesson only ever clicks)."""
    frames = frames if isinstance(frames, list) else [frames]
    if kind not in LESSON:
        raise ValueError("kind is boot, lock or grid")
    if kind == "grid" and not (isinstance(click, (list, tuple)) and len(click) == 2 and all(0 < float(c) < 1 for c in click)):
        raise ValueError("a list of users needs the account's tile to click, as two fractions of the screen (for example 0.5 0.55)")
    for f in frames:
        k = classify_frame(f)
        if k != "prompt_like":
            raise ValueError("that frame reads as %s, not a login screen; show the FileVault, lock or login screen on the KVM's display first" % k)
    refs = lessons()[-6:]
    for r in refs:
        other = r.get("kind") or "lock"
        if other != kind and any(lesson_match(r, f) >= PROMPT_RECALL for f in frames):
            # If two screens look alike to the sitter, the lesson for one would also act on the other.
            names = {"boot": "FileVault", "lock": "lock screen", "grid": "list of users"}
            raise ValueError("this screen matches the %s lesson it already has, so on this Mac the sitter can't tell your %s from %s; it won't learn it as %s. Is this the screen you meant (restart and teach FileVault at FileVault, or forget the lessons and start again)?" % (LESSON[other], names[other], names[kind], names[kind]))
    lesson = {"points": prompt_points(frames)} if kind == "grid" else lock_lesson(frames)
    if kind == "grid" and len(lesson["points"]) < PROMPT_MIN_POINTS:
        raise ValueError("nothing steady and bright enough to learn (%d points); is the screen on the KVM's picture?" % len(lesson["points"]))
    ref = {**lesson, "frames": len(frames), "at": now if now is not None else int(time.time() * 1000), "why": why, "kind": kind}
    if kind == "grid":
        ref["click"] = [round(float(click[0]), 4), round(float(click[1]), 4)]
    refs.append(ref)
    save("prompt_refs.json", refs)
    return len(refs)


ENTER_FAILED = "the password went in, but Enter may not have: "


def type_password(kvmd, pw):
    kvmd.post("/hid/print?limit=0&slow=1", body=pw.encode("utf-8"), timeout=90)
    SLEEP(0.6)
    try:
        kvmd.post("/hid/events/send_key?key=Enter", timeout=10)
    except Exception as e:  # noqa: BLE001
        raise RuntimeError(ENTER_FAILED + str(e)) from e


def boot_recent(boot, now=None, cfg=BOOT):
    """A boot that hasn't reached a desktop and began within the boot watch's window (armed_min). An older one is
    stale: a dark screen and a keyboard re-enumeration also come from a wake or a reseated cable, so it grants
    nothing (no FileVault lesson, no automatic typing)."""
    now = now if now is not None else int(time.time() * 1000)
    p = (boot or {}).get("pending")
    return bool(p) and now - p <= cfg.get("armed_min", 15) * 60000


def restart_look(obs, cfg=BOOT):
    """What this look says about a restart: "start" (macOS's start-up picture, or the FileVault screen it was taught),
    "login" (a lock screen or list of users it was taught), "dark" (or the logo before its
    bar), "desktop", "other", or None when there was no picture to judge. A virtual machine starting in full screen
    shows the same start-up picture, so it counts only where the Mac's own reports stopped at this restart (`stopped`)."""
    f = obs.get("frame")
    if obs.get("mode") is None:
        return "dark"
    if f is None:
        return None
    if (obs.get("logo") and obs.get("stopped")) or (obs.get("prompt_visible") and obs.get("prompt_kind") == "boot"):
        return "start"
    if obs.get("prompt_visible") or obs.get("grid") or obs.get("hidden"):
        return "login"
    if obs.get("logo") or obs.get("logo_alone"):
        return "dark"
    kind = classify_frame(f, cfg)
    w, h = f.get("size") or (0, 0)
    # A screen fading in from black: the recorded FileVault one had 0.17% of its pixels lit.
    if kind == "black" or (kind != "desktop" and f.get("lit") is not None and f["lit"] <= w * h * 0.002):
        return "dark"
    return "desktop" if kind == "desktop" else "other"


def restart_step(r, look, began, ended=None, cfg=BOOT):
    """Follow a restart to its login screen: starting -> "proved" (a start-up look) -> "login" (a login screen after it)
    -> "typed" or "over". A dark screen and the keyboard enumerating again also come from a wake, so they only begin the
    question. A screen somebody locked looks the same as a restart's, so what tells them apart is that nobody can have used
    the Mac in between: from the start-up look on, no more than restart_look_sec passes without a look that shows it
    starting or at its login screen. Nothing else counts, a dark screen included: a full-screen terminal is dark too, and
    so is a Mac used on another display. After longer than that it is over, and so it is at a start-up look after two
    unknown ones: a virtual machine shows the same picture. From the login screen only FileVault proves a new restart
    (boot_tick clears `stopped`). The Mac enumerating the keyboard again (`again`) allows more darkness before that look.
    `began` and `ended` are when this look did, in seconds on a clock that nothing sets back (the KVM's uptime). The
    picture is from somewhere between them, so a gap runs from the start of one look to the end of the next."""
    if not r or r["phase"] == "over":
        return r
    over, gap = {"phase": "over"}, (began if ended is None else ended) - r["look"]
    if look == "desktop" or gap < 0:
        return over
    lost = gap > cfg["restart_look_sec"]
    if r["phase"] == "typed":
        if lost or (look == "other" and r.get("odd")):
            return over
        return dict(r, look=began, odd=False) if look == "login" else dict(r, odd=True) if look == "other" else r  # one odd look proves nothing
    if r["phase"] != "starting":
        more = r.get("again") is not None and began - r["again"] <= cfg["restart_blind_sec"]
        if look == "start":
            return over if r.get("strange") or (lost and not more) else {"phase": "proved", "proof": began, "look": began}
        if lost:
            if not (more and look == "dark"):
                return over
            return r if r["phase"] == "proved" else {"phase": "starting", "proof": r["again"], "look": began}
        if look == "login":
            return dict(r, look=began) if r["phase"] == "login" else {"phase": "login", "again": r.get("again"), "proof": r["proof"], "look": began, "since": began if ended is None else ended}
        return dict(r, odd=True, strange=bool(r.get("odd"))) if look == "other" else r
    # Nothing is trusted before a start-up look, and a KVM that has just started has no picture at first.
    if look == "login" or began - r["proof"] > cfg["armed_min"] * 60 or (lost if look == "other" else gap > cfg["restart_blind_sec"]):
        return over
    if look == "start":
        return {"phase": "proved", "proof": began, "look": began}
    return {"phase": "starting", "proof": r["proof"], "look": began if look == "dark" else r["look"]}


def restart_ready(r, cfg=BOOT):
    """Has the login screen stood long enough that whoever is at the Mac would have begun to log in?"""
    return bool(r) and r["phase"] == "login" and r["look"] - r["since"] >= cfg["restart_wait_sec"]


def boot_armed(bw, now, cfg=BOOT):
    """armed_min from the boot, or from the last start-up look: an update can take longer than that."""
    return bool(bw.get("boot_at")) and now - max(bw["boot_at"], bw.get("proof_at") or 0) <= cfg["armed_min"] * 60000


NOT_LOGGED_IN = "it restarted to its login screen, and its housesitter can't log it in: %s"
FLASHED = "it typed the password, something else showed for a moment, and the login screen is back. If you logged in and locked it, there is nothing to do"


def reports_stopped(bw, heard, until, cfg=BOOT):
    """Did the Mac's own watch, which reports every minute while somebody is logged in, report until just before `until`?
    Only then does its silence mean that nobody is. An update restarts a Mac more than once: what was true at the
    first restart holds at the next, while the start-up picture was there and nothing has reported. Once the login screen
    or a desktop has been there (`waited`), somebody may have used the Mac, so it takes a report from after that."""
    if bw.get("waited") and not bw.get("reported"):
        return False
    recent = lambda at: bool(at) and 0 <= until - at <= cfg["restart_heard_sec"] * 1000  # noqa: E731
    return recent(heard) or bool(bw.get("stopped") and recent(bw.get("proof_at")) and (heard or 0) <= (bw.get("began_at") or 0))


def boot_tick(bw, now, obs, cfg=BOOT, kvm_up_s=None):
    """Pure: given what was seen this tick and the boot-watch memory, decide. Returns (bw, action, note).
    obs: {"usb": last enumeration (kernel s), "mode": (w, h) or None, "frame": features or None, "prompt_visible": bool,
    "heard": when the Mac's own watch last reported, "ended": the KVM's uptime when the picture was in; kvm_up_s is from
    before it was asked for}.
    A boot only tells the sitter when to look closely. It types only where the password field is visible on the KVM's
    own picture ("type"); a settled screen without it is "blind", which is refused and reported, never typed into.
    bw["pending"] is a boot that hasn't reached a desktop yet. Budgets and the password gate live in state.json, so a
    KVM reboot can't reset them (type_at_field)."""
    bw = dict(bw or {})
    note = None
    up = kvm_up_s if kvm_up_s is not None else now / 1000
    if obs.get("kvm_boot") and obs["kvm_boot"] != bw.get("kvm_boot"):
        # The KVM itself rebooted: kernel time (dmesg) started again from zero, so the old mark means nothing.
        bw.update(stopped=bool(bw.get("tick_at")) and reports_stopped(bw, obs.get("heard"), bw["tick_at"], cfg), waited=bool(bw.get("waited") and not bw.get("reported")), began_at=now, reported=None)
        if bw.get("kvm_boot"):
            bw.update(usb_seen=None, proof_at=None, typed_at=None)
        bw["kvm_boot"] = obs["kvm_boot"]
        # A power cut takes both down, so a Mac starting beside a KVM that just did counts too.
        bw["restart"] = {"phase": "starting", "proof": up, "look": up} if kvm_up_s is not None and kvm_up_s < 180 else None
    f0 = obs.get("frame")
    if (obs.get("mode") is None or (f0 is not None and classify_frame(f0, cfg) == "black")) and not (kvm_up_s is not None and kvm_up_s < 180):
        # A KVM that has just started often sees no picture at first whatever the Mac is doing, so that dark proves
        # nothing (a power cut is caught by the FileVault lesson instead, below).
        bw["dark_at"] = now
    if bw.get("usb_seen") is None:
        # A KVM that has just started reads its own first enumeration as new; it counts only after a dark screen.
        bw["usb_seen"] = 0.0 if (kvm_up_s is not None and kvm_up_s < 180) else obs.get("usb", 0.0)
    if obs.get("usb", 0.0) > bw["usb_seen"]:
        # A KVM that has just started proves nothing about the Mac by itself: pulling the KVM's power must never unlock
        # a lock screen. Only a dark screen this KVM saw shortly before counts, or a look that failed then (`unseen`): the
        # screen may have gone dark behind stuck video. A cable may have been reseated too, so unseen, only FileVault
        # proves a restart: macOS's start-up picture doesn't, because a virtual machine in use shows it.
        window, dark, failed = cfg["boot_dark_sec"] * 1000, bw.get("dark_at"), obs.get("failed_at")
        dark = dark is not None and 0 <= now - dark <= window  # "later" than now: from before the clock was lost
        unseen = not dark and failed is not None and abs(now - failed) <= window and not (kvm_up_s is not None and kvm_up_s < 180)
        if dark or unseen:
            if dark or not (bw.get("pending") and boot_armed(bw, now, cfg)):  # stuck video can bring the keyboard back again and again: one message
                bw.update(blind_noted=None, unknown_noted=None, login_noted=None)
            bw.update(usb_seen=obs["usb"], boot_at=now, pending=now, stable=0, last_thumb=None, stuck=None)
            if (bw.get("restart") or {}).get("phase") in ("proved", "login"):  # a starting Mac can enumerate twice, or restart again
                if dark:
                    bw["restart"] = dict(bw["restart"], again=up)
            elif dark or not (bw.get("stopped") and (bw.get("restart") or {}).get("phase") == "starting"):  # never undoes a dark screen that was seen
                bw.update(stopped=dark and reports_stopped(bw, obs.get("heard"), now, cfg), waited=bool(bw.get("waited") and not bw.get("reported")), began_at=now, reported=None)
                bw.update(restart={"phase": "starting", "proof": up, "look": up}, proof_at=None, typed_at=None)
            note = ("boot seen (a restart, or a wake): the screen went dark, then the Mac enumerated the KVM's keyboard again" if dark else
                    "perhaps a boot (or a wake, or a cable): the Mac enumerated the KVM's keyboard again while the KVM couldn't see its screen")
        else:
            # A wake from sleep or a reseated cable re-enumerates too. A restart always darkens HDMI first.
            bw["usb_seen"] = obs["usb"]
            note = "the Mac enumerated the KVM's keyboard again with no dark screen before it (a wake, or a cable?): not a boot"
    was = (bw.get("restart") or {}).get("phase")
    look = restart_look(dict(obs, stopped=bw.get("stopped")), cfg)
    bw["restart"] = restart_step(bw.get("restart"), look, up, obs.get("ended"), cfg)
    phase = (bw["restart"] or {}).get("phase")
    if phase == "login" or look == "desktop":
        bw.update(stopped=False, waited=True)
    if phase == "typed" and look in ("other", "dark"):  # a dark full-screen app, or a display that blinked: it can't tell
        bw["flashed"] = True
    if bw.get("typed_at") and phase != "typed":
        # The login screen went away after the password, or it lost sight of it. Never call that password wrong: a Mac
        # that stays at its login screen after all is told of by quiet_restart.
        bw.update(typed_at=None, boot_at=None, pending=None)
        bw["opened"] = look in ("desktop", "other")
    if look == "start" and phase == "proved":
        bw["proof_at"] = now
    if obs.get("mode") is None:
        if bw.get("no_signal_since") is None:
            bw["no_signal_since"] = now
        return bw, None, note
    if bw.get("no_signal_since") is not None:
        # HDMI coming back alone is NOT a boot (display sleep, a cable, a full-screen app).
        if now - bw["no_signal_since"] >= 3000 and not note:
            note = "HDMI back after %d s without signal (not a boot by itself)" % ((now - bw["no_signal_since"]) // 1000)
        bw["no_signal_since"] = None
    f = obs.get("frame")
    if (not bw.get("pending") and (obs.get("prompt_kind") == "boot" or (obs.get("logo") and phase == "proved")) and kvm_up_s is not None and kvm_up_s < 180
            and f is not None and (obs.get("logo") or classify_frame(f, cfg) == "prompt_like")):
        # The KVM has just started (a power cut takes both down) and missed the Mac's dark screen, but the prompt it
        # was taught at a boot, the FileVault screen, is on its picture: only a boot shows that screen.
        bw.update(boot_at=now, pending=now, stable=0, last_thumb=None, stuck=None, blind_noted=None, unknown_noted=None, login_noted=None, proof_at=None, typed_at=None)
        bw["proof_at"] = now
        note = "boot seen: the KVM just started, and %s is on its picture" % ("macOS's start-up picture" if obs.get("logo") else "the FileVault prompt it was taught at a boot")
    if look == "start" and phase == "proved" and was != "proved":
        note = note or "the Mac is restarting: %s is on its picture, and its own reports have stopped" % ("macOS's start-up picture" if obs.get("logo") else "FileVault")
    if f is not None and classify_frame(f, cfg) == "desktop":
        was = bw.get("pending")
        bw.update(boot_at=None, pending=None, stuck=None, last_kind="desktop", desktop_at=now, typed_at=None)
        return bw, "desktop", ("the desktop is up after the boot" if was else None)
    boot_at = bw.get("boot_at")
    if not boot_armed(bw, now, cfg):
        return bw, None, note
    if f is None:
        return bw, "frame", note
    kind = classify_frame(f, cfg)
    bw["last_kind"] = kind
    # A prompt the sitter recognises is steady by definition; an aerial wallpaper behind it never is.
    same = thumb_diff(f.get("thumb"), bw.get("last_thumb")) <= cfg["same_diff"] or bool(obs.get("prompt_visible") or obs.get("hidden") or obs.get("grid"))
    bw["stable"] = bw.get("stable", 0) + 1 if same else 0
    bw["last_thumb"] = f.get("thumb")
    if kind == "black":
        return bw, None, note  # between two screens, or asleep: nothing to type at or name. quiet_restart tells if it stays
    if obs.get("logo") or (obs.get("logo_alone") and phase in ("starting", "proved")) or now - boot_at < cfg["settle_sec"] * 1000 or bw["stable"] < cfg["stable_frames"]:
        return bw, None, note
    ready = restart_ready(bw["restart"], cfg)
    lock_ok = obs.get("lock_ok") or (ready and not obs.get("used"))
    grid = obs.get("grid") and not obs.get("prompt_visible")
    hidden = obs.get("hidden") and not obs.get("prompt_visible")
    if (grid or hidden or (obs.get("prompt_visible") and obs.get("prompt_kind") != "boot")) and not lock_ok:
        typed = bw.get("typed_at")
        if (now - typed < cfg["restart_told_sec"] * 1000) if typed else (phase == "login" and not ready):
            return bw, None, note  # it is still logging in, or still waiting
        if bw.get("proof_at") and obs.get("used") and not ready:
            return bw, None, note  # somebody has logged in since: the Mac is at work behind this screen
        if bw.get("proof_at"):
            bw["stuck"] = NOT_LOGGED_IN % (bw.get("tried_why") or (FLASHED if bw.get("flashed") else "the password it typed didn't open it") if typed else
                                           "something that runs only after a login has reported since. If you logged in and locked it, there is nothing to do" if ready else
                                           "it lost sight of the screen or saw something it doesn't know, so somebody may have logged in and locked it since")
            bw["restart"], bw["typed_at"] = {"phase": "over"}, None
        else:
            bw["stuck"] = "it restarted or woke, and %s is on the KVM's picture. If you locked it, there is nothing to do" % (
                "the login window's list of users" if grid else "the lock screen it was taught")
        if bw.get("login_noted") or (bw.get("blind_noted") and not typed):
            return bw, None, note
        bw["login_noted"] = now
        return bw, "blind", bw["stuck"]
    if grid or hidden:
        return bw, "steps", ("the Mac booted to the login window's list of users it was taught; it clicks the account and types at the prompt that follows" if grid else
                             "the Mac booted to the lock screen it was taught, with its password field hidden; it shows the field and types there")
    if not obs.get("prompt_visible"):
        if phase in ("proved", "login", "typed") or (phase == "starting" and look == "dark"):
            return bw, None, note  # it may still log in, or just has: this picture has to stay before it means anything
        bw["stuck"] = "no password prompt it was taught is on the KVM's own picture after the boot (it reads as %s); blind unlock is unsupported, so it never types" % kind
        if bw.get("blind_noted") or bw.get("unknown_noted") or bw.get("login_noted"):
            return bw, None, note
        # Taught this Mac's FileVault screen, it knows this isn't it: an update's logo or progress bar, most likely. Then
        # quiet_restart tells, if the Mac isn't back QUIET_MIN after its last restart. Untaught, this may be FileVault.
        # It has its own mark, so a prompt it does know, later in this boot, is still told at once.
        bw["unknown_noted" if obs.get("filevault_taught") else "blind_noted"] = now
        return bw, "unknown" if obs.get("filevault_taught") else "blind", bw["stuck"]
    return bw, "type", "the Mac booted and the %s prompt it was taught is on the KVM's picture (steady for %d frames)" % (LESSON.get(obs.get("prompt_kind"), "FileVault"), bw["stable"])


def kvm_boot_id(read=lambda: open("/proc/sys/kernel/random/boot_id").read()):
    try:
        return read().strip() or None
    except OSError:
        return None


def kvm_uptime_s(read=lambda: open("/proc/uptime").read()):
    try:
        return float(read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


def uptime_s():
    """The KVM's uptime. Off Linux (tests, a Mac) the monotonic clock, which is as good for measuring a gap."""
    up = kvm_uptime_s()
    return time.monotonic() if up is None else up


QUIET_MIN = 10


def watch_told(st, at, tried_at=None):
    """Has its owner heard that nothing has reported since `at`? What was said before a login was tried doesn't count."""
    mem = st.get("mem") or {}
    told = [(st.get("boot") or {}).get("told_at"), (mem.get("incident") or {}).get("notified_at")]
    if tried_at:
        return any(t is not None and t >= tried_at for t in told)
    return at is not None and (mem.get("watch_quiet_since") == at or any(t is not None and t >= at for t in told))


def quiet_restart(bw, now, watcher_at, desktop):
    """Pure: a restart this sitter saw QUIET_MIN ago after which the Mac is not back at work: its own watch (a job of the
    logged-in user) has not reported since, or, on a Mac with no watch, no desktop has shown. True once a restart, and
    once more after a login this sitter tried (restart_login)."""
    r = bw.get("restart_at")
    if not r or now - r < QUIET_MIN * 60000:
        return False
    bw["restart_at"] = None
    return watcher_at < r if watcher_at else not desktop


NOT_TYPED = "nothing was typed: "


def login_seen(f):
    """Is this a login or lock screen the sitter was taught?"""
    seen = prompt_seen(f)
    return bool(seen[0] or grid_seen(f) is not None or field_hidden(f, seen=seen))


def tell_quiet(cfg, kvmd, log, now, run=subprocess.run, already_told=False, tried=False, opened=False):
    """Say what is on the screen of a Mac that restarted and did not come back, and keep the picture. Types nothing.
    `tried`: its password was typed here and has no watch to say so, so anything but a login screen on its picture means it
    worked. `opened`: something else has shown since, so a dark screen says nothing, and a login screen may be a lock."""
    try:
        raw = frame_raw(kvmd, run=run)
        f = frame_features(*raw) if raw else None
        what = classify_frame(f) if f else "none"
        if tried and (opened or what not in ("none", "black")):
            if what in ("none", "black") or not login_seen(f):
                log("boot-watch: the login after the restart worked")
                return False
    except Exception:  # noqa: BLE001
        raw, what = None, "none"
    shown = {"desktop": "a desktop", "black": "a dark screen", "prompt_like": "a password or start-up screen"}.get(what, "nothing it can read")
    path = keep_screen("quiet", now, run) if raw else None
    name = cfg.get("name", "your Mac")
    if already_told:
        log("boot-watch: still quiet after a restart; already reported, saved: %s" % (path or "no"))
        return False
    try:
        sent = notify(cfg, "%s restarted and is not back at work" % name, "%s restarted %d min ago and nothing it runs after login has reported since. Its screen shows %s.%s %s Look: housesitter look %s" % (
            name, QUIET_MIN, shown, " If you logged in and locked it, there is nothing to do." if tried and opened else "", "The picture is on the KVM: %s." % path if path else "No picture was saved.", name))
    except Exception as e:  # noqa: BLE001
        sent = "failed: %s" % str(e)[:120]
    log("boot-watch: quiet %d min after a restart; the screen shows %s, saved: %s (%s)" % (QUIET_MIN, shown, path or "no", sent))
    return sent.startswith("posted ")


def restart_login(cfg, kvmd, st, now, note, log, secret=None):
    """Log in where a restart ended: one try. Returns (what it did, why it can't, or None). The permission is given up and
    saved before a key is pressed, so no crash, slow login or full-screen app after it can bring a second try to a screen
    somebody has locked since. It is given back only when nothing was typed and boot_tick has to judge again: no picture
    just now, a look that took too long, a pause since the FileVault try, or a report from the Mac's own watch."""
    b, bcfg = st["boot"], dict(BOOT, **cfg.get("boot", {}))
    why = typing_refusal(cfg, st, now, "unlock") or (None if (secret or load_secret)("mac") else NO_PASSWORD)
    if why and why.startswith("waiting "):
        return "refused: %s" % why, None
    held, b["restart"] = b["restart"], {"phase": "over"}
    if why:
        return "refused: %s" % why, why
    save_state(st, ("boot",))
    heard = lambda s: (s.get("watcher") or {}).get("at") or 0  # noqa: E731
    try:
        res = unlock_steps(cfg, kvmd, st, now, note, "restart", log, secret, expired=lambda: heard(load("state.json", {})) != heard(st), unseen_sec=bcfg["restart_look_sec"], last_seen=held["look"])
    except Exception as e:  # noqa: BLE001
        res = "failed: %s" % str(e)[:160]
    if res.startswith(("refused: no picture", "refused: request expired")):
        b["restart"] = held
    elif "the desktop is back" not in res and not res.startswith(("already", "refused: the login screen")):  # those say themselves that somebody may be there
        # A login can take a while, and somebody may have logged in just then, so boot_tick looks again before it says why.
        b["opened"], b["flashed"] = OPENED in res, GLIMPSED in res
        b["entered"] = res.startswith("typed") or ENTER_FAILED in res
        b["tried_why"] = None if res.startswith("typed") else NOT_TYPED + res[len("refused: "):] if res.startswith("refused: ") else res
        if b["opened"]:
            b.update(typed_at=None, boot_at=None, pending=None)
        else:
            b["typed_at"], b["restart"] = now, {"phase": "typed", "look": uptime_s()}
        b["restart_at"] = b["tried_at"] = now  # quiet_restart counts from this try, so one that failed is told of after any restart
    return res, None


def boot_watch(cfg, kvmd, log, now=None, run=subprocess.run, secret=None):
    """One boot-watch tick: look, decide, act. The main loop calls it every couple of seconds."""
    now = now if now is not None else int(time.time() * 1000)
    bcfg = dict(BOOT, **cfg.get("boot", {}))
    st = load("state.json", {"mem": None, "ledger": []})
    bw = st.get("boot") or {}
    if setup_mode(now, log):
        return {"setup": True, "act": None, "note": "setup mode: no boot watch, no typing at any lesson"}
    obs = {"usb": usb_last_enum(run=run), "mode": hdmi_mode(kvmd=kvmd), "kvm_boot": kvm_boot_id(), "heard": (st.get("watcher") or {}).get("at") or 0}
    for k in ("boot_at", "pending", "restart_at", "began_at", "proof_at", "typed_at", "tried_at", "frame_at", "tick_at"):
        if 0 < (bw.get(k) or 0) < CLOCK_SET <= now:
            bw[k] = now  # the KVM's clock was just set
    kvm_up = kvm_uptime_s()
    same_kvm = bw.get("kvm_boot") == obs["kvm_boot"]
    desktop, since = st.get("desktop_at") or 0, lambda u, t: same_kvm and t and u > t and (u < CLOCK_SET) == (t < CLOCK_SET)
    if since(desktop, bw.get("proof_at")):
        bw.update(restart={"phase": "over"}, stopped=False, waited=True)  # the rules saw a desktop
    if since(obs["heard"], bw.get("began_at")):
        bw["reported"] = True  # kept, because setting the KVM's clock moves both times
    if since(desktop, bw.get("proof_at")) or (same_kvm and bw.get("reported")):
        # The Mac's own watch runs once its user has logged in, and goes on behind a locked screen.
        obs["used"] = True
        if bw.get("typed_at"):
            bw.update(typed_at=None, boot_at=None, pending=None)  # the password worked: this restart is over
    armed = boot_armed(bw, now, bcfg)
    new_usb = bw.get("usb_seen") is not None and obs["usb"] > bw["usb_seen"]
    obs["frame"] = None
    if obs["mode"] and (armed or new_usb or bw.get("pending") or (kvm_up is not None and kvm_up < 180)) and now - bw.get("frame_at", 0) >= bcfg["frame_every_sec"] * 1000:
        try:
            raw = frame_or_revive(cfg, kvmd, st, now, log, run)
            obs["frame"] = frame_features(*raw) if raw else None
        except Exception as e:  # noqa: BLE001
            log("boot-watch: frame failed: %s" % str(e)[:120])
        bw["frame_at"], obs["ended"] = now, kvm_uptime_s()
    if obs["frame"]:
        seen = prompt_seen(obs["frame"])
        obs["prompt_visible"], obs["prompt_kind"] = seen[0], seen[3]
        obs["grid"] = grid_seen(obs["frame"]) is not None
        obs["hidden"] = field_hidden(obs["frame"], seen=seen)
        obs["logo"] = startup_logo(obs["frame"])
        obs["logo_alone"] = not obs["logo"] and startup_logo(obs["frame"], bar=False)
        obs["lock_ok"] = lock_allowed(cfg, now)
        obs["filevault_taught"] = lesson_counts()["boot"] > 0
    obs["failed_at"] = st.get("look_failed_at")
    b2, act, note = boot_tick(bw, now, obs, bcfg, kvm_up)
    b2["tick_at"] = now
    if [(b.get("restart") or {}).get("phase") == "proved" for b in (bw, b2)] == [False, True]:
        second_restarted(log)
    if note and note != bw.get("last_note"):
        log("boot-watch: %s" % note)
        b2["last_note"] = note
    watcher_at = (st.get("watcher") or {}).get("at")
    # Enumerating again behind stuck video keeps these marks. Told of already, with no report since: not another restart.
    known = (b2.get("blind_noted") or b2.get("login_noted")) and (b2.get("told_at") or 0) >= (b2.get("restart_at") or 0) and (watcher_at or 0) < (b2.get("told_at") or 0)
    if b2.get("boot_at") == now and not known:
        b2["restart_at"], b2["tried_at"] = now, None
    told = bool(b2.get("told_at")) and b2["told_at"] >= (b2.get("restart_at") or now)
    if quiet_restart(b2, now, watcher_at, act == "desktop" or (st.get("desktop_at") or 0) > (b2.get("restart_at") or now)):
        if tell_quiet(cfg, kvmd, log, now, run, already_told=told or watch_told(st, watcher_at, b2.get("tried_at")), tried=bool(b2.get("tried_at") and b2.get("entered")) and not watcher_at, opened=bool(b2.get("opened"))):
            b2["told_at"] = now
    st["boot"] = b2
    if act == "desktop":
        st["desktop_at"] = now
        settle_trial(now, True, log)
    else:
        settle_trial(now, False, log)
    if act in ("type", "steps"):
        after_restart = b2["restart"]["phase"] == "login" and not obs["lock_ok"] and obs["prompt_kind"] != "boot" if b2.get("restart") else False
        if after_restart:
            res, why = restart_login(cfg, kvmd, st, now, note, log, secret)
            log("boot-watch: %s" % res)
            if why and not b2.get("login_noted"):
                act, b2["stuck"], b2["login_noted"] = "blind", NOT_LOGGED_IN % why, now
        elif act == "type":
            res = type_at_field(cfg, kvmd, st, now, note, "boot-watch", log, secret)
        else:
            res = unlock_steps(cfg, kvmd, st, now, note, "boot-watch", log, secret)
            log("boot-watch: %s" % res)
        if res.startswith("refused") and act != "blind":
            b2["stuck"] = res[len("refused: "):]
        b2["stable"] = 0
    if act == "unknown":
        log("boot-watch: not told yet; the screen: %s" % (keep_screen("refused", now, run) or "not saved"))
    if act == "blind":
        # Once a boot: it is waiting at a password screen it may not type at, so it tells you now rather than after
        # the rules' FileVault wait. The rules then count this message as the incident's first.
        name = cfg.get("name", "your Mac")
        why = b2.get("stuck", "").replace("<mac>", name)
        if obs.get("prompt_visible") or obs.get("grid") or obs.get("hidden"):
            # It knows this screen, and it isn't FileVault: never suggest teaching it as FileVault.
            fix = ("" if why.startswith("it restarted") else "If it's you who locked it, nothing to do. ") + "To unlock it now: housesitter unlock %s" % name
        else:
            fix = ("Look first: housesitter look %s. Only if it is the FileVault screen of a restart (it says FileVault, or it came straight after a restart with no login since), teach it: housesitter learn-prompt %s --i-see-the-field --filevault. "
                   "A lock screen or login window is taught without --filevault." % (name, name))
        try:
            sent = notify(cfg, "%s is waiting at a password screen" % name, "%s. Seen by its housesitter just now. %s" % (why[:1].upper() + why[1:], fix))
        except Exception as e:  # noqa: BLE001
            sent = "failed: %s" % str(e)[:120]
        if sent.startswith("posted "):
            b2["told_at"] = now
        log("boot-watch: told you it is waiting (%s); the screen: %s" % (sent, keep_screen("refused", now, run) or "not saved"))
    st["boot"] = b2
    save_state(st, ("boot", "desktop_at"))
    return {"obs": {k: v for k, v in obs.items() if k != "frame"}, "frame": {k: v for k, v in (obs.get("frame") or {}).items() if k != "thumb" and not k.startswith("_")},
            "act": act, "note": note, "boot": {k: v for k, v in b2.items() if k != "last_thumb"}}


def glimpse_of_jpeg(jpg, run=subprocess.run, size=GLIMPSE):
    """The same glimpse from a kvmd JPEG snapshot, scaled by the KVM's own ffmpeg."""
    gw, gh = size
    out = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "image2pipe", "-i", "-", "-vf", "scale=%d:%d:flags=area" % (gw, gh),
                              "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], input=jpg)
    return {"w": gw, "h": gh, "rgb": base64.b64encode(out).decode("ascii")} if len(out) == gw * gh * 3 else None


# ---------- frame ids: "nothing has moved since you looked" ----------
# A frame id is a small perceptual hash of one picture: 16x9 grey cells, each the area average of its part of the
# screen, kept to 4 bits, with the time it was taken and a tag only this KVM can make. `screenshot` and `look` hand one
# out; type_secret takes the one its caller judged and types only if a fresh picture still matches it. Nothing is kept:
# the id carries all it needs, including a fingerprint of fine marks when the averages hide dark-screen text.
FRAME_GRID = (16, 9)
FRAME_CELLS = FRAME_GRID[0] * FRAME_GRID[1]
DETAIL_SCALE = 10
DETAIL_GRID = tuple(n * DETAIL_SCALE for n in FRAME_GRID)
DETAIL_BYTES = 16
FRAME_MAX_AGE_MS = 30000
FRAME_CELL_OK, FRAME_CELL_MAX, FRAME_CELLS_OVER = 20, 40, 3  # grey levels of 255; a stored cell is within 8 of its value


def jpeg_size(b):
    """(width, height) from a JPEG's frame header, else None."""
    i = 2
    while i + 9 < len(b) and b[i] == 0xFF:
        m, n = b[i + 1], (b[i + 2] << 8) | b[i + 3]
        if 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
            return (b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]
        i += 2 + n
    return None


def gray_cells(buf, w, h, size=FRAME_GRID):
    """The mean of every pixel in each of 16x9 cells of a grey picture w by h (one byte a pixel), as bytes."""
    gw, gh = size
    sums = [0] * (gw * gh)
    xs = [(i * w // gw, max(i * w // gw + 1, (i + 1) * w // gw)) for i in range(gw)]
    for y in range(h):
        j, row = min(gh - 1, y * gh // h), y * w
        for i, (x0, x1) in enumerate(xs):
            sums[j * gw + i] += sum(buf[row + x0:row + x1])
    out = bytearray()
    for j in range(gh):
        rows = len([y for y in range(h) if min(gh - 1, y * gh // h) == j]) or 1
        for i, (x0, x1) in enumerate(xs):
            out.append(min(255, sums[j * gw + i] // (rows * (x1 - x0))))
    return bytes(out)


def picture_grid(y, w, h):
    """Keep the ordinary averages. On a dark picture they can erase entire lines of small text."""
    grid = gray_cells(y, w, h)
    mean = sum(grid) / FRAME_CELLS
    cols = FRAME_GRID[0]
    fw, fh = DETAIL_GRID
    if not BOOT["black_mean"] <= mean < LIT_LUMA or not grid_flat(grid) or w < fw or h < fh:
        return grid
    fine = gray_cells(y, w, h, (fw, fh))
    if grid_flat(fine):
        return grid
    # A centred NO LIVE VIDEO caption, a caret or isolated noise isn't a screen. Require strokes in
    # several parts outside the centre, on different lines, then bind the whole pattern to this frame.
    counts = [0] * FRAME_CELLS
    for i, value in enumerate(fine):
        if value >= 2 * LIT_LUMA:
            row, col = divmod(i, fw)
            counts[(row // DETAIL_SCALE) * cols + col // DETAIL_SCALE] += 1
    parts = [i for i, n in enumerate(counts) if n >= 4 and not central_cell(i)]
    if len(parts) < 4 or parts[-1] // cols - parts[0] // cols < 2 or len({i % cols for i in parts}) < 2:
        return grid
    # Bright marks establish contrast, but the prompt itself may be dimmer. Match every fine grey level.
    return grid + hashlib.sha256(fine).digest()[:DETAIL_BYTES]


def frame_grid(jpg, run=subprocess.run):
    """The picture as 16x9 grey cells and optional dark detail (bytes), or None. No ffmpeg filter (the Comet's ffmpeg has none, not even scale,
    2026-11-19), and so no pixel-format conversion either, which would need scale: ffmpeg only decodes the JPEG to raw
    planar YUV in its own format, shrunk in the decoder itself where it can (-lowres: each 8x8 block becomes its
    average, about 160 pixels wide); the luma plane comes first, and Python averages its cells."""
    wh = jpeg_size(jpg) if is_jpeg(jpg) else None
    if not wh:
        return None
    w, h = wh
    shrink = next((n for n in (3, 2, 1) if (w >> n) >= DETAIL_GRID[0] and (h >> n) >= DETAIL_GRID[1]), 0)
    for n in ((shrink, 0) if shrink else (0,)):
        cw, ch = -((-w) >> n), -((-h) >> n)
        try:
            out = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "error"] + (["-lowres", str(n)] if n else []) +
                                ["-f", "image2pipe", "-i", "-", "-frames:v", "1", "-f", "rawvideo", "-"], input=jpg)
        except (OSError, subprocess.SubprocessError):
            return None
        if cw * ch <= len(out) <= 3 * cw * ch:  # grey, 4:2:0, 4:2:2 or 4:4:4: the luma plane is first
            return picture_grid(memoryview(out)[:cw * ch], cw, ch)
    return None


def grid_of(jpg):
    """frame_grid of a picture the sitter just took; where its ffmpeg can't decode a JPEG, the luma of the frame it
    decoded itself on the way (frame_jpeg), which it then lets go of, so no full-size frame stays in memory."""
    global LAST_FRAME
    try:
        g = frame_grid(jpg)
        if not g and LAST_FRAME:
            yuv, w, h = LAST_FRAME
            g = picture_grid(memoryview(yuv)[:w * h], w, h)
        return g
    finally:
        LAST_FRAME = None


def forget_frame():
    global LAST_FRAME
    LAST_FRAME = None


def screen_grid(kvmd, width=1280):
    """A fresh picture, the same way `screenshot` takes one, as frame_grid's cells."""
    forget_frame()
    return grid_of(shrink_jpeg(snapshot_jpeg(kvmd, frame=lambda k: frame_jpeg(k, width=width)), width))


def _frame_tag(payload):
    return hmac.new(device_key()[0], b"housesitter frame id\x00" + payload.encode("ascii"), hashlib.sha256).hexdigest()[:12]


FRAME_FLAT_STD = 6  # minimum spread in grey levels, on the ordinary grid or the finer dark-screen check


def video_live(kvmd):
    """Do kvmd and, where the KVM has one, its own HDMI receiver say there is live video now? A
    picture taken without it may be kvmd's "NO LIVE VIDEO" placeholder or a stale frame, not the Mac's screen."""
    try:
        src = ((kvmd.json("/streamer") or {}).get("streamer") or {}).get("source") or {}
        if "online" in src:
            return src["online"] is True and (hdmi_mode() is not None or not os.path.exists("/proc/gl-hw-info/hdmipatch"))
    except Exception:  # noqa: BLE001
        pass
    try:
        return hdmi_mode(kvmd=kvmd) is not None
    except Exception:  # noqa: BLE001
        return False


def grid_flat(cells):
    """A near-uniform picture (kvmd's no-signal placeholder, a blank frame): the cells barely differ."""
    m = sum(cells) / float(len(cells))
    return (sum((c - m) ** 2 for c in cells) / len(cells)) ** 0.5 < FRAME_FLAT_STD


def picture_refusal(source, cells, detail, which):
    if source == "live" and (detail or not grid_flat(cells)):
        return None
    why = "live video was not confirmed" if source != "live" else "too little detail to rule out the NO LIVE VIDEO placeholder"
    return {"ok": False, "code": "action-unavailable", "result": "the KVM can't see the screen clearly in %s: %s; it types nothing. Check the video and take a fresh screenshot" % (which, why)}


def live_grid(kvmd, take):
    """(cells, "live" or "offline") for a picture `take()` returns: live only if kvmd says there is video both before and
    after it was taken."""
    before = video_live(kvmd)
    cells = take()
    return cells, "live" if before and video_live(kvmd) else "offline"


def frame_id(grid, at, source="live"):
    """"f2.<ms>.<cells>.<source>.<tag>" (source: "live", or "offline" for a picture taken without live video), or None
    when there is no grid or no device key to tag it with."""
    if not grid or len(grid) not in (FRAME_CELLS, FRAME_CELLS + DETAIL_BYTES) or source not in ("live", "offline"):
        return None
    cells, detail = grid[:FRAME_CELLS], grid[FRAME_CELLS:]
    if not detail and grid_flat(cells) and not grid_flat([(c & 240) + 8 for c in cells]):
        return None  # rounding across a 4-bit boundary must not invent contrast
    packed = bytes((cells[i] & 240) | (cells[i + 1] >> 4) for i in range(0, FRAME_CELLS, 2)) + detail
    payload = "f2.%d.%s.%s" % (at, base64.urlsafe_b64encode(packed).decode("ascii").rstrip("="), source)
    try:
        return "%s.%s" % (payload, _frame_tag(payload))
    except RuntimeError:
        return None


def parse_frame_id(fid):
    """(taken at, grey cells plus any detail fingerprint, source) from a frame id this KVM made, else None."""
    try:
        v, at, cells, source, tag = str(fid).split(".")
        if v != "f2" or source not in ("live", "offline") or not hmac.compare_digest(tag, _frame_tag("%s.%s.%s.%s" % (v, at, cells, source))):
            return None
        packed = base64.urlsafe_b64decode(cells + "=" * (-len(cells) % 4))
    except (ValueError, TypeError, RuntimeError):
        return None
    size = FRAME_CELLS // 2
    if len(packed) not in (size, size + DETAIL_BYTES):
        return None
    grid = bytes(((b >> sh) & 15) * 16 + 8 for b in packed[:size] for sh in (4, 0))
    return int(at), grid + packed[size:], source


FRAME_REGION_MIN_CELLS = 4  # a region is at least this many of the 16x9 cells: never one cell that happens to match


def region_cells(region):
    """The cells (indices into the 16x9 grid) whose centres lie inside `region`: {"left", "top", "right", "bottom"} in a
    screenshot's pixels, with "width" and "height", that screenshot's size. Raises ValueError for a malformed or too
    small one."""
    if not isinstance(region, dict):
        raise ValueError("an object: left, top, right, bottom in the screenshot's pixels, and width, height, its size")
    try:
        l, t, r, b, w, h = (float(region[k]) for k in ("left", "top", "right", "bottom", "width", "height"))
    except (KeyError, TypeError, ValueError):
        raise ValueError("left, top, right, bottom in the screenshot's pixels, and width, height, its size, all numbers")
    if not (w > 0 and h > 0 and 0 <= l < r <= w and 0 <= t < b <= h):
        raise ValueError("a box inside the screenshot: 0 <= left < right <= width, 0 <= top < bottom <= height")
    gw, gh = FRAME_GRID
    cells = [j * gw + i for j in range(gh) for i in range(gw) if l <= (i + 0.5) * w / gw <= r and t <= (j + 0.5) * h / gh <= b]
    if len(cells) < FRAME_REGION_MIN_CELLS:
        raise ValueError("too small: it covers %d of the screen's 16x9 parts, and must cover at least %d (about %d%% of the screen's width by %d%% of its height); draw it around the whole prompt" % (len(cells), FRAME_REGION_MIN_CELLS, 200 // gw, 200 // gh))
    return cells


def frame_moved(seen, fresh, cells=None):
    """None when the fresh cells match what was seen within the tolerance (picture noise, a blinking caret), else why not.
    With `cells` (a region's), only those are compared, and none may change beyond the noise allowance."""
    idx = list(cells) if cells else list(range(len(seen)))
    deltas = [abs(seen[i] - fresh[i]) for i in idx]
    changed = [i for i, d in zip(idx, deltas) if d > FRAME_CELL_OK]
    allowed = FRAME_CELLS_OVER * len(idx) // len(seen)
    if max(deltas) > FRAME_CELL_MAX or len(changed) > allowed:
        why = "%d of %d parts of the %s changed (the most by %d of 255)" % (len(changed), len(idx), "region you gave" if cells else "screen", max(deltas))
        moved = changed or [i for i, d in zip(idx, deltas) if d > FRAME_CELL_MAX]
        if not cells and moved and all(not central_cell(i) for i in moved):
            why += "; every one of them is at the screen's edges, outside its central 60%, like an animated wallpaper: pass region, a box around the prompt in the screenshot's pixels, to compare only that"
        return why
    return None


def central_cell(i):
    """Is the cell's centre inside the screen's central 60% (20% to 80% across and down)?"""
    gw, gh = FRAME_GRID
    x, y = ((i % gw) + 0.5) / gw, ((i // gw) + 0.5) / gh
    return 0.2 <= x <= 0.8 and 0.2 <= y <= 0.8


def decode_picture(path, run=subprocess.run, w=2560):
    """A saved picture (PNG, JPEG) as a yuv420p frame w wide, with ffmpeg: (yuv, w, h) or None."""
    out = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", path, "-frames:v", "1", "-vf", "scale=%d:-2" % w,
                              "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"], timeout=60)
    h = len(out) * 2 // (3 * w)
    return (out, w, h) if out and len(out) == w * h * 3 // 2 else None


def look(kvmd, src=None, run=subprocess.run, now=None):
    """One read-only look at the screen (or at a saved picture): what it reads as, and whether the password field the
    operator taught is on it. Presses and types nothing."""
    now = now if now is not None else int(time.time() * 1000)
    mode = None
    if src:
        dec = decode_picture(src, run=run)
    else:
        mode = hdmi_mode(kvmd=kvmd)
        raw = frame_raw(kvmd, run=run, nudge=False) if mode else None
        dec = LAST_FRAME if raw else None
    out = {"at": now, "from": os.path.basename(src) if src else "kvm", "mode": list(mode) if mode else None}
    if not dec:
        out.update(reads_as="none", why="no signal" if not src and not mode else "no frame decoded")
        return out
    yuv, w, h = dec
    f = frame_features(yuv[:w * h], w, h)
    visible, match, refs, kind = prompt_seen(f)
    g = grid_seen(f)
    out.update(size=[w, h], reads_as=classify_frame(f), mean=f["mean"], menu_edges=f["top_edges"],
               prompt={"taught": sum(lesson_counts().values()), "match": match, "visible": visible, "kind": kind, "grid": g is not None, "click": g["click"] if g else None, "lessons": lesson_counts()},
               glimpse=glimpse(yuv, w, h))
    return out


# ---------- the KVM's NPU: the Mac's menu-bar clock, read ----------
#
# A frozen Mac is told from a live one by its clock. Without kvmd's OCR (none at 2560x1440 on a Comet), the sitter
# used to fingerprint the clock's pixels (clock_sig), and H.264 noise changes that fingerprint even when the clock
# hasn't moved: on our recorded frames it changed in 91 of 97 pairs of looks within the same minute. So on a KVM with
# an NPU (the Comet's Rockchip RV1126B) a small text-line model reads the time itself (device/npu/clock.rknn, 414k
# weights, trained on drawn menu bars only, about 1 ms on the NPU). Reading the clock only ever feeds the frozen test,
# which still needs the health checks to fail and three fresh looks to agree before a power cycle; it never decides
# what is on screen and never types. When it can't read a time, the fingerprint is used as before.

NPU_MODEL = os.path.join(HOME, "npu", "clock.rknn")
NPU_LOCK_MODEL = os.path.join(HOME, "npu", "lock-clock.rknn")  # the big time on the lock screen and FileVault
CLOCK_CROP = (0.94, 1.0, 0.0, 0.0195)  # the menu bar's right end, where the time is (fractions of the screen)
CLOCK_IN = (32, 192)
CLOCK_CHARS = "0123456789:. " + "abcdefghijklmnopqrstuvwxyz" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
CLOCK_TIME = re.compile(r"(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?")


LOCK_CROP = (0.37, 0.63, 0.12, 0.255)  # the big time on the lock screen, the login window and FileVault


def clock_input(y, w, h, crop=CLOCK_CROP, size=CLOCK_IN):
    """The menu bar's right end as the clock model's input (uint8, one channel): nearest-neighbour to 32 rows by
    aspect, black-padded to 192 columns."""
    import operator
    H, W = size
    x0, x1 = int(crop[0] * w), int(crop[1] * w)
    y0 = int(crop[2] * h)
    y1 = max(y0 + 8, int(crop[3] * h))
    cw, ch = x1 - x0, y1 - y0
    ow = min(W, max(2, round(cw * H / ch)))
    pick = operator.itemgetter(*[x0 + min(cw - 1, int((i + 0.5) * cw / ow)) for i in range(ow)])
    pad = b"\x00" * (W - ow)
    return b"".join(bytes(pick(y[(y0 + min(ch - 1, int((j + 0.5) * ch / H))) * w:(y0 + min(ch - 1, int((j + 0.5) * ch / H)) + 1) * w])) + pad for j in range(H))


def clock_decode(floats, classes, steps):
    """Greedy CTC over the model's output (classes x steps, channel-major): the text it reads."""
    out, last = [], 0
    for t in range(steps):
        col = floats[t::steps]
        k = col.index(max(col))
        if k != 0 and k != last:
            out.append(CLOCK_CHARS[k - 1] if k - 1 < len(CLOCK_CHARS) else "?")
        last = k
    return "".join(out)


def clock_minutes(text):
    """The time a read shows, as minutes since midnight, or None if it holds no time."""
    m = CLOCK_TIME.search(text or "")
    if not m:
        return None
    hh, mm, ap = int(m.group(1)), int(m.group(2)), m.group(3)
    if ap:
        if not 1 <= hh <= 12:
            return None
        hh = hh % 12 + (12 if ap == "PM" else 0)
    return hh * 60 + mm if hh < 24 and mm < 60 else None


def npu_worker(*models):
    """`sitter.py npu-worker <model> [<model>...]`: the NPU in a process of its own, so a hung job (the driver gives up
    after 6 s) or a crash never stalls the sitter. Each request on stdin is one byte (which model) and four (the input's
    length), then the input; each answer is one JSON line.

    The Comet's device tree leaves the NPU's IOMMU off, so the NPU can only use physically contiguous buffers, and
    Rockchip's runtime allocates from the system DMA heap (scattered pages): every job times out. In this process's own
    mount namespace, Rockchip's CMA heap is bound over the system heap; its allocation ioctl is indexed by number alone,
    so the runtime's standard call works on it. Nothing outside this process sees the change."""
    import array
    libc = ctypes.CDLL(None, use_errno=True)
    cma, system = "/dev/rk_dma_heap/rk-dma-heap-cma", "/dev/dma_heap/system"
    if os.path.exists(cma) and os.path.exists(system):
        os.unshare(os.CLONE_NEWNS)
        if libc.mount(None, b"/", None, 16384 | (1 << 18), None) != 0 or libc.mount(cma.encode(), system.encode(), None, 4096, None) != 0:
            raise OSError(ctypes.get_errno(), "could not give the NPU contiguous memory")
    lib = ctypes.CDLL("/usr/lib/librknnrt.so")

    class Attr(ctypes.Structure):
        _fields_ = [("index", ctypes.c_uint32), ("n_dims", ctypes.c_uint32), ("dims", ctypes.c_uint32 * 16), ("name", ctypes.c_char * 256),
                    ("n_elems", ctypes.c_uint32), ("size", ctypes.c_uint32), ("fmt", ctypes.c_int), ("type", ctypes.c_int), ("qnt_type", ctypes.c_int),
                    ("fl", ctypes.c_int8), ("zp", ctypes.c_int32), ("scale", ctypes.c_float), ("w_stride", ctypes.c_uint32),
                    ("size_with_stride", ctypes.c_uint32), ("pass_through", ctypes.c_uint8), ("h_stride", ctypes.c_uint32)]

    class Inp(ctypes.Structure):
        _fields_ = [("index", ctypes.c_uint32), ("buf", ctypes.c_void_p), ("size", ctypes.c_uint32), ("pass_through", ctypes.c_uint8),
                    ("type", ctypes.c_int), ("fmt", ctypes.c_int)]

    class Out(ctypes.Structure):
        _fields_ = [("want_float", ctypes.c_uint8), ("is_prealloc", ctypes.c_uint8), ("index", ctypes.c_uint32), ("buf", ctypes.c_void_p), ("size", ctypes.c_uint32)]

    nets = []
    for model in models:
        data = open(model, "rb").read()
        blob = ctypes.create_string_buffer(data, len(data))
        ctx = ctypes.c_uint64(0)
        if lib.rknn_init(ctypes.byref(ctx), blob, len(data), 0, None) != 0:
            raise RuntimeError("rknn_init failed for %s" % os.path.basename(model))
        oa = Attr()
        oa.index = 0
        lib.rknn_query(ctx, 2, ctypes.byref(oa), ctypes.sizeof(oa))
        nets.append((ctx, oa.dims[1], oa.dims[3]))
    sys.stdout.write(json.dumps({"ready": True, "models": len(nets)}) + "\n")
    sys.stdout.flush()
    while True:
        head = sys.stdin.buffer.read(5)
        if len(head) < 5:
            return 0
        which, n = struct.unpack("<BI", head)
        px = sys.stdin.buffer.read(n)
        if which >= len(nets):
            sys.stdout.write(json.dumps({"error": "no model %d" % which}) + "\n")
            sys.stdout.flush()
            continue
        ctx, classes, steps = nets[which]
        buf = ctypes.create_string_buffer(px, len(px))
        inp = (Inp * 1)()
        inp[0].index, inp[0].buf, inp[0].size, inp[0].pass_through, inp[0].type, inp[0].fmt = 0, ctypes.cast(buf, ctypes.c_void_p), len(px), 0, 3, 1
        t0 = time.time()
        ok = lib.rknn_inputs_set(ctx, 1, inp) == 0 and lib.rknn_run(ctx, None) == 0
        ms = (time.time() - t0) * 1000
        outs = (Out * 1)()
        outs[0].want_float = 1
        if ok and lib.rknn_outputs_get(ctx, 1, outs, None) == 0:
            a = array.array("f")
            a.frombytes(ctypes.string_at(outs[0].buf, outs[0].size))
            lib.rknn_outputs_release(ctx, 1, outs)
            rep = {"text": clock_decode(a, classes, steps), "ms": round(ms, 2)}
        else:
            rep = {"error": "the NPU job failed"}
        sys.stdout.write(json.dumps(rep) + "\n")
        sys.stdout.flush()


class NpuClock:
    """The sitter's handle on its NPU worker. Any failure (no NPU, no model, a hung job) turns it off for an hour, and
    the sitter falls back to the clock fingerprint."""

    RECYCLE_READS, RECYCLE_RSS_KB = 720, 64 * 1024

    def __init__(self, model=NPU_MODEL, timeout=8.0, popen=subprocess.Popen, exists=os.path.exists, lock_model=NPU_LOCK_MODEL):
        self.model, self.lock_model, self.timeout, self.popen, self.exists = model, lock_model, timeout, popen, exists
        self.models = []
        self.proc, self.off_until, self.why, self.last, self.reads = None, 0, None, None, 0

    def rss_kb(self):
        try:
            with open("/proc/%d/status" % self.proc.pid) as f:
                return next(int(ln.split()[1]) for ln in f if ln.startswith("VmRSS:"))
        except Exception:  # noqa: BLE001
            return None

    def _recycle(self):
        """A fresh worker every 12 hours of looks, or sooner if it grows past 64 MB: the runtime's own allocations
        creep a little, and a restart costs about 0.7 s."""
        try:
            self.proc.stdin.close()  # the worker exits on end of input, and the kernel frees its NPU memory
            self.proc.wait(timeout=2)
        except Exception:  # noqa: BLE001
            try:
                self.proc.kill()  # its own PID, from Popen
            except Exception:  # noqa: BLE001
                pass
        self.proc, self.reads = None, 0

    def available(self, now=None):
        now = now if now is not None else time.time()
        return now >= self.off_until and self.exists(self.model) and self.exists("/dev/rknpu") and self.exists("/usr/lib/librknnrt.so")

    def _off(self, why, now=None):
        self.why, self.off_until = why, (now if now is not None else time.time()) + 3600
        if self.proc:
            try:
                self.proc.kill()  # its own PID, from Popen
                self.proc.wait(timeout=0.2)  # a job stuck in the driver can outlive SIGKILL; never wait on it
            except Exception:  # noqa: BLE001
                pass
        self.proc = None
        return None

    def _line(self, deadline):
        r, _, _ = select.select([self.proc.stdout], [], [], max(0, deadline - time.monotonic()))
        if not r:
            raise TimeoutError("the NPU worker didn't answer in %gs" % self.timeout)
        ln = self.proc.stdout.readline()
        if not ln:
            raise RuntimeError("the NPU worker stopped")
        return json.loads(ln)

    def read(self, px, now=None, lock=False):
        """The clock text the NPU reads from one clock_input(), or None (and the reason in .why). lock: the lock
        screen's big time (LOCK_CROP), read by its own model, if this KVM has it."""
        if not self.available(now):
            return None
        if lock and not self.exists(self.lock_model):
            return None
        deadline = time.monotonic() + self.timeout  # one budget for the whole read, start-up included
        try:
            if not self.proc:
                self.models = [self.model] + ([self.lock_model] if self.exists(self.lock_model) else [])
                self.proc = self.popen([sys.executable, os.path.abspath(__file__), "npu-worker"] + self.models, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                if not self._line(deadline).get("ready"):
                    raise RuntimeError("the NPU worker didn't start")
            which = self.models.index(self.lock_model) if lock and self.lock_model in self.models else 0
            if lock and not which:
                return None  # the lock model arrived after this worker started; the next worker loads it
            self.proc.stdin.write(struct.pack("<BI", which, len(px)) + px)
            self.proc.stdin.flush()
            rep = self._line(deadline)
        except Exception as e:  # noqa: BLE001
            return self._off(str(e)[:120], now)
        if "error" in rep:
            return self._off(rep["error"], now)
        self.why, self.last = None, rep
        self.reads += 1
        rss = self.rss_kb()
        if rss:
            rep["rss_kb"] = rss
        if self.reads >= self.RECYCLE_READS or (rss or 0) > self.RECYCLE_RSS_KB:
            self._recycle()
        return rep["text"]


NPU = NpuClock()


def boot_screen(f):
    """The Apple logo and its progress bar: a dark frame whose few bright thumbnail points sit in the middle rows. A
    desktop's Dock (the bottom rows), a menu bar or a notification (the top rows) never passes, even on a black
    wallpaper."""
    thumb = (f or {}).get("thumb") or []
    if len(thumb) != 32 * 18 or f.get("mean", 255) >= 40:
        return False
    bright = [i // 32 for i, v in enumerate(thumb) if v >= 60]
    return len(bright) <= 8 and all(3 <= row <= 14 for row in bright)


def proof_withhold(kind, lesson_visible, boot, now, f=None):
    """Why a proof frame stays off the record, or None to keep it. "No menu bar" doesn't make a frame safe: a desktop
    that is logging out, or one whose menu bar hides, still shows the Dock and its badges (real, 2026-11-09). So a
    frame is kept only when it is black, when a taught lesson (FileVault, lock screen, list of users) is on it, or
    when it is the Apple logo of a boot the boot watch saw."""
    if kind in ("black", "none"):
        return None
    if kind == "desktop":
        return "a desktop: not recorded (--all-frames to include)"
    if lesson_visible or (boot_recent(boot, now) and boot_screen(f)):
        return None
    return "not a taught screen or a boot's Apple logo (a desktop without its menu bar reads like this): not recorded (--all-frames to include)"


def proof_frame(kvmd, all_frames=False, run=subprocess.run, now=None):
    """What `housesitter proof` records each tick: what the frame reads as, the lesson match, and a JPEG only when it
    is not a desktop (so a recording never carries your desktop or notifications), unless all_frames. Encoded at full
    size: the Comet's ffmpeg has no scale filter, so the client scales."""
    now = now if now is not None else int(time.time() * 1000)
    raw = frame_raw(kvmd, run=run)
    if not raw:
        return {"at": now, "reads_as": "none", "hdmi": None}
    f = frame_features(*raw)
    kind = classify_frame(f)
    seen = prompt_seen(f)
    out = {"at": now, "reads_as": kind, "hdmi": "%dx%d" % (raw[1], raw[2]), "prompt": {"visible": seen[0], "match": seen[1], "kind": seen[3], "grid": grid_seen(f) is not None}}
    if not all_frames:
        why = proof_withhold(kind, seen[0] or out["prompt"]["grid"], load("state.json", {}).get("boot"), now, f)
        if why:
            out["jpeg"] = None
            out["withheld"] = why
            return out
    yuv, w, h = LAST_FRAME
    jpg = picture_bytes(run, ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "%dx%d" % (w, h), "-i", "-",
                              "-frames:v", "1", "-c:v", "mjpeg", "-strict", "-1", "-q:v", "5", "-f", "image2pipe", "-"], input=yuv, timeout=30)
    out["jpeg"] = base64.b64encode(jpg).decode("ascii") if is_jpeg(jpg) else None
    return out


GUARD = {"reads": 3, "gap_sec": 65}


def screen_read(cfg, kvmd):
    """(what the screen reads as, a fingerprint of the menu-bar clock) from one fresh look, with OCR or without. Mission
    Control is told by its picture either way."""
    try:
        kind = classify_screen(ocr_text(kvmd), cfg.get("user_names") or ())
        box = cfg.get("clock_box", [1500, 0, 1920, 32])
        clock = re.sub(r"\s+", " ", str(ocr_text(kvmd, box))).strip() if kind == "desktop" else None
    except Exception:  # noqa: BLE001
        kind = None
    if kind == "unknown":
        try:
            return "Mission Control" if mission_control(*frame_raw(kvmd, nudge=False)) else kind, None
        except Exception:  # noqa: BLE001
            return kind, None
    if kind:
        return kind, clock
    raw = frame_raw(kvmd)
    if not raw:
        return "unknown", None
    k = classify_frame(frame_features(*raw))
    if k == "prompt_like" and mission_control(*raw):
        return "Mission Control", None
    return {"desktop": "desktop", "black": "blank"}.get(k, "unknown"), clock_sig(*raw) if k == "desktop" else None


def cycle_guard(cfg, kvmd, now, attended=False):
    """Re-observe before cutting the power. Only a frozen desktop, seen several times across more than a minute with
    its clock never moving, while the health probes fail. Never during a boot, or at FileVault, a login window, a
    black or unknown screen, or anything else (an update's progress screen reads as one of those). `attended` is
    the explicit override for a person who has looked: it skips the screen and probe checks, never the budgets."""
    if attended:
        return None
    bw = load("state.json", {}).get("boot") or {}
    if bw.get("pending") or (bw.get("boot_at") and now - bw["boot_at"] <= BOOT["armed_min"] * 60000):
        return "the Mac is booting"
    g = dict(GUARD, **cfg.get("cycle_guard", {}))
    sigs = []
    for i in range(g["reads"]):
        if i:
            SLEEP(g["gap_sec"])
        kind, sig = screen_read(cfg, kvmd)
        if kind != "desktop":
            return "the screen reads as %s; only a frozen desktop is ever power-cycled" % kind
        sigs.append(sig)
    if None in sigs or len(set(sigs)) > 1:
        return "the desktop's clock is still moving (or unreadable): it isn't frozen"
    answers = tcp_answers(cfg.get("health"))
    arp = arp_alive(cfg.get("mac_ips") or [], [m.lower() for m in cfg.get("mac_macs") or []])
    if answers is True or arp is True:
        return "it still answers on the network"
    if answers is None and arp is None:
        return "nothing confirms the hang: give the sitter a health probe, or run adopt on the Mac with --this-mac"
    return None


def off_guard(cfg, kvmd):
    """For a button press that switches the Mac on: only when it reads as off (no picture, no network answer)."""
    try:
        src = ((kvmd.json("/streamer").get("streamer") or {}).get("source") or {})
        if src.get("online") or hdmi_mode():  # GLKVM's streamer is null while nobody watches; the receiver still knows
            return "the KVM still sees a picture"
    except Exception:  # noqa: BLE001
        return "the KVM can't tell whether there's a picture"
    if tcp_answers(cfg.get("health")) is True or arp_alive(cfg.get("mac_ips") or [], [m.lower() for m in cfg.get("mac_macs") or []]) is True:
        return "it still answers on the network"
    return None


def power_budget(ledger, kind, now, rules):
    """Why this power action may not run again yet, or None."""
    if kind == "power_on":
        return "refused: switched on less than %d min ago" % rules["on_gap_min"] if _recent(ledger, kind, now, rules["on_gap_min"]) else None
    cycles = _recent(ledger, kind, now, 24 * 60)
    if _recent(ledger, kind, now, rules["cycle_gap_min"]) or len(cycles) >= rules["cycles_per_day"]:
        return "refused: power-cycle budget used (%d today; one per %d min)" % (len(cycles), rules["cycle_gap_min"])
    return None


def power_action(kind, cfg, kvmd, power, st, now, by, attended=False, log=lambda m: None, expired=None):
    """The only way power is touched: budgets, the guard (for a cycle or a forced press), a write-ahead entry, then
    the plug or the Fingerbot."""
    rules = dict(DEFAULTS, **cfg.get("rules", {}))
    ledger = st.setdefault("ledger", [])
    fingerbot = (cfg.get("power") or {}).get("kind") == "fingerbot"
    if not power and not fingerbot:
        return "refused: no smart plug or Fingerbot configured on this sitter"
    if power and kind == "power_cycle" and not attended and not feeds(power, st):
        return "refused: nothing shows the Mac's power cord is on the plug"
    if kind == "power_cycle" and not power:
        kind = "press_power"  # no plug: a forced power-off and on is the Fingerbot's long press
    if kind == "power_on" and not power:
        r = off_guard(cfg, kvmd)
        if r:
            return "refused: %s; pressing the power button of a running Mac would sleep it or ask it to shut down" % r
    r = power_budget(ledger, kind, now, rules)
    if r:
        return r
    if kind in ("power_cycle", "press_power"):
        r = cycle_guard(cfg, kvmd, now, attended)
        if r:
            return "refused: %s. If you have looked and want it anyway: housesitter power-cycle <mac> --attended" % r
    if expired and expired():
        return "refused: request expired during the safety check"
    if cfg.get("dry_run"):
        return "dry-run: would %s" % kind
    # The guard takes minutes, long enough for someone else to have started the same thing.
    entry = write_ahead(st, {"at": now, "kind": kind, "by": by, "attended": bool(attended)}, lambda ledger: power_budget(ledger, kind, now, rules))
    if isinstance(entry, str):
        return entry
    if expired and expired():
        return finish(st, entry, "refused: request expired before acting", refused=True)
    try:
        if kind == "power_cycle" and power:
            res = "plug: %s" % power.cycle(cfg.get("off_sec", 10))
        elif kind == "power_on" and power:
            # A Mac that was shut down starts when its power comes back, so a person's Turn on takes it away first: only
            # when the plug itself says the Mac draws nothing.
            p = power.status() if by != "rules" and isinstance(power, ShellyBle) and feeds(power, st) else {}
            start = p.get("on") and p["watts"] is not None and p["watts"] < rules["idle_watts"] and off_guard(cfg, kvmd) is None
            res = "plug: %s" % (power.cycle(cfg.get("off_sec", 10)) if start else power.on())
        elif kind == "press_power":
            kvmd.get("/fingerbot/click?press_time=10000&angle_enum=2", timeout=30)
            SLEEP(15)
            res = "fingerbot: %s" % kvmd.get("/fingerbot/click?press_time=500&angle_enum=2", timeout=30)[:80]
        else:
            res = "fingerbot: %s" % kvmd.get("/fingerbot/click?press_time=500&angle_enum=2", timeout=30)[:80]
    except Exception as e:  # noqa: BLE001
        res = "failed: %s" % str(e)[:120]
    log("%s: %s" % (kind, res))
    return finish(st, entry, res)


def eyes_without_ocr(cfg, mem, raw, boot):
    """What the rules see when kvmd can't OCR: a decoded frame, read for a menu bar, and the boot watch's memory."""
    # A start that hasn't reached a desktop: the boot watch types, and the rules only wait and tell, whatever shows.
    start = {"booting": True} if boot_recent(boot) else {}
    if start and boot.get("stuck"):
        start["boot"] = boot["stuck"].replace("<mac>", cfg.get("name", "<mac>"))
    if not raw:
        return {"screen": "unknown", "eyes": "frame", **start}
    y, w, h = raw
    f = frame_features(y, w, h)
    kind = classify_frame(f, dict(BOOT, **cfg.get("boot", {})))
    last = LAST_FRAME
    g = glimpse(*last) if last and last[1:] == (w, h) else None
    seen = prompt_seen(f)
    grid = grid_seen(f) is not None
    counts = lesson_counts()
    prompt = {"taught": sum(counts.values()), "match": seen[1], "visible": seen[0], "kind": seen[3], "grid": grid, "hidden": field_hidden(f, seen=seen), "lessons": counts}
    if kind == "desktop":
        whole = len(y) >= w * h and h >= 64
        read = NPU.read(clock_input(y, w, h)) if whole and cfg.get("npu", True) is not False else None
        at = clock_minutes(read)
        clock = {"text": read.strip(), "on": "npu", "ms": (NPU.last or {}).get("ms")} if at is not None else None
        # The time itself when the NPU can read it; otherwise the clock's pixel fingerprint, as before.
        tick = clock_ticking(mem, "npu:%d" % at if at is not None else clock_sig(y, w, h))
        return {"screen": "desktop", "eyes": "frame", "clock_ticking": tick, "clock": clock, "glimpse": g, "prompt": prompt}
    out = {"eyes": "frame", "screen": "blank" if kind == "black" else "unknown", "glimpse": g, "prompt": prompt}
    if seen[0]:
        out["screen"] = "filevault" if seen[3] == "boot" else "login"
    elif grid or prompt["hidden"]:
        out["screen"] = "login"
    out.update(start)
    if (out["screen"] in ("filevault", "login") or "booting" in out) and len(y) >= w * h and h >= 64 and cfg.get("npu", True) is not False:
        # The big time on the lock screen, the login window and FileVault. Read for the record and for messages only
        # ("stuck at FileVault, and its clock has stopped": frozen, not waiting). It never changes the state, which
        # the rules take from the screen, and it never gates or triggers typing.
        read = NPU.read(clock_input(y, w, h, crop=LOCK_CROP), lock=True)
        at = clock_minutes(read)
        if at is not None:
            out["clock"] = {"text": read.strip(), "on": "npu", "ms": (NPU.last or {}).get("ms"), "where": "lock"}
            out["lock_clock_ticking"] = clock_ticking(mem, "npu:lock:%d" % at, key="lock_clock_seen")
    return out


# ---------- notify: ntfy or any webhook ----------

EMAIL_RE = re.compile(r"^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$")
# ntfy.sh's free accounts may forward 5 emails a day, and anonymous publishers none at all (it answers 400, code 40053).
EMAIL_PER_DAY = 5


def emails_today(ledger, now):
    return sum(1 for e in ledger or [] if e.get("kind") in ("notify", "ping") and now - e.get("at", 0) < 86400000 and "emailed" in str(e.get("result", "")))


def ring_app(opener=urllib.request.urlopen, to=""):
    """Wake the iPhone app too (push/worker.mjs): "One of your Macs needs you", and no more than that. The page keeps the
    phones' addresses in push.json. It is an extra, so nothing here may cost the message itself.
    With to="here/" it wakes nobody: it says this KVM is there, and the phone hears once if the whole house stops saying so."""
    for phone in load("push.json", []):
        if str(phone).startswith(APP_PUSH):
            try:
                opener(urllib.request.Request(APP_PUSH + to + phone[len(APP_PUSH):], data=b"", headers={"User-Agent": "housesitter", "Topic": "mac"}, method="POST"), timeout=10).close()
            except Exception:  # noqa: BLE001
                pass


APP_PUSH = "https://housesitter-push.mendelow-studio.workers.dev/"


def check_in_house():
    """A slow look must not delay evidence that the house is up, or a slow post delay a look."""
    while True:
        due = time.monotonic() + 60
        ring_app(to="here/")
        time.sleep(max(1, due - time.monotonic()))


def notify(cfg, subject, body, needs=True, **how):
    """Tell the owner, and wake the iPhone app when the Mac needs them (`needs`), not when it's only news. A message that
    fails is tried again, so the app is woken only once it has gone."""
    said = post_notice(cfg, subject, body, **how)
    if needs and said.startswith("posted") and not (cfg.get("notify") or {}).get("test"):
        ring_app(**({"opener": how["opener"]} if "opener" in how else {}))
    return said


def post_notice(cfg, subject, body, opener=urllib.request.urlopen, now=None, ledger=None, image=None):
    """Post one message to the owner's notify target. image: an optional small JPEG, attached (ntfy) or inlined as
    base64 (a webhook); with an image, ntfy takes the body as its Message header, so it must be one line."""
    n = cfg.get("notify") or {}
    url = n.get("url")
    if not url:
        return "no notify target; recorded in status.json only"
    if n.get("test"):
        # alert-test: the same message the rules would send, marked in its first words so nobody acts on it.
        subject, body = "TEST: %s" % subject, "TEST (housesitter alert-test; nothing is wrong). %s" % body
    if n.get("kind") != "ntfy":
        msg = {"subject": subject, "body": body, "text": "%s\n%s" % (subject, body)}
        if image:
            msg["image_jpeg_b64"] = base64.b64encode(image).decode("ascii")
        data = json.dumps(msg).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="POST")
        with opener(req, timeout=10) as r:
            return "posted %d" % r.status
    headers = {"Title": subject.encode("utf-8"), "Tags": "house"}
    data, method = body.encode("utf-8"), "POST"
    if image:
        # ntfy: the file is the request body, and the text rides in the Message header (ntfy's documented upload).
        headers.update({"Filename": "screen.jpg", "Message": body.encode("utf-8")})
        data, method = image, "PUT"
    email, note = n.get("email"), ""
    if email:
        now = now if now is not None else int(time.time() * 1000)
        cap = int(n.get("email_per_day", EMAIL_PER_DAY))
        used = emails_today(ledger if ledger is not None else load("state.json", {}).get("ledger"), now)
        if not EMAIL_RE.match(str(email)):
            email, note = None, " (no email: notify.email is not one address)"
        elif used >= cap:
            email, note = None, " (no email: today's %d are used; a push only)" % cap
        else:
            headers["Email"] = email
            # The account token rides only with an email: a revoked or expired one must never cost the push.
            token = load_secret("ntfy")
            if token:
                headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with opener(req, timeout=10) as r:
            return "posted %d%s" % (r.status, ", emailed" if email else note)
    except urllib.error.HTTPError as e:
        if not email or not 400 <= e.code < 500:
            raise
        # The email is the extra; the push is the message. ntfy refuses the whole post when it won't send the email
        # (no account, or the day's emails used), so say why and send the push alone.
        why = ""
        try:
            why = json.loads(e.read().decode("utf-8") or "{}").get("error", "")
        except Exception:  # noqa: BLE001
            pass
        headers.pop("Email", None)
        headers.pop("Authorization", None)
        with opener(urllib.request.Request(url, data=data, headers=headers, method=method), timeout=10) as r:
            return "posted %d (ntfy wouldn't email: %s; a push only)" % (r.status, (why or "HTTP %d" % e.code)[:100])


# ---------- the outbox: status out, commands in, through two secret gists ----------

class Gists:
    def __init__(self, token, opener=urllib.request.urlopen, api="https://api.github.com"):
        self.token, self.opener, self.api = token, opener, api
        # What GitHub last said of the token, for doctor: its expiry (no header: it never expires) or a refusal.
        self.seen = None

    def _req(self, method, path, body=None, etag=None):
        h = {"Authorization": "Bearer " + self.token, "Accept": "application/vnd.github+json", "User-Agent": "housesitter-sitter", "X-GitHub-Api-Version": "2022-11-28"}
        if etag:
            h["If-None-Match"] = etag
        data = json.dumps(body).encode("utf-8") if body is not None else None
        if data is not None:
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(self.api + path, data=data, headers=h, method=method)
        try:
            with self.opener(req, timeout=10) as r:
                self.seen = {"expires": r.headers.get("github-authentication-token-expiration"), "rejected": None}
                return r.status, r.headers.get("ETag"), json.loads(r.read().decode("utf-8") or "null")
        except urllib.error.HTTPError as e:
            if e.code == 304:
                return 304, etag, None
            if e.code == 401:
                self.seen = {"expires": None, "rejected": 401}
            raise

    def get(self, gist, etag=None):
        return self._req("GET", "/gists/" + gist, etag=etag)

    def put(self, gist, files):
        return self._req("PATCH", "/gists/" + gist, body={"files": {k: {"content": v} for k, v in files.items()}})


def tailnet_self(run=subprocess.run):
    try:
        r = run(["tailscale", "status", "--json", "--peers=false"], capture_output=True, text=True, timeout=4)
        j = json.loads(r.stdout)
        me = j.get("Self") or {}
        return {"state": j.get("BackendState"), "name": (me.get("DNSName") or "").rstrip("."), "ips": me.get("TailscaleIPs") or []}
    except Exception:  # noqa: BLE001
        return None


TAILSCALE_CONFIG = "/etc/kvmd/user/tailscale.json"
TAILSCALE_INIT = "/etc/init.d/S99tailscale"


def tailscaled_state():
    """A failed tailnet connection says nothing about the daemon. Only pidof's clean miss means stopped."""
    try:
        p = subprocess.run(["pidof", "tailscaled"], capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return "unknown"
    if p.returncode == 0 and re.fullmatch(r"[1-9]\d*(?:\s+[1-9]\d*)*", p.stdout.strip()):
        return "running"
    return "stopped" if p.returncode == 1 and not p.stdout.strip() and not p.stderr.strip() else "unknown"


def keep_tailscaled(previous, now, log):
    """Recover the Comet's existing service, never enable it or sign it in."""
    last = (previous or {}).get("last_start")
    history = {"last_start": last} if last else {}
    try:
        with open(TAILSCALE_CONFIG) as f:
            settings = json.load(f)
    except FileNotFoundError:
        return {"state": "settings missing", **history} if last else None
    except (OSError, ValueError):
        return {"state": "cannot read settings", **history}
    if not isinstance(settings, dict) or type(settings.get("enable")) is not bool:
        return {"state": "unknown setting", **history}
    if not settings["enable"]:
        return {"state": "disabled", **history}
    if not os.access(TAILSCALE_INIT, os.X_OK):
        return {"state": "init script unavailable", **history}
    status = {"state": tailscaled_state(), **history}
    if status["state"] != "stopped" or (last and 0 <= now - last["at"] < 60000):
        return status
    try:
        p = subprocess.run([TAILSCALE_INIT, "start"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)
        failure = "start failed" if p.returncode else None
    except subprocess.TimeoutExpired:
        failure = "start timed out"
    except OSError:
        failure = "start failed"
    status["state"] = tailscaled_state()
    result = failure or {"running": "started", "stopped": "still stopped", "unknown": "could not verify start"}[status["state"]]
    status["last_start"] = {"at": now, "result": result}
    log("tailscaled: %s; %s" % (result, status["state"]))
    return status


def oom_event(status):
    oom = status.get("oom") or {}
    event = {k: oom[k] for k in ("kills", "error", "agent_response") if oom.get(k)}
    if oom.get("agent_response") == "replied":
        # A second reply keeps the evidence fresh even when the inbox stays idle between looks.
        event["replied_at"] = status["agent"]["last_reply_created_at"]
    return event or None


def should_publish(st, status, now, beat_min=10):
    def service_event(record):
        service = record.get("tailscaled") or {}
        return service.get("state"), service.get("last_start")

    last = st.get("published") or {}
    return (status["state"] != last.get("state") or (status.get("agent") or {}).get("state") != last.get("replies")
            or service_event(status) != service_event(last) or oom_event(status) != last.get("oom")
            or bool(status.get("actions")) or now - last.get("at", 0) >= beat_min * 60000)


OPS = ("status", "watch_check", "look", "observe_screen", "screenshot", "revive", "unlock", "want_desktop", "power_cycle", "power_on", "click", "type", "key", "scroll", "type_secret", "notify")
TYPE_SECRETS_PER_HOUR = 20
PINGS_PER_HOUR = 12
PING_MAX = 300
PING_WIDTH = 640
CHECK_PICTURE_TRIES = 3


def at_password_screen(st=None):
    """Does the sitter's last look, or a boot still in progress, say the Mac is at a login, lock or FileVault screen?"""
    last = (load("status.json", {}) or {}).get("obs") or {}
    boot = ((st or {}).get("boot") or load("state.json", {}).get("boot") or {})
    return last.get("screen") in ("filevault", "login") or bool(boot.get("pending"))


# ---------- setup mode: the KVM's cables are on another Mac, being set up ----------
# Set and cleared only by root on the KVM (`sitter.py setup-mode on --mac <label> [--hours N]` / `off`, or the plugin's
# sitter_setup_mode tool). While on, the sitter acts on nothing by itself (no unlock, power or hang action, no typing at
# any lesson: the lessons and the password are the usual Mac's, not this one's), and an agent's hands work on any
# screen over SSH or MCP, never through the outbox. It turns itself off at its expiry.
SETUP_MAX_HOURS = 24


def setup_mode(now=None, log=None):
    """{"mac", "until", "since"} while setup mode is on; None otherwise. An expired one is removed here."""
    s = load("setup.json", None)
    if not s:
        return None
    now = now if now is not None else int(time.time() * 1000)
    if isinstance(s, dict) and isinstance(s.get("until"), (int, float)) and now < s["until"]:
        return s
    try:
        os.remove(os.path.join(HOME, "setup.json"))
        (log or make_logger())("setup mode for %s expired: the normal rules are back" % (s.get("mac") if isinstance(s, dict) else "?"))
    except OSError:
        pass
    return None


def set_setup_mode(argv, now=None):
    """`setup-mode on --mac <label> [--hours N]`, `setup-mode off`, or `setup-mode` to read it. Root only, on the KVM."""
    now = now if now is not None else int(time.time() * 1000)
    if argv[:1] == ["off"]:
        was = setup_mode(now)
        try:
            os.remove(os.path.join(HOME, "setup.json"))
        except OSError:
            pass
        if was:
            make_logger()("setup mode for %s off: the normal rules are back" % was.get("mac"))
        return {"setup": None, "was": was}
    if argv[:1] == ["on"]:
        label = argv[argv.index("--mac") + 1] if "--mac" in argv[:-1] else None
        hours = argv[argv.index("--hours") + 1] if "--hours" in argv[:-1] else "6"
        try:
            hours = float(hours)
        except ValueError:
            hours = -1
        if not label or len(label) > 64 or not label.isprintable():
            raise ValueError("--mac <label>: which Mac is on the cables now, one line up to 64 characters")
        if not 0 < hours <= SETUP_MAX_HOURS:
            raise ValueError("--hours: more than 0, at most %d" % SETUP_MAX_HOURS)
        s = {"mac": label, "since": now, "until": now + int(hours * 3600000)}
        os.makedirs(HOME, mode=0o700, exist_ok=True)
        save("setup.json", s)
        make_logger()("setup mode on for %s until %s: the sitter acts on nothing by itself; hands work on any screen over SSH or MCP" % (label, time.strftime("%Y-%m-%dT%H:%M", time.localtime(s["until"] / 1000))))
        return {"setup": s}
    if not argv:
        return {"setup": setup_mode(now)}
    raise ValueError("setup-mode on --mac <label> [--hours N, default 6, at most %d] | off" % SETUP_MAX_HOURS)


def hands_refusal(cfg, kvmd, st, via="ssh", escape=False, keys=()):
    """An agent's clicks, keys and typing go only to a desktop, read fresh from the KVM's picture right now. At a login, lock
    or FileVault screen (or anything that doesn't read as a desktop: a full-screen app hides its menu bar, so show it
    first) only the sitter types, its own copy, at a field it can see. In setup mode, over SSH or MCP, any screen goes,
    except Escape off a desktop (at a login window it switches to the list of users).
    Mission Control has no menu bar either, and an agent opens it with ctrl+up from a desktop, so there `keys` may be
    ctrl+up, which closes it, and nothing else. Never Escape, though it closes it too: ctrl+up changes nothing at a lock
    screen, a login window, its list of users or FileVault (tried on macOS 27.3), so a picture that misled us, or a lock in
    the moment before the key, costs nothing. Escape empties the password field or leaves it."""
    if via == "ssh" and not escape and setup_mode():
        return None
    if at_password_screen(st):
        return "the Mac is at a password screen; only the sitter types there, its own copy, at a field it can see: use unlock"
    try:
        kind = screen_read(cfg, kvmd)[0]
    except Exception:  # noqa: BLE001
        kind = "unknown"
    if kind == "Mission Control":
        return None if list(keys) == MISSION_KEYS else "Mission Control is open; the only key an agent can press there is ctrl+up, which closes it. Then try again"
    if kind != "desktop":
        return "the KVM's picture reads as %s right now, not a desktop with its menu bar; agents type only on a desktop (a full-screen app: show its menu bar first)" % kind
    return None


def watch_check(a, st, now, via, cfg={}):
    """The Mac's side of the mutual watch (`housesitter watch-kvm` on the Mac): it asks every minute, over SSH only.
    With a second login configured it also says which login is in front (session_report).
    Records who watches and when, so doctor can say "watched by the Mac itself"; takes the emails the Mac's watch sent
    while it couldn't reach this KVM into the ledger, so both share one daily email cap; answers with the status."""
    if via != "ssh":
        return {"ok": False, "code": "action-unavailable", "result": "watch_check is for the Mac's own watch, over SSH"}
    by = str(a.get("by") or "the Mac")[:64]
    seen = {e.get("at") for e in st.get("ledger") or [] if e.get("kind") == "notify" and e.get("by") == "watcher"}
    for e in a.get("sent") or []:
        at = int(e.get("at") or 0)
        if at and at not in seen and now - at < 86400000:
            st["ledger"].append({"id": "watcher-%d" % at, "at": at, "kind": "notify", "by": "watcher", "test": bool(e.get("test")) or None,
                                 "result": "posted by the Mac's watch%s: %s" % (" (TEST)" if e.get("test") else "", str(e.get("title") or "")[:80]) + (", emailed" if e.get("emailed") else "")})
    second = second_user(cfg)
    if a.get("stop"):
        if (st.get("watcher") or {}).get("by") == by:
            st["watcher"] = None
        if (st.get("session") or {}).get("by") == by:
            st["session"] = None
            second_unbind()
        elif ((st.get("session") or {}).get("not") or [None])[0] == by:
            st["session"].pop("not")
    elif not a.get("probe"):
        st["watcher"] = {"by": by, "at": now}
        if second:
            r = session_report(a.get("session"), now, by)
            last = st.get("session") or {}
            if second_listens(r, by, last):
                st["session"] = dict(r, **({"not": last["not"]} if last.get("not") and last.get("by") == by else {})) if r else None
            elif r and last:
                last["not"] = [by, now]
    save_state(st, keys=("watcher", "session"))
    status = load("status.json", {})
    return {"ok": True, "result": {"status": status, "emails_today": emails_today(st.get("ledger"), now), "now": now,
                                   **({"second_login": second} if second else {})}}


# ---------- a second login, kept open ----------
# Off unless the Mac's config names one ("second_login": its short name). After a restart the sitter opens that login
# from the desktop's own user menu, types its password once, and comes back the same way. It reads nothing in it. The
# Mac's own check-in says which login is in front, before and after. Every click and key waits for a screen an operator
# taught (learn-prompt --switch-to), and both people's names are part of that, since their forms are otherwise the same.
# second_login.json: the lessons. second.json: how far it is; `out` in it means the other login may be in front.
SECOND_SECRET = "second-login"
SECOND_QUIET_SEC, SECOND_FRESH_SEC = 60, 20
SECOND_RUN_SEC, SECOND_TRIES, SECOND_AWAY_MIN, SECOND_SAY_MIN = 240, 3, 15, 30
INVERT = bytes(255 - v for v in range(256))
SECOND_SCREENS = (("second_menu", "the user menu on the agent's desktop, open", "second <menu x> <menu y> <person x> <person y>"),
                  ("second_form", "the second login's password form", "second"),
                  ("agent_menu", "the user menu on the second login's desktop, open", "agent <menu x> <menu y> <person x> <person y>"),
                  ("agent_form", "the agent's password form at the login window", "agent"))


class Hands:
    """True inside `with` when nothing else is at the Mac's keyboard and mouse. Commands share it; a run holds it alone."""

    def __init__(self, alone=False):
        self.how = fcntl.LOCK_EX if alone else fcntl.LOCK_SH

    def __enter__(self):
        os.makedirs(HOME, mode=0o700, exist_ok=True)
        self.f = open(os.path.join(HOME, "hands.lock"), "a")
        try:
            fcntl.flock(self.f, self.how | fcntl.LOCK_NB)
            return True
        except OSError:
            return False

    def __exit__(self, *a):
        self.f.close()
        return False


def note_own_input():
    """The Mac's idle time counts the KVM's mouse too. Remember our own nudge, so it isn't taken for a person."""
    try:
        save("own_input.json", {"at": int(time.time() * 1000)})
    except OSError:
        pass


def session_report(s, now, by=None):
    """What the Mac says about its logins, or None: {mac, boot, front: agent | second | login | other, open, idle}."""
    if not isinstance(s, dict) or not isinstance(s.get("boot"), str) or not s["boot"] or s.get("front") not in ("agent", "second", "login", "other"):
        return None
    if not isinstance(s.get("open"), bool) or isinstance(s.get("idle"), bool) or not isinstance(s.get("idle"), (int, float)) or not 0 <= s["idle"] < 1e9:
        return None
    return {"at": now, "by": by, "mac": str(s.get("mac") or "")[:64], "boot": s["boot"][:64], "front": s["front"], "open": s["open"], "idle": s["idle"]}


def second_lessons():
    les = load("second_login.json", {})
    return les if isinstance(les, dict) else {}


def second_stamp():
    """When a screen was last taught: the first Mac that reports after that is the one this is about."""
    les = second_lessons()
    return max([les[k]["at"] for k, _, _ in SECOND_SCREENS if les.get(k)] or [0])


def second_listens(r, by, last):
    """Another computer may run this Mac's watch too. Its logins and restarts aren't this Mac's."""
    m = load("second.json", {}) or {}
    stamp, mac = m.get("bound") or (None, None)
    if r and mac is not None and (m.get("out") or stamp == second_stamp()):
        return r["mac"] == mac
    return bool(r) or not last or last.get("by") == by


def second_unbind():
    """The computer it listened to stopped its watch: the next one to report is the one it listens to."""
    m = load("second.json", {}) or {}
    if not m.get("out") and m.pop("bound", None):
        save("second.json", m)


def second_out():
    """The other login may be in front because the sitter went there: from its click on the person until the agent's
    desktop is seen again or the Mac restarts, however long that takes and whatever the config says by then."""
    return bool((load("second.json", {}) or {}).get("out"))


def second_user(cfg):
    """Whose login the Mac's check-in is asked about: the configured one, or after turning it off the one still in front."""
    m = load("second.json", {}) or {}
    return cfg.get("second_login") or (m.get("user") if m.get("out") else None)


def second_restarted(log):
    """The boot watch saw the Mac start: no login is open, so the other one isn't in front."""
    m = load("second.json", {}) or {}
    if m.pop("out", None):
        save("second.json", m)
        log("second login: the Mac restarted, so pictures and input are allowed again")


def second_off(st, log):
    """second_login was taken out of the config: the other person's password and the pictures of names go with it. What
    says that their login may be in front goes once the Mac says the agent's is, or has restarted."""
    if not any(os.path.exists(os.path.join(HOME, n)) for n in ("second.json", "second_login.json")):
        return
    m, r, now = load("second.json", {}) or {}, st.get("session"), int(time.time() * 1000)
    if m.get("started", 0) > now:  # the KVM's clock was set back
        m["started"] = now
        save("second.json", m)
    keep = m.get("out") and not (r and r["front"] == "agent" and r["at"] > m.get("started", 0))
    for n in (SECOND_SECRET + ".cred", "second_login.json", *([] if keep else ["second.json"])):
        try:
            os.remove(os.path.join(HOME, n))
        except FileNotFoundError:
            pass
    if keep:
        return
    st["session"] = None
    save_state(st, ("session",))
    log("second login: turned off; its password and lessons are deleted")


def drawn_text(lum, w, box, d):
    """The strokes in a box, light on dark or dark on light, whichever draws more: (pixels, sign)."""
    light, dark = set(strokes(lum, w, box, d, 24)), set(strokes(lum.translate(INVERT), w, box, d, 24))
    return (light, 1) if len(light) >= len(dark) else (dark, -1)


def text_box(f, fx, fy):
    """The box around the words at a point: from the nearest drawn column outwards, until a gap wider than a space."""
    lum, (w, h) = f["_lock"], f["size"]
    d, x, y, half = max(2, 2 * (w // 1000)), int(fx * w), int(fy * h), max(8, h * 11 // 1000)
    ink, _ = drawn_text(lum, w, (max(0, x - w // 8), max(0, y - half), min(w - d, x + w // 8), min(h - d, y + half)), d)
    cols = sorted({i % w for i, _ in ink})
    near = min(cols, key=lambda c: abs(c - x)) if cols else None
    if near is None or abs(near - x) > w // 50:
        raise ValueError("no text at %.3f %.3f: give the middle of the name itself" % (fx, fy))
    at, gap = cols.index(near), max(9, h // 100)
    a = b = at
    while a and cols[a] - cols[a - 1] <= gap:
        a -= 1
    while b + 1 < len(cols) and cols[b + 1] - cols[b] <= gap:
        b += 1
    rows = [i // w for i, _ in ink if cols[a] <= i % w <= cols[b]]
    return [cols[a], min(rows), cols[b] + 1, max(rows) + 1]


def mark(frames, box):
    """A name as it is drawn, whatever is behind it, and light or dark: pairs of pixels and which is the brighter."""
    w, h = frames[0]["size"]
    if any(f["size"] != [w, h] for f in frames):
        raise ValueError("a lesson needs frames of one resolution")
    d = max(2, 2 * (w // 1000))
    seen = [drawn_text(f["_lock"], w, box, d) for f in frames]
    if len({sign for _, sign in seen}) != 1:
        raise ValueError("the picture changed while it was being learned; try again")
    steady, sign = sorted(set.intersection(*(ink for ink, _ in seen))), seen[0][1]
    pairs = [p for i, o in steady for p in ([i, i - o, sign], [i + o, i, -sign])]
    if len(pairs) < 48:
        raise ValueError("too little steady text in the name")
    pairs = [pairs[i * len(pairs) // 256] for i in range(256)] if len(pairs) > 256 else pairs
    x0, y0, x1, y1 = max(0, box[0] - 2 * d), max(0, box[1] - 2 * d), min(w, box[2] + 2 * d), min(h, box[3] + 2 * d)
    crop = b"".join(bytes(frames[0]["_lock"][r * w + x0:r * w + x1]) for r in range(y0, y1))
    return {"size": [w, h], "box": list(box), "pairs": pairs, "crop": [x0, y0, x1, y1, base64.b64encode(crop).decode("ascii")]}


def mark_find(m, f, mx, my, at=(0, 0), recall=PROMPT_RECALL):
    """Where a taught name is now, as (dx, dy) from where it was taught, looking mx, my pixels around `at`; or None."""
    lum, size = (f or {}).get("_lock"), (f or {}).get("size")
    if not m or not lum or not size or list(size) != list(m["size"]):
        return None
    w, h = size
    x0, y0, x1, y1 = m["box"]
    spare, best = int((1 - recall) * len(m["pairs"])), None
    for dy in range(at[1] - my, at[1] + my + 1):
        for dx in range(at[0] - mx, at[0] + mx + 1):
            if x0 + dx < 2 or y0 + dy < 0 or x1 + dx > w - 2 or y1 + dy > h - 2:
                continue
            off = dy * w + dx
            for flip in (1, -1):
                missed = 0
                for i, j, sign in m["pairs"]:
                    if not 0 <= i + off < len(lum) or not 0 <= j + off < len(lum) or flip * sign * (lum[i + off] - lum[j + off]) < 12:
                        missed += 1
                        if missed > spare or (best and missed >= best[0]):
                            break
                else:
                    if not missed:
                        return dx, dy
                    best = (missed, dx, dy)
    return best[1:] if best else None


def mark_like(a, b):
    """Could the sitter take one of these names for the other? Then it can't tell the two logins apart."""
    for m, other in ((a, b), (b, a)):
        w, h = other["size"]
        x0, y0, x1, y1, crop = other["crop"]
        raw = base64.b64decode(crop)
        lum = bytearray([sorted(raw)[len(raw) // 2]]) * (w * h)
        for r in range(y0, y1):
            lum[r * w + x0:r * w + x1] = raw[(r - y0) * (x1 - x0):(r - y0 + 1) * (x1 - x0)]
        p, q = m["box"], other["box"]
        at = ((q[0] + q[2] - p[0] - p[2]) // 2, (q[1] + q[3] - p[1] - p[3]) // 2)
        if mark_find(m, {"_lock": bytes(lum), "size": [w, h]}, abs((q[2] - q[0]) - (p[2] - p[0])) // 2 + 8, 6, at, 0.8):
            return True
    return False


def form_name_on(les, f):
    if not les or not f or not f.get("size"):
        return False
    return mark_find(les["name"], f, int(f["size"][0] * LOCK_SHIFT[0]), int(f["size"][1] * LOCK_SHIFT[1])) is not None


def form_ready(les, f):
    """The taught person's form, with its password field empty: the field's own words show only then."""
    return bool(les) and classify_frame(f) == "prompt_like" and form_name_on(les, f) and lock_match(les["form"], f) >= PROMPT_RECALL


def second_form_on(f):
    return form_name_on(second_lessons().get("second_form"), f)


def title_at(menu, f):
    """The user menu's own name in the menu bar: it moves sideways as other icons load."""
    if not menu or classify_frame(f) != "desktop":
        return None
    at = mark_find(menu["title"], f, f["size"][0] // 3, 2)
    return at and (at[0], at[1])


def item_at(menu, f, at):
    """The person's row in the open menu, which hangs from the menu's name."""
    return mark_find(menu["item"], f, 6, 6, at) if f else None


def spot_of(m, at):
    x0, y0, x1, y1 = m["box"]
    return ((x0 + x1) / 2 + at[0]) / m["size"][0], ((y0 + y1) / 2 + at[1]) / m["size"][1]


def switch_words(argv):
    i = argv.index("--switch-to")
    who, spot = (argv[i + 1:i + 2] or [None])[0], []
    for word in argv[i + 2:i + 6]:
        try:
            spot.append(float(word))
        except ValueError:
            break
    if who not in ("second", "agent") or len(spot) not in (0, 4) or not all(0 < v < 1 for v in spot):
        raise ValueError("--switch-to second or --switch-to agent, at that login's password form; or, with the user menu open, followed by the menu's name and the person's name in it as four fractions of the screen: --switch-to second 0.9 0.01 0.9 0.08")
    return who, spot


def learn_switch(who, spot, grab, click, session=None, now=None, user=None):
    """Teach one of the four screens a switch goes through. With `spot`, the user menu is open: it learns the person's row,
    closes the menu with one click on its name, and learns that name. Otherwise that login's empty password form."""
    now = now if now is not None else int(time.time() * 1000)

    def look():
        frames = []
        for i in range(3):
            if i:
                SLEEP(2)
            frames.append(grab())
        if not all(frames):
            raise ValueError("no frame decoded from the KVM's picture")
        return frames
    frames = look()
    if spot:
        where = {"second": "agent", "agent": "second"}[who]
        if session and 0 <= now - session["at"] <= 90000 and session["front"] != where:
            raise ValueError("the Mac says the %s login isn't in front, and that menu is taught on its desktop. If you have just switched, wait a minute for its next check-in" % where)
        if any(classify_frame(f) != "desktop" for f in frames):
            raise ValueError("no desktop with its menu bar on the KVM's picture")
        item = mark(frames, text_box(frames[0], *spot[2:]))
        click(*spot[:2])
        SLEEP(1)
        frames = look()
        if any(mark_find(item, f, 6, 6) for f in frames):
            raise ValueError("a click on the menu's name at %.3f %.3f didn't close the menu, so that isn't its name" % tuple(spot[:2]))
        lesson, name = {"title": mark(frames, text_box(frames[0], *spot[:2])), "item": item}, "title"
    else:
        form = lock_lesson(frames)
        lesson, name = {"form": form, "name": mark(frames, lock_form(frames[0]["_lock"], *frames[0]["size"])["name"])}, "name"
    key, other = who + ("_menu" if spot else "_form"), ("agent" if who == "second" else "second") + ("_menu" if spot else "_form")
    les = second_lessons()
    if les.get("user") != user or any(les[k]["title" if "menu" in k else "name"]["size"] != lesson[name]["size"] for k, _, _ in SECOND_SCREENS if les.get(k)):
        les = {"user": user}  # another person, or another resolution: the earlier lessons are of no use
    if les.get(other) and mark_like(lesson[name], les[other][name]):
        raise ValueError("the sitter can't tell this name from the one it learned for the other login. Is the right login on the picture, and does the user menu show names (System Settings > Menu Bar)?")
    les[key] = dict(lesson, at=now)
    save("second_login.json", les)
    left = [k for k, _, _ in SECOND_SCREENS if not les.get(k)]
    return {"learned": key, "left": left}


def second_cred():
    """Which sealed copy of the password this is: sealing again gives another, with the same words or not."""
    try:
        with open(os.path.join(HOME, SECOND_SECRET + ".cred"), "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()[:16]
    except OSError:
        return None


def second_not_ready(cfg, st, m, now):
    """Why it can't go there and back, and what to run: (why, fix), or None. The way back is checked before it leaves."""
    name, les = cfg.get("name", "<mac>"), second_lessons()
    for key, what, words in SECOND_SCREENS:
        if not les.get(key) or les.get("user") != cfg["second_login"]:
            return "not taught %s" % what, "housesitter learn-prompt %s --i-see-the-field --switch-to %s" % (name, words)
    if not lesson_counts()["grid"]:
        return "not taught the login window's list of users, which a refused password can leave showing", "housesitter learn-prompt %s --i-see-the-field --grid <x> <y>" % name
    if not has_secret(SECOND_SECRET):
        return "no password for the second login on the KVM", "housesitter secret %s %s --kvm" % (name, SECOND_SECRET)
    if m.get("old_cred") and m["old_cred"] == second_cred():
        return "the password on the KVM was stored before the second login was changed to another person", "housesitter secret %s %s --kvm" % (name, SECOND_SECRET)
    if m.get("refused_cred") and m["refused_cred"] == second_cred():
        return "the second login didn't open with the password it was given, so that one is never typed again", "housesitter secret %s %s --kvm" % (name, SECOND_SECRET)
    if setup_mode(now):
        return "setup mode is on", "on the KVM, as root: sitter.py setup-mode off"
    if cfg.get("dry_run"):
        return "dry_run is on in the sitter's config", None
    if password_gate()["trust"] != "verified" or not has_secret("mac"):
        return "the agent's own password isn't verified, and the way back needs it", "housesitter doctor %s" % name
    why = typing_refusal(cfg, st, now, SWITCH_BACK)
    return ("the way back: %s" % why, "housesitter doctor %s" % name) if why else None


def second_status(cfg, st, now):
    """One line for status and doctor: {state, text, fix}. The person isn't named: the status can leave the KVM."""
    m, r, name = load("second.json", {}) or {}, st.get("session"), cfg.get("name", "<mac>")
    say = lambda state, text, fix=None: dict({"state": state, "text": text}, **({"fix": fix} if fix else {}))  # noqa: E731
    renewed = m.get("refused_cred") and second_cred() not in (None, m["refused_cred"])
    if m.get("out") and (m.get("phase") not in ("failed", "away") or m.get("user") != cfg.get("second_login")):
        return say("failed", "the login it opened before the setting changed may still be in front, so pictures and input are refused until somebody switches back to the agent's login at the Mac, or the Mac restarts")
    if m.get("phase") == "failed" and m.get("user") == cfg["second_login"] and (m.get("out") or not renewed):
        return say("failed", m["fail"] + ("; it tries again after the next restart" if second_again(m) else ""), m.get("fix"))
    if m.get("phase") == "away":
        return say("away", "opening the second login and coming back")
    no = second_not_ready(cfg, st, m, now)
    if no:
        return say("not-ready", *no)
    ignored, at = (r or {}).get("not") or (None, 0)
    if ignored and 0 <= now - at <= 86400000:
        return say("not-ready", "two computers say they are this Mac. It goes by %s, the first to check in after a screen was taught, and ignores %s" % (r["by"], ignored),
                   "on the one that isn't this Mac: housesitter watch-kvm %s --uninstall. If that one is gone, teach any of the four screens again" % name)
    if not r or not 0 <= now - r["at"] <= 180000:
        return say("not-ready", "the Mac's own check-in doesn't say which logins are open", "on that Mac, logged in as the agent, with housesitter up to date: housesitter watch-kvm %s --install" % name)
    if r["open"]:
        return say("open", "both logins are open" + (", with the agent's in front" if r["front"] == "agent" else ""))
    if m.get("phase") == "wait":
        return say("waiting", "waiting to open the second login: %s" % (m.get("waiting") or "the next check-in"))
    return say("ready", "somebody closed the second login, so it stays closed until the next restart" if m.get("phase") == "open" else "opens the second login after the next restart")


def second_again(m):
    """Does the next restart bring another try? Not with a password that didn't open the login."""
    return not m.get("out") and not (m.get("refused_cred") and m["refused_cred"] == second_cred())


def second_slow(m, now):
    """Its password was typed, nothing said it was refused, and the login may still be opening."""
    return bool(m.get("unproven")) and 0 <= now - m.get("started", 0) <= SECOND_AWAY_MIN * 60000


def second_tick(cfg, kvmd, log=lambda m: None, now=None, grab=None):
    """Once per check-in from the Mac. A restart is a boot id that isn't the last one: a sitter that is only now being
    set up, or a login its owner closed, has none, so nothing happens."""
    now = now if now is not None else int(time.time() * 1000)
    st = load("state.json", {"mem": None, "ledger": []})
    r, m = st.get("session"), load("second.json", {}) or {}
    if m.get("user") != cfg["second_login"]:
        m = dict({"user": cfg["second_login"]}, **({"old_cred": second_cred()} if m.get("user") else {}), **({k: m[k] for k in ("out", "bound", "started") if k in m} if m.get("out") else {}))
        save("second.json", m)
    late = {k: now for k in ("read", "since", "started", "input_at") if m.get(k, 0) > now}
    if late:  # the KVM's clock was set back
        m.update(late)
        save("second.json", m)
    if not r or r["at"] > now or m.get("read") == r["at"] or (m.get("phase") == "away" and r["at"] <= m["started"]):
        if m.get("phase") in ("wait", "away") and not m.get("said") and now - m.get("read", now) > SECOND_SAY_MIN * 60000:
            m.update(waiting="the Mac's own check-in stopped saying which logins are open", fix=None, said=True, tell=True)
            second_tell(cfg, st, m, log, now)
            save("second.json", m)
        elif m.get("phase") == "failed" and m.get("tell") and m.get("unproven") and not second_slow(m, now):
            m.pop("unproven")  # no check-in came to say it opened after all
            second_tell(cfg, st, m, log, now)
            save("second.json", m)
        return None
    m["read"], stamp = r["at"], second_stamp()
    bound = m.get("bound") or [None, None]
    if m.get("boot") != r["boot"] or bound[1] != r["mac"]:
        restarted = m.get("boot") and bound[1] == r["mac"]
        m = dict({k: m[k] for k in ("read", "user", "refused_cred", "old_cred", *([] if restarted else ["out", "started"])) if m.get(k)}, phase="wait" if restarted else "next", boot=r["boot"], since=now)
    m["bound"] = [stamp, r["mac"]]
    last, own = r["at"] - r["idle"] * 1000, (load("own_input.json", {}) or {}).get("at", 0)
    if m.get("input_at") is None or not -3000 <= last - own <= 15000:
        m["input_at"] = last
    quiet = now - m["input_at"] >= SECOND_QUIET_SEC * 1000
    fresh = 0 <= now - r["at"] <= SECOND_FRESH_SEC * 1000
    if r["front"] == "agent" and r["at"] > m.get("started", 0):
        m.pop("out", None)
    if r["open"] and second_slow(m, now):
        for k in ("unproven", "refused_cred"):
            m.pop(k, None)  # slow, but it opened with what was typed
    if m["phase"] == "away":
        if r["front"] == "agent":
            if r["open"]:
                m.update(phase="open")
                log("second login: both logins are open, and the agent's is in front")
            elif not m.get("typed") and m.get("goes", 0) < SECOND_TRIES:
                m.update(phase="wait", waiting="%s; it tries again" % m.get("fail"))
            else:
                second_failed(cfg, m, log)
        elif now - m["started"] > SECOND_AWAY_MIN * 60000 or m.get("backs", 0) >= SECOND_TRIES:
            m["fail"] = "%s. In front now: %s. Switch back to the agent's login by hand, at the Mac" % (m.get("fail") or "it couldn't come back", {"second": "the second login's desktop", "login": "the login window"}.get(r["front"], "another login"))
            m.update(phase="failed", tell=True, fix=None)
        elif quiet and fresh and not second_not_ready(cfg, st, {}, now):
            with Hands(alone=True) as free:
                if free:
                    second_back(cfg, kvmd, st, m, log, grab or (lambda: grab_frame(kvmd)), Spent(SECOND_RUN_SEC))
    elif m["phase"] == "wait":
        if r["open"]:
            m["phase"] = "open"
        else:
            no = second_not_ready(cfg, st, m, now)
            m["waiting"], m["fix"] = no or (None, None)
            if not no and r["front"] != "agent":
                m["waiting"] = "the agent's login isn't in front"
            elif not no and not quiet:
                m["waiting"] = "somebody is using the Mac"
            elif not no and fresh:
                with Hands(alone=True) as free:
                    if free:
                        second_go(cfg, kvmd, st, m, log, grab or (lambda: grab_frame(kvmd)))
                    else:
                        m["waiting"] = "a command is using the Mac"
            if m["phase"] == "wait" and now - m["since"] > SECOND_SAY_MIN * 60000 and not m.get("said"):
                m["said"], m["tell"] = True, True
    elif m["phase"] == "failed" and r["open"] and r["front"] == "agent":
        m.update(phase="open", tell=False)
    second_tell(cfg, st, m, log, now)
    save("second.json", m)
    return m


def second_failed(cfg, m, log):
    m.setdefault("fail", "the second login closed again")
    m.setdefault("fix", "housesitter doctor %s" % cfg.get("name", "<mac>"))
    m["phase"], m["tell"] = "failed", True
    log("second login: failed: %s" % m["fail"])


def second_tell(cfg, st, m, log, now):
    """One message for a restart that didn't end with both logins open. One that can't be sent is tried at the next check-in."""
    if not m.get("tell") or (m["phase"] == "failed" and not m.get("out") and second_slow(m, now)):
        return
    failed, name = m["phase"] == "failed", cfg.get("name", "the Mac")
    why = m.get("fail") if failed else "it's still waiting: %s" % (m.get("waiting") or "the Mac's check-ins come too late to act on")
    text = "%s.%s%s" % (why[:1].upper() + why[1:], " Next: %s." % m["fix"] if m.get("fix") else "",
                        " It tries again after the next restart." if failed and second_again(m) else "")
    try:
        said = notify(cfg, "%s: the second login needs a hand after the restart" % name, text)
    except Exception as e:  # noqa: BLE001
        log("second login: message not sent: %s" % str(e)[:120])
        return
    m["tell"] = False
    st.setdefault("ledger", []).append({"at": now, "kind": "notify", "by": "second-login", "result": said})
    save_state(st)


class Spent:
    """Seconds left of a run, by the KVM's uptime and by its own pauses, whichever says more."""

    def __init__(self, sec):
        self.sec, self.began, self.slept = sec, uptime_s(), 0

    def pause(self, sec):
        SLEEP(sec)
        self.slept += sec

    def used(self):
        return max(self.slept, uptime_s() - self.began)

    def over(self, sec=None):
        return self.used() >= (self.sec if sec is None else sec)


def open_menu(menu, kvmd, grab, spent, f):
    """Open the user menu and find the person in it: where to click, or None with the menu closed again."""
    at = title_at(menu, f)
    if not at:
        return None
    if not item_at(menu, f, at):
        click_at(kvmd, *spot_of(menu["title"], at))
        for _ in range(3):
            spent.pause(1)
            f = grab()
            if item_at(menu, f, at):
                break
        else:
            click_at(kvmd, *spot_of(menu["title"], at))
            spent.pause(1)
            return None
    return spot_of(menu["item"], item_at(menu, f, at))


def second_go(cfg, kvmd, st, m, log, grab):
    """From the agent's desktop to the second login, then back. Until the person is clicked nothing has been used up."""
    les, spent = second_lessons(), Spent(SECOND_RUN_SEC)
    f = grab()
    if not title_at(les["second_menu"], f):
        m["waiting"] = "the agent's desktop, with its user menu, isn't on the picture"
        return
    try:
        person = open_menu(les["second_menu"], kvmd, grab, spent, f)
    except Exception as e:  # noqa: BLE001
        log("second login: %s" % str(e)[:120])
        person = None
    if not person:
        m["menus"] = m.get("menus", 0) + 1
        m["waiting"] = "the user menu didn't open as it was taught"
        if m["menus"] >= SECOND_TRIES:
            m.update(fail=m["waiting"], fix="housesitter learn-prompt %s --i-see-the-field --switch-to %s" % (cfg.get("name", "<mac>"), SECOND_SCREENS[0][2]))
            second_failed(cfg, m, log)
        return
    now = int(time.time() * 1000)
    for k in ("fail", "fix", "waiting", "typed", "backs", "back_typed", "said"):
        m.pop(k, None)
    m.update(phase="away", out=True, started=now, goes=m.get("goes", 0) + 1, fail="the second login's password form didn't appear")
    save("second.json", m)
    entry = write_ahead(st, {"at": now, "kind": "second_login", "by": "second-login", "why": "open the second login after a restart"})
    click_at(kvmd, *person)
    while not spent.over(60):
        spent.pause(2)
        if form_ready(les["second_form"], grab()):
            second_type(kvmd, m, les, grab, spent, cfg)
            break
    log("second login: %s" % (m.get("fail") or "its password was accepted"))
    finish(st, entry, m.get("fail") or "its password was accepted")
    second_back(cfg, kvmd, st, m, log, grab, spent)


def second_type(kvmd, m, les, grab, spent, cfg):
    """The one try. This copy of the password counts as refused from before the first key until that person's desktop
    shows, or the Mac says soon after that the login is open."""
    pw = load_secret(SECOND_SECRET)
    if not pw:
        m["fail"] = "its password can't be read on the KVM"
        return
    m.update(typed=True, unproven=True, refused_cred=second_cred(), fail="its password was typed, but the login didn't open in time",
             fix="housesitter secret %s %s --kvm" % (cfg.get("name", "<mac>"), SECOND_SECRET))
    save("second.json", m)
    try:
        type_password(kvmd, pw)
    except Exception:  # noqa: BLE001
        m["fail"] = "the KVM couldn't finish typing its password"
        return
    until, refused, opened = spent.used() + 60, 0, 0
    while not spent.over(until):
        spent.pause(3)
        f = grab()
        if not f:
            continue
        desktop = classify_frame(f) == "desktop"
        if desktop and title_at(les["second_menu"], f):
            m["fail"] = "its password was typed, but the agent's desktop came back before the login opened"
            m.pop("unproven")  # somebody switched: the login opening later could be them, so it says nothing about this password
            return
        opened = opened + 1 if desktop and title_at(les["agent_menu"], f) else 0
        refused = refused + 1 if form_ready(les["second_form"], f) or grid_seen(f) else 0
        if opened >= 2:
            for k in ("refused_cred", "unproven", "fail", "fix"):
                m.pop(k, None)
            return
        if refused >= 2:  # macOS asks again, in an empty field or with its list of users
            m.pop("unproven")
            m["fail"] = "the second login refused its password"
            return


def second_back(cfg, kvmd, st, m, log, grab, spent):
    """Back to the agent's desktop from wherever it is, one known screen at a time, until the run's time is up."""
    les, strange, tries = second_lessons(), 0, collections.Counter()
    m["backs"] = m.get("backs", 0) + 1
    save("second.json", m)
    why = "it didn't recognise the screen on the way back"
    while not spent.over():
        f = grab()
        k = classify_frame(f)
        strange = strange + 1 if k == "prompt_like" else 0
        if title_at(les["second_menu"], f):
            m.pop("out", None)
            log("second login: back on the agent's desktop")
            return True
        if k == "desktop" and title_at(les["agent_menu"], f):
            why = "the second login's user menu didn't lead back"
            if tries["menu"] < 4:
                tries["menu"] += 1
                person = open_menu(les["agent_menu"], kvmd, grab, spent, f)
                if person:
                    click_at(kvmd, *person)
        elif form_name_on(les["agent_form"], f) and k == "prompt_like":
            strange = 0
            if m.get("back_typed"):  # once a trip: typed again, a wrong one would only be refused again
                why = "the agent's password was typed on the way back, but its desktop didn't show"
            elif form_ready(les["agent_form"], f):
                m["back_typed"] = True
                save("second.json", m)
                res = type_at_field(cfg, kvmd, st, int(time.time() * 1000), "back from the second login", "second-login", log, visible=(True, "the agent's login form", "frame"))
                if not res.startswith("typed"):
                    m["back_typed"] = not res.startswith("refused")  # refused: no key was sent
                    why = "the way back: %s" % res
                    break
        elif second_form_on(f) and k == "prompt_like":
            strange = 0
            tries["busy"] += 1
            # The one place for Escape: from this form it leads to the list of users. Not while a slow login may be under way.
            if tries["list"] < 2 and (form_ready(les["second_form"], f) or tries["busy"] >= 10):
                tries["list"] += 1
                kvmd.post("/hid/events/send_key?key=Escape", timeout=10)
        elif grid_seen(f):
            strange = 0
            if tries["tile"] < 2:
                tries["tile"] += 1
                click_at(kvmd, *grid_seen(f)["click"])
        elif k == "black":
            wake(kvmd)
        elif strange >= 3 and tries["bar"] < 3:
            # A desktop can come up without its menu bar: a click where the bar belongs brings it.
            tries["bar"] += 1
            click_at(kvmd, *spot_of(les["agent_menu"]["title"], (0, 0)))
        spent.pause(2)
    m["fail"] = "%s; %s" % (m["fail"], why) if m.get("fail") else why
    m.setdefault("fix", "housesitter doctor %s" % cfg.get("name", "<mac>"))
    log("second login: %s" % m["fail"])
    return False


def type_secret(a, cfg, kvmd, st, now, via, log=lambda m: None):
    """An agent asks the sitter to type its own sealed copy of a named secret into the Mac now (a setup password at
    sudo, an Apple Account password in Setup Assistant), optionally then Return. The agent never sees the secret; it
    names the prompt it sees, which goes in the audit line, and passes `seen`, the frame id of the screenshot or look in
    which it judged that a focused password field is on screen (the KVM can't read the Mac's keyboard focus: the caller
    judges it from the picture, and the sitter guarantees the picture hasn't changed since). Gates: over SSH or the plugin's MCP only, never the GitHub
    outbox (its token can also take screenshots, so a secret typed through it could leak); a name it holds; never the
    KVM's own credentials; the Mac's own password never at a password screen (that is unlock's, with its own gates);
    20 an hour, counted in the ledger (write-ahead, so a KVM reboot resets nothing); `seen` under 30 s old, and a fresh
    picture taken just before typing that still matches it and is not black. With `region` (the caller's box around the
    prompt, in the screenshot's pixels, at least 4 of the 16x9 cells), only the cells inside it are compared, so an
    animated wallpaper around a lock-screen prompt doesn't count as the screen changing. Never the value, nor its length, in a
    reply, the ledger or the log."""
    if via != "ssh":
        return {"ok": False, "code": "action-unavailable", "result": "type_secret is over SSH or Housesitter's own MCP only, never the GitHub outbox: the outbox can also take screenshots, so a secret typed through it could leak"}
    name, prompt, enter = a.get("name"), a.get("prompt"), a.get("enter", False)
    if not secret_name_ok(name):
        return {"ok": False, "code": "input-invalid", "result": "args.name: a secret's name, 1-32 lower-case letters, digits and dashes (like setup-password)"}
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 200 or "\n" in prompt or "\r" in prompt:
        return {"ok": False, "code": "input-invalid", "result": "args.prompt: one line (1-200 characters) saying which prompt you see and where, like \"sudo password prompt in Terminal\""}
    if not isinstance(enter, bool):
        return {"ok": False, "code": "input-invalid", "result": "args.enter: true or false"}
    started = time.monotonic()
    seen = parse_frame_id(a.get("seen"))
    if not seen:
        return {"ok": False, "code": "input-invalid", "result": "args.seen: the frame id from the screenshot or look in which you saw the focused password field (result.frame), as the sitter gave it"}
    cells = None
    if a.get("region") is not None:
        try:
            cells = region_cells(a["region"])
        except ValueError as e:
            return {"ok": False, "code": "input-invalid", "result": "args.region: %s" % e}
    prompt = prompt.strip()
    if name == SECOND_SECRET:
        return {"ok": False, "code": "action-unavailable", "result": "the second login's password is typed only by the sitter itself, at that login's own form"}
    if name in KVM_OWN_SECRETS:
        return {"ok": False, "code": "action-unavailable", "result": "%s is the KVM's own credential; the sitter uses it itself and never types it into the Mac" % name}
    if name == "mac":
        # A fresh read, as for an agent's typing: the Mac's password goes only to a desktop (a sheet or sudo there);
        # at FileVault, a login or a lock screen it is unlock's, with its own gates.
        why = hands_refusal(cfg, kvmd, st, via)
        if why:
            return {"ok": False, "code": "action-unavailable", "result": "the Mac's own password is typed here only on a desktop (%s); at FileVault, a login or a lock screen, use unlock" % why}
    value = load_secret(name)
    if not value:
        return {"ok": False, "code": "action-unavailable", "result": "the sitter holds no secret named %s. Fix: on a controller Mac, housesitter secret %s %s --kvm" % (name, cfg.get("name", "<mac>"), name)}
    used = [e for e in st.get("ledger") or [] if e.get("kind") == "type_secret" and now - e.get("at", 0) < 3600000]
    if len(used) >= TYPE_SECRETS_PER_HOUR:
        frees = min(e["at"] for e in used) + 3600000
        return {"ok": False, "code": "action-unavailable", "result": "type_secret budget used (%d in the last hour); one frees up in %d min" % (TYPE_SECRETS_PER_HOUR, max(1, (frees - now + 59999) // 60000))}
    seen_at, judged, seen_source = seen
    seen_cells, seen_detail = judged[:FRAME_CELLS], judged[FRAME_CELLS:]
    if not -5000 <= now - seen_at <= FRAME_MAX_AGE_MS:
        return {"ok": False, "code": "action-unavailable", "result": "the picture you judged is %d s old; take a fresh screenshot, check the password field still has focus, and pass its frame within %d s" % ((now - seen_at) // 1000, FRAME_MAX_AGE_MS // 1000)}
    refusal = picture_refusal(seen_source, seen_cells, seen_detail, "the picture you judged")
    if refusal:
        return refusal
    fresh, source, why = None, None, "no picture decoded"
    for i in range(CHECK_PICTURE_TRIES):
        if i:
            SLEEP(1)
        try:
            fresh, source = live_grid(kvmd, lambda: screen_grid(kvmd))
        except Exception as e:  # noqa: BLE001
            fresh, why = None, str(e)[:120]
        if fresh:
            break
    if not fresh:
        return {"ok": False, "code": "action-unavailable", "result": "the check picture failed %d times, 1 s apart (%s), so it types nothing; that says nothing about whether the screen changed: try again" % (CHECK_PICTURE_TRIES, why)}
    fresh, detail = fresh[:FRAME_CELLS], fresh[FRAME_CELLS:]
    refusal = picture_refusal(source, fresh, detail, "the check picture")
    if refusal:
        return refusal
    if classify_frame({"mean": sum(fresh) / len(fresh), "top_edges": 0}) == "black":
        return {"ok": False, "code": "action-unavailable", "result": "the screen is black now (asleep, or no picture): no password field to type into"}
    moved = frame_moved(seen_cells, fresh, cells) or ("the detail on the dark screen changed" if seen_detail != detail else None)
    if moved:
        return {"ok": False, "code": "action-unavailable", "result": "the screen changed since the picture you judged (%s); look again, and pass the new frame if the password field still has focus" % moved}
    if now - seen_at + (time.monotonic() - started) * 1000 > FRAME_MAX_AGE_MS:
        return {"ok": False, "code": "action-unavailable", "result": "the picture expired during the check; take a fresh screenshot and check that the password field still has focus"}
    who = "%s:%s" % (via, str(a.get("by") or "operator")[:64])
    if cfg.get("dry_run"):
        return {"ok": True, "result": "dry-run: would type %s at %s" % (name, prompt)}
    entry = write_ahead(st, {"at": now, "kind": "type_secret", "secret": name, "prompt": prompt, "by": who, "enter": enter})
    try:
        kvmd.post("/hid/print?limit=0&slow=1", body=value.encode("utf-8"), timeout=90)
        if enter:
            SLEEP(0.6)
            kvmd.post("/hid/events/send_key?key=Enter", timeout=10)
        res = "typed %s%s" % (name, " and Return" if enter else "")
    except Exception as e:  # noqa: BLE001
        err = str(e)[:120]
        res = "failed: %s" % (err.replace(value, "…") if len(value) >= 4 else err)
    log("type_secret: %s at %r, asked by %s -> %s" % (name, prompt, who, res))
    finish(st, entry, res)
    ok = res.startswith("typed")
    return {"ok": ok, "code": None if ok else "action-failed", "result": {"typed": name, "prompt": prompt, "enter": enter} if ok else res}


def ping(a, cfg, kvmd, st, now, via, log=lambda m: None, opener=urllib.request.urlopen):
    """An agent's message to the owner, straight through the sitter's own notify target (ntfy, its email, or a
    webhook), for what only a person can do now: a passkey or QR, an MFA number, a click on the Mac itself. One line of
    text, optionally with a small picture of the screen as the KVM sees it. Gates: over SSH or the plugin's MCP only,
    never the GitHub outbox; never a secret the sitter holds in the text; 12 an hour, counted in the ledger as "ping"
    (an agent's act, which the rules neither count nor judge), sharing notify's daily email cap."""
    if via != "ssh":
        return {"ok": False, "code": "action-unavailable", "result": "notify is over SSH or Housesitter's own MCP only, never the GitHub outbox"}
    text, shot = a.get("text"), a.get("screenshot", False)
    if not isinstance(text, str) or not text.strip() or len(text) > PING_MAX or "\n" in text or "\r" in text:
        return {"ok": False, "code": "input-invalid", "result": "args.text: one line, 1-%d characters: what the owner must do now, and the number to match if there is one" % PING_MAX}
    if not isinstance(shot, bool):
        return {"ok": False, "code": "input-invalid", "result": "args.screenshot: true or false"}
    text = text.strip()
    if not (cfg.get("notify") or {}).get("url"):
        return {"ok": False, "code": "action-unavailable", "result": "this sitter has no notify target (adopt --notify sets one); nothing sent"}
    for n in secret_names():
        try:
            v = load_secret(n)
        except Exception:  # noqa: BLE001
            v = None
        if v and len(v) >= 4 and v in text:
            return {"ok": False, "code": "input-invalid", "result": "args.text holds a secret the sitter keeps; nothing sent"}
    used = _recent(st.get("ledger") or [], "ping", now, 60)
    if len(used) >= PINGS_PER_HOUR:
        return {"ok": False, "code": "action-unavailable", "result": "notify budget used (%d in the last hour); one frees up in %d min" % (PINGS_PER_HOUR, max(1, (min(e["at"] for e in used) + 3600000 - now + 59999) // 60000))}
    image = None
    if shot:
        try:
            image = shrink_jpeg(snapshot_jpeg(kvmd, frame=lambda k: frame_jpeg(k, width=PING_WIDTH)), PING_WIDTH)
        except Exception as e:  # noqa: BLE001  (the message matters more than its picture)
            log("notify: no picture (%s); sending the text alone" % str(e)[:80])
    who = "%s:%s" % (via, str(a.get("by") or "operator")[:64])
    entry = write_ahead(st, {"at": now, "kind": "ping", "by": who, "ask": text[:120], "picture": image is not None})
    title = "%s: needs you" % cfg.get("name", "the Mac")
    try:
        res = notify(cfg, title, text, opener=opener, now=now, ledger=st.get("ledger"), image=image)
    except Exception as e:  # noqa: BLE001
        res = "failed: %s" % str(e)[:160]
        if image is not None:
            # A target that won't take the picture (no attachments on a self-hosted ntfy, a quota) must not cost the ask.
            image = None
            try:
                res = notify(cfg, title, text, opener=opener, now=now, ledger=st.get("ledger")) + " (without the picture: %s)" % res[len("failed: "):][:80]
            except Exception as e2:  # noqa: BLE001
                res = "failed: %s" % str(e2)[:160]
    log("notify: %r, asked by %s -> %s" % (text[:120], who, res))
    for e in st.get("ledger") or []:
        if e.get("id") == entry["id"]:
            e["picture"] = image is not None
    finish(st, entry, res)
    ok = res.startswith("posted")
    return {"ok": ok, "code": None if ok else "action-failed", "result": {"sent": res, "picture": image is not None} if ok else res}


REVIVE_SETTLE_SEC = 8  # after a kvmd restart, ustreamer needs a few seconds to re-lock HDMI and emit a first keyframe


def revive(cfg, kvmd, st, now, by, run=subprocess.run, log=lambda m: None, expired=None, why=None):
    """Restart the KVM's own video stream (kvmd/ustreamer) when the picture has wedged. After an HDMI signal drops and
    returns, the encoder can stop handing out keyframes, so every frame grab fails and the sitter goes blind — it can't
    classify a screen or unlock a Mac it cannot see. The sitter is root on the KVM and restarts kvmd itself, so the eyes
    come back with no controller Mac and no KVM root key: that is the whole point when a Mac is down. It touches no Mac,
    types nothing, and presses no power. Budgeted, because a restart drops the stream for a few seconds."""
    rules = dict(DEFAULTS, **cfg.get("rules", {}))

    def refusal(ledger):
        used = _recent(ledger, "revive", now, 60)
        if len(used) >= rules["revives_per_hour"]:
            return "revive budget used (%d in the last hour); one frees up in %d min" % (rules["revives_per_hour"], max(1, (min(e["at"] for e in used) + 3600000 - now + 59999) // 60000))
    entry = write_ahead(st, {"at": now, "kind": "revive", "by": by}, refusal)
    if isinstance(entry, str):
        return {"ok": False, "code": "action-unavailable", "result": entry}
    if why:
        log(why)
    if expired and expired():
        return {"ok": False, "code": "action-unavailable", "result": finish(st, entry, "refused: request expired before acting", refused=True)}
    if not restart_kvmd(run):
        log("revive: kvmd did not restart")
        finish(st, entry, "failed: kvmd did not restart")
        return {"ok": False, "code": "action-failed", "result": "the KVM's streamer did not restart (is this a kvmd KVM?)"}
    SLEEP(REVIVE_SETTLE_SEC)
    try:
        kind = screen_read(cfg, kvmd)[0]
    except Exception:  # noqa: BLE001
        kind = "unknown"
    log("revive: streamer restarted; screen reads as %s" % kind)
    finish(st, entry, "streamer restarted; screen reads as %s" % kind)
    note = ("try screenshot or unlock again now" if kind != "unknown"
            else "still no decodable frame after the restart; the Mac itself may be asleep, off, or outputting nothing")
    return {"ok": True, "result": {"restarted": True, "screen": kind, "note": note}}


def handle(cmd, cfg, kvmd, power, log, now, st, via="ssh", expired=None, deadline=None):
    """handle_op, unless the sitter is busy opening the second login: then nothing else clicks, types or takes a picture.
    If it couldn't come back, only what can bring the agent's desktop back is let through, or root's setup mode."""
    op, a = cmd.get("op"), cmd.get("args") or {}
    if not (cfg.get("second_login") or second_out()) or op not in OPS or op in ("status", "watch_check") or (op == "notify" and not a.get("screenshot")):
        return handle_op(cmd, cfg, kvmd, power, log, now, st, via, expired, deadline)
    with Hands() as free:
        why = None
        if not free:
            why = "the sitter is opening this Mac's second login and coming back, which takes a few minutes; nothing was sent. Try again after that"
        elif second_out() and op not in ("revive", "unlock", "want_desktop", "power_cycle", "power_on") and not (via == "ssh" and setup_mode(now)):
            why = "this Mac's second login may be in front, so no picture is taken and nothing is sent to it. Switch back to the agent's login at the Mac"
        if why:
            return {"ok": False, "code": "action-unavailable", "result": "%s: housesitter doctor %s says how it went" % (why, cfg.get("name", "<mac>"))}
        return handle_op(cmd, cfg, kvmd, power, log, now, st, via, expired, deadline)


def handle_op(cmd, cfg, kvmd, power, log, now, st, via="ssh", expired=None, deadline=None):
    """One command (from the inbox, or `sitter.py do` over SSH). Unlock and power ops keep the sitter's own budgets and
    checks; screenshot, click, type and key are an agent's hands and pass through, except at a password screen;
    type_secret types the sitter's own copy of a named secret, with its own gates (type_secret, above). In setup mode
    (set only by root), hands work on any screen over SSH, and unlock and power are refused.
    Refusals use Ouro Reins' codes: action-unavailable, input-invalid, action-failed."""
    op = cmd.get("op")
    name = cfg.get("name", "mac")
    if op not in OPS:
        return {"ok": False, "code": "action-unavailable", "result": "unknown op %r; available: %s" % (op, ", ".join(OPS))}
    a = cmd.get("args") or {}
    if "expected_mac" in a and a["expected_mac"] != cfg.get("name"):
        return {"ok": False, "code": "action-unavailable", "result": "this KVM is not configured for the requested Mac; check the KVM pairing"}
    if cfg.get("dry_run") and op in ("unlock", "want_desktop", "power_cycle", "power_on"):
        return {"ok": True, "result": "dry-run: would %s" % op}
    st.setdefault("ledger", [])
    if op == "status":
        res = dict(load("status.json", {}) or {}, setup=setup_mode(now, log))
        add_oom_status(res, st.get("oom"), now)
        if cfg.get("name"):
            res["name"] = cfg["name"]
        bs = boot_status()
        if bs is not None:
            res["boot"] = bs
        return {"ok": True, "result": res}
    if op == "watch_check":
        return watch_check(a, st, now, via, cfg)
    if op == "type_secret":
        return type_secret(a, cfg, kvmd, st, now, via, log)
    if op == "notify":
        return ping(a, cfg, kvmd, st, now, via, log)
    if op in ("look", "observe_screen", "screenshot"):
        w = max(320, min(int(a.get("width", 1280)), 3840))
        observed = None
        if op != "screenshot":
            before = video_live(kvmd)
            observed = look(kvmd, now=now)
            if not before or not video_live(kvmd):
                observed = {"at": now, "from": "kvm", "reads_as": "none", "why": "live video was not confirmed for the classification"}
        forget_frame()
        shot = {}

        def take():
            shot["jpg"] = shrink_jpeg(snapshot_jpeg(kvmd, frame=lambda k: frame_jpeg(k, width=w, nudge=False)), w)
            if op == "screenshot":
                return grid_of(shot["jpg"])
            try:
                return frame_grid(shot["jpg"])
            finally:
                forget_frame()
        g, src = live_grid(kvmd, take)
        jpg = shot.pop("jpg")
        fid = frame_id(g, now, src)
        if op != "screenshot" and (src != "live" or not fid or not is_jpeg(jpg) or not jpeg_size(jpg) or not jpg.endswith(b"\xff\xd9") or b"\xff\xda" not in jpg):
            return {"ok": False, "code": "action-unavailable", "result": "no identifiable live picture; check the KVM video and device key, then try again"}
        result = {"bytes": len(jpg), "file": "%s.screen.jpg.b64" % name, "real": real_size(kvmd), "frame": fid}
        if observed is not None:
            screen = observed.get("reads_as")
            if screen not in ("desktop", "black"):
                screen = "unknown"
            setup = load("setup.json", None)
            if not isinstance(setup, dict) or not isinstance(setup.get("until"), (int, float)) or now >= setup["until"]:
                setup = None
            result.update(obs={"screen": screen}, observation=observed, setup=setup,
                          observation_note="The screen classification and picture are separate captures; the frame id identifies the picture.")
        return {"ok": True, "result": result,
                "_files": {"%s.screen.jpg.b64" % name: base64.b64encode(jpg).decode("ascii")}}
    if op == "revive":
        return revive(cfg, kvmd, st, now, "%s:%s" % (via, str(a.get("by") or "operator")[:64]), log=log, expired=expired)
    if op == "key":
        try:
            names = key_names(a.get("combo", ""))
        except ValueError as e:
            return {"ok": False, "code": "input-invalid", "result": "args.combo: %s" % e}
    if op == "type":
        text = a.get("text")
        if not isinstance(text, str) or not text or len(text) > 2000:
            return {"ok": False, "code": "input-invalid", "result": "args.text: 1-2000 characters"}
    if op in ("click", "key", "type"):
        escape = op == "key" and "Escape" in names
        why = hands_refusal(cfg, kvmd, st, via, escape=escape, keys=names if op == "key" else ())
        if why:
            if escape and not why.startswith("Mission Control"):
                why += ". And never Escape there: at a login window it switches to the list of users, where no password field has focus (2026-11-08)"
            return {"ok": False, "code": "action-unavailable", "result": why}
        # Reading the screen can block long enough for a request to expire.
        if expired and expired():
            return {"ok": False, "code": "action-unavailable", "result": "request expired while checking the screen; no input sent"}
    if op in ("click", "scroll"):
        point = op == "click" or a.get("x") is not None or a.get("y") is not None
        if point and (a.get("w") is None or a.get("h") is None):
            return {"ok": False, "code": "input-invalid", "result": "args.w and args.h: pass the size of the picture x and y were read in; nothing was sent"}
        try:
            if point:
                tx, ty = abs_point(int(a["x"]), int(a["y"]), int(a["w"]), int(a["h"]))
                kvmd.post("/hid/events/send_mouse_move?to_x=%d&to_y=%d" % (tx, ty))
        except (KeyError, ValueError, TypeError) as e:
            return {"ok": False, "code": "input-invalid", "result": "args: %s" % e}
        if op == "scroll":
            if expired and expired():
                return {"ok": False, "code": "action-unavailable", "result": "request expired before scrolling"}
            dx, dy = int(a.get("dx", 0)), int(a.get("dy", 0))
            kvmd.post("/hid/events/send_mouse_wheel?delta_x=%d&delta_y=%d" % (dx, dy))
            return {"ok": True, "result": "scrolled %d,%d" % (dx, dy)}
        button = a.get("button") if a.get("button") in ("left", "right", "middle") else "left"
        for _ in range(max(1, min(3, int(a.get("count") or (2 if a.get("double") else 1))))):
            if expired and expired():
                return {"ok": False, "code": "action-unavailable", "result": "request expired before the next click"}
            kvmd.post("/hid/events/send_mouse_button?button=%s&state=true" % button)
            kvmd.post("/hid/events/send_mouse_button?button=%s&state=false" % button)
        return {"ok": True, "result": "clicked %s at %d,%d" % (button, int(a["x"]), int(a["y"]))}
    if op == "type":
        kvmd.post("/hid/print?limit=0&slow=1", body=text.encode("utf-8"), timeout=120)
        return {"ok": True, "result": "typed %d characters" % len(text)}
    if op == "key":
        if len(names) == 1:
            kvmd.post("/hid/events/send_key?key=%s" % names[0])
        else:
            kvmd.post("/hid/events/send_shortcut?keys=%s" % ",".join(names))
        return {"ok": True, "result": "pressed %s" % "+".join(names)}
    if op in ("unlock", "want_desktop", "power_cycle", "power_on") and setup_mode(now):
        return {"ok": False, "code": "action-unavailable", "result": "setup mode is on for %s: the KVM's lessons, password and plug are the usual Mac's, so it unlocks and powers nothing until setup mode is off" % setup_mode(now)["mac"]}
    if op == "unlock":
        # Over SSH, you: any lesson you taught, the list of users included. Through the outbox, an agent: the FileVault
        # screen taught at a boot, and the lock screen only while unlock_lock_screen allows it.
        test = a.get("attended_test") is True
        if test and via != "ssh":
            return {"ok": False, "code": "action-unavailable", "result": "attended tests are an operator's, over SSH only"}
        res = unlock_steps(cfg, kvmd, st, now, "asked for in the app" if via == "page" else "asked for", ("attended-test" if test else "request") if via in ("ssh", "page") else "outbox", log, expired=expired)
        # Done means it typed. "Already at the desktop" is one look, and a Mac on its way in can pass for a desktop
        # (2026-12-21: it read as done while a person was still logging in).
        ok = "desktop is back" in res or (res.startswith("typed") and "no desktop" not in res)
        if res.startswith("refused: no password prompt"):
            path = keep_screen("refused", now)
            res += "; the screen was saved on the KVM: %s" % path if path else ""
        return {"ok": ok, "code": None if ok else "action-unavailable" if res.startswith("already") else "action-failed", "result": res}
    if op == "want_desktop":
        # The agent-facing "unlock so I can drive the UI": one try now, and a request that stands for some minutes if that
        # didn't open it. Only where the config allows lock screens at all.
        if lock_policy(cfg) is False:
            return {"ok": False, "code": "action-unavailable", "result": "unlock_lock_screen is off in this sitter's config, so it unlocks a lock screen only when you ask over SSH (housesitter unlock <mac>); set \"unlock_lock_screen\": \"on_request\" to let agents ask"}
        w = want_desktop(a.get("minutes", 10), "%s:%s" % (via, a.get("by", "agent")), now, deadline)
        res = unlock_steps(cfg, kvmd, st, now, "an agent wants the desktop", "want-desktop", log, expired=expired)
        ok = "desktop is back" in res or res.startswith("already")
        if ok:
            desktop_given(now)
        return {"ok": ok, "code": None if ok else "action-failed", "result": dict(w, unlock=res)}
    if a.get("attended") is True and via != "ssh":
        return {"ok": False, "code": "action-unavailable", "result": "attended is an operator's override, over SSH only (housesitter power-cycle <mac> --attended from your own machine), never through the outbox"}
    if not power and (cfg.get("power") or {}).get("kind") != "fingerbot":
        return {"ok": False, "code": "action-unavailable", "result": "no smart plug configured on this sitter"}
    res = power_action(op, cfg, kvmd, power, st, now, "page" if via == "page" else "request", attended=a.get("attended") is True, log=log, expired=expired)
    ok = not res.startswith(("refused", "failed"))
    return {"ok": ok, "code": None if ok else "action-failed", "result": res}


PAGE_OPS = ("unlock", "power_cycle", "power_on")


def from_page(cmd, cfg, kvmd, power, log, now, st):
    """What a person started from the app (page.py has checked who). The sitter's own checks and budgets hold here as
    everywhere; no override is taken."""
    op, args = cmd.get("op"), cmd.get("args") or {}
    if op not in PAGE_OPS or any(str(k).startswith("attended") for k in args):
        return {"ok": False, "code": "action-unavailable", "result": "not something the app can ask for"}
    return handle({"op": op, "args": args}, cfg, kvmd, power, log, now, st, via="page")


def poll_inbox(cfg, gh, kvmd, power, log, now=None):
    """Check the inbox gist once (ETag: an unchanged inbox costs nothing). Runs any new command and replies."""
    o = cfg.get("outbox") or {}
    name = cfg.get("name", "mac")
    st = load("state.json", {"mem": None, "ledger": []})
    code, etag, g = gh.get(o["inbox"], st.get("inbox_etag"))
    if code == 304 or not g:
        return None
    st["inbox_etag"] = etag
    f = (g.get("files") or {}).get("%s.cmd.json" % name)
    try:
        cmd = json.loads(f["content"]) if f else None
    except (ValueError, KeyError, TypeError):
        cmd = None
    seen = st.get("seen_ids") or []
    if not isinstance(cmd, dict) or not isinstance(cmd.get("id"), str) or not cmd["id"] or cmd["id"] in seen or cmd.get("v") != 1:
        save_state(st, ("inbox_etag",))
        return None
    st["seen_ids"] = (seen + [cmd["id"]])[-100:]
    save_state(st, ("inbox_etag", "seen_ids"))  # marked seen before acting: a crash never runs the same request twice
    at, ttl = cmd.get("at"), cmd.get("ttl_ms", OUTBOX_TTL_MS)
    if type(at) is not int or type(ttl) is not int or at <= 0 or ttl <= 0:
        return None
    # Sample after both the network read and the durable claim. Old senders get the same ceiling.
    def clock():
        return now if now is not None else int(time.time() * 1000)

    deadline = at + min(ttl, OUTBOX_TTL_MS)
    started = clock()
    if not at <= started < deadline:
        return None
    t0 = time.time()
    try:
        rep = handle(cmd, cfg, kvmd, power, log, started, st, via="outbox", deadline=deadline, expired=lambda: not at <= clock() < deadline)
    except Exception as e:  # noqa: BLE001
        rep = {"ok": False, "code": "action-failed", "result": "failed: %s" % str(e)[:200]}
    if cmd.get("op") in ("unlock", "want_desktop", "power_cycle", "power_on"):
        save_state(st, ("desktop_at",))
    files = rep.pop("_files", {})
    reply = dict(v=1, re=cmd["id"], op=cmd.get("op"), at=started, ms=int((time.time() - t0) * 1000), **rep)
    files["%s.reply.json" % name] = json.dumps(reply)
    gh.put(o["gist"], files)
    log("request %s %s -> %s" % (cmd["id"][:8], cmd.get("op"), "ok" if rep.get("ok") else rep.get("code")))
    return reply


# ---------- one look ----------

def clock_ticking(mem, clock, key="clock_seen"):
    """The menu-bar clock, read once a minute: frozen only if the last three reads are the same text."""
    if not clock:
        return None
    seen = (mem.get(key) or [])[-2:] + [clock]
    mem[key] = seen
    if len(seen) < 3:
        return True if len(set(seen)) > 1 else None
    return len(set(seen)) > 1


def observe(cfg, kvmd, power, mem, now, st=None, log=lambda m: None):
    obs = {"answers": tcp_answers(cfg.get("health")), "beat_min": None, "presence": None}
    try:
        src = (kvmd.json("/streamer").get("streamer") or {}).get("source") or {}
        obs["video"] = bool(src.get("online")) if "online" in src else None
    except Exception as e:  # noqa: BLE001
        obs["video"], obs["kvmd_error"] = None, str(e)[:120]
    mode = hdmi_mode()
    if mode:
        obs["hdmi"] = "%dx%d" % mode
    if mode is not None or os.path.exists("/proc/gl-hw-info/hdmipatch"):
        # GLKVM's streamer says nothing while nobody is watching, and "online" for minutes after the Mac has shut down
        # (2026-12-24: that read as a hung Mac). Its HDMI receiver knows. The look below warms the stream itself.
        obs["video"] = mode is not None
    if obs.get("video"):
        try:
            obs["screen"] = classify_screen(ocr_text(kvmd), cfg.get("user_names") or ())
            box = cfg.get("clock_box", [1500, 0, 1920, 32])
            obs["clock_ticking"] = clock_ticking(mem, re.sub(r"\s+", " ", str(ocr_text(kvmd, box))).strip())
            try:
                obs["glimpse"] = glimpse_of_jpeg(snapshot_jpeg(kvmd))
            except Exception:  # noqa: BLE001
                pass
        except Exception as e:  # noqa: BLE001
            obs["ocr_error"] = str(e)[:120]
            try:
                raw = frame_or_revive(cfg, kvmd, st if st is not None else {}, now, log)
            except Exception as e2:  # noqa: BLE001
                raw, obs["frame_error"] = None, str(e2)[:120]
            obs.update(eyes_without_ocr(cfg, mem, raw, load("state.json", {}).get("boot")))
            if obs.get("eyes") == "frame":
                # #26: the frame route saw the screen, so the OCR route's failure is only a note, not a fault.
                obs["ocr_note"] = obs.pop("ocr_error")
    elif obs.get("video") is False:
        obs["screen"] = "blank"
    if obs.get("screen") == "desktop":
        obs["desktop"] = True
    obs["arp"] = arp_alive(cfg.get("mac_ips") or [], [m.lower() for m in cfg.get("mac_macs") or []])
    if power:
        try:
            p = getattr(power, "glance", power.status)()
            obs["plug_on"], obs["watts"] = p["on"], p["watts"]
        except Exception as e:  # noqa: BLE001
            obs["plug_error"] = str(e)[:120]
    if cfg.get("awaiting_mac") and not mem.get("mac_seen"):
        # Adopted before its Mac was there. Its USB, its screen or its network ends the wait for good; HDMI alone doesn't,
        # since it can read as online with no Mac on it.
        seen = obs["answers"] is True or obs["arp"] is True or obs.get("screen") in ("desktop", "filevault", "login")
        if not seen:
            try:
                hid = kvmd.json("/hid")
                seen = bool((hid.get("keyboard") or hid).get("online"))
            except Exception as e:  # noqa: BLE001
                obs["hid_error"] = str(e)[:120]
        mem["mac_seen"] = seen
        if not seen:
            obs["awaited"] = True
    return obs


def perform(act, cfg, kvmd, power, mem, obs, log, st=None, now=None, expired=None):
    k = act["kind"]
    st = st if st is not None else {"ledger": []}
    now = now if now is not None else int(time.time() * 1000)
    if k == "unlock":
        return type_at_field(cfg, kvmd, st, now, act.get("why", ""), "rules", log, expired=expired)
    if k in ("power_cycle", "power_on", "press_power"):
        return power_action(k, cfg, kvmd, power, st, now, "rules", log=log, expired=expired)
    if cfg.get("dry_run"):
        return "dry-run: would %s" % k
    if k == "notify":
        return perform_notify(cfg, act, mem, obs)
    return "nothing to do for %s here" % k


ALERT_TEST_EVERY_H = 24


def alert_test(cfg, kvmd, power, log, now=None, opener=None, again=False):
    """One real "I'm stuck" message, end to end: the rules (tick and decide) are given a Mac that has sat at FileVault
    past filevault_wait_min with nothing able to unlock it, the notify action they choose is performed by the same
    code as a real one, and the message goes out through the configured channel marked TEST in its first words. The
    sitter's real memory and incident are untouched; the message is ledgered as a notify (test: true), so it counts
    like one. Operator-only, over SSH, at most once a day unless --again."""
    now = now if now is not None else int(time.time() * 1000)
    if not (cfg.get("notify") or {}).get("url"):
        return {"ok": False, "result": "no notify target configured (housesitter adopt --notify ntfy|<url>)"}
    st = load("state.json", {"mem": None, "ledger": []})
    last = [e for e in st.get("ledger") or [] if e.get("kind") == "notify" and e.get("test") and e.get("by") != "watcher"]
    if last and not again and now - last[-1]["at"] < ALERT_TEST_EVERY_H * 3600000:
        return {"ok": False, "result": "an alert test was sent %d min ago; one a day (--again to send another)" % ((now - last[-1]["at"]) // 60000)}
    rules = dict(DEFAULTS, **cfg.get("rules", {}))
    since = now - (rules["filevault_wait_min"] + 1) * 60000
    mem = {"raw": "filevault", "raw_since": since, "state": "filevault", "since": since, "incident": {"started": since, "notified_at": None, "failed": {}}}
    obs = {"video": True, "screen": "filevault", "eyes": "frame", "arp": True}
    caps = {"unlock": False, "plug": False, "fingerbot": False, "notify": True}
    mem2, actions = tick(mem, [], obs, now, caps, rules)
    act = next((a for a in actions if a["kind"] == "notify"), None)
    if not act:
        return {"ok": False, "result": "the rules chose no message for a Mac waiting to be unlocked (%s): a bug" % [a["kind"] for a in actions]}
    tcfg = dict(cfg, notify=dict(cfg["notify"], test=True))
    sent = {}

    def capture(req, timeout=10):
        sent["title"] = req.get_header("Title")
        sent["title"] = sent["title"].decode("utf-8") if isinstance(sent["title"], bytes) else sent["title"]
        sent["body"] = req.data.decode("utf-8")
        return (opener or urllib.request.urlopen)(req, timeout=timeout)

    try:
        res = perform_notify(tcfg, act, mem2, obs, opener=capture)
    except Exception as e:  # noqa: BLE001
        res = "failed: %s" % str(e)[:160]
    entry = {"at": now, "kind": "notify", "test": True, "state": "filevault", "result": res, "why": act["why"]}
    st.setdefault("ledger", []).append(entry)
    save_state(st)
    log("alert-test: %s (%s)" % (res, act["why"]))
    return {"ok": res.startswith("posted"), "result": res, "why": act["why"], "sent": sent}


SCREEN_WORDS = {"filevault": "FileVault", "desktop": "a desktop", "lock": "a lock screen", "login": "a login window", "blank": "black", "black": "black", "unknown": "nothing it knows"}


def plain_signs(obs):
    """What the sitter saw, in words a person reads at 3 a.m. (the same words in src/watchdog.mjs)."""
    out = []
    for k, v in sorted(obs.items()):
        if v is None or k.endswith("_error") or k in ("eyes", "ocr_note"):
            continue
        if k == "video":
            out.append("picture on HDMI" if v else "no picture on HDMI")
        elif k == "screen":
            out.append("the screen shows %s" % SCREEN_WORDS.get(v, v))
        elif k == "arp":
            out.append("on the network" if v else "gone from the network")
        elif k == "answers":
            out.append("answers its health check" if v else "doesn't answer its health check")
        elif k == "clock_ticking":
            out.append("its clock is moving" if v else "its clock has stopped")
        elif k == "lock_clock_ticking":
            out.append("its lock-screen clock is moving" if v else "its lock-screen clock has stopped")
        elif k == "clock":
            out.append("its clock reads %s" % v.get("text") if isinstance(v, dict) else "clock=%s" % v)
        elif k == "heartbeat_age_min":
            out.append("its heartbeat is %s min old" % v)
        elif k == "beat_min":
            out.append("last heartbeat %s min ago" % v)
        elif k == "presence":
            out.append("someone is logged in" if v else "nobody is logged in")
        elif k == "booting":
            out.append("it restarted and has not reached a desktop" if v else "it is not starting up")
        else:
            out.append("%s=%s" % (k, v))
    return "; ".join(out) or "none"


def perform_notify(cfg, act, mem, obs, opener=urllib.request.urlopen):
    """The rules' notify action, as perform() sends it: a stuck message, or the one that says the Mac is back."""
    name = cfg.get("name", "your Mac")
    if act.get("watch") == "quiet":
        return notify(cfg, "%s stopped checking in" % name, "%s: %s Check the Mac and its connection to the KVM: housesitter doctor %s" % (name, act["why"], name), opener=opener)
    if act.get("watch") == "back":
        return notify(cfg, "%s is checking in again" % name, "%s: %s" % (name, act["why"]), needs=False, opener=opener)
    if act.get("recovered"):
        return notify(cfg, "%s is back" % name, "%s is healthy again (seen by its housesitter)." % name, needs=False, opener=opener)
    signs = plain_signs(obs)
    setup = setup_mode()
    if setup:
        return notify(cfg, "%s's KVM is setting up %s" % (name, setup["mac"]), "Setup mode is on until %s, so the sitter acts on nothing by itself.\nIt sees: %s.\nSigns: %s." % (time.strftime("%H:%M", time.localtime(setup["until"] / 1000)), act["why"].replace("<mac>", name), signs), needs=False, opener=opener)
    stuck = {"filevault": "is waiting to be unlocked", "hung": "is frozen", "off": "is off", "down": "is not answering", "unknown": "is out of sight"}.get(mem["state"], "needs you (%s)" % mem["state"])
    return notify(cfg, "%s %s" % (name, stuck), "Seen by the housesitter on its KVM.\nStuck because: %s.\nSigns: %s." % (act["why"].replace("<mac>", name), signs), opener=opener)


def load(name, default):
    try:
        with open(os.path.join(HOME, name)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(name, value):
    p = os.path.join(HOME, name)
    with open(p + ".new", "w") as f:
        f.write(json.dumps(value))  # the same bytes as json.dump, which takes several times as long
    os.replace(p + ".new", p)


def feeds(power, st):
    """Whether the Mac draws its power through the plug: seen while the Mac was up (once() notes it), never assumed. A plug
    set up before the cord moves reads 0 W, and that says nothing about the Mac."""
    return bool(power) and (not isinstance(power, ShellyBle) or st.get("plug_feeds") == power.mac)


def proven(power, st):
    """When `housesitter plug <mac> prove` passed on this very plug, or None: a new one has to pass by itself."""
    p = st.get("plug_proven") or {}
    return p.get("at") if p.get("plug") == getattr(power, "mac", None) else None


def caps_of(cfg, power, st=None):
    fingerbot = (cfg.get("power") or {}).get("kind") == "fingerbot"
    # Typing is disarmed until the password gate says otherwise: unverified (the default) never types.
    armed = gate_refusal(password_gate()) is None
    return {"unlock": cfg.get("unlock") is not False and has_secret("mac") and armed, "plug": feeds(power, st or {}), "fingerbot": fingerbot, "notify": bool((cfg.get("notify") or {}).get("url")),
            "ask": not proven(power, st or {})}  # until `housesitter plug <mac> prove` has passed, a person starts every cut


def after_boot(cfg, obs, boot, now=None):
    """May the sitter type by itself here? Only at a prompt that follows a boot: the boot watch saw the Mac enumerate the
    KVM's keyboard again and no desktop since, or OCR read the FileVault screen itself. A plain lock screen is the
    owner's lock, and the sitter can't tell it from a dead session, so it stays locked (and you hear about it) unless an
    operator asks (housesitter unlock <mac>) or the config's "unlock_lock_screen" allows it now (true, or "on_request" while
    an agent's want-desktop request stands). Learned live, 2026-11-08."""
    # Without OCR, "filevault" is a matched picture; the boot watch alone decides when that follows a boot.
    ocr_filevault = obs.get("screen") == "filevault" and obs.get("eyes") != "frame"
    return boot_recent(boot, now) or ocr_filevault or lock_allowed(cfg, now)


def note_lock_read(st, obs, now, log):
    """The first lock-screen or FileVault clock the NPU reads while the Mac is away from its desktop goes in the log,
    beside the KVM's own time (UTC; the Mac shows its local time), so a live read can be checked later."""
    c = obs.get("clock") or {}
    if c.get("where") == "lock":
        if not st.get("lock_read_at"):
            log("lock-screen clock: the NPU read %s in %s ms at the %s screen; the KVM's clock said %s UTC" % (
                c.get("text"), c.get("ms"), obs.get("screen"), time.strftime("%H:%M:%S", time.gmtime(now / 1000))))
            st["lock_read_at"] = now
    elif obs.get("screen") == "desktop":
        st["lock_read_at"] = None


CLOCK_SET = 1767225600000  # 2026-01-01. The KVM boots at 1970 and keeps that time until its clock syncs.


def keep_clock(now, run=subprocess.run, init="/etc/init.d/S49ntp"):
    """A KVM has no clock of its own, and its time sync starts before the network, then asks again only minutes later.
    Until it is set, every past try counts as recent and TLS fails, so the sync starts again at each look."""
    if now < CLOCK_SET and os.access(init, os.X_OK):
        try:
            run([init, "restart"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        except (OSError, subprocess.SubprocessError):
            pass


def restamp(mem, now):
    """Restart at `now` the times written before the clock synced, so no wait counts as long over (or 57 years)."""
    for d, k in ((mem, "since"), (mem, "raw_since"), (mem.get("incident") or {}, "started")):
        if 0 <= (d.get(k) or CLOCK_SET) < CLOCK_SET <= now:
            d[k] = now
    return mem


def watch_time(st, mem, now):
    at = (st.get("watcher") or {}).get("at")
    if at is not None and at < CLOCK_SET <= now:
        # A check-in can land over SSH while the KVM clock still says 1970.
        with _Locked():
            disk = load("state.json", {})
            if (disk.get("watcher") or {}).get("at") == at:
                if watch_told(disk, at):
                    # Move both ends of the comparison: a clock correction is not a new check-in.
                    disk["mem"] = disk.get("mem") or {}
                    disk["mem"]["watch_quiet_since"] = mem["watch_quiet_since"] = now
                disk["watcher"]["at"] = now
                save("state.json", disk)
            st["watcher"] = disk.get("watcher")
            at = (st["watcher"] or {}).get("at")
    return at


def agent_status(now):
    root = os.environ.get("HOUSESITTER_STATE_DIR", "/userdata/ouro/housesitter")
    watch = load(os.path.join(root, "watch-state.json"), None)
    processes = load(os.path.join(root, "agent-processes.json"), None)
    if watch is None and processes is None:
        return None  # the agent is optional
    sample = watch.get("agent") if isinstance(watch, dict) else None
    sample = sample if isinstance(sample, dict) else {}
    agent = {k: sample.get(k) if type(sample.get(k)) is int else None
             for k in ("checked_at", "pending", "oldest_at", "last_wake_at", "last_turn_at", "last_reply_created_at", "last_reply_at")}
    agent.update(at=now, state=reply_state(agent, now))
    if isinstance(processes, dict) and type(processes.get("at")) is int and 0 <= now - processes["at"] <= 75 * 60000:
        agent["processes_at"] = processes["at"]
        for key in ("daemon", "watcher"):
            agent[key] = processes.get(key) if isinstance(processes.get(key), bool) else None
    agent["stops_idle"] = stops_idle()
    return agent


def stops_idle(script="/etc/init.d/S99ouro"):
    """Whether the agent's idle worker leaves memory. One that stays held the last 90 MB an Ouro update waits for (2026-12-23)."""
    try:
        with open(script) as f:
            return bool(re.search(r"^WORKER_IDLE_MINUTES='?[1-9]", f.read(), re.M))
    except OSError:
        return None


def drill_running(now):
    """Whether work somebody planned on the agent is going on: drill.json beside its records, which its peer link reads
    by the same rule (plugins/housesitter/peer.py, drill_label). Without an end that can be read there is none."""
    d = load(os.path.join(os.environ.get("HOUSESITTER_STATE_DIR", "/userdata/ouro/housesitter"), "drill.json"), None)
    if not isinstance(d, dict) or not d.get("label"):
        return False
    try:
        until = datetime.datetime.fromisoformat(str(d.get("until")).replace("Z", "+00:00"))
        return (until if until.tzinfo else until.replace(tzinfo=datetime.timezone.utc)).timestamp() * 1000 > now
    except (ValueError, OverflowError):
        return False


def report_replies(cfg, st, agent, now, log):
    if not agent or cfg.get("dry_run") or not (cfg.get("notify") or {}).get("url"):
        return
    stalled = agent["state"] == "stalled"
    if agent["state"] in ("unknown", "stale") or stalled == bool(st.get("agent_stalled")):
        return
    if stalled and drill_running(now):
        return  # only held: the first look after the drill tells you, if the message still waits then
    name = cfg.get("name", "mac")
    if stalled:
        subject = "%s's KVM agent has not replied" % name
        body = "Unanswered messages: %d. The oldest has waited at least 10 minutes. Check the agent log and housesitter status %s." % (agent["pending"], name)
    else:
        subject = "%s's KVM agent is replying again" % name
        body = "No reply has been waiting for 10 minutes. Check housesitter status %s." % name
    try:
        result = notify(cfg, subject, body, needs=stalled, now=now, ledger=st.get("ledger"))
    except Exception as e:  # noqa: BLE001
        log("KVM agent notice failed: %s" % str(e)[:160])
        return
    if result.startswith("posted"):
        st["agent_stalled"] = stalled
        # The Mac and the agent can both need a notice on the same tick.
        st.setdefault("ledger", []).append({"id": "agent-replies-%d" % now, "at": now, "kind": "notify", "by": "agent-replies", "result": result})
        save_state(st, ("agent_stalled",))


def once(cfg, kvmd, power, log, now=None, gh=None, resident=False, expired=None):
    fixed_now = now
    now = now if now is not None else int(time.time() * 1000)
    st = load("state.json", {"mem": None, "ledger": []})
    if resident and not cfg.get("dry_run"):
        keep_clock(now)
        st["tailscaled"] = keep_tailscaled(st.get("tailscaled"), now, log)
        if st["tailscaled"] is not None:
            st["tailscaled"]["checked_at"] = now
    mem, ledger = restamp(st.get("mem") or {}, now), st.get("ledger") or []
    obs = observe(cfg, kvmd, power, mem, now, st, log)
    if expired and expired():
        raise TimeoutError("request expired while taking a look")
    seen = {"glimpse": obs.pop("glimpse", None), "prompt": obs.pop("prompt", None)}
    if second_out():
        seen["glimpse"] = None  # it may be the other person's desktop
    if obs.pop("desktop", False):
        st["desktop_at"] = now
    settle_trial(now, obs.get("screen") == "desktop", log)
    note_lock_read(st, obs, now, log)
    if obs.get("watts") is not None and (obs.get("answers") is True or obs.get("clock_ticking") is True):
        st["plug_feeds"] = getattr(power, "mac", None) if obs["watts"] >= dict(DEFAULTS, **cfg.get("rules", {}))["idle_watts"] else None
    caps = caps_of(cfg, power, st)
    setup = setup_mode(now, log)
    if setup:
        caps.update(unlock=False, plug=False, fingerbot=False)  # it acts on nothing by itself; it can still tell you
    # Without OCR the boot watch types, not the rules: after a boot, at the FileVault screen it was taught.
    watch_types = caps["unlock"] and (no_ocr() or obs.get("eyes") == "frame") and cfg.get("boot_watch", True) is not False and lesson_counts()["boot"] > 0
    if not after_boot(cfg, obs, st.get("boot"), now):
        caps["unlock"] = False
    if no_ocr() or obs.get("eyes") == "frame":
        caps["unlock"] = False  # without OCR, only the boot watch types, and only at a field it can match
    boot = st.get("boot") or {}
    pr = seen.get("prompt") or {}
    if (not setup and lock_allowed(cfg, fixed_now) and obs.get("eyes") == "frame" and not boot_recent(boot, now)
            and ((pr.get("visible") and pr.get("kind") == "lock") or ((pr.get("grid") or pr.get("hidden")) and not pr.get("visible")))):
        # unlock_lock_screen allows it right now (true, or an agent's want-desktop request stands): from the lock
        # screen or the list of users to the desktop, through every gate.
        try:
            res = unlock_steps(cfg, kvmd, st, now, "the lock screen, and %s" % ("an agent wants the desktop" if desktop_wanted(now) else "unlock_lock_screen is on"), "lock-watch", log, **({"expired": expired} if expired else {}))
        except Exception as e:  # noqa: BLE001  (a frame or a click failed: the rules below still run)
            res = "failed: %s" % str(e)[:160]
        log("lock-watch: %s" % res)
        obs["lock_watch"] = res[:200]
        if "desktop is back" in res or res.startswith("already"):
            obs["screen"] = "desktop"
    if obs.get("screen") == "desktop":
        desktop_given(now)
    clock_seen = mem.get("clock_seen")
    open_incident = mem.get("incident")
    inc = (mem or {}).get("incident")
    if inc and inc.get("notified_at") is None and boot.get("told_at") and boot["told_at"] >= inc.get("started", now) - BOOT["armed_min"] * 60000:
        inc["notified_at"] = boot["told_at"]  # the boot watch already told you about this one
    # A typed secret or an agent's message is an agent's act, not the rules': it neither settles nor is judged as a fix.
    # Nor is a restart of the KVM's own stream: seen as the last act, it would hide a power cycle that didn't help.
    rules_ledger = [e for e in ledger if e.get("kind") not in ("type_secret", "ping", "revive", "second_login", SWITCH_BACK)]
    signs = {k: v for k, v in obs.items() if not k.endswith("_error") and (k not in ("watts", "plug_on") or feeds(power, st))}
    if not setup and not cfg.get("dry_run"):
        signs["watcher_at"] = watch_time(st, mem, now)
        if signs["watcher_at"] is not None and boot.get("told_at") and boot["told_at"] >= signs["watcher_at"]:
            mem["watch_quiet_since"] = signs["watcher_at"]
    previous_gap = mem.get("watch_quiet_since")
    mem, actions = tick(mem or None, rules_ledger, signs, now, caps, dict(DEFAULTS, **cfg.get("rules", {})))
    if clock_seen is not None:
        mem["clock_seen"] = clock_seen[-4:]
    done = []
    for a in actions:
        if a["kind"] == "wait":
            continue
        if a.get("watch") == "quiet" and (mem.get("incident") or {}).get("notified_at") == now:
            continue  # a refused action already sent the more specific notice on this look
        if a["kind"] == "notify" and mem["state"] == "filevault" and not caps["unlock"] and boot.get("restart_at") and 0 <= now - boot["restart_at"] < QUIET_MIN * 60000:
            continue  # it restarted again within QUIET_MIN: the boot watch tells, once, if it isn't back by then
        if expired and expired():
            raise TimeoutError("request expired before acting on the look")
        try:
            res = perform(a, cfg, kvmd, power, mem, obs, log, st, now, expired=expired)
        except Exception as e:  # noqa: BLE001
            res = "failed: %s" % str(e)[:160]
        guarded = a["kind"] in ("unlock", "power_cycle", "power_on", "press_power")
        if a["kind"] == "notify" and not res.startswith("posted "):
            # Keep failures in this look's result. Minute retries must not evict power and typing history.
            if a.get("watch"):
                mem["watch_quiet_since"] = previous_gap
        elif not guarded:
            st.setdefault("ledger", []).append({"at": now, "kind": a["kind"], "state": mem["state"], "result": res})
            if a["kind"] == "notify" and not a.get("watch") and mem.get("incident"):
                mem["incident"]["notified_at"] = now
        elif res.startswith(("refused", "dry-run")):
            # Not done, so it counts against no budget; noted so the rules settle, and you hear why once.
            st.setdefault("ledger", []).append({"at": now, "kind": a["kind"] + "_refused", "state": mem["state"], "result": res})
            inc = mem.get("incident")
            remind = dict(DEFAULTS, **cfg.get("rules", {}))["remind_hours"] * 3600000
            if res.startswith("refused") and inc and caps.get("notify") and not (expired and expired()) and (inc.get("notified_at") is None or now - inc["notified_at"] >= remind):
                try:
                    n = perform({"kind": "notify", "why": "it won't %s: %s" % (a["kind"].replace("_", " "), res[len("refused: "):])}, cfg, kvmd, power, mem, obs, log, st, now)
                except Exception as e:  # noqa: BLE001
                    n = "failed: %s" % str(e)[:160]
                if n.startswith("posted "):
                    st["ledger"].append({"at": now, "kind": "notify", "state": mem["state"], "result": n})
                    inc["notified_at"] = now
                else:
                    log("refusal notice: %s" % n)
        done.append({"kind": a["kind"], "why": a["why"], "result": res})
        log("%s %s -> %s: %s" % (mem["state"], a["kind"], a["why"], res))
    if open_incident and not mem.get("incident"):
        # Over: keep a short record, so `housesitter doctor` can say what the last bad stretch was and how it ended.
        acts = [e.get("kind") for e in st.get("ledger") or [] if e.get("at", 0) >= open_incident.get("started", now) and e.get("kind") not in ("notify", "ping")]
        st["last_incident"] = {"started": open_incident.get("started"), "ended": now, "actions": acts[-6:],
                               "told_you": open_incident.get("notified_at") is not None}
    bs = boot_status()
    checked = fixed_now if fixed_now is not None else int(time.time() * 1000)
    check_kernel = resident and not cfg.get("dry_run")
    if check_kernel:
        st["oom"] = check_oom(st.get("oom"), checked)
    agent = agent_status(checked)
    if resident:
        report_replies(cfg, st, agent, checked, log)
    status = {"v": 1, "sitter": VERSION, "sitter_sha256": SITTER_SHA256, "at": now, "name": cfg.get("name"), "state": mem["state"], "since": mem.get("since"), "obs": obs,
              "actions": done, "can": dict(caps, unlock=caps["unlock"] or watch_types), "incident": mem.get("incident"), "password": password_gate().get("trust"), "secrets": secrets_held(),
              "interval_sec": cfg.get("interval_sec", 60), "budgets": budgets(st, now, dict(DEFAULTS, **cfg.get("rules", {})), dict(BOOT, **cfg.get("boot", {}))),
              "recent": [{k: e.get(k) for k in ("at", "kind", "result", "test") if k != "test" or e.get("test")} for e in (st.get("ledger") or [])[-5:]], "last_incident": st.get("last_incident"),
              "watcher": st.get("watcher"), "emails_today": emails_today(st.get("ledger"), now),
              "lock_policy": lock_policy(cfg), "restart_login": bool(caps["unlock"] and (lesson_counts()["lock"] or lesson_counts()["grid"]) and (st.get("watcher") or lesson_counts()["boot"])), "ingress": {k: v for k, v in (load("ingress.json", {}) or {}).items() if k != "next"} or None, "desktop_wanted": desktop_wanted(checked), "lessons": lesson_counts(), "streamer_forever": streamer_forever_set() and not os.path.exists(os.path.join(HOME, "streamer-restart.pending")), "setup": setup,
              "streamer_restarts_hour": note_streamer(st, now, ustreamer_pids()),
              "probes": {"health": bool((cfg.get("health") or {}).get("port") or (cfg.get("health") or {}).get("url")), "watched_by": bool((cfg.get("watched_by") or {}).get("url")) or bool((cfg.get("heartbeat") or {}).get("url"))},
              **({"second_login": second_status(cfg, st, checked)} if cfg.get("second_login") or second_out() else {}),
              **({"boot": bs} if bs is not None else {}),
              **({"tailscaled": st["tailscaled"]} if st.get("tailscaled") else {}),
              **({"agent": agent} if agent is not None else {}),
              **{k: v for k, v in seen.items() if v}}
    add_oom_status(status, st.get("oom"), checked, fresh=check_kernel)
    o = cfg.get("outbox") or {}
    if gh and o.get("gist"):
        status["tailnet"] = tailnet_self()
        status["outbox_token"] = gh.seen
    st["mem"] = mem
    if gh and o.get("gist") and should_publish(st, status, now, o.get("beat_min", 10)):
        try:
            gh.put(o["gist"], {"%s.sitter.json" % cfg.get("name", "mac"): json.dumps(status, indent=1)})
            st["published"] = {"at": now, "state": status["state"], "replies": (agent or {}).get("state"),
                               "tailscaled": st.get("tailscaled"), "oom": oom_event(status)}
        except Exception as e:  # noqa: BLE001
            log("outbox publish failed: %s" % str(e)[:160])
    save_state(st, ("mem", "plug_feeds", "desktop_at", "published", "last_incident", "lock_read_at", "ustreamer") + (("tailscaled", "oom") if resident else ()))
    save("status.json", status)
    heartbeat(cfg, status)
    return status


def keep_page(proc, kvmd=None, folder=os.path.dirname(os.path.abspath(__file__)), popen=subprocess.Popen):
    """Keep the app's server (page.py) running beside the sitter, a process of its own so that a fault in it stays there.
    Its stdin is how to reach kvmd, for the owner's own mouse and keyboard: never in the process list or on disk.
    page.log holds what its last start said; until this KVM is on the tailnet, it ends and is tried again next look."""
    path = os.path.join(folder, "page.py")
    if (proc and proc.poll() is None) or not os.path.exists(path):
        return proc
    with open(os.path.join(HOME, "page.log"), "w") as out:
        proc = popen([sys.executable, path], stdin=subprocess.PIPE, stdout=out, stderr=out)
    with proc.stdin as f:
        f.write(json.dumps([kvmd.sock, kvmd.user, kvmd.passwd] if kvmd else None).encode("utf-8"))
    return proc


def heartbeat(cfg, status, opener=urllib.request.urlopen):
    """Ping a dead man's switch (healthchecks.io, Uptime Kuma, cronitor…) every look, so that if this KVM, its power or
    its network dies, something else notices and tells you. Healthy pings the URL; anything else pings URL/fail."""
    url = (cfg.get("watched_by") or cfg.get("heartbeat") or {}).get("url")  # "heartbeat" is the 0.2 name
    if not url:
        return None
    u = url if status["state"] in ("healthy", "degraded", "awaited") else url.rstrip("/") + "/fail"
    try:
        with opener(urllib.request.Request(u, data=status["state"].encode("utf-8"), method="POST"), timeout=8) as r:
            return r.status
    except Exception:  # noqa: BLE001
        return None


def forget():
    """Wipe the sitter's secrets and memory from this KVM (the files, not just their contents)."""
    gone = []
    for p in [os.path.join(HOME, n + ".cred") for n in secret_names()] + [os.path.join(HOME, n) for n in ("state.json", "status.json", "second.json", "second_login.json")]:
        if os.path.exists(p):
            with open(p, "w") as f:
                f.write("")
            os.remove(p)
            gone.append(os.path.basename(p))
    return {"forgot": gone}


def make_logger():
    logf = os.path.join(HOME, "sitter.log")

    def log(msg):
        line = "%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), msg)
        try:
            if os.path.exists(logf) and os.path.getsize(logf) > 512 * 1024:
                os.replace(logf, logf + ".1")
            with open(logf, "a") as f:
                f.write(line)
        except OSError:
            pass
    return log


def watch_only(command):
    """The SSH forced command for a Mac's watch key (`command="python3 …/sitter.py watch-only"` in authorized_keys):
    that key may ask `do watch_check '<json>'` or `do status`, and nothing else, so watching the KVM never means root on it."""
    import shlex
    try:
        words = shlex.split(command or "")
    except ValueError:
        words = []
    at = next((i for i, w in enumerate(words) if w.endswith("sitter.py")), None)
    rest = words[at + 1:] if at is not None else []
    if rest[:2] == ["do", "watch_check"] and len(rest) == 3 or rest == ["do", "status"]:
        return rest
    return None


def main(argv):
    if argv[:1] == ["npu-worker"] and len(argv) >= 2:
        return npu_worker(*argv[1:])
    if argv[:1] == ["watch-only"]:
        rest = watch_only(os.environ.get("SSH_ORIGINAL_COMMAND", ""))
        if rest is None:
            print(json.dumps({"ok": False, "code": "action-unavailable", "result": "this key may only ask watch_check or status"}))
            return 2
        return main(rest)
    if argv[:1] == ["version"]:
        print(json.dumps({"sitter": VERSION}))
        return 0
    if argv[:1] == ["store-secret"] and (len(argv) == 2 or (len(argv) == 4 and argv[1:3] == ["mac", "--for-mac"])):
        if len(argv) == 4 and load("config.json", {}).get("name") != argv[3]:
            print("store-secret: this KVM is not configured for the requested Mac; no password stored", file=sys.stderr)
            return 2
        os.makedirs(HOME, mode=0o700, exist_ok=True)
        value = sys.stdin.read()
        if value.endswith("\n"):
            value = value[:-1]
        try:
            same = argv[1] == "mac" and load_secret("mac") == value
            out = store_secret(argv[1], value)
            if argv[1] == "mac" and not same:
                set_password_trust("unverified", "a new password was stored")
            # The same password again (adopt run to update the sitter) keeps what it has proven.
            print(json.dumps(dict(out, unchanged=True, trust=password_gate()["trust"]) if same else out))
            return 0
        except (ValueError, RuntimeError) as e:
            print("store-secret: %s" % e, file=sys.stderr)
            return 2
    if argv[:1] == ["enable-api"]:
        print(json.dumps({"opened_blocks": enable_api(), "conf": NGINX_CONF}))
        return 0
    if argv[:1] == ["forget"]:
        print(json.dumps(forget()))
        return 0
    if argv[:1] == ["cron-heal"] and argv[1:2] in (["install"], ["check"], ["remove"]):
        if argv[1] == "install":
            r = cron_heal_install()
            print(json.dumps(r))
            return 0 if (r["installed"] or not r["available"]) else 1
        if argv[1] == "remove":
            r = cron_heal_remove()
            print(json.dumps(r))
            return 0 if (r["removed"] or not r["available"]) else 1
        installed = cron_heal_installed()
        print(json.dumps({"installed": installed}))
        return 0 if installed else 1
    if argv[:1] == ["peer-trust"] and argv[1:2] in (["add"], ["show"]):
        # Root only (an operator over SSH, or adopt). `add` reads {"kid", "key", "mac", "standing_auth"} from stdin.
        if argv[1] == "show":
            t = peer_trust_load()
            print(json.dumps({"keys": sorted(t["keys"]), "standing_auth": t["standing_auth"]}))
            return 0
        os.makedirs(HOME, mode=0o700, exist_ok=True)
        try:
            a = json.loads(sys.stdin.read())
            print(json.dumps(peer_trust_add(a.get("kid"), a.get("key"), a.get("mac"), a.get("standing_auth"))))
            return 0
        except (ValueError, RuntimeError, AttributeError) as e:
            print("peer-trust: %s" % e, file=sys.stderr)
            return 2
    if argv[:1] == ["peer-verify"]:
        try:
            print(json.dumps(peer_verify(json.loads(sys.stdin.read()))))
        except ValueError:
            print(json.dumps({"verified": False, "authorized": False, "reason": "malformed message"}))
        return 0
    if argv[:1] == ["secrets"]:
        # Each name and whether it opens on this KVM: never a value, nor its length.
        print(json.dumps({n: has_secret(n) for n in secret_names()}))
        return 0
    if argv[:1] == ["password-trial"]:
        # One supervised try, armed by an operator over SSH. Never from the GitHub inbox.
        if not has_secret("mac"):
            print("password-trial: no password on the sitter", file=sys.stderr)
            return 2
        print(json.dumps(set_password_trust("trial", "armed by an operator for one supervised try")))
        return 0
    if argv[:1] == ["password-hold"]:
        print(json.dumps(set_password_trust("unverified", "held by an operator")))
        return 0
    if argv[:1] == ["setup-mode"]:
        # Root only: whoever runs this has root on the KVM (an operator over SSH, or Housesitter on the KVM itself).
        try:
            print(json.dumps(set_setup_mode(argv[1:])))
            return 0
        except ValueError as e:
            print("setup-mode: %s" % e, file=sys.stderr)
            return 2
    if argv[:1] == ["password"]:
        print(json.dumps(password_gate()))
        return 0
    if argv[:1] == ["fingerprint"]:
        print(json.dumps(cert_fingerprint()))
        return 0
    if argv[:1] in (["look"], ["frame"]) and "--from" not in argv and second_out():
        print("%s: the second login may be in front, so no picture is taken" % argv[0], file=sys.stderr)
        return 2
    kvmd_default = Kvmd(user="admin", passwd=load_secret("kvmd") or "")
    if argv[:1] == ["look"]:
        # Read-only, and fine before adopt: one frame, what it reads as, the taught prompt's match and a glimpse. It
        # presses nothing, types nothing and writes nothing. --from <image> reads a saved picture instead (with ffmpeg),
        # so you can see what the sitter would make of a screenshot. --passwd-stdin: kvmd's admin password on stdin, for a
        # KVM that has no sitter yet.
        src = argv[argv.index("--from") + 1] if "--from" in argv else None
        if "--passwd-stdin" in argv:
            kvmd_default.passwd = sys.stdin.readline().rstrip("\n")
        print(json.dumps(look(kvmd_default, src)))
        return 0
    if argv[:1] == ["harden"]:
        try:
            print(json.dumps(harden(kvmd_default, load("config.json", None) or {})))
            return 0
        except Exception as e:  # noqa: BLE001
            print("harden: %s" % e, file=sys.stderr)
            return 1
    cfg = load("config.json", None)
    if not cfg:
        print("housesitter: no %s/config.json (housesitter adopt writes it)" % HOME, file=sys.stderr)
        return 2
    kvmd = Kvmd(cfg.get("kvmd_socket", "/run/kvmd/kvmd.sock"), cfg.get("kvmd_user", "admin"), load_secret("kvmd") or "")
    token = load_secret("outbox")
    o = cfg.get("outbox") or {}
    gh = Gists(token) if token and o.get("gist") else None
    power = make_power(cfg)
    log = make_logger()
    if argv[:1] == ["once"]:
        print(json.dumps(once(cfg, kvmd, power, log, gh=gh)))
        return 0
    if argv[:1] == ["learn-prompt"] and "--grid" in argv and "--filevault" in argv:
        print("learn-prompt: --grid and --filevault are two different lessons: a list of users is only ever clicked, never typed into. Teach each on its own", file=sys.stderr)
        return 2
    if argv[:1] == ["learn-prompt"] and "--switch-to" in argv:
        try:
            who, spot = switch_words(argv)
            if not cfg.get("second_login"):
                raise ValueError("this Mac has no second login set. Add \"second_login\": \"<short name>\" to its entry in ~/.config/housesitter/config.json, then run housesitter adopt %s" % cfg.get("name", "<mac>"))
            with Hands() as free:
                if not free:
                    raise ValueError("the sitter is opening the second login right now; try again in a few minutes")
                print(json.dumps(learn_switch(who, spot, lambda: grab_frame(kvmd), lambda fx, fy: click_at(kvmd, fx, fy), load("state.json", {}).get("session"), user=cfg["second_login"])))
            return 0
        except ValueError as e:
            print("learn-prompt: %s" % e, file=sys.stderr)
            return 2
    if argv[:1] == ["learn-prompt"]:
        frames = []
        for i in range(3):
            raw = frame_raw(kvmd)
            if not raw:
                print("learn-prompt: no frame decoded from the KVM's picture", file=sys.stderr)
                return 1
            frames.append(frame_features(*raw))
            if i < 2:
                SLEEP(4)
        try:
            kind, click = "lock", None
            if "--grid" in argv:
                # The login window's list of users: the operator names the account's tile as two fractions of the
                # screen (from housesitter screenshot). A grid lesson only ever clicks that tile.
                i = argv.index("--grid")
                try:
                    click = [float(argv[i + 1]), float(argv[i + 2])]
                except (IndexError, ValueError):
                    print("learn-prompt: --grid needs the account's tile as two fractions of the screen, like --grid 0.5 0.55", file=sys.stderr)
                    return 2
                kind = "grid"
                argv = argv[:i] + argv[i + 3:]
            if "--filevault" in argv:
                if not boot_recent(load("state.json", {}).get("boot")):
                    print("learn-prompt: --filevault is for the screen a boot shows, and this sitter hasn't seen the Mac boot in the last %d minutes (dark, then its keyboard again). Restart the Mac, and teach it at the FileVault screen." % BOOT["armed_min"], file=sys.stderr)
                    return 2
                kind = "boot"
                argv = [a for a in argv if a != "--filevault"]
            print(json.dumps({"references": learn_prompt(frames, " ".join(argv[1:]) or "taught by an operator", kind=kind, click=click), "kind": kind}))
            return 0
        except ValueError as e:
            print("learn-prompt: %s" % e, file=sys.stderr)
            return 2
    if argv[:1] == ["boot-watch"]:
        print(json.dumps(boot_watch(cfg, kvmd, log)))
        return 0
    if argv[:1] == ["boot-state"]:
        # Read-only: the boot watch's memory and the KVM's own boot id, for `housesitter plug prove`.
        b = load("state.json", {}).get("boot") or {}
        print(json.dumps(dict({k: v for k, v in b.items() if k != "last_thumb"}, kvm_boot=kvm_boot_id(), desktop_at=load("state.json", {}).get("desktop_at"))))
        return 0
    if argv[:1] in (["plug-find"], ["plug-adopt"], ["plug-set"], ["plug-wifi"]) and (argv[0] in ("plug-find", "plug-adopt") or (isinstance(power, ShellyBle) and (argv[0] == "plug-wifi" or argv[1:2] in (["on"], ["off"])))):
        try:
            if argv[0] == "plug-wifi":
                print(json.dumps(plug_wifi(power, json.loads(sys.stdin.read() or "null"))))
                return 0
            if argv[0] == "plug-set":
                # The plug itself, for whoever sets it up or moves a cord: off only with nothing drawing from it, unless --attended.
                now = power.status()
                if argv[1:2] == ["off"] and "--attended" not in argv and not (now["watts"] is not None and now["watts"] < DEFAULTS["idle_watts"]):
                    raise RuntimeError("something on the plug draws %s W, and off would cut it. If you mean to, add --attended" % now["watts"])
                power.rpc("Switch.Set", id=0, on=argv[1:2] != ["off"])
                log("plug %s: was %s" % (argv[1], now))
                print(json.dumps(dict(power.status(), ok=True)))
                return 0
            if argv[0] == "plug-find":
                print(json.dumps(find_plugs()))
                return 0
            r = adopt_plug(*argv[1:2], name=cfg.get("name", "mac"))
            if r["ok"]:
                save("config.json", dict(load("config.json", {}), power=r["power"]))
                os.chmod(os.path.join(HOME, "config.json"), 0o600)
            print(json.dumps(r))
            return 0 if r["ok"] else 1
        except (OSError, RuntimeError) as e:
            print(json.dumps({"ok": False, "error": str(e)[:300]}))
            return 1
    if argv[:1] == ["plug-proven"]:
        # `housesitter plug <mac> prove` passed: from now on the rules may cut a frozen Mac's power by themselves.
        st = load("state.json", {})
        st["plug_proven"] = {"plug": getattr(power, "mac", None), "at": int(time.time() * 1000)}
        save_state(st, ("plug_proven",))
        print(json.dumps(st["plug_proven"]))
        return 0
    if argv[:1] == ["plug-status"]:
        # Read-only: the plug as this sitter reaches it (its own address, password and re-find).
        if not power:
            print(json.dumps({"ok": False, "error": "no power adapter in this sitter's config"}))
            return 1
        try:
            seen = load("state.json", {})
            print(json.dumps(dict(power.status(), ok=True, kind=power.kind, id=(cfg.get("power") or {}).get("id"), feeds=feeds(power, seen), proven_at=proven(power, seen))))
            return 0
        except Exception as e:  # noqa: BLE001
            print(json.dumps({"ok": False, "kind": power.kind, "error": str(e)[:200]}))
            return 1
    if argv[:1] == ["proof-frame"]:
        # One frame for `housesitter proof`: decoded and read here; a JPEG leaves the KVM only when it isn't a desktop.
        print(json.dumps(proof_frame(kvmd, all_frames="--all-frames" in argv and not second_out())))
        return 0
    if argv[:1] == ["frame"]:
        sys.stdout.buffer.write(frame_jpeg(kvmd))
        return 0
    if argv[:1] == ["eyes"]:
        # adopt's check: can this KVM see the Mac, with OCR or by decoding a frame itself?
        out = {"mode": hdmi_mode(kvmd=kvmd)}
        try:
            out["ocr"] = classify_screen(ocr_text(kvmd), cfg.get("user_names") or ())
        except Exception as e:  # noqa: BLE001
            out["ocr"], out["ocr_error"] = None, str(e)[:120]
        try:
            raw = frame_raw(kvmd)
            out["frame"] = classify_frame(frame_features(*raw)) if raw else None
            out["size"] = list(raw[1:]) if raw else None
        except Exception as e:  # noqa: BLE001
            out["frame"], out["frame_error"] = None, str(e)[:120]
        print(json.dumps(out))
        return 0 if (out["ocr"] or out["frame"]) else 1
    if argv[:1] == ["alert-test"]:
        r = alert_test(cfg, kvmd, power, log, again="--again" in argv)
        print(json.dumps(r))
        return 0 if r["ok"] else 1
    if argv[:1] == ["hello"]:
        # Sent once by adopt, so the first message you get from the sitter is a calm one.
        name = cfg.get("name") or "your Mac"
        try:
            print(json.dumps({"sent": notify(cfg, "%s has a housesitter" % name, "It watches %s from the KVM beside it, and messages you here only when it needs you, and again when %s is back." % (name, name), needs=False)}))
            return 0
        except Exception as e:  # noqa: BLE001
            print(json.dumps({"sent": False, "error": str(e)[:200]}))
            return 1
    if argv == ["page"] or (argv[:1] == ["do"] and len(argv) >= 2):
        # The same handler as the inbox, for a client that reaches this KVM over SSH (LAN or tailnet), and for the app,
        # which sends its command on stdin.
        st = load("state.json", {"mem": None, "ledger": []})
        now = int(time.time() * 1000)
        cmd = json.load(sys.stdin) if argv == ["page"] else {"op": argv[1], "args": json.loads(argv[2]) if len(argv) > 2 else {}}
        if argv == ["page"]:
            try:
                with open("/proc/self/oom_score_adj", "w") as f:
                    f.write("0")  # the page's own processes go first when memory runs out, but never halfway through an action
            except OSError:
                pass
        try:
            rep = (from_page if argv == ["page"] else handle)(cmd, cfg, kvmd, power, log, now, st)
        except Exception as e:  # noqa: BLE001
            rep = {"ok": False, "code": "action-failed", "result": "failed: %s" % str(e)[:200]}
        if cmd.get("op") in ("unlock", "want_desktop", "power_cycle", "power_on"):
            save_state(st, ("desktop_at",))
        files = rep.pop("_files", {})
        if files:
            rep["files"] = files
        print(json.dumps(rep))
        return 0 if rep.get("ok") else (2 if rep.get("code") in ("action-unavailable", "input-invalid") else 1)
    if argv != ["run"]:
        # Only the service's own word starts the resident loop. `sitter.py status` once fell through to here and left a
        # second sitter watching the same Mac (2026-12-22).
        print("housesitter: %s is not a sitter command, so nothing was started. To read the sitter's status: sitter.py do status" % json.dumps(" ".join(argv)), file=sys.stderr)
        return 2
    global WAITS_FOR_NOBODY
    WAITS_FOR_NOBODY = True
    bs = record_boot_start()
    boot_note = "; boot +%ds%s" % (int(bs["uptime_sec"]), " via %s" % bs["via"] if bs.get("via") else "") if bs else ""
    log("start: sitter %s watching %s every %ss; unlock %s; outbox %s%s" % (VERSION, cfg.get("name"), cfg.get("interval_sec", 60), "ready" if has_secret("mac") else "NOT provisioned", "on" if gh else "off", boot_note))
    interval, poll = cfg.get("interval_sec", 60), o.get("poll_sec", 2)
    boot_every = dict(BOOT, **cfg.get("boot", {}))["tick_sec"]
    ing = {}
    page = None
    threading.Thread(target=check_in_house, daemon=True).start()
    next_look = 0
    next_boot = 0 if cfg.get("boot_watch", True) is not False else float("inf")
    while True:
        if time.time() >= ing.get("next", 0):
            ing = ingress_step(cfg, ing, int(time.time() * 1000), log)
        if cfg.get("boot_watch", True) is not False and time.time() >= next_boot:
            next_boot = time.time() + boot_every
            try:
                boot_watch(cfg, kvmd, log)
            except Exception as e:  # noqa: BLE001
                log("boot-watch failed: %s" % str(e)[:160])
        try:
            if cfg.get("second_login"):
                second_tick(cfg, kvmd, log)
            else:
                second_off(load("state.json", {"mem": None, "ledger": []}), log)
        except Exception as e:  # noqa: BLE001
            log("second login failed: %s" % str(e)[:160])
        if time.time() >= next_look:
            next_look = time.time() + interval
            try:
                once(cfg, kvmd, power, log, gh=gh, resident=True)
            except Exception as e:  # noqa: BLE001
                log("tick failed: %s" % e)
            try:
                page = keep_page(page, kvmd)
            except OSError as e:
                log("page failed to start: %s" % str(e)[:160])
        if gh and o.get("inbox"):
            try:
                poll_inbox(cfg, gh, kvmd, power, log)
            except Exception as e:  # noqa: BLE001
                log("inbox poll failed: %s" % str(e)[:160])
                time.sleep(10)
        time.sleep(min(poll if gh else max(1, next_look - time.time()), max(0.2, next_boot - time.time()), *([2] if cfg.get("second_login") else [])))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
