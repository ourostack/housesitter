"""Sent over stdin by `housesitter update-kvm` and `status`. Compares the sitter and page files on this KVM with a release's
and, when asked, swaps them, restarts the sitter and reads back its first look. Passwords, keys, settings, the firewall, the
start script and the clock models are `housesitter adopt`'s: nothing here touches them, and `look` only says when the last two are old."""

import base64
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time

STAMP = "release.json"  # {"release", "pending"?, "failed"?}: the last release put here (adopt writes it too), and the last few that didn't work, each {"files", "release", "sitter"}
BEFORE = "before-update"  # the files an unfinished update is replacing; the stamp's "pending" says which
QUIET_KINDS = ("notify", "ping")  # ledger entries that do nothing to the Mac
RECENT_MS = 10 * 60000
ADOPT_S = 15 * 60  # longer than adopt takes from its first file to its restart
CUT_OFF_S = 2 * 3600  # the Mac that began an update comes by each hour to finish it
HARMLESS = (["run"], ["npu-worker"], ["watch-only"], ["do", "status"], ["do", "watch_check"])


def now_ms():
    return int(time.time() * 1000)


def load(path, default):
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError):
        return default
    return value if isinstance(value, type(default)) else default


def stage(path, data, mode=None):
    """Write `data` beside `path`, on the disk itself, so a full disk or a power cut never leaves half a file at `path`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".update")  # adopt writes its own beside it, with another name
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if mode is not None:
            tmp.chmod(mode)
    except OSError:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise
    return tmp


def settle(folder):
    """Put this folder's renames on the disk, so a power cut can't undo them out of order."""
    fd = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def put(path, data, mode=None):
    os.replace(stage(path, data, mode), path)
    settle(path.parent)


def read(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def digest(data):
    return None if data is None else hashlib.sha256(data).hexdigest()


def number(version):
    return tuple(int(n) for n in re.findall(r"\d+", str(version or "0"))[:3])


def sitter_version(data):
    m = re.search(rb'^VERSION = "([0-9.]+)"', data or b"", re.M)
    return m.group(1).decode() if m else None


def look(home, want):
    """How this KVM compares with a release: `want` is its {"release", "sitter", "files": {name: sha256}}."""
    sitter = read(home / "sitter.py")
    if sitter is None:
        return {"state": "missing"}
    stamp = load(home / STAMP, {})
    out = {"version": sitter_version(sitter), "release": stamp.get("release")}
    changed = [f for f, h in want["files"].items() if digest(read(home / f)) != h]
    # Whichever Mac comes by puts a sitter that didn't work back, also one from a newer release than its own.
    # A release can bring back an older sitter, so its version counts only where nothing says which release it came from.
    release = stamp.get("release")
    # An update cut off half way is finished by the Mac that began it, unless that Mac stays away or nobody watches meanwhile.
    if stamp.get("pending") and stamp.get("to") and looking(home) and time.time() - (home / STAMP).stat().st_mtime < CUT_OFF_S:
        release = stamp["to"]
    if not stamp.get("rollback") and (number(release) > number(want["release"]) if release else number(out["version"]) > number(want["sitter"])):
        return dict(out, state="newer")
    old = [f for f, h in (want.get("adopt") or {}).items() if stale(home, f, h)]
    if old:
        out["adopt"] = old
    bundle = digest(json.dumps(want["files"], sort_keys=True).encode())
    failed = [f for f in stamp.get("failed") or [] if f["files"] == bundle]
    if failed:
        out["failed"] = True
    if stamp.get("rollback"):
        out["rollback"] = True
        failed = stamp["failed"]
    if failed:
        out["failed_release"], out["failed_sitter"] = failed[-1]["release"], failed[-1]["sitter"]
    # Files that are new on disk do nothing until a restart, and an adopt can be cut off between the two. One still going
    # restarts the sitter itself, so give it time.
    running = load(home / "status.json", {})
    age = time.time() - (home / "sitter.py").stat().st_mtime
    if age > ADOPT_S and b"sitter_sha256" in sitter and running.get("at") and running.get("sitter_sha256") != digest(sitter):
        out["restart"] = True
    return dict(out, state="behind" if changed or stamp.get("pending") or stamp.get("rollback") or out.get("restart") else "current", changed=changed)


def stale(home, name, want):
    """A file only adopt installs, if this kind of KVM has it. A model counts as missing only where the others are."""
    path = home / name
    data = read(path)
    return digest(data) != want if data is not None else not Path(name).is_absolute() and path.parent.is_dir()


def since_look(home):
    """How long ago the last look was, and how long one takes to count as late, and as never coming, in ms."""
    gap = 1000 * max(60, load(home / "config.json", {}).get("interval_sec") or 60)
    return now_ms() - load(home / "status.json", {}).get("at", now_ms()), 2.5 * gap, 15 * gap


def looking(home):
    ago, _, never = since_look(home)
    return ago <= never and bool(load(home / "status.json", {}).get("at"))


def busy(home, proc, dead=False):
    """Why a restart now could cut something short, or None. The caller holds state.lock, which the sitter needs to record
    an unlock or a power action before starting it. A `dead` sitter has taken no look since its restart: it can't finish a
    request or see a starting Mac through, so neither is a reason to leave it there."""
    now = now_ms()
    if load(home / "setup.json", {}).get("until", 0) > now:
        return "setup mode is on"
    state = load(home / "state.json", {})
    for e in state.get("ledger") or []:
        if e.get("kind") not in QUIET_KINDS and 0 <= now - e.get("at", 0) < RECENT_MS:
            return "the sitter acted on the Mac in the last 10 minutes"
    boot = state.get("boot") or {}
    # A Mac that never reaches its desktop stays pending for ever, and may need this update to get there.
    if not dead and (now - (boot.get("pending") or 0) < 60 * 60000 or now - (boot.get("boot_at") or 0) < 15 * 60000):
        return "the Mac is starting"
    # Its look is due every minute. One that is minutes late is busy with a request; one much later has hung, and may need this.
    ago, late, never = since_look(home)
    if not dead and late < ago < never:
        return "the sitter is busy with a request"
    try:
        if time.time() - (home / "control").stat().st_mtime < 60:  # page.py touches it every 10 seconds
            return "someone is using the Mac from the app"
    except FileNotFoundError:
        pass
    for p in proc.glob("[0-9]*/cmdline"):
        try:
            args = p.read_bytes().decode("utf-8", "replace").split("\0")
        except OSError:
            continue
        at = next((i for i, a in enumerate(args[1:4], 1) if a.endswith("/sitter.py")), None)
        if at and args[at + 1:at + 2] not in HARMLESS and args[at + 1:at + 3] not in HARMLESS:
            return "the sitter is doing what someone asked"
    return None


@contextlib.contextmanager
def locked(home, wait=20):
    with open(home / "state.lock", "a") as f:
        end = time.monotonic() + wait
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() > end:
                    raise TimeoutError("the sitter is saving something")
                time.sleep(0.2)
        yield


def looks(home):
    """Which look status.json holds, and the inbox requests taken so far. The requests are read first: a new
    look beside old requests is caught by the check under the lock, and an old look beside new ones wouldn't be."""
    seen = load(home / "state.json", {}).get("seen_ids")
    try:
        s = (home / "status.json").stat()
        at = (s.st_ino, s.st_mtime_ns)
    except FileNotFoundError:
        at = None
    return at, seen


