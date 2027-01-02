#!/usr/bin/env python3
"""Housesitter's one background watcher, its own process (the KVM's init script starts it; the MCP server never does).

Every HOUSESITTER_WATCH_SEC (default 30) it looks at four things and wakes the agent when one of them has news, with
`ouro msg --to <agent> <message>` (the daemon queues it and wakes an ordinary turn with all of the agent's tools;
`ouro event submit` turns are scoped to the Sanctuary Butler's capability profiles, so they aren't used here):
  peer    a new message from Ouroboros in the in gist (ETag: an unchanged gist costs nothing); one over an hour old is
          only logged. Housesitter lives on every KVM and they all read this gist, so a message goes to the strand on the
          KVM of the Mac it came from, while that one is up, and otherwise to one of the others (mine_to_answer)
  sitter  the sitter's state changed, or what the screen of a Mac in trouble reads as (a healthy one locks and unlocks all
          day), or its heartbeat (status.json, rewritten every
          interval) is older than 3 intervals, or back
  mini    the Mac's own fleet heartbeat (<mac>.json in the fleet gist) is older than 15 minutes, or back
  drill   $HOUSESITTER_STATE_DIR/simulate-incident exists: one stale-heartbeat incident, marked simulated; the file is
          then renamed to simulate-incident.consumed-<time>
On ouro-v2 the watcher asks the agent's own daemon for the turn, under the event's id, so one asked for twice runs once.
On the old engine a wake starts two Node processes, about 120 MB on a KVM with under 1 GB. So one that fails is tried again after a growing
wait (30 s to 10 min), and one that `ouro` refuses (it would refuse it every time) is tried once per run of this program;
Ouroboros is told once, and watch-refused.json keeps the reason until a wake gets through.
On ouro-v2 it also looks at the app on this KVM (device/page.py) and tells the agent's daemon whether it works, every APP_SEC and in a
thread of its own, so that no wait for GitHub makes a working app look dead. `ouro-v2 doctor` counts the app as a way for people to
reach the agent for as long as it hears that. Nothing here starts the app or shares it again: the sitter does.
Each tick it also flushes whatever peer messages are still queued (peer.flush_if_due): sends go out at once, so the
queue holds only what GitHub's rate limit made wait, and it goes when GitHub allows.

It remembers what it has woken the agent for in watch-seen.json and watch-state.json, and only reads peer-seen.json
(peer_inbox's), so a message the agent hasn't read is never hidden from it. One line on stdout per event.

    python3 watch.py [--once]
"""
import glob
import http.client
import json
import os
import re
import shlex
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import peer  # noqa: E402

MINI_STALE_MIN = 15
WOKEN_MAX = 500
PEER_STALE_SEC = 3600  # an older message is logged, not delivered: by then it describes a past that has moved on
WAKE_WAIT_MAX_SEC = 600
LEFT_SEC = 600  # how long a message left to another strand is looked at again: a KVM still up by then has long had it
APP = "Housesitter"  # the app's name in `ouro-v2 doctor`, the same on every KVM
APP_PORT, APP_HTTPS_PORT = 8787, 8443  # page.py's
APP_SEC = 30  # the daemon counts what it heard for 3 minutes
# The `code:` lines of an `ouro` refusal that trying again cannot change.
REFUSED = re.compile(r"^code: (needs-\S+|\S*invalid\S*)$", re.M)


def env(name, default):
    return peer.env(name, default)


