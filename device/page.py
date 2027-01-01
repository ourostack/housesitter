#!/usr/bin/env python3
"""The app: every Mac on one screen, its live picture and controls, and the agent on its KVM, served by each KVM to your
phone over Tailscale.

The sitter starts this and starts it again if it ends (keep_page in sitter.py), so a fault here never stops the sitter.
It listens on loopback only. `tailscale serve` puts it at https://<this KVM>:8443 with a certificate, and adds the
identity header of the person asking; a request without one is refused. Python 3 standard library only.

Reading is for anyone signed in to the tailnet. The screen, the controls and the conversation are for the KVM's owner
(config.json's "owner"), on a phone or tablet: every Mac's agents carry the same sign-in as the person, on a Mac. The app
opened from one KVM works them all, so each takes the owner's requests from the others' pages too.

What it knows: this KVM's own Mac, from the sitter's status.json, and the Macs that check in (`housesitter fleet
check-in`, every minute), one record for each tailnet device, kept in macs.json. A KVM never asks another device for
anything: each Mac also says which KVMs it sees on the tailnet and what their pages say, kept in kvms.json."""
import base64
import datetime
import functools
import getpass
import glob
import hashlib
import hmac
import http.client
import http.server
import json
import math
import os
import queue
import re
import select
import socket
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import uuid

HOME = os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")
FILES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "page")
PORT = 8787
HTTPS_PORT = 8443
QUIET_MS = 5 * 60000  # the sitter and the Macs both report every minute
CHECK_IN_GAP_MS = 150000
JOB_WAITS_S = 40  # as in mcp/server.py, which says then that nothing ran
GONE_MS = 30 * 86400000  # a Mac that is never seen again leaves the page
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json"}
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; connect-src 'self'%s; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
VIDEO = "/run/kvmd/media.sock"  # kvmd-media: the encoder's H.264, one WebSocket a viewer
HANDS = []  # kvmd's socket, user and password, from the sitter that starts this
AGENTS = "/userdata/ouro/home/AgentBundles"
AGENT_SOCKET = "/tmp/ouroboros-daemon.sock.frontend"
TALK = "housesitter-app"  # the conversation's name in the agent's own records
ENDS = {"turn_completed": None, "turn_cancelled": "It was stopped before it finished.", "turn_failed": "Something went wrong and it couldn't finish. Send it again."}
OWNER_ONLY = "This is for the owner, on a phone or tablet."
IDENTITY_UNKNOWN = "Can't check your identity with Tailscale. Try again in a moment."
SAVING = threading.Lock()
UUID = re.compile(r"[0-9a-f-]{32,36}")
TURN = threading.Lock()

# The watchdog's states (src/watchdog.mjs) in a person's words: what to call it, how it reads, and what to know.
WORDS = {
    "healthy": ("Awake", "good", None),
    "degraded": ("Needs a look", "warn", "Its screen is alive, but something on it isn't answering."),
    "filevault": ("Waiting for its password", "warn", None),
    "hung": ("Frozen", "bad", "It has power but isn't answering."),
    "off": ("Off", "bad", None),
    "down": ("Not answering", "bad", None),
    "awaited": ("Not plugged in yet", "warn", "Housesitter is ready and waiting for the Mac's cables."),
    "unknown": ("Can't tell", "warn", "Housesitter can't make out its screen right now."),
}

NO_KVM = "Housesitter can't see its screen right now."
FACTS = ("name", "kind", "agent", "word", "tone", "note", "at", "watts", "plug", "since")  # what one KVM's page passes on about its Mac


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
        word, tone, note = "No news", "bad", "Housesitter is there, but it has stopped looking at this Mac."
    elif setup:
        word, tone, note = "Being set up", "good", None
    obs, plug = s.get("obs") or {}, {}
    if type(obs.get("plug_on")) is bool and word != "No news":  # `mac`: true once the Mac was seen drawing its power through this very plug
        mac = (cfg.get("power") or {}).get("mac")
        plug["plug"] = {"on": obs["plug_on"], "mac": bool(mac) and load("state.json", {}).get("plug_feeds") == mac or None}
    return {**plug, "name": (setup or {}).get("mac") or about.get("name") or cfg.get("name", "Mac"),
            "kind": about.get("kind"), "agent": about.get("agent"), "word": word, "tone": tone, "note": note, "at": at,
            "watts": obs.get("watts"), "since": None if setup or tone == "good" else at if word == "No news" else s.get("since"), "action": None if word == "No news" else action(s)}


def sentences(problems):
    return " ".join(p[0].upper() + p[1:] + "." for p in problems)


def other_macs(now):
    out = []
    known = {k: m for k, m in load("macs.json", {}).items() if m["at"]}
    kept, at = load("asked.json", {}), load("asked-at.json", {})
    owner = load("config.json", {}).get("owner")
    for m in current_macs(known, kept, at, owner, health=True).values():
        if not m["at"]:  # only the list has checked in
            continue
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
        if "display_names" in m:
            out[-1]["display_names"] = m["display_names"]
    return out


def kvm_macs(now):
    """The other KVMs on the tailnet, each as the Mac on it. `page` is where that Mac's own controls are; `silent` names a KVM hear()
    has given up on, for the Macs that tell an agent (src/check-in.mjs)."""
    out = []
    for kvm, k in load("kvms.json", {}).items():
        m = k["mac"]
        if m:
            read, listed = k["read"], k.get("listed")
            if now - read <= QUIET_MS:
                row = dict(m, page="https://%s:%d/" % (kvm, HTTPS_PORT))
            else:
                m.pop("plug", None)
                checked = type(listed) is int and 0 <= now - listed <= QUIET_MS
                row = dict(m, word="No news", tone="bad", note=NO_KVM if checked else "Nothing has said how it is for a while.", since=None, watts=None,
                           silent={"kvm": kvm, "since": read, "checked_in": None} if k.get("silent") is True else None)
            # A failed check still feeds hear()'s silence timer. It mustn't restore the KVM's controls.
            if type(read) is int and type(listed) is int and 0 < read <= listed <= now and now - listed <= CHECK_IN_GAP_MS:
                row["watch"] = {"target": kvm.split(".")[0], "at": listed, "answered_at": read, "app": None}
            out.append(row)
        elif k["online"]:
            out.append({"name": kvm.split(".")[0], "word": "No Mac yet", "tone": "warn", "note": "This one is new here. Ask your agent to set up the Mac it's plugged into.", "at": k["listed"]})
    return out


def macs(now=None):
    """Every Mac this KVM knows of, the ones that need a person first."""
    now = now or int(time.time() * 1000)
    order = {"bad": 0, "warn": 1, "good": 2, "quiet": 3}
    out = [own_mac(now)] + kvm_macs(now)
    seen = list(out)
    checked = other_macs(now)
    for m in checked:
        problems = m.pop("problems")
        same = [k for k in seen if k["name"] == m["name"]]
        kvm = same[0] if len(same) == 1 and sum(c["name"] == m["name"] for c in checked) == 1 else None
        if not kvm:
            out.append(m)
            continue
        if "display_names" in m and (not kvm.get("agent") or kvm["agent"] == m.get("agent")) and sum(c["name"] == m["name"] for c in checked) == 1:
            kvm["display_names"] = m["display_names"]
        if kvm.get("silent"):
            kvm["silent"]["checked_in"] = m["at"]
        if problems and kvm["tone"] == "good":  # its KVM sees it awake; the Mac itself says what is wrong inside
            kvm.update(word="Needs a look", tone="warn", note=sentences(problems))
        elif kvm["note"] == NO_KVM and m["word"] in ("Awake", "Needs a look"):  # the Mac is fine without its KVM
            kvm.update(word=m["word"], tone="warn", at=m["at"], note=sentences(problems + [NO_KVM[:-1]]))
        elif problems:
            kvm["note"] = " ".join(filter(None, (kvm["note"], sentences(problems))))
    return sorted(out, key=lambda m: (order[m["tone"]], m["name"].lower()))


def line(v, most):
    """Is this one line of text with something to read in it? Only what breaks a line or can't be saved is refused.
    isprintable() also refuses every character newer than this KVM's Python, and one of those in a program's name must
    not cost a Mac its check-in. Plain spaces alone were always taken, so a Mac on an older release may send them."""
    kinds = {unicodedata.category(c) for c in v} if isinstance(v, str) and 0 < len(v) <= most else set()
    return bool(kinds - {"Cf", "Zs"} or kinds and v.isprintable()) and not kinds & {"Cc", "Cs", "Zl", "Zp"}


def plug_said(p):
    return p is None or isinstance(p, dict) and set(p) == {"on", "mac"} and all(v in (True, False, None) and type(v) in (bool, type(None)) for v in p.values())


def not_json(word):
    raise ValueError(word)  # NaN and Infinity: Python reads them, but the phone's JSON.parse stops at them


def number(v):
    return v is None or type(v) in (int, float) and math.isfinite(v)


def hear(kvms, here, now):
    """The KVMs one Mac sees on this tailnet, and what their pages said. Another Mac may see more, or reach one this Mac
    can't, so a good reading stands until it is old, and a KVM leaves once no Mac has listed it for as long. What was last
    said of its Mac is kept while a KVM is silent, and the iPhone app is told once: neither that KVM nor its Mac may be able to. `here` is this KVM's own address, left out."""
    tailnet = here.partition(".")[2]
    kvms = kvms if isinstance(kvms, list) else []
    named = [k.get("kvm") for k in kvms if isinstance(k, dict)]
    known = {kvm: k for kvm, k in load("kvms.json", {}).items() if kvm in named or now - k["listed"] <= QUIET_MS}
    for k in kvms:
        kvm = k.get("kvm") if isinstance(k, dict) else None
        if not tailnet or not isinstance(kvm, str) or not re.fullmatch(r"[a-z0-9-]+\." + re.escape(tailnet), kvm) or kvm == here:
            continue
        m, it = k.get("mac"), known.setdefault(kvm, {"read": 0, "mac": None, "listed": now})
        if now - it["listed"] > CHECK_IN_GAP_MS and it.get("silent") is not True:  # nobody looked for a while, as when a laptop sleeps: that is no KVM's silence
            it["silent"] = now
        it.update(listed=now, online=k.get("online") is True)
        if isinstance(m, dict) and line(m.get("name"), 64) and m.get("kind") in (None, "personal", "work") and m.get("tone") in ("good", "warn", "bad") and line(m.get("word"), 64) \
                and all(m.get(f) is None or line(m[f], 1000) for f in ("agent", "note")) and number(m.get("watts")) and plug_said(m.get("plug")) and number(m.get("since")) and type(m.get("at")) is int:
            it.update(read=now, mac={f: m.get(f) for f in FACTS if f in m or f != "plug"}, silent=None)
        elif it["mac"]:
            it["silent"] = it.get("silent") or now
            if it["silent"] is not True and now - it["silent"] > QUIET_MS:
                it["silent"] = True  # told once, until it answers
                threading.Thread(target=push, args=("mac",), daemon=True).start()
    save("kvms.json", known)


