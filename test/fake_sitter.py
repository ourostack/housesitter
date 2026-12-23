"""Stands in for `sitter.py do <op> '<json>'` in the plugin's tests: logs each call, answers like the sitter."""
import base64
import json
import os
import sys

JPEG = (bytes.fromhex("ffd8ffdb004300") + b"\x01" * 64 + bytes.fromhex("ffc0000b080010001001011100")
        + bytes.fromhex("ffc400140001") + bytes(16) + bytes.fromhex("ffc400141001") + bytes(16)
        + bytes.fromhex("ffda0008010100003f0000ffd9"))

if sys.argv[1] == "peer-verify":
    print(json.dumps({"verified": False, "authorized": False, "reason": "unsigned"}))
    sys.exit(0)
if sys.argv[1] != "do":
    with open(os.environ["FAKE_SITTER_LOG"], "a") as f:
        f.write(json.dumps({"argv1": sys.argv[1], "op": None, "args": sys.argv[2:]}) + "\n")
    if "--hours" in sys.argv and sys.argv[sys.argv.index("--hours") + 1] == "99":
        print("setup-mode: --hours: more than 0, at most 24", file=sys.stderr)
        sys.exit(2)
    print(json.dumps({"setup": {"argv": sys.argv[2:]}}))
    sys.exit(0)
op, args = sys.argv[2], json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
with open(os.environ["FAKE_SITTER_LOG"], "a") as f:
    f.write(json.dumps({"argv1": sys.argv[1], "op": op, "args": args}) + "\n")
if op == os.environ.get("FAKE_SITTER_REFUSE"):
    print(json.dumps({"ok": False, "code": "action-unavailable", "result": "the Mac is at a password screen; only the sitter types there"}))
    sys.exit(2)
if op == os.environ.get("FAKE_SITTER_FAIL"):
    print(json.dumps({"ok": False, "code": "action-failed", "result": "fixture camera did not answer"}))
    sys.exit(1)
if op == "observe_screen":
    if os.environ.get("FAKE_SITTER_MALFORMED"):
        print(json.dumps({"result": "missing ok"}))
        sys.exit(0)
    if os.environ.get("FAKE_SITTER_OLD"):
        print(json.dumps({"ok": False, "code": "action-unavailable", "result": "unknown op 'observe_screen'"}))
        sys.exit(2)
    if os.environ.get("FAKE_SITTER_NO_IMAGE"):
        print(json.dumps({"ok": True, "result": {}}))
        sys.exit(0)
    res = {"bytes": len(JPEG), "file": "mini.screen.jpg.b64", "real": [2560, 1440], "obs": {"screen": "desktop"},
           "observation": {"reads_as": "desktop"}, "frame": os.environ.get("FAKE_SITTER_FRAME", "f2.123.cells.live.tag")}
    if os.environ.get("FAKE_SITTER_SETUP_MAC"):
        res["setup"] = {"mac": os.environ["FAKE_SITTER_SETUP_MAC"], "since": 1, "until": 9999999999999}
    data = (bytes.fromhex("ffd8ffc0000b080010001001011100ffd9") if os.environ.get("FAKE_SITTER_BAD_IMAGE") == "truncated"
            else b"not a jpeg" if os.environ.get("FAKE_SITTER_BAD_IMAGE") else JPEG)
    print(json.dumps({"ok": True, "result": res, "files": {"mini.screen.jpg.b64": base64.b64encode(data).decode("ascii")}}))
elif op == "status":
    res = json.loads(os.environ["FAKE_SITTER_STATUS"]) if "FAKE_SITTER_STATUS" in os.environ else {"v": 1, "state": "healthy", "obs": {"screen": "desktop"}, "interval_sec": 60}
    if os.environ.get("FAKE_SITTER_SETUP_MAC"):
        res["setup"] = {"mac": os.environ["FAKE_SITTER_SETUP_MAC"], "since": 1, "until": 9999999999999}
    print(json.dumps({"ok": True, "result": res}))
elif op == "look":
    res = {"state": "healthy", "obs": {"screen": "desktop"}}
    if os.environ.get("FAKE_SITTER_SETUP_MAC"):
        res["setup"] = {"mac": os.environ["FAKE_SITTER_SETUP_MAC"], "since": 1, "until": 9999999999999}
    print(json.dumps({"ok": True, "result": res}))
else:
    print("a log line before the reply")
    print(json.dumps({"ok": True, "result": {"op": op, "args": args}}))
