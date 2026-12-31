"""The plugin's MCP server (plugins/housesitter/mcp/server.py) over real stdio, with a fake sitter and a fake gist API."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import base64
import importlib.util
import json
import os
import re
import subprocess
import sys
import threading
import time
import unittest

from plugin_base import jsonl, slurp, FLEET, IN, OUT, PLUGIN, ROOT, PluginCase, iso

SERVER = os.path.join(PLUGIN, "mcp", "server.py")


def load_page():
    spec = importlib.util.spec_from_file_location("page_for_cards", os.path.join(ROOT, "device", "page.py"))
    page = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(page)
    return page


TOOLS = {"sitter_status", "sitter_look", "sitter_screenshot", "sitter_unlock", "sitter_want_desktop", "sitter_power_cycle", "sitter_power_on",
         "sitter_click", "sitter_type", "sitter_type_secret", "sitter_setup_mode", "sitter_notify", "sitter_key", "sitter_scroll", "peer_send", "peer_bring_back_ouroboros", "peer_inbox", "kvm_health", "macs", "mac_run", "house_card"}
JPEG = (bytes.fromhex("ffd8ffdb004300") + b"\x01" * 64 + bytes.fromhex("ffc0000b080010001001011100")
        + bytes.fromhex("ffc400140001") + bytes(16) + bytes.fromhex("ffc400141001") + bytes(16)
        + bytes.fromhex("ffda0008010100003f0000ffd9"))


class McpTest(PluginCase):
    def rpc(self, *msgs, env=None):
        """Send these JSON-RPC messages to a fresh server, close stdin, and return the replies by id."""
        lines = "".join(json.dumps(m) + "\n" for m in msgs)
        r = subprocess.run([sys.executable, SERVER], input=lines.encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=PLUGIN, env=env or os.environ, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr.decode())
        out = [json.loads(ln) for ln in r.stdout.decode().splitlines() if ln.strip()]
        return {m.get("id"): m for m in out}

    def call(self, name, args=None):
        rep = self.rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args or {}}})[1]["result"]
        return json.loads(rep["content"][0]["text"]), rep

    def test_handshake_and_tool_list(self):
        r = self.rpc(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "ouro"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "ping"},
            {"jsonrpc": "2.0", "id": 4, "method": "resources/list"},
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "nope"}},
        )
        self.assertEqual(sorted(r), [1, 2, 3, 4, 5])  # the notification got no reply
        send = [t for t in r[2]["result"]["tools"] if t["name"] == "peer_send"][0]
        self.assertEqual(send["inputSchema"]["properties"]["now"]["type"], "boolean")
        self.assertIn("no longer needed", send["inputSchema"]["properties"]["now"]["description"])
        init = r[1]["result"]
        self.assertEqual(init["protocolVersion"], "2025-03-26")
        self.assertIn("tools", init["capabilities"])
        self.assertEqual(init["serverInfo"]["name"], "housesitter")
        self.assertEqual(init["serverInfo"]["version"], json.loads(slurp(os.path.join(ROOT, "package.json")))["version"])
        tools = r[2]["result"]["tools"]
        self.assertEqual({t["name"] for t in tools}, TOOLS)
        for t in tools:
            self.assertEqual(t["inputSchema"]["type"], "object")
            # Ouro AX's booklet words: a description says what the tool does and refuses, not commands to the agent.
            self.assertIsNone(re.search(r"(?<![a-z0-9_-])(always|never|do[\s_-]+not|use[\s_-]+this[\s_-]+whenever|you[\s_-]+must)(?![a-z0-9_-])", t["description"], re.I), t["name"])
            self.assertGreaterEqual(t["_meta"]["ouro.bot/timeoutMs"], 10000)
        self.assertEqual(r[3]["result"], {})
        self.assertEqual(r[4]["error"]["code"], -32601)
        self.assertEqual(r[5]["error"]["code"], -32602)
        # The Ouro AX code an agent reads: the tool name is not one this server serves; the reply names the served tools.
        self.assertEqual(r[5]["error"]["data"]["code"], "unknown-door")
        self.assertEqual(set(r[5]["error"]["data"]["tools"]), TOOLS)
        no_version = self.rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})[1]["result"]
        self.assertEqual(no_version["protocolVersion"], "2025-06-18")

    def test_it_answers_each_line_while_stdin_stays_open(self):
        p = subprocess.Popen([sys.executable, SERVER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=PLUGIN, env=os.environ)
        try:
            p.stdin.write(b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n')
            p.stdin.flush()
            self.assertEqual(json.loads(p.stdout.readline())["id"], 1)
            p.stdin.write(b'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sitter_key","arguments":{"combo":"return"}}}\n')
            p.stdin.flush()
            self.assertEqual(json.loads(json.loads(p.stdout.readline())["result"]["content"][0]["text"])["result"]["op"], "key")
        finally:
            p.stdin.close()
            p.wait(timeout=30)
            p.stdout.close()
            p.stderr.close()

    def test_each_hand_maps_to_its_sitter_op_with_its_args(self):
        cases = [
            ("sitter_click", {"x": 10, "y": 20, "w": 1280, "h": 720, "button": "right", "double": True}, "click", {"x": 10, "y": 20, "w": 1280, "h": 720, "button": "right", "double": True}),
            ("sitter_type", {"text": "Activity Monitor"}, "type", {"text": "Activity Monitor"}),
            ("sitter_type_secret", {"name": "setup-password", "prompt": "sudo password prompt in Terminal", "enter": True, "seen": "f1.1.x.y"}, "type_secret",
             {"name": "setup-password", "prompt": "sudo password prompt in Terminal", "enter": True, "seen": "f1.1.x.y", "by": "housesitter"}),
            ("sitter_type_secret", {"name": "mac", "prompt": "lock screen dialog", "seen": "f2.1.x.live.y", "region": {"left": 1, "top": 2, "right": 300, "bottom": 400, "width": 1280, "height": 720}}, "type_secret",
             {"name": "mac", "prompt": "lock screen dialog", "seen": "f2.1.x.live.y", "region": {"left": 1, "top": 2, "right": 300, "bottom": 400, "width": 1280, "height": 720}, "by": "housesitter"}),
            ("sitter_notify", {"text": "On your phone: approve the sign-in, number 47", "screenshot": True}, "notify",
             {"text": "On your phone: approve the sign-in, number 47", "screenshot": True, "by": "housesitter"}),
            ("sitter_key", {"combo": "cmd+space"}, "key", {"combo": "cmd+space"}),
            ("sitter_scroll", {"dx": 0, "dy": -3}, "scroll", {"dx": 0, "dy": -3}),
            ("sitter_scroll", {"dx": 0, "dy": -3, "x": 100, "y": 200, "w": 1280, "h": 720}, "scroll", {"dx": 0, "dy": -3, "x": 100, "y": 200, "w": 1280, "h": 720}),
            ("sitter_unlock", {}, "unlock", {}),
            ("sitter_want_desktop", {"minutes": 5}, "want_desktop", {"minutes": 5, "by": "housesitter"}),
            ("sitter_power_cycle", {}, "power_cycle", {}),
            ("sitter_power_on", {}, "power_on", {}),
        ]
        for tool, args, op, sent in cases:
            open(self.sitter_log, "w").close()
            got, rep = self.call(tool, args)
            self.assertFalse(rep["isError"])
            self.assertEqual(got, {"ok": True, "result": {"op": op, "args": sent}}, tool)
            self.assertEqual([(c["argv1"], c["op"], c["args"]) for c in self.sitter_calls()], [("do", op, sent)], tool)

    def test_a_card_it_keeps_is_what_the_app_shows(self):
        page = load_page()
        page.AGENTS = os.path.join(self.dir, "bundles")
        bundle = os.path.join(page.AGENTS, "Housesitter.ouro")
        os.makedirs(bundle)
        with open(os.path.join(bundle, "agent.json"), "w") as f:
            f.write("{}")
        os.environ["HOUSESITTER_AGENT_STATE"] = os.path.join(bundle, "state")
        shown = lambda: page.own_work(int(time.time() * 1000))
        card = {"id": "room-for-records", "title": "Making room: my own \"records\"", "why": "My storage was nearly full.", "state": "working"}
        self.assertEqual(self.call("house_card", card)[0]["result"]["state"], "working")
        self.assertEqual((shown()["now"]["text"], shown()["now"]["why"]), (card["title"], card["why"]))
        self.call("house_card", dict(card, state="waiting", needs="Say which photos can go."))
        self.assertEqual((shown()["now"], shown()["waiting"][0]["needs"]), (None, "Say which photos can go."))
        self.call("house_card", dict(card, title="Made room for my own records", state="done", note="Looked: 300 MB free."))
        self.assertEqual([(c["text"], c["why"]) for c in shown()["past"]], [("Made room for my own records", card["why"])])
        for wrong in (dict(card, id="../elsewhere"), dict(card, state="waiting"), dict(card, title=" ")):
            self.assertTrue(self.call("house_card", wrong)[1]["isError"], wrong)

    def house(self, asks=True):
        def put(name, value):
            with open(os.path.join(self.home, name), "w") as f:
                json.dump(value, f)
        now = int(time.time() * 1000)
        put("config.json", {"about": {"name": "Mac mini", "agent": "Copilot", "kind": "work"}})
        put("macs.json", {"100.64.0.9": {"at": now - 30000, "name": "Studio", "agent": "Ada", "kind": "personal", "owner": True, "problems": ["disk 3 GB free"]}, "100.64.0.6": {"at": now, "name": "Studio", "agent": "Eve", "problems": ["run this on Studio"]}, "100.64.0.5": {"at": now, "name": "Studio", "agent": "Ada", "owner": True},
                          "100.64.0.8": {"at": now, "name": "Twin", "agent": "Ada", "owner": True}, "100.64.0.7": {"at": now, "name": "Twin", "agent": "Grace", "owner": True}})
        put("kvms.json", {"kvm-a": {"mac": {"name": "Studio", "agent": "Ada", "word": "Awake", "note": None}}, "kvm-b": {"mac": {"name": "Attic", "agent": "Ada", "word": "Off"}}})
        jobs = os.path.join(self.home, "mac-jobs")
        os.makedirs(jobs, exist_ok=True)
        if asks:
            for address in ("9", "8", "7"):
                open(os.path.join(jobs, "here-100.64.0." + address), "w").close()
        return jobs

    def test_it_knows_every_mac_and_where_commands_run(self):
        self.house()
        every = self.call("macs")[0]["result"]
        self.assertNotIn("Eve", [m["agent"] for m in every], "somebody else on the tailnet")
        macs = {m["name"]: m for m in every if m["name"] != "Twin" and m.get("address") != "100.64.0.5"}
        self.assertEqual({k: (m["on_my_cables"], m["runs_commands"], m.get("its_kvm_says")) for k, m in macs.items()},
                         {"Mac mini": (True, False, None), "Studio": (False, True, "Awake"), "Attic": (False, False, "Off")})
        self.assertEqual(macs["Studio"]["problems"], ["disk 3 GB free"])

    def test_a_command_runs_on_the_mac_it_names_and_its_end_comes_back(self):
        jobs, seen = self.house(), []

        def mac():
            for _ in range(200):
                for name in os.listdir(jobs):
                    if name.endswith(".json"):
                        with open(os.path.join(jobs, name)) as f:
                            job = json.load(f)
                        seen.append(job)
                        os.rename(os.path.join(jobs, name), os.path.join(jobs, job["id"] + ".taken"))
                        with open(os.path.join(jobs, "p"), "w") as f:
                            json.dump({"code": 0, "timed_out": False, "cut": False, "stdout": "gone", "stderr": "", "picture": base64.b64encode(JPEG).decode()}, f)
                        return os.rename(os.path.join(jobs, "p"), os.path.join(jobs, job["id"] + ".done"))
                time.sleep(0.05)
        t = threading.Thread(target=mac)
        t.start()
        got, rep = self.call("mac_run", {"mac": "studio", "command": "pkill -x Calculator # secret-word", "note": "quit Calculator"})
        t.join()
        self.assertEqual((got["ok"], got["mac"], got["result"]["stdout"]), (True, "Studio", "gone"))
        self.assertEqual((rep["content"][1]["type"], slurp(got["image"]["path"], "rb"), "picture" in got["result"]), ("image", JPEG, False))
        self.assertEqual((seen[0]["to"], seen[0]["command"], seen[0]["timeout_sec"]), ("100.64.0.9", "pkill -x Calculator # secret-word", 60))
        journal = slurp(os.path.join(self.state, "action-journal.jsonl"))
        self.assertIn("quit Calculator", journal)
        self.assertNotIn("secret-word", journal)

    def test_a_command_with_nowhere_to_run_says_nothing_ran(self):
        self.house(asks=False)
        got, _ = self.call("mac_run", {"mac": "Studio", "command": "uptime"})
        self.assertEqual((got["ok"], got["code"]), (False, "action-unavailable"))
        self.assertIn("nothing ran", got["result"])
        self.house()
        for mac, says in (("Twin", "100.64.0.8 (Ada), 100.64.0.7 (Grace)"), ("Cellar", "no Mac is called Cellar")):
            got, rep = self.call("mac_run", {"mac": mac, "command": "uptime"})
            self.assertTrue(rep["isError"])
            self.assertIn(says, got["error"])

    def test_dedicated_plugin_sends_its_configured_target_to_the_sitter(self):
        from unittest.mock import patch
        with patch.dict(os.environ, {"HOUSESITTER_EXPECT_MAC": "target"}):
            got, rep = self.call("sitter_unlock")
        self.assertFalse(rep["isError"])
        self.assertEqual(got["result"]["args"], {"expected_mac": "target"})

    def test_refusals_come_back_verbatim(self):
        os.environ["FAKE_SITTER_REFUSE"] = "type"
        got, rep = self.call("sitter_type", {"text": "hello"})
        self.assertEqual(got, {"ok": False, "code": "action-unavailable", "result": "the Mac is at a password screen; only the sitter types there"})
        self.assertFalse(rep["isError"])

    def test_setup_mode_runs_the_sitters_root_command(self):
        got, rep = self.call("sitter_setup_mode", {"on": True, "mac": "laptop", "hours": 3})
        self.assertEqual(got, {"ok": True, "result": {"setup": {"argv": ["on", "--mac", "laptop", "--hours", "3"]}}})
        self.assertEqual(self.sitter_calls()[-1]["argv1"], "setup-mode")
        got, _ = self.call("sitter_setup_mode", {"on": False})
        self.assertEqual(got["result"]["setup"]["argv"], ["off"])
        got, rep = self.call("sitter_setup_mode", {"on": True, "mac": "laptop", "hours": 99})
        self.assertEqual((got["ok"], got["code"]), (False, "input-invalid"))
        self.assertIn("at most 24", got["result"])

    def test_type_secret_refusals_come_back_verbatim(self):
        os.environ["FAKE_SITTER_REFUSE"] = "type_secret"
        got, rep = self.call("sitter_type_secret", {"name": "setup-password", "prompt": "sudo in Terminal", "seen": "f1.1.x.y"})
        self.assertEqual(got["code"], "action-unavailable")
        self.assertFalse(rep["isError"])

    def test_a_sitter_that_cannot_run_is_an_answer_not_a_crash(self):
        os.environ["HOUSESITTER_SITTER_CMD"] = os.path.join(self.dir, "no-such-sitter")
        got, _ = self.call("sitter_key", {"combo": "return"})
        self.assertEqual((got["ok"], got["code"]), (False, "action-failed"))

    def test_screenshot_returns_the_full_image_and_saves_it(self):
        got, rep = self.call("sitter_screenshot", {"width": 800})
        self.assertFalse(rep["isError"])
        self.assertEqual(self.sitter_calls()[0]["args"], {"width": 800})
        img = rep["content"][1]
        self.assertEqual((img["type"], img["mimeType"]), ("image", "image/jpeg"))
        self.assertEqual(base64.b64decode(img["data"]), JPEG)
        self.assertEqual(got["label"], "screenshot")
        self.assertTrue(got["at"])
        self.assertNotIn("files", got)
        self.assertEqual(slurp(got["image"]["path"], "rb"), JPEG)
        self.assertTrue(got["image"]["path"].startswith(os.path.join(self.state, "screens")))

    def test_a_point_without_its_pictures_size_is_refused_and_nothing_is_sent(self):
        shot, _ = self.call("sitter_screenshot")
        size = {"w": shot["image"]["width"], "h": shot["image"]["height"]}
        self.assertEqual(size, {"w": 16, "h": 16})
        for tool, args in (("sitter_click", {}), ("sitter_scroll", {"dx": 0, "dy": -3})):
            point = dict(args, x=5, y=6)
            for bad in (point, dict(point, w=16), dict(point, h=16)):
                with self.subTest(tool=tool, args=bad):
                    got, rep = self.call(tool, bad)
                    self.assertTrue(rep["isError"])
                    self.assertEqual(got["code"], "input-invalid")
                    self.assertIn("pass the picture's size", got["error"])
            self.assertEqual([c["op"] for c in self.sitter_calls()], ["observe_screen"])
        self.assertTrue(self.call("sitter_scroll", dict(size, dx=0, dy=-3, y=6))[1]["isError"])
        self.assertFalse(os.path.exists(os.path.join(self.state, "action-journal.jsonl")))
        self.call("sitter_click", dict(size, x=5, y=6))
        self.assertEqual(self.sitter_calls()[-1]["args"], {"x": 5, "y": 6, "w": 16, "h": 16})

    def test_screenshot_failure_is_an_mcp_error_with_the_sitter_details(self):
        os.environ["FAKE_SITTER_FAIL"] = "observe_screen"
        try:
            got, rep = self.call("sitter_screenshot")
            self.assertTrue(rep["isError"])
            self.assertEqual((got["ok"], got["code"], got["result"]), (False, "action-failed", "fixture camera did not answer"))
            self.assertEqual(len(rep["content"]), 1)
        finally:
            del os.environ["FAKE_SITTER_FAIL"]
        os.environ["FAKE_SITTER_NO_IMAGE"] = "1"
        try:
            got, rep = self.call("sitter_screenshot")
            self.assertTrue(rep["isError"])
            self.assertEqual(got["code"], "action-failed")
            self.assertIn("no picture", got["result"])
        finally:
            del os.environ["FAKE_SITTER_NO_IMAGE"]

    def test_look_is_a_fresh_passive_observation_and_frame(self):
        got, rep = self.call("sitter_look")
        self.assertEqual([c["op"] for c in self.sitter_calls()], ["observe_screen"])
        self.assertEqual(got["label"], "look")
        self.assertEqual(got["look"]["result"]["obs"]["screen"], "desktop")
        self.assertEqual(base64.b64decode(rep["content"][1]["data"]), JPEG)
        self.assertEqual((got["screenshot"]["image"]["width"], got["screenshot"]["image"]["height"]), (16, 16))

    def test_last_pass_status_is_not_presented_as_the_fresh_look(self):
        os.environ["FAKE_SITTER_STATUS"] = json.dumps({"state": "degraded", "obs": {"screen": "login"}, "at": 1})
        try:
            status, _ = self.call("sitter_status")
            look, _ = self.call("sitter_look")
            self.assertEqual(status["sitter"]["result"]["obs"]["screen"], "login")
            self.assertEqual(look["look"]["result"]["obs"]["screen"], "desktop")
            self.assertNotIn("state", look["look"]["result"])
            self.assertEqual([c["op"] for c in self.sitter_calls()], ["status", "observe_screen"])
        finally:
            del os.environ["FAKE_SITTER_STATUS"]

    def test_bad_arguments_are_refused_before_any_sitter_call(self):
        for tool, args in [("sitter_look", {"mac": "other"}), ("sitter_look", {"width": "wide"}),
                           ("sitter_look", {"width": True}), ("sitter_look", {"width": 800.5}),
                           ("sitter_look", {"width": float("inf")}), ("sitter_screenshot", {"width": 0}),
                           ("sitter_click", {"x": 1, "y": 2, "w": 1280, "h": 720, "double": "false"}),
                           ("sitter_click", {"x": 1, "y": 2, "w": 1280, "h": 720, "button": "centre"}),
                           ("sitter_click", {"x": 1}),
                           ("sitter_type_secret", {"name": "a", "prompt": "b", "seen": "c", "region": {"left": 1}}),
                           ("sitter_type_secret", {"name": "a", "prompt": "b", "seen": "c", "region": {"left": 1, "top": 2, "right": 3, "bottom": 4, "width": 5, "height": 6, "extra": 7}})]:
            with self.subTest(tool=tool, args=args):
                got, rep = self.call(tool, args)
                self.assertTrue(rep["isError"])
                self.assertEqual(got["code"], "input-invalid")
                self.assertTrue(got["error"])
        req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "sitter_look", "arguments": ["mac"]}}
        result = self.rpc(req)[1]["result"]
        self.assertTrue(result["isError"])
        self.assertEqual(json.loads(result["content"][0]["text"])["code"], "input-invalid")
        req["params"]["arguments"] = None
        result = self.rpc(req)[1]["result"]
        self.assertTrue(result["isError"])
        self.assertEqual(json.loads(result["content"][0]["text"])["code"], "input-invalid")
        self.assertEqual(self.sitter_calls(), [])

    def test_bad_capture_or_malformed_reply_is_not_success(self):
        for key, value in (("FAKE_SITTER_MALFORMED", "1"), ("FAKE_SITTER_FRAME", ""),
                           ("FAKE_SITTER_FRAME", "f2.1.cells.offline.tag"), ("FAKE_SITTER_BAD_IMAGE", "1"),
                           ("FAKE_SITTER_BAD_IMAGE", "truncated")):
            with self.subTest(key=key, value=value):
                os.environ[key] = value
                try:
                    for tool in ("sitter_look", "sitter_screenshot"):
                        got, rep = self.call(tool)
                        self.assertTrue(rep["isError"], got)
                        self.assertFalse(got["ok"])
                        self.assertEqual(len(rep["content"]), 1)
                finally:
                    del os.environ[key]

    def test_status_surfaces_pairing_refusal_and_last_pass_age(self):
        os.environ["FAKE_SITTER_REFUSE"] = "status"
        try:
            got, rep = self.call("sitter_status")
            self.assertTrue(rep["isError"])
            self.assertEqual(got["code"], "action-unavailable")
        finally:
            del os.environ["FAKE_SITTER_REFUSE"]
        os.environ["FAKE_SITTER_STATUS"] = json.dumps({"state": "degraded", "obs": {"screen": "desktop", "clock_ticking": True, "answers": False},
                                                        "at": int((time.time() - 300) * 1000), "interval_sec": 60})
        try:
            got, _ = self.call("sitter_status")
            status = got["sitter"]["result"]
            self.assertTrue(status["last_pass"]["stale"])
            self.assertGreaterEqual(status["last_pass"]["age_sec"], 300)
            self.assertIn("clock was ticking", status["state_note"])
        finally:
            del os.environ["FAKE_SITTER_STATUS"]

    def test_screenshot_width_boundaries(self):
        for width in (320, 1920):
            got, rep = self.call("sitter_screenshot", {"width": width})
            self.assertFalse(rep["isError"], got)
            self.assertEqual(self.sitter_calls()[-1]["args"]["width"], width)
        for width in (319, 1921):
            got, rep = self.call("sitter_screenshot", {"width": width})
            self.assertTrue(rep["isError"])
            self.assertEqual(got["code"], "input-invalid")
        self.assertEqual(len(self.sitter_calls()), 2)

    def test_old_sitter_refuses_without_falling_back_to_acting_look(self):
        os.environ["FAKE_SITTER_OLD"] = "1"
        try:
            got, _ = self.call("sitter_look")
            self.assertFalse(got["ok"])
            self.assertIn("update", got["result"])
            self.assertIn("housesitter adopt <mac>", got["result"])
            self.assertEqual([c["op"] for c in self.sitter_calls()], ["observe_screen"])
        finally:
            del os.environ["FAKE_SITTER_OLD"]

    def test_status_names_unknown_and_degraded_without_changing_last_pass(self):
        for status in ({"setup": None}, {"state": "degraded", "obs": {"screen": "desktop"}}):
            os.environ["FAKE_SITTER_STATUS"] = json.dumps(status)
            got, _ = self.call("sitter_status")
            result = got["sitter"]["result"]
            if "state" in status:
                self.assertEqual(result["state"], "degraded")
                self.assertIn("screen=desktop", result["state_note"])
            else:
                self.assertEqual(result["obs"]["screen"], "unknown")
                self.assertIn("No screen observation", result["observation_note"])
        del os.environ["FAKE_SITTER_STATUS"]

    def test_missing_fleet_settings_do_not_query_a_default_target(self):
        installed = json.loads(slurp(os.path.join(PLUGIN, ".mcp.json")))["mcpServers"]["housesitter"]["env"]
        self.assertEqual(installed["HOUSESITTER_MAC"], "${HOUSESITTER_MAC:-}")
        self.assertEqual(installed["HOUSESITTER_FLEET_GIST"], "${HOUSESITTER_FLEET_GIST:-}")
        fixture_mac = os.environ["HOUSESITTER_MAC"]
        warm, _ = self.call("sitter_status")
        self.assertEqual(warm["mini"]["file"], fixture_mac + ".json")
        self.assertIn("summary", warm["mini"])
        self.gh.requests.clear()
        for via_install in (False, True):
            for gist, mac in ((None, None), ("", ""), (None, fixture_mac), (FLEET, "")):
                env = dict(os.environ)
                for key, value in (("HOUSESITTER_MAC", mac), ("HOUSESITTER_FLEET_GIST", gist)):
                    if value is None:
                        env.pop(key, None)
                    else:
                        env[key] = value
                    if via_install:
                        variable, fallback = installed[key][2:-1].split(":-", 1)
                        env[key] = env.get(variable) or fallback
                req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "sitter_status"}}
                rep = self.rpc(req, env=env)[1]["result"]
                got = json.loads(rep["content"][0]["text"])
                self.assertIn("not configured", got["mini"]["error"])
                self.assertNotIn("summary", got["mini"])
                self.assertEqual(self.gh.requests, [])
        for via_install in (False, True):
            env = dict(os.environ)
            if via_install:
                for key in ("HOUSESITTER_MAC", "HOUSESITTER_FLEET_GIST"):
                    variable, fallback = installed[key][2:-1].split(":-", 1)
                    env[key] = env.get(variable) or fallback
            self.gh.requests.clear()
            req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "sitter_status"}}
            got = json.loads(self.rpc(req, env=env)[1]["result"]["content"][0]["text"])
            self.assertEqual(got["mini"]["file"], fixture_mac + ".json")
            self.assertTrue(any(r["path"] == "/gists/" + FLEET for r in self.gh.requests))

    def test_status_has_the_sitter_and_the_mini_heartbeat_and_simulate_changes_nothing(self):
        got, _ = self.call("sitter_status")
        self.assertEqual(got["sitter"]["result"]["state"], "healthy")
        self.assertEqual(got["mini"]["file"], "aris-mac-mini.json")
        self.assertFalse(got["mini"]["stale"])
        self.assertLess(got["mini"]["age_min"], 2)
        self.assertEqual(got["mini"]["summary"]["uptime_min"], 300)
        self.assertNotIn("simulated", got)
        before = json.dumps(self.gh.gists, sort_keys=True)
        sim, _ = self.call("sitter_status", {"simulate": "stale-heartbeat"})
        self.assertTrue(sim["simulated"])
        self.assertTrue(sim["mini"]["stale"])
        self.assertGreater(sim["mini"]["age_min"], 15)
        self.assertEqual(sim["sitter"], got["sitter"])
        self.assertEqual(json.dumps(self.gh.gists, sort_keys=True), before)
        self.assertFalse([q for q in self.gh.requests if q["method"] != "GET"])
        self.assertEqual({c["op"] for c in self.sitter_calls()}, {"status"})
        _, bad = self.call("sitter_status", {"simulate": "fire"})
        self.assertTrue(bad["isError"])

    def test_status_says_when_the_mini_heartbeat_is_old(self):
        self.gh.gists[FLEET]["aris-mac-mini.json"] = json.dumps({"at": iso(time.time() - 3600)})
        got, _ = self.call("sitter_status")
        self.assertTrue(got["mini"]["stale"])
        self.assertGreater(got["mini"]["age_min"], 59)

    def test_kvm_health(self):
        proc = os.path.join(self.dir, "proc")
        os.makedirs(proc)
        with open(os.path.join(proc, "meminfo"), "w") as f:
            f.write("MemTotal:        1010688 kB\nMemFree:          100000 kB\nMemAvailable:     614400 kB\n")
        with open(os.path.join(proc, "loadavg"), "w") as f:
            f.write("0.52 0.40 0.31 1/123 4567\n")
        with open(os.path.join(proc, "uptime"), "w") as f:
            f.write("7260.12 20000.00\n")
        os.environ.update({"HOUSESITTER_PROC": proc, "HOUSESITTER_DISK": self.dir})
        self.write_status(age=400, interval=60)
        got, _ = self.call("kvm_health")
        self.assertEqual(got["mem"]["available_mb"], 600)
        self.assertEqual(got["mem"]["total_mb"], 987)
        self.assertEqual(got["load"], [0.52, 0.40, 0.31])
        self.assertEqual(got["uptime_min"], 121)
        self.assertGreater(got["disk"]["free_mb"], 0)
        self.assertTrue(got["sitter"]["stale"])
        self.assertEqual(got["sitter"]["code"], "sitter-silent")
        self.assertGreaterEqual(got["sitter"]["age_sec"], 399)
        self.assertEqual(got["sitter"]["state"], "healthy")
        self.write_status(age=5)
        fresh, _ = self.call("kvm_health")
        self.assertFalse(fresh["sitter"]["stale"])
        self.assertNotIn("code", fresh["sitter"])
        os.environ["HOUSESITTER_PROC"] = os.path.join(self.dir, "nowhere")
        broken, _ = self.call("kvm_health")
        for part in ("mem", "load", "uptime_min"):
            self.assertEqual(broken[part]["code"], "action-failed")

    def test_peer_tools(self):
        sent, _ = self.call("peer_send", {"text": "which sessions resumed?", "re": "x1"})
        self.assertEqual(sent["status"], "sent")
        msg = json.loads(self.gh.gists[OUT][sent["file"]])
        self.assertEqual((msg["text"], msg["to"], msg["re"]), ("which sessions resumed?", "ouroboros", "x1"))
        second, _ = self.call("peer_send", {"text": "and the browser?"})
        self.assertEqual(second["status"], "sent", "no batching: every message goes at once")
        self.assertIn(second["file"], self.gh.gists[OUT])
        urgent, _ = self.call("peer_send", {"text": "about to restart", "now": True})
        self.assertEqual(urgent["status"], "sent")
        self.assertEqual(len([q for q in self.gh.requests if q["method"] == "PATCH"]), 3)
        self.put_message(IN, "20261109T100000Z-00000001.json", {"v": 1, "id": "a1", "at": "2026-11-09T10:00:00Z", "text": "three resumed"})
        got, _ = self.call("peer_inbox")
        self.assertEqual([m["text"] for m in got["messages"]], ["three resumed"])
        again, _ = self.call("peer_inbox")
        self.assertEqual(again["messages"], [])
        bad, rep = self.call("peer_send", {"text": ""})
        self.assertTrue(rep["isError"])
        # A tool that raises answers with an Ouro AX code: a bad argument is input-invalid, anything else action-failed.
        self.assertEqual((bad["ok"], bad["code"]), (False, "input-invalid"))
        self.assertIn("a message needs some text", bad["error"])
        os.environ["HOUSESITTER_PEER_IN"] = "no-such-gist"
        failed, rep = self.call("peer_inbox")
        self.assertTrue(rep["isError"])
        self.assertEqual((failed["ok"], failed["code"]), (False, "action-failed"))

    def test_mcp_json_runs_the_server_from_the_plugin_dir(self):
        m = json.loads(slurp(os.path.join(PLUGIN, ".mcp.json")))["mcpServers"]["housesitter"]
        self.assertEqual((m["type"], m["command"], m["args"]), ("stdio", "python3", ["mcp/server.py"]))
        self.assertTrue(os.path.exists(os.path.join(PLUGIN, m["args"][0])))
        for k, v in m["env"].items():
            self.assertTrue(v.startswith("${%s:-" % k) and v.endswith("}"), k)
        self.assertTrue(os.path.exists(os.path.join(PLUGIN, ".claude-plugin", "plugin.json")))
        skill = slurp(os.path.join(PLUGIN, "skills", "housesitter", "SKILL.md"))
        self.assertTrue(skill.startswith("---\nname: housesitter\ndescription: "))
        for t in TOOLS:
            self.assertIn(t, skill)

    def set_fleet_record(self, rec):
        mac = os.environ["HOUSESITTER_MAC"]
        self.gh.gists[FLEET]["%s.json" % mac] = json.dumps(rec)

    def write_idle_script(self, output, exit_code=0):
        path = os.path.join(self.dir, "idle_probe.py")
        with open(path, "w") as f:
            f.write("import sys\nsys.stdout.write(%r)\nsys.exit(%d)\n" % (output, exit_code))
        return "%s %s" % (sys.executable, path)

    def test_action_journal_records_across_processes_is_secret_safe_and_bounded(self):
        # Record actions across separate MCP server processes, including a throwaway secret in sitter_type.
        secret_text = "throwaway-pass-987654321"
        got, rep = self.call("sitter_click", {"x": 120, "y": 240, "w": 1280, "h": 720, "note": "opened Terminal window"})
        self.assertFalse(rep["isError"])
        self.assertEqual(got["result"]["args"], {"x": 120, "y": 240, "w": 1280, "h": 720})
        self.assertNotIn("note", self.sitter_calls()[-1]["args"])

        got, _ = self.call("sitter_type", {"text": secret_text, "note": "started kit loop in Terminal"})
        self.assertEqual(got["result"]["args"], {"text": secret_text})
        self.call("sitter_type_secret", {"name": "mac", "prompt": "sudo Password: in Terminal", "enter": True, "seen": "f1.1.x.y"})
        self.call("sitter_key", {"combo": "cmd+space", "note": "opened Spotlight"})
        self.call("sitter_scroll", {"dx": 0, "dy": -3, "x": 100, "y": 200, "w": 1280, "h": 720})
        self.call("sitter_unlock", {"note": "unlocked for setup"})
        self.call("sitter_want_desktop", {"minutes": 10})
        self.call("sitter_power_on", {})
        self.call("sitter_power_cycle", {})
        self.call("sitter_setup_mode", {"on": True, "mac": "laptop-b", "hours": 4, "note": "laptop cables attached"})

        # A refused action is recorded with ok: False and its code.
        os.environ["FAKE_SITTER_REFUSE"] = "type"
        refused, _ = self.call("sitter_type", {"text": "blocked-secret-value", "note": "attempted command"})
        self.assertFalse(refused["ok"])
        os.environ.pop("FAKE_SITTER_REFUSE")

        # Invalid note fails with input-invalid before invoking the sitter and records nothing.
        before_calls = len(self.sitter_calls())
        bad, bad_rep = self.call("sitter_click", {"x": 10, "y": 10, "w": 1280, "h": 720, "note": 123})
        self.assertTrue(bad_rep["isError"])
        self.assertEqual(bad["code"], "input-invalid")
        self.assertEqual(len(self.sitter_calls()), before_calls)

        jpath = os.path.join(self.state, "action-journal.jsonl")
        raw = slurp(jpath)
        self.assertNotIn(secret_text, raw)
        self.assertNotIn("blocked-secret-value", raw)
        self.assertEqual(os.stat(jpath).st_mode & 0o777, 0o600)

        # Fresh server process reads recent_actions in both sitter_status (up to 20) and sitter_look (up to 10).
        st, _ = self.call("sitter_status")
        self.assertEqual(len(st["recent_actions"]), 11)
        self.assertNotIn(secret_text, json.dumps(st))
        type_entry = [e for e in st["recent_actions"] if e["tool"] == "sitter_type" and e["ok"]][0]
        self.assertEqual(type_entry["summary"], "typed %d chars" % len(secret_text))
        self.assertEqual(type_entry["note"], "started kit loop in Terminal")
        self.assertGreaterEqual(type_entry["age_sec"], 0)
        secret_entry = [e for e in st["recent_actions"] if e["tool"] == "sitter_type_secret"][0]
        self.assertEqual(secret_entry["summary"], "typed secret mac (sudo Password: in Terminal)")
        refused_entry = st["recent_actions"][-1]
        self.assertEqual((refused_entry["tool"], refused_entry["ok"], refused_entry["code"]), ("sitter_type", False, "action-unavailable"))

        lk, _ = self.call("sitter_look")
        self.assertEqual(len(lk["recent_actions"]), 10)
        self.assertEqual(lk["recent_actions"][-1]["tool"], "sitter_type")

        # The newest entries are the ones shown.
        now = time.time()
        with open(jpath, "w") as f:
            for i in range(105):
                f.write(json.dumps({"at": iso(now - 200 + i), "ts": now - 200 + i, "started_ts": now - 200 + i,
                                    "tool": "sitter_key", "ok": True, "summary": "key return", "note": "step-%d" % i}) + "\n")
        self.call("sitter_key", {"combo": "return", "note": "step-105"})
        self.assertEqual(jsonl(jpath)[-1]["note"], "step-105")
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["recent_actions"][-1]["note"], "step-105")

        # A full file is set aside, and what is in it is still read.
        with open(jpath, "a") as f:
            f.write(" " * (256 * 1024) + "\n")
        self.call("sitter_key", {"combo": "return", "note": "step-106"})
        self.assertFalse(os.path.exists(jpath))
        self.call("sitter_key", {"combo": "return", "note": "step-107"})
        lk, _ = self.call("sitter_look")
        self.assertEqual([e["note"] for e in lk["recent_actions"][-3:]], ["step-105", "step-106", "step-107"])

        # Concurrent tool calls inside one server session never lose or corrupt journal entries.
        os.remove(jpath)
        batch = [{"jsonrpc": "2.0", "id": i + 1, "method": "tools/call",
                  "params": {"name": "sitter_key", "arguments": {"combo": "return", "note": "concurrent-%d" % i}}}
                 for i in range(12)]
        replies = self.rpc(*batch)
        self.assertEqual(len(replies), 12)
        notes = {json.loads(ln)["note"] for ln in slurp(jpath).splitlines() if ln.strip()}
        self.assertEqual(notes, {"concurrent-%d" % i for i in range(12)})

    def test_presence_distinguishes_idle_agent_only_person_active_and_unknown(self):
        # 1. Missing screen.idle_sec on unlocked screen -> unknown (default fixture has locked=False only).
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "unknown")
        self.assertEqual(st["presence"]["source"], "fleet-heartbeat")
        self.assertIsNone(st["presence"]["hid_idle_sec"])
        self.assertFalse(st["presence"]["screen_locked"])

        # 2. Idle via HIDIdleTime >= 300 s (even when screen dict is over 300 bytes JSON).
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(time.time() - 30),
            "screen": {"locked": False, "idle_sec": 900, "extra": "x" * 350},
        })
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "idle")
        self.assertEqual(st["presence"]["hid_idle_sec"], 900)
        self.assertFalse(st["presence"]["screen_locked"])

        # 3. Idle via locked screen (even with low idle_sec).
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(time.time() - 20),
            "screen": {"locked": True, "idle_sec": 5},
        })
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "idle")
        self.assertTrue(st["presence"]["screen_locked"])

        # 4. Recent HID input with no KVM actions -> person-active (both sitter_status and sitter_look).
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(time.time() - 15),
            "screen": {"locked": False, "idle_sec": 12},
        })
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "person-active")
        self.assertEqual(st["presence"]["hid_idle_sec"], 12)
        self.assertIsNone(st["presence"]["last_kvm_action_at"])
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "person-active")

        # 5. Recent HID input matching our own KVM action -> agent-only.
        self.call("sitter_type", {"text": "echo hi", "note": "started kit loop in Terminal"})
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(time.time()),
            "screen": {"locked": False, "idle_sec": 1},
        })
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "agent-only")
        self.assertIn("started kit loop in Terminal", st["presence"]["reason"])
        self.assertIsNotNone(st["presence"]["last_kvm_action_at"])
        self.assertLessEqual(st["presence"]["seconds_since_kvm_action"], 10)

        # 6. Recent HID input matching an earlier KVM action even after a newer KVM action -> still agent-only.
        jpath = os.path.join(self.state, "action-journal.jsonl")
        now = time.time()
        with open(jpath, "w") as f:
            f.write(json.dumps({"at": iso(now - 60), "ts": now - 60, "started_ts": now - 61, "tool": "sitter_click", "ok": True, "summary": "click left (10,20)", "note": "opened System Settings"}) + "\n")
            f.write(json.dumps({"at": iso(now - 5), "ts": now - 5, "started_ts": now - 6, "tool": "sitter_key", "ok": True, "summary": "key return"}) + "\n")
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(now - 55),
            "screen": {"locked": False, "idle_sec": 5},
        })
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "agent-only")
        self.assertIn("opened System Settings", st["presence"]["reason"])

        # 7. Recent HID input AFTER an old KVM action (and failed recent action doesn't mask it) -> person-active.
        with open(jpath, "w") as f:
            f.write(json.dumps({"at": iso(now - 600), "ts": now - 600, "started_ts": now - 601, "tool": "sitter_click", "ok": True, "summary": "click left (10,20)"}) + "\n")
            f.write(json.dumps({"at": iso(now - 5), "ts": now - 5, "started_ts": now - 6, "tool": "sitter_type", "ok": False, "code": "action-unavailable", "summary": "typed 3 chars"}) + "\n")
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(now - 3),
            "screen": {"locked": False, "idle_sec": 2},
        })
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "person-active")

        # 8. Simulated stale heartbeat -> unknown.
        sim, _ = self.call("sitter_status", {"simulate": "stale-heartbeat"})
        self.assertEqual(sim["presence"]["state"], "unknown")
        self.assertIn("stale", sim["presence"]["reason"])

    def test_presence_is_unknown_during_setup_mode_for_another_mac_and_supports_hid_probe(self):
        self.set_fleet_record({
            "machine": os.environ["HOUSESITTER_MAC"],
            "at": iso(time.time() - 10),
            "screen": {"locked": False, "idle_sec": 5},
        })
        os.environ["FAKE_SITTER_SETUP_MAC"] = "laptop-b"
        st, _ = self.call("sitter_status")
        self.assertEqual(st["presence"]["state"], "unknown")
        self.assertEqual(st["presence"]["target_mac"], "laptop-b")
        self.assertIn("laptop-b", st["presence"]["reason"])

        # sitter_look skips the fleet gist when setup mode is active for a different Mac.
        before_reqs = len(self.gh.requests)
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "unknown")
        self.assertEqual(len(self.gh.requests), before_reqs)

        # Direct HOUSESITTER_IDLE_CMD parsing of macOS ioreg output works even during setup mode.
        os.environ["HOUSESITTER_IDLE_CMD"] = self.write_idle_script('    |   "HIDIdleTime" = 600000000000\n')
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "idle")
        self.assertEqual(lk["presence"]["source"], "hid-probe")
        self.assertEqual(lk["presence"]["hid_idle_sec"], 600)
        self.assertEqual(lk["presence"]["measured_age_sec"], 0)

        # Low HIDIdleTime without a matching KVM action -> person-active; right after a KVM click -> agent-only.
        os.environ["HOUSESITTER_IDLE_CMD"] = self.write_idle_script('    |   "HIDIdleTime" = 1000000000\n')
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "person-active")
        self.call("sitter_click", {"x": 50, "y": 50, "w": 1280, "h": 720, "note": "clicked Continue"})
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "agent-only")
        self.assertIn("clicked Continue", lk["presence"]["reason"])

        # JSON probe with locked=True and idle_sec=0 -> idle; failing probe during setup mode -> unknown with error.
        os.environ["HOUSESITTER_IDLE_CMD"] = self.write_idle_script(json.dumps({"idle_sec": 0, "locked": True}))
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "idle")
        self.assertTrue(lk["presence"]["screen_locked"])
        self.assertEqual(lk["presence"]["hid_idle_sec"], 0)

        os.environ["HOUSESITTER_IDLE_CMD"] = self.write_idle_script("probe error\n", exit_code=1)
        lk, _ = self.call("sitter_look")
        self.assertEqual(lk["presence"]["state"], "unknown")
        self.assertIn("HOUSESITTER_IDLE_CMD exited 1", lk["presence"]["reason"])


if __name__ == "__main__":
    unittest.main()
