"""The real Mac page/store with fictional memory reports. No screen, input or recovery adapter is connected."""
import importlib.util
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
folder = os.path.abspath(sys.argv[2])
page.HOME = os.path.join(folder, "page")
os.makedirs(page.HOME, exist_ok=True)
page.save("config.json", {"name": "Studio", "about": {"name": "Studio", "kind": "work", "agent": "Build agent"}})
page.Handler.person = lambda self: True
page.Handler.owner = lambda self: False
report = None


def select(mode):
    global report
    result = subprocess.check_output(["node", os.path.join(ROOT, "test", "fixtures", "memory-report.mjs"), os.path.join(folder, "memory"), mode], timeout=15)
    report = json.loads(result)
    return report


select("open")
get = page.Handler.do_GET


def serve(self):
    if self.path.startswith("/sample/"):
        mode = self.path.rsplit("/", 1)[1]
        if mode not in ("open", "unavailable", "closed", "table", "system", "system-history", "system-normal"):
            return self.answer(404, {"error": "unknown fictional memory state"})
        return self.answer(200, select(mode))
    if self.path == "/page.js":
        with open(os.path.join(page.FILES, "page.js"), encoding="utf-8") as source:
            script = source.read() + "\nawait refresh(); go('mac', new URL('/', location.href).href);\n"
        return self.answer(200, script.encode("utf-8"), "text/javascript; charset=utf-8")
    if self.path == "/api/macs":
        now = int(time.time() * 1000)
        page.save("status.json", {"state": "healthy", "at": now})
        error = page.check_in(report["record"], "fictional-memory-mac", now)
        if error:
            raise ValueError(error)
    return get(self)


page.Handler.do_GET = serve
server = page.serve(int(sys.argv[1]))
print("http://127.0.0.1:%d" % server.server_address[1], flush=True)
server.serve_forever()