def note_control():
    try:
        with open(os.path.join(HOME, "control"), "a") as f:
            os.utime(f.fileno())
    except OSError:
        pass  # a full disk must not end anybody's control


def save(name, value, sure=False):
    """`sure`: it is still there after a power cut a moment later."""
    path = os.path.join(HOME, name)
    with open(path + ".new", "w") as f:
        json.dump(value, f)
        if sure:
            f.flush()
            os.fsync(f.fileno())
    os.replace(path + ".new", path)
    if sure:
        folder = os.open(HOME, os.O_RDONLY)
        try:
            os.fsync(folder)
        finally:
            os.close(folder)


def check_in(body, device, now=None, here="", owner=False, asked_only=False):
    """The Mac at this tailnet address says it's here, or that it's leaving. Returns None, or what is wrong with what it sent."""
    now = now or int(time.time() * 1000)
    if not isinstance(body, dict) or not line(body.get("name"), 64):
        return "name: the Mac's name, one line up to 64 characters"
    if body.get("kind") not in (None, "personal", "work"):
        return "kind: personal or work"
    if body.get("agent") is not None and not line(body["agent"], 64):
        return "agent: one line up to 64 characters"
    mac_id = body.get("mac_id")
    if mac_id is not None and (not isinstance(mac_id, str) or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", mac_id)):
        return "mac_id: this Mac's stable UUID"
    # The Mac cleans both for older KVMs. The one its own KVM knows it by, so that they stay one row, is `full`.
    full = body.get("full") if isinstance(body.get("full"), dict) else {}
    name, agent = (full[k] if line(full.get(k), 300) else body.get(k) for k in ("name", "agent"))
    name, agent = name if name.strip() else "A Mac with no name", agent if (agent or "").strip() else None
    problems = body.get("problems") or []
    if not isinstance(problems, list) or not all(line(p, 300) for p in problems):
        return "problems: a list of sentences, each up to 300 characters"
    with SAVING:
        saved = load("macs.json", {})
        known = {k: v for k, v in saved.items() if now - (v["at"] or v["since"]) < GONE_MS}
        previous_id = saved.get(device, {}).get("mac_id")
        if device not in known or mac_id and previous_id and mac_id != previous_id:
            known.pop(device, None)
            kept, at = load("asked.json", {}), load("asked-at.json", {})
            if device in kept:
                del kept[device]
                save("asked.json", kept)
            clean = {k: v for k, v in at.items() if k.split(" ")[0] != device}
            if clean != at:
                save("asked-at.json", clean)
        if asked_only:
            # A list isn't a health reading. Leave health, jobs and the watch alone even on first contact.
            if not known.get(device, {}).get("takes"):
                at = load("asked-at.json", {})
                if device in at:
                    del at[device]  # rejoining does not revive an earlier list
                    save("asked-at.json", at)
                current = known.setdefault(device, {"at": 0, "since": now, "name": name, "agent": agent,
                                                     "for": load("config.json", {}).get("owner")})
                current["takes"] = True
                if mac_id:
                    current["mac_id"] = mac_id
                save("macs.json", known)
            elif mac_id and known[device].get("mac_id") != mac_id:
                known[device]["mac_id"] = mac_id
                save("macs.json", known)
            return None
        previous = known.get(device, {})
        if not mac_id and (previous.get("name"), previous.get("agent")) == (name, agent):
            mac_id = previous.get("mac_id")
        known[device] = {"at": now, "name": name, "kind": body.get("kind"), "agent": agent, "sleeps": body.get("sleeps") is True, "takes": body.get("takes") is True, "owner": owner, "problems": problems,
                         "for": load("config.json", {}).get("owner") if owner else None,  # the KVM can be given a new owner before this Mac is heard again
                         "since": known[device].get("since", 0) if device in known else now}  # 0: here before this was kept
        if mac_id:
            known[device]["mac_id"] = mac_id
        names = body.get("display_names")
        if isinstance(names, list):
            valid = [n for n in names[:2] if line(n, 64) and n.strip()]
            if valid:
                known[device]["display_names"] = valid
        if body.get("gone") is True:
            del known[device]
            if mac_id:
                known = {k: m for k, m in known.items() if m.get("mac_id") != mac_id}
        save("macs.json", known)
        if "kvms" in body:
            hear(body["kvms"], here, now)
    return None


ASKED_MOST = 1 << 20  # a hundred things in the owner's own words, with their parts, are 40 KB


def of_other(o):
    """What a Mac says another of its agent's machines has, or None when it isn't that: one machine's odd word must not cost the Mac its own list."""
    try:
        parts = [{"ask": p["ask"], "part": p["part"], "now": p["now"], "next": p["next"]} for p in o["parts"]]
        good = line(o["id"], 100) and " " not in o["id"] and line(o["name"], 64) and type(o["ago"]) is int and o["ago"] >= 0 and all(
            line(p["ask"], 100) and type(p["part"]) is int and type(p["now"]) is bool and (p["next"] is None or type(p["next"]) is int) for p in parts)
        return {"id": o["id"], "name": o["name"], "ago": o["ago"], "parts": parts} if good else None
    except (KeyError, TypeError, AttributeError):
        return None


def wait_of(v):
    """What a part waits for, or None when it can't be read: optional, so a bad one must not cost the rest of what a Mac says."""
    words = lambda s, most: isinstance(s, str) and s.strip() and len(s) <= most and not any("\ud800" <= c <= "\udfff" for c in s)
    if not isinstance(v, dict) or not words(v.get("state"), 64) or not words(v.get("reason"), 8000):
        return None
    since = v.get("since")
    if since is not None and not (type(since) is int and 0 <= since <= 9007199254740991):
        return None
    return {"state": v["state"], "reason": v["reason"], "since": since}


def of_asked(body):
    """What a Mac says its owner asked for (src/asked.mjs), with only the fields the app knows, or None when it isn't that."""
    text = lambda v, most=8000: isinstance(v, str) and 0 < len(v) <= most
    when = lambda v: v is None or type(v) is int
    try:
        if not line(body["agent"], 64):
            return None
        asks, leave = [], []
        for a in body["asks"]:
            parts = []
            for p in a["parts"]:
                who = p.get("who")
                if not text(p["text"]) or type(p["done"]) is not bool or not when(p.get("at")) or not when(p.get("by")) or who and (type(who["now"]) is not bool or not when(who["next"])):
                    return None
                part = {"text": p["text"], "done": p["done"], "at": p.get("at"), "by": p.get("by"), "who": who and {"now": who["now"], "next": who["next"]}}
                if "wait" in p and not p["done"] and (p["wait"] is None or wait_of(p["wait"])):
                    part["wait"] = wait_of(p["wait"])
                parts.append(part)
            if not line(a["id"], 100) or not text(a["words"]) or not when(a["asked"]) or not when(a["changed"]) or type(a["waits"]) is not bool:
                return None
            asks.append({"id": a["id"], "words": a["words"], "asked": a["asked"], "changed": a["changed"], "waits": a["waits"], **({"working": a["working"]} if a.get("working") in ("this", "several") else {}), "parts": parts})
        for w in body["leave"]:
            if not line(w["id"], 200) or not (w["tool"] is None or line(w["tool"], 200)) or type(w["until"]) is not int:
                return None
            leave.append({"id": w["id"], "tool": w["tool"], "until": w["until"]})
        others = [o for o in map(of_other, body.get("others") or []) if o]  # an older Mac says nothing of other machines
        machine = body.get("machine") if line(body.get("machine"), 100) else None
        return {"agent": body["agent"], "asks": asks, "leave": leave, "machine": machine, "others": others}
    except (KeyError, TypeError, AttributeError):
        return None


def hear_asked(body, device, now=None):
    """Keeps what this Mac's owner asked for, and when it said so. Returns None, or what is wrong with it."""
    now = now or int(time.time() * 1000)
    said = of_asked(body)
    if not said:
        return "asks: what the owner asked for, as housesitter fleet check-in sends it"
    with SAVING:
        macs = load("macs.json", {})
        if device not in macs:
            return "check in first"
        said["for"] = load("config.json", {}).get("owner")  # a KVM can be given a new owner, who must never read the last one's
        # Mostly the same each minute, so the long part is written only when it changes. When each other machine was heard is kept with the rest of the times.
        heard = dict({device: now}, **{device + " " + o["id"]: now - o.pop("ago") for o in said["others"]})
        kept, at = load("asked.json", {}), load("asked-at.json", {})
        now_kept = dict({k: v for k, v in kept.items() if k in macs and v.get("for") == said["for"]}, **{device: said})
        if now_kept != kept:
            save("asked.json", now_kept)
        save("asked-at.json", dict({k: v for k, v in at.items() if k.split(" ")[0] in macs and k.split(" ")[0] != device}, **heard))
    return None


def asked_for(now=None):
    """What the owner asked each Mac's agent for, as that Mac last said it, and when. `quiet` is by this KVM's clock: a phone's may be wrong.
    One of the owner's that has an agent and doesn't say has no `at`, so nobody takes its silence for nothing."""
    now = now or int(time.time() * 1000)
    macs, at, owner = load("macs.json", {}), load("asked-at.json", {}), load("config.json", {}).get("owner")
    kept, out, told = load("asked.json", {}), [], []
    for k, mac in current_macs(macs, kept, at, owner).items():
        said = kept.get(k)
        heard = said and k in at and said.get("for") == owner and mac.get("takes") is True
        if heard:
            told.append(dict(said, mac=mac["name"], id=k, at=at[k], quiet=now - at[k] > QUIET_MS))
            out.append(dict({f: told[-1][f] for f in ("agent", "asks", "leave", "mac", "id", "at", "quiet")}))
        elif mac.get("agent") and mac.get("for", owner) == owner:  # one last heard before `for` was kept may be the owner's
            out.append({"agent": mac["agent"], "asks": [], "leave": [], "mac": mac["name"], "id": k, "at": None, "quiet": True})
    return {"macs": out + on_other_machines(told, at, now)}


def current_macs(macs, kept, at, owner, health=False):
    """Known identities survive a rejoin; older clients use their name, agent and recorded presence."""
    out, last = {}, {}
    for k, mac in macs.items():
        said = kept.get(k)
        heard = said and k in at and said.get("for") == owner and mac.get("takes") is True
        last[k] = max(mac["at"] or mac.get("since", 0), at[k] if heard else 0)
    rank = {k: ((m["at"], last[k]) if health else (last[k], m["at"])) + (m.get("since", 0), k) for k, m in macs.items()}
    for k, mac in macs.items():
        def replaces(key, other):
            if mac.get("mac_id") and other.get("mac_id"):
                return mac["mac_id"] == other["mac_id"] and rank[key] > rank[k]
            # A legacy address cannot displace an established identity.
            if mac.get("mac_id"):
                return False
            return (other["name"], other.get("agent")) == (mac["name"], mac.get("agent")) and other.get("since", 0) > last[k]
        if not any(replaces(key, other) for key, other in macs.items()):
            out[k] = mac
    return out


def on_other_machines(told, at, now):
    """The agent's other machines, as its Macs in `told` last heard them, each in the shape of a Mac that says so itself. One outside Tailscale can't
    tell this KVM. Only the parts it has are its own word. The rest repeats the Mac that keeps the ask, because the app joins Macs by ask and part."""
    themselves = {(m["agent"], m["machine"]): m for m in told if m.get("machine")}
    newest = {}
    for m in told:
        for o in m.get("others", []):
            heard, key = at.get(m["id"] + " " + o["id"], 0), (m["agent"], o["id"])
            if key not in newest or heard > newest[key][0]:  # its last word stands, also when that is that it has nothing
                newest[key] = heard, o
    out = []
    for (agent, machine), (heard, o) in newest.items():
        own, quiet = themselves.get((agent, machine)), now - heard > QUIET_MS
        if own and not own["quiet"]:
            continue
        has, asks = {(p["ask"], p["part"]): {"now": p["now"], "next": p["next"]} for p in o["parts"]}, []
        for a in (a for m in told if m["agent"] == agent and m is not own and (quiet or not m["quiet"]) for a in m["asks"]):
            # What a part waits for, and whether a session has the card, is its keeper's to say. Repeated here, it would outlast the keeper's newer word on another KVM.
            parts = [dict({k: v for k, v in p.items() if k != "wait"}, who=None if p["done"] else has.get((a["id"], i))) for i, p in enumerate(a["parts"], 1)]
            if any(p["who"] for p in parts) and all(a["id"] != b["id"] for b in asks):
                asks.append(dict({k: v for k, v in a.items() if k != "working"}, waits=False, parts=parts))
        if asks:
            out.append({"agent": agent, "asks": asks, "leave": [], "mac": own["mac"] if own else o["name"], "id": machine, "at": heard, "quiet": quiet})
    return out


def may_control(login, address, run=subprocess.run):
    """Is this the owner on a phone or tablet? None means Tailscale could not answer."""
    owner = load("config.json", {}).get("owner")
    if not owner or login != owner or not re.fullmatch(r"[0-9a-fA-F.:]+", address or ""):
        return False
    try:
        result = run(["tailscale", "whois", "--json", address], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4)  # less than the 5 seconds a phone waits, or it never hears why
        if result.returncode != 0:
            return None
        who = json.loads(result.stdout)
        login, system = who["UserProfile"]["LoginName"], who["Node"]["Hostinfo"].get("OS")  # some devices have none: not a phone
        if not isinstance(login, str) or not login:
            return None
        return login == owner and system in ("iOS", "android")
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        return None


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
    ("setup mode", "Not done: another Mac is being set up in its place."),
)
DONE = {"unlock": None, "power_cycle": "Its power went off and on. It's starting.", "power_on": "Its power is on. It's starting."}
JOB = {}  # what is under way ("doing"), or how the last one ended ("did")


