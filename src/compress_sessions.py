"""Compress the event logs of idle Copilot sessions where they are, with macOS's own file compression (#1537).

Reads one JSON job on stdin: {stage, root, until, quiet, min, dry, spare}. Each session under `root` is a folder with an
events.jsonl. The log keeps its path, bytes, mode and dates, and programs read it and add to it as before; macOS stores what's
added to uncompressed again. log_swap.py puts the compressed copy in place. Prints one JSON line. No `root`: only finish what
an interrupted run left."""
import collections
import json
import os
import re
import stat
import subprocess
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import log_swap as L  # noqa: E402
import safe_swap as S  # noqa: E402
import share_files as F  # noqa: E402

UF_COMPRESSED = 0x20
WORTH = 0.85  # a copy that still takes more than this share of the space isn't worth it
BATCH, BATCH_BYTES = 32, 256 << 20
SPARE = 10 << 30  # keep this much free besides
LOCK = re.compile(r"inuse\.(\d+)\.")


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass
    return True


def busy(d, since):
    """Why this session is left alone, or None: a live lock, or anything in its folder changed lately."""
    try:
        if any(m and alive(int(m.group(1))) for m in map(LOCK.match, os.listdir(d))):
            return "in use"
        if os.lstat(d).st_mtime > since:
            return "used lately"
    except FileNotFoundError:
        return "gone"
    except OSError:
        return "it can't be read"
    for top, ds, fs in os.walk(d):
        for x in fs + ds:
            s = S.lstat(os.path.join(top, x))
            if s is not None and s.st_mtime > since:
                return "used lately"
    return None


def room(d, spare):
    """Free space beyond what a program needs to write to a compressed log again: macOS then stores all of it in full."""
    v = os.statvfs(d)
    return v.f_bavail * v.f_frsize - spare


def compress(src, tmp, until):
    """A compressed copy, or False when there's none worth having."""
    try:
        r = subprocess.run(["/usr/bin/ditto", "--noclone", "--hfsCompression", src, tmp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=max(1, until - time.time()))
    except subprocess.TimeoutExpired:
        return False
    a, b = S.lstat(src), S.lstat(tmp)
    return r.returncode == 0 and a is not None and b is not None and bool(b.st_flags & UF_COMPRESSED) and b.st_blocks <= a.st_blocks * WORTH


def run(job, sw):
    n = collections.Counter()
    out = {"done": False, "compressed": 0, "bytes": 0, "kept": [], "left": n}
    until, since = job["until"], time.time() - job["quiet"]
    late = lambda: F.STOP or time.time() >= until  # noqa: E731
    todo = []
    with os.scandir(job["root"]) as sessions:
        for e in sessions:
            p = os.path.join(e.path, "events.jsonl")
            s = S.lstat(p) if e.is_dir(follow_symlinks=False) else None
            if s is None or not stat.S_ISREG(s.st_mode) or s.st_flags & UF_COMPRESSED or s.st_blocks * 512 < job["min"]:
                continue
            if s.st_mtime > since:
                n["used lately"] += 1
            else:
                todo.append((s.st_blocks * 512, os.path.realpath(e.path)))
    todo.sort(reverse=True)  # the biggest first, in case time runs out
    batch, held = [], 0

    def flush():
        nonlocal batch, held
        paths = [os.path.join(d, "events.jsonl") for d, _ in batch]
        # Asked again just before the swap: copies take a while.
        got = sw.replace([(p, lambda tmp, p=p: compress(p, tmp, until + 30)) for p in paths], lambda p: busy(os.path.dirname(p), since))
        for p, (_, size), what in zip(paths, batch, got):
            s = S.lstat(p)
            if what == "replaced" and s is not None:
                out["compressed"] += 1
                out["bytes"] += max(0, size - s.st_blocks * 512)
            elif what.startswith("kept: "):
                out["kept"].append(what[6:])
            else:
                n[what.replace("left alone: ", "")] += 1
        batch, held = [], 0

    for size, d in todo:
        if late() or (sw and sw.stuck):
            break
        why = busy(d, since) or ("too little free space" if room(d, job.get("spare", SPARE)) < 2 * size else None)
        if why:
            n[why] += 1
        elif not S.plain(os.path.join(d, "events.jsonl"), S.lstat(os.path.join(d, "events.jsonl"))):
            n["not a plain file"] += 1
        elif job["dry"]:
            out["compressed"] += 1
            out["bytes"] += size
        else:
            batch.append((d, size))
            held += size
            if len(batch) >= BATCH or held >= BATCH_BYTES:
                flush()
    else:
        out["done"] = True
    if batch:
        flush()
    return out


def main():
    F.catch_signals()
    job = json.load(sys.stdin)
    if job.get("dry"):
        print(json.dumps(run(job, None)))
        return
    try:
        sw = L.LogSwapper(job["stage"], job.get("lsof", S.LSOF))
    except S.Busy:
        print(json.dumps({"busy": "another run is compressing sessions"}))
        return
    except OSError as e:
        print(json.dumps({"error": "%s: %s" % (e.strerror, e.filename)}))
        return
    try:
        out = run(job, sw) if job.get("root") and not sw.stuck else {}
        if sw.stuck:
            out["waits"] = len(sw.stuck)
        print(json.dumps({**out, "kept": sw.kept + out.get("kept", []), "recovered": sw.recovered}))
    finally:
        sw.close()


if __name__ == "__main__":
    main()
