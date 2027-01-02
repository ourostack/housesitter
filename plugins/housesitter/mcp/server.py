#!/usr/bin/env python3
"""Housesitter's MCP server: the sitter's eyes and hands, the peer link with Ouroboros, and the KVM's own health,
as MCP tools over stdio (JSON-RPC 2.0, one message a line). Python 3 standard library only.

It keeps no state of its own in memory and runs nothing in the background: the harness may start several copies at once
(the daemon, each sense, each worker). Cross-turn state lives in $HOUSESITTER_STATE_DIR (action-journal.jsonl,
mini-heartbeat.json, peer state). Background watching is watch.py, its own process.

Env: HOUSESITTER_SITTER_CMD (default "python3 /etc/kvmd/user/housesitter/sitter.py"), HOUSESITTER_HOME (the sitter's
files), HOUSESITTER_STATE_DIR, HOUSESITTER_FLEET_GIST, HOUSESITTER_MAC, HOUSESITTER_IDLE_CMD (optional direct HID idle
probe, such as `ioreg -c IOHIDSystem -d 4`), HOUSESITTER_DISK, and peer.py's.
"""
import base64
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import peer  # noqa: E402

VERSION = "0.6.190"
PROTOCOL = "2025-06-18"
LONG_OPS = ("type", "type_secret", "notify", "unlock", "want_desktop", "power_cycle", "power_on")
SCREENS_KEPT = 50
MINI_STALE_MIN = 15
TIMEOUT_META = "ouro.bot/timeoutMs"
JOURNAL_FILE = "action-journal.jsonl"
JOURNAL_MAX = 100
JOURNAL_BYTES = 256 * 1024
STATUS_RECENT_ACTIONS = 20
LOOK_RECENT_ACTIONS = 10
NOTE_MAX = 200
PERSON_IDLE_SEC = 300
KVM_ACTION_MARGIN_SEC = 10
HEARTBEAT_CACHE_FILE = "mini-heartbeat.json"
HID_INPUT_TOOLS = frozenset(("sitter_click", "sitter_type", "sitter_type_secret", "sitter_key", "sitter_scroll", "sitter_unlock", "sitter_want_desktop"))
HID_IDLE_RE = re.compile(r'"HIDIdleTime"\s*=\s*(\d+)')
CACHE_THREAD_LOCK = threading.Lock()
clock = time.time


def env(name, default):
    return peer.env(name, default)


def now_iso():
    return peer.iso(clock())


# ---------- the sitter ----------