def in_words(op, rep):
    text = str(rep.get("result"))
    return next((say for part, say in SAID if part in text), DONE.get(op) if rep.get("ok") else "That didn't work: %s." % text.rstrip("."))


def do(op, start=lambda work: threading.Thread(target=work).start()):
    """Unlock, restart or turn on. They take longer than a phone stays awake, so they run here whoever is still looking,
    one at a time, and the list says what is under way, then how it ended."""
    with TURN:
        if op in DONE and not JOB.get("doing"):
            JOB.update(doing=op, did=None, since=int(time.time() * 1000))

            def work():
                JOB.update(did={"text": in_words(op, ask_sitter({"op": op})), "at": int(time.time() * 1000)}, doing=None)
            start(work)
        return {"doing": JOB.get("doing")}


# What was done to this Mac through its KVM, as (under way, done, not done).
DEEDS = {
    "unlock": ("Unlocking it", "Unlocked it", "Couldn't unlock it"),
    "unlock_test": ("Testing its password", "Tested its password", "Tested its password, and it didn't work"),
    "type_secret": ("Typing a password", "Typed a password for it", "Couldn't type a password for it"),
    "power_cycle": ("Restarting it", "Restarted it", "Couldn't restart it"),
    "press_power": ("Restarting it", "Restarted it", "Couldn't restart it"),
    "power_on": ("Turning it on", "Turned it on", "Couldn't turn it on"),
    "revive": ("Getting its picture back", "Got its picture back", "Couldn't get its picture back"),
    "ping": ("Sending you a message", "Sent you a message", "Couldn't send you a message"),
    "notify": ("Letting you know", "Let you know", "Couldn't let you know"),
    "hands": ("Using its screen", "Used its screen", "Tried to use its screen"),
}
# Why, where the sitter's record holds only who asked.
WHY = {
    ("unlock", "boot-watch"): "It had started and was waiting for its password.",
    ("unlock", "restart"): "It had restarted and was waiting at its login screen.",
    ("unlock", "rules"): "It was waiting for its password.",
    ("unlock", "want-desktop"): "Its screen was needed for some work.",
    ("power_cycle", "rules"): "It was frozen.",
    ("press_power", "rules"): "It was frozen.",
    ("power_on", "rules"): "It was off.",
}
JOURNAL = "/userdata/ouro/housesitter/action-journal.jsonl"  # the agent's own record of what it did on the Mac, each with its reason
NOW_MS = 2 * 60000


def journal():
    out = []
    try:
        with open(JOURNAL) as f:
            for row in f.readlines()[-200:]:
                try:
                    e = json.loads(row)
                    if e["tool"] == "mac_run":
                        continue  # on another Mac, not this one's screen
                    out.append({"at": int(e["ts"] * 1000), "from": int(e["started_ts"] * 1000), "tool": e["tool"], "ok": e["ok"] is True, "why": e.get("note")})
                except (ValueError, KeyError, TypeError):
                    pass
    except OSError:
        pass
    return out


def work(now=None):
    """What is being done to this Mac and what was done last, newest first, each with why and who did it: the agent ("housesitter"), the
    sitter's own rules ("watchdog"), "you" from the app, or another agent by name. All of it is what
    the sitter and the agent wrote down when they did it: where neither gave a reason, `why` is null."""
    now = now or int(time.time() * 1000)
    said, deeds = journal(), []
    for e in load("state.json", {}).get("ledger") or []:
        kind, by, result = e.get("kind", "").replace("_refused", ""), str(e.get("by") or ""), str(e.get("result") or "")
        if kind not in DEEDS or e.get("test"):
            continue
        # The agent's own entry for the same thing says why; it isn't a second thing.
        own = next((a for a in said if a["from"] - 2000 <= e["at"] <= a["at"] and a["tool"] != "sitter_click"), None)
        if own:
            said.remove(own)
        who = "housesitter" if own else "you" if by == "page" or e.get("why") == "asked for in the app" else by.partition(":")[2] if ":" in by else "watchdog" if by not in ("request", "outbox", "attended-test", "want-desktop") else None
        ok = None if result == "started" and now - e["at"] < 5 * NOW_MS else e.get("fixed") is not False and kind == e["kind"] and not result.startswith(("failed", "refused", "started"))
        why = own and own["why"] or e.get("prompt") or e.get("ask") or WHY.get((kind, by)) or (kind == "notify" and e.get("state") in WORDS and "It read as: %s." % WORDS[e["state"]][0].lower()) or None
        deeds.append({"at": e["at"], "kind": kind, "ok": ok, "why": why, "by": None if who == "operator" else who})
    for a in said:  # a run of clicks and keys is one thing, and its last note says what it was for
        last = deeds[-1] if deeds else {}
        if last.get("kind") == "hands" and a["at"] - last["at"] < NOW_MS:
            last.update(at=a["at"], ok=last["ok"] or a["ok"], why=a["why"] or last["why"])
        else:
            deeds.append({"at": a["at"], "kind": "hands", "ok": a["ok"], "why": a["why"], "by": "housesitter"})
    deeds.sort(key=lambda d: d["at"])
    doing = None
    if JOB.get("doing"):
        doing = {"text": DEEDS[JOB["doing"]][0], "why": "You asked for it.", "since": JOB.get("since"), "by": "you"}
    elif deeds and (deeds[-1]["ok"] is None or deeds[-1]["kind"] == "hands" and now - deeds[-1]["at"] < NOW_MS):
        d = deeds.pop()
        doing = {"text": DEEDS[d["kind"]][0], "why": d["why"], "since": d["at"], "by": d["by"]}
    seen = load("status.json", {})
    return {"looked": seen.get("at"), "every": seen.get("interval_sec"), "now": doing,
            "past": [{"at": d["at"], "text": DEEDS[d["kind"]][2 if d["ok"] is False else 1], "why": d["why"], "by": d["by"], "ok": d["ok"] is not False} for d in reversed(deeds[-50:])]}


def yaml_text(v):
    """One value of a card's front matter as text: plain, quoted, or folded over indented lines."""
    v = " ".join(re.sub(r"^\s*[>|][-+]?(?=\n)", "", v).split())
    if len(v) > 1 and v[0] == v[-1] == "'":
        return v[1:-1].replace("''", "'")
    if len(v) > 1 and v[0] == v[-1] == '"':
        return re.sub(r"\\(?:U(.{8})|u(.{4})|x(.{2})|(.))", lambda m: chr(int(m[1] or m[2] or m[3], 16)) if not m[4] else {"n": " ", "t": " "}.get(m[4], m[4]), v[1:-1])
    return v


