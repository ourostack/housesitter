#!/usr/bin/env python3
"""What ouro-v2 needs in his agent.json, on every KVM alike, since they share the file: his hands on the Mac as an MCP server that takes
this KVM's settings from its own env.sh, in view at every turn (ouro-v2 hides most tools behind a search), and no Desk server, which
takes about 190 MB beside a sitter on a machine with 1 GB (its cards are the plugin's house_card). Everything else stays.
ouro-v2 also runs two rounds of its own, 48 model turns a day and a weekly one. He had none and his owner may pay for them, so they are
off until somebody turns them on. Usage: agent-json-v2.py <agent.json> <env.sh> <server.py>"""
import importlib.util
import json
import os
import shlex
import sys

# What ouro-v2 shows by itself (FRONT in the engine's toolset/discovery.rs), which a list in agent.json replaces, and his promises.
ENGINE = ["send_message", "shell", "read_file", "look_up", "web_search", "peek_session", "hand_off", "load_skill", "schedule_task", "track_promise"]
ROUNDS = {  # they stay after the way back: the old engine skips a paused one, and a file that is gone starts the round on his other KVMs
    "heartbeat": ("Heartbeat", "30m", "Your regular round. Look at what changed and at the promises coming due, and take the next step on what is yours to do now. "
                  "Message a person only if they would want to hear it now. If nothing changed, rest."),
    "ax-review": ("AX review", "weekly", "Run `ouro-v2 ax usage --days 30 --json`. Find the tool you trip over most, and say what would fix it. If nothing stands out, rest."),
}
ROUND = """---
title: %s
cadence: %s
status: paused
---
This is off because every round is a model turn, which your owner may pay for, and you had none before. Start it only when your owner asks for it.

%s
"""


def write(path, text):
    with open(path + ".new", "w") as f:
        f.write(text)
    os.replace(path + ".new", path)


def tools(server):
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("server", server)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return ["mcp__housesitter__" + t[0] for t in module.TOOLS]


def main(path, env, server):
    with open(path) as f:
        was = json.load(f)
    now = dict(was, desk=False)
    now["mcpServers"] = dict(was.get("mcpServers") or {}, housesitter={"command": "sh", "args": ["-c", ". %s; exec python3 %s" % (shlex.quote(env), shlex.quote(server))]})
    now.setdefault("frontTools", ENGINE + tools(server))
    if now != was:
        write(path, json.dumps(now, indent=2, ensure_ascii=False) + "\n")
    habits = os.path.join(os.path.dirname(os.path.abspath(path)), "habits")
    os.makedirs(habits, exist_ok=True)
    for name, round_ in ROUNDS.items():
        at = os.path.join(habits, name + ".md")
        if not os.path.exists(at):
            write(at, ROUND % round_)


if __name__ == "__main__":
    main(*sys.argv[1:])
