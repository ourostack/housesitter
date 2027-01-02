#!/usr/bin/env python3
"""Publish Housesitter's own status as housesitter.agent.json in the Comet's outbox gist (read by `./mac arrival`).
Shape agreed with the office-reach lane: {"at", "telegram": {"last_in_at", "last_out_at", "chat_bound"}} plus the agent's
own facts. Run hourly from root's crontab; one gist write each run (the account's gist writes are budgeted)."""
import json, os, subprocess, time, urllib.request
GIST = os.environ.get("HOUSESITTER_OUTBOX_GIST", "45d5b649868399a96ea2b02e5afedab4")
TG = "/userdata/ouro/housesitter/telegram.json"  # written by whatever binds Telegram; absent means not bound
iso = lambda t=None: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))
def sh(cmd):
    try:
        return subprocess.run(cmd, shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20).stdout.decode().strip()
    except Exception as e:
        return "error: %s" % e


def add_health(body, root, home, now):
    """Share only process presence with the sitter. Its own report includes the age of the inbox check."""
    processes = {"at": now}
    for key in ("daemon", "watcher"):
        text = body[key].lower()
        processes[key] = False if "not running" in text or "stopped" in text else True if "running" in text else None
    path = os.path.join(root, "agent-processes.json")
    try:
        with open(path + ".new", "w") as f:
            json.dump(processes, f)
        os.replace(path + ".new", path)
    except OSError:
        pass
    try:
        with open(os.path.join(home, "status.json")) as f:
            sample = json.load(f).get("agent") or {}
        checked = sample.get("checked_at")
        if type(checked) is not int or not 0 <= now - checked <= 180000:
            sample["state"] = "stale"
        body["agent"] = {k: sample.get(k) for k in ("at", "state", "checked_at", "pending", "oldest_at", "last_wake_at", "last_turn_at", "last_reply_at")}
        body["agent"].update(processes_at=now, daemon=processes["daemon"], watcher=processes["watcher"])
    except (OSError, ValueError, AttributeError):
        body["agent"] = {"state": "unknown"}
    body["last_peer"] = None
    try:
        with open(os.path.join(root, "peer-log.jsonl"), "rb") as f:
            f.seek(max(0, os.fstat(f.fileno()).st_size - 65536))
            for line in reversed(f.read(65536).splitlines()):
                try:
                    row = json.loads(line)
                    msg = row.get("msg") or {}
                    if row.get("dir") in ("sent", "received") and msg.get("id"):
                        body["last_peer"] = {"dir": row["dir"], "at": msg.get("at"), "id": msg["id"]}
                        break
                except (ValueError, AttributeError):
                    continue
    except OSError:
        pass


def main():
    tg = {"last_in_at": None, "last_out_at": None, "chat_bound": False}
    if os.path.exists(TG):
        try:
            with open(TG) as f:
                tg.update(json.load(f))
        except ValueError:
            pass
    with open("/proc/meminfo") as f:
        mem = {l.split(":")[0]: int(l.split()[1]) for l in f if l.startswith(("MemAvailable", "MemTotal"))}
    body = {"at": iso(), "telegram": tg,
            "channel_to_ari": "telegram" if tg.get("chat_bound") else "through Ouroboros (Telegram not bound yet)",
            "daemon": sh("/etc/init.d/%s status" % ("S99ouro-v2" if os.path.exists("/etc/init.d/S99ouro-v2") else "S99ouro")), "watcher": sh("/etc/init.d/S99housesitter-watch status"),
            "sitter": sh("/etc/init.d/S99housesitter status"),
            "mem_available_mb": mem.get("MemAvailable", 0) // 1024, "mem_total_mb": mem.get("MemTotal", 0) // 1024}
    add_health(body, os.environ.get("HOUSESITTER_STATE_DIR", os.path.dirname(TG)),
               os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter"), int(time.time() * 1000))
    with open("/userdata/ouro/secrets/github-token") as f:
        token = f.read().strip()
    req = urllib.request.Request("https://api.github.com/gists/" + GIST, method="PATCH",
                                 data=json.dumps({"files": {"housesitter.agent.json": {"content": json.dumps(body, indent=1)}}}).encode(),
                                 headers={"Authorization": "token " + token, "Accept": "application/vnd.github+json", "User-Agent": "housesitter-agent"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            print(iso(), "published", r.status)
    except Exception as e:
        print(iso(), "publish failed", e)


if __name__ == "__main__":
    main()