@functools.lru_cache(maxsize=512)
def card(path, _changed):
    """One of the agent's own task cards, or None for a file that isn't one: what it is, why (the paragraph that opens it, after the step table Desk puts first),
    what it said last that it needs, how it stands, when it began, last changed and was finished. Read again only once the file changes."""
    try:
        with open(path, encoding="utf-8") as f:
            _, head, body = f.read(65536).split("---\n", 2)
        said = {k: yaml_text(v) for k, v in re.findall(r"^(title|status|created|updated|  delivered_at):(.*(?:\n[ ]+(?!\w+:)\S.*)*)", head, re.M)}
        needs = re.findall(r"^(?:- (?:\d{4}-\d\d-\d\d: )?)?Blocker: *(.+)$", body, re.M)
        when = {k: int(datetime.datetime.fromisoformat(said[k].replace("Z", "+00:00")).timestamp() * 1000) for k in ("created", "updated", "  delivered_at") if said.get(k) not in (None, "null")}
        out = {"text": said["title"], "why": " ".join(re.sub(r"\A## Steps\s+(\|.*\n)+\s*", "", body.strip()).split("\n\n")[0].split()), "needs": needs[-1].strip() if needs else "", "status": said["status"], "began": when["created"], "changed": when["updated"], "done": when.get("  delivered_at", when["updated"])}
    except (OSError, ValueError, KeyError, OverflowError):
        return None
    if not line(out["why"].replace("\u200d", ""), 300) or out["why"][0] in "#|<-*`":
        out["why"] = None
    if not line(out["needs"].replace("\u200d", ""), 300):
        out["needs"] = None
    return out if line(out["text"].replace("\u200d", ""), 200) else None  # U+200D holds an emoji together


def own_work(now):
    """What the agent on this KVM is working on itself, what waits for someone and what it finished last, newest first, from the cards it keeps for
    its owner in its desk's `house` track. None when it has written nothing down. What it does to the Mac is work()'s."""
    house = os.path.join(AGENTS, "%s.ouro" % housesitter(), "desk", "house")
    cards = []
    for path in glob.glob(os.path.join(house, "*", "task.md")) + glob.glob(os.path.join(house, "_archive", "*", "task.md")):
        try:
            cards.append(card(path, os.stat(path).st_mtime_ns))
        except OSError:
            pass  # moved while we looked
    cards = [c for c in cards if c]
    # It notes each time it picks a card up, so one left for hours is not what it is doing now.
    doing = max((c for c in cards if c["status"] in ("processing", "validating") and -60000 < now - c["changed"] < 4 * 3600000), key=lambda c: c["changed"], default=None)
    waiting = sorted((c for c in cards if c["status"] == "blocked"), key=lambda c: c["changed"], reverse=True)[:10]
    past = sorted((c for c in cards if c["status"] == "done"), key=lambda c: c["done"], reverse=True)[:10]
    return {"now": doing and {"text": doing["text"], "why": doing["why"], "since": doing["began"]},
            "waiting": [{"text": c["text"], "why": c["why"], "needs": c["needs"], "since": c["changed"]} for c in waiting],
            "past": [{"text": c["text"], "why": c["why"], "at": c["done"]} for c in past]} if doing or waiting or past else None


