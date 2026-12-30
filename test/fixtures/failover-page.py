"""Disposable browser fixture: the real page handler with a synthetic local agent and proxy identity."""
import importlib.util
import json
import os
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
name = sys.argv[1]
page.HOME = tempfile.mkdtemp(prefix="browser-handoff-")
page.AGENTS = os.path.join(page.HOME, "agents")
os.makedirs(os.path.join(page.AGENTS, "Housesitter.ouro"))
page.save("config.json", {"owner": "owner@example.com", "name": name, "about": {"name": name, "kind": "work"}})
page.save("status.json", {"state": "healthy", "at": int(page.time.time() * 1000)})
with open(os.path.join(page.AGENTS, "Housesitter.ouro", "agent.json"), "w") as f:
    json.dump({"enabled": True}, f)
page.save("kvms.json", {
    host + ".example.ts.net": {"listed": int(page.time.time() * 1000), "read": int(page.time.time() * 1000),
                              "online": True, "mac": {"name": host, "word": "Awake", "tone": "good", "at": int(page.time.time() * 1000)}}
    for host in ("studio", "mini") if host != name
})
state = {"up": True, "posts": [], "events": [], "hold": False, "permission": False, "notifications": []}
lock = threading.Lock()
page.push = lambda kind, turn=None: state["notifications"].append({"kind": kind, "turn": turn})


class Agent:
    def __init__(self):
        if not state["up"]:
            raise ConnectionRefusedError("synthetic agent stopped")
        self.sock = self

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def settimeout(self, value):
        pass

    def ask(self, method, **params):
        if method == "session.load":
            return {"events": list(state["events"]), "lastSequence": len(state["events"]),
                    "pendingPermissions": [{"requestId": "synthetic-permission", "title": "Check the synthetic Mac"}] if state["permission"] else []}
        if method == "turn.start":
            self.turn = params["turnId"]
            state["events"].append({"type": "user_message", "occurredAt": page.stamp(), "turnId": self.turn,
                                    "data": {"text": params["message"]}})
        return {}

    def __iter__(self):
        while state["hold"]:
            page.time.sleep(0.02)
        with lock:
            for kind, data in (("assistant_delivery", {"text": "Synthetic answer: the Macs are well."}), ("turn_completed", {})):
                state["events"].append({"type": kind, "occurredAt": page.stamp(), "turnId": self.turn, "data": data})
        yield {"event": "turn.completed", "turnId": self.turn}


page.Agent = Agent
page.may_control = lambda login, address: None if address == "unknown" else login == "owner@example.com" and address == "phone"


class Handler(page.Handler):
    def do_GET(self):
        if self.path == "/sample/stop":
            self.answer(200, {"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if self.path == "/sample/state":
            return self.answer(200, {**state, "working": bool(page.TALKING), "read": page.READ[0]})
        if self.path == "/sample/notify":
            page.tell_phones(wait=0)
            return self.answer(200, {"notifications": state["notifications"]})
        if self.path.startswith("/sample/"):
            option, _, value = self.path[len("/sample/"):].partition("/")
            if option in ("up", "hold", "permission"):
                state[option] = value == "true"
            elif option == "identity":
                agent = os.path.join(page.AGENTS, "Housesitter.ouro", "agent.json")
                with open(agent, "w") as f:
                    json.dump({"enabled": value != "off"}, f)
            elif option == "long-name":
                cfg = page.load("config.json", {})
                cfg["about"]["name"] = "W" * 64
                page.save("config.json", cfg)
            return self.answer(200, {"ok": True})
        return super().do_GET()

    def do_POST(self):
        state["posts"].append(self.path)
        return super().do_POST()


server = page.http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server.daemon_threads = True
server.files = page.page_files()
if os.environ.get("FAILOVER_BASELINE_SOURCE"):
    server.files["/page.js"] = os.environ["FAILOVER_BASELINE_SOURCE"]
print("http://127.0.0.1:%d" % server.server_port, flush=True)
try:
    server.serve_forever()
finally:
    server.server_close()
    import shutil
    shutil.rmtree(page.HOME)
