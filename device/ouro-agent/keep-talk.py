#!/usr/bin/env python3
"""Before he leaves the old engine: what he and his owner said in the app goes where page.py looks for it on ouro-v2, so the conversation
goes on where it was. What an earlier time on ouro-v2 left there stays. A turn without an end gets one, or page.py would ask for it
again. The old daemon must still run. Usage: keep-talk.py <bundle>"""
import importlib.util
import json
import os
import sys

HOME = os.environ.get("HOUSESITTER_HOME", "/etc/kvmd/user/housesitter")
spec = importlib.util.spec_from_file_location("page", os.path.join(HOME, "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
to = os.path.join(HOME, "talked.jsonl")
page.AGENTS = os.path.dirname(os.path.abspath(sys.argv[1]))
with page.AgentV1() as line:
    events = [e for e in page.recent(line)["events"] if e["type"] in ("user_message", "assistant_delivery") or e["type"] in page.ENDS]
ended = {e["turnId"] for e in events if e["type"] in page.ENDS}
last = {e["turnId"]: e for e in events}
rows = []
for e in events:
    rows.append({"turnId": e["turnId"], "type": e["type"], "occurredAt": e["occurredAt"], "data": e.get("data") or {}})
    if e is last[e["turnId"]] and e["turnId"] not in ended:
        rows.append({"turnId": e["turnId"], "type": "turn_cancelled", "occurredAt": e["occurredAt"], "data": {}})
with open(to + ".new", "w") as f:
    f.writelines(json.dumps(dict({"sequence": n}, **row)) + "\n" for n, row in enumerate(rows, 1))
os.replace(to + ".new", to)
print("· %d rows of what was said in the app came along" % len(rows))
