#!/usr/bin/env python3
"""What ouro-v2 needs in his agent.json, on every KVM alike, since they share the file: his hands on the Mac as an MCP server that takes
this KVM's settings from its own env.sh, and no Desk server, which takes about 190 MB beside a sitter on a machine with 1 GB (its cards
are the plugin's house_card). Everything else stays. Usage: agent-json-v2.py <agent.json> <env.sh> <server.py>"""
import json
import os
import shlex
import sys

path, env, server = sys.argv[1:]
with open(path) as f:
    was = json.load(f)
now = dict(was, desk=False)
now["mcpServers"] = dict(was.get("mcpServers") or {}, housesitter={"command": "sh", "args": ["-c", ". %s; exec python3 %s" % (shlex.quote(env), shlex.quote(server))]})
if now != was:
    with open(path + ".new", "w") as f:
        json.dump(now, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(path + ".new", path)