def ask_sitter(cmd):
    """One command to the sitter, in a process of its own. It has no time limit here: a restart looks at the screen for two
    minutes first, and cutting it off halfway could leave the plug off."""
    try:
        r = subprocess.run([sys.executable, "-B", os.path.join(os.path.dirname(os.path.abspath(__file__)), "sitter.py"), "page"],
                           input=json.dumps(cmd).encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        return json.loads(r.stdout)
    except (OSError, ValueError):
        return {"ok": False, "result": "Housesitter gave no answer"}


def housesitter():
    """The name of the agent that lives on this KVM, or None: a KVM can have a sitter and no agent."""
    for path in sorted(glob.glob(os.path.join(AGENTS, "*.ouro", "agent.json"))):
        try:
            with open(path) as f:
                if json.load(f).get("enabled") is not False:
                    return os.path.basename(os.path.dirname(path))[:-len(".ouro")]
        except (OSError, ValueError):
            pass
    return None


class Refused(ValueError):
    """The agent's daemon said no, so it did nothing."""


def local_friend():
    """The owner speaks as the person the agent already knows as this machine's own user, not as a stranger."""
    me = None
    for path in glob.glob(os.path.join(AGENTS, "%s.ouro" % housesitter(), "friends", "*.json")):
        with open(path) as f:
            if {"provider": "local", "externalId": getpass.getuser()}.items() <= next(iter(json.load(f).get("externalIds") or []), {}).items():
                me = os.path.basename(path)[:-len(".json")]
    return me


def Agent():
    """A line to the agent on this KVM, on whichever engine it runs. One with a database lives on ouro-v2, also while that is down."""
    return AgentV2(state_v2()) if on_v2() else AgentV1()


def state_v2():
    return os.path.join(AGENTS, "%s.ouro" % housesitter(), "state")


def on_v2():
    return os.path.exists(os.path.join(state_v2(), "ouro.db"))


class AgentV1:
    """A line to the agent's daemon on this KVM: one JSON object each way."""
    def __init__(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(15)
        s.connect(AGENT_SOCKET)
        self.sock, self.lines = s, s.makefile("rwb")
        self.who = {"agent": housesitter(), "friendId": local_friend() or getpass.getuser(), "sessionKey": TALK}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.lines.close()
        self.sock.close()

    def ask(self, method, **params):
        self.lines.write(json.dumps({"protocolVersion": 1, "id": method, "method": method, "params": dict(self.who, **params)}).encode("utf-8") + b"\n")
        self.lines.flush()
        for got in self:
            if got.get("id") == method:
                if got.get("ok"):
                    return got["result"]
                raise Refused((got.get("error") or {}).get("message"))
        raise OSError("the agent's daemon hung up")

    def __iter__(self):
        return (json.loads(x) for x in iter(self.lines.readline, b""))


TALKED = threading.RLock()
LISTENING = {}  # a turn under way on ouro-v2: what it did, for the page that started it


class AgentV2:
    """The same line to an agent on ouro-v2. That daemon answers over HTTP, keeps a turn going when its caller leaves, and never runs
    a message's id twice. It keeps no times or ids of what was said, so those are written down here, in the events the old daemon keeps
    itself."""
    def __init__(self, state):
        with open(os.path.join(state, "daemon.json")) as f:  # not there while it is stopped: an OSError, as when it can't be reached
            at = json.load(f)
        self.url, self.key, self.sock = "http://%s/v1/" % at["addr"], at["token"], self
        self.http("health", wait=15)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        pass

    def settimeout(self, _seconds):
        pass

    def http(self, path, body=None, wait=None):
        ask = urllib.request.Request(self.url + path, data=None if body is None else json.dumps(body).encode("utf-8"),
                                     headers={"Authorization": "Bearer " + self.key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(ask, timeout=wait) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            raise (Refused if e.code < 500 else ValueError)("ouro-v2 answered %d" % e.code)
        except http.client.HTTPException as e:
            raise OSError(str(e))

    def leave(self):
        """What the agent asks the owner's leave for in this conversation."""
        return [a for a in self.http("approvals", wait=15)["approvals"] if a.get("session_id") == TALK]

    def ask(self, method, **p):
        return getattr(self, method.replace(".", "_"))(**p)

    def session_subscribe(self):
        pass

    def session_load(self, limit, afterSequence=0):
        events = [e for e in noted() if e["sequence"] > afterSequence]
        ended = {e["turnId"] for e in events if e["type"] in ENDS}
        # It runs one turn at a time here, so what it asks leave for is about the one that has no end yet.
        turn = next((e["turnId"] for e in reversed(events) if e["type"] == "user_message" and e["turnId"] not in ended), None)
        return {"events": events[:limit], "lastSequence": events[-1]["sequence"] if events else 0,
                "pendingPermissions": [] if limit == 1 else [{"requestId": a["id"], "title": a["title"], "turnId": turn} for a in self.leave()]}

    def turn_start(self, turnId, message, channel):
        if not any(e["turnId"] == turnId for e in noted()):
            note(turnId, "user_message", text=message)
        self.turn, LISTENING[turnId] = turnId, queue.Queue()
        threading.Thread(target=self.run, args=(turnId, message), daemon=True).start()

    def turn_say(self, turnId, messageId, message):
        self.http("turns/%s/steer" % TALK, {"text": message}, wait=15)
        note(turnId, "said", asked=messageId, text=message)  # not read yet: `run` finds out once the turn has ended
        return {"accepted": True}

    def permission_resolve(self, requestId, optionId):
        asked = next((a for a in self.leave() if a["id"] == requestId), None)
        if not asked:
            raise ValueError("nobody asks that any more")
        if requestId in DECIDED:
            return  # tapped twice
        # The answer to this comes when the turn it lets go on has ended.
        DECIDED[requestId] = queue.Queue()
        threading.Thread(target=self.decide, args=(asked, optionId == "allow-once"), daemon=True).start()

    def decide(self, asked, yes):
        try:
            r = self.http("approvals/%s/decide" % asked["id"], {"digest": asked["digest"], "approved": yes, "session": TALK})
        except OSError:
            r = None  # the daemon went down meanwhile: `go` asks it again how the turn went
        except ValueError:
            r = {"status": "failed"}
        DECIDED[asked["id"]].put(r)

    def decided(self, asked, look=5):
        """How the turn went on after the owner's answer. One nobody answers ends after a quarter of an hour, and one answered
        elsewhere isn't heard of here: then the turn is over for this page."""
        while True:
            open_still = any(a["id"] == asked for a in self.leave())
            if asked in DECIDED:  # looked at second, since an answer takes it off that list
                try:
                    return DECIDED[asked].get()
                finally:
                    DECIDED.pop(asked, None)
            if not open_still:
                return {"status": "cancelled"}
            time.sleep(look)

    def run(self, turn, message):
        """Whatever happens, the turn gets an end: the page holds the next message back until it has one."""
        end, over, stopped = "turn_failed", threading.Event(), [] if running().get(turn) else None
        stopper = threading.Thread(target=self.stop, args=(over, stopped), daemon=True)
        try:
            if stopped is not None:
                stopper.start()
            end = self.go(turn, message, stopped)
        except Exception as e:  # noqa: BLE001 - it ends as failed
            print("talk: %s: %s" % (type(e).__name__, e), file=sys.stderr, flush=True)
        over.set()
        if stopper.ident:
            stopper.join()  # so that it can't stop the next turn
        note(turn, end)

    def stop(self, over, stopped):
        """Stop the turn that runs here until it is `over`. The daemon goes on by itself with one a power cut broke off, but asks its
        model first, so one stopped this soon does nothing more."""
        while True:
            try:
                if self.http("turns/%s/cancel" % TALK, {}, wait=5).get("cancelled"):
                    stopped.append(True)
            except (OSError, ValueError, KeyError):
                try:
                    self.__init__(state_v2())
                except (OSError, ValueError, KeyError):
                    pass  # it is restarting
            if over.wait(0.25):
                return

    def go(self, turn, message, stopped=None):
        """Give the daemon the message and note how its turn went. After a restart of the daemon or of this page the same id goes on
        with the same turn, or says it has ended. `stopped` is a list for a turn that `stop` ends, and not empty once it did."""
        me = local_friend()
        body = dict({"message": message, "inbound_key": turn, "trust": "family", "claimed_name": "the owner, in the app"}, **({"friend_id": me} if me else {}))
        while True:
            try:
                r = self.http("conversations/%s/messages" % TALK, body)
                while r and r.get("approval"):
                    if stopped is not None:  # the owner may have had it done elsewhere, so nobody is asked
                        stopped.append(True)
                        self.permission_resolve(r["approval"]["checkpoint_id"], "no")
                        r = dict(self.decided(r["approval"]["checkpoint_id"]) or {}, status="cancelled", text="", approval=None)
                        break
                    try:
                        note(turn, "permission_requested")
                    except OSError:
                        pass  # no room to write it down; the phone hears of it all the same
                    r = self.decided(r["approval"]["checkpoint_id"])
                if r is None:
                    raise OSError("it went down while it did what it got leave for")
            except OSError:
                time.sleep(3)
                if not on_v2():
                    return "turn_cancelled"  # way-back.sh put the old engine back
                try:
                    self.__init__(state_v2())
                except (OSError, ValueError, KeyError):
                    pass  # it is restarting
                continue
            except ValueError:
                return "turn_cancelled" if stopped else "turn_failed"
            if stopped and r.get("status") == "duplicate":
                r = {"status": "cancelled"}  # by `stop`
            if r.get("status") != "in_progress":
                break
            time.sleep(3)
        said, answer = [], r.get("text") or ""
        if r.get("status") == "duplicate" or any(e["turnId"] == turn and e["type"] == "said" for e in noted()):
            try:
                said = self.http("conversations/%s" % TALK, wait=15)["messages"]
            except (OSError, ValueError, KeyError):
                pass
        if r.get("status") == "duplicate":  # it ended while nobody here was listening
            answer = next((m["text"] for m in reversed(said) if m["role"] == "assistant" and m["text"].strip()), "")
        read = [m["text"] for m in said if m["role"] == "user"]
        for e in noted():
            if e["turnId"] == turn and e["type"] == "said" and any(m and e["data"]["text"].startswith(m[:500]) for m in read):
                note(turn, "user_message", messageId=e["data"]["asked"], text=e["data"]["text"])
        if answer.strip() and not r.get("rest"):
            note(turn, "assistant_delivery", text=answer)
        return {"completed": "turn_completed", "duplicate": "turn_completed", "cancelled": "turn_cancelled"}.get(r.get("status"), "turn_failed")

    def __iter__(self):
        while True:
            e = LISTENING[self.turn].get()
            yield {"event": e["type"], "turnId": e["turnId"], "messageId": e["data"].get("messageId")}
            if e["type"] in ENDS:
                LISTENING.pop(self.turn, None)
                return


DECIDED = {}  # what the owner was asked leave for and has answered: how the turn went on


def noted():
    """What was said in the app and how each turn went, on ouro-v2, oldest first. A row cut off by a power cut is passed over."""
    rows = []
    try:
        with open(os.path.join(HOME, "talked.jsonl"), errors="replace") as f:
            for row in f:
                try:
                    e = json.loads(row)
                    if all(k in e for k in ("sequence", "turnId", "type", "occurredAt", "data")):
                        rows.append(e)
                except (ValueError, TypeError):
                    pass
    except FileNotFoundError:
        pass
    return rows


def note(turn, kind, **data):
    e = {"sequence": 1, "turnId": turn, "type": kind, "occurredAt": stamp(), "data": data}
    try:
        with TALKED:
            kept = noted()
            if kept:
                e["sequence"] = kept[-1]["sequence"] + 1
            path = os.path.join(HOME, "talked.jsonl")
            if len(kept) >= 1000:
                with open(path + ".new", "w") as f:
                    f.writelines(json.dumps(row) + "\n" for row in kept[-500:])
                os.replace(path + ".new", path)
            with open(path, "ab+") as f:
                end = f.seek(0, os.SEEK_END)
                f.seek(max(0, end - 1))
                torn = end and f.read(1) != b"\n"
                f.write((b"\n" if torn else b"") + json.dumps(e).encode("utf-8") + b"\n")
    finally:
        if turn in LISTENING:
            LISTENING[turn].put(e)


TALKING = set()  # the turns under way
TELLING = threading.Lock()  # held while the agent is told something, which can take as long as it takes to answer
BOOKS = threading.RLock()  # held only to change what is written here of each message
READ = [0.0]  # when the owner's app last read the conversation
APP = "housesitter-push.mendelow-studio.workers.dev"  # the iPhone app's: push/worker.mjs
PUSH = re.compile(r"https://(web\.push\.apple\.com|fcm\.googleapis\.com|%s)/[!-~]{1,1000}" % re.escape(APP))


def app_registered():
    """Only a native registration can receive a silence alert. An unreadable list is not an empty list."""
    try:
        with open(os.path.join(HOME, "push.json")) as f:
            phones = json.load(f)
    except FileNotFoundError:
        return False  # first created when a phone registers
    except (OSError, ValueError):
        return None
    if isinstance(phones, list) and all(isinstance(p, str) and PUSH.fullmatch(p) for p in phones):
        return any(p.startswith("https://%s/" % APP) for p in phones)
    return None


def houses(device=None):
    """The address hash alone can only check in. For an owner's Mac, vouch for an
    opaque copy tag too, without giving the Mac the phone's address."""
    at = "https://%s/" % APP
    out = []
    for phone in load("push.json", []):
        if not phone.startswith(at):
            continue
        address = phone[len(at):].encode("ascii")
        key = hashlib.sha256(address).hexdigest()
        if device:
            copy = hmac.digest(address, ("mac:" + device).encode(), "sha256").hex()[:32]
            proof = hmac.digest(address, ("agent:" + copy).encode(), "sha256").hex()
            key += "." + copy + "." + proof
        out.append(key)
    return out


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def push_key(run=subprocess.run):
    """This KVM's own key for push messages, made the first time. Returns its path and the public half phones ask for."""
    path = os.path.join(HOME, "push.pem")
    if not os.path.exists(path):
        old = os.umask(0o077)
        try:
            run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path + ".new"], check=True, stderr=subprocess.DEVNULL)
        finally:
            os.umask(old)
        os.replace(path + ".new", path)
    return path, run(["openssl", "ec", "-in", path, "-pubout", "-outform", "DER"], check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout[-65:]


def push(kind="answer", opener=urllib.request.urlopen, run=subprocess.run, turn=None):
    """Wake the owner's phones: `kind` is "answer", "leave", or for the iPhone app only, "mac": a Mac or its KVM needs them. It carries no words, so Apple and Google never see any: the phone
    reads them from this KVM, and `turn` says which message they answer. A phone that took the app off is forgotten."""
    phones = load("push.json", [])
    to = [p for p in phones if kind != "mac" or APP in p]
    if not to:
        return
    key, public = push_key(run)
    for phone in to:  # a User-Agent, because Cloudflare turns Python's own away (403, error 1010)
        claims = {"aud": "/".join(phone.split("/")[:3]), "exp": int(time.time()) + 3600, "sub": "https://github.com/ourostack/housesitter"}
        words = ".".join(b64(json.dumps(part).encode("utf-8")) for part in ({"typ": "JWT", "alg": "ES256"}, claims))
        der = run(["openssl", "dgst", "-sha256", "-sign", key], input=words.encode("ascii"), check=True, stdout=subprocess.PIPE).stdout
        r = der[4:4 + der[3]]  # the signature is two numbers; push services want them bare, 32 bytes each
        s = der[6 + der[3]:]
        proof = b64(b"".join(n[-32:].rjust(32, b"\0") for n in (r, s)))
        ask = urllib.request.Request(phone, data=b"", method="POST", headers={"User-Agent": "housesitter", "TTL": "86400", "Urgency": "high", "Topic": kind, "X-Turn": turn or "", "Authorization": "vapid t=%s.%s, k=%s" % (words, proof, b64(public))})
        try:
            opener(ask, timeout=15).close()
        except urllib.error.HTTPError as e:
            print("push: %s answered %d" % (claims["aud"], e.code), file=sys.stderr, flush=True)
            if e.code in (404, 410):
                phones.remove(phone)
                save("push.json", phones)
        except OSError as e:
            print("push: %s" % e, file=sys.stderr, flush=True)


def tell_phones(kind="answer", turn=None, wait=5):
    """An answer is in, or the agent waits for the owner's leave. If the app is open it shows that by itself; otherwise the phone gets a notification."""
    ended = time.monotonic()
    time.sleep(wait)
    if READ[0] < ended:
        push(kind, turn=turn)


def told(line, turn):
    return any(turn in (e.get("turnId"), (e.get("data") or {}).get("messageId")) for e in recent(line)["events"])


def answered(line, message):
    """Whether one that still waits here was dealt with after all. When this page stops, the daemon cancels the turn under way and
    calls what waited for it read, though the agent never saw it: only a turn of its own, or a completed one that read it, counts."""
    events = recent(line)["events"]
    read_by = {e.get("turnId") for e in events if (e.get("data") or {}).get("messageId") == message}
    return any(e.get("turnId") == message or e.get("turnId") in read_by and e.get("type") == "turn_completed" for e in events)


def waiting(change=None):
    """What the owner sent while the agent worked and it hasn't read yet, oldest first. Kept on disk, so a restart loses none."""
    with BOOKS:
        kept = load("waiting.json", [])
        if change is not None:
            kept = change(kept)
            save("waiting.json", kept)
        return kept


def running(change=None):
    """The turns under way on ouro-v2 whose message its phone may also have sent to another KVM, and whether each was cut off for so
    long that it may have: {turn: cut off}. Kept on disk, because that daemon goes on with a turn after a power cut."""
    with BOOKS:
        kept = load("running.json", {})
        if change is not None and change(kept) != kept:
            kept = change(kept)
            save("running.json", kept, sure=True)
        return kept


def refuse(turn):
    """This message never starts here, however late it comes."""
    with BOOKS:
        save("cancelled.json", ([t for t in load("cancelled.json", []) if t != turn] + [turn])[-200:])
        waiting(lambda kept: [w for w in kept if w["id"] != turn])


def claim(turn):
    """Note that the agent may have this message from now on. Returns False for one that was given back."""
    with BOOKS:
        if turn in load("cancelled.json", []):
            return False
        begun = {t: at for t, at in load("begun.json", {}).items() if t != turn}
        save("begun.json", dict(list(begun.items())[-199:] + [(turn, stamp())]), sure=True)
        return True


def unclaim(turn):
    """The agent said it didn't take it."""
    with BOOKS:
        save("begun.json", {t: at for t, at in load("begun.json", {}).items() if t != turn}, sure=True)


def job_for(device, wait=25, look=0.5):
    """What Housesitter wants done on the Mac at this address, waiting a while for it, or None. mcp/server.py leaves each job as a
    file. The Mac runs it only after `job_take`, so an answer to a Mac that has gone runs nothing."""
    folder = os.path.join(HOME, "mac-jobs")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    for path in glob.glob(os.path.join(folder, "*")):
        try:
            if time.time() - os.stat(path).st_mtime > 3600:
                os.remove(path)
        except OSError:
            pass  # another request did
    end = time.monotonic() + wait
    while True:
        with open(os.path.join(folder, "here-" + device), "w"):
            pass  # its time says when this Mac last asked
        for path in sorted(glob.glob(os.path.join(folder, "*.json"))):
            try:
                with open(path) as f:
                    job = json.load(f)
                if job["to"] == device and time.time() - job["at"] <= JOB_WAITS_S:
                    return {k: job[k] for k in ("id", "command", "timeout_sec", "picture")}
            except (OSError, ValueError, KeyError):
                pass  # it was taken back at that moment
        if time.monotonic() >= end:
            return None
        time.sleep(look)


def job_of(job, ending, device):
    """The path of a job that is this Mac's, or None."""
    path = os.path.join(HOME, "mac-jobs", "%s.%s" % (job, ending))
    try:
        with open(path) as f:
            return path if json.load(f)["to"] == device else None
    except (OSError, ValueError, KeyError):
        return None


def job_take(job, device):
    """The Mac takes a job. The rename can happen only once, here or where Housesitter takes it back. Said again after a lost
    answer, it is still this Mac's."""
    path = job_of(job, "json", device)
    try:
        if path:
            os.rename(path, path[:-len("json")] + "taken")
    except OSError:
        pass  # taken back at that moment
    return (200, {"ok": True}) if job_of(job, "taken", device) else (404, {"error": "No job with that id is for this Mac."})


def job_done(body, device):
    """How a job ended, from the Mac that took it. One sent again after a lost answer changes nothing."""
    path = job_of(body["id"], "taken", device)
    if not path:
        return 404, {"error": "No job with that id is with this Mac."}
    text = lambda k: body[k] if isinstance(body.get(k), str) else ""
    ended = {"code": body.get("code") if type(body.get("code")) is int else None, "timed_out": body.get("timed_out") is True, "cut": body.get("cut") is True,
             "stdout": text("stdout"), "stderr": text("stderr"), "picture": text("picture")}
    path = path[:-len("taken")]
    with open(path + "part%d" % threading.get_ident(), "w") as f:
        json.dump(ended, f)
    os.replace(f.name, path + "done")
    return 200, {"ok": True}


def stamp():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


AWAY = 10  # seconds this page can be gone before a phone may have sent its messages to another KVM. The app waits 15 (Fleet.patience).


def here_still(wait=3):
    """While something waits or is under way, note that this page runs, so the next one can tell how long none did."""
    while True:
        for name, kept in (("waiting.json", waiting), ("running.json", running)):
            if kept():
                os.utime(os.path.join(HOME, name))
        time.sleep(wait)


def held(kept):
    """No KVM can ask another, so what the phone may have sent elsewhere waits here until a phone says what became of it."""
    return [dict(w, held=True) if w.get("moves") else w for w in kept]


def hold_left():
    """As the page starts: after a long absence, a phone may have sent what waited here to Housesitter on another KVM. A short
    restart holds nothing. A clock that went back counts as long. What was under way then is stopped, not gone on with: the owner
    may have had it done by the other."""
    def long(name):
        try:
            return not 0 <= time.time() - os.path.getmtime(os.path.join(HOME, name)) < AWAY
        except OSError:
            return False
    if long("waiting.json") and any(w.get("moves") for w in waiting()):
        waiting(held)
    if long("running.json"):
        ended = {e["turnId"] for e in noted() if e["type"] in ENDS}
        running(lambda kept: {turn: True for turn in kept if turn not in ended})


def wake():
    """See to what waited when this page last stopped, and go on noting that it runs."""
    hold_left()
    for keep in (catch_up, here_still):
        threading.Thread(target=keep, daemon=True).start()


def offline(run=subprocess.run):
    """Whether Tailscale says this KVM has lost its network, so no phone can reach it. It can take Tailscale two minutes to notice."""
    try:
        r = run(["tailscale", "status", "--json", "--peers=false"], capture_output=True, text=True, timeout=2)
        return (json.loads(r.stdout).get("Self") or {}).get("Online") is False
    except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
        return False


def go(turn):
    """This message is for this KVM alone to answer: the phone that sent it won't send it elsewhere, or none did. Returns whether
    it waits here, and then no phone can take it back."""
    with BOOKS:
        waiting(lambda kept: [dict({k: v for k, v in w.items() if k not in ("held", "moves")}, left=True) if w["id"] == turn else w for w in kept])
        has = any(w["id"] == turn for w in waiting())
    next_up()
    return has


def goes_on(turn):
    """Whether the daemon may still be at a turn this page hasn't picked up again since it started."""
    kinds = {e["type"] for e in noted() if e["turnId"] == turn} if turn and on_v2() else ()
    return "user_message" in kinds and not any(kind in ENDS for kind in kinds)


def take_back(turn):
    """The phone wants to send this message to Housesitter on another KVM, so it must not start here. Returns whether this one
    keeps it, because the agent has it, or may. Raises while it is still finding out. One the agent was never told goes back at
    once, so an agent that has frozen holds up nothing it doesn't have."""
    def ours():
        w = next((w for w in waiting() if w["id"] == turn), None)
        return w, turn in TALKING or bool(w) and (w.get("given") in TALKING or not w.get("moves") or goes_on(w.get("given")))
    with BOOKS:
        if turn in load("cancelled.json", []):
            return False  # it said so before, to a phone that had stopped listening
        if ours()[1]:
            return True
        if turn not in load("begun.json", {}):
            refuse(turn)
            return False
    if not TELLING.acquire(timeout=3):
        raise OSError("still sending one")
    try:
        w, keep = ours()
        if keep:
            return True
        at = load("begun.json", {}).get(turn)
        try:
            with Agent() as line:
                if (answered if w else told)(line, turn):
                    return True
                got = recent(line)
        except (OSError, ValueError, KeyError):
            return True
        seen = got["events"]
        if at and not w and len(seen) < got["lastSequence"] and seen and seen[0]["occurredAt"] > at:
            return True  # what was read of the record starts after it, so it may have been answered
        with BOOKS:
            if ours()[1]:
                return True  # its phone left it to this KVM meanwhile
            refuse(turn)
        return False
    finally:
        TELLING.release()


def cancel(turn):
    """The phone never heard whether this message arrived. Returns whether it did; if not, it never will."""
    with TELLING:
        if turn in TALKING or any(w["id"] == turn for w in waiting()):
            return True
        with Agent() as line:
            if told(line, turn):
                return True
        refuse(turn)
        return False


ASKED = re.compile(r"\A\[Asked in the app(?:, about “([^”\n]{1,64})”)?[.,][^\n]*\]\n\n")


BEFORE = re.compile(r"\A\[Said with your owner through another of your KVMs[^\n]*\]\n(?:\{[^\n]*\}\n)+\n")


def key(row):
    return hashlib.sha256(json.dumps([row["from"], row.get("id"), row["text"]]).encode("utf-8")).hexdigest()[:20]


def unheard():
    """What was said on another KVM that the agent here hasn't been told yet, and how many rows before that are missing."""
    kept = load("before.json", {})
    return kept.get("rows") or [], kept.get("more") or 0


def note_heard(keys):
    if keys:
        rows, more = unheard()
        rows = [row for row in rows if key(row) not in keys]
        save("heard.json", (load("heard.json", []) + list(keys))[-1000:])
        save("before.json", {"rows": rows, "more": more if rows else 0})


def keep_before(new, more=0):
    """The phone brings what was said on another KVM. It goes to the agent with the next message."""
    with TELLING:
        rows, had = unheard()
        known = set(load("heard.json", [])) | {key(row) for row in rows}
        new = [row for row in new if key(row) not in known]
        if new:
            rows += new
            save("before.json", {"rows": rows[-60:], "more": max(had, more) + max(0, len(rows) - 60)})


def of_before(rows):
    """What the phone says was said on another KVM, or None if it isn't that."""
    if not isinstance(rows, list) or len(rows) > 60:
        return None
    for row in rows:
        if not isinstance(row, dict) or row.get("from") not in ("me", "agent") or not isinstance(row.get("text"), str) or len(row["text"]) > 8000 \
                or any(row.get(k) is not None and not line(row[k], 64) for k in ("id", "at", "about")):
            return None
    return [dict({k: row[k] for k in ("from", "id", "at", "about", "text") if row.get(k) is not None}, **({"unanswered": True} if row.get("unanswered") else {})) for row in rows]


def asked(text, about, before=(), more=0):
    """The owner's words as the agent hears them, after a line that says which Mac they are about and what its hands reach. On
    2026-12-24 it was asked to tidy another Mac's desktop, and tidied its own. `before` goes ahead of both, a row to a line."""
    own = own_mac(0)["name"]
    only = "You look after every Mac of the owner's, and this is for you alone to answer. The screen, keyboard and power your tools reach are %s's." % own
    if about not in (None, own):
        only = "That is another Mac than the one on your cables. macs says how it is. Work on that one with mac_run, and do nothing to yours for this. " + only
    earlier = "".join(json.dumps(dict({k: row[k] for k in ("at", "about", "unanswered") if k in row}, said_by="owner" if row["from"] == "me" else "you", text=row["text"])) + "\n" for row in before)
    if earlier:
        some = " What says unanswered may not have been done there: don't do it, and don't say it was done." if any(row.get("unanswered") for row in before) else ""
        earlier = "[Said with your owner through another of your KVMs, in this same conversation. It has been dealt with there: know it, and answer only what comes after.%s%s]\n%s\n" % (some, " %d earlier messages are left out." % more if more else "", earlier)
    return "%s[Asked in the app%s. %s]\n\n%s" % (earlier, ", about “%s”" % about if about else "", only, text)


def about_and_words(text, names=None):
    """Which Mac a message is about, or None, and the owner's own words. The app's builds up to 6 wrote the Mac's name into the words."""
    text = BEFORE.sub("", text)
    head = ASKED.match(text)
    if head:
        return head[1], text[head.end():]
    name = next((n for n in names or [m["name"] for m in macs()] if text.startswith("About %s: " % n)), None) if text.startswith("About ") else None
    return name, text[len("About %s: " % name):] if name else text


class Untaken(OSError):
    """Nothing was done with this request, and nothing will be."""


def tell(text, turn, about=None, moves=False, left=lambda: False):
    """Send the owner's words to the agent, once for each `turn`: a phone that lost the answer may send it again. Returns
    False for one the phone has cancelled. While it works on something else they go into that turn, which reads them before
    its next action. Where it can't take them, they start the next turn. One that `moves` may go
    to another KVM instead, so it never starts once its phone has `left`."""
    came = time.monotonic()
    with TELLING:  # one at a time, so a repeat or a cancel waits to hear how the first went
        if turn in TALKING or any(w["id"] == turn for w in waiting()):
            return True
        if turn in load("cancelled.json", []):
            return False
        if moves and (left() or time.monotonic() - came > AWAY):
            raise Untaken("the phone has stopped waiting, and may have sent it elsewhere")
        if not TALKING and all(w.get("held") for w in waiting()):
            return begin(text, turn, about, moves=moves) is not False
        with Agent() as line:
            if not told(line, turn):
                w = dict({"id": turn, "text": text, "about": about, "at": stamp()}, **({"moves": True} if moves else {}))
                with BOOKS:
                    if turn in load("cancelled.json", []):
                        return False  # the phone took it back meanwhile
                    waiting(lambda kept: kept + [w])
                add(line, w)
    next_up()
    return True


def add(line, w):
    with_others = {k for other in waiting() if other.get("given") in TALKING for k in other["told"]}
    rows, more = unheard()
    rows = [row for row in rows if key(row) not in with_others]
    turn = next(iter(TALKING), None)
    if not turn or not claim(w["id"]):
        return
    # Before it is told: if its reply is lost, it may have it all the same.
    waiting(lambda kept: [dict(k, given=turn, told=[key(row) for row in rows]) if k["id"] == w["id"] else k for k in kept])
    if (w.get("moves") or w.get("left")) and on_v2():
        running(lambda kept: dict({turn: False}, **kept))
    try:
        took = line.ask("turn.say", turnId=turn, messageId=w["id"], message=asked(w["text"], w["about"], rows, more)).get("accepted")
    except Refused:
        took = False
    except (OSError, ValueError, AttributeError):
        return
    if not took:  # an older agent, or the turn just ended: it waits for `next_up`
        waiting(lambda kept: [{f: v for f, v in k.items() if f not in ("given", "told")} if k["id"] == w["id"] else k for k in kept])
        unclaim(w["id"])


def next_up():
    """Start on what the last turn ended without reading."""
    with TELLING:
        ready = [] if TALKING else [w for w in waiting() if not w.get("held")]
        if any(w.get("moves") for w in ready) and offline():
            waiting(held)
            ready = [w for w in ready if not w.get("moves")]
        if not ready:
            return
        first, *rest = ready
        try:
            while begin(first["text"], first["id"], first["about"], answered, moves=first.get("moves") or first.get("left")) is False and rest:  # given back just now
                first, *rest = rest
            waiting(lambda kept: [w for w in kept if w["id"] != first["id"]])
            if rest and TALKING:
                with Agent() as line:
                    for w in rest:
                        add(line, w)
        except (OSError, ValueError, KeyError):
            pass  # it is restarting; the next look at the conversation tries again


def catch_up(wait=5):
    """Start on what was waiting when this page last stopped, even if nobody opens the conversation. On ouro-v2 a turn goes on
    while this page is away, so first listen for the end of one that was under way."""
    seen = noted() if on_v2() else []
    ended = {e["turnId"] for e in seen if e["type"] in ENDS}
    for e in seen:
        if e["type"] == "user_message" and e["turnId"] not in ended and "messageId" not in e["data"]:
            about, text = about_and_words(e["data"]["text"])
            while on_v2():
                try:
                    with TELLING:
                        begin(text, e["turnId"], about, lambda *_: False, e["data"]["text"])
                    break
                except (OSError, ValueError, KeyError):
                    time.sleep(min(wait, 0.25) if running().get(e["turnId"]) else wait)  # one to stop can't wait
    while waiting():
        next_up()
        time.sleep(wait)


def begin(text, turn, about, had=told, whole=None, moves=False):
    """Start a turn. The daemon drops it when the line that started it closes, so this holds the line until the turn ends,
    whoever is still looking. Returns False for a message that was given back. `whole` is what the agent was told, for a turn that goes on.
    One that `moves` is one its phone may send to another KVM when this one falls silent."""
    line = Agent()
    try:
        if had(line, turn):
            line.__exit__()
            return
        line.ask("session.subscribe")
        began = int(time.time() * 1000)
        rows, more = unheard() if whole is None else ([], 0)
        if not claim(turn):
            line.__exit__()
            return False
        if moves and on_v2():
            running(lambda kept: dict(kept, **{turn: False}))
        try:
            line.ask("turn.start", turnId=turn, channel="cli", message=whole or asked(text, about, rows, more))
        except Refused:
            unclaim(turn)
            raise
        note_heard([key(row) for row in rows])
    except (OSError, ValueError, KeyError):
        line.__exit__()
        raise
    TALKING.add(turn)

    def hold():
        try:
            with line:
                line.sock.settimeout(None)
                for e in line:
                    kind = str(e.get("event")).replace(".", "_") if e.get("turnId") == turn else None
                    if kind == "permission_requested":
                        threading.Thread(target=tell_phones, args=("leave", turn), daemon=True).start()
                    elif kind == "user_message" and e.get("messageId"):  # it has read this one
                        with TELLING:
                            note_heard([k for w in waiting() if w["id"] == e["messageId"] for k in w.get("told") or []])
                            waiting(lambda kept: [w for w in kept if w["id"] != e["messageId"]])
                    elif kind in ENDS:
                        break
        except (OSError, ValueError):
            pass
        running(lambda kept: {t: cut for t, cut in kept.items() if t != turn})
        TALKING.discard(turn)
        w = load("desktop_wanted.json", {})
        if w.get("by") == "ssh:housesitter" and w["at"] >= began:  # it asked for the desktop, and its job is over
            save("desktop_wanted.json", {})
        next_up()
        tell_phones("answer", turn)
    threading.Thread(target=hold, daemon=True).start()


def say(body, left=lambda: False):
    """The owner's message, or their answer to something the agent asked leave for. Returns the HTTP status and body."""
    # The app calls the words `message` when they are about one Mac.
    text, turn = body.get("message", body.get("words", body.get("text"))), body.get("cancel", body.get("id", uuid.uuid4().hex))
    phone, about, before = body.get("phone"), body.get("about"), of_before(body.get("before") or [])
    if about is None and isinstance(text, str):
        about, text = about_and_words(text)
    if phone is not None:
        if not isinstance(phone, str) or not PUSH.fullmatch(phone):
            return 400, {"error": "That isn't a phone's push address."}
        save("push.json", ([p for p in load("push.json", []) if p != phone] + [phone])[-5:])
        return 200, {"ok": True}
    try:
        if isinstance(body.get("ask"), str):
            with Agent() as agent:
                agent.ask("permission.resolve", requestId=body["ask"], optionId="allow-once" if body.get("allow") is True else "reject-once")
            return 200, {"ok": True}
        elif before is None or type(body.get("more", 0)) is not int:
            return 400, {"error": "What was said before must be rows of the conversation."}
        elif before:
            keep_before(before, body.get("more", 0))
            return 200, {"ok": True}
        elif isinstance(body.get("go"), str):
            return 200, {"ok": True, "has": go(body["go"])}
        elif not isinstance(turn, str) or not UUID.fullmatch(turn):
            return 400, {"error": "The message's id must be a UUID."}
        elif "cancel" in body:
            return 200, {"sent": (take_back if body.get("moved") is True else cancel)(turn)}
        elif not isinstance(text, str) or not text.strip() or len(text) > 8000 or "\0" in text:
            return 400, {"error": "Write something first, up to 8,000 characters."}
        elif about is not None and not line(about, 64):
            return 400, {"error": "That isn't the name of a Mac."}
        if not tell(text, turn, about, body.get("moves") is True, left):
            return 410, {"error": "You cancelled this message."}
        return 200, {"ok": True}
    except (OSError, ValueError, KeyError) as e:
        return 503, {"error": "It didn't get that. It may be restarting, or still answering.", **({"untaken": True} if isinstance(e, Untaken) else {})}


def recent(line, most=400):
    last = line.ask("session.load", limit=1)["lastSequence"]
    got = line.ask("session.load", afterSequence=max(0, last - most), limit=most)
    if isinstance(line, AgentV1):  # what was said while he was on ouro-v2, when way-back.sh has put him back
        has = {e.get("turnId") for e in got["events"]}
        more = [e for e in noted() if e["turnId"] not in has]
        if more:
            got = dict(got, events=sorted(got["events"] + more, key=lambda e: str(e.get("occurredAt"))))
    return got


def conversation():
    """What the owner and the agent here said, from the agent's own record, and whether it is still working on an answer."""
    next_up()
    talking = set(TALKING)  # before the read: a turn that ends during it can be read as still open
    with Agent() as line:
        got = recent(line)
    talking |= TALKING  # and one that began meanwhile
    said, open_turn, names, read_by = [], None, [m["name"] for m in macs()], {}
    for e in got["events"]:
        kind, at = e["type"], e["occurredAt"]
        if kind == "user_message" and open_turn not in (None, e["turnId"]):  # Ouro went down during that turn, so it has no end
            said.append({"from": "app", "text": ENDS["turn_cancelled"], "at": None, "id": open_turn})
        if kind in ("user_message", "assistant_delivery"):
            about, text = about_and_words(e["data"]["text"], names) if kind == "user_message" else (None, e["data"]["text"])
            said.append({"from": "me" if kind == "user_message" else "agent", "text": text, "at": at, "id": e["data"].get("messageId", e["turnId"]), **({"about": about} if about else {}), **({"state": "read"} if "messageId" in e["data"] else {})})
            open_turn = e["turnId"]
            if "messageId" in e["data"]:
                read_by[e["data"]["messageId"]] = e["turnId"]
        elif kind in ENDS:
            open_turn = None
            if ENDS[kind]:
                said.append({"from": "app", "text": ENDS[kind], "at": at, "id": e["turnId"]})
    if open_turn and open_turn not in talking:
        said.append({"from": "app", "text": ENDS["turn_cancelled"], "at": None, "id": open_turn})
    # One marked read by a turn that was cut off waits again, then starts a turn or is read by another: it's shown once, where it is now.
    still, last = {w["id"] for w in waiting() if read_by.get(w["id"]) not in talking}, {row["id"]: i for i, row in enumerate(said) if row["from"] == "me"}
    said = [row for i, row in enumerate(said) if row["from"] != "me" or last[row["id"]] == i and not (row.get("state") == "read" and row["id"] in still)]
    heard = {row["id"] for row in said}
    said += [{"from": "me", "text": w["text"], "at": w["at"], "id": w["id"], "state": "waiting", **({"held": True} if w.get("held") else {}), **({"about": w["about"]} if w["about"] else {})} for w in waiting() if w["id"] not in heard]
    return {"said": said, "working": bool(talking), "moves": True, "asks": [{"id": p["requestId"], "text": p["title"], "turn": p.get("turnId")} for p in got.get("pendingPermissions") or []]}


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

    def here(self):
        """This KVM's own address on the tailnet, as the phone wrote it."""
        return self.headers.get("X-Forwarded-Host", "").partition(":")[0]

    def from_app(self):
        """Did this KVM's page ask, or another KVM's on this tailnet? A browser always says which page a POST, a WebSocket
        or a request to another address comes from."""
        origin = self.headers.get("Origin")
        return bool(origin) and origin in ["https://%s" % self.headers.get("X-Forwarded-Host")] + ["https://%s:%d" % (kvm, HTTPS_PORT) for kvm in load("kvms.json", {})]

    def answer(self, code, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(code)
        tailnet = self.here().partition(".")[2]
        kvms = " https://*.%s:%d wss://*.%s:%d" % (tailnet, HTTPS_PORT, tailnet, HTTPS_PORT) if re.fullmatch(r"[a-z0-9.-]+", tailnet) else ""
        for k, v in (("Content-Type", kind), ("Content-Length", str(len(data))), ("Cache-Control", "no-store"), ("Content-Security-Policy", CSP % kvms),
                     ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer"), ("Vary", "Origin")):
            self.send_header(k, v)
        if self.from_app():
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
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

    def owners(self):
        """Whether whoever asks is signed in as the owner, on any device: a Mac of theirs too."""
        login = self.headers.get("Tailscale-User-Login")
        return bool(login) and login == load("config.json", {}).get("owner")

    def seen(self, owner):
        """The Macs, with this KVM's own marked, and what the owner may do there."""
        out = {"macs": macs()}
        login = self.headers.get("Tailscale-User-Login")
        if login and login == load("config.json", {}).get("owner"):
            app = app_registered()
            # Match the caller the same way as check_in(), never by a Mac's display name.
            device = self.headers.get("X-Forwarded-For")
            checked = load("macs.json", {}).get(device, {}).get("at") if device else None
            for m in out["macs"]:
                if "watch" in m:
                    m["watch"]["app"] = app
                    if type(checked) is int and checked:
                        m["watch"]["check_in_at"] = checked
        mine = next(m for m in out["macs"] if "action" in m)
        mine["here"] = True
        if owner:
            done = work()
            out["own_work"] = own_work(int(time.time() * 1000))
            mine.update(JOB, housesitter=housesitter(), work={"now": done["now"], "last": next(iter(done["past"]), None)})
        else:
            del mine["action"]
        return out

    def relay(self, path, request, *headers):
        """One WebSocket, byte for byte, between the phone and a socket on this KVM, until either end leaves or the phone
        has said nothing for 20 seconds (it speaks every few). kvmd lets go of every key and button when it closes."""
        self.close_connection = True
        phone = self.connection
        # On a slow link the picture is what this KVM still holds for the phone, so it holds little: with Linux's usual 4 MB, a
        # 1.5 Mbit/s link was 10 seconds behind, and 1 with this. kvmd skips to a new key frame when it can't send.
        phone.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 65536)
        phone.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as kvm:
            kvm.settimeout(20)
            phone.settimeout(20)
            try:
                kvm.connect(path)
                head = ["GET %s HTTP/1.1" % request, "Host: localhost", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13",
                        "Sec-WebSocket-Key: %s" % self.headers.get("Sec-WebSocket-Key")] + list(headers)
                kvm.sendall(("\r\n".join(head) + "\r\n\r\n").encode("utf-8"))
                heard, noted = time.monotonic(), -60
                while time.monotonic() - heard < 20:
                    if time.monotonic() - noted > 10:  # an update waits while somebody has the Mac's screen open (kvm-update.py)
                        noted = time.monotonic()
                        note_control()
                    for end in select.select([phone, kvm], [], [], 5)[0]:
                        data = end.recv(65536)
                        if not data:
                            return
                        if end is phone:
                            heard = time.monotonic()
                        (kvm if end is phone else phone).sendall(data)
            except OSError:
                pass  # the phone left, or the KVM has no such socket: the app sees it close

    def do_GET(self):
        if not self.person():
            return
        path = self.path.split("?")[0]
        if path == "/api/macs":
            owner = self.owner()
            out = dict(self.seen(owner), own={f: v for f, v in own_mac(int(time.time() * 1000)).items() if f in FACTS})
            if owner is None:
                out["error"] = IDENTITY_UNKNOWN
            return self.answer(503 if owner is None else 200, out)
        if path in ("/api/screen", "/api/hands", "/api/talk", "/api/work", "/api/asked"):
            # Only a page on another address says who it is in a plain GET, and the browser keeps the answer from any but the KVMs'.
            if path not in ("/api/talk", "/api/work", "/api/asked") and not self.from_app():
                return self.answer(403, {"error": OWNER_ONLY})
            owner = self.owner()
            if owner is None:
                return self.answer(503, {"error": IDENTITY_UNKNOWN})
            if not owner:
                return self.answer(403, {"error": OWNER_ONLY})
            if path == "/api/work":
                return self.answer(200, work())
            if path == "/api/asked":
                return self.answer(200, asked_for())
            if path == "/api/screen":
                return self.relay(VIDEO, "/ws")
            if path == "/api/hands" and HANDS:
                return self.relay(HANDS[0], "/ws?stream=0", "X-KVMD-User: %s" % HANDS[1], "X-KVMD-Passwd: %s" % HANDS[2])
            try:
                if self.path == "/api/talk?key":
                    return self.answer(200, {"key": b64(push_key()[1])})
                if self.path != "/api/talk?notice":  # a notification fetching its words, not the owner reading
                    READ[0] = time.monotonic()
                return self.answer(200, conversation())
            except (OSError, ValueError, KeyError, subprocess.SubprocessError):
                return self.answer(503, {"error": "It isn't answering. It may be restarting."})
        file = self.server.files.get(path)
        if not file:
            return self.answer(404, {"error": "no such page"})
        with open(file, "rb") as f:
            self.answer(200, f.read(), TYPES[os.path.splitext(file)[1]])

    def left(self):
        """Whether whoever asked has hung up. A KVM that stood still finds such requests waiting."""
        try:
            return bool(select.select([self.connection], [], [], 0)[0]) and self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    def do_POST(self):
        self.close_connection = True
        if not self.person():
            return
        # Control comes from a KVM's page alone; Macs check in from the command line, so any page doing that is refused.
        if self.path in ("/api/do", "/api/talk"):
            if not self.from_app():
                return self.answer(403, {"error": OWNER_ONLY})
            owner = self.owner()
            if owner is None:
                return self.answer(503, {"error": IDENTITY_UNKNOWN, "untaken": True})
            if not owner:
                return self.answer(403, {"error": OWNER_ONLY})
        elif self.path not in ("/api/check-in", "/api/asked", "/api/jobs"):
            return self.answer(404, {"error": "no such page"})
        elif self.headers.get("Origin"):
            return self.answer(403, {"error": "not from a web page"})
        elif self.path == "/api/asked" and not self.owners():
            return self.answer(403, {"error": "This KVM's owner is someone else."})
        try:
            size = int(self.headers.get("Content-Length") or 0)
            most = {"/api/asked": ASKED_MOST, "/api/jobs": 1 << 20}.get(self.path, 65536)
            body = json.loads(self.rfile.read(size), parse_constant=not_json) if 0 <= size <= most else None
            if self.path == "/api/check-in":
                # Tailscale sets X-Forwarded-For to the caller's tailnet address, whatever the client sent.
                device = self.headers.get("X-Forwarded-For", "")
                asking = isinstance(body, dict) and "asked_from" in body and body.get("takes") is True
                if asking:
                    if not self.owners():
                        return self.answer(200, {"ok": True, "asked": False})
                    body = {"name": body["asked_from"], "agent": body.get("agent"), "full": body.get("full"), "kind": body.get("kind"), "takes": True, "mac_id": body.get("mac_id")}
                wrong = check_in(body, device, here=self.here(), owner=self.owners(), asked_only=asking)
                if not wrong:
                    said = {"ok": True}
                    if body.get("house") is True:
                        watch = body.get("watch_agent") is True and self.headers.get("Tailscale-User-Login") == load("config.json", {}).get("owner")
                        said["house"] = houses(device if watch else None)
                    if body.get("takes") is True:
                        said["asked"] = self.owners()
                    return self.answer(200, said)
            elif not isinstance(body, dict):
                wrong = "the body must be an object"
            elif self.path == "/api/jobs":
                device = self.headers.get("X-Forwarded-For", "")
                if not load("macs.json", {}).get(device, {}).get("at"):
                    return self.answer(404, {"error": "This Mac has not checked in here."})
                if not self.owners():
                    return self.answer(403, {"error": "Only the owner's own Macs take jobs."})
                if isinstance(body.get("take"), str) and UUID.fullmatch(body["take"]):
                    return self.answer(*job_take(body["take"], device))
                if isinstance(body.get("id"), str) and UUID.fullmatch(body["id"]):
                    return self.answer(*job_done(body, device))
                return self.answer(200, {"job": job_for(device)})
            elif self.path == "/api/asked":
                wrong = hear_asked(body, self.headers.get("X-Forwarded-For", ""))
            elif self.path == "/api/do":
                return self.answer(200, do(body.get("op")))
            else:
                return self.answer(*say(body, self.left))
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
    HANDS.extend(json.load(sys.stdin) or [])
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
    wake()
    s.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
