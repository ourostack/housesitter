"""Sent over stdin by Housesitter. Only the installed version and setting names leave the KVM."""

import base64
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import time


MANIFEST = ".claude-plugin/plugin.json"
SETTINGS = ".mcp.json"
HEARTBEAT = ("HOUSESITTER_FLEET_GIST", "HOUSESITTER_MAC")


def directory(path):
    for part in reversed([path, *path.parents]):
        if not stat.S_ISDIR(part.lstat().st_mode):
            raise ValueError("not a directory")


def regular(path):
    directory(path.parent)
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("not a file")
    return path.read_bytes()


def version(data):
    manifest = json.loads(data)
    if manifest["name"] != "housesitter" or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", manifest["version"]):
        raise ValueError("not a Housesitter release")
    return manifest["version"]


def settings(data):
    config = json.loads(data)
    server = config["mcpServers"]["housesitter"]
    if not isinstance(server.get("command"), str) or not server["command"].strip():
        raise ValueError("missing plugin command")
    env = server.get("env", {})
    if not isinstance(env, dict) or not all(isinstance(v, str) for v in env.values()):
        raise ValueError("invalid plugin settings")
    return config, server, env


def merged(template, local):
    config, server, env = settings(template)
    prior, overrides, values = local
    # Never add the release's legacy peer destinations to a KVM without them.
    for key in ("HOUSESITTER_PEER_IN", "HOUSESITTER_PEER_OUT"):
        if key not in values:
            env.pop(key, None)
    server.update(overrides, env={**env, **values})
    servers = {**config["mcpServers"], **prior["mcpServers"], "housesitter": server}
    return json.dumps({**config, **prior, "mcpServers": servers}, indent=2).encode() + b"\n"


def exchange(first, second):
    # Never fall back to two renames with a gap in between.
    libc = ctypes.CDLL(None, use_errno=True)
    a, b = os.fsencode(first), os.fsencode(second)
    if sys.platform == "darwin":
        result = libc.renamex_np(a, b, 2)  # RENAME_SWAP
    elif sys.platform == "linux":
        result = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
    else:
        raise OSError("no atomic directory exchange")
    if result:
        raise OSError(ctypes.get_errno(), "plugin exchange failed")


def snapshot(path):
    info = path.lstat()
    yield path, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns
    if stat.S_ISDIR(info.st_mode):
        for child in sorted(path.iterdir()):
            yield from snapshot(child)


def replace_plugin(root, release, files, local, before):
    data = {name: base64.b64decode(content, validate=True) for name, content in files.items()}
    if version(data[MANIFEST]) != release or ('VERSION = "%s"' % release).encode() not in data["mcp/server.py"].splitlines():
        raise ValueError("inconsistent release")
    data[SETTINGS] = merged(data[SETTINGS], local)
    # Stay out of plugins/ until the swap. Hard links retain unowned files, including
    # their permissions; replace shipped entries with new inodes, never write through.
    with tempfile.TemporaryDirectory(prefix=".housesitter-", dir=root.parent.parent) as scratch:
        stage = Path(scratch) / "next"
        shutil.copytree(root, stage, symlinks=True, copy_function=os.link)
        for name, content in data.items():
            target = stage / name
            if ".." in Path(name).parts or Path(name).is_absolute() or any(p.is_symlink() for p in reversed([target, *target.parents])):
                raise ValueError("unsafe plugin path")
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = Path(scratch) / "file"
            tmp.write_bytes(content)
            if name == SETTINGS:
                tmp.chmod(0o600)
            os.replace(tmp, target)
            if regular(target) != content:
                raise OSError("incomplete file")
            if name.endswith(".py"):
                compile(content, name, "exec")
        if list(snapshot(root)) != before:
            return "changed"
        try:
            exchange(root, stage)
        except (AttributeError, OSError):
            return "exchange"


def check(root, release, files):
    try:
        installed = version(regular(root / MANIFEST))
    except FileNotFoundError:
        return {"state": "unknown", "reason": "manifest-missing"}
    except (ValueError, TypeError, KeyError):
        return {"state": "unknown", "reason": "manifest-invalid"}
    older = tuple(map(int, installed.split("."))) < tuple(map(int, release.split(".")))
    state = "behind" if older else "current" if installed == release else "newer"
    result = {"state": state, "installed": installed}
    if files and older:
        before = list(snapshot(root))
    try:
        local = settings(regular(root / SETTINGS))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return dict(result, problem="settings")
    values = local[2]
    result["missing"] = [key for key in HEARTBEAT if not values.get(key, "").strip()]
    result["unresolved"] = [key for key in HEARTBEAT if "${" in values.get(key, "")]
    # A retired default and an intentional local fallback have the same syntax.
    # Never choose a destination or discard one on the operator's behalf.
    fallback = [key for key in HEARTBEAT if re.search(r"\$\{%s:-(?!\})" % key, values.get(key, ""))]
    if older and fallback:
        return dict(result, problem="fallback", fallback=fallback)
    if files and older:
        try:
            regular(root / "mcp/server.py")
            problem = replace_plugin(root, release, files, local, before)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, SyntaxError):
            return dict(result, problem="update")
        if problem:
            return dict(result, problem=problem)
        result.update(state="current", previous=installed, installed=release)
    return result


def old_tools(root, proc):
    """How many of this plugin's tools started before its files were last replaced, so still run the old code. A tool that
    started in the old folder still has it as its own folder, under the name the swap gave it."""
    count = 0
    try:
        up = float((proc / "uptime").read_text().split()[0])
        replaced = time.time() - (root / MANIFEST).stat().st_mtime
    except (OSError, ValueError, IndexError):
        return count
    for p in proc.glob("[0-9]*"):
        try:
            args = [a for a in (p / "cmdline").read_bytes().decode("utf-8", "replace").split("\0") if a.endswith(".py")]
            cwd = os.readlink(p / "cwd")
            started = int((p / "stat").read_text().rsplit(")", 1)[1].split()[19]) / os.sysconf("SC_CLK_TCK")
        except (OSError, ValueError, IndexError):
            continue
        swapped = "/.housesitter-" in cwd and "/next" in cwd
        ours = any(os.path.join(cwd, a).startswith("%s/" % root) for a in args)
        if args and (swapped or (ours and up - started > replaced + 1)):
            count += 1
    return count


def main(release, files=None, proc="/proc"):
    root = Path(sys.argv[1])
    lock = None
    try:
        try:
            directory(root)
        except FileNotFoundError:
            return print(json.dumps({"state": "missing"}))
        if files:
            lock = os.open(root.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return print(json.dumps({"state": "unknown", "reason": "busy"}))
        result = check(root, release, files)
        if result["state"] != "unknown":
            old = old_tools(root, Path(proc))
            if old:
                result["old_tools"] = old
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        result = {"state": "unknown", "reason": "plugin-unreadable"}
    finally:
        if lock is not None:
            os.close(lock)
    print(json.dumps(result))