@contextlib.contextmanager
def quiet(home, proc):
    with locked(home):
        yield busy(home, proc, dead=True)


@contextlib.contextmanager
def between_looks(home, proc, wait):
    """Hold state.lock at a moment when the sitter has nothing under way, and yield why not if there is none.
    Its safety checks before a power cycle take minutes and leave no record, but one process does everything in turn: a new
    status.json means the last look, and what it did, is over, and an inbox request is marked seen, under this lock, before
    it starts. So right after a look, with no request newly seen, nothing has begun and nothing can."""
    with locked(home):
        why = busy(home, proc)
        old = not looking(home)  # nothing to wait for
    if why:
        yield why
        return
    interval = load(home / "config.json", {}).get("interval_sec") or 60
    at, seen = looks(home)
    end = time.monotonic() + (0 if old else wait + interval)
    fresh = old
    while time.monotonic() < end:
        time.sleep(0.05)
        new, taken = looks(home)
        if new != at:
            fresh = taken == seen
            break
        seen = taken
    with locked(home):
        fresh = fresh and looks(home)[1] == seen
        yield busy(home, proc) or (None if fresh else "the sitter is busy with a request")


def restart(command):
    try:
        return subprocess.run(["/bin/sh", "-c", command], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def look_is_by(home, since, source):
    """Whether the last look was taken since then, by a sitter running this source. One from before looks named their
    source names none, which also tells it from a newer one of the same version."""
    s = load(home / "status.json", {})
    return s.get("at", 0) >= since and s.get("sitter") == sitter_version(source) and s.get("sitter_sha256") == (digest(source) if b"sitter_sha256" in source else None)


def looked(home, since, source, proc, wait):
    """True once the restarted sitter has written a look of its own. `wait` is longer than the safety checks before a
    power cycle, which its first look may start; an unlock gets time to finish. The last look being old is no reason for
    more time: that is also how a sitter that died at its start shows."""
    start = time.monotonic()
    while True:
        if look_is_by(home, since, source):
            return True
        spent = time.monotonic() - start
        if spent > wait and not (spent < 2 * wait and busy(home, proc, dead=True)):
            return False
        time.sleep(min(1, wait / 10))


def apply(home, want, contents, command, retry, proc, wait):
    data = {f: base64.b64decode(c, validate=True) for f, c in contents.items()}
    if {f: digest(d) for f, d in data.items()} != want["files"] or any(Path(f).is_absolute() or ".." in Path(f).parts for f in data):
        return dict(look(home, want), problem="payload")
    for f in ("sitter.py", "page.py"):
        compile(data[f], f, "exec")
    bundle = digest(json.dumps(want["files"], sort_keys=True).encode())
    # One updater at a time: two Macs may both look after this KVM.
    with open(home / "update.lock", "a") as only:
        try:
            fcntl.flock(only, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return dict(look(home, want), waiting="another Mac is updating it")
        was = look(home, want)
        if was["state"] != "behind" or (was.get("failed") and not retry and not was.get("rollback")):
            return was

        def worked(release, failed):
            """The stamp once a release works. What failed before stays named: a Mac on another release may still bring it."""
            return {"release": release, "failed": failed} if failed else {"release": release}

        def rollback(stamp):
            """Put the files of before back. None when there was no need: the new sitter works after all, or adopt put another here."""
            kept, failed, end = stamp["pending"], stamp["failed"][-1], time.monotonic() + wait
            while True:
                # The new sitter usually died at its start. Then there is no look to wait for, and nobody watches the Mac.
                dead = load(home / "status.json", {}).get("at", 0) < stamp["restarted"]
                with quiet(home, proc) if dead else between_looks(home, proc, wait) as why:
                    if load(home / STAMP, {}) != stamp:
                        return look(home, want)
                    there = read(home / "sitter.py")
                    ours = digest(there) == failed["sitter"]
                    # An earlier try may have been cut off with some of the files back already.
                    begun = any(not ((home / BEFORE if had else home) / f).exists() for f, had in kept.items())
                    # Slow, but not broken: it started working while this waited.
                    if ours and not begun and stamp["started"] and look_is_by(home, stamp["restarted"], there):
                        put(home / STAMP, json.dumps(worked(failed["release"], stamp["failed"][:-1])).encode())
                        shutil.rmtree(home / BEFORE, ignore_errors=True)
                        return None
                    # Not the one this update put here: it's adopt's, which restarts it itself.
                    if not ours and not begun:
                        put(home / STAMP, json.dumps(worked(stamp.get("release"), stamp["failed"][:-1])).encode())
                        shutil.rmtree(home / BEFORE, ignore_errors=True)
                        return dict(look(home, want), waiting="adopt is putting its own files there")
                    if not why:
                        for f, had in kept.items():
                            with contextlib.suppress(FileNotFoundError):
                                if had:
                                    os.replace(home / BEFORE / f, home / f)  # needs no room; one an earlier try moved is back already
                                    settle((home / f).parent)
                                else:
                                    (home / f).unlink()
                        old = read(home / "sitter.py")
                        since = now_ms()
                        started = restart(command)
                        done = {k: v for k, v in stamp.items() if k not in ("pending", "pending_restart", "to", "rollback", "restarted", "started")}
                        put(home / STAMP, json.dumps(done).encode())
                        break
                if time.monotonic() > end:
                    return dict(look(home, want), waiting=why)
                time.sleep(min(10, wait / 10))
            shutil.rmtree(home / BEFORE, ignore_errors=True)
            back = started and looked(home, since, old, proc, wait)
            return dict(look(home, want), problem="look", back=back, failed_release=failed["release"], failed_sitter=failed["sitter"])

        stamp = load(home / STAMP, {})
        if stamp.get("rollback"):
            out = rollback(stamp)
            if out is not None:
                return out
            was = look(home, want)
            if was["state"] != "behind" or (was.get("failed") and not retry):
                return was
        # The page's files are read for each request, but which ones there are is read when it starts.
        def needs_restart(state):
            stamp = load(home / STAMP, {})
            return bool(state.get("restart") or stamp.get("pending") and stamp.get("pending_restart", True)) or any(f.endswith(".py") or read(home / f) is None for f in state["changed"])

        guarded = needs_restart(was)
        with between_looks(home, proc, wait) if guarded else locked(home) as why:
            if why:
                return dict(was, waiting=why)
            was = look(home, want)  # adopt may have been here during the wait
            if was["state"] != "behind":
                return was
            needs = needs_restart(was)
            if needs and not guarded:
                return dict(was, waiting="the sitter changed while the update was starting")
            stamp = load(home / STAMP, {})
            stamp.pop("to", None)
            # What a cut-off update was replacing is still in BEFORE; the files in place may be its new ones.
            left = stamp.pop("pending", None)
            kept = left if isinstance(left, dict) else {}
            if not kept:
                shutil.rmtree(home / BEFORE, ignore_errors=True)
            # When the sitter on disk was never started, the way back is the one still running, which adopt kept beside it.
            runs, disk = read(home / "sitter.py.previous"), read(home / "sitter.py")
            if runs is None or disk is None or look_is_by(home, 0, disk) or not look_is_by(home, 0, runs):
                runs = None
            if was.get("restart") and "sitter.py" not in was["changed"] and "sitter.py" not in kept and runs is None and looking(home):
                return dict(was, waiting="its new sitter was never started, and the one still running isn't kept, so there is no way back. housesitter adopt starts it")
            for f in was["changed"] + (["sitter.py"] if was.get("restart") and runs is not None and "sitter.py" not in was["changed"] else []):
                if f not in kept:
                    d = runs if f == "sitter.py" and runs is not None else read(home / f)
                    kept[f] = d is not None
                    if d is not None:
                        put(home / BEFORE / f, d)
            # Being tried again, so no longer failed: a try that is cut off is finished, or put back, by the next run.
            failed = [f for f in stamp.get("failed") or [] if f["files"] != bundle]
            stamp["failed"] = failed
            put(home / STAMP, json.dumps(dict(stamp, pending=kept, pending_restart=needs, to=want["release"])).encode())
            old = read(home / BEFORE / "sitter.py") if kept.get("sitter.py") else None
            version = sitter_version(old or read(home / "sitter.py"))
            if old is not None:
                put(home / "sitter.py.previous", old)
                config = read(home / "config.json")
                if config is not None:
                    put(home / "config.json.previous", config, 0o600)
            # All of them are written before any is put in place: a full disk changes nothing the sitter runs.
            staged = [(stage(home / f, data[f]), home / f) for f in was["changed"]]
            for tmp, path in staged:
                os.replace(tmp, path)
            for folder in {path.parent for _, path in staged}:
                settle(folder)
            since = now_ms()
            ok = started = restart(command) if needs else True
        if ok and needs:
            ok = looked(home, since, data["sitter.py"], proc, wait)
        with locked(home):
            if load(home / STAMP, {}).get("pending") != kept:
                return look(home, want)  # adopt has put its own files here since, and restarts the sitter itself
            if ok:
                put(home / STAMP, json.dumps(worked(want["release"], failed)).encode())
                shutil.rmtree(home / BEFORE, ignore_errors=True)
                return dict(look(home, want), updated=True, previous=version, restarted=needs)
            failure = dict(stamp, failed=failed[-4:] + [{"files": bundle, "release": want["release"], "sitter": want["files"]["sitter.py"]}])
            if not kept:  # these files were here already, so there are none to go back to
                put(home / STAMP, json.dumps(failure).encode())
                return dict(look(home, want), problem="restart")
            failure = dict(failure, pending=kept, pending_restart=needs, rollback=True, restarted=since, started=started)
            put(home / STAMP, json.dumps(failure).encode())
        return rollback(failure) or dict(look(home, want), updated=True, previous=version, restarted=needs)


def main(home, want, contents=None, command=None, retry=False, proc="/proc", wait=240):
    home, proc = Path(home), Path(proc)
    try:
        out = apply(home, want, contents, command, retry, proc, wait) if contents else look(home, want)
        if not contents and out["state"] == "behind" and (home / "update.lock").exists():
            with open(home / "update.lock") as only:  # the Mac that began it may have lost its connection since
                try:
                    fcntl.flock(only, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except OSError:
                    out["waiting"] = "it is still being updated"
    except TimeoutError as e:
        out = dict(look(home, want), waiting=str(e))
    except (OSError, ValueError, SyntaxError, KeyError, TypeError) as e:
        out = {"state": "unknown", "problem": type(e).__name__}
    print(json.dumps(out))
