"""Make one idle worktree's files share disk blocks with the same files in other worktrees of its repository (#1540).

Reads one JSON job on stdin: {stage, dir, refs, until, quiet, min, dry, refresh}. A file is matched with the one at the same path
in `refs` and replaced only by a copy with the same bytes (safe_swap.py). Prints one JSON line. src/share-files.mjs picks
the worktrees. No `dir`: only finish what an interrupted run left."""
import collections
import fcntl
import json
import os
import signal
import stat
import struct
import subprocess
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import safe_swap as S  # noqa: E402

F_LOG2PHYS_EXT = 65
STOP = []


class InUse(Exception):
    pass


def shares(a, b, size):
    """Do these two already use the same disk blocks? Looks at the start, middle and end; a hole there says nothing."""
    def at(p):
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            return [struct.unpack("=Iqq", fcntl.fcntl(fd, F_LOG2PHYS_EXT, struct.pack("=Iqq", 0, 4096, o)))[2]
                    for o in (0, size // 2 // 4096 * 4096, (size - 1) // 4096 * 4096)]
        finally:
            os.close(fd)
    x = at(a)
    return min(x) >= 0 and x == at(b)


def files(top):
    """Every file under top except Git's own and those of another checkout inside it. Never follows a link."""
    for d, ds, fs in os.walk(top):
        ds[:] = [x for x in ds if x != ".git" and not os.path.lexists(os.path.join(d, x, ".git"))]
        for f in fs:
            if f != ".git":
                yield os.path.join(d, f)


class Watch:
    """Is a process working in this folder, or has it a file open there? Asked again when the answer is over 15 s old."""
    def __init__(self, top, lsof):
        self.top, self.lsof, self.at = top, lsof, 0
        if not top.isascii() or not top.isprintable() or "\\" in top:
            raise InUse("lsof can't spell its name")

    def check(self):
        if time.time() - self.at < 15:
            return
        try:
            r = subprocess.run([self.lsof, "-nP", "-w", "-u", str(os.getuid()), "-F", "n"], capture_output=True, text=True, errors="replace", timeout=120)
        except (OSError, subprocess.SubprocessError):
            raise InUse("the open files could not be read")
        names = [x[1:] for x in r.stdout.splitlines() if x[:2] == "n/"]
        if not names:
            raise InUse("the open files could not be read")
        if any(n == self.top or n.startswith(self.top + "/") for n in names):
            raise InUse("a running process uses it")
        self.at = time.time()


def refresh_index(top):
    """The new files have new numbers, so Git would read each one again at every status. Refresh its index once. Git, and
    disk upkeep, then see the worktree as used just now, so this waits until all of its files are done."""
    p = subprocess.Popen(["/usr/bin/git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", top, "update-index", "-q", "--refresh"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        p.wait(120)
    except subprocess.TimeoutExpired:
        p.terminate()  # never SIGKILL: Git removes its index.lock on this one
        p.wait()


def share(job, sw):
    top, refs, n = os.path.realpath(job["dir"]), job["refs"], collections.Counter()
    out = {"done": False, "shared": 0, "bytes": 0, "kept": [], "left": n}
    late = lambda: STOP or time.time() >= job["until"]  # noqa: E731
    found = []
    # On a Mac's first preview the folder isn't there yet (#1746). A preview makes nothing, so ask where it would be made.
    home = job["stage"]
    while not os.path.exists(home):
        home = os.path.dirname(home)
    disk = os.stat(home).st_dev
    again = False
    try:
        watch = Watch(top, job.get("lsof", S.LSOF))
        watch.check()
        for p in files(top):
            if late():
                out["late"] = True
                return out
            s = S.lstat(p)
            if s is None or not stat.S_ISREG(s.st_mode):
                continue
            if time.time() - s.st_mtime < job["quiet"]:
                raise InUse("something in it changed lately")
            if s.st_size >= job["min"]:
                found.append((p, s))
        batch, held = [], 0

        def flush():
            nonlocal batch, held, again
            watch.check()
            for (p, _, size), got in zip(batch, sw.replace([(p, make) for p, make, _ in batch])):
                if got == "replaced":
                    out["shared"] += 1
                    out["bytes"] += size
                elif got.startswith("kept: "):
                    out["kept"].append(got[6:])
                else:
                    n[got] += 1
                    again = again or got.startswith(("left alone", "failed", "changed"))
            batch, held = [], 0

        for p, s in found:
            if late():
                out["late"] = True
                break
            if s.st_dev != disk:
                n["on another volume"] += 1
                continue
            src = already = None
            for r in refs:
                q = os.path.join(r, os.path.relpath(p, top))
                t = S.lstat(q)
                if t is None or t.st_size != s.st_size or t.st_dev != s.st_dev or not S.plain(q, t):
                    continue
                try:
                    if shares(p, q, s.st_size):
                        already = True
                        break
                    if src is None and S.same(p, q):
                        src = q
                except OSError:
                    continue
            if already:
                n["already shared"] += 1
            elif src is None or not S.plain(p, S.lstat(p)):
                n["no match" if src is None else "not a plain file"] += 1
            elif job["dry"]:
                out["shared"] += 1
                out["bytes"] += s.st_blocks * 512
            else:
                batch.append((p, lambda tmp, src=src: S.clone(src, tmp), s.st_blocks * 512))
                held += s.st_size
                if len(batch) >= S.BATCH or held >= S.BATCH_BYTES:
                    flush()
        else:
            out["done"] = True
        if batch:
            flush()
        out["done"] = out["done"] and not again
    except InUse as e:
        out["done"], out["busy"] = False, str(e)
    if out["done"] and not job["dry"] and (out["shared"] or job.get("refresh")):
        try:
            refresh_index(top)
        except OSError as e:
            out["index"] = str(e)[:200]
    return out


def catch_signals():
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, lambda *_: STOP.append(1))  # the batch under way is finished first


def main():
    catch_signals()
    job = json.load(sys.stdin)
    if job["dry"]:
        print(json.dumps(share(job, None)))
        return
    try:
        sw = S.Swapper(job["stage"], job.get("lsof", S.LSOF))
    except S.Busy:
        print(json.dumps({"busy": "another run is sharing files"}))
        return
    except OSError as e:
        print(json.dumps({"error": "%s: %s" % (e.strerror, e.filename)}))
        return
    try:
        out = share(job, sw) if job.get("dir") and not sw.stuck else {}
        if sw.stuck:
            out["error"] = "could not finish %s" % ", ".join(sw.stuck)
        print(json.dumps({**out, "kept": sw.kept + out.get("kept", []), "recovered": sw.recovered}))
    finally:
        sw.close()


if __name__ == "__main__":
    main()
