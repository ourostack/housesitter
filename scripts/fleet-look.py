"""Made-up fleets for looking at the app: fleet.py <port> <three|one|two|six|frozen|busy>"""
import json, os, sys, threading, time
R = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'page-sample.py')
port, which = int(sys.argv[1]), sys.argv[2]
src = open(R).read().split("class Garage(")[0].replace("time.sleep(2)", "time.sleep(10)").replace("Studio froze at 9:16. It still has power, so I'm checking the network before I restart it.", "Studio's picture hasn't changed for ten minutes, so I'm checking whether its pointer still moves. Nothing else needs you.")
sys.argv = [R]; g = {"__file__": R, "__name__": "sample"}; exec(compile(src, R, "exec"), g)
page = g["page"]; now = lambda m=0: int((time.time() - m * 60) * 1000)
P = lambda m, t, why, by="watchdog": {"text": t, "why": why, "at": now(m), "by": by, "ok": True}
past = [P(52, "Unlocked it", "It had restarted for an update and was waiting at its password."), P(290, "Told you it was back", "It had been off for six minutes."), P(1700, "Closed the update window it left open", "It was covering the app.", "housesitter"), P(3 * 1440, "Restarted it", "It was frozen.")]
nowdoing = {"text": "Checking whether the pointer still moves", "why": "Its picture hasn't changed for ten minutes.", "since": now(1), "by": "housesitter"}
def m(name, kind, agent, word="Awake", tone="good", **k): return dict({"name": name, "kind": kind, "agent": agent, "word": word, "tone": tone, "note": None, "at": now(), "here": False}, **k)
def kvm(name, kind, agent, **k): return m(name, kind, agent, here=True, **dict({"action": None, "housesitter": "Housesitter", "work": {"now": None, "last": past[0]}}, **k))
frozen = dict(word="Frozen", tone="bad", note="It has power but isn't answering.", since=now(37), action=["power_cycle", "Restart"], work={"now": nowdoing, "last": past[0]})
work = kvm("Desk mini", "work", "Atlas", **(frozen if which == "trouble" else {})); mini = kvm("Studio", "personal", "Juniper", **(frozen if which in ("frozen", "trouble") else {"work": {"now": nowdoing, "last": past[0]}} if which == "busy" else {})); host = m("Den iMac", "personal", "Juniper")
own = {"one": [mini], "two": [mini, work]}.get(which, [mini, work])
rest = {"one": [], "two": []}.get(which, [host]) + ([m("Kitchen iMac", "personal", "Juniper"), m("Loft Studio", "work", "Atlas", "Asleep", "quiet"), m("Travel MacBook Pro", "personal", "Juniper", "Needs a look", "warn", note="Its disk is nearly full: 3 GB free.")] if which == "six" else [])
H = []
began = []
def restart(mac):
    """Acts out what the KVM says while a person's Restart runs: checking, then off and on, then well. Quicker than a real one."""
    since = now(0)
    mac["doing"] = "power_cycle"; mac["did"] = None
    mac["work"] = {"now": {"text": "Restarting it", "why": "You asked for it.", "since": since, "by": "you"}, "last": past[0]}
    time.sleep(60)
    done = {"text": "Restarted it", "why": "You asked for it.", "at": now(0), "by": "you", "ok": True}
    mac["past"] = [done] + past
    mac.update(doing=None, did={"text": "Its power went off and on. It's starting.", "at": now(0)}, word="Awake", tone="good", note=None, since=None, action=None, work={"now": None, "last": done})
for me in own:
    class One(page.Handler):
        mac = me
        def seen(self): 
            out = []
            for i, o in enumerate(own):
                d = dict(o, at=now())
                if o is not self.mac:
                    for k in ("action", "work", "housesitter", "doing", "did", "past"): d.pop(k, None)
                    d.update(here=False, page=at[i] + "/")
                out.append(d)
            [d.pop("past", None) for d in out]
            return {"macs": out + [dict(r, at=now(1)) for r in rest]}
        def close_connection_now(self):
            self.close_connection = True
        def do_POST(self):
            if self.path == "/api/do":
                op = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))["op"]
                if op == "power_cycle" and not self.mac.get("doing"):
                    threading.Thread(target=restart, args=(self.mac,), daemon=True).start(); time.sleep(0.1)
                return self.answer(200, json.dumps({"doing": self.mac.get("doing")}).encode())
            if self.path == "/api/talk" and which in ("refuses", "drops"):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if which == "drops": began.append(1); return self.close_connection_now()
                return self.answer(503 if b"text" not in body else 409, json.dumps({"error": "Housesitter is restarting. Try again in a minute."}).encode())
            return page.Handler.do_POST(self)
        def do_GET(self):
            if which == "slow": time.sleep(3)
            if which == "gone":
                began.append(time.time())
                if time.time() - began[0] > 12: return self.close_connection_now()
            if self.path == "/api/talk" and (which == "mute" or which == "drops" and began): return self.close_connection_now()
            if self.path == "/api/work":
                w = self.mac["work"]["now"]
                return self.answer(200, json.dumps({"now": w, "past": self.mac.get("past") or (past if self.mac is mini else past[1:2]), "looked": now(0.4), "every": 60}).encode())
            return page.Handler.do_GET(self)
    H.append(One)
S = [page.http.server.ThreadingHTTPServer(("127.0.0.1", port + i), h) for i, h in enumerate(H)]
at = ["http://127.0.0.1:%d" % s.server_address[1] for s in S]
for s in S: threading.Thread(target=s.serve_forever).start()
print(at, flush=True)