def strands(run=subprocess.run):
    """The KVMs Housesitter lives on and is up on, by the notes its copies on ouro-v2 leave each other: {name: is this one}. None when
    it can't be told, as on the old engine, which runs on one KVM only."""
    try:
        r = run(["ouro-v2", "doctor", "--bundle", os.path.dirname(agent_state().rstrip("/")), "--json"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60)
        return {c["name"]: c["here"] for c in json.loads(r.stdout)["data"]["copies"] if c.get("alive") and not c.get("stopped")}
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def one_line(text, limit=240):
    t = " ".join(str(text).split())
    return t if len(t) <= limit else t[: limit - 1] + "…"


def safe_id(s):
    return re.sub(r"[^A-Za-z0-9._-]+", "-", str(s)).strip("-")[:150] or "event"


def agent_state():
    return env("HOUSESITTER_AGENT_STATE", "/userdata/ouro/home/AgentBundles/Housesitter.ouro/state")


def on_v2():
    """Whether the agent lives on ouro-v2, also while that is down: the old engine must never start beside it."""
    return os.path.exists(os.path.join(agent_state(), "ouro.db"))


def ask_v2(path, body):
    """A request to the agent's own daemon, whose address and key change when it starts."""
    with open(os.path.join(agent_state(), "daemon.json")) as f:
        at = json.load(f)
    return urllib.request.Request("http://%s%s" % (at["addr"], path), data=json.dumps(body).encode("utf-8"),
                                  headers={"Authorization": "Bearer " + at["token"], "Content-Type": "application/json"})


def app_fault(run=subprocess.run):
    """Why a phone can't open the app on this KVM, and what to do there, as far as the KVM can tell. None when nothing is wrong."""
    page = http.client.HTTPConnection("127.0.0.1", APP_PORT, timeout=10)
    try:
        page.request("GET", "/")
        got = page.getresponse()
        # Without a name from Tailscale the app turns everyone away, in its own words.
        if got.status != 403 or not json.loads(got.read(1000))["error"].startswith("Open this page over Tailscale"):
            return "something else answers on port %d, where its page should be" % APP_PORT
    except (ValueError, KeyError, TypeError, AttributeError):
        return "something else answers on port %d, where its page should be" % APP_PORT
    except (OSError, http.client.HTTPException) as e:
        return "its page doesn't answer on this KVM (%s). The sitter starts it: see whether the sitter runs, and page.log beside it" % (one_line(e, 80) or type(e).__name__)
    finally:
        page.close()
    home = env("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")
    try:
        with open(os.path.join(home, "config.json")) as f:
            owner = json.load(f).get("owner")
    except (OSError, ValueError, AttributeError):
        owner = None
    if not owner:
        return "the app lets nobody write, because no owner can be read from %s/config.json. `housesitter adopt`, on a Mac signed in to the owner's Tailscale, sets one" % home
    # The init script that starts this may have a shorter PATH than the sitter's (device/S99housesitter).
    path = dict(os.environ, PATH=os.environ.get("PATH", "") + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")

    def tailscale(*args):
        r = run(["tailscale"] + list(args), env=path, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
        return json.loads(r.stdout)
    try:
        net = tailscale("status", "--json", "--peers=false")
        if net["BackendState"] != "Running":
            return "Tailscale on this KVM isn't connected (it says %s), so no phone reaches the app" % one_line(net["BackendState"], 40)
        if (net.get("Self") or {}).get("Online") is False:
            return "this KVM has lost its connection to Tailscale, so no phone reaches the app"
        # A share belongs to the name the KVM had when it was made, and leads nowhere once the KVM is renamed.
        address = "%s:%d" % (net["Self"]["DNSName"].rstrip("."), APP_HTTPS_PORT)
        site = (tailscale("serve", "status", "--json").get("Web") or {}).get(address) or {}
        if ((site.get("Handlers") or {}).get("/") or {}).get("Proxy") == "http://127.0.0.1:%d" % APP_PORT:
            return None
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as e:
        return "can't tell whether phones reach it: asking `tailscale` on this KVM failed (%s)" % type(e).__name__
    return "Tailscale on this KVM doesn't share its page under the KVM's name. To share it, run there: tailscale serve --bg --https=%d http://127.0.0.1:%d" % (APP_HTTPS_PORT, APP_PORT)


def last_turn_ms(previous):
    """Keep the last observed settled turn. A wake only queues work, and a reply can be sent mid-turn."""
    root = agent_state()
    paths = glob.glob(os.path.join(root, "daemon", "logs", "*.ndjson")) + glob.glob(os.path.join(root, "logs", "*", "*.ndjson"))
    for path in paths:
        try:
            with open(path, "rb") as f:
                # These logs can be hundreds of MB on a device with less than a GB of memory.
                f.seek(max(0, os.fstat(f.fileno()).st_size - 65536))
                lines = f.read(65536).splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            if b"engine.turn_summary" not in line:
                continue
            try:
                rec = json.loads(line)
                if rec.get("event") == "engine.turn_summary" and rec["meta"].get("outcome") == "settled":
                    ts = peer.parse_iso(rec["ts"])
                    if ts is not None:
                        previous = max(previous or 0, int(ts * 1000))
                        break
            except (KeyError, AttributeError, TypeError, ValueError, OverflowError):
                continue
    return previous


class Watcher:
    def __init__(self, clock=time.time, run=subprocess.run, out=None):
        self.clock, self.run = clock, run
        self.out = out or (lambda line: (sys.stdout.write(line + "\n"), sys.stdout.flush()))
        self.dir = peer.state_dir()
        self.state_path = os.path.join(self.dir, "watch-state.json")
        self.woken_path = os.path.join(self.dir, "watch-seen.json")
        self.refused_path = os.path.join(self.dir, "watch-refused.json")
        self.backoff = {}
        self.last_wake = None
        self.refused = set()
        self.wake_fails, self.wake_after = 0, 0
        self.turn_ended = None
        self.app, self.app_doubt = None, False

    # ---------- memory ----------

    def load(self):
        st = peer.read_json(self.state_path, {})
        return st if isinstance(st, dict) else {}

    def save(self, st):
        peer.write_json(self.state_path, st)

    def say(self, **kv):
        self.out(json.dumps(dict({"at": peer.iso(self.clock())}, **kv)))

    # ---------- waking the agent ----------

    def wake(self, source, etype, eid, summary, payload):
        if self.clock() < self.wake_after or self.refused & {eid, summary}:
            return False
        key = {eid, summary}  # a sitter event's id changes with every look; its summary doesn't
        d = os.path.join(self.dir, "events")
        os.makedirs(d, exist_ok=True)
        eid = safe_id(eid)
        path = os.path.join(d, "%s.json" % eid)
        peer.write_json(path, dict(payload, source=source, type=etype, id=eid, at=peer.iso(self.clock())))
        text = (payload.get("message") or {}).get("text") if source == "peer" else None
        message = "[housesitter watch] %s %s (%s): %s Details: %s" % (source, etype, eid, text or one_line(summary) or etype, path)
        m = re.match(r"^\[planned drill: ([^\]]+)\]", text or "")
        drill = peer.drill_label(self.clock()) or (m and m.group(1))
        if drill:
            message += " " + peer.drill_note(drill)
        because = "Ari set this watcher up to tell you when something it watches changes. It saw: %s" % one_line(summary)
        cmd = shlex.split(env("HOUSESITTER_OURO_BIN", "ouro")) + ["msg", "--to", env("HOUSESITTER_AGENT", "housesitter"), message, "--why", because]
        try:
            if on_v2():
                ok, why = self.turn(eid, message, because)
            else:
                r = self.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
                ok, why = r.returncode == 0, (r.stderr or b"").decode("utf-8", "replace").strip()[-400:]
        except subprocess.TimeoutExpired:
            ok, why = self.queued(eid), "it took over a minute, and the message isn't in the agent's inbox"
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as e:
            ok, why = False, str(e)[:200]
        if ok:
            self.last_wake = int(self.clock() * 1000)
            self.wake_fails = 0
            if os.path.exists(self.refused_path):
                os.remove(self.refused_path)
        elif REFUSED.search(why):
            self.refused |= key
            self.tell_refused(why)
        else:
            self.wake_fails += 1
            self.wake_after = self.clock() + min(WAKE_WAIT_MAX_SEC, 30 * 2 ** min(self.wake_fails - 1, 10))
        self.say(event="wake", source=source, type=etype, id=eid, summary=one_line(summary), ok=ok, **({} if ok else {"error": why}))
        return ok

    def turn(self, eid, message, because, settle=5):
        """Ask ouro-v2 for the turn, with all of his tools, as `ouro msg` gives him: with less trust ouro-v2 runs commands only in a
        sandbox, which this KVM's kernel doesn't have. Its answer comes when the turn has ended, so one that says nothing for a few seconds has begun,
        and the daemon goes on with it by itself, also through a restart."""
        ask = ask_v2("/v1/conversations/housesitter-watch/messages",
                     {"message": message, "inbound_key": eid, "trust": "family", "claimed_name": "housesitter watch", "caller_why": because})
        said = []

        def wait():
            try:
                with urllib.request.urlopen(ask) as r:
                    status = json.load(r).get("status")
                if status == "completed":
                    self.turn_ended = int(self.clock() * 1000)
                said.append("" if status in ("completed", "duplicate", "in_progress") else "its turn ended as %s" % status)
            except urllib.error.HTTPError as e:
                said.append("ouro-v2 answered %d: %s" % (e.code, e.read(300).decode("utf-8", "replace")))
            except Exception as e:  # noqa: BLE001 - the daemon isn't there; the next look tries again
                said.append(str(e) or type(e).__name__)
        t = threading.Thread(target=wait, daemon=True)
        t.start()
        t.join(settle)
        return (not said or not said[0]), said[0] if said else ""

    def queued(self, eid):
        """`ouro msg` queues the message first, then waits for the agent to start, which can take minutes on a KVM. Sending
        one that is queued again delivers it twice. When this can't tell, it says no: twice is better than never."""
        inbox = env("HOUSESITTER_INBOX", "/userdata/ouro/home/.ouro-cli/daemon/messages/%s-inbox.jsonl" % env("HOUSESITTER_AGENT", "housesitter"))
        try:
            with open(inbox, "rb") as f:
                f.seek(max(0, os.fstat(f.fileno()).st_size - 262144))
                return ("(%s): " % eid).encode("utf-8") in f.read()
        except OSError:
            return False

    def tell_refused(self, why):
        if peer.read_json(self.refused_path, None):
            return
        try:
            peer.send("Housesitter can't be woken: the ouro on its KVM refuses the watcher's messages (%s). Your messages reach "
                      "the KVM but not the agent. Fix plugins/housesitter/watch.py in ourostack/housesitter, then update it on the KVM." % one_line(why))
            peer.write_json(self.refused_path, {"at": peer.iso(self.clock()), "why": why})
        except Exception as e:  # noqa: BLE001 - the next refusal tries again
            self.say(event="error", source="wake", error=one_line("%s: %s" % (type(e).__name__, e), 300))

    # ---------- the four things it watches ----------

    def whose(self, m):
        """Which strand answers a message: "mine", "another's", "answered", or "unknown" when who else is up can't be told now. The one whose cables reach the Mac it came from comes
        first; with that KVM down, the first of those that are up."""
        host = str(m.get("from") or "").rpartition("@")[2].lower()
        host = host[:-len(".local")] if host.endswith(".local") else host
        if not on_v2():
            return "mine"
        if m["id"] in peer.answers(peer.messages(peer.get_gist(env("HOUSESITTER_PEER_OUT", peer.H_TO_O))[2])):
            return "answered"  # also for its own Mac: another had it while this KVM was away
        if host == env("HOUSESITTER_MAC", "aris-mac-mini").lower():
            return "mine"
        up = strands(self.run)
        if not up:
            return "unknown"
        first = next((name for name in up if name.lower() == host + "-kvm"), min(up, default=None))
        return "mine" if up.get(first) else "another's"

    def watch_peer(self, st):
        self.take_messages(st)
        if on_v2():
            self.answered_elsewhere(st)

    def answered_elsewhere(self, st):
        """A message that waits here may have had another strand's answer, which only the out gist shows."""
        owed = sorted(mid for mid, at in st["peer_requests"].items() if at is not None)
        known = st.get("peer_answers") or {}
        if not owed:
            return
        status, etag, gist = peer.get_gist(env("HOUSESITTER_PEER_OUT", peer.H_TO_O), known.get("etag") if known.get("owed") == owed else None)
        if status == 304:
            return
        given = peer.answers(peer.messages(gist))
        st["peer_requests"].update({mid: None for mid in owed if mid in given})
        st["peer_answers"] = {"owed": owed, "etag": etag}

    def take_messages(self, st):
        checked = int(self.clock() * 1000)
        status, etag, gist = peer.get_gist(env("HOUSESITTER_PEER_IN", peer.O_TO_H), st.get("peer_etag") if "agent" in st else None)
        requests = st.setdefault("peer_requests", {})
        st["peer_checked_at"] = checked
        if status == 304:
            return
        messages = peer.messages(gist)
        # Keep answered IDs while the message is still in the inbox. Reading or waking isn't an answer.
        current = {m["id"]: m["text"].startswith("[planned drill: ") for m in messages if not m.get("re") and isinstance(m["id"], str)}
        st["peer_requests"] = {mid: at for mid, at in requests.items() if at is not None or mid in current}
        # The sitter holds "has not replied" only for a drill marked on this KVM. One it doesn't know of is owed no answer.
        held = peer.drill_label(self.clock())
        for mid, drill in current.items():
            st["peer_requests"].setdefault(mid, None if drill and not held else checked)
        read = set(peer.read_json(os.path.join(self.dir, "peer-seen.json"), []) or [])
        woken = peer.read_json(self.woken_path, [])
        woken = woken if isinstance(woken, list) else []
        missed = False
        left = {}
        for m in messages:
            if m["id"] in woken or m["id"] in read and not on_v2():
                continue
            sent = peer.parse_iso(m.get("at"))
            if sent is not None and self.clock() - sent > PEER_STALE_SEC:
                self.say(event="stale", source="peer", id="peer-%s" % m["id"], sent=m["at"], summary=one_line(m["text"]))
                woken.append(m["id"])
                if m["id"] in st["peer_requests"]:
                    st["peer_requests"][m["id"]] = None  # never delivered, so no answer is owed
                continue
            looked = (st.get("peer_left") or {}).get(m["id"], 0)
            fresh = self.clock() - looked < 60
            whose = "looked at just now" if fresh else self.whose(m)
            if whose != "mine":
                st["peer_requests"].pop(m["id"], None)  # no answer is owed from here
                if whose == "answered" or whose == "another's" and sent is not None and self.clock() - sent > LEFT_SEC:
                    woken.append(m["id"])
                    if m["id"] in current:
                        st["peer_requests"][m["id"]] = None  # kept, or the next look at the inbox would count it as waiting here
                else:
                    left[m["id"]] = looked if fresh else self.clock()
                continue
            if m["id"] in read and not looked:  # he read it himself; one left to another strand he may have read long ago
                woken.append(m["id"])
                continue
            if self.wake("peer", "message", "peer-%s" % m["id"], "Ouroboros: %s" % m["text"],
                         {"kind": "peer-message", "message": m, "read_with": "peer_inbox", "reply_with": "peer_send with re=%s" % m["id"]}):
                woken.append(m["id"])
            else:
                missed = True
                if looked:
                    left[m["id"]] = 1  # still one he took over, and due for another look at once
        peer.write_json(self.woken_path, woken[-WOKEN_MAX:])
        # A wake that failed is tried again next time, and so is a message left to another strand, until it has been answered.
        st["peer_left"] = left
        st["peer_etag"] = None if missed or left else etag

    def reply_sample(self, st):
        sample = dict(st.get("agent") or {})
        requests = st["peer_requests"]
        # Only a successful PATCH writes a sent record. Read new receipts even on an inbox 304.
        try:
            with open(os.path.join(self.dir, "peer-log.jsonl"), "rb") as f:
                stat = os.fstat(f.fileno())
                offset = st.get("receipt_offset", 0)
                if st.get("receipt_inode") == stat.st_ino and offset <= stat.st_size:
                    f.seek(offset)
                st["receipt_inode"] = stat.st_ino
                while True:
                    st["receipt_offset"] = f.tell()
                    line = f.readline()
                    if not line.endswith(b"\n"):
                        break
                    try:
                        rec = json.loads(line)
                        msg = rec.get("msg") or {}
                        if rec.get("dir") != "sent" or not isinstance(msg.get("re"), str):
                            continue
                        ts = peer.parse_iso(rec.get("logged"))
                        # The agent may have read and answered a new message between two polls.
                        if msg["re"] in requests or (ts is not None and ts * 1000 >= st["peer_checked_at"] - 1000):
                            requests[msg["re"]] = None
                        if ts is not None:
                            # The watcher can deliver a queued reply long after the agent that wrote it stopped.
                            created = peer.parse_iso(msg.get("at"))
                            sample["last_reply_created_at"] = int(created * 1000) if created is not None else None
                            sample["last_reply_at"] = int(ts * 1000)
                    except (AttributeError, TypeError, ValueError, OverflowError):
                        continue
        except FileNotFoundError:
            pass
        waiting = [at for at in requests.values() if at is not None]
        sample.update(checked_at=st["peer_checked_at"], pending=len(waiting), oldest_at=min(waiting, default=None),
                      last_wake_at=self.last_wake or sample.get("last_wake_at"),
                      last_turn_at=self.turn_ended or last_turn_ms(sample.get("last_turn_at")))
        st["agent"] = sample

    def watch_outbox(self, st):
        r = peer.flush_if_due(ts=self.clock())
        if r.get("sent"):
            self.say(event="flush", sent=r["sent"], queued=r.get("queued", 0), pruned=len(r.get("pruned") or []))

    def watch_sitter(self, st):
        path = os.path.join(env("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter"), "status.json")
        now = self.clock()
        try:
            mtime = os.stat(path).st_mtime
            status = peer.read_json(path, None)
        except OSError:
            mtime, status = None, None
        status = status if isinstance(status, dict) else {}
        interval = int(status.get("interval_sec") or 60)
        age = None if mtime is None else int(now - mtime)
        stale = age is None or age > 3 * interval
        prev = st.get("sitter_stale")
        if stale and prev is not True:
            what = "no status.json at %s" % path if age is None else "its status.json is %d s old (every %d s normally)" % (age, interval)
            if self.wake("sitter", "heartbeat-stale", "sitter-stale-%d" % int(mtime or now), "The sitter has gone quiet: %s" % what,
                         {"kind": "sitter-heartbeat", "stale": True, "age_sec": age, "interval_sec": interval, "file": path}):
                st["sitter_stale"] = True
            return
        if not stale and prev is True:
            if self.wake("sitter", "heartbeat-back", "sitter-back-%d" % int(mtime), "The sitter is writing its status again (%d s old)" % age,
                         {"kind": "sitter-heartbeat", "stale": False, "age_sec": age, "interval_sec": interval, "status": status}):
                st["sitter_stale"] = False
        elif not stale:
            st["sitter_stale"] = False
        if stale or not status.get("state"):
            return  # a half-written status.json is read again next time
        seen = [status.get("state"), (status.get("obs") or {}).get("screen")]
        last = st.get("sitter_seen")
        if seen == last:
            return
        if seen[0] == "healthy" and (last is None or last[0] == "healthy"):
            st["sitter_seen"] = seen  # a healthy Mac at the first look, or one that locked or unlocked, is not news
            return
        summary = "The sitter says %s, the screen reads as %s%s" % (seen[0], seen[1], "" if last is None else " (was %s, %s)" % tuple(last))
        if self.wake("sitter", "state-changed", "sitter-%s-%s-%s" % (seen[0], seen[1], status.get("at") or int(mtime)), summary,
                     {"kind": "sitter-state", "was": last, "now": seen, "status": status}):
            st["sitter_seen"] = seen

    def watch_mini(self, st):
        mac = env("HOUSESITTER_MAC", "aris-mac-mini")
        if os.environ.get("HOUSESITTER_FLEET_GIST") == "none":
            return  # this Mac keeps no heartbeat there; the sitter and the app's own check-in watch it
        status, etag, gist = peer.get_gist(env("HOUSESITTER_FLEET_GIST", "ded3f1d37c2a756becc3333b0e4276b4"), st.get("fleet_etag"))
        if status != 304:
            f = ((gist or {}).get("files") or {}).get("%s.json" % mac)
            try:
                rec = json.loads(peer.file_content(f) or "") if f else None
            except ValueError:
                rec = None
            st["fleet_at"] = rec.get("at") if isinstance(rec, dict) else None
            st["fleet_etag"] = etag
        at = peer.parse_iso(st.get("fleet_at"))
        age = None if at is None else round((self.clock() - at) / 60.0, 1)
        stale = age is None or age > MINI_STALE_MIN
        prev = st.get("mini_stale")
        tag = re.sub(r"\D", "", str(st.get("fleet_at") or ""))[:14] or "none"
        if stale and prev is not True:
            if self.wake("mini", "heartbeat-stale", "mini-stale-%s" % tag,
                         "%s's heartbeat is stale: %s" % (mac, "none in the fleet gist" if age is None else "last written %s min ago (%s)" % (age, st.get("fleet_at"))),
                         {"kind": "mini-heartbeat", "mac": mac, "stale": True, "heartbeat_at": st.get("fleet_at"), "age_min": age}):
                st["mini_stale"] = True
        elif not stale and prev is True:
            if self.wake("mini", "heartbeat-back", "mini-back-%s" % tag, "%s's heartbeat is back (%s min old)" % (mac, age),
                         {"kind": "mini-heartbeat", "mac": mac, "stale": False, "heartbeat_at": st.get("fleet_at"), "age_min": age}):
                st["mini_stale"] = False
        elif not stale:
            st["mini_stale"] = False

    def watch_drill(self, st):
        path = os.path.join(self.dir, "simulate-incident")
        if not os.path.exists(path):
            return
        try:
            with open(path) as f:
                note = f.read(2000).strip()
        except OSError:
            note = ""
        ts = peer.stamp(self.clock())
        mac = env("HOUSESITTER_MAC", "aris-mac-mini")
        summary = ("DRILL: %s's heartbeat is stale (simulated). Run it end to end like a real incident, "
                   "saying \"drill\" in everything you send." % mac) + (" Note: %s" % note if note else "")
        if self.wake("mini", "heartbeat-stale", "mini-simulated-%s" % ts, summary,
                     {"kind": "mini-heartbeat", "mac": mac, "stale": True, "simulated": True, "note": note,
                      "how": "a drill: sitter_status with simulate \"stale-heartbeat\" answers the same way; nothing on the Mac changed"}):
            os.rename(path, "%s.consumed-%s" % (path, ts))

    # ---------- the app ----------

    def tell_app(self):
        """Tell the agent's daemon whether the app on this KVM works. One without the app has nothing to tell."""
        if not on_v2() or not os.path.exists(os.path.join(env("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter"), "page.py")):
            return
        why = app_fault(self.run)
        first, self.app_doubt = bool(why) and not self.app_doubt, bool(why)
        if first:
            return  # the sitter may be starting the page again; what was last said still counts until the next look
        now = {"works": False, "why": why} if why else {"works": True}
        try:
            with urllib.request.urlopen(ask_v2("/v1/apps/" + APP, now), timeout=10):
                pass
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return  # an ouro-v2 from before it heard of apps
            now = {"error": "ouro-v2 answered %d: %s" % (e.code, one_line(e.read(300).decode("utf-8", "replace")))}
        except (OSError, ValueError, KeyError, http.client.HTTPException) as e:
            now = {"error": one_line(e) or type(e).__name__}  # the daemon isn't there; the next look tells it
        if now != self.app:
            self.app = now
            self.say(event="app", **now)

    def keep_telling(self):
        while True:
            try:
                self.tell_app()
            except Exception as e:  # noqa: BLE001 - a fault in one look never ends the next
                try:
                    self.say(event="error", source="app", error=one_line("%s: %s" % (type(e).__name__, e), 300))
                except Exception:  # noqa: BLE001 - nor does a log on a full disk
                    pass
            time.sleep(APP_SEC)

    # ---------- the loop ----------

    def tick(self):
        st = self.load()
        for name in ("drill", "peer", "outbox", "sitter", "mini"):
            b = self.backoff.get(name) or {"fails": 0, "until": 0}
            if self.clock() < b["until"]:
                continue
            try:
                getattr(self, "watch_" + name)(st)
                self.backoff.pop(name, None)
            except Exception as e:  # noqa: BLE001 - one bad source never stops the others
                b["fails"] += 1
                wait = min(600, int(env("HOUSESITTER_WATCH_SEC", "30")) * (2 ** b["fails"]))
                b["until"] = self.clock() + wait
                self.backoff[name] = b
                self.say(event="error", source=name, error=one_line("%s: %s" % (type(e).__name__, e), 300), retry_in_sec=wait)
            self.save(st)
        if "peer_checked_at" in st:
            try:
                self.reply_sample(st)
                self.save(st)
            except (OSError, ValueError, TypeError) as e:
                self.say(event="error", source="replies", error=type(e).__name__)
        return st


def main(argv):
    extra = [a for a in argv if a != "--once"]
    if extra:
        sys.stderr.write("watch.py: %s: there is no %s; its only flag is --once. Fix: python3 watch.py [--once].\n" % ("flags", extra[0]))
        return 2
    w = Watcher()
    w.say(event="start", every_sec=int(env("HOUSESITTER_WATCH_SEC", "30")), agent=env("HOUSESITTER_AGENT", "housesitter"))
    if "--once" not in argv:
        threading.Thread(target=w.keep_telling, daemon=True).start()
    while True:
        w.tick()
        if "--once" in argv:
            return 0
        time.sleep(int(env("HOUSESITTER_WATCH_SEC", "30")))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
