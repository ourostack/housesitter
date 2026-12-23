#!/usr/bin/env python3
"""The fleet page with made-up Macs, one in each state a person can meet, on http://127.0.0.1:<port> (default 4173): for
Ouro check and for looking at it. Only here does it answer without Tailscale's sign-in, and anyone is the owner.
With --kvm <socket>, its screen and controls go to the KVM on that socket (test/page-control.test.mjs: the fake one)."""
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
kvm = args.pop(args.index("--kvm") + 1) if "--kvm" in args else None

now = int(time.time() * 1000)
for name, value in {
    "config.json": {"name": "studio", "about": {"name": "Studio", "kind": "personal", "agent": "Ada's agent"}, **({"kvmd_socket": kvm} if kvm else {})},
    "status.json": {"state": "hung", "at": now, "since": now - 25 * 60000, "obs": {"watts": 11.6}, "can": {"plug": True}},
}.items():
    with open(os.path.join(page.HOME, name), "w") as f:
        json.dump(value, f)
if kvm:
    os.environ["HOUSESITTER_HOME"] = page.HOME
page.check_in({"name": "Mac mini", "kind": "work", "agent": "Build agent"}, "1", now)
page.check_in({"name": "Kitchen iMac with a rather long name", "kind": "personal", "problems": ["disk 3 GB free, below 20 GB"]}, "2", now)
page.check_in({"name": "MacBook Pro", "kind": "work", "sleeps": True}, "3", now - 9 * 3600000)

page.serve(int(args[0]) if args and args[0].isdigit() else 4173).serve_forever()
