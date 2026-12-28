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

STAMP = "release.json"  # {"release", "pending"?, "failed"?}: the last release put here (adopt writes it too), and one that didn't work
BEFORE = "before-update"  # the files an unfinished update is replacing; the stamp's "pending" says which
QUIET_KINDS = ("notify", "ping")  # ledger entries that do nothing to the Mac
RECENT_MS = 10 * 60000
HARMLESS = (["run"], ["npu-worker"], ["watch-only"], ["do", "status"], ["do", "watch_check"])


def now_ms():
    return int(time.time() * 1000)


def load(path, default):
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError):
        return default
    return value if isinstance(value, type(default)) else default


def put(path, data, mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".new")
    tmp.write_bytes(data)
    if mode is not None:
        tmp.chmod(mode)
    os.replace(tmp, path)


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
    if number(stamp.get("release")) > number(want["release"]) or number(out["version"]) > number(want["sitter"]):
        return dict(out, state="newer")
    old = [f for f, h in (want.get("adopt") or {}).items() if stale(home, f, h)]
    if old:
        out["adopt"] = old
    if stamp.get("failed") == digest(json.dumps(want["files"], sort_keys=True).encode()):
        out["failed"] = True
    if stamp.get("rollback"):
        out["rollback"] = True
    if out.get("failed") or out.get("rollback"):
        out["failed_release"] = stamp.get("failed_release")
        out["failed_sitter"] = stamp.get("failed_sitter")
    return dict(out, state="behind" if changed or stamp.get("pending") or stamp.get("rollback") else "current", changed=changed)


def stale(home, name, want):
    """A file only adopt installs, if this kind of KVM has it. A model counts as missing only where the others are."""
    path = home / name
    data = read(path)
    return digest(data) != want if data is not None else not Path(name).is_absolute() and path.parent.is_dir()


def busy(home, proc):
    """Why a restart now could cut something short, or None. The caller holds state.lock, which the sitter needs to record
    an unlock or a power action before starting it."""
    now = now_ms()
    if load(home / "setup.json", {}).get("until", 0) > now:
        return "setup mode is on"
    state = load(home / "state.json", {})
    for e in state.get("ledger") or []:
        if e.get("kind") not in QUIET_KINDS and 0 <= now - e.get("at", 0) < RECENT_MS:
            return "the sitter acted on the Mac in the last 10 minutes"
    boot = state.get("boot") or {}
    if boot.get("pending") or now - (boot.get("boot_at") or 0) < 15 * 60000:
        return "the Mac is starting"
    # Its look is due every minute. One that is minutes late is busy with a request; one much later has hung, and may need this.
    if 150000 < now - load(home / "status.json", {}).get("at", now) < 15 * 60000:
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
    """Which look status.json holds, and the inbox requests taken so far."""
    try:
        s = (home / "status.json").stat()
        at = (s.st_ino, s.st_mtime_ns)
    except FileNotFoundError:
        at = None
    return at, load(home / "state.json", {}).get("seen_ids")


@contextlib.contextmanager
def between_looks(home, proc, wait):
    """Hold state.lock at a moment when the sitter has nothing under way, and yield why not if there is none.
    Its safety checks before a power cycle take minutes and leave no record, but one process does everything in turn: a new
    status.json means the last look, and what it did, is over, and an inbox request is marked seen, under this lock, before
    it starts. So right after a look, with no request newly seen, nothing has begun and nothing can."""
    with locked(home):
        why = busy(home, proc)
        old = now_ms() - load(home / "status.json", {}).get("at", 0) > 15 * 60000  # not looking at all: nothing to wait for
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


