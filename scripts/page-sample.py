#!/usr/bin/env python3
"""The fleet page with made-up Macs, one in each state a person can meet, on http://127.0.0.1:<port> (default 4173; 0 for
any free one), which it prints: for Ouro check and for looking at it. Only here does it answer without Tailscale's
sign-in, and anyone is the owner.
With --config '<json>', the sitter's config, its controls work a KVM (test/page-control.test.mjs: the fake one)."""
import importlib.util
import json
import os
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
page.HOME = tempfile.mkdtemp(prefix="page-sample-")
page.Handler.person = page.Handler.owner = lambda self: True
args = sys.argv[1:]
real = page.Handler.do_POST


def do_post(self):
    if self.headers.get("Origin", "").startswith("http://"):  # its own page in a browser, with no Tailscale in front
        self.headers.replace_header("Origin", "https://sample")
        self.headers["X-Forwarded-Host"] = "sample"
    real(self)


page.Handler.do_POST = do_post
config = json.loads(args.pop(args.index("--config") + 1)) if "--config" in args else {}

now = int(time.time() * 1000)
for name, value in {
    "config.json": {"name": "studio", "about": {"name": "Studio", "kind": "personal", "agent": "Ada's agent"}, **config},
    "status.json": {"state": "hung", "at": now, "since": now - 25 * 60000, "obs": {"watts": 11.6}, "can": {"plug": True}},
}.items():
    with open(os.path.join(page.HOME, name), "w") as f:
        json.dump(value, f)
if config:
    os.environ["HOUSESITTER_HOME"] = page.HOME
page.check_in({"name": "Mac mini", "kind": "work", "agent": "Build agent"}, "1", now)
page.check_in({"name": "Kitchen iMac with a rather long name", "kind": "personal", "problems": ["disk 3 GB free, below 20 GB"]}, "2", now)
page.check_in({"name": "MacBook Pro", "kind": "work", "sleeps": True}, "3", now - 9 * 3600000)
frozen = {"name": "Garage mini", "kind": "personal", "word": "Frozen", "tone": "bad", "note": "It has power but isn't answering.", "at": now, "since": now - 40 * 60000}
page.hear([{"kvm": "kvm-garage.example.ts.net", "online": True, "mac": frozen}, {"kvm": "kvm-new.example.ts.net", "online": True}], "kvm-studio.example.ts.net", now)

server = page.serve(int(args[0]) if args and args[0].isdigit() else 4173)
print("http://127.0.0.1:%d" % server.server_address[1], flush=True)
server.serve_forever()
