"""The peer link between Housesitter (on the KVM) and Ouroboros (on the Mac): free text through two secret gists.

Each message is one immutable gist file, <UTC yyyymmddTHHMMSSZ>-<8 hex>.json, holding
{"v": 1, "id", "at", "from", "to", "text", "re"?}. Reading GETs the in gist with an ETag (304: nothing new) and returns
the messages not yet in the seen-set, oldest first.

No cap and no batching of our own (the owner, 2026-11-19: "set no caps unless there is some fundamental limit"): a
message goes into a durable queue (peer-outbox.jsonl) and out at once, everything queued, with the deletion of the out
gist's files older than 24 hours, in one PATCH. The only limit is GitHub's: when it answers a write with a rate limit
(429, or 403 with Retry-After, x-ratelimit-reset or "rate limit" in its message), the messages stay queued, the wait is
logged (peer-wait in peer-log.jsonl) and nothing is written until then. send flushes; watch.py and inbox flush whatever
is still queued.

    python3 peer.py send <text> [--re <id>] [--to <name>] [--now]
    python3 peer.py inbox [--peek]
    python3 peer.py flush [--now]

Env: HOUSESITTER_PEER_IN, HOUSESITTER_PEER_OUT (gist ids), HOUSESITTER_STATE_DIR (queue, seen-set, ETag, log),
HOUSESITTER_TOKEN_FILE or GH_TOKEN / GITHUB_TOKEN, HOUSESITTER_GITHUB_API (tests). HOUSESITTER_PEER_FLUSH_SEC and
HOUSESITTER_PEER_MAX_PER_HOUR are no longer read. Python 3 standard library only.
"""
import datetime
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

O_TO_H = "d10a53ca03a65b26aa2a4bbb96cec03d"  # Ouroboros writes, Housesitter reads
H_TO_O = "94a9ee97baab459bb32a37d6dbb7c52d"  # Housesitter writes, Ouroboros reads
KEEP_SEC = 24 * 3600
SEEN_MAX = 500
NAME_RE = re.compile(r"^(\d{8}T\d{6}Z)-([0-9a-f]{8})\.json$")
USER_AGENT = "housesitter-peer"
clock = time.time  # tests replace it


def env(name, default):
    v = os.environ.get(name)
    return v if v else default


def state_dir():
    d = env("HOUSESITTER_STATE_DIR", "/userdata/ouro/housesitter")
    os.makedirs(d, exist_ok=True)
    return d


def api():
    return env("HOUSESITTER_GITHUB_API", "https://api.github.com").rstrip("/")


def token():
    try:
        with open(env("HOUSESITTER_TOKEN_FILE", "/userdata/ouro/secrets/github-token")) as fh:
            t = fh.read().strip()
        if t:
            return t
    except OSError:
        pass
    return os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or None


