"""Drive the VM over QMP: a picture every few seconds, and the keys in KEYS at the times given ("120:ret 300:meta_l+shift+t")."""
import json, os, socket, sys, time
s = socket.socket(socket.AF_UNIX); s.connect("qmp.sock"); f = s.makefile("rw")
def cmd(name, **a):
    f.write(json.dumps({"execute": name, "arguments": a}) + "\n"); f.flush()
    while True:
        r = json.loads(f.readline())
        if "return" in r or "error" in r:
            if "error" in r: print(name, r, flush=True)
            return r
f.readline(); cmd("qmp_capabilities")
plan = sorted((int(t), k) for t, k in (x.split(":", 1) for x in os.environ["KEYS"].split()))
t0, end, every = time.time(), int(os.environ["SECS"]), 20
os.makedirs("shots", exist_ok=True)
nxt = 0
while time.time() - t0 < end:
    now = int(time.time() - t0)
    while plan and plan[0][0] <= now:
        _, k = plan.pop(0); print(now, "keys", k, flush=True)
        if k.startswith("click="):
            x, y = (int(v) for v in k[6:].split(","))
            cmd("input-send-event", events=[{"type": "abs", "data": {"axis": "x", "value": x * 32767 // 2560}}, {"type": "abs", "data": {"axis": "y", "value": y * 32767 // 1440}}])
            time.sleep(.3)
            for d in (True, False):
                cmd("input-send-event", events=[{"type": "btn", "data": {"button": "left", "down": d}}]); time.sleep(.1)
        else:
            cmd("send-key", keys=[{"type": "qcode", "data": q} for q in k.split("+")], **{"hold-time": 150})
    if now >= nxt:
        cmd("screendump", filename=os.path.abspath("shots/%04d.png" % now), format="png"); nxt = now + every
    time.sleep(1)
cmd("quit")