def sitter(op, args=None, timeout=None):
    """Run `sitter.py do <op> '<json>'` and return its one JSON reply as it is, refusals included."""
    timeout = timeout or (120 if op in LONG_OPS else 30)
    expected = os.environ.get("HOUSESITTER_EXPECT_MAC")
    if expected:
        args = dict(args or {}, expected_mac=expected)
    cmd = shlex.split(env("HOUSESITTER_SITTER_CMD", "python3 /etc/kvmd/user/housesitter/sitter.py")) + ["do", op, json.dumps(args or {})]
    try:
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"ok": False, "code": "action-failed", "result": "the sitter didn't answer %s within %d s" % (op, timeout)}
    except OSError as e:
        return {"ok": False, "code": "action-failed", "result": "couldn't run the sitter: %s" % e}
    lines = [ln for ln in r.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
    try:
        reply = json.loads(lines[-1])
        if isinstance(reply, dict) and isinstance(reply.get("ok"), bool) and (r.returncode == 0 or reply["ok"] is False):
            return reply
        return {"ok": False, "code": "action-failed", "result": "the sitter returned a malformed or unsuccessful reply (exit %d)" % r.returncode}
    except (IndexError, ValueError):
        err = r.stderr.decode("utf-8", "replace").strip().splitlines()
        return {"ok": False, "code": "action-failed", "result": "the sitter exited %d without a JSON reply%s" % (r.returncode, (": " + err[-1][:300]) if err else "")}


def sitter_setup_mode(a):
    """Setup mode is root's, on the KVM: `sitter.py setup-mode on --mac <label> [--hours N]` or `off`. This server runs
    on the KVM as root; the outbox has no such op."""
    expected = os.environ.get("HOUSESITTER_EXPECT_MAC")
    if expected:
        res = sitter("status")
        if not res["ok"]:
            return res
        if res["result"].get("name") != expected or (a.get("on") is True and a.get("mac") != expected):
            return {"ok": False, "code": "action-unavailable", "result": "this agent is bound to a different Mac; check the target and KVM pairing"}
    if a.get("on") is True:
        args = ["setup-mode", "on", "--mac", str(a.get("mac") or "")] + (["--hours", str(a["hours"])] if a.get("hours") is not None else [])
    elif a.get("on") is False:
        args = ["setup-mode", "off"]
    else:
        raise ValueError("on: true (with mac) or false")
    cmd = shlex.split(env("HOUSESITTER_SITTER_CMD", "python3 /etc/kvmd/user/housesitter/sitter.py")) + args
    try:
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        return {"ok": False, "code": "action-failed", "result": "couldn't run the sitter: %s" % e}
    lines = [ln for ln in r.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
    if r.returncode == 0 and lines:
        try:
            return {"ok": True, "result": json.loads(lines[-1])}
        except ValueError:
            pass
    err = r.stderr.decode("utf-8", "replace").strip().splitlines()
    return {"ok": False, "code": "input-invalid" if r.returncode == 2 else "action-failed", "result": err[-1][:300] if err else "the sitter exited %d" % r.returncode}


def save_screen(b64, label):
    """Write the frame to $HOUSESITTER_STATE_DIR/screens/ (newest 50 kept) and return its path and size."""
    d = os.path.join(peer.state_dir(), "screens")
    os.makedirs(d, exist_ok=True)
    jpg = base64.b64decode(b64)
    path = os.path.join(d, "%s-%s-%d.jpg" % (peer.stamp(time.time()), label, os.getpid()))
    with open(path, "wb") as f:
        f.write(jpg)
    old = sorted(n for n in os.listdir(d) if n.endswith(".jpg"))[:-SCREENS_KEPT]
    for n in old:
        try:
            os.remove(os.path.join(d, n))
        except OSError:
            pass
    return path, len(jpg)


def jpeg_size(jpg):
    """(width, height) of a JPEG that holds a whole picture, else None."""
    if len(jpg) < 4 or not jpg.startswith(b"\xff\xd8") or not jpg.endswith(b"\xff\xd9"):
        return None
    i, size = 2, None
    while i + 3 < len(jpg) - 2 and jpg[i] == 0xff:
        while i < len(jpg) and jpg[i] == 0xff:
            i += 1
        if i >= len(jpg):
            return None
        marker, i = jpg[i], i + 1
        if marker == 1 or 0xd0 <= marker <= 0xd7:
            continue
        if i + 2 > len(jpg) - 2:
            return None
        length = (jpg[i] << 8) | jpg[i + 1]
        if length < 2 or i + length > len(jpg) - 2:
            return None
        if 0xc0 <= marker <= 0xcf and marker not in (0xc4, 0xc8, 0xcc):
            if length < 8:
                return None
            size = ((jpg[i + 5] << 8) | jpg[i + 6], (jpg[i + 3] << 8) | jpg[i + 4])
            if not all(size):
                return None
        if marker == 0xda:
            return size if i + length < len(jpg) - 2 else None
        i += length
    return None


def screenshot(width=None, label="screenshot"):
    """The sitter's screenshot: (reply without the base64, image content or None)."""
    rep = sitter("observe_screen", {"width": width} if width is not None else {}, timeout=90)
    if not rep.get("ok"):
        if rep.get("code") == "action-unavailable" and "unknown op" in str(rep.get("result")):
            rep["result"] = "this sitter cannot guarantee a passive picture; update it from its controller with housesitter adopt <mac> before looking"
        return rep, None
    files = rep.pop("files", None) or {}
    b64 = next((v for k, v in files.items() if k.endswith(".screen.jpg.b64")), None)
    if not b64:
        return {"ok": False, "code": "action-failed", "result": "the sitter returned no picture; check that kvmd has video, then try again"}, None
    result = rep.get("result")
    frame = result.get("frame") if isinstance(result, dict) else None
    try:
        jpg = base64.b64decode(b64, validate=True)
    except (ValueError, TypeError):
        jpg = b""
    picture = jpeg_size(jpg)
    parts = frame.split(".") if isinstance(frame, str) else []
    if (len(parts) != 5 or parts[0] != "f2" or not parts[1].isdigit() or int(parts[1]) <= 0
            or not parts[2] or parts[3] != "live" or not parts[4]
            or not picture):
        return {"ok": False, "code": "action-failed", "result": "the sitter returned an invalid picture or no live frame id; check video and try again"}, None
    path, size = save_screen(b64, label)
    rep["image"] = {"path": path, "width": picture[0], "height": picture[1], "bytes": size, "mimeType": "image/jpeg"}
    return rep, {"type": "image", "data": b64, "mimeType": "image/jpeg"}


# ---------- the mini's own heartbeat ----------

def screen_from_record(rec):
    """Extract host screen lock and HID idle seconds from a fleet heartbeat record, regardless of summary truncation."""
    if not isinstance(rec, dict):
        return None
    s = rec.get("screen")
    if not isinstance(s, dict):
        return None
    out = {}
    if isinstance(s.get("locked"), bool):
        out["locked"] = s["locked"]
    idle = s.get("idle_sec")
    if isinstance(idle, (int, float)) and not isinstance(idle, bool) and math.isfinite(idle) and idle >= 0:
        out["idle_sec"] = round(float(idle), 1) if isinstance(idle, float) and not idle.is_integer() else int(idle)
    return out or None


def configured_mac():
    return env("HOUSESITTER_MAC", None)


def mini_heartbeat(now=None):
    """The watched Mac's fleet heartbeat (<mac>.json in the fleet gist): when it was written, how old, what it says."""
    now = clock() if now is None else now
    gist, mac = env("HOUSESITTER_FLEET_GIST", None), configured_mac()
    missing = [k for k, v in (("HOUSESITTER_FLEET_GIST", gist), ("HOUSESITTER_MAC", mac)) if not v]
    if missing:
        return {"error": "fleet heartbeat not configured: set %s" % " and ".join(missing), "stale": None}
    out = {"gist": gist, "file": "%s.json" % mac}
    cache_path = os.path.join(peer.state_dir(), HEARTBEAT_CACHE_FILE)
    cached = peer.read_json(cache_path, None)
    use_cache = (isinstance(cached, dict) and cached.get("gist") == gist and cached.get("mac") == mac
                 and isinstance(cached.get("etag"), str) and isinstance(cached.get("rec"), dict))
    try:
        status, etag, g = peer.get_gist(gist, etag=cached["etag"] if use_cache else None)
        if status == 304 and use_cache:
            rec = cached["rec"]
        else:
            f = ((g or {}).get("files") or {}).get(out["file"])
            if not f:
                try:
                    os.remove(cache_path)
                except OSError:
                    pass
                return dict(out, error="no %s in the fleet gist" % out["file"], stale=True)
            rec = json.loads(peer.file_content(f) or "")
            if etag and isinstance(rec, dict):
                try:
                    with CACHE_THREAD_LOCK:
                        tmp = "%s.%d.%d.tmp" % (cache_path, os.getpid(), threading.get_ident())
                        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                        with os.fdopen(fd, "w") as fh:
                            json.dump({"gist": gist, "mac": mac, "etag": etag, "rec": rec}, fh)
                        os.replace(tmp, cache_path)
                except OSError:
                    pass
    except (RuntimeError, ValueError) as e:
        return dict(out, error=str(e)[:300], stale=None)
    return dict(out, **beat_fields(rec, now))


def beat_fields(rec, now):
    at = peer.parse_iso(rec.get("at")) if isinstance(rec, dict) else None
    age = None if at is None else round((now - at) / 60.0, 1)
    age_sec = None if at is None else max(0, int(round(now - at)))
    summary = {k: v for k, v in rec.items() if not isinstance(v, (dict, list)) or len(json.dumps(v)) <= 300} if isinstance(rec, dict) else rec
    screen = screen_from_record(rec)
    if screen and isinstance(summary, dict) and "screen" not in summary:
        summary["screen"] = screen
    out = {"at": rec.get("at") if isinstance(rec, dict) else None, "age_min": age, "age_sec": age_sec, "stale": age is None or age > MINI_STALE_MIN, "summary": summary}
    if screen:
        out["screen"] = screen
    return out


# ---------- on-screen action journal and host HID presence ----------

def journal_path():
    return os.path.join(peer.state_dir(), JOURNAL_FILE)


def clean_note(a):
    note = a.get("note")
    if note is None:
        return None
    if not isinstance(note, str):
        raise ValueError("note: must be a string")
    text = " ".join(note.split())
    return text[:NOTE_MAX] if text else None


def read_journal_raw():
    out = []
    for path in (journal_path() + ".1", journal_path()):
        try:
            with open(path) as f:
                lines = f.readlines()
        except OSError:
            continue
        for ln in lines:
            try:
                e = json.loads(ln)
            except ValueError:
                continue
            if isinstance(e, dict) and isinstance(e.get("ts"), (int, float)) and isinstance(e.get("tool"), str):
                out.append(e)
    return out[-JOURNAL_MAX:]


def record_action(tool, summary, ok, started_ts, ended_ts, note=None, code=None):
    """Append one secret-safe entry to $HOUSESITTER_STATE_DIR/action-journal.jsonl, keeping the newest JOURNAL_MAX."""
    entry = {
        "at": peer.iso(ended_ts),
        "ts": round(float(ended_ts), 3),
        "started_ts": round(float(started_ts), 3),
        "tool": tool,
        "ok": bool(ok),
        "summary": summary,
    }
    if note:
        entry["note"] = note
    if not ok and code:
        entry["code"] = code
    try:
        # One append per action, so writers at the same moment never lose each other's. A full file is set aside, not rewritten.
        path = journal_path()
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, (json.dumps(entry) + "\n").encode())
            if os.fstat(fd).st_size > JOURNAL_BYTES:
                os.replace(path, path + ".1")
        finally:
            os.close(fd)
    except OSError:
        pass


def recent_actions(now, limit=STATUS_RECENT_ACTIONS, entries=None):
    raw = read_journal_raw() if entries is None else entries
    out = []
    for e in raw[-limit:] if limit > 0 else []:
        item = {
            "at": e.get("at") or peer.iso(e["ts"]),
            "age_sec": max(0, int(round(now - e["ts"]))),
            "tool": e["tool"],
            "ok": bool(e.get("ok")),
            "summary": e.get("summary") or e["tool"],
        }
        if e.get("note"):
            item["note"] = e["note"]
        if not item["ok"] and e.get("code"):
            item["code"] = e["code"]
        out.append(item)
    return out


def action_summary(tool, a):
    """Non-secret one-line summary of an acting tool call; sitter_type records only character count, never typed text."""
    if tool == "sitter_click":
        btn = a.get("button") or "left"
        return "click %s (%s,%s)%s" % (btn, a.get("x"), a.get("y"), " double" if a.get("double") else "")
    if tool == "sitter_type":
        text = a.get("text")
        return "typed %d chars" % (len(text) if isinstance(text, str) else 0)
    if tool == "sitter_type_secret":
        prompt = " ".join(str(a.get("prompt") or "").split())[:160]
        return "typed secret %s%s" % (a.get("name") or "?", (" (%s)" % prompt) if prompt else "")
    if tool == "sitter_key":
        return "key %s" % (a.get("combo") or "?")
    if tool == "sitter_scroll":
        pos = " at (%s,%s)" % (a["x"], a["y"]) if a.get("x") is not None and a.get("y") is not None else ""
        return "scroll (%s,%s)%s" % (a.get("dx"), a.get("dy"), pos)
    if tool == "sitter_want_desktop":
        return "want_desktop %s min" % a["minutes"] if a.get("minutes") is not None else "want_desktop"
    if tool == "mac_run":
        return "ran a command on %s" % a.get("mac")
    if tool == "sitter_setup_mode":
        if a.get("on") is True:
            hrs = (" %s h" % a["hours"]) if a.get("hours") is not None else ""
            return "setup_mode on (%s%s)" % (a.get("mac") or "?", hrs)
        return "setup_mode off"
    return tool[len("sitter_"):] if tool.startswith("sitter_") else tool


def parse_hid_probe(text):
    """Parse HID idle seconds (and optional screen lock bool) from `ioreg -c IOHIDSystem` or JSON/numeric output."""
    if not isinstance(text, str) or not text.strip():
        return None
    raw = text.strip()
    try:
        obj = json.loads(raw)
    except ValueError:
        obj = None
    if isinstance(obj, dict):
        val = obj.get("idle_sec") if obj.get("idle_sec") is not None else obj.get("hid_idle_sec")
        if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and val >= 0:
            locked = obj.get("locked") if isinstance(obj.get("locked"), bool) else None
            return {"idle_sec": float(val), "locked": locked}
    m = HID_IDLE_RE.search(raw)
    if m:
        return {"idle_sec": int(m.group(1)) / 1e9, "locked": None}
    try:
        val = float(raw)
    except ValueError:
        return None
    if math.isfinite(val) and val >= 0:
        return {"idle_sec": val, "locked": None}
    return None


def probe_hid_idle():
    """Optional direct host HID idle probe via HOUSESITTER_IDLE_CMD (unset by default)."""
    cmd_str = os.environ.get("HOUSESITTER_IDLE_CMD") or ""
    if not cmd_str.strip():
        return None, None
    try:
        r = subprocess.run(shlex.split(cmd_str), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, "HOUSESITTER_IDLE_CMD failed: %s" % str(e)[:160]
    if r.returncode != 0:
        err = r.stderr.decode("utf-8", "replace").strip().splitlines()
        return None, "HOUSESITTER_IDLE_CMD exited %d%s" % (r.returncode, (": " + err[-1][:120]) if err else "")
    parsed = parse_hid_probe(r.stdout.decode("utf-8", "replace"))
    if parsed is None:
        return None, "HOUSESITTER_IDLE_CMD output had no HIDIdleTime or idle_sec"
    return parsed, None


def last_kvm_hid_action(entries):
    for e in reversed(entries):
        if e.get("ok") is True and e.get("tool") in HID_INPUT_TOOLS:
            return e
    return None


def matching_kvm_action(entries, hid_ts):
    """Newest successful KVM HID action whose [started_ts, ts] window covers hid_ts within KVM_ACTION_MARGIN_SEC."""
    for e in reversed(entries):
        if e.get("ok") is not True or e.get("tool") not in HID_INPUT_TOOLS:
            continue
        end = e["ts"]
        start = e.get("started_ts", end)
        if start - KVM_ACTION_MARGIN_SEC <= hid_ts <= end + KVM_ACTION_MARGIN_SEC:
            return e
    return None


def setup_mac_of(sitter_res):
    sres = sitter_res.get("result") if isinstance(sitter_res, dict) else None
    setup = sres.get("setup") if isinstance(sres, dict) else None
    return setup.get("mac") if isinstance(setup, dict) and setup.get("mac") else None


def compute_presence(now, sitter_res, mini, entries, probe=None, probe_error=None):
    """Derive host presence (idle, agent-only, person-active, unknown) from Mac HID idle time and the action journal."""
    mac = configured_mac()
    setup_mac = setup_mac_of(sitter_res)
    last_kvm = last_kvm_hid_action(entries)
    base = {
        "state": "unknown",
        "source": None,
        "hid_idle_sec": None,
        "measured_age_sec": None,
        "screen_locked": None,
        "last_kvm_action_at": last_kvm["at"] if last_kvm else None,
        "seconds_since_kvm_action": max(0, int(round(now - last_kvm["ts"]))) if last_kvm else None,
        "person_idle_threshold_sec": PERSON_IDLE_SEC,
    }
    if setup_mac:
        base["target_mac"] = setup_mac

    source = None
    idle_sec = None
    locked = None
    measured_at = None
    measured_age_sec = None

    if probe is not None:
        source = "hid-probe"
        idle_sec = float(probe["idle_sec"])
        locked = probe.get("locked")
        measured_at = now
        measured_age_sec = 0
    else:
        if setup_mac and setup_mac != mac:
            reason = "setup mode is on for %s; %s's fleet heartbeat belongs to another Mac, so HID idle time is unavailable" % (setup_mac, mac)
            if probe_error:
                reason = "%s (%s)" % (reason, probe_error)
            return dict(base, reason=reason)
        if not isinstance(mini, dict) or mini.get("error"):
            why = mini.get("error") if isinstance(mini, dict) and mini.get("error") else "no fleet heartbeat available"
            if probe_error:
                why = "%s; %s" % (probe_error, why)
            return dict(base, reason="HID idle time is unavailable (%s)" % why)
        if mini.get("stale"):
            age_min = mini.get("age_min")
            why = "fleet heartbeat is stale (%s min old)" % age_min if age_min is not None else "fleet heartbeat is stale"
            if probe_error:
                why = "%s; %s" % (probe_error, why)
            return dict(base, reason="HID idle time is unavailable: %s" % why)
        beat_at = peer.parse_iso(mini.get("at"))
        if beat_at is None:
            return dict(base, reason="HID idle time is unavailable: fleet heartbeat has no usable timestamp")
        scr = mini.get("screen") if isinstance(mini.get("screen"), dict) else screen_from_record(mini.get("summary"))
        locked = scr.get("locked") if isinstance(scr, dict) and isinstance(scr.get("locked"), bool) else None
        raw_idle = scr.get("idle_sec") if isinstance(scr, dict) else None
        if isinstance(raw_idle, (int, float)) and not isinstance(raw_idle, bool) and math.isfinite(raw_idle) and raw_idle >= 0:
            idle_sec = float(raw_idle)
        source = "fleet-heartbeat"
        measured_at = beat_at
        measured_age_sec = max(0, int(round(now - beat_at)))

    hid_idle_out = None if idle_sec is None else int(round(idle_sec))
    base.update({
        "source": source,
        "hid_idle_sec": hid_idle_out,
        "measured_age_sec": measured_age_sec,
        "screen_locked": locked,
    })

    age_note = "live" if measured_age_sec == 0 else "measured %d s ago" % measured_age_sec
    if locked is True:
        idle_note = ", HID idle %d s" % hid_idle_out if hid_idle_out is not None else ""
        return dict(base, state="idle", reason="screen is locked (%s%s)" % (age_note, idle_note))

    if idle_sec is None:
        reason = "fleet heartbeat (%s) has no screen.idle_sec (HIDIdleTime)" % age_note
        if probe_error:
            reason = "%s (%s)" % (reason, probe_error)
        return dict(base, state="unknown", reason=reason)

    if idle_sec >= PERSON_IDLE_SEC:
        return dict(base, state="idle", reason="HID idle was %d s (%s, threshold %d s)" % (hid_idle_out, age_note, PERSON_IDLE_SEC))

    hid_event_ts = measured_at - idle_sec
    matched = matching_kvm_action(entries, hid_event_ts)
    if matched is not None:
        label = matched.get("note") or matched.get("summary") or matched["tool"]
        return dict(
            base,
            state="agent-only",
            reason="HID idle was %d s (%s), matching KVM action %s (%s) at %s" % (hid_idle_out, age_note, matched["tool"], label, matched["at"]),
        )

    if last_kvm is not None:
        reason = "HID idle was %d s (%s), outside any recent KVM action (last KVM action was %d s ago at %s)" % (
            hid_idle_out, age_note, base["seconds_since_kvm_action"], last_kvm["at"]
        )
    else:
        reason = "HID idle was %d s (%s) with no KVM actions recorded" % (hid_idle_out, age_note)
    return dict(base, state="person-active", reason=reason)


# ---------- the owner's other Macs ----------

JOB_WAITS_S = 40  # as in device/page.py: a job no Mac took by then is taken back, so it can't run later
HERE_S = 60  # a Mac that takes jobs asks for one at least this often


def sitter_home():
    return env("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")


def every_mac(now=None):
    """Every Mac the page knows: the one on this KVM's cables, those that check in, and those only their own KVM tells of."""
    now = time.time() if now is None else now
    home = sitter_home()
    cfg, checked, kvms = (peer.read_json(os.path.join(home, f), {}) or {} for f in ("config.json", "macs.json", "kvms.json"))
    about = cfg.get("about") or {}
    own = {"name": about.get("name") or cfg.get("name") or configured_mac(), "agent": about.get("agent"), "kind": about.get("kind")}
    out, seen = [], False
    for address, m in checked.items():
        if m.get("owner") is not True:
            continue  # anyone on the tailnet can check in, and their words are not for an agent that runs commands
        try:
            asked = now - os.stat(os.path.join(home, "mac-jobs", "here-" + address)).st_mtime
        except OSError:
            asked = None
        mine = (m.get("name"), m.get("agent")) == (own["name"], own["agent"])
        seen = seen or mine
        out.append({"name": m.get("name"), "agent": m.get("agent"), "kind": m.get("kind"), "address": address, "on_my_cables": mine, "checked_in_sec_ago": max(0, int(now - m["at"] / 1000)),
                    "may_be_asleep": m.get("sleeps") is True, "problems": m.get("problems") or [], "runs_commands": asked is not None and asked < HERE_S})
    if not seen:
        out.insert(0, dict(own, on_my_cables=True, runs_commands=False))
    for kvm in kvms.values():
        m = kvm.get("mac") or {}
        same = [o for o in out if (o["name"], o["agent"]) == (m.get("name"), m.get("agent"))]
        if m:
            said = {"its_kvm_says": m.get("word")}
            if same:
                same[0].update(said)
            else:
                out.append(dict({"name": m.get("name"), "agent": m.get("agent"), "kind": m.get("kind"), "on_my_cables": False, "runs_commands": False}, **said))
    return out


def mac_run(a):
    """Have one of the owner's Macs run a command, through the page, which gives it to that Mac's address alone (`job_for`)."""
    name, command, limit = a["mac"].strip(), a["command"], a.get("timeout_sec") or 60
    if not command.strip() or "\0" in command or not 1 <= limit <= 600:
        raise ValueError("command: something to run; timeout_sec: 1 to 600")
    macs = every_mac()
    found = [m for m in macs if name.lower() in (str(m["name"]).lower(), m.get("address"))]
    found = [m for m in found if m["runs_commands"]] or found[:1]  # an old address of the same Mac takes none
    if len(found) > 1:
        raise ValueError("more than one Mac is called %s; give mac one of their addresses: %s" % (name, ", ".join("%s (%s)" % (m.get("address"), m["agent"]) for m in found if m.get("address"))))
    if not found:
        raise ValueError("no Mac is called %s; there are: %s" % (name, ", ".join(str(m["name"]) for m in macs)))
    if not found[0]["runs_commands"]:
        return {"ok": False, "code": "action-unavailable", "result": "%s isn't taking commands now, so nothing ran: it is off, asleep or cut off, or its owner hasn't let me (housesitter fleet check-in --install --hands on, on that Mac)" % found[0]["name"], "mac": found[0]}
    folder, job = os.path.join(sitter_home(), "mac-jobs"), uuid.uuid4().hex
    at = lambda ending: os.path.join(folder, "%s.%s" % (job, ending))
    fd = os.open(at("part"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"id": job, "to": found[0]["address"], "command": command, "timeout_sec": limit, "picture": a.get("picture"), "at": time.time()}, f)
    os.replace(at("part"), at("json"))
    began, taken = time.monotonic(), None
    while True:
        ended = peer.read_json(at("done"), None)
        if ended is not None:
            return {"ok": ended["code"] == 0 and not ended["timed_out"], "mac": found[0]["name"], "result": ended}
        now = time.monotonic()
        if taken is None and os.path.exists(at("taken")):
            taken = now
        if taken is None and now - began > JOB_WAITS_S:
            try:
                os.rename(at("json"), at("back"))
                return {"ok": False, "code": "action-unavailable", "mac": found[0]["name"], "result": "it didn't take the command within %d s, so I took it back and nothing ran" % JOB_WAITS_S}
            except OSError:
                continue  # it took it at that very moment
        if taken is not None and now - taken > limit + 45:
            return {"ok": False, "code": "action-failed", "mac": found[0]["name"], "result": "it fetched the command, and no word came back: it may have run. Check before running it again"}
        time.sleep(0.3)


# ---------- the KVM itself ----------

def sitter_heartbeat(now=None):
    """The sitter rewrites status.json every interval (sitter.py once()); its mtime is the sitter's heartbeat."""
    now = time.time() if now is None else now
    path = os.path.join(env("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter"), "status.json")
    try:
        mtime = os.stat(path).st_mtime
    except OSError:
        return {"file": path, "error": "no status.json yet", "code": "sitter-silent", "stale": True}
    st = peer.read_json(path, {}) or {}
    interval = int(st.get("interval_sec") or 60) if isinstance(st, dict) else 60
    age = int(now - mtime)
    return {"file": path, "written": peer.iso(mtime), "age_sec": age, "interval_sec": interval, "stale": age > 3 * interval,
            **({"code": "sitter-silent"} if age > 3 * interval else {}),
            "state": st.get("state") if isinstance(st, dict) else None, "screen": ((st.get("obs") or {}).get("screen") if isinstance(st, dict) else None)}


def house_card(a):
    """One card in the desk's `house` track, in the form Desk writes and page.py's own_work reads. Desk's own server takes about 190 MB,
    more than this KVM has to spare beside the sitter."""
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", a["id"]):
        raise ValueError("id must be lowercase words with hyphens, like made-room-for-records")
    said = {k: " ".join(a.get(k, "").split()) for k in ("title", "why", "needs", "note")}
    if not said["title"] or not said["why"]:
        raise ValueError("title and why need words")
    if a["state"] == "waiting" and not said["needs"]:
        raise ValueError("a card that waits needs `needs`: what the person has to do")
    state = os.environ.get("HOUSESITTER_AGENT_STATE") or "/userdata/ouro/home/AgentBundles/Housesitter.ouro/state"
    path = os.path.join(os.path.dirname(state.rstrip("/")), "desk", "house", a["id"], "task.md")
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    try:
        with open(path, encoding="utf-8") as f:
            old = f.read()
        began, notes = re.search(r"^created: *'?([^'\n]+)", old, re.M)[1], re.findall(r"^- .*$", old, re.M)
    except (OSError, TypeError):
        began, notes = now, []
    if said["needs"] and a["state"] == "waiting":
        notes.append("- %s: Blocker: %s" % (now[:10], said["needs"]))
    if said["note"]:
        notes.append("- %s: %s" % (now, said["note"]))
    status = {"working": "processing", "waiting": "blocked", "done": "done"}[a["state"]]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".new", "w", encoding="utf-8") as f:
        f.write("---\nschema_version: 1\ntitle: %s\nstatus: %s\ncreated: '%s'\nupdated: '%s'\ntrack: house\nflow:\n  delivered_at: %s\n---\n\n%s\n%s" % (
            json.dumps(said["title"], ensure_ascii=False), status, began, now, "'%s'" % now if status == "done" else "null", said["why"], "\n" + "\n".join(notes) + "\n" if notes else ""))
    os.replace(path + ".new", path)
    return {"ok": True, "result": {"card": a["id"], "state": a["state"], "since": began}}


def kvm_health():
    proc = env("HOUSESITTER_PROC", "/proc")
    out = {"at": now_iso()}
    try:
        mem = {}
        with open(os.path.join(proc, "meminfo")) as f:
            for line in f:
                k, _, v = line.partition(":")
                mem[k.strip()] = int(v.split()[0])
        out["mem"] = {"available_mb": mem.get("MemAvailable", 0) // 1024, "total_mb": mem.get("MemTotal", 0) // 1024,
                      "available_pct": round(100.0 * mem.get("MemAvailable", 0) / max(1, mem.get("MemTotal", 1)), 1)}
    except (OSError, ValueError, IndexError) as e:
        out["mem"] = {"error": str(e), "code": "action-failed"}
    try:
        with open(os.path.join(proc, "loadavg")) as f:
            out["load"] = [float(x) for x in f.read().split()[:3]]
    except (OSError, ValueError) as e:
        out["load"] = {"error": str(e), "code": "action-failed"}
    try:
        with open(os.path.join(proc, "uptime")) as f:
            out["uptime_min"] = int(float(f.read().split()[0]) // 60)
    except (OSError, ValueError, IndexError) as e:
        out["uptime_min"] = {"error": str(e), "code": "action-failed"}
    disk = env("HOUSESITTER_DISK", "/userdata")
    try:
        u = shutil.disk_usage(disk)
        out["disk"] = {"path": disk, "free_mb": u.free // (1024 * 1024), "total_mb": u.total // (1024 * 1024)}
    except OSError as e:
        out["disk"] = {"path": disk, "error": str(e), "code": "action-failed"}
    out["sitter"] = sitter_heartbeat()
    return out


# ---------- tools ----------

def schema(props=None, required=None):
    s = {"type": "object", "properties": props or {}, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


PASS_SIZE = "pass the picture's size as w and h (image.width and image.height in a sitter_screenshot's answer, screenshot.image.width and screenshot.image.height in a sitter_look's)"
NUM = {"type": "number"}
WIDTH = {"type": "integer", "minimum": 320, "maximum": 1920}
PICTURE_W = {"type": "number", "description": "The width of the picture x and y were read in: image.width in a sitter_screenshot's answer, screenshot.image.width in a sitter_look's."}
PICTURE_H = {"type": "number", "description": "The height of the picture x and y were read in: image.height in a sitter_screenshot's answer, screenshot.image.height in a sitter_look's."}
NOTE = {"type": "string", "maxLength": NOTE_MAX, "description": "Optional short non-secret label for the action journal naming the window, app or command this opens or drives."}
TOOLS = [
    ("sitter_status", "The sitter's last-pass status (state, screen, age and staleness when known, budgets, last incident), the Mac's own fleet heartbeat from the fleet gist (when it was written, its age, whether it's stale over 15 min, what it says), host HID presence (idle, agent-only, person-active or unknown, comparing Mac HID idle time against this agent's recent KVM input), and recent_actions from the action journal. simulate \"stale-heartbeat\" is for drills: the same answer with the Mac's heartbeat marked stale and simulated: true; it changes nothing anywhere.",
     schema({"simulate": {"type": "string", "enum": ["stale-heartbeat"]}}), 60000, True),
    ("sitter_look", "A passive look at the Mac's screen through the KVM: a fresh classification and a separately captured picture, host HID presence, and recent_actions from the action journal. The classification can be unknown; the frame id identifies the picture. The picture is attached as an image and saved as a JPEG; its path and size are in the answer, under screenshot.image. An older sitter must be updated before it can provide a passive picture.",
     schema({"width": WIDTH}), 100000, True),
    ("sitter_screenshot", "A passive picture of the Mac's screen through the KVM (default 1280 px wide). Attached as an image and saved as a JPEG; its path is in the answer. Refuses when live video or a decodable, identifiable picture is unavailable, or the sitter is too old for passive capture. image.width and image.height are its size: a point read in it goes to sitter_click or sitter_scroll with those as w and h.",
     schema({"width": WIDTH}), 100000, True),
    ("sitter_unlock", "Ask the sitter to unlock the Mac: FileVault or the lock screen, typing its own sealed copy of the password at a field it can see. Its reply comes back as it is, refusals included.",
     schema({"note": NOTE}), 130000, False),
    ("sitter_want_desktop", "Ask the sitter for the desktop: it unlocks now, or as soon as it can within some minutes (default 10). Once the desktop has been there the request is over; a Mac locked after that stays locked until you ask again.",
     schema({"minutes": NUM, "note": NOTE}), 130000, False),
    ("sitter_power_cycle", "Ask the sitter to power-cycle the Mac through its smart plug (it keeps its own checks).", schema({"note": NOTE}), 130000, False),
    ("sitter_power_on", "Ask the sitter to power the Mac on (it keeps its own checks).", schema({"note": NOTE}), 130000, False),
    ("sitter_click", "Click on the Mac's screen. x, y are a point in the picture it was read in, and w, h are that picture's size (image.width and image.height in a sitter_screenshot's answer, screenshot.image.width and screenshot.image.height in a sitter_look's). Refuses without w and h, and sends nothing. button left, right or middle; double for a double click.",
     schema({"x": NUM, "y": NUM, "w": PICTURE_W, "h": PICTURE_H, "button": {"type": "string", "enum": ["left", "right", "middle"]}, "double": {"type": "boolean"}, "note": NOTE}, ["x", "y", "w", "h"]), 40000, False),
    ("sitter_type", "Type text on the Mac through the KVM's keyboard (up to 2000 characters). Not for a password: sitter_type_secret types those. The action journal records character count and optional note, without storing the typed text.",
     schema({"text": {"type": "string"}, "note": NOTE}, ["text"]), 130000, False),
    ("sitter_type_secret", "Have the sitter type its own sealed copy of a named secret (like setup-password, apple-account or mac) into the Mac now, then Return if enter is true. Use it whenever a password prompt for a secret the sitter holds (sitter_status lists their names under secrets) is on the screen and focused; the secret is not shown to you. prompt is one line saying which prompt you see and where; it goes in the sitter's audit log. seen is the frame id (result.frame) of the sitter_screenshot or sitter_look in which you saw the password field focused (a caret in it, a highlighted field, the prompt's words): the sitter types only if a fresh picture still matches it and it is under 30 s old. region (optional): a box around the prompt in that screenshot's pixels (left, top, right, bottom, and width, height: the screenshot's size), at least about an eighth of the screen's width by a quarter of its height; then only the picture inside it must match, so an animated wallpaper around a lock-screen dialog doesn't stop it. 20 an hour; it refuses the KVM's own credentials; the Mac's password at FileVault or a lock screen is sitter_unlock's.",
     schema({"name": {"type": "string", "pattern": "^[a-z][a-z0-9-]{0,31}$"}, "prompt": {"type": "string", "maxLength": 200}, "enter": {"type": "boolean"}, "seen": {"type": "string"},
             "region": {"type": "object", "properties": {k: NUM for k in ("left", "top", "right", "bottom", "width", "height")}, "required": ["left", "top", "right", "bottom", "width", "height"], "additionalProperties": False}, "note": NOTE}, ["name", "prompt", "seen"]), 130000, False),
    ("sitter_setup_mode", "Setup mode, for setting up another Mac on the KVM's cables: on (with mac, a label for the Mac being set up, and hours, default 6, at most 24) or off. While on, the sitter acts on nothing by itself (no unlock, power or hang action, no typing at any taught lesson), refuses unlock and power requests, and my clicks, keys, typing and sitter_type_secret work on any screen (Setup Assistant, a login window, FileVault); Escape still only on a desktop. It turns itself off at its expiry; sitter_status shows it.",
     schema({"on": {"type": "boolean"}, "mac": {"type": "string"}, "hours": NUM, "note": NOTE}, ["on"]), 40000, False),
    ("sitter_notify", "Tell the owner now, straight to their phone through the sitter's own notify (ntfy push, its email, or a webhook), without the peer link: for what only a person can do right now (a passkey or QR code, an MFA number to match, Okta Verify, a click on the Mac itself). text is one line, at most 300 characters: the ask, and the number to match if there is one. screenshot true attaches a small picture of the screen as the KVM sees it (use it for a QR code or a number). Not for a password or any secret: the sitter refuses text that holds one it keeps. 12 an hour.",
     schema({"text": {"type": "string", "maxLength": 300}, "screenshot": {"type": "boolean"}}, ["text"]), 130000, False),
    ("sitter_key", "Press a key or combination on the Mac, like \"cmd+space\", \"return\" or \"ctrl+alt+delete\". ctrl+up opens Mission Control, which has no menu bar, so nothing but ctrl+up again is sure to be pressed there. It closes it. The sitter can't recognise Mission Control over a black wallpaper in light mode and then refuses that too, so don't open it there. Look before you press ctrl+up a second time.", schema({"combo": {"type": "string"}, "note": NOTE}, ["combo"]), 40000, False),
    ("sitter_scroll", "Scroll on the Mac: dx, dy wheel steps (negative dy is up), optionally at a point: x, y in the picture it was read in, with w, h that picture's size, as for sitter_click. Refuses a point without all four, and sends nothing.",
     schema({"dx": NUM, "dy": NUM, "x": NUM, "y": NUM, "w": PICTURE_W, "h": PICTURE_H, "note": NOTE}, ["dx", "dy"]), 40000, False),
    ("macs", "Every Mac of the owner's: its name, the agent that lives there, how long ago it checked in, what is wrong by its own word and its KVM's, which one is on this KVM's cables, and whether it runs commands now (runs_commands).",
     schema(), 10000, True),
    ("mac_run", "Run a shell command (bash) on one of the owner's Macs, as the user whose Mac it is, whether or not that Mac's own agent answers. mac is its name or address from the macs tool. The reply has the exit code and the end of its output; ok is true for exit code 0. It runs once or not at all: 40 s on, a command the Mac hasn't taken is taken back, and the reply says nothing ran. picture is the path of a JPEG on that Mac to send back once the command has made it, up to 600 KB. A picture of its screen, where macs gives its_kvm_says: housesitter screenshot \"$(hostname -s)\" --max-width 1280 --out /tmp/look.jpg, with picture /tmp/look.jpg and timeout_sec 150. Without its_kvm_says, or if that fails, its screen can't be seen from here; for the Mac on this KVM's cables there is sitter_screenshot. screencapture, and osascript on another app, fail there and can leave a permission box on its screen. What uses the memory: top -l 1 -o mem -n 15 -stats pid,mem,command; the rss in ps leaves out what macOS compressed. timeout_sec is 1 to 600, 60 without one; then the command and what it started are stopped. note is a short label for the action journal, which keeps it and not the command.",
     schema({"mac": {"type": "string", "maxLength": 64}, "command": {"type": "string", "maxLength": 8000}, "timeout_sec": {"type": "integer", "minimum": 1, "maximum": 600}, "picture": {"type": "string", "maxLength": 300}, "note": NOTE}, ["mac", "command"]), 700000, False),
    ("peer_send", "Send Ouroboros (the agent on the Mac) a message: free text, anything you want to say or ask. re is the id of the message you're answering. It goes out at once (status sent); only GitHub's rate limit can make it wait (status queued, with retry_at), and then it goes when GitHub allows.",
     schema({"text": {"type": "string"}, "to": {"type": "string"}, "re": {"type": "string"},
             "now": {"type": "boolean", "description": "no longer needed: every message goes at once"}}, ["text"]), 45000, False),
    ("peer_bring_back_ouroboros", "Bring Ouroboros's daemon on the Mac back when it has stopped answering (the Mac's peer watch tells you when it does). Sends why as an urgent message that asks the Mac's peer watch to run `ouro up`; the watch reports the result back as a message.",
     schema({"why": {"type": "string"}}, ["why"]), 45000, False),
    ("peer_inbox", "New messages from Ouroboros, oldest first, each with its id, time and text. Each comes back once; then it's marked read. It also sends any of your queued messages that are due.", schema(), 45000, False),
    ("kvm_health", "This KVM's own health: memory available, load, uptime, free space on /userdata, and whether the sitter's heartbeat (its status.json, rewritten every interval) is fresh. The sitter comes first: keep memory free for it. A part it can't read carries its error and a code beside it: action-failed for memory, load, uptime or disk; sitter-silent for a sitter heartbeat that is missing or stale.",
     schema(), 10000, True),
    ("house_card", "Write down one piece of my own work where the owner's app shows it: what I'm doing now, what waits for someone, what I finished. id names the card (lowercase words with hyphens); the same id changes that card. title says it in the owner's words, and once state is done, as finished. why is one plain sentence, shown under the title. state is working, waiting or done; waiting needs `needs`, one plain sentence saying what the person has to do. note is kept on the card with its time and isn't shown.",
     schema({"id": {"type": "string", "maxLength": 48}, "title": {"type": "string", "maxLength": 200}, "why": {"type": "string", "maxLength": 300}, "state": {"type": "string", "enum": ["working", "waiting", "done"]},
             "needs": {"type": "string", "maxLength": 300}, "note": {"type": "string", "maxLength": 2000}}, ["id", "title", "why", "state"]), 10000, False),
]


def tool_list():
    out = []
    for name, desc, sch, ms, ro in TOOLS:
        t = {"name": name, "description": desc, "inputSchema": sch, "_meta": {TIMEOUT_META: ms}}
        if ro:
            t["annotations"] = {"readOnlyHint": True}
        out.append(t)
    return out


def pick(a, keys):
    return {k: a[k] for k in keys if a.get(k) is not None}


def acted(tool, a, fn):
    note = clean_note(a)
    started = clock()
    rep = fn()
    ended = clock()
    ok = isinstance(rep, dict) and bool(rep.get("ok"))
    code = rep.get("code") if isinstance(rep, dict) and not ok else None
    record_action(tool, action_summary(tool, a), ok, started, ended, note=note, code=code)
    return rep


def call(name, a):
    """Run one tool: (answer object, extra content items)."""
    if name == "sitter_status":
        if a.get("simulate") not in (None, "stale-heartbeat"):
            raise ValueError("simulate: only \"stale-heartbeat\"")
        now = clock()
        sres = sitter("status")
        if sres.get("code") == "action-unavailable":
            return sres, []
        status = sres.get("result") if sres.get("ok") else None
        if isinstance(status, dict):
            at, interval = status.get("at"), status.get("interval_sec")
            age = max(0, int(now - at / 1000)) if isinstance(at, (int, float)) and not isinstance(at, bool) and math.isfinite(at) and 0 < at <= now * 1000 else None
            interval = interval if isinstance(interval, (int, float)) and not isinstance(interval, bool) and math.isfinite(interval) and interval > 0 else None
            status["last_pass"] = {"age_sec": age, "stale": age > 3 * interval if age is not None and interval is not None else None}
            obs = status.get("obs")
            if not isinstance(obs, dict):
                status["obs"] = {"screen": "unknown"}
                status["observation_note"] = "No screen observation in the last sitter status; use sitter_look for a fresh picture."
            elif not obs.get("screen"):
                obs["screen"] = "unknown"
                status["observation_note"] = "The last sitter status did not identify the screen; use sitter_look for a fresh picture."
            if status.get("state") == "degraded":
                evidence = status.get("obs") or {}
                signs = ", ".join("%s=%s" % (k, evidence.get(k)) for k in ("screen", "answers", "beat_min", "clock_ticking", "arp"))
                down = evidence.get("answers") is False or evidence.get("presence") is False or evidence.get("arp") is False or (isinstance(evidence.get("beat_min"), (int, float)) and not isinstance(evidence.get("beat_min"), bool) and evidence["beat_min"] > 3)
                cause = "The desktop clock was ticking while a health signal was down. " if evidence.get("screen") == "desktop" and evidence.get("clock_ticking") is True and down else ""
                status["state_note"] = "The last pass was degraded (signals may disagree or be settling): %s. %sInspect obs, actions and incident; use sitter_look for a fresh picture." % (signs, cause)
        mini = mini_heartbeat(now)
        out = {"at": peer.iso(now), "sitter": sres, "mini": mini}
        if a.get("simulate"):
            out["mini"]["stale"] = True
            out["mini"]["age_min"] = max(out["mini"].get("age_min") or 0, MINI_STALE_MIN + 1)
            out["mini"]["age_sec"] = max(out["mini"].get("age_sec") or 0, (MINI_STALE_MIN + 1) * 60)
            out["simulated"] = True
            probe, probe_error = None, None
        else:
            probe, probe_error = probe_hid_idle()
        entries = read_journal_raw()
        out["presence"] = compute_presence(now, sres, out["mini"], entries, probe=probe, probe_error=probe_error)
        out["recent_actions"] = recent_actions(now, STATUS_RECENT_ACTIONS, entries)
        return out, []
    if name == "sitter_look":
        shot, img = screenshot(a.get("width"), "look")
        if not shot.get("ok"):
            return shot, []
        look = {"ok": True, "result": shot["result"]}
        now = clock()
        entries = read_journal_raw()
        probe, probe_error = probe_hid_idle()
        setup_mac = setup_mac_of(look)
        mac = configured_mac()
        mini = None if (probe is not None or (setup_mac and setup_mac != mac)) else mini_heartbeat(now)
        return {
            "label": "look",
            "at": peer.iso(now),
            "look": look,
            "screenshot": shot,
            "presence": compute_presence(now, look, mini, entries, probe=probe, probe_error=probe_error),
            "recent_actions": recent_actions(now, LOOK_RECENT_ACTIONS, entries),
        }, [img] if img else []
    if name == "sitter_screenshot":
        shot, img = screenshot(a.get("width"))
        return dict({"label": "screenshot", "at": now_iso()}, **shot), [img] if img else []
    if name == "sitter_want_desktop":
        return acted(name, a, lambda: sitter("want_desktop", dict(pick(a, ["minutes"]), by="housesitter"))), []
    if name in ("sitter_unlock", "sitter_power_cycle", "sitter_power_on"):
        return acted(name, a, lambda: sitter(name[len("sitter_"):])), []
    if name == "sitter_click":
        args = pick(a, ["x", "y", "w", "h", "button"])
        if a.get("double"):
            args["double"] = True
        return acted(name, a, lambda: sitter("click", args)), []
    if name == "sitter_type":
        return acted(name, a, lambda: sitter("type", pick(a, ["text"]))), []
    if name == "sitter_type_secret":
        return acted(name, a, lambda: sitter("type_secret", dict(pick(a, ["name", "prompt", "enter", "seen", "region"]), by="housesitter"))), []
    if name == "sitter_setup_mode":
        return acted(name, a, lambda: sitter_setup_mode(a)), []
    if name == "sitter_notify":
        return sitter("notify", dict(pick(a, ["text", "screenshot"]), by="housesitter")), []
    if name == "sitter_key":
        return acted(name, a, lambda: sitter("key", pick(a, ["combo"]))), []
    if name == "sitter_scroll":
        missing = [k for k in ("x", "y", "w", "h") if k not in a]
        if missing and ("x" in a or "y" in a):
            raise ValueError("a point to scroll at also needs %s; %s, or leave the point out" % (", ".join(missing), PASS_SIZE))
        return acted(name, a, lambda: sitter("scroll", pick(a, ["dx", "dy", "x", "y", "w", "h"]))), []
    if name == "macs":
        return {"ok": True, "result": every_mac()}, []
    if name == "mac_run":
        got = acted(name, a, lambda: mac_run(a))
        picture = got["result"].pop("picture", None) if isinstance(got["result"], dict) else None
        if not picture:
            return got, []
        path, _ = save_screen(picture, "mac")
        got["image"] = {"path": path}
        return got, [{"type": "image", "data": picture, "mimeType": "image/jpeg"}]
    if name == "peer_send":
        return peer.send(a.get("text"), to=a.get("to") or "ouroboros", re_id=a.get("re"), now=a.get("now") is True), []
    if name == "peer_bring_back_ouroboros":
        return peer.send(a.get("why") or "bring Ouroboros back", now=True, do="ouro-up"), []
    if name == "peer_inbox":
        return peer.inbox(), []
    if name == "kvm_health":
        return kvm_health(), []
    if name == "house_card":
        return house_card(a), []
    raise KeyError(name)


# ---------- JSON-RPC over stdio ----------

NAMES = {t[0] for t in TOOLS}
WRITE = threading.Lock()


def send(msg, out):
    with WRITE:
        out.write(json.dumps(msg) + "\n")
        out.flush()


def check_args(label, spec, value):
    kind = spec.get("type")
    if kind == "object":
        if not isinstance(value, dict):
            raise ValueError("%s: expected an object" % label)
        props = spec.get("properties", {})
        missing = [k for k in spec.get("required", ()) if k not in value]
        if missing:
            raise ValueError("%s: missing required argument %s%s" % (label, ", ".join(missing), "; " + PASS_SIZE if {"w", "h"} & set(missing) else ""))
        unknown = set(value) - set(props)
        if unknown and spec.get("additionalProperties") is False:
            hint = "; this server's KVM is on one Mac" if "mac" in unknown else ""
            raise ValueError("%s: unknown argument%s: %s%s" % (label, "s" if len(unknown) != 1 else "", ", ".join(sorted(unknown)), hint))
        for key in value.keys() & props.keys():
            check_args(key, props[key], value[key])
    elif kind in ("number", "integer"):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or (isinstance(value, float) and not math.isfinite(value)) or (kind == "integer" and value != int(value)):
            raise ValueError("%s: expected %s" % (label, "an integer" if kind == "integer" else "a number"))
        if ("minimum" in spec and value < spec["minimum"]) or ("maximum" in spec and value > spec["maximum"]):
            raise ValueError("%s: an integer from %s to %s" % (label, spec.get("minimum"), spec.get("maximum")))
    elif kind == "string":
        if not isinstance(value, str):
            raise ValueError("%s: expected a string" % label)
        if "maxLength" in spec and len(value) > spec["maxLength"]:
            raise ValueError("%s: at most %d characters" % (label, spec["maxLength"]))
        if "pattern" in spec and not re.search(spec["pattern"], value):
            raise ValueError("%s: does not match %s" % (label, spec["pattern"]))
    elif kind == "boolean" and not isinstance(value, bool):
        raise ValueError("%s: expected true or false" % label)
    if "enum" in spec and value not in spec["enum"]:
        raise ValueError("%s: expected one of %s" % (label, ", ".join(map(str, spec["enum"]))))


def tool_result(name, args):
    try:
        check_args(name, next(t[2] for t in TOOLS if t[0] == name), args)
        obj, extra = call(name, args)
        failed_read = name in ("sitter_status", "sitter_look", "sitter_screenshot") and isinstance(obj, dict) and obj.get("ok") is False
        return {"content": [{"type": "text", "text": json.dumps(obj)}] + extra, "isError": failed_read}
    except Exception as e:  # noqa: BLE001
        # The Ouro AX code an agent acts on: a plain ValueError is a bad argument the agent can fix (the tools raise it
        # for their arguments; JSON and base64 errors are its subclasses and aren't the agent's); anything else (GitHub,
        # the disk, the sitter's answer) is a failed action it can retry.
        code = "input-invalid" if type(e) is ValueError else "action-failed"
        return {"content": [{"type": "text", "text": json.dumps({"ok": False, "code": code, "error": "%s: %s" % (type(e).__name__, e)})}], "isError": True}


def respond(req, out):
    mid, method, params = req.get("id"), req.get("method"), req.get("params") or {}
    if mid is None:
        return  # a notification (notifications/initialized and friends): no reply
    if method == "initialize":
        result = {"protocolVersion": params.get("protocolVersion") or PROTOCOL, "capabilities": {"tools": {"listChanged": False}},
                  "serverInfo": {"name": "housesitter", "version": VERSION}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": tool_list()}
    elif method == "tools/call":
        if params.get("name") not in NAMES:
            send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "unknown tool %r" % params.get("name"),
                                                         "data": {"code": "unknown-door", "tools": [t[0] for t in TOOLS]}}}, out)
            return
        result = tool_result(params["name"], params.get("arguments", {}))
    else:
        send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found: %s" % method}}, out)
        return
    send({"jsonrpc": "2.0", "id": mid, "result": result}, out)


def serve(inp=sys.stdin, out=sys.stdout):
    workers = []
    for line in inp:
        if not line.strip():
            continue
        try:
            req = json.loads(line)
        except ValueError:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}, out)
            continue
        if not isinstance(req, dict):
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "invalid request"}}, out)
            continue
        if req.get("method") == "tools/call":
            # A long unlock never holds up a status or a look asked for meanwhile.
            t = threading.Thread(target=respond, args=(req, out), daemon=True)
            t.start()
            workers = [w for w in workers if w.is_alive()] + [t]
        else:
            respond(req, out)
    for t in workers:
        t.join()


if __name__ == "__main__":
    serve()