def read_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, value):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump(value, f)
    os.replace(tmp, path)


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text):
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def stamp(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def parse_iso(s):
    """An ISO 8601 time (JavaScript's toISOString or ours) as a Unix time, or None. No zone means UTC."""
    try:
        d = datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None
    return (d if d.tzinfo else d.replace(tzinfo=datetime.timezone.utc)).timestamp()


def log(entry):
    with open(os.path.join(state_dir(), "peer-log.jsonl"), "a") as f:
        f.write(json.dumps(dict(entry, logged=iso(time.time()))) + "\n")


def file_time(name):
    m = NAME_RE.match(name)
    if not m:
        return None
    return datetime.datetime.strptime(m.group(1), "%Y%m%dT%H%M%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()


class GitHubError(RuntimeError):
    """A GitHub answer of 300 or more: its HTTP status, and the Retry-After and x-ratelimit-reset it sent."""

    def __init__(self, message, status, retry_after=None, reset=None, remaining=None):
        RuntimeError.__init__(self, message)
        self.status, self.retry_after, self.reset, self.remaining = status, retry_after, reset, remaining


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def rate_limited_until(e, now):
    """When GitHub's rate limit lets us write again (s), for an error from a write; None when it isn't a rate limit
    (GitHub sends x-ratelimit-reset on every answer, so that alone says nothing). Its Retry-After first, then
    x-ratelimit-reset (epoch seconds) when none remain, else a minute (GitHub's advice for a secondary limit)."""
    if not isinstance(e, GitHubError):
        return None
    if not (e.status == 429 or (e.status == 403 and (e.retry_after is not None or e.remaining == 0 or "rate limit" in str(e).lower()))):
        return None
    at = now + e.retry_after if e.retry_after is not None else e.reset if e.remaining == 0 and e.reset is not None else now + 60
    return max(at, now + 1)


def request(method, url, body=None, etag=None, timeout=20, raw=False):
    """One GitHub request: (status, etag, parsed body, or text when raw). A 304 is (304, etag, None)."""
    headers = {"Accept": "application/vnd.github+json", "User-Agent": USER_AGENT, "X-GitHub-Api-Version": "2022-11-28"}
    t = token()
    if t:
        headers["Authorization"] = "Bearer " + t
    if etag:
        headers["If-None-Match"] = etag
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            text = r.read().decode("utf-8")
            return r.status, r.headers.get("ETag"), (text if raw else (json.loads(text) if text else None))
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            if e.code != 304:
                detail = json.loads(e.read().decode("utf-8")).get("message", "")
        except Exception:  # noqa: BLE001
            pass
        finally:
            e.close()
        if e.code == 304:
            return 304, etag, None
        hdr = e.headers or {}
        raise GitHubError("GitHub %s %s -> HTTP %d%s" % (method, url.split("?")[0], e.code, (": " + detail) if detail else ""), e.code,
                          _int(hdr.get("Retry-After")), _int(hdr.get("X-RateLimit-Reset")), _int(hdr.get("X-RateLimit-Remaining")))
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise RuntimeError("GitHub %s %s: %s" % (method, url.split("?")[0], e))


def get_gist(gist_id, etag=None):
    return request("GET", "%s/gists/%s" % (api(), gist_id), etag=etag)


def file_content(f):
    """A gist file's content. GitHub truncates large files in the gist response; then the whole file is at raw_url."""
    if f.get("truncated") and f.get("raw_url"):
        return request("GET", f["raw_url"], raw=True)[2]
    return f.get("content")


def messages(gist):
    """Every well-formed message in a gist, oldest first. A file that isn't one is skipped, never fatal."""
    out = []
    for name, f in sorted(((gist or {}).get("files") or {}).items()):
        if not NAME_RE.match(name) or not isinstance(f, dict):
            continue
        try:
            m = json.loads(file_content(f) or "")
        except (ValueError, RuntimeError):
            continue
        if isinstance(m, dict) and m.get("id") and m.get("at") and isinstance(m.get("text"), str):
            m["file"] = name
            out.append(m)
    out.sort(key=lambda m: (str(m.get("at")), m["file"]))
    return out


def stale_files(gist, now, keep_sec=KEEP_SEC):
    files = (gist or {}).get("files") or {}
    return sorted(n for n in files if file_time(n) is not None and now - file_time(n) > keep_sec)


def drill_label(now=None):
    """The planned drill running now (drill.json beside the peer state: {"label", "until"}), or None. While one runs,
    everything sent on the link starts with "[planned drill: <label>]", so it never reaches Ari as a real incident."""
    d = read_json(os.path.join(state_dir(), "drill.json"), None)
    now = time.time() if now is None else now
    try:
        if isinstance(d, dict) and d.get("label") and parse_iso(d["until"]) > now:
            return str(d["label"])
    except (KeyError, TypeError, ValueError):
        pass
    return None


def drill_text(text, label):
    return "[planned drill: %s] %s" % (label, text) if label and not text.startswith("[planned drill") else text


def drill_note(label):
    return ('This is a planned drill (%s): handle it for real, but say "planned drill (%s)" in anything you report, '
            "and don't relay it to Ari as an incident." % (label, label))


def me():
    """This strand of Housesitter: the KVM it lives on is named for the Mac on its cables."""
    return env("HOUSESITTER_PEER_NAME", "housesitter@comet")


def new_message(text, to="ouroboros", re_id=None, sender=None, now=None, do=None):
    now = time.time() if now is None else now
    mid = uuid.uuid4().hex[:8]
    msg = {"v": 1, "id": mid, "at": iso(now), "from": sender or me(), "to": to, "text": text}
    if re_id:
        msg["re"] = re.sub(r"^peer-(?=[0-9a-f]{8}$)", "", re_id)  # the watcher's event for a message is named peer-<id>
    if do:
        msg["do"] = do  # an action for the Mac's peer watch beside the free text; today only "ouro-up"
    return "%s-%s.json" % (stamp(now), mid), msg


def queue_dir():
    """One file per message waiting to go, under the name it has in the gist. The MCP server's copies and the watcher share
    it: two flushes at once write the same message to the same place, so neither has to wait for the other."""
    d = os.path.join(state_dir(), "peer-outbox")
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d


def read_queue():
    out = []
    for n in sorted(os.listdir(queue_dir())):
        msg = read_json(os.path.join(queue_dir(), n), None) if NAME_RE.match(n) else None
        if isinstance(msg, dict) and msg.get("id"):
            out.append({"file": n, "msg": msg})
    return out


def send(text, to="ouroboros", re_id=None, sender=None, now=False, ts=None, do=None):
    """Queue one message for the out gist and flush the queue if it's due (now=True: at once, if the hourly cap allows).
    The message is on disk before anything is written to GitHub, so it is never lost; its status is sent or queued."""
    if not isinstance(text, str) or not text:
        raise ValueError("text: a message needs some text")
    ts = clock() if ts is None else ts
    name, msg = new_message(drill_text(text, drill_label(ts)), to, re_id, sender, ts, do)
    tmp = os.path.join(queue_dir(), "." + name + ".tmp")
    with open(tmp, "w") as f:
        json.dump(msg, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, os.path.join(queue_dir(), name))
    out = {"ok": True, "id": msg["id"], "at": msg["at"], "file": name, "to": to}
    try:
        r = flush(now=now, ts=ts)
    except RuntimeError as e:
        r = {"error": str(e)}  # it stays queued; the next flush (the watcher's, within minutes) takes it
    out["status"] = "queued" if os.path.exists(os.path.join(queue_dir(), name)) else "sent"
    if r.get("answered_by_another_strand"):
        out["status"] = "not sent: another strand of you on another KVM has answered this already"
    for k in ("pruned", "queued", "rate_limited", "retry_at", "error"):
        if k in r:
            out[k] = r[k]
    return out


def answers(sent):
    """Which strand answered each message first: {id of the message: who}. Labelled notes with no `re` answer nothing."""
    out = {}
    for m in sorted(sent, key=lambda m: str(m.get("at"))):
        if m.get("re"):
            out.setdefault(m["re"], m.get("from"))
    return out


def flush_if_due(ts=None):
    """Write whatever is queued (the watcher's and inbox's call; there is no cadence of our own any more)."""
    return flush(ts=ts)


def flush(now=False, ts=None, gist_id=None):
    """Write every queued message to the out gist in one PATCH, which also deletes its files older than 24 h, unless
    GitHub asked us to wait. GitHub's rate limit keeps them queued until the time it gave; any other failed PATCH leaves
    them queued too and raises. `now` is kept for callers and changes nothing: every flush is at once."""
    gist_id = gist_id or env("HOUSESITTER_PEER_OUT", H_TO_O)
    ts = clock() if ts is None else ts
    queue = read_queue()
    if not queue:
        return {"ok": True, "sent": [], "queued": 0}
    state_path = os.path.join(state_dir(), "peer-flush.json")
    st = read_json(state_path, {})
    st = st if isinstance(st, dict) else {}
    retry_at = st.get("retry_at")
    if isinstance(retry_at, (int, float)) and ts < retry_at:
        return {"ok": True, "sent": [], "queued": len(queue), "rate_limited": True, "retry_at": iso(retry_at)}
    try:
        there = get_gist(gist_id)[2]
        pruned, given = stale_files(there, ts), answers(messages(there))
    except RuntimeError:
        pruned, given = [], {}  # pruning is housekeeping: a failed read never stops a message
    # Cut off from GitHub, this strand may answer a message another one has answered meanwhile. The first answer stands.
    for e in [e for e in queue if given.get(e["msg"].get("re"), e["msg"].get("from")) != e["msg"].get("from")]:
        queue.remove(e)
        os.replace(os.path.join(queue_dir(), e["file"]), os.path.join(queue_dir(), "." + e["file"] + ".late"))
        log({"at": iso(ts), "event": "peer-late", "file": e["file"], "msg": e["msg"], "answered_by": given[e["msg"]["re"]]})
    if not queue:
        return {"ok": True, "sent": [], "queued": 0, "answered_by_another_strand": True}
    files = {n: None for n in pruned}
    for e in queue:
        files[e["file"]] = {"content": json.dumps(e["msg"])}
    try:
        request("PATCH", "%s/gists/%s" % (api(), gist_id), body={"files": files})
    except RuntimeError as e:
        until = rate_limited_until(e, ts)
        if until is None:
            raise
        write_json(state_path, {"last": st.get("last"), "retry_at": until})
        log({"at": iso(ts), "event": "peer-wait", "queued": len(queue), "retry_at": iso(until), "status": e.status, "why": str(e)[:200]})
        return {"ok": True, "sent": [], "queued": len(queue), "rate_limited": True, "retry_at": iso(until)}
    write_json(state_path, {"last": ts})
    for e in queue:
        try:
            os.unlink(os.path.join(queue_dir(), e["file"]))
        except FileNotFoundError:
            pass  # another flush took it at the same moment
    for e in queue:
        log({"dir": "sent", "gist": gist_id, "file": e["file"], "msg": e["msg"]})
    log({"dir": "flush", "gist": gist_id, "at": iso(ts), "files": [e["file"] for e in queue], "pruned": pruned})
    return {"ok": True, "sent": [e["msg"]["id"] for e in queue], "queued": len(read_queue()), "pruned": pruned}


def inbox(gist_id=None, mark=True):
    """New messages from the peer, oldest first, then marked seen. A 304 means nothing new since the last read.
    Unless peeking, it also flushes the out queue if that's due."""
    flushed = {}
    if mark:
        try:
            flushed = flush_if_due()
        except RuntimeError as e:
            flushed = {"error": str(e)}
    out = _read_inbox(gist_id, mark)
    if flushed.get("sent") or flushed.get("error") or flushed.get("rate_limited"):
        out["outbox"] = {k: v for k, v in flushed.items() if k != "ok"}
    return out


def trust(msg):
    """Who really sent a message and whether its owner authorized what it asks: the sitter checks the signature against the
    keys `adopt` sealed on this KVM. Unsigned or unverifiable never raises; it just comes back not verified."""
    body = {k: v for k, v in msg.items() if k != "file"}
    try:
        r = subprocess.run(shlex.split(env("HOUSESITTER_SITTER_CMD", "python3 /etc/kvmd/user/housesitter/sitter.py")) + ["peer-verify"],
                           input=json.dumps(body), capture_output=True, text=True, timeout=20)
        return json.loads(r.stdout.strip().splitlines()[-1])
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return {"verified": False, "authorized": False, "reason": "the sitter could not check it"}


def _read_inbox(gist_id, mark):
    gist_id = gist_id or env("HOUSESITTER_PEER_IN", O_TO_H)
    d = state_dir()
    etags = read_json(os.path.join(d, "peer-etag.json"), {})
    seen = read_json(os.path.join(d, "peer-seen.json"), [])
    etags = etags if isinstance(etags, dict) else {}
    seen = seen if isinstance(seen, list) else []
    status, etag, gist = get_gist(gist_id, etags.get(gist_id) if mark else None)
    if status == 304:
        return {"ok": True, "messages": [], "unchanged": True}
    fresh = [m for m in messages(gist) if m["id"] not in seen]
    if mark:
        for m in fresh:
            log({"dir": "received", "gist": gist_id, "file": m["file"], "msg": m})
        write_json(os.path.join(d, "peer-seen.json"), (seen + [m["id"] for m in fresh])[-SEEN_MAX:])
        if etag:
            etags[gist_id] = etag
            write_json(os.path.join(d, "peer-etag.json"), etags)
    for m in fresh:
        m["trust"] = trust(m)
    return {"ok": True, "messages": fresh}


FLAGS = {"send": {"--re": True, "--to": True, "--now": False}, "inbox": {"--peek": False}, "flush": {"--now": False}}


def refuse(thing, problem, fix):
    """One line on stderr in Ouro AX's shape: `<tool>: <thing>: <problem>. Fix: <exact command>.`, exit 2."""
    sys.stderr.write("peer.py: %s: %s. Fix: %s.\n" % (thing, problem, fix))
    return 2


def parse(argv):
    """The words and flags of one call, or (None, None, error line) the way the kit refuses it."""
    sub, flags, words, i = argv[0], FLAGS[argv[0]], [], 1
    given = {}
    while i < len(argv):
        a = argv[i]
        if a in flags:
            if flags[a]:
                if i + 1 >= len(argv):
                    return None, None, ("%s %s" % (sub, a), "%s needs a value" % a, "python3 peer.py %s %s <value>" % (sub, a))
                given[a] = argv[i + 1]
                i += 2
            else:
                given[a] = True
                i += 1
        elif a.startswith("--"):
            return None, None, ("%s" % sub, "there is no %s; its flags are %s" % (a, ", ".join(flags) or "none"), "python3 peer.py %s%s" % (sub, "".join(" " + f for f in flags)))
        else:
            words.append(a)
            i += 1
    return words, given, None


def main(argv):
    if not argv or argv[0] not in FLAGS:
        return refuse("command", "needs send, inbox or flush", "python3 peer.py send <text> [--re <id>] [--to <name>] [--now]")
    words, given, bad = parse(argv)
    if bad:
        return refuse(*bad)
    if argv[0] != "send" and words:
        return refuse(argv[0], '"%s" is one word too many: it takes no words after its name' % words[0], "python3 peer.py %s" % argv[0])
    try:
        if argv[0] == "send":
            out = send(" ".join(words), to=given.get("--to", "ouroboros"), re_id=given.get("--re"), now="--now" in given)
        elif argv[0] == "inbox":
            out = inbox(mark="--peek" not in given)
        else:
            out = flush(now="--now" in given)
    except (RuntimeError, ValueError, OSError) as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 1
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
