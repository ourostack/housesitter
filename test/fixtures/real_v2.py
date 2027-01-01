"""The released ouro-v2 as the agent of a KVM in `strand.py`, with a stand-in only for the model it asks. It keeps its records in
<folder>, and dies with the process that started it, as it would when that KVM loses power."""
import json
import os
import sqlite3
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Model:
    """Answers as GitHub Copilot's API does. `reply` gets what the owner's turn said and gives the words back."""
    def __init__(self, reply):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def send(self, kind, data):
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.send("application/json", json.dumps({"data": [{"id": "stand-in", "supported_endpoints": ["/chat/completions"]}]}).encode("utf-8"))

            def do_POST(self):
                asked = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                said = [m["content"] if isinstance(m["content"], str) else "".join(p.get("text", "") for p in m["content"]) for m in asked["messages"] if m["role"] == "user"]
                rows = [{"choices": [{"index": 0, "delta": {"role": "assistant", "content": reply(said[-1] if said else "")}, "finish_reason": None}]},
                        {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}]
                self.send("text/event-stream", b"".join(b"data: " + json.dumps(dict(r, id="1", object="chat.completion.chunk", model="stand-in")).encode("utf-8") + b"\n\n" for r in rows) + b"data: [DONE]\n\n")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]


def start(engine, folder, agents, reply, boot):
    """Starts the daemon and waits until it answers. What an earlier start wrote down is of an earlier start of the KVM."""
    bundle, lane = os.path.join(agents, "Housesitter.ouro"), {"provider": "github-copilot", "model": "stand-in"}
    state = os.path.join(bundle, "state")
    for path in (os.path.join(bundle, "psyche"), state, os.path.join(folder, ".ouro-cli")):
        os.makedirs(path, exist_ok=True)
    for path, body in ((os.path.join(bundle, "agent.json"), {"name": "Housesitter", "enabled": True, "outward": lane, "inner": lane, "desk": False}),
                       (os.path.join(folder, ".ouro-cli", "machine.json"), {"machineId": "machine_" + os.path.basename(folder), "hostnameAliases": []}),
                       (os.path.join(folder, "key.json"), {"token": "stand-in", "base_url": Model(reply).url})):
        with open(path, "w") as f:
            json.dump(body, f)
    with open(os.path.join(bundle, "psyche", "SOUL.md"), "w") as f:
        f.write("Helpful.")
    forget(folder, state, boot)
    if os.path.exists(os.path.join(state, "daemon.json")):
        os.remove(os.path.join(state, "daemon.json"))
    # The shell waits for this process to end, however it ends, and takes the daemon with it.
    run = '"$0" up --foreground --bundle "$1" --credential-file "$2" --sense-socket "$4" </dev/null >>"$3" 2>&1 & read -r _; kill -9 $!'
    keep = subprocess.Popen(["/bin/sh", "-c", run, engine, bundle, os.path.join(folder, "key.json"), os.path.join(folder, "engine.log"),
                             os.path.join(tempfile.mkdtemp(dir="/tmp"), "sense")],  # a socket's address must be short
                           
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, env={"HOME": folder, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}, start_new_session=True)
    for _ in range(600):
        if os.path.exists(os.path.join(state, "daemon.json")) and os.path.exists(os.path.join(state, "ouro.db")):
            return keep
        time.sleep(0.1)
    with open(os.path.join(folder, "engine.log")) as f:
        raise SystemExit("ouro-v2 did not start: " + f.read()[-2000:])


def forget(folder, state, boot):
    """This computer didn't restart, so the records are changed to name another start than this one."""
    other = boot[::-1]
    talked = os.path.join(folder, "talked.jsonl")
    if os.path.exists(talked):
        with open(talked) as f:
            rows = f.read()
        with open(talked, "w") as f:
            f.write(rows.replace(boot, other))
    path = os.path.join(state, "ouro.db")
    if os.path.exists(path):
        with sqlite3.connect(path) as db:
            for (table,) in db.execute("select name from sqlite_master where type='table' and sql not like 'create virtual%'").fetchall():
                for column in [c[1] for c in db.execute('pragma table_info("%s")' % table)]:
                    n = db.execute('select count(*) from "%s" where instr("%s", ?)' % (table, column), (boot,)).fetchone()[0]
                    if n:
                        db.execute('update "%s" set "%s" = replace("%s", ?, ?) where instr("%s", ?)' % (table, column, column, column), (boot, other, boot))
        db.close()
