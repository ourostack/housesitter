"""Planned work on Housesitter himself, marked on this KVM for as long as it lasts. set-up.sh and way-back.sh run this, and
`housesitter strand` asks it what waits before it begins. While drill.json says work is going on, the sitter holds "has not
replied", and the peer link labels what is sent.

    drill.py <state folder> waiting                       say if a message already waits for his answer
    drill.py <state folder> start <label> <minutes>       mark it; a longer drill somebody else set still runs its time
    drill.py <state folder> end <exit status of the work> take the mark off
"""
import datetime
import json
import os
import sys
import time

OURS = "ouro-agent"
ANSWER_MIN = 5  # after work that succeeded, what waited meanwhile gets this long to be answered
FRESH_MS = 180000  # as the sitter's REPLY_FRESH_MS


def read(name):
    try:
        with open(os.path.join(root, name)) as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def write(d):
    path = os.path.join(root, "drill.json")
    with open(path + ".new", "w") as f:
        json.dump(d, f)
    os.replace(path + ".new", path)


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def ends(d):
    try:
        t = datetime.datetime.fromisoformat(str(d["until"]).replace("Z", "+00:00"))
        return (t if t.tzinfo else t.replace(tzinfo=datetime.timezone.utc)).timestamp()
    except (KeyError, TypeError, ValueError, OverflowError):
        return 0


def waiting(now):
    agent = read("watch-state.json").get("agent")
    if not isinstance(agent, dict):
        return ""
    pending, oldest, checked = (agent.get(k) for k in ("pending", "oldest_at", "checked_at"))
    if type(checked) is not int or not 0 <= now * 1000 - checked <= FRESH_MS:
        return "whether a message already waits for his answer can't be told: his watcher hasn't looked in the last 3 minutes"
    if type(pending) is not int or pending < 1:
        return ""
    since = ", the oldest for %d min" % ((now * 1000 - oldest) // 60000) if type(oldest) is int else ""
    return "already waiting for his answer: %d message%s%s. If that is still so once this is over, the sitter tells the owner" % (pending, "" if pending == 1 else "s", since)


root, what = sys.argv[1:3]
now = time.time()
if what == "waiting":
    said = waiting(now)
    if said:
        print(said)
elif what == "start":
    before = read("drill.json")
    if before.get("by") == OURS:
        before = before.get("before") or {}  # an earlier run was cut off
    until = max(now + float(sys.argv[4]) * 60, ends(before))
    write(dict({"label": sys.argv[3], "from": iso(now), "until": iso(until), "by": OURS}, **({"before": before} if ends(before) > now else {})))
elif what == "end":
    d = read("drill.json")
    if d.get("by") == OURS:  # else somebody has marked work of their own since
        before = d.pop("before", None) or {}
        agent = read("watch-state.json").get("agent")
        pending = isinstance(agent, dict) and agent.get("pending")
        grace = ANSWER_MIN * 60 if sys.argv[3] == "0" and pending else 0
        write(before if ends(before) > now + grace else dict(d, until=iso(now + grace)))
