"""Stands in for ouro-v2's daemon: the few routes of its Control API that the page and the watcher use, with the answers a real
v2-2.0.344 gave on a KVM on 2026-12-31. A turn runs until `finish` lets it end."""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FakeV2:
    def __init__(self, state):
        self.state, self.turns, self.said, self.approvals, self.decided, self.refuse = state, {}, [], [], [], None
        self.lock, self.asked, self.boot = threading.RLock(), [], "boot-1"
        self.apps = {}  # what each app last said; None for an ouro-v2 from before that
        os.makedirs(state, exist_ok=True)
        open(os.path.join(state, "ouro.db"), "w").close()
        self.start()

    def start(self):
        me = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, code, body):
                data = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except OSError:
                    pass  # whoever asked has gone; the turn went on

            def do_GET(self):
                if self.headers.get("Authorization") != "Bearer key":
                    return self.reply(401, {})
                if self.path == "/v1/health":
                    return self.reply(200, {"ok": True})
                if self.path == "/v1/approvals":
                    return self.reply(200, {"approvals": me.approvals})
                self.reply(200, {"messages": me.said})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                me.asked.append((self.path, body))
                if me.refuse:
                    return self.reply(me.refuse, {"error": "no"})
                if self.path.startswith("/v1/apps/"):
                    if me.apps is None:
                        return self.reply(404, {"error": {"code": "not_found"}})
                    me.apps[self.path.split("/")[3]] = body
                    return self.reply(200, {"ok": True})
                if self.path.endswith("/steer"):
                    with me.lock:
                        if not any(not t["over"].is_set() for t in me.turns.values()):
                            return self.reply(409, {"code": "not_steerable"})
                        me.said.append({"role": "user", "text": body["text"]})
                    return self.reply(202, {"ok": True, "state": "queued"})
                if self.path.endswith("/decide"):
                    me.decided.append((self.path.split("/")[3], body["digest"], body["approved"]))
                    me.approvals = []
                    return self.reply(200, {"status": "completed", "text": "Done, as you said.", "approval": None})
                with me.lock:
                    turn = me.turns.get(body["inbound_key"])
                    if body.get("boot_id", me.boot) != me.boot and not (turn and turn["over"].is_set()):  # ourostack/ouroboros#6361
                        return self.reply(200, {"status": "cancelled", "text": ""})
                    if turn:
                        return self.reply(200, {"status": "duplicate", "text": "already handled; the model was not called again"} if turn["over"].is_set() else {"status": "in_progress", "text": ""})
                    turn = me.turns[body["inbound_key"]] = {"over": threading.Event(), "report": {}}
                    me.said.append({"role": "user", "text": body["message"]})
                turn["over"].wait(20)
                if self.server is not me.server:
                    return self.connection.close()  # that daemon has died
                self.reply(200, turn["report"])
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        with open(os.path.join(self.state, "daemon.json"), "w") as f:
            json.dump({"addr": "127.0.0.1:%d" % self.server.server_address[1], "token": "key", "pid": os.getpid()}, f)

    def stop(self):
        self.server.shutdown()
        old, self.server = self.server, None
        old.server_close()
        os.remove(os.path.join(self.state, "daemon.json"))

    def finish(self, turn, text="", **more):
        with self.lock:
            if text and not more.get("approval"):
                self.said.append({"role": "assistant", "text": text})
            self.turns[turn]["report"] = dict({"status": "completed", "text": text, "approval": None}, **more)
            self.turns[turn]["over"].set()
