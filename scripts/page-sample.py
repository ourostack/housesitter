#!/usr/bin/env python3
"""The fleet page with made-up Macs, one in each state a person can meet, on http://127.0.0.1:<port> (default 4173): for
Ouro check and for looking at it. Only here does it answer without Tailscale's sign-in."""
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
page.Handler.person = lambda self: True

now = int(time.time() * 1000)
for name, value in {
    "config.json": {"name": "studio", "about": {"name": "Studio", "kind": "personal", "agent": "Ada's agent"}},
    "status.json": {"state": "hung", "at": now, "obs": {"watts": 11.6}},
}.items():
    with open(os.path.join(page.HOME, name), "w") as f:
        json.dump(value, f)
page.check_in({"name": "Mac mini", "kind": "work", "agent": "Build agent"}, "1", now)
page.check_in({"name": "Kitchen iMac with a rather long name", "kind": "personal", "problems": ["disk 3 GB free, below 20 GB"]}, "2", now)
page.check_in({"name": "MacBook Pro", "kind": "work", "laptop": True}, "3", now - 9 * 3600000)

page.serve(int(sys.argv[1]) if len(sys.argv) > 1 else 4173).serve_forever()
