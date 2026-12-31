#!/usr/bin/env python3
"""Before he leaves the old engine: what he and his owner said in the app goes where page.py looks for it on ouro-v2, so the conversation
goes on where it was. The old daemon must still run. Usage: keep-talk.py <bundle>"""
import importlib.util
import json
import os
import sys

HOME = os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")
spec = importlib.util.spec_from_file_location("page", os.path.join(HOME, "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
to = os.path.join(HOME, "talked.jsonl")
if not os.path.exists(to):
    page.AGENTS = os.path.dirname(os.path.abspath(sys.argv[1]))
    with page.AgentV1() as line:
        events = page.recent(line)["events"]
    with open(to + ".new", "w") as f:
        for n, e in enumerate((e for e in events if e["type"] in ("user_message", "assistant_delivery") or e["type"] in page.ENDS), 1):
            f.write(json.dumps({"sequence": n, "turnId": e["turnId"], "type": e["type"], "occurredAt": e["occurredAt"], "data": e.get("data") or {}}) + "\n")
    os.replace(to + ".new", to)
    print("· %d rows of what was said in the app came along" % n if events else "· nothing was said in the app yet")