def looked(home, since, version, proc, wait, sitter_hash=None):
    """True once the restarted sitter has written a look of its own. `wait` is longer than the safety checks before a
    power cycle, which its first look may start; an unlock gets time to finish."""
    start = time.monotonic()
    while True:
        s = load(home / "status.json", {})
        if s.get("at", 0) >= since and s.get("sitter") == version and (sitter_hash is None or s.get("sitter_sha256") == sitter_hash):
            return True
        spent = time.monotonic() - start
        if spent > wait and not (spent < 2 * wait and busy(home, proc)):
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
        def rollback(stamp):
            kept = stamp["pending"]
            old = read(home / BEFORE / "sitter.py") if kept.get("sitter.py") else None
            restored = old or read(home / "sitter.py")
            version = sitter_version(restored)
            with between_looks(home, proc, wait) as why:
                if why:
                    return dict(look(home, want), waiting=why)
                if load(home / STAMP, {}) != stamp:
                    return look(home, want)
                for f, had in kept.items():
                    if had:
                        put(home / f, read(home / BEFORE / f))
                    else:
                        with contextlib.suppress(FileNotFoundError):
                            (home / f).unlink()
                since = now_ms()
                started = restart(command)
                done = {k: v for k, v in stamp.items() if k not in ("pending", "pending_restart", "rollback")}
                put(home / STAMP, json.dumps(done).encode())
            shutil.rmtree(home / BEFORE, ignore_errors=True)
            back = started and looked(home, since, version, proc, wait, digest(restored))
            return dict(look(home, want), problem="look", back=back,
                        failed_release=stamp.get("failed_release"), failed_sitter=stamp.get("failed_sitter"))

        stamp = load(home / STAMP, {})
        if stamp.get("rollback"):
            return rollback(stamp)
        # The page's files are read for each request, but which ones there are is read when it starts.
        def needs_restart(state):
            stamp = load(home / STAMP, {})
            return bool(stamp.get("pending") and stamp.get("pending_restart", True)) or any(f.endswith(".py") or read(home / f) is None for f in state["changed"])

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
            # What a cut-off update was replacing is still in BEFORE; the files in place may be its new ones.
            left = stamp.pop("pending", None)
            kept = left if isinstance(left, dict) else {}
            if not kept:
                shutil.rmtree(home / BEFORE, ignore_errors=True)
            for f in was["changed"]:
                if f not in kept:
                    d = read(home / f)
                    kept[f] = d is not None
                    if d is not None:
                        put(home / BEFORE / f, d)
            put(home / STAMP, json.dumps(dict(stamp, pending=kept, pending_restart=needs)).encode())
            old = read(home / BEFORE / "sitter.py") if kept.get("sitter.py") else None
            version = sitter_version(old or read(home / "sitter.py"))
            if old is not None:
                put(home / "sitter.py.previous", old)
                config = read(home / "config.json")
                if config is not None:
                    put(home / "config.json.previous", config, 0o600)
            for f in was["changed"]:
                put(home / f, data[f])
            since = now_ms()
            ok = restart(command) if needs else True
        if ok and needs:
            ok = looked(home, since, want["sitter"], proc, wait, want["files"]["sitter.py"])
        with locked(home):
            if load(home / STAMP, {}).get("pending") != kept:
                return look(home, want)  # adopt has put its own files here since, and restarts the sitter itself
            if ok:
                put(home / STAMP, json.dumps({"release": want["release"]}).encode())
                shutil.rmtree(home / BEFORE, ignore_errors=True)
                return dict(look(home, want), updated=True, previous=version, restarted=needs)
            rollback_stamp = dict(stamp, pending=kept, pending_restart=needs, rollback=True, failed=bundle,
                                  failed_release=want["release"], failed_sitter=want["files"]["sitter.py"])
            put(home / STAMP, json.dumps(rollback_stamp).encode())
        return rollback(rollback_stamp)


def main(home, want, contents=None, command=None, retry=False, proc="/proc", wait=240):
    home, proc = Path(home), Path(proc)
    try:
        out = apply(home, want, contents, command, retry, proc, wait) if contents else look(home, want)
    except TimeoutError as e:
        out = dict(look(home, want), waiting=str(e))
    except (OSError, ValueError, SyntaxError, KeyError, TypeError) as e:
        out = {"state": "unknown", "problem": type(e).__name__}
    print(json.dumps(out))
