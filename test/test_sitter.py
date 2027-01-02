"""The sitter (device/sitter.py): the same scenarios as src/watchdog.mjs, plus its own I/O, with fakes."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import base64
import contextlib
import hashlib
import hmac
import io
import json
import urllib.error
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import types
import unittest
import unittest.mock
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "device"))
import sitter as W  # noqa: E402
from fake_tables import FakeTables  # noqa: E402
from lock_frames import old_lesson  # noqa: E402

W.SLEEP = lambda sec: None  # the guard waits minutes between looks on a real KVM; tests never wait

FAKE_JPEG = (bytes.fromhex("ffd8ffdb004300") + b"\x01" * 64 + bytes.fromhex("ffc0000b080010001001011100")
             + bytes.fromhex("ffc400140001") + bytes(16) + bytes.fromhex("ffc400141001") + bytes(16)
             + bytes.fromhex("ffda0008010100003f0000ffd9"))


def scratch():
    return tempfile.mkdtemp()  # in the sandbox hermetic.py removes


CASES = json.load(open(os.path.join(ROOT, "spec", "watchdog-cases.json")))


def play(sc):
    mem, ledger, got = None, [], []
    for st in sc["steps"]:
        now = st["t"] * 60000
        mem, actions = W.tick(mem, ledger, st["obs"], now, sc["caps"])
        for a in actions:
            if a["kind"] == "wait":
                continue
            ledger.append({"at": now, "kind": a["kind"], "state": mem["state"]})
            if a["kind"] == "notify" and mem.get("incident"):
                mem["incident"]["notified_at"] = now
        got.append({"t": st["t"], "state": mem["state"], "actions": [a["kind"] for a in actions]})
    return got


class Scenarios(unittest.TestCase):
    def test_agent_reply_health(self):
        for row in CASES["reply_health"]:
            self.assertEqual(W.reply_state(row["sample"], row["now"]), row["state"], row["name"])

    def test_reply_since_last_memory_kill(self):
        for row in CASES["oom_response"]:
            self.assertEqual(W.oom_response(row["agent"], row["killed_at"], row["now"]), row["response"], row["name"])

    def test_shared_scenarios(self):
        for sc in CASES["scenarios"]:
            got = play(sc)
            for i, st in enumerate(sc["steps"]):
                with self.subTest(scenario=sc["name"], t=st["t"]):
                    self.assertEqual(got[i]["state"], st["state"], got[i])
                    self.assertEqual(got[i]["actions"], st["actions"], got[i])


class Screen(unittest.TestCase):
    def test_classify(self):
        self.assertEqual(W.classify_screen("Ada Lovelace\nEnter Password\nRestart  Shut Down"), "login")
        self.assertEqual(W.classify_screen("FileVault\nEnter Password\nRestart"), "filevault")
        self.assertEqual(W.classify_screen("Finder File Edit View Go Window Help\nEnter Password"), "desktop")
        self.assertEqual(W.classify_screen(""), "blank")
        self.assertEqual(W.classify_screen(None), "unknown")
        self.assertEqual(W.classify_screen("Ada\nEnter Password", ["Ada"]), "login")
        self.assertEqual(W.classify_screen("Ada\nEnter Password"), "unknown")

    def test_clock(self):
        mem = {}
        self.assertIsNone(W.clock_ticking(mem, "Sat 9:41 PM"))
        self.assertTrue(W.clock_ticking(mem, "Sat 9:42 PM"))
        self.assertTrue(W.clock_ticking(mem, "Sat 9:42 PM"))
        self.assertFalse(W.clock_ticking(mem, "Sat 9:42 PM"))
        self.assertIsNone(W.clock_ticking(mem, ""))

    def test_restamp_times_from_before_the_clock_synced(self):
        now = W.CLOCK_SET + 5
        mem = {"since": 75121, "raw_since": 75121, "incident": {"started": 75121}}
        self.assertEqual(W.restamp(dict(mem, incident=dict(mem["incident"])), 75200), mem)  # clock still unset: leave it
        self.assertEqual(W.restamp(mem, now), {"since": now, "raw_since": now, "incident": {"started": now}})
        self.assertEqual(W.restamp({"since": now - 1}, now), {"since": now - 1})


class FakeKvmd:
    def __init__(self, online=True, text="Finder File Edit View Go Window Help", clocks=("9:41", "9:42")):
        self.online, self.text, self.clocks, self.calls, self.posts = online, text, list(clocks), [], []

    def json(self, path):
        self.calls.append(path)
        if path == "/streamer":
            return {"streamer": {"source": {"online": self.online}}}
        if "ocr_left" in path:
            return self.clocks.pop(0) if len(self.clocks) > 1 else self.clocks[0]
        if path.startswith("/streamer/snapshot"):
            return self.text
        raise AssertionError(path)

    def get(self, path, timeout=15):
        self.calls.append(path)
        return b'{"ok":true}'

    def post(self, path, body=None, timeout=60):
        self.posts.append((path, body))
        return b'{"ok":true}'


class FakePlug:
    def __init__(self, on=True, watts=12.0):
        self.on_, self.watts, self.calls = on, watts, []

    def status(self):
        return {"on": self.on_, "watts": self.watts}

    def cycle(self, off_sec=10):
        self.calls.append(("cycle", off_sec))
        return {"was_on": True}

    def on(self):
        self.calls.append(("on",))
        return {"was_on": False}


class PassiveObservation(unittest.TestCase):
    def test_direct_command_does_not_run_a_would_act_pass(self):
        kvmd, power = FakeKvmd(), FakePlug()
        state = {"mem": {"state": "filevault", "since": 1}, "ledger": []}
        config = {"name": "fixture", "rules": {}, "outbox": {}}
        out = io.StringIO()
        def loaded(name, default):
            return {"config.json": config, "state.json": state}.get(name, default)
        with patch.object(W, "Kvmd", return_value=kvmd), \
                patch.object(W, "StreamWarm", side_effect=lambda *a, **k: contextlib.nullcontext()), \
                patch.object(W, "load", side_effect=loaded), \
                patch.object(W, "load_secret", return_value=None), \
                patch.object(W, "make_power", return_value=power), \
                patch.object(W, "hdmi_mode", return_value=(1920, 1080)), \
                patch.object(W, "_dump_frame", return_value=b""), \
                patch.object(W, "frame_jpeg", return_value=FAKE_JPEG) as jpeg, \
                patch.object(W, "frame_grid", return_value=bytes(144)), \
                patch.object(W, "frame_id", return_value="f2.1.cells.live.tag"), \
                patch.object(W, "once", side_effect=AssertionError("maintenance pass")), \
                patch.object(W, "nudge_pointer", side_effect=AssertionError("pointer moved")), \
                patch.object(W, "save_state", side_effect=AssertionError("state written")), \
                patch.object(W, "save", side_effect=AssertionError("status written")), \
                patch.object(W, "notify", side_effect=AssertionError("notification sent")), \
                patch.object(W, "heartbeat", side_effect=AssertionError("heartbeat sent")), \
                patch("sys.stdout", out):
            code = W.main(["do", "observe_screen", '{"expected_mac":"fixture"}'])
        self.assertEqual(code, 0, out.getvalue())
        self.assertTrue(json.loads(out.getvalue())["ok"])
        self.assertFalse(jpeg.call_args.kwargs["nudge"])
        self.assertEqual(state, {"mem": {"state": "filevault", "since": 1}, "ledger": []})
        self.assertEqual(kvmd.posts, [])
        self.assertEqual(power.calls, [])

    def test_missing_frames_do_not_trigger_actions_or_persist_a_pass(self):
        kvmd, power = FakeKvmd(), FakePlug()
        original = W.frame_jpeg
        run = lambda *a, **k: types.SimpleNamespace(returncode=0, stdout=b"\xff\xd8frame\xff\xd9")

        def jpeg(k, width=None, nudge=True):
            return original(k, run=run, width=width, nudge=nudge)

        with patch.object(W, "hdmi_mode", return_value=(1920, 1080)), \
                patch.object(W, "_dump_frame", return_value=b""), \
                patch.object(W, "frame_jpeg", side_effect=jpeg), \
                patch.object(W, "grid_of", return_value=None), \
                patch.object(W, "load", return_value=None), \
                patch.object(W, "nudge_pointer", side_effect=AssertionError("pointer moved")), \
                patch.object(W, "once", side_effect=AssertionError("maintenance pass")), \
                patch.object(W, "save_state", side_effect=AssertionError("state written")), \
                patch.object(W, "save", side_effect=AssertionError("status written")), \
                patch.object(W, "notify", side_effect=AssertionError("notification sent")), \
                patch.object(W, "heartbeat", side_effect=AssertionError("heartbeat sent")):
            for op in ("look", "observe_screen", "screenshot"):
                result = W.handle({"op": op, "args": {}}, {"name": "fixture"}, kvmd, power, lambda m: None, 10**12, {})
                if op == "screenshot":
                    self.assertTrue(result["ok"], result)
                else:
                    self.assertFalse(result["ok"], result)
                    self.assertEqual(result["code"], "action-unavailable")
        self.assertEqual(kvmd.posts, [])
        self.assertEqual(power.calls, [])

    def test_offline_or_unidentified_picture_cannot_be_a_fresh_capture(self):
        jpg = FAKE_JPEG
        for online, frame, image in ((False, "f2.1.cells.offline.tag", jpg), (True, None, jpg), (True, "f2.1.cells.live.tag", b""),
                                     (True, "f2.1.cells.live.tag", bytes.fromhex("ffd8ffc0000b080010001001011100ffd9"))):
            kvmd, power = FakeKvmd(online=online), FakePlug()
            with self.subTest(online=online, frame=frame, image=image), \
                    patch.object(W, "look", return_value={"reads_as": "unknown"}), \
                    patch.object(W, "snapshot_jpeg", return_value=image), \
                    patch.object(W, "frame_grid", return_value=bytes(144)), \
                    patch.object(W, "frame_id", return_value=frame), \
                    patch.object(W, "save_state", side_effect=AssertionError("state written")), \
                    patch.object(W, "notify", side_effect=AssertionError("notification sent")):
                result = W.handle({"op": "observe_screen", "args": {}}, {"name": "fixture"}, kvmd, power, lambda m: None, 10**12, {})
                self.assertFalse(result["ok"], result)
                self.assertEqual(kvmd.posts, [])
                self.assertEqual(power.calls, [])

    def test_pairing_mismatch_refuses_before_reading_the_device(self):
        kvmd, power = FakeKvmd(), FakePlug()
        result = W.handle({"op": "observe_screen", "args": {"expected_mac": "other"}},
                          {"name": "fixture"}, kvmd, power, lambda m: None, 10**12, {})
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "action-unavailable")
        self.assertEqual(kvmd.calls, [])
        self.assertEqual(kvmd.posts, [])
        self.assertEqual(power.calls, [])


class Io(unittest.TestCase):
    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.logs = []
        self._arp = W.arp_alive

    def tearDown(self):
        W.arp_alive = self._arp

    def test_arp(self):
        table = "IP address HW type Flags HW address Mask Device\n10.0.0.5 0x1 0x2 aa:bb:cc:dd:ee:ff * eth0\n10.0.0.6 0x1 0x0 00:00:00:00:00:00 * eth0\n"
        same = lambda ips: ips  # noqa: E731
        self.assertTrue(W.arp_alive(["10.0.0.5"], [], run=lambda *a, **k: None, read=lambda: table, on_link=same))
        self.assertFalse(W.arp_alive(["10.0.0.6"], [], run=lambda *a, **k: None, read=lambda: table, on_link=same))
        self.assertFalse(W.arp_alive(["10.0.0.5"], ["11:22:33:44:55:66"], run=lambda *a, **k: None, read=lambda: table, on_link=same))
        self.assertIsNone(W.arp_alive([], [], run=lambda *a, **k: None, read=lambda: table, on_link=same))
        # The Mac on another network than the KVM: ARP is skipped, never "down".
        self.assertIsNone(W.arp_alive(["10.0.0.5"], [], run=lambda *a, **k: None, read=lambda: table, on_link=lambda ips: []))

    def test_on_link(self):
        route = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n" \
                "eth0\t00000000\t0100000A\t0003\t0\t0\t0\t00000000\n" \
                "eth0\t0000000A\t00000000\t0001\t0\t0\t0\t00FFFFFF\n"
        self.assertEqual(W.local_ips(["10.0.0.20", "192.168.50.86"], read_route=lambda: route), ["10.0.0.20"])

    def test_the_rules_never_see_a_restart_of_the_kvms_own_stream(self):
        # As the last act, it would hide the power cycle before it that didn't help.
        old = [{"at": 1, "kind": k, "id": k} for k in ("power_cycle", "revive")]
        W.save("state.json", {"mem": None, "ledger": old})
        with patch.object(W, "tick", side_effect=W.tick) as tick:
            W.once({"name": "studio", "mac_ips": []}, FakeKvmd(online=True, text="Finder File Edit View Go Window Help", clocks=("9:41",)), None, self.logs.append, now=60000)
        self.assertEqual([e["kind"] for e in tick.call_args[0][1]], ["power_cycle"])

    def test_hang_power_cycles_through_the_plug_once(self):
        cfg = {"name": "studio", "mac_ips": []}
        kvmd = FakeKvmd(online=True, text="Finder File Edit View Go Window Help", clocks=("9:41",))
        plug = FakePlug(on=True, watts=14)
        W.arp_alive = lambda ips, macs: False
        W.save("state.json", {"mem": None, "ledger": [], "plug_proven": {"plug": None, "at": 1}})
        statuses = [W.once(cfg, kvmd, plug, self.logs.append, now=t * 60000) for t in range(0, 8)]
        self.assertEqual(statuses[0]["state"], "degraded")
        self.assertEqual([s["state"] for s in statuses[5:]], ["hung", "hung", "hung"])
        self.assertEqual(plug.calls, [("cycle", 10)])
        self.assertTrue(any("power_cycle" in l for l in self.logs))
        with open(os.path.join(self.dir, "status.json")) as f:
            st = json.load(f)
        self.assertEqual(st["name"], "studio")
        with open(W.__file__, "rb") as source:
            self.assertEqual(st["sitter_sha256"], hashlib.sha256(source.read()).hexdigest())

    def test_filevault_without_a_password_on_the_sitter_you_hear_once(self):
        sent = []
        cfg = {"name": "studio", "notify": {"kind": "webhook", "url": "https://example.invalid/hook"}, "rules": {"filevault_wait_min": 0}}
        kvmd = FakeKvmd(online=True, text="FileVault\nAda Lovelace\nEnter Password\nRestart")
        W.arp_alive = lambda ips, macs: None

        class Resp:
            status = 202
            def __enter__(self): return self
            def __exit__(self, *a): return False

        orig = W.notify
        W.notify = lambda cfg, s, b, opener=None: sent.append((s, b)) or "posted 202"
        try:
            for t in range(0, 4):
                W.once(cfg, kvmd, None, self.logs.append, now=t * 60000)
        finally:
            W.notify = orig
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][0], "studio is waiting to be unlocked")
        self.assertNotIn("hid", " ".join(kvmd.calls))

    def test_unlocks_with_its_own_password_only_at_the_prompt(self):
        key = b"k" * 32
        W.store_secret("mac", "fake-filevault-password", key=key)
        orig = W.load_secret
        W.load_secret = lambda name, k=None: orig(name, key)
        try:
            # The FileVault screen after a boot (OCR reads it as such); a plain lock screen stays locked (OnlyAfterABoot).
            kvmd = FakeKvmd(online=True, text="FileVault\nAda Lovelace\nEnter Password\nRestart Shut Down")
            W.arp_alive = lambda ips, macs: None
            st = W.once({"name": "studio"}, kvmd, None, self.logs.append, now=0)
            self.assertEqual(st["state"], "filevault")
            self.assertEqual(st["actions"], [], "disarmed by default: a stored password is never typed")
            self.assertFalse(any(p[0].startswith("/hid/print") for p in kvmd.posts))
            W.set_password_trust("verified", "test")
            st = W.once({"name": "studio"}, kvmd, None, self.logs.append, now=60000)
            self.assertEqual([a["kind"] for a in st["actions"]], ["unlock"])
            self.assertIn("typed the password", st["actions"][0]["result"])
            self.assertIn(("/hid/print?limit=0&slow=1", b"fake-filevault-password"), kvmd.posts)
            self.assertEqual(kvmd.posts[-1][0], "/hid/events/send_key?key=Enter")
            self.assertNotIn("fake-filevault-password", " ".join(self.logs) + json.dumps(st))
            # The same request at the desktop is refused: it never types into an app.
            kvmd2 = FakeKvmd(online=True)
            self.assertIn("refused", W.unlock({}, kvmd2, {"ledger": []}, 120000, secret=lambda n: "pw"))
            self.assertFalse(any(p[0].startswith("/hid/print") for p in kvmd2.posts))
        finally:
            W.load_secret = orig

    def test_dry_run_acts_on_nothing(self):
        cfg = {"name": "m", "dry_run": True}
        plug = FakePlug(on=False, watts=0)
        W.arp_alive = lambda ips, macs: False
        for t in range(0, 5):
            W.once(cfg, FakeKvmd(online=False), plug, self.logs.append, now=t * 60000)
        self.assertEqual(plug.calls, [])
        self.assertTrue(any("dry-run: would power_on" in l for l in self.logs))


class Secrets(unittest.TestCase):
    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir

    def test_sealed_root_only_and_bound_to_the_device(self):
        a, b = b"a" * 32, b"b" * 32
        r = W.store_secret("mac", "s3cret-Pass_word", key=a)
        self.assertEqual(r, {"stored": "mac", "bound_to": "given"}, "the receipt says nothing about the value, not even its length")
        p = os.path.join(self.dir, "mac.cred")
        self.assertEqual(os.stat(p).st_mode & 0o777, 0o600)
        self.assertNotIn("s3cret", open(p).read())
        self.assertEqual(W.load_secret("mac", a), "s3cret-Pass_word")
        self.assertIsNone(W.load_secret("mac", b), "a copied file does not open on another device")
        with self.assertRaises(ValueError):
            W.store_secret("mac", "two\nlines", key=a)
        for bad in ("Setup", "1st", "has space", "../mac", "a" * 33, ""):
            with self.assertRaises(ValueError, msg=bad):
                W.store_secret(bad, "x", key=a)

    def test_device_key_prefers_hardware_ids(self):
        f = os.path.join(self.dir, "cid")
        with open(f, "w") as h:
            h.write("1501004d4d433332470a\n")
        k1, how = W.device_key([f])
        self.assertEqual(how, "hardware")
        self.assertEqual(k1, W.device_key([f])[0])


PEER_CASES = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "spec", "peer-sign-cases.json")))


class PeerTrust(unittest.TestCase):
    """A signed request from a key the owner installed is the owner's own; anything else is just text."""

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.now = 1795194000  # 2026-11-20T17:00:00Z
        self.auth = {"by": "Owner", "on": "2026-11-20", "ops": ["root-key", "seal-secret", "signin"], "quote": "kvm has standing auth"}
        self._dk = W.device_key
        W.device_key = lambda *a, **k: (b"k" * 32, "given")
        self.addCleanup(setattr, W, "device_key", self._dk)

    def signed(self, msg, key=None):
        m = dict(msg)
        m["sig"] = {"kid": "mac-mini", "mac": hmac.new(bytes.fromhex(key or PEER_CASES["key"]), W.peer_canonical(m).encode(), hashlib.sha256).hexdigest()}
        return m

    def test_vectors_match_the_node_signer(self):
        for c in PEER_CASES["cases"]:
            with self.subTest(c["name"]):
                self.assertEqual(hmac.new(bytes.fromhex(PEER_CASES["key"]), W.peer_canonical(c["msg"]).encode(), hashlib.sha256).hexdigest(), c["mac"])

    def test_verified_and_authorized_when_the_owner_said_so(self):
        W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", self.auth)
        m = self.signed({"id": "a1", "at": "2026-11-20T17:00:00Z", "from": "copilot-0e4b7d7c@mini", "to": "housesitter", "op": "root-key", "text": "ecdsa-sha2-nistp256 AAAA"})
        r = W.peer_verify(m, self.now)
        self.assertEqual((r["verified"], r["authorized"], r["kid"], r["by"], r["op"]), (True, True, "mac-mini", "Owner", "root-key"))
        signin = self.signed({"id": "s1", "at": "2026-11-20T17:00:00Z", "from": "shepherd@host", "to": "housesitter", "op": "signin", "text": "what: SSO\nwhy: job paused\nresume: job-resume"})
        sr = W.peer_verify(signin, self.now)
        self.assertEqual((sr["verified"], sr["authorized"], sr["kid"], sr["by"], sr["op"]), (True, True, "mac-mini", "Owner", "signin"))
        self.assertEqual(os.stat(os.path.join(self.dir, "peer-trust.json")).st_mode & 0o777, 0o600)
        with open(os.path.join(self.dir, "peer-trust.json")) as f:
            self.assertNotIn(PEER_CASES["key"], f.read())

    def test_status_says_a_key_is_usable_only_while_it_is_trusted(self):
        W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", self.auth)
        self.assertIs(W.secrets_held()["peer-mac-mini"], True)
        with open(W.peer_trust_path(), "w") as f:
            f.write("not json")
        self.assertIs(W.secrets_held()["peer-mac-mini"], False)

    def test_signin_fails_closed_when_standing_auth_omits_it_or_sig_is_invalid(self):
        legacy_auth = {"by": "Owner", "on": "2026-11-20", "ops": ["root-key", "seal-secret"], "quote": "legacy two-op auth"}
        W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", legacy_auth)
        base = {"id": "s2", "at": "2026-11-20T17:00:00Z", "from": "shepherd@host", "to": "housesitter", "op": "signin", "text": "what: SSO\nwhy: paused\nresume: unpause"}
        r = W.peer_verify(self.signed(base), self.now)
        self.assertEqual((r["verified"], r["authorized"], r["op"], r["reason"]), (True, False, "signin", "the owner has not authorized signin"))
        W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", {"by": "Owner", "on": "2026-11-20", "ops": ["signin"], "quote": "signin only"})
        ok = W.peer_verify(self.signed(base), self.now)
        self.assertEqual((ok["verified"], ok["authorized"], ok["op"], ok["by"]), (True, True, "signin", "Owner"))
        self.assertEqual(W.peer_verify(base, self.now)["reason"], "unsigned")
        tampered = self.signed(base)
        tampered["text"] = "what: other"
        self.assertEqual(W.peer_verify(tampered, self.now)["reason"], "bad signature")
        unknown = self.signed(base)
        unknown["sig"]["kid"] = "mac-other"
        self.assertEqual(W.peer_verify(unknown, self.now)["reason"], "unknown key")
        self.assertEqual(W.peer_verify(self.signed(base), self.now + 2 * 86400)["reason"], "stale")

    def test_everything_else_is_not_authorized(self):
        base = {"id": "a1", "at": "2026-11-20T17:00:00Z", "from": "x@mini", "to": "housesitter", "op": "root-key", "text": "install"}
        W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", None)
        self.assertEqual(W.peer_verify(self.signed(base), self.now)["reason"], "the owner has not authorized root-key")
        W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", self.auth)
        self.assertEqual(W.peer_verify(base, self.now)["reason"], "unsigned")
        tampered = self.signed(base)
        tampered["text"] = "install something else"
        self.assertEqual(W.peer_verify(tampered, self.now)["reason"], "bad signature")
        other = self.signed(base, key="ff" * 32)
        self.assertEqual(W.peer_verify(other, self.now)["reason"], "bad signature")
        unknown = self.signed(base)
        unknown["sig"]["kid"] = "mac-other"
        self.assertEqual(W.peer_verify(unknown, self.now)["reason"], "unknown key")
        self.assertEqual(W.peer_verify(self.signed(base), self.now + 2 * 86400)["reason"], "stale")
        self.assertEqual(W.peer_verify(self.signed(dict(base, op="format-disk")), self.now)["reason"], "no such op")
        plain = W.peer_verify(self.signed({k: v for k, v in base.items() if k != "op"}), self.now)
        self.assertEqual((plain["verified"], plain["authorized"]), (True, False), "a signed chat needs no authorization")
        with self.assertRaises(ValueError):
            W.peer_trust_add("mac-mini", PEER_CASES["key"], "mini", {"ops": ["everything"]})


class NoTextReader(unittest.TestCase):
    def test_a_kvm_without_one_is_not_asked(self):
        asked = []
        kvmd = types.SimpleNamespace(json=lambda path: asked.append(path) or "Enter Password")
        with patch.object(W, "StreamWarm", side_effect=lambda _: contextlib.nullcontext()), patch.object(W.os.path, "isdir", return_value=False):
            with patch.object(W, "is_gl", return_value=True), self.assertRaises(RuntimeError):
                W.ocr_text(kvmd)
            self.assertEqual(asked, [])
            with patch.object(W, "is_gl", return_value=False):
                self.assertEqual(W.ocr_text(kvmd), "Enter Password")


class TailnetRecovery(unittest.TestCase):
    START = ["/etc/init.d/S99tailscale", "start"]
    UP = subprocess.CompletedProcess([], 0, "123\n", "")
    DOWN = subprocess.CompletedProcess([], 1, "", "")
    UNKNOWN = subprocess.CompletedProcess([], 1, "", "cannot read processes")

    def setUp(self):
        self.root = scratch()
        self.config = os.path.join(self.root, "tailscale.json")
        self.calls, self.logs = [], []
        self.steps = []
        self.now = 1_800_000_000_000
        self.settings('{"enable":true}')

    def settings(self, text):
        with open(self.config, "w") as f:
            f.write(text)

    def service(self, cmd, **kwargs):
        self.assertIn(cmd, (self.START, ["pidof", "tailscaled"]))
        self.assertGreater(kwargs["timeout"], 0)
        self.calls.append(cmd)
        step = self.steps.pop(0)
        if isinstance(step, Exception):
            raise step
        return step

    def tick(self, *steps, resident=True, dry=False, script=True, awaited=False, gh=None):
        self.steps = list(steps)
        self.calls.clear()
        with patch.object(W, "HOME", self.root), patch.object(W, "TAILSCALE_CONFIG", self.config), \
                patch.object(W.os, "access", return_value=script), patch.object(W.subprocess, "run", side_effect=self.service), \
                patch.multiple(W, tailnet_self=lambda: None, boot_status=lambda: None, agent_status=lambda now: None, check_oom=lambda *_: None,
                               ustreamer_pids=lambda: [], streamer_forever_set=lambda: False), \
                patch.object(W, "observe", return_value={"awaited": True} if awaited else {"answers": True}):
            cfg = {"name": "studio", "dry_run": dry, "outbox": {"gist": "fake"} if gh else {}}
            W.once(cfg, None, None, self.logs.append, now=self.now, resident=resident, gh=gh)
            status = W.load("status.json", {})
            if awaited:
                self.assertEqual((status["state"], status["actions"]), ("awaited", []))
            return status.get("tailscaled")

    def test_resident_restores_an_enabled_absent_daemon_and_remembers_the_readback_without_an_outbox(self):
        status = self.tick(self.DOWN, subprocess.CompletedProcess([], 0), self.UP, awaited=True)
        self.assertEqual(self.calls, [["pidof", "tailscaled"], self.START, ["pidof", "tailscaled"]])
        self.assertEqual(status["state"], "running")
        self.assertEqual(status["last_start"], {"at": self.now, "result": "started"})
        self.assertEqual(status["checked_at"], self.now)
        self.now += 60000
        checked = self.tick(self.UP)
        self.assertEqual(checked, dict(status, checked_at=self.now))
        self.assertNotIn(self.START, self.calls)
        self.now += 900000
        self.assertEqual(self.tick(resident=False), checked)
        self.assertEqual(self.calls, [])

    def test_cached_service_does_not_gain_a_check_time_and_time_alone_does_not_publish(self):
        with patch.object(W, "HOME", self.root):
            W.save("state.json", {"ledger": [], "tailscaled": {"state": "running"}})
        self.assertEqual(self.tick(resident=False), {"state": "running"})
        posts = []
        gh = types.SimpleNamespace(seen=None, put=lambda _, files: posts.append(json.loads(files["studio.sitter.json"])))
        self.tick(self.UP, gh=gh)
        self.assertEqual(posts[0]["tailscaled"]["checked_at"], self.now)
        self.now += 60000
        self.assertEqual(self.tick(self.UP, gh=gh)["checked_at"], self.now)
        self.assertEqual(len(posts), 1)
        self.now += 60000
        self.tick(self.DOWN, subprocess.CompletedProcess([], 0), self.UP, gh=gh)
        self.assertEqual(len(posts), 2, "a new start is news even if the process is back by readback")
        self.assertEqual(posts[-1]["tailscaled"]["last_start"]["result"], "started")

    def test_never_start_without_both_positive_enablement_and_confirmed_absence(self):
        for text in ('{"enable":false}', '{"enable":1}', '{"enable":"true"}', '{}', 'null', '[]', '{'):
            self.settings(text)
            self.tick()
            self.assertEqual(self.calls, [], text)
        os.remove(self.config)
        self.tick()
        self.assertEqual(self.calls, [])
        self.settings('{"enable":true}')
        for probe in (self.UNKNOWN, subprocess.CompletedProcess([], 2, "", ""),
                      subprocess.CompletedProcess([], 0, "", ""), OSError(), subprocess.TimeoutExpired("pidof", 2)):
            self.assertEqual(self.tick(probe), {"state": "unknown", "checked_at": self.now})
            self.assertNotIn(self.START, self.calls)
        self.assertEqual(self.tick(script=False), {"state": "init script unavailable", "checked_at": self.now})
        self.assertEqual(self.calls, [])
        for kw in ({"dry": True}, {"resident": False}):
            self.tick(self.DOWN, **kw)
            self.assertNotIn(self.START, self.calls)

    def test_a_failed_or_unverified_start_is_visible_and_does_not_spin(self):
        for start, after, why in ((subprocess.CompletedProcess([], 1, "", "private"), self.DOWN, "start failed"),
                                  (subprocess.TimeoutExpired("start", 10), self.UNKNOWN, "start timed out"),
                                  (subprocess.CompletedProcess([], 0), self.DOWN, "still stopped"),
                                  (subprocess.CompletedProcess([], 0), self.UNKNOWN, "could not verify start")):
            self.now += 60000
            status = self.tick(self.DOWN, start, after)
            self.assertEqual(status["last_start"], {"at": self.now, "result": why})
            self.assertNotIn("private", json.dumps([self.logs, status]))
            self.now += 1000
            self.assertEqual(self.tick(self.DOWN)["last_start"], status["last_start"])
            self.assertNotIn(self.START, self.calls)

    def test_an_unavailable_check_does_not_reset_the_minute_between_starts(self):
        os.remove(self.config)
        self.assertIsNone(self.tick(), "no service on this device")
        self.settings('{"enable":true}')
        last = self.tick(self.DOWN, subprocess.CompletedProcess([], 0), self.UP)["last_start"]
        for text, script, state in ((None, True, "settings missing"), ("{", True, "cannot read settings"),
                                    ("{}", True, "unknown setting"), ('{"enable":false}', True, "disabled"),
                                    ('{"enable":true}', False, "init script unavailable")):
            self.now += 10000
            if text is None:
                os.remove(self.config)
            else:
                self.settings(text)
            self.assertEqual(self.tick(script=script), {"state": state, "checked_at": self.now, "last_start": last})
            self.assertEqual(self.calls, [])
        self.now = last["at"] + 59999
        self.assertEqual(self.tick(self.DOWN)["state"], "stopped")
        self.assertEqual(self.calls, [["pidof", "tailscaled"]])
        self.now += 1
        retried = self.tick(self.DOWN, subprocess.CompletedProcess([], 0), self.UP)
        self.assertEqual(self.calls, [["pidof", "tailscaled"], self.START, ["pidof", "tailscaled"]])
        self.assertEqual(retried["last_start"], {"at": self.now, "result": "started"})


@unittest.skipUnless(sys.platform.startswith("linux"), "needs Linux's processes, as on the KVM; CI runs it")
class TailnetRecoveryWithRealProcesses(unittest.TestCase):
    """TailnetRecovery fakes every process call. Here a process called tailscaled is really killed, the way the kernel
    kills one when memory runs out (SIGKILL), and the sitter finds it gone and starts it again (#1458)."""

    def pids(self):
        return subprocess.run(["pidof", "tailscaled"], capture_output=True, text=True).stdout.split()

    def wait_for(self, state):
        for _ in range(100):
            if W.tailscaled_state() == state:
                return
            time.sleep(0.05)
        self.fail("tailscaled was never %s" % state)

    def kill_ours(self):
        for pid in self.pids():
            if os.path.dirname(os.path.realpath("/proc/%s/exe" % pid)) == self.root:
                os.kill(int(pid), signal.SIGKILL)

    def test_a_killed_tailscaled_is_running_again_after_one_check(self):
        missing = [t for t in ("pidof", "start-stop-daemon") if not shutil.which(t)]
        why = "no %s here" % " or ".join(missing) if missing else "a real tailscaled runs here" if self.pids() else None
        if why:
            self.assertFalse(os.environ.get("CI"), "CI must run this: " + why)
            self.skipTest(why)
        self.root = os.path.realpath(scratch())
        self.addCleanup(self.kill_ours)
        config, daemon, init = (os.path.join(self.root, n) for n in ("tailscale.json", "tailscaled", "S99tailscale"))
        with open(config, "w") as f:
            f.write('{"enable": true}')
        shutil.copy(os.path.realpath(shutil.which("sleep")), daemon)
        with open(init, "w") as f:
            # The KVM's own line, so the killed one's PID file is still there at the restart. Its script then sets up
            # routing, which gives the program time to appear; this one waits for it.
            f.write('#!/bin/sh\n[ "$1" = start ] || exit 2\nstart-stop-daemon -S -b -m -p %s.pid -x %s -- 300 || exit 1\n'
                    'until pidof tailscaled >/dev/null; do sleep 0.05; done\n' % (daemon, daemon))
        os.chmod(init, 0o755)
        logs = []
        with patch.object(W, "TAILSCALE_CONFIG", config), patch.object(W, "TAILSCALE_INIT", init):
            subprocess.run([init, "start"], check=True, timeout=10)
            before = self.pids()
            self.assertEqual(len(before), 1)
            healthy = W.keep_tailscaled(None, 1_800_000_000_000, logs.append)
            self.assertEqual((healthy, logs), ({"state": "running"}, []), "a running one is left alone")

            os.kill(int(before[0]), signal.SIGKILL)
            self.wait_for("stopped")
            status = W.keep_tailscaled(healthy, 1_800_000_060_000, logs.append)

            after = self.pids()
            self.assertEqual(len(after), 1)
            self.assertNotEqual(after, before, "a new process, not the killed one")
            self.assertEqual(status, {"state": "running", "last_start": {"at": 1_800_000_060_000, "result": "started"}})
            self.assertEqual(logs, ["tailscaled: started; running"])


class MemoryKills(unittest.TestCase):
    NOW = 1_800_000_000_000
    KERNEL = """[   98.001000] worker invoked oom-killer: private arguments
[   99.003000] oom-kill:constraint=CONSTRAINT_NONE,task=node,pid=42,uid=0
[  100.125000] Out of memory: Killed process 42 (node) total-vm:559000kB, anon-rss:143000kB, oom_score_adj:900
[  100.150000] oom_reaper: reaped process 42 (node), now anon-rss:0kB
[  760.000000] Memory cgroup out of memory: Killed process 81 (node) total-vm:880000kB, anon-rss:237000kB, oom_score_adj:900
[  764.000000] Out of memory: Kill process 90 (other) score 900 or sacrifice child
[  765.000000] test: Killed process 91 (worker) total-vm:800kB
"""

    def setUp(self):
        root = scratch()
        patches = [
            patch.dict(os.environ, HOUSESITTER_STATE_DIR=root),
            patch.multiple(W, HOME=root, TAILSCALE_CONFIG=os.path.join(root, "tailscale.json"), boot_status=lambda: None,
                           observe=lambda *args: {"answers": True}, tailnet_self=lambda: None, stops_idle=lambda: True,
                           ustreamer_pids=lambda: [], streamer_forever_set=lambda: True),
            patch.object(W, "kvm_boot_id", return_value="synthetic-boot"),
            patch.object(W, "kvm_uptime_s", return_value=800.0),
            patch.object(W.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, self.KERNEL, "")),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.posts = []
        self.gh = types.SimpleNamespace(seen=None, put=lambda _, files: self.posts.append(json.loads(files["studio.sitter.json"])))

    def tick(self, seconds, resident=True):
        W.kvm_uptime_s.return_value = 800.0 + seconds
        cfg = {"name": "studio", "outbox": {"gist": "fake"}}
        return W.once(cfg, None, None, self.fail, now=self.NOW + seconds * 1000, resident=resident, gh=self.gh)

    def test_two_kills_and_independent_reply_evidence_reach_status_and_outbox(self):
        W.subprocess.run.return_value.stdout = ""
        W.save("agent-processes.json", {"at": self.NOW, "daemon": True, "watcher": True})
        sample = {"checked_at": self.NOW, "pending": 0, "last_reply_created_at": self.NOW - 51000, "last_reply_at": self.NOW - 50000}
        W.save("watch-state.json", {"agent": sample})
        self.tick(0)
        W.subprocess.run.return_value.stdout = self.KERNEL
        seen = self.tick(1)
        self.assertEqual((seen["state"], seen["actions"]), ("healthy", []))
        kills = [{"uptime_ms": 100125, "at": self.NOW - 699875, "pid": 42, "process": "node"},
                 {"uptime_ms": 760000, "at": self.NOW - 40000, "pid": 81, "process": "node"}]
        self.assertEqual(seen["oom"]["kills"], kills)
        self.assertEqual(seen["oom"]["agent_response"], "unknown")
        self.assertEqual(self.posts[-1]["oom"], seen["oom"])
        self.assertEqual(self.tick(60)["oom"]["kills"], kills)
        self.assertEqual(len(self.posts), 2, "rereading the ring is not another kill")
        W.subprocess.run.return_value.stdout = "[  875.000] unrelated private text\n"
        W.save("watch-state.json", {"agent": dict(sample, checked_at=self.NOW + 85000, last_reply_created_at=self.NOW + 79000, last_reply_at=self.NOW + 80000)})
        self.assertEqual(self.tick(90)["oom"]["kills"], kills, "retain evidence after the ring rolls over")
        self.assertEqual(len(self.posts), 3)
        self.assertEqual(self.posts[-1]["oom"]["agent_response"], "replied")
        saved = W.load("status.json", {})
        self.assertEqual(saved["oom"], self.posts[-1]["oom"])
        stale = W.handle({"op": "status"}, {}, None, None, self.fail, self.NOW + 300000, W.load("state.json", {}))["result"]
        self.assertEqual(stale["oom"]["agent_response"], "unknown")
        for private in ("private", "oom_score_adj", "synthetic-boot"):
            self.assertNotIn(private, json.dumps(self.posts))
        W.kvm_boot_id.return_value = "next-boot"
        self.assertEqual(self.tick(120)["oom"]["kills"], [])

    def test_new_reply_reaches_outbox_even_when_the_inbox_stays_idle(self):
        for seconds in (30, 150):
            now = self.NOW + seconds * 1000
            W.save("watch-state.json", {"agent": {"checked_at": now, "pending": 0,
                                                   "last_reply_created_at": now - 5000, "last_reply_at": now - 1000}})
            self.tick(seconds)
            self.assertEqual(self.posts[-1]["agent"]["last_reply_created_at"], now - 5000)
            self.assertEqual(self.posts[-1]["oom"]["agent_response"], "replied")
        self.tick(210)
        self.assertEqual(len(self.posts), 2, "the same reply does not need another post")

    def test_cached_reads_after_reboot_do_not_present_kills_from_last_boot(self):
        self.tick(0)
        W.kvm_boot_id.return_value = "another-boot"
        result = W.handle({"op": "status"}, {}, None, None, self.fail, self.NOW + 5000, W.load("state.json", {}))["result"]
        self.assertNotIn("oom", result)
        self.assertNotIn("oom", self.tick(10, resident=False))

    def test_read_failure_cannot_erase_a_kill_or_refresh_the_check(self):
        first = self.tick(0)["oom"]
        W.subprocess.run.side_effect = subprocess.TimeoutExpired("dmesg", 3)
        missed = self.tick(60)["oom"]
        self.assertEqual(missed["kills"], first["kills"])
        self.assertEqual(missed["checked_at"], self.NOW)
        self.assertIn("error", missed)
        self.assertEqual(self.tick(120, resident=False)["oom"], missed)
        W.subprocess.run.side_effect = None
        W.subprocess.run.return_value = subprocess.CompletedProcess([], 1, self.KERNEL, "private")
        W.kvm_boot_id.return_value = "next-boot"
        failed = self.tick(130)["oom"]
        self.assertIn("error", failed)
        self.assertFalse(failed.get("kills"))
        self.assertNotIn("private", json.dumps(failed))

    def test_only_kernel_victims_and_no_control_characters_or_trailing_data(self):
        W.subprocess.run.return_value.stdout = (
            "[  4] Out of memory: Kill process 55 (node) score 900 or sacrifice child\n"
            "[  5] oom-kill:task=node,pid=55,uid=0\n"
            "[  6] worker: Killed process 56 (node) total-vm:100kB\n"
            "[  7] Out of memory:\nKilled process 57 (node) private\n"
            "[  7.5] Out of memory: Killed process 59 (job(2)) total-vm:42kB, private\n"
            "<3>[  8.000000] [  T123] Out of memory: Killed process 58 (job\x1b) total-vm:42kB, private\n")
        self.assertEqual(self.tick(0)["oom"]["kills"], [
            {"pid": 59, "process": "job(2)", "uptime_ms": 7500, "at": self.NOW - 792500},
            {"pid": 58, "process": "job?", "uptime_ms": 8000, "at": self.NOW - 792000}])

    def test_boot_relative_time_when_the_clock_is_unset_and_bounded_kill_history(self):
        W.subprocess.run.return_value.stdout = "".join(
            "[ %d.000] Killed process %d (worker) total-vm:1800kB, anon-rss:100kB\n" % (n, n) for n in range(1, 30))
        self.NOW = 800000
        kills = self.tick(0)["oom"]["kills"]
        self.assertEqual([k["pid"] for k in kills], [27, 28, 29])
        self.assertEqual((kills[-1]["uptime_ms"], kills[-1]["at"]), (29000, None))
        self.NOW = 1_800_000_000_000
        self.assertEqual(self.tick(60)["oom"]["kills"][-1]["at"], self.NOW - 771000)


class AgentReplies(unittest.TestCase):
    def test_the_start_script_says_whether_an_idle_agent_leaves_memory(self):
        script = os.path.join(scratch(), "S99ouro")
        self.assertIsNone(W.stops_idle(script), "no agent here")
        for line, said in (("WORKER_IDLE_MINUTES=10", True), ("WORKER_IDLE_MINUTES=", False), ("MAX_OLD_SPACE_MB=160", False)):
            with open(script, "w") as f:
                f.write("#!/bin/sh\n%s\n" % line)
            self.assertIs(W.stops_idle(script), said)

    def test_hourly_status_does_not_refresh_a_stale_sample_or_treat_a_flush_as_a_reply(self):
        import runpy
        publisher = runpy.run_path(os.path.join(ROOT, "device", "ouro-agent", "publish-agent-status.py"))
        root, now = scratch(), 1_800_000_000_000
        with patch.object(W, "HOME", root), patch.dict(os.environ, HOUSESITTER_STATE_DIR=root):
            with open(os.path.join(root, "peer-log.jsonl"), "w") as f:
                print(json.dumps({"dir": "sent", "msg": {"at": "2026-11-09T12:00:00Z", "id": "x", "text": "private"}}), file=f)
                print(json.dumps({"dir": "flush"}), file=f)
                f.write('{"dir":')
            W.save("watch-state.json", {"agent": {"checked_at": now, "pending": 1, "oldest_at": now - 610000}})
            W.save("status.json", {"agent": dict(W.agent_status(now), debug="private"), "private": "private"})
            body = {"daemon": "daemon: running", "watcher": "watcher running (pid 123)"}
            publisher["add_health"](body, root, root, now)
            self.assertEqual((body["agent"]["state"], body["last_peer"]["id"]), ("stalled", "x"))
            self.assertNotIn("private", json.dumps(body))
            self.assertTrue(W.agent_status(now)["daemon"] and W.agent_status(now)["watcher"])
            publisher["add_health"](body, root, root, now + 3600000)
            self.assertEqual(body["agent"]["state"], "stale")
            self.assertNotIn("daemon", W.agent_status(now + 86400000))

    def test_stall_and_recovery_reach_the_outbox_and_notify_once_even_after_restart(self):
        root = scratch()
        t = 1_800_000_000_000
        cfg = {"name": "studio", "outbox": {"gist": "o"}, "notify": {"url": "https://example.invalid"}}
        posts, alerts = [], []
        gh = types.SimpleNamespace(seen=None, put=lambda _, files: posts.append(json.loads(files["studio.sitter.json"])))

        def tick(offset, pending, checked=None):
            now = t + offset
            sample = {"checked_at": now if checked is None else checked, "pending": pending, "oldest_at": t if pending else None,
                      "last_turn_at": now - 1000, "debug": "dummy message"}
            W.save("watch-state.json", {"agent": sample, "peer_requests": {"private-id": t}})
            return W.once(cfg, None, None, lambda line: None, now=now, gh=gh, resident=True)

        with patch.object(W, "HOME", root), patch.dict(os.environ, HOUSESITTER_STATE_DIR=root), \
                patch.object(W, "TAILSCALE_CONFIG", os.path.join(root, "tailscale.json")), \
                patch.object(W, "check_oom", return_value=None), \
                patch.object(W, "observe", return_value={"answers": True}), patch.object(W, "tailnet_self", return_value=None), \
                patch.object(W, "notify", side_effect=lambda _, subject, body, **kw: alerts.append((subject, body)) or "posted 200"):
            W.save("agent-processes.json", {"at": t, "daemon": True, "watcher": True})
            self.assertEqual(tick(0, 0)["agent"]["state"], "idle")
            self.assertEqual(tick(1000, 1)["agent"]["state"], "waiting")
            self.assertFalse(alerts)
            late = tick(600000, 1)
            self.assertTrue(late["agent"]["daemon"] and late["agent"]["watcher"])
            self.assertEqual((late["state"], late["agent"]["state"]), ("healthy", "stalled"))
            self.assertEqual(len(alerts), 1)
            tick(660000, 1)
            self.assertEqual(tick(720000, 0, checked=t)["agent"]["state"], "stale")
            tick(780000, 1)
            self.assertEqual(len(alerts), 1)
            tick(840000, 0)
            tick(900000, 0)
            self.assertEqual(len(alerts), 2)
            self.assertEqual([p["agent"]["state"] for p in posts], ["idle", "waiting", "stalled", "stale", "stalled", "idle"])
            for private in ("private-id", "dummy message"):
                self.assertNotIn(private, json.dumps([posts, alerts]))

    def drill_look(self, drill):
        """A sitter's looks, minutes after a message came, with this drill.json beside the agent's records."""
        root, t, alerts = scratch(), 1_800_000_000_000, []
        cfg = {"name": "studio", "notify": {"url": "https://example.invalid"}}
        iso = lambda minute: time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t / 1000 + minute * 60))
        W.save(os.path.join(root, "drill.json"), drill(iso))

        def look(minute, pending=1, obs=None):
            now = t + minute * 60000
            W.save(os.path.join(root, "watch-state.json"), {"agent": {"checked_at": now, "pending": pending, "oldest_at": t if pending else None}})
            with patch.object(W, "observe", return_value=dict(obs or {"answers": True})):
                W.once(cfg, None, None, lambda line: None, now=now, resident=True)
            return list(alerts)

        for p in (patch.object(W, "HOME", root), patch.dict(os.environ, HOUSESITTER_STATE_DIR=root),
                  patch.object(W, "TAILSCALE_CONFIG", os.path.join(root, "tailscale.json")), patch.object(W, "check_oom", return_value=None),
                  patch.object(W, "notify", side_effect=lambda _, subject, body, **kw: alerts.append(subject) or "posted 200")):
            p.start()
            self.addCleanup(p.stop)
        return look

    def test_a_drill_holds_the_note_until_it_ends_and_then_it_goes_out_once(self):
        look = self.drill_look(lambda iso: {"label": "an engine move", "until": iso(30)})
        self.assertEqual(look(11), [])
        self.assertEqual(look(29), [])
        self.assertEqual(look(30), ["studio's KVM agent has not replied"])
        self.assertEqual(len(look(31)), 1)

    def test_a_message_answered_during_a_drill_is_never_mentioned(self):
        look = self.drill_look(lambda iso: {"label": "an engine move", "until": iso(30)})
        look(11)
        look(20, pending=0)
        self.assertEqual(look(31, pending=0), [])

    def test_a_note_sent_before_a_drill_is_followed_by_its_good_news_during_it(self):
        look = self.drill_look(lambda iso: None)
        look(11)
        W.save(os.path.join(W.HOME, "drill.json"), {"label": "a fix", "until": "2099-01-01T00:00:00Z"})
        self.assertEqual(look(12), ["studio's KVM agent has not replied"])
        self.assertEqual(look(13, pending=0)[1:], ["studio's KVM agent is replying again"])

    def test_a_drill_without_a_readable_end_holds_nothing(self):
        for drill in ({"label": "x"}, {"label": "x", "until": None}, {"label": "x", "until": "later"}, {"label": "x", "until": 1e18}, {"until": "2099-01-01T00:00:00Z"}, ["x"]):
            with self.subTest(drill):
                self.assertEqual(self.drill_look(lambda iso: drill)(11), ["studio's KVM agent has not replied"])

    def test_a_mac_that_goes_down_during_a_drill_is_reported_as_usual(self):
        down = {"answers": False, "video": False, "screen": "blank"}
        told = []
        for drill in (lambda iso: None, lambda iso: {"label": "x", "until": iso(60)}):
            look = self.drill_look(drill)
            look(0, pending=0)
            told.append([look(minute, pending=0, obs=down) for minute in range(1, 16)])
        self.assertTrue(told[0][-1])
        self.assertEqual(told[0], told[1])

    def test_a_failed_notice_is_retried_and_a_dry_run_sends_nothing(self):
        cfg = {"name": "studio", "notify": {"url": "https://example.invalid"}}
        sample = {"state": "stalled", "pending": 2}
        st = {"ledger": [{"kind": "notify", "at": 61000, "result": "posted 200, emailed"}]}
        with patch.object(W, "HOME", scratch()), patch.object(W, "notify", side_effect=[OSError("offline"), "posted 200"]) as send:
            W.report_replies(dict(cfg, dry_run=True), st, sample, 0, lambda line: None)
            self.assertFalse(send.called)
            for now in (1000, 61000, 121000):
                W.report_replies(cfg, st, sample, now, lambda line: None)
            self.assertEqual(send.call_count, 2)
            self.assertEqual(W.emails_today(st["ledger"], 121000), 1, "a simultaneous Mac notice still counts")


class Inbox(unittest.TestCase):
    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.logs = []
        boot = patch.object(W, "kvm_boot_id", return_value="synthetic-boot")
        boot.start()
        self.addCleanup(boot.stop)

    def gh(self, cmd):
        class G:
            puts = []

            def get(self, gist, etag=None):
                tag = "e-%s" % cmd.get("id")
                if etag == tag:
                    return 304, etag, None
                return 200, tag, {"files": {"studio.cmd.json": {"content": json.dumps(cmd)}}}

            def put(self, gist, files):
                G.puts.append(files)
                return 200, None, {}
        return G()

    def test_expiry_survives_a_slow_get_and_recovery(self):
        cfg = {"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}
        at = 1_800_000_000_000
        cmd = {"v": 1, "id": "late", "op": "key", "args": {"combo": "a"}, "at": at, "ttl_ms": 300000}
        kvmd, g = FakeKvmd(), self.gh(cmd)
        get = g.get
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def slow_get(*args):
                clock.return_value += 300
                return get(*args)
            g.get = slow_get
            self.assertIsNone(W.poll_inbox(cfg, g, kvmd, None, self.logs.append))
        self.assertIn("late", W.load("state.json", {})["seen_ids"])
        self.assertIsNone(W.poll_inbox(cfg, self.gh(dict(cmd, at=at + 300000)), kvmd, None, self.logs.append, now=at + 300000))
        self.assertEqual(kvmd.posts, [])

    def test_future_invalid_and_overlong_deadlines_cannot_extend_the_window(self):
        cfg = {"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}
        now, kvmd = 1_800_000_000_000, FakeKvmd()
        for i, fields in enumerate([{"at": now + 1}, {"at": "bad"}, {"at": now - 300000},
                                    {"at": now - 300001, "ttl_ms": 999999999},
                                    {"at": now - 500, "ttl_ms": 500},
                                    *[{"at": now, "ttl_ms": t} for t in (None, False, "300000", 0, -1, 1.2)]]):
            with self.subTest(fields=fields):
                cmd = dict(fields, v=1, id=str(i), op="key", args={"combo": "a"})
                self.assertIsNone(W.poll_inbox(cfg, self.gh(cmd), kvmd, None, self.logs.append, now=now))
        self.assertEqual(kvmd.posts, [])
        fresh = dict(cmd, id="fresh", at=now - 299999, ttl_ms=300000)
        self.assertTrue(W.poll_inbox(cfg, self.gh(fresh), kvmd, None, self.logs.append, now=now)["ok"])

    def test_a_slow_screen_check_does_not_admit_an_expired_key(self):
        cfg = {"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}
        at, kvmd = 1_800_000_000_000, FakeKvmd()
        cmd = {"v": 1, "id": "slow", "op": "key", "args": {"combo": "a"}, "at": at}
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def desktop(*args):
                clock.return_value += 301
                return ("desktop",)
            with patch.object(W, "screen_read", desktop):
                self.assertFalse(W.poll_inbox(cfg, self.gh(cmd), kvmd, None, self.logs.append)["ok"])
        self.assertEqual(kvmd.posts, [])

    def test_a_request_that_expires_in_the_guard_cannot_start_an_action(self):
        cfg = {"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}
        at = 1_800_000_000_000
        cmd = {"v": 1, "id": "guard", "op": "power_cycle", "at": at}
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def guard(*args):
                clock.return_value += 301
            with patch.object(W, "cycle_guard", guard), patch.object(W, "write_ahead", side_effect=AssertionError("must stop before acting")) as start:
                reply = W.poll_inbox(cfg, self.gh(cmd), None, object(), self.logs.append)
            self.assertFalse(start.called)
            self.assertIn("expired", reply["result"])

    def test_a_blocking_ledger_write_cannot_extend_a_request(self):
        cfg = {"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}
        at, record = 1_800_000_000_000, W.write_ahead
        cmd = {"v": 1, "id": "ledger", "op": "power_cycle", "at": at}
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def slow_record(*args):
                clock.return_value += 301
                return record(*args)
            with patch.object(W, "cycle_guard", return_value=None), patch.object(W, "write_ahead", slow_record):
                reply = W.poll_inbox(cfg, self.gh(cmd), None, object(), self.logs.append)
            self.assertIn("expired", reply["result"])
            self.assertIn("expired", W.load("state.json", {})["ledger"][-1]["result"])
            self.assertEqual(W.budgets(W.load("state.json", {}), at + 301000)["cycles_day"][0], 0)

    def test_expiry_before_input_cannot_verify_a_trial_or_spend_an_attempt(self):
        at = 1_800_000_000_000
        st = {"ledger": []}
        W.set_password_trust("trial", "fixture", at)
        with patch.object(W, "type_password") as send:
            result = W.type_at_field({}, None, st, at, "fixture", "outbox", secret=lambda _: object(),
                                     visible=(True, "filevault", "frame"), expired=lambda: bool(st["ledger"]))
        self.assertFalse(send.called)
        self.assertIn("expired", result)
        self.assertNotEqual(W.settle_trial(at + 1000, True), "verified")
        self.assertEqual(W.budgets(W.load("state.json", {}), at + 1000)["unlock_hour"][0], 0)

    def test_resident_checks_the_standing_request_after_a_slow_observation_and_frame(self):
        at = 1_800_000_000_000
        W.want_desktop(10, "outbox:fixture", at, deadline=at + 1000)
        cfg = {"name": "studio", "unlock_lock_screen": "on_request"}
        self.assertFalse(W.desktop_wanted(at - 1))
        W.want_desktop(10, "outbox:fixture", at, deadline=at + 1000)
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def delayed(*args):
                clock.return_value += 2
                return {"screen": "login", "eyes": "frame", "prompt": {"visible": True, "kind": "lock"}}
            with patch.object(W, "TAILSCALE_CONFIG", os.path.join(W.HOME, "tailscale.json")), \
                    patch.object(W, "check_oom", return_value=None), \
                    patch.object(W, "observe", delayed), patch.object(W, "unlock_steps", return_value="unexpected") as attempt:
                W.once(cfg, None, None, self.logs.append, resident=True)
                self.assertFalse(attempt.called)
            clock.return_value = at / 1000
            W.want_desktop(10, "outbox:fixture", at, deadline=at + 1000)
            with patch.object(W, "wake", side_effect=AssertionError("no input after expiry")), patch.object(W, "classify_frame", return_value="black"):
                result = W.unlock_steps(cfg, None, {"ledger": []}, at, "fixture", "lock-watch", grab=delayed)
            self.assertIn("expired", result)

    def test_elapsed_time_and_a_new_boot_each_end_the_window_even_if_wall_time_stops(self):
        at = 1_800_000_000_000
        with patch.object(W, "kvm_boot_id", return_value="boot-one") as boot, patch.object(W.time, "monotonic", return_value=10) as elapsed:
            W.want_desktop(10, "outbox:fixture", at)
            self.assertTrue(W.desktop_wanted(at))
            elapsed.return_value += 301
            self.assertFalse(W.desktop_wanted(at))
            W.want_desktop(10, "outbox:fixture", at)
            boot.return_value = "boot-two"
            self.assertFalse(W.desktop_wanted(at))

    def test_a_captured_window_cannot_outlive_the_saved_grant(self):
        at = 1_800_000_000_000
        cfg = {"unlock_lock_screen": "on_request"}
        with patch.object(W.time, "time", return_value=at / 1000):
            W.want_desktop(10, "outbox:fixture", at)
            expired = W.standing_expiry(cfg, "lock-watch", at, None)
            self.assertFalse(expired())
            self.assertFalse(W.desktop_wanted(at + 301000))
            self.assertTrue(expired())

    def test_a_missing_boot_identity_or_a_racing_expiry_cannot_authorize_input(self):
        at = 1_800_000_000_000
        cfg = {"unlock_lock_screen": "on_request"}
        with patch.object(W, "kvm_boot_id", return_value=None):
            W.want_desktop(10, "outbox:fixture", at)
            self.assertFalse(W.desktop_wanted(at))
        with patch.object(W.time, "monotonic", return_value=0) as elapsed:
            W.want_desktop(10, "outbox:fixture", at)
            self.assertIn("grid", W.kinds_for(cfg, "lock-watch", at))
            elapsed.return_value = 301
            self.assertTrue(W.standing_expiry(cfg, "lock-watch", at, None)())

    def test_a_slow_lesson_match_cannot_click_a_tile_past_the_deadline(self):
        at = 1_800_000_000_000
        W.want_desktop(10, "outbox:fixture", at, deadline=at + 1000)
        cfg = {"name": "studio", "unlock_lock_screen": "on_request"}
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def slow_match(*args):
                clock.return_value += 2
                return {"click": [0.5, 0.5]}
            with patch.object(W, "grid_seen", slow_match), patch.object(W, "prompt_seen", return_value=(False,)), \
                    patch.object(W, "classify_frame", return_value="login"):
                clicks = []
                result = W.unlock_steps(cfg, None, {"ledger": []}, at, "fixture", "lock-watch", grab=lambda: {}, click=lambda *xy: clicks.append(xy))
            self.assertEqual(clicks, [])
            self.assertIn("expired", result)

    def test_an_expired_look_never_runs_rules_and_an_expired_desktop_request_cannot_linger(self):
        at = 1_800_000_000_000
        cfg = {"name": "studio", "unlock_lock_screen": "on_request", "outbox": {"gist": "o", "inbox": "i"}}
        with patch.object(W.time, "time", return_value=at / 1000) as clock:
            def slow_observation(*args, **kwargs):
                clock.return_value += 301
                return {"answers": True}
            with patch.object(W, "observe", slow_observation), patch.object(W, "tick", side_effect=AssertionError()) as rules:
                cmd = {"v": 1, "id": "look", "op": "look", "at": at}
                W.poll_inbox(cfg, self.gh(cmd), None, None, self.logs.append)
                self.assertFalse(rules.called)
            clock.return_value = at / 1000
            with patch.object(W, "grab_frame", slow_observation), patch.object(W, "ocr_text", side_effect=OSError()):
                cmd = dict(cmd, id="desktop", op="want_desktop")
                W.poll_inbox(cfg, self.gh(cmd), None, None, self.logs.append)
                self.assertFalse(W.lock_allowed(cfg, at + 300000))

    def test_click_key_type_and_replay(self):
        cfg = {"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}
        kvmd = FakeKvmd()
        now = 1_700_000_000_000
        g = self.gh({"v": 1, "id": "r1", "op": "click", "args": {"x": 960, "y": 540, "w": 1920, "h": 1080}, "at": now})
        rep = W.poll_inbox(cfg, g, kvmd, None, self.logs.append, now=now)
        self.assertTrue(rep["ok"])
        self.assertEqual(kvmd.posts[0][0], "/hid/events/send_mouse_move?to_x=17&to_y=30")
        self.assertIn("studio.reply.json", g.puts[-1])
        self.assertIsNone(W.poll_inbox(cfg, g, kvmd, None, self.logs.append, now=now), "unchanged inbox: 304, nothing runs")
        st = W.load("state.json", {})
        st.pop("inbox_etag")
        W.save("state.json", st)
        self.assertIsNone(W.poll_inbox(cfg, g, kvmd, None, self.logs.append, now=now), "the same id never runs twice")
        self.assertEqual(len(kvmd.posts), 3)
        W.save("state.json", {})
        rep = W.poll_inbox(cfg, self.gh({"v": 1, "id": "r2", "op": "key", "args": {"combo": "cmd+space"}, "at": now}), kvmd, None, self.logs.append, now=now)
        self.assertEqual(kvmd.posts[-1][0], "/hid/events/send_shortcut?keys=MetaLeft,Space")
        rep = W.poll_inbox(cfg, self.gh({"v": 1, "id": "r3", "op": "type", "args": {"text": "hello"}, "at": now}), kvmd, None, self.logs.append, now=now)
        self.assertEqual(kvmd.posts[-1], ("/hid/print?limit=0&slow=1", b"hello"))
        rep = W.poll_inbox(cfg, self.gh({"v": 1, "id": "r4", "op": "reboot", "at": now}), kvmd, None, self.logs.append, now=now)
        self.assertEqual(rep["code"], "action-unavailable")
        rep = W.poll_inbox(cfg, self.gh({"v": 1, "id": "r5", "op": "click", "args": {"x": 5000, "y": 1, "w": 1920, "h": 1080}, "at": now}), kvmd, None, self.logs.append, now=now)
        self.assertEqual(rep["code"], "input-invalid")
        self.assertIsNone(W.poll_inbox(cfg, self.gh({"v": 1, "id": "r6", "op": "status", "at": now - 3600000}), kvmd, None, self.logs.append, now=now), "stale requests are dropped")

    def test_keys(self):
        self.assertEqual(W.key_names("cmd+shift+4"), ["MetaLeft", "ShiftLeft", "Digit4"])
        self.assertEqual(W.key_names("Return"), ["Enter"])
        with self.assertRaises(ValueError):
            W.key_names("cmd+??")


class Glkvm(unittest.TestCase):
    """kvm-pilot's live GL-RM1PE findings (github.com/DustinTrap/kvm-pilot): API off by default, H.264 snapshots."""

    def test_enable_api_uncomments_only_the_api_blocks_once(self):
        d = scratch()
        conf = os.path.join(d, "nginx-kvmd.conf")
        with open(conf, "w") as f:
            f.write("server {\n    location / { root /usr/share/kvmd/web; }\n#    location /api {\n#        rewrite ^/api/(.*)$ /$1 break;\n#        proxy_pass http://kvmd;\n#    }\n    # a comment that stays\n}\n")
        self.assertEqual(W.enable_api(conf), 1)
        text = open(conf).read()
        self.assertIn("    location /api {\n        rewrite", text)
        self.assertIn("    # a comment that stays", text)
        self.assertTrue(os.path.exists(conf + ".orig-housesitter"))
        self.assertEqual(W.enable_api(conf), 0, "idempotent")

    def test_handed_h264_or_http_500_it_decodes_a_keyframe_and_never_touches_the_streamer(self):
        for answer in (b"\x00\x00\x00\x01\x41", RuntimeError("kvmd GET /streamer/snapshot -> HTTP 500")):
            class K:
                posts = []
                def get(self, p, timeout=15):
                    if isinstance(answer, Exception):
                        raise answer
                    return answer
                def post(self, p, body=None, timeout=60):
                    K.posts.append(p)
            self.assertEqual(W.snapshot_jpeg(K(), frame=lambda k: b"\xff\xd8frame"), b"\xff\xd8frame")
            self.assertEqual(K.posts, [], "no set_params: changing the streamer restarts it")

    def test_shrink_yuv420_keeps_every_nth_pixel_and_both_chroma_planes(self):
        w, h = 8, 4
        y = bytes(range(w * h)); u = bytes(100 + i for i in range(w * h // 4)); v = bytes(200 + i for i in range(w * h // 4))
        out, nw, nh = W.shrink_yuv420(y + u + v, w, h, 4)
        self.assertEqual((nw, nh), (4, 2))
        self.assertEqual(out[:8], bytes([0, 2, 4, 6, 16, 18, 20, 22]))
        self.assertEqual(out[8:], bytes([100, 102, 200, 202]))
        self.assertEqual(len(out), nw * nh * 3 // 2)
        same = W.shrink_yuv420(y + u + v, w, h, 1920)
        self.assertEqual(same, (y + u + v, w, h))

    def test_the_decoded_keyframe_is_shrunk_to_the_width_asked(self):
        w, h = 2560, 1440
        frame = bytes(w * h * 3 // 2)
        calls = []
        def run(cmd, capture_output=True, timeout=20, input=None):
            calls.append((cmd, input))
            if input is None:
                return types.SimpleNamespace(returncode=0, stdout=frame)
            return types.SimpleNamespace(returncode=0, stdout=b"\xff\xd8small")
        self.assertEqual(W.frame_jpeg(object(), run=run, width=1280), b"\xff\xd8small")
        enc, data = calls[-1]
        self.assertIn("1280x720", enc)
        self.assertEqual(len(data), 1280 * 720 * 3 // 2)

    def test_picture_children_are_expendable_before_the_pipeline_or_jpeg_decoder_starts(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        together = Barrier(2)

        def run(cmd, **kw):
            # Exercise only the launcher's shell, with a scratch proc file and a stand-in for the child.
            self.assertEqual(cmd[:2], ["sh", "-c"])
            self.assertIn("/proc/self/oom_score_adj", cmd[2])
            score = os.path.join(scratch(), "score")
            with open(score, "w") as f:
                f.write("0")
            if "ustreamer-dump" in cmd[-1]:
                together.wait(timeout=5)
            else:
                self.assertIn("ffmpeg", cmd)
            wrapper = cmd[2].replace("/proc/self/oom_score_adj", '"$SCORE"')
            child = subprocess.run(["sh", "-c", wrapper, "picture", "sh", "-c", 'read n < "$SCORE"; echo "$n"'],
                                   env={"SCORE": score}, capture_output=True, check=True)
            self.assertEqual(child.stdout, b"1000\n")
            return types.SimpleNamespace(returncode=0, stdout=bytes(160 * 90) if kw.get("input") else b"\xff\xd8small")

        with patch.object(sys, "platform", "linux"), ThreadPoolExecutor(2) as pool:
            raw = pool.submit(W._dump_frame, object(), run)
            self.assertEqual(W.frame_jpeg(object(), run=run), b"\xff\xd8small")
            self.assertTrue(raw.result())
            self.assertEqual(W.frame_grid(FrameGridWithoutFilters.jpeg(1280, 720), run=run), bytes(144))

    def test_a_killed_decoder_cannot_supply_a_partial_frame_that_looks_like_a_smaller_mode(self):
        run = lambda *a, **kw: types.SimpleNamespace(stdout=bytes(1280 * 720 * 3 // 2), returncode=137)
        self.assertIsNone(W.frame_raw(FakeKvmd(), run=run, nudge=False))
        with self.assertRaisesRegex(RuntimeError, "no picture"):
            W.frame_jpeg(FakeKvmd(), run=lambda *a, **kw: subprocess.CompletedProcess([], 137, b"\xff\xd8partial"), nudge=False)

    def test_a_static_screen_with_no_keyframe_is_nudged_then_the_grab_retried(self):
        good = bytes(1280 * 720 * 3 // 2)
        seq = [b"", good]  # first dump: no keyframe on a motionless screen; second: a frame after the nudge
        def run(cmd, capture_output=True, timeout=20):
            return types.SimpleNamespace(returncode=0, stdout=seq.pop(0))
        k = FakeKvmd()
        got = W.frame_raw(k, run=run)
        self.assertIsNotNone(got)
        self.assertEqual(seq, [], "it tried a second dump")
        self.assertTrue(any("send_mouse_move" in p for p, _ in k.posts), "it nudged the pointer to force a keyframe")

    @patch.object(sys, "platform", "linux")
    def test_a_dump_spans_a_keyframe_and_a_miss_is_read_for_longer_without_touching_a_passive_look(self):
        # As a Comet sends it at 60 fps: a keyframe every 60 frames, wherever the dump starts (2026-12-23).
        def camera(spacing, start, good, asked):
            def run(cmd, capture_output=True, timeout=20):
                self.assertIn("/proc/self/oom_score_adj", cmd[2])
                n = int(re.search(r"--count (\d+) ", cmd[-1]).group(1))
                asked.append(n)
                hit = any((start + i) % spacing == 0 for i in range(n))
                return subprocess.CompletedProcess(cmd, 0 if hit else 1, good if hit else b"")
            return run
        raw, jpg = bytes(1280 * 720 * 3 // 2), b"\xff\xd8\xffjpeg"
        for start in range(60):
            asked, k = [], FakeKvmd()
            self.assertIsNotNone(W.frame_raw(k, run=camera(60, start, raw, asked), nudge=False), start)
            self.assertEqual((len(asked), k.posts), (1, []))
        asked, k = [], FakeKvmd()
        self.assertIsNotNone(W.frame_raw(k, run=camera(200, 1, raw, asked), nudge=False))
        self.assertEqual((asked, k.posts), ([90, 240], []), "one longer read, and nothing pressed or moved")
        asked, k = [], FakeKvmd()
        self.assertEqual(W.frame_jpeg(k, run=camera(200, 1, jpg, asked), nudge=False), jpg)
        self.assertEqual((asked, k.posts), ([90, 240], []))

    def test_a_grab_that_decodes_first_time_never_nudges(self):
        good = bytes(1280 * 720 * 3 // 2)
        def run(cmd, capture_output=True, timeout=20):
            return types.SimpleNamespace(returncode=0, stdout=good)
        k = FakeKvmd()
        self.assertIsNotNone(W.frame_raw(k, run=run))
        self.assertEqual(k.posts, [], "no nudge when the first frame decodes")


class ClockGetsSet(unittest.TestCase):
    def test_time_sync_starts_again_until_the_clock_is_set(self):
        ran = []
        with unittest.mock.patch.object(W.os, "access", return_value=True):
            W.keep_clock(61000, run=lambda cmd, **k: ran.append(cmd))
            W.keep_clock(W.CLOCK_SET, run=lambda cmd, **k: ran.append(cmd))
        self.assertEqual(ran, [["/etc/init.d/S49ntp", "restart"]])


class Revive(unittest.TestCase):
    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.logs = []

    def test_restarts_the_streamer_and_rereads_the_screen(self):
        ran = []
        def run(cmd, capture_output=True, timeout=120):
            ran.append(cmd)
            return types.SimpleNamespace(returncode=0)
        k = FakeKvmd(online=True, text="Finder File Edit View Go Window Help")
        st = {"ledger": []}
        r = W.revive({"name": "mini"}, k, st, 0, "outbox:op", run=run, log=self.logs.append)
        self.assertTrue(r["ok"])
        self.assertTrue(r["result"]["restarted"])
        self.assertEqual(r["result"]["screen"], "desktop")
        self.assertTrue(any("kvmd" in " ".join(c) for c in ran), "it restarted kvmd")
        self.assertEqual(st["ledger"][-1]["kind"], "revive")

    def test_a_failed_restart_is_action_failed(self):
        def run(cmd, capture_output=True, timeout=120):
            return types.SimpleNamespace(returncode=1)
        r = W.revive({"name": "mini"}, FakeKvmd(), {"ledger": []}, 0, "outbox:op", run=run, log=self.logs.append)
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "action-failed")

    def test_budget_runs_out_after_the_hourly_limit(self):
        def run(cmd, capture_output=True, timeout=120):
            return types.SimpleNamespace(returncode=0)
        st = {"ledger": []}
        for i in range(6):
            self.assertTrue(W.revive({"name": "mini"}, FakeKvmd(), st, 1000 * i, "outbox:op", run=run)["ok"])
        r = W.revive({"name": "mini"}, FakeKvmd(), st, 6000, "outbox:op", run=run)
        self.assertEqual(r["code"], "action-unavailable")

    def test_handle_routes_the_op_and_touches_no_real_shell(self):
        orig = W.restart_kvmd
        W.restart_kvmd = lambda run=None: True
        try:
            k = FakeKvmd(online=True, text="Finder File Edit View Go Window Help")
            r = W.handle({"op": "revive"}, {"name": "mini"}, k, None, self.logs.append, 0, {"ledger": []}, via="outbox")
            self.assertTrue(r["ok"])
            self.assertTrue(r["result"]["restarted"])
        finally:
            W.restart_kvmd = orig


class BlePlug:
    """A Shelly over Bluetooth, as its documented framing and password behave. `link(mac)` is a connection to it."""

    def __init__(self, auth=None, watts=0.0, **conf):
        self.auth, self.watts, self.on, self.calls, self.links = auth, watts, True, [], 0
        self.conf = {"Switch": {"initial_state": "off", "auto_off": True}, "Cloud": {"enable": True}, "WiFi": {"ap": {"enable": True}}, "Matter": {"enable": True}, "jobs": [{"id": 1}], **conf}

    def link(self, mac, *how):
        self.links += 1
        return self

    def __enter__(self): return self
    def __exit__(self, *a): return False

    def write(self, uuid, data):
        if uuid == W.SHELLY["tx_ctl"]:
            self.want, self.buf = int.from_bytes(data, "big"), b""
            return
        self.buf += data
        if len(self.buf) == self.want:
            q = json.loads(self.buf)
            self.calls.append(q)
            self.out = json.dumps(dict(self.answer(q), id=q["id"])).encode()

    def read(self, uuid):
        if uuid == W.SHELLY["rx_ctl"]:
            return len(self.out).to_bytes(4, "big")
        part, self.out = self.out[:20], self.out[20:]
        return part

    def answer(self, q):
        m, p, sha = q["method"], q["params"], lambda x: hashlib.sha256(x.encode()).hexdigest()
        if m == "Shelly.GetDeviceInfo":
            return {"result": {"id": "shellyplugusg4-abc", "model": "S4PL-00116US", "auth_en": bool(self.auth), "matter": self.conf["Matter"]["enable"]}}
        if self.auth:
            a = q.get("auth")
            if not a or a["response"] != sha("%s:7:1:%s:auth:%s" % (self.auth, a["cnonce"], sha("dummy_method:dummy_uri"))):
                return {"error": {"code": 401, "message": json.dumps({"realm": "shellyplugusg4-abc", "nonce": 7, "nc": 1})}}
        if m == "Shelly.SetAuth":
            self.auth = p["ha1"]
        elif m.endswith(".SetConfig"):
            self.conf[m.split(".")[0]].update(p["config"])
        elif m.endswith(".GetConfig"):
            return {"result": self.conf[m.split(".")[0]]}
        elif m == "WiFi.GetStatus":
            sta = self.conf["WiFi"].get("sta") or {}
            ok = sta.get("enable") and sta.get("pass") == "right"
            return {"result": {"sta_ip": "192.168.1.60" if ok else "0.0.0.0", "status": "got ip" if ok else "connecting"}}
        elif m == "Schedule.DeleteAll":
            self.conf["jobs"] = []
        elif m == "Schedule.List":
            return {"result": {"jobs": self.conf["jobs"]}}
        elif m == "Switch.Set":
            self.on = p["on"]
        elif m == "Switch.GetStatus":
            was, self.on = self.on, True  # back on by itself after toggle_after
            return {"result": {"output": was, "apower": self.watts}}
        elif m == "Sys.GetStatus":
            return {"result": {"restart_required": True}}
        return {"result": {}}


class Ble(unittest.TestCase):
    def setUp(self):
        self.saved, W.SLEEP = (W.SLEEP, W.load_secret), lambda s: None
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(setattr, W, "HOME", W.HOME)
        W.HOME = tmp.name
        self.addCleanup(lambda: (setattr(W, "SLEEP", self.saved[0]), setattr(W, "load_secret", self.saved[1])))

    def adopt(self, plug, held=None, **kw):
        sealed = {"plug": held} if held else {}
        W.load_secret = sealed.get
        return sealed, lambda: W.adopt_plug(link=plug.link, seal=lambda n, v: sealed.update({n: v}), **dict({"find": lambda: {"AA:BB": "ShellyPlugUSG4-ABC"}}, **kw))

    def test_framing_and_the_password(self):
        ha1 = hashlib.sha256(b"admin:shellyplugusg4-abc:s3cret").hexdigest()
        g = BlePlug(auth=ha1, watts=3)
        self.assertEqual(W.ShellyBle("AA:BB", "s3cret", g.link, chunk=16).status(), {"on": True, "watts": 3})
        self.assertEqual(g.links, 1, "the 401 and its answer share one connection")
        self.assertEqual(W.ShellyBle("AA:BB", "s3cret", g.link).glance(), {"on": True, "watts": 3})
        self.assertEqual(g.calls[-1]["params"], {"id": 0}, "auth goes in the frame, beside params")
        self.assertNotIn("s3cret", json.dumps(g.calls))
        with self.assertRaisesRegex(RuntimeError, "wrong password"):
            W.ShellyBle("AA:BB", "other", g.link).cycle()
        a2 = W.shelly_rpc_auth({"message": json.dumps({"realm": "r", "nonce": "AAAA"})}, "pw", cnonce=5)
        self.assertEqual(a2["nc"], "00000001", "firmware 2.0+: eight hex digits")

    def test_adopt_makes_a_new_plug_safe_and_sees_it_come_back(self):
        g = BlePlug()
        sealed, adopt = self.adopt(g)
        r = adopt()
        self.assertTrue(r["ok"], r["checks"])
        self.assertIn("switches off and comes back by itself", r["checks"])
        self.assertEqual(r["power"], {"kind": "shelly-ble", "mac": "AA:BB", "id": "shellyplugusg4-abc", "model": "S4PL-00116US"})
        self.assertNotIn(sealed["plug"], json.dumps([r, g.calls]))
        self.assertIn("Shelly.Reboot", [c["method"] for c in g.calls])

    def test_adopt_never_switches_or_restarts_a_plug_in_use(self):
        g = BlePlug(watts=6.2)
        r = self.adopt(g)[1]()
        self.assertFalse({"Switch.Set", "Shelly.Reboot"} & {c["method"] for c in g.calls})
        self.assertNotIn("switches off and comes back by itself", r["checks"])

    def test_wifi_joins_a_plug_that_has_its_password_and_only_that_one(self):
        g = BlePlug()
        sealed, adopt = self.adopt(g)
        with self.assertRaisesRegex(RuntimeError, "adopt it first"):
            W.plug_wifi(W.ShellyBle("AA:BB", "s3cret", g.link), {"ssid": "home", "pass": "right"})
        adopt()
        p = W.ShellyBle("AA:BB", sealed["plug"], g.link)
        with self.assertRaisesRegex(RuntimeError, "its Wi-Fi is off again"):
            W.plug_wifi(p, {"ssid": "home", "pass": "wrong"}, sec=0)
        self.assertFalse(g.conf["WiFi"]["sta"]["enable"])
        self.assertEqual(W.plug_wifi(p, {"ssid": "home", "pass": "right"}), {"ok": True, "ip": "192.168.1.60", "password": sealed["plug"]})
        r = adopt()
        self.assertTrue(r["ok"] and g.conf["WiFi"]["sta"]["enable"], "adopting again keeps it on your network, with its own closed")

    def test_adopt_says_what_is_in_the_way(self):
        g = BlePlug(auth="someone else's")
        with self.assertRaisesRegex(RuntimeError, "password this KVM doesn't hold"):
            self.adopt(g)[1]()
        with self.assertRaisesRegex(RuntimeError, "no Shelly plug answers"):
            self.adopt(g, find=dict)[1]()
        with self.assertRaisesRegex(RuntimeError, "more than one"):
            self.adopt(g, find=lambda: {"A": "x", "B": "y"})[1]()

    def test_make_power(self):
        W.load_secret = {"plug": "s3cret"}.get
        p = W.make_power({"power": {"kind": "shelly-ble", "mac": "AA:BB:CC:DD:EE:FF"}})
        self.assertEqual((type(p), p.password), (W.ShellyBle, "s3cret"))
        self.assertIsInstance(W.make_power({"power": {"kind": "command", "cycle": "true"}}), W.CommandPower)
        self.assertIsNone(W.make_power({}))

    def test_a_plug_the_mac_is_not_on_is_never_used(self):
        plug = W.ShellyBle("AA:BB", None, BlePlug().link)
        self.assertEqual({k: W.caps_of({}, plug, {})[k] for k in ("plug", "ask")}, {"plug": False, "ask": True})
        self.assertIn("nothing shows", W.power_action("power_cycle", {}, None, plug, {}, 0, "page"))
        seen = {"plug_feeds": "AA:BB", "plug_proven": {"plug": "AA:BB", "at": 1}}
        self.assertTrue(W.caps_of({}, plug, {"plug_feeds": "AA:BB"})["plug"])
        self.assertFalse(W.caps_of({}, plug, seen)["ask"])
        other = W.caps_of({}, W.ShellyBle("CC:DD", None, BlePlug().link), seen)
        self.assertEqual((other["plug"], other["ask"]), (False, True), "a new plug earns both by itself")

    def test_turn_on_cuts_first_only_when_the_plug_says_the_mac_draws_nothing(self):
        for day, (watts, cut) in enumerate(((0.4, True), (14, False), (None, False)), 1):
            g = BlePlug(watts=watts)
            r = W.power_action("power_on", {"mac_ips": []}, FakeKvmd(online=False), W.ShellyBle("AA:BB", None, g.link), {"plug_feeds": "AA:BB"}, day * 86400000, "page")
            self.assertTrue(r.startswith("plug:"), r)
            self.assertEqual([c["params"]["on"] for c in g.calls if c["method"] == "Switch.Set"], [not cut], watts)

    def test_adopt_reads_the_watts_again_before_it_switches_off(self):
        g = BlePlug()
        r = self.adopt(g)[1]
        answer = g.answer
        def later(q):
            if q["method"] == "Script.List":
                g.watts = 14  # a cord moved while the settings were read back
            return answer(q)
        g.answer = later
        r()
        self.assertNotIn("Switch.Set", [c["method"] for c in g.calls])


class Power(unittest.TestCase):
    def test_command_power_runs_word_lists_without_a_shell(self):
        calls = []

        class Done:
            returncode, stdout, stderr = 0, '{"on": true, "watts": 3}', ""
        p = W.CommandPower({"cycle": "hass-cli switch toggle switch.mac", "status": ["plug", "status"]}, run=lambda a, **k: calls.append(a) or Done())
        self.assertEqual(p.status(), {"on": True, "watts": 3})
        p.cycle()
        self.assertEqual(calls, [["plug", "status"], ["hass-cli", "switch", "toggle", "switch.mac"]])
        with self.assertRaises(RuntimeError):
            p.on()


class Notify(unittest.TestCase):
    def test_ntfy_and_webhook(self):
        reqs = []

        class R:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False

        op = lambda req, timeout=10: reqs.append(req) or R()  # noqa: E731
        self.assertEqual(W.notify({"notify": {"kind": "ntfy", "url": "https://ntfy.sh/t"}}, "studio needs you", "body", opener=op), "posted 200")
        self.assertEqual(reqs[0].data, b"body")
        self.assertEqual(reqs[0].headers["Title"], b"studio needs you")
        W.notify({"notify": {"kind": "webhook", "url": "https://example.invalid/h"}}, "s", "b", opener=op)
        self.assertEqual(json.loads(reqs[1].data)["subject"], "s")
        self.assertIn("no notify target", W.notify({}, "s", "b", opener=op))

    def test_it_only_claims_it_can_tell_you_when_it_has_somewhere_to_say_it(self):
        self.assertFalse(W.caps_of({}, None)["notify"])
        self.assertFalse(W.caps_of({"notify": {"kind": "ntfy"}}, None)["notify"])
        self.assertTrue(W.caps_of({"notify": {"kind": "ntfy", "url": "https://ntfy.sh/t"}}, None)["notify"])


class NotifyEmail(unittest.TestCase):
    """notify.email: ntfy forwards the message to one address (its Email header), from an account, at most a few a day."""

    def setUp(self):
        W.HOME = scratch()
        self.reqs, self.refuse = [], None
        self.saved = W.load_secret
        W.load_secret = lambda name, key=None: "tk_fake" if name == "ntfy" else None
        cfg = {"name": "mini", "notify": {"kind": "ntfy", "url": "https://ntfy.sh/t", "email": "ari@example.com"}}
        self.cfg = cfg

        class R:
            status = 200
            def __enter__(s): return s
            def __exit__(s, *a): return False

        def op(req, timeout=10):
            self.reqs.append(req)
            if self.refuse and (req.get_header("Email") or (self.refuse[0] == 401 and req.get_header("Authorization"))):
                import io
                raise urllib.error.HTTPError(req.full_url, self.refuse[0], "Bad Request", {}, io.BytesIO(json.dumps({"code": self.refuse[1], "error": self.refuse[2]}).encode()))
            return R()
        self.op = op

    def tearDown(self):
        W.load_secret = self.saved

    def test_the_email_header_and_the_account_token(self):
        r = W.notify(self.cfg, "mini is stuck at FileVault", "body", opener=self.op, now=10 ** 12, ledger=[])
        self.assertEqual(r, "posted 200, emailed", "the address stays in the config, out of the log and ledger")
        self.assertEqual(self.reqs[0].get_header("Email"), "ari@example.com")
        self.assertEqual(self.reqs[0].get_header("Authorization"), "Bearer tk_fake")

    def test_no_email_without_the_option(self):
        cfg = {"notify": {"kind": "ntfy", "url": "https://ntfy.sh/t"}}
        self.assertEqual(W.notify(cfg, "s", "b", opener=self.op, now=1, ledger=[]), "posted 200")
        self.assertIsNone(self.reqs[0].get_header("Email"))
        self.assertIsNone(self.reqs[0].get_header("Authorization"), "the token rides only with an email")

    def test_one_address_only(self):
        cfg = {"notify": dict(self.cfg["notify"], email="a@example.com, b@example.com")}
        r = W.notify(cfg, "s", "b", opener=self.op, now=1, ledger=[])
        self.assertIn("no email", r)
        self.assertNotIn("@", r, "an address never reaches the log or ledger")
        self.assertIsNone(self.reqs[0].get_header("Email"))

    def test_the_daily_cap_counts_the_ledger(self):
        now = 10 ** 12
        ledger = [{"at": now - i * 3600000, "kind": "notify", "result": "posted 200, emailed ari@example.com"} for i in range(5)]
        r = W.notify(self.cfg, "s", "b", opener=self.op, now=now, ledger=ledger)
        self.assertEqual(r, "posted 200 (no email: today's 5 are used; a push only)")
        self.assertIsNone(self.reqs[0].get_header("Email"))
        self.assertIsNone(self.reqs[0].get_header("Authorization"))
        old = [dict(e, at=now - 25 * 3600000) for e in ledger]
        self.assertIn("emailed", W.notify(self.cfg, "s", "b", opener=self.op, now=now, ledger=old))
        cfg = {"notify": dict(self.cfg["notify"], email_per_day=1)}
        self.assertIn("today's 1 are used", W.notify(cfg, "s", "b", opener=self.op, now=now, ledger=ledger[:1]))

    def test_a_refused_email_still_sends_the_push(self):
        self.refuse = (400, 40053, "invalid request: anonymous email sending is not allowed")
        r = W.notify(self.cfg, "s", "b", opener=self.op, now=1, ledger=[])
        self.assertEqual(r, "posted 200 (ntfy wouldn't email: invalid request: anonymous email sending is not allowed; a push only)")
        self.assertEqual(len(self.reqs), 2)
        self.assertIsNone(self.reqs[1].get_header("Email"))
        self.assertIsNone(self.reqs[1].get_header("Authorization"))

    def test_a_revoked_token_never_costs_the_push(self):
        self.refuse = (401, 40101, "unauthorized")
        r = W.notify(self.cfg, "s", "b", opener=self.op, now=1, ledger=[])
        self.assertEqual(r, "posted 200 (ntfy wouldn't email: unauthorized; a push only)")
        self.assertIsNone(self.reqs[-1].get_header("Authorization"))

    def test_a_server_error_is_not_swallowed(self):
        self.refuse = (502, 0, "bad gateway")
        with self.assertRaises(urllib.error.HTTPError):
            W.notify(self.cfg, "s", "b", opener=self.op, now=1, ledger=[])

    def test_alert_test_emails_and_the_ledger_counts_it(self):
        W.save("state.json", {"mem": {"state": "healthy"}, "ledger": []})
        r = W.alert_test(self.cfg, None, None, lambda m: None, now=10 ** 12, opener=self.op)
        self.assertTrue(r["ok"], r)
        self.assertEqual(self.reqs[0].get_header("Email"), "ari@example.com")
        self.assertTrue(self.reqs[0].get_header("Title").startswith(b"TEST: "))
        self.assertEqual(W.emails_today(W.load("state.json", {})["ledger"], 10 ** 12 + 1), 1)

    def test_ntfy_is_a_secret_name(self):
        self.assertIn("ntfy", W.SECRET_NAMES)


class OwnerPing(unittest.TestCase):
    """notify: an agent tells the owner now, straight through the sitter's own notify target (no peer link), one line,
    optionally with a small picture; never through the outbox, never with a secret in it, 12 an hour."""
    MAC = "Synthetic-Mac-Pass_123"
    JPEG = b"\xff\xd8\xff\xe0fake-jpeg-frame\xff\xd9"

    def setUp(self):
        W.HOME = scratch()
        self.key = W.device_key
        W.device_key = lambda paths=None: (b"t" * 32, "given")
        W.store_secret("mac", self.MAC)
        self.cfg = {"name": "laptop", "notify": {"kind": "ntfy", "url": "https://ntfy.sh/t"}}
        self.reqs, self.logs = [], []
        jpeg = self.JPEG

        class K(FakeKvmd):
            def get(s, path, timeout=15):
                s.calls.append(path)
                return jpeg if path.startswith("/streamer/snapshot") else b'{"ok":true}'
        self.kvmd = K()

        class R:
            status = 200
            def __enter__(s): return s
            def __exit__(s, *a): return False
        self.op = lambda req, timeout=10: self.reqs.append(req) or R()  # noqa: E731

    def tearDown(self):
        W.device_key = self.key

    def ping(self, args, via="ssh", now=10 ** 12, st=None, cfg=None):
        st = st if st is not None else {"ledger": []}
        return W.ping(dict(args, by="housesitter"), cfg or self.cfg, self.kvmd, st, now, via, self.logs.append, opener=self.op), st

    def test_it_posts_one_line_to_the_owners_phone_and_records_it_as_an_agents_act(self):
        rep, st = self.ping({"text": "On your phone: approve the Microsoft sign-in for laptop, number 47"})
        self.assertTrue(rep["ok"], rep)
        self.assertEqual(rep["result"], {"sent": "posted 200", "picture": False})
        self.assertEqual(self.reqs[0].data, b"On your phone: approve the Microsoft sign-in for laptop, number 47")
        self.assertEqual(self.reqs[0].headers["Title"], b"laptop: needs you")
        e = st["ledger"][-1]
        self.assertEqual((e["kind"], e["by"], e["result"]), ("ping", "ssh:housesitter", "posted 200"))
        self.assertFalse(any("snapshot" in c for c in self.kvmd.calls), "no picture unless asked")

    def test_a_picture_rides_as_ntfys_attachment(self):
        rep, _ = self.ping({"text": "Scan this QR code with your phone to sign in", "screenshot": True})
        self.assertTrue(rep["ok"], rep)
        self.assertTrue(rep["result"]["picture"])
        req = self.reqs[0]
        self.assertEqual((req.get_method(), req.data), ("PUT", self.JPEG))
        self.assertEqual(req.headers["Filename"], "screen.jpg")
        self.assertEqual(req.headers["Message"], b"Scan this QR code with your phone to sign in")
        W.notify({"notify": {"kind": "webhook", "url": "https://example.invalid/h"}}, "s", "b", opener=self.op, image=self.JPEG)
        self.assertEqual(base64.b64decode(json.loads(self.reqs[1].data)["image_jpeg_b64"]), self.JPEG)

    def test_a_target_that_refuses_the_picture_still_gets_the_ask(self):
        import io
        sent = []

        class R:
            status = 200
            def __enter__(s): return s
            def __exit__(s, *a): return False

        def op(req, timeout=10):
            if req.get_header("Filename"):
                raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, io.BytesIO(b'{"error":"attachments not allowed"}'))
            sent.append(req)
            return R()
        st = {"ledger": []}
        rep = W.ping({"text": "Scan the QR code on laptop", "screenshot": True, "by": "housesitter"}, self.cfg, self.kvmd, st, 10 ** 12, "ssh", self.logs.append, opener=op)
        self.assertTrue(rep["ok"], rep)
        self.assertFalse(rep["result"]["picture"])
        self.assertIn("without the picture", rep["result"]["sent"])
        self.assertEqual(sent[0].data, b"Scan the QR code on laptop")
        self.assertFalse(st["ledger"][-1]["picture"])

    def test_never_through_the_outbox(self):
        rep, st = self.ping({"text": "approve it"}, via="outbox")
        self.assertEqual(rep["code"], "action-unavailable")
        self.assertEqual((self.reqs, st["ledger"]), ([], []))
        self.assertEqual(W.handle({"op": "notify", "args": {"text": "hi"}}, self.cfg, self.kvmd, None, self.logs.append, 1, {"ledger": []}, via="outbox")["code"], "action-unavailable")

    def test_never_a_secret_the_sitter_keeps(self):
        rep, st = self.ping({"text": "your password is %s, type it" % self.MAC})
        self.assertEqual(rep["code"], "input-invalid")
        self.assertNotIn(self.MAC, json.dumps(rep))
        self.assertEqual((self.reqs, st["ledger"]), ([], []))

    def test_one_line_and_somewhere_to_send_it(self):
        for bad in ({"text": "two\nlines"}, {"text": ""}, {"text": "x" * 301}, {"text": "ok", "screenshot": "yes"}):
            self.assertEqual(self.ping(bad)[0]["code"], "input-invalid", bad)
        rep, _ = self.ping({"text": "approve it"}, cfg={"name": "laptop"})
        self.assertIn("no notify target", rep["result"])
        self.assertEqual(self.reqs, [])

    def test_twelve_an_hour_and_the_rules_never_count_them(self):
        now, st = 10 ** 12, {"ledger": []}
        for i in range(12):
            self.assertTrue(self.ping({"text": "ping %d" % i}, now=now + i, st=st)[0]["ok"])
        rep, _ = self.ping({"text": "one more"}, now=now + 20, st=st)
        self.assertIn("notify budget used", rep["result"])
        self.assertEqual(W.budgets(st, now + 21)["notify_hour"], [12, 12])
        self.assertEqual(W.emails_today([{"at": now, "kind": "ping", "result": "posted 200, emailed"}], now + 1), 1, "pings share notify's daily email cap")


class JsonAgeProbe(unittest.TestCase):
    """A health probe that reads a heartbeat the Mac keeps rewriting (a secret gist, say) and counts the Mac up while
    its timestamp is fresh. Unreachable is unknown, never down."""

    NOW = 1794212400000  # 2026-11-09T08:20:00Z

    def opener(self, doc=None, raise_=None):
        seen = []

        class R:
            def __init__(s, body):
                s.body = body
            def read(s, n=-1): return s.body
            def __enter__(s): return s
            def __exit__(s, *a): return False

        def op(req, timeout=5):
            seen.append(req)
            if raise_:
                raise raise_
            return R(json.dumps(doc).encode() if not isinstance(doc, bytes) else doc)
        op.seen = seen
        return op

    H = {"kind": "json_age", "url": "https://gist.example/raw/mac.json", "field": "at", "max_age_min": 3}

    def test_fresh_stale_and_ages(self):
        self.assertTrue(W.tcp_answers(self.H, opener=self.opener({"at": "2026-11-09T08:18:30.049Z"}), now=self.NOW))
        self.assertEqual(W.LAST_PROBE["age_min"], 1.5)
        self.assertFalse(W.tcp_answers(self.H, opener=self.opener({"at": "2026-11-09T08:10:57Z"}), now=self.NOW))
        self.assertEqual(W.LAST_PROBE["age_min"], 9.1)

    def test_unreachable_or_unreadable_is_unknown_not_down(self):
        import urllib.error as ue
        self.assertIsNone(W.tcp_answers(self.H, opener=self.opener(raise_=ue.URLError("no route")), now=self.NOW))
        self.assertIsNone(W.tcp_answers(self.H, opener=self.opener(b"<html>"), now=self.NOW))
        self.assertIsNone(W.tcp_answers(self.H, opener=self.opener({"other": 1}), now=self.NOW))
        self.assertNotIn("gist.example", json.dumps(W.LAST_PROBE), "the URL may be a secret: never in what the sitter reports")

    def test_nested_fields_epoch_numbers_and_offsets(self):
        h = dict(self.H, field="beat.at")
        self.assertTrue(W.tcp_answers(h, opener=self.opener({"beat": {"at": self.NOW // 1000 - 60}}), now=self.NOW))
        self.assertTrue(W.tcp_answers(h, opener=self.opener({"beat": {"at": self.NOW - 60000}}), now=self.NOW))
        self.assertTrue(W.tcp_answers(h, opener=self.opener({"beat": {"at": "2026-11-09T00:19:00-08:00"}}), now=self.NOW))
        self.assertIsNone(W.parse_when("2026-11-09T08:19:00"), "a time without a zone is refused, not guessed")
        self.assertIsNone(W.parse_when(True))

    def test_cache_buster_and_threshold(self):
        op = self.opener({"at": "2026-11-09T08:15:00Z"})
        self.assertTrue(W.tcp_answers(dict(self.H, bust_cache=True, max_age_min=12), opener=op, now=self.NOW))
        self.assertTrue(op.seen[0].full_url.endswith("?hs=%d" % (self.NOW // 1000)))
        self.assertFalse(W.tcp_answers(self.H, opener=self.opener({"at": "2026-11-09T08:15:00Z"}), now=self.NOW))

    def test_rules_a_stale_heartbeat_with_a_moving_clock_is_never_hung(self):
        obs = {"answers": False, "beat_min": None, "presence": None, "screen": "desktop", "clock_ticking": True, "video": True, "arp": True, "heartbeat_age_min": 9.1}
        self.assertEqual(W.raw_state(obs), "degraded")
        self.assertEqual(W.raw_state(dict(obs, answers=True)), "healthy")
        self.assertIn("its heartbeat is 9.1 min old", W.plain_signs(obs))


class Heartbeat(unittest.TestCase):
    def test_pings_and_fails(self):
        urls = []

        class R:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False
        op = lambda req, timeout=8: urls.append(req.full_url) or R()  # noqa: E731
        self.assertEqual(W.heartbeat({"heartbeat": {"url": "https://hc-ping.com/abc"}}, {"state": "healthy"}, opener=op), 200)
        W.heartbeat({"heartbeat": {"url": "https://hc-ping.com/abc"}}, {"state": "filevault"}, opener=op)
        self.assertEqual(urls, ["https://hc-ping.com/abc", "https://hc-ping.com/abc/fail"])
        self.assertIsNone(W.heartbeat({}, {"state": "healthy"}, opener=op))

    def test_forget_removes_the_files(self):
        W.HOME = scratch()
        W.store_secret("mac", "pw-1234", key=b"k" * 32)
        W.save("state.json", {})
        self.assertEqual(sorted(W.forget()["forgot"]), ["mac.cred", "state.json"])
        self.assertFalse(os.path.exists(os.path.join(W.HOME, "mac.cred")))


class Health(unittest.TestCase):
    def test_tcp_probe(self):
        class S:
            def close(self): pass
        self.assertTrue(W.tcp_answers({"host": "m", "port": 22}, connect=lambda a, timeout=3: S()))
        def refuse(a, timeout=3):
            raise OSError("refused")
        self.assertFalse(W.tcp_answers({"host": "m", "port": 22}, connect=refuse))
        self.assertIsNone(W.tcp_answers(None))


class Do(unittest.TestCase):
    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir

    def test_power_budget_and_no_plug(self):
        st, now = {}, 10**12
        cfg = {"name": "studio"}
        self.assertEqual(W.handle({"op": "power_cycle"}, cfg, None, None, print, now, st)["code"], "action-unavailable")

        class P:
            n = 0
            def cycle(self, s=10):
                P.n += 1
                return "ok"
        p = P()
        self.assertTrue(W.handle({"op": "power_cycle", "args": {"attended": True}}, cfg, None, p, print, now, st)["ok"])
        r = W.handle({"op": "power_cycle", "args": {"attended": True}}, cfg, None, p, print, now + 60000, st)
        self.assertEqual(r["code"], "action-failed")
        self.assertEqual(P.n, 1)

    def test_scroll_and_triple_click(self):
        class K:
            posts = []
            def post(self, p, body=None, timeout=60):
                K.posts.append(p)
            def get(self, p, timeout=15):
                return b'{"ok":true}'
            def json(self, p):
                return {"streamer": {"source": {"online": True}}} if p == "/streamer" else "Finder File Edit View Go Window Help 9:41"
        W.handle({"op": "scroll", "args": {"dy": -3}}, {}, K(), None, print, 0, {})
        self.assertEqual(K.posts[-1], "/hid/events/send_mouse_wheel?delta_x=0&delta_y=-3")
        K.posts = []
        W.handle({"op": "click", "args": {"x": 0, "y": 0, "w": 1280, "h": 720, "count": 3}}, {}, K(), None, print, 0, {})
        self.assertEqual(len([p for p in K.posts if "state=true" in p]), 3)
        # A point without its picture's size is never read in a guessed one (#1753).
        K.posts = []
        for op, args in (("click", {"x": 5, "y": 6}), ("click", {"x": 5, "y": 6, "w": 1280}), ("scroll", {"dy": -3, "x": 5, "y": 6}), ("scroll", {"dy": -3, "y": 6})):
            r = W.handle({"op": op, "args": args}, {}, K(), None, print, 0, {})
            self.assertEqual((r["ok"], r["code"]), (False, "input-invalid"), args)
            self.assertIn("pass the size of the picture", r["result"])
        self.assertEqual(K.posts, [])


class MutualWatch(unittest.TestCase):
    """The Mac's half of the mutual watch: `housesitter watch-kvm` asks `do watch_check` every minute over SSH."""

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.sent = []

    def post(self, cfg, title, body, **kwargs):
        self.sent.append((title, body))
        return "posted 200, emailed"

    def ask(self, args, now, via="ssh"):
        st = W.load("state.json", {"mem": None, "ledger": []})
        return W.handle({"op": "watch_check", "args": args}, {"name": "mini"}, None, None, print, now, st, via=via), st

    def look(self, now, send=None, obs=None, **settings):
        cfg = {"name": "studio", "notify": {"url": "https://example.invalid"}, **settings}
        with patch.multiple(W, observe=lambda *a: dict(obs or {"screen": "desktop", "clock_ticking": True}),
                            notify=send or self.post, boot_status=lambda: None, ustreamer_pids=lambda: [], streamer_forever_set=lambda: False):
            return W.once(cfg, None, None, lambda line: None, now=now)

    def test_mac_stops_checking_in_without_a_boot_and_the_sitter_reloads_between_looks(self):
        start = W.CLOCK_SET + 86400000
        self.look(start)
        self.ask({"by": "studio"}, start)
        self.look(start + 30 * 60000 - 1)
        self.assertEqual(self.sent, [])
        status = self.look(start + 30 * 60000)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("studio", self.sent[0][0])
        self.assertIn("30 min", self.sent[0][1])
        self.assertIn("housesitter doctor studio", self.sent[0][1])
        self.assertEqual(status["emails_today"], 1)
        self.look(start + 660 * 60000)
        self.assertEqual(len(self.sent), 1)
        back = start + 661 * 60000
        self.ask({"by": "studio"}, back)
        self.look(back)
        self.look(back + 60000)
        self.assertEqual(len(self.sent), 2)
        self.assertIn("again", self.sent[1][1])
        self.look(back + 30 * 60000)
        self.assertEqual(len(self.sent), 3)

    def test_failed_warning_gets_no_recovery_and_failed_sends_retry(self):
        start = W.CLOCK_SET + 86400000
        def offline(*args, **kwargs):
            raise OSError("offline")

        self.ask({"by": "studio"}, start)
        self.look(start + 30 * 60000, offline)
        self.assertEqual(W.load("state.json", {})["ledger"], [], "minute retries must not push safety history out of the ledger")
        self.ask({"by": "studio"}, start + 31 * 60000)
        self.look(start + 32 * 60000)
        self.assertEqual(self.sent, [])
        self.look(start + 61 * 60000, offline)
        self.look(start + 62 * 60000)
        self.assertEqual(len(self.sent), 1)
        self.ask({"by": "studio"}, start + 63 * 60000)
        self.look(start + 63 * 60000, offline)
        self.look(start + 64 * 60000)
        self.assertEqual(len(self.sent), 2)

    def test_pre_sync_check_in_gets_a_full_window(self):
        start = W.CLOCK_SET + 86400000
        self.ask({"by": "studio"}, 10000)
        self.look(start)
        self.look(start + 29 * 60000)
        self.assertEqual(self.sent, [])
        self.look(start + 30 * 60000)
        self.assertEqual(len(self.sent), 1)

    def test_clock_sync_during_silence_does_not_count_as_a_check_in(self):
        self.ask({"by": "studio"}, 10000)
        self.look(10000 + 30 * 60000)
        self.assertEqual(len(self.sent), 1)
        self.look(W.CLOCK_SET)
        self.look(W.CLOCK_SET + 31 * 60000)
        self.assertEqual(len(self.sent), 1)
        self.ask({"by": "studio"}, W.CLOCK_SET + 32 * 60000)
        self.look(W.CLOCK_SET + 32 * 60000)
        self.assertEqual(len(self.sent), 2)

    def test_one_notice_when_a_refusal_and_a_missing_check_in_coincide(self):
        start = W.CLOCK_SET + 86400000
        self.ask({"by": "studio"}, start)
        with patch.object(W, "power_action", return_value="refused: not safe now"):
            self.look(start + 30 * 60000, obs={"video": False}, power={"kind": "fingerbot"}, rules={"off_min": 0})
        self.assertEqual(len(self.sent), 1)
        self.assertIn("not safe now", self.sent[0][1])

    def test_boot_and_watch_share_one_notice_in_either_order(self):
        start = W.CLOCK_SET + 86400000
        def quiet_boot(at):
            st = W.load("state.json", {})
            st["boot"] = {"restart_at": at - 10 * 60000}
            W.save("state.json", st)
            with patch.multiple(W, notify=self.post, frame_raw=lambda *a, **kw: None, usb_last_enum=lambda **kw: 0,
                                hdmi_mode=lambda **kw: None, kvm_boot_id=lambda: None, kvm_uptime_s=lambda: 900):
                W.boot_watch({"name": "studio", "notify": {"url": "https://example.invalid"}}, None, lambda line: None, now=at)

        self.ask({"by": "studio"}, start)
        quiet_boot(start + 11 * 60000)
        self.assertEqual(len(self.sent), 1)
        self.look(start + 12 * 60000, obs={"screen": "filevault"})
        self.look(start + 13 * 60000)
        self.assertEqual(len(self.sent), 1, "a desktop alone is not a check-in")
        self.look(start + 30 * 60000)
        self.assertEqual(len(self.sent), 1)
        self.ask({"by": "studio"}, start + 31 * 60000)
        self.look(start + 31 * 60000)
        self.assertEqual(len(self.sent), 2)
        self.look(start + 61 * 60000)
        quiet_boot(start + 75 * 60000)
        self.assertEqual(len(self.sent), 3)

    def test_records_who_watches_and_answers_with_the_status(self):
        W.save("status.json", {"at": 10**12 - 5000, "state": "healthy", "interval_sec": 60})
        r, _ = self.ask({"by": "aris-mac-mini", "sent": []}, 10**12)
        self.assertTrue(r["ok"])
        self.assertEqual(r["result"]["status"]["state"], "healthy")
        self.assertEqual(r["result"]["emails_today"], 0)
        self.assertEqual(W.load("state.json", {})["watcher"], {"by": "aris-mac-mini", "at": 10**12})

    def test_only_over_ssh(self):
        r, _ = self.ask({"by": "x"}, 10**12, via="outbox")
        self.assertEqual(r["code"], "action-unavailable")
        self.assertNotIn("watcher", W.load("state.json", {}))

    def test_probe_and_a_stopped_watch_do_not_start_an_outage(self):
        start = W.CLOCK_SET + 86400000
        self.ask({"by": "studio", "probe": True}, start)
        self.look(start + 31 * 60000)
        self.assertEqual(self.sent, [])
        self.ask({"by": "studio"}, start + 32 * 60000)
        self.ask({"by": "studio", "stop": True}, start + 33 * 60000)
        self.look(start + 65 * 60000)
        self.assertEqual(self.sent, [])

    def test_the_macs_emails_join_the_ledger_once_and_count_against_the_cap(self):
        now = 10**12
        sent = [{"at": now - 120000, "title": "TEST: mini's KVM is silent", "emailed": True, "test": True}]
        r, _ = self.ask({"by": "m", "sent": sent}, now)
        self.assertEqual(r["result"]["emails_today"], 1)
        r, _ = self.ask({"by": "m", "sent": sent}, now + 60000)
        self.assertEqual(r["result"]["emails_today"], 1, "the same send handed over twice counts once")
        led = [e for e in W.load("state.json", {})["ledger"] if e.get("by") == "watcher"]
        self.assertEqual(len(led), 1)
        self.assertIn("(TEST)", led[0]["result"])
        self.assertEqual(W.emails_today(W.load("state.json", {})["ledger"], now), 1)

    def test_the_status_says_who_watches(self):
        self.ask({"by": "aris-mac-mini", "sent": []}, 10**12)
        st = W.load("state.json", {})
        self.assertEqual(st["watcher"]["by"], "aris-mac-mini")

    def test_a_watch_key_may_ask_only_watch_check_or_status(self):
        ok = W.watch_only("python3 /etc/kvmd/user/housesitter/sitter.py do watch_check '{\"by\": \"m\", \"sent\": []}'")
        self.assertEqual(ok[:2], ["do", "watch_check"])
        self.assertEqual(W.watch_only("HOUSESITTER_HOME='/x' python3 /etc/kvmd/user/housesitter/sitter.py do status"), ["do", "status"])
        for bad in ["id", "python3 /etc/kvmd/user/housesitter/sitter.py do unlock '{}'", "python3 sitter.py do status; id",
                    "python3 sitter.py do watch_check '{}' extra", "python3 sitter.py store-secret mac", "", "python3 sitter.py do 'unterminated"]:
            self.assertIsNone(W.watch_only(bad), bad)

    def test_alert_test_ignores_the_macs_test_sends(self):
        now = 10**12
        self.ask({"by": "m", "sent": [{"at": now - 1000, "title": "TEST: x", "emailed": False, "test": True}]}, now)
        st = W.load("state.json", {})
        last = [e for e in st["ledger"] if e.get("kind") == "notify" and e.get("test") and e.get("by") != "watcher"]
        self.assertEqual(last, [])


FAKE_WORKER = r"""
import json, struct, sys
mode = sys.argv[1]
if mode == "slow-start":
    import time; time.sleep(0.7)
print(json.dumps({"ready": True, "models": 2}), flush=True)
reads = sys.argv[2:]
k = 0
while True:
    h = sys.stdin.buffer.read(5)
    if len(h) < 5:
        break
    which, n = struct.unpack("<BI", h)
    sys.stdin.buffer.read(n)
    if which == 1:
        print(json.dumps({"text": "10:56", "ms": 0.95, "model": 1}), flush=True); continue
    if mode in ("hang", "slow-start"):
        import time; time.sleep(30)
    if mode == "error":
        print(json.dumps({"error": "the NPU job failed"}), flush=True); continue
    print(json.dumps({"text": reads[min(k, len(reads) - 1)], "ms": 1.07}), flush=True)
    k += 1
"""


def fake_npu(mode="ok", reads=("Mon Nov 9 8:05 AM",), timeout=2.0, lock_model=True):
    started = []

    def popen(args, **kw):
        started.append(args[3:])
        return subprocess.Popen([sys.executable, "-c", FAKE_WORKER, mode, *reads], **kw)
    npu = W.NpuClock(model="/fake/clock.rknn", lock_model="/fake/lock-clock.rknn", timeout=timeout, popen=popen,
                     exists=lambda p: lock_model or "lock-clock" not in p)
    npu.started = started
    return npu


def desktop_frame(w=640, h=360):
    """A luma plane that reads as a desktop: menu-bar edges at the top left."""
    y = bytearray(b"\x60" * (w * h))
    for row in range(2, 40, 2):
        for x in range(0, int(w * 0.4), 4):
            y[row * w + x] = 250
    return bytes(y), w, h


class NpuClockReading(unittest.TestCase):
    """The menu-bar clock, read on the KVM's NPU: it only ever feeds the frozen test; it never decides the screen or types."""

    def test_the_first_lock_screen_read_of_each_stretch_is_logged_with_the_kvms_time(self):
        st, logs = {}, []
        lock = {"screen": "login", "clock": {"text": "3:42", "on": "npu", "ms": 0.9, "where": "lock"}}
        W.note_lock_read(st, lock, 1794267720000, logs.append)
        W.note_lock_read(st, lock, 1794267780000, logs.append)
        self.assertEqual(len(logs), 1, "once a stretch, not every look")
        self.assertIn("the NPU read 3:42 in 0.9 ms at the login screen; the KVM's clock said 23:42:00 UTC", logs[0])
        W.note_lock_read(st, {"screen": "login", "clock": None}, 1794267840000, logs.append)
        W.note_lock_read(st, {"screen": "desktop", "clock": {"text": "3:44", "on": "npu"}}, 1794267900000, logs.append)
        self.assertIsNone(st["lock_read_at"])
        W.note_lock_read(st, dict(lock, screen="filevault"), 1794268000000, logs.append)
        self.assertEqual(len(logs), 2)
        self.assertIn("at the filevault screen", logs[1])

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.saved = W.NPU

    def tearDown(self):
        if W.NPU.proc:
            W.NPU.proc.kill()
        W.NPU = self.saved

    def test_minutes_from_what_the_menu_bar_says(self):
        self.assertEqual(W.clock_minutes("Mon Nov 9 8:05 AM"), 485)
        self.assertEqual(W.clock_minutes("Sun Nov 8 5:59 PM"), 1079)
        self.assertEqual(W.clock_minutes("12:30 AM"), 30)
        self.assertEqual(W.clock_minutes("ue 15:43"), 943)
        self.assertEqual(W.clock_minutes("10:37:04 PM"), 1357)
        for bad in ("Sun Nov", "", None, "13:05 PM", "25:00", "8:61"):
            self.assertIsNone(W.clock_minutes(bad), bad)

    def test_ctc_decoding(self):
        import array
        classes, steps = len(W.CLOCK_CHARS) + 1, 12
        seq = [W.CLOCK_CHARS.index(c) + 1 for c in "8:05"]
        picks = [0, seq[0], seq[0], 0, seq[1], 0, seq[2], seq[3], seq[3], 0, 0, 0]
        a = array.array("f", [0.0] * (classes * steps))
        for t, k in enumerate(picks):
            a[k * steps + t] = 1.0
        self.assertEqual(W.clock_decode(a, classes, steps), "8:05")

    def test_the_input_is_the_menu_bars_right_end_only(self):
        w, h = 2560, 1440
        y = bytearray(w * h)
        x0, y1 = int(0.94 * w), int(0.0195 * h)
        for r in range(y1):
            y[r * w + x0:(r + 1) * w] = b"\xc8" * (w - x0)
        px = W.clock_input(bytes(y), w, h)
        self.assertEqual(len(px), 32 * 192)
        ow = round((w - x0) * 32 / (y1 - int(0)))
        self.assertTrue(all(b == 200 for b in px[:ow]), "the crop is all clock region")
        self.assertTrue(all(b == 0 for b in px[ow:192]), "padded with black")

    def test_a_worker_reads_and_a_frozen_clock_reads_as_stopped(self):
        W.NPU = fake_npu(reads=("Mon Nov 9 8:05 AM",))
        mem = {}
        y, w, h = desktop_frame()
        outs = [W.eyes_without_ocr({}, mem, (y, w, h), None) for _ in range(3)]
        self.assertEqual(outs[0]["clock"]["text"], "Mon Nov 9 8:05 AM")
        self.assertEqual(outs[0]["clock"]["on"], "npu")
        self.assertIs(outs[2]["clock_ticking"], False, "three reads of the same time: stopped")

    def test_a_moving_clock_reads_as_moving(self):
        W.NPU = fake_npu(reads=("8:05 AM", "8:06 AM", "8:07 AM"))
        mem = {}
        y, w, h = desktop_frame()
        outs = [W.eyes_without_ocr({}, mem, (y, w, h), None) for _ in range(3)]
        self.assertIs(outs[2]["clock_ticking"], True)

    def test_no_time_in_the_read_falls_back_to_the_fingerprint(self):
        W.NPU = fake_npu(reads=("",))
        y, w, h = desktop_frame()
        out = W.eyes_without_ocr({}, {}, (y, w, h), None)
        self.assertIsNone(out["clock"])
        mem = {}
        W.eyes_without_ocr({}, mem, (y, w, h), None)
        self.assertEqual(mem["clock_seen"][-1], W.clock_sig(y, w, h))

    def test_a_hung_worker_is_turned_off_for_an_hour(self):
        W.NPU = fake_npu(mode="hang", timeout=1.0)
        y, w, h = desktop_frame()
        out = W.eyes_without_ocr({}, {}, (y, w, h), None)
        self.assertIsNone(out["clock"])
        self.assertIn("didn't answer", W.NPU.why)
        self.assertFalse(W.NPU.available())
        self.assertIsNone(W.NPU.proc)

    def test_one_budget_covers_start_up_and_the_read(self):
        W.NPU = fake_npu(mode="slow-start", timeout=1.0)
        t = time.monotonic()
        self.assertIsNone(W.NPU.read(b"\x00" * 6144))
        self.assertLess(time.monotonic() - t, 1.6, "a slow start and a hung job share one timeout")
        self.assertIn("didn't answer", W.NPU.why)

    def test_the_worker_is_recycled_after_its_reads(self):
        W.NPU = fake_npu(reads=("8:05 AM",))
        W.NPU.RECYCLE_READS = 2
        self.assertEqual(W.NPU.read(b"\x00" * 6144), "8:05 AM")
        first = W.NPU.proc
        self.assertEqual(W.NPU.read(b"\x00" * 6144), "8:05 AM")
        self.assertIsNone(W.NPU.proc, "recycled after two reads")
        self.assertIsNotNone(first.poll(), "the old worker exited on end of input")
        self.assertEqual(W.NPU.read(b"\x00" * 6144), "8:05 AM", "and a fresh one starts on the next read")
        self.assertIsNone(W.NPU.why)

    def test_a_failed_job_is_turned_off_too(self):
        W.NPU = fake_npu(mode="error")
        self.assertIsNone(W.NPU.read(b"\x00" * 6144))
        self.assertEqual(W.NPU.why, "the NPU job failed")

    def test_config_can_turn_it_off(self):
        calls = []
        W.NPU = fake_npu()
        W.NPU.read = lambda px, now=None: calls.append(1)
        y, w, h = desktop_frame()
        W.eyes_without_ocr({"npu": False}, {}, (y, w, h), None)
        self.assertEqual(calls, [])

    def test_it_is_never_asked_about_anything_but_a_desktop(self):
        calls = []
        W.NPU = fake_npu()
        W.NPU.read = lambda px, now=None: calls.append(1)
        w, h = 640, 360
        dark = (b"\x30" * (w * h), w, h)
        out = W.eyes_without_ocr({}, {}, dark, None)
        self.assertEqual(calls, [], "a non-desktop frame never reaches the NPU")
        self.assertNotIn("clock", out)

    def test_the_lock_screen_clock_is_read_and_never_changes_the_state(self):
        W.NPU = fake_npu(reads=("Mon Nov 9 8:05 AM",))
        crops = []
        real = W.clock_input
        W.clock_input = lambda y, w, h, crop=W.CLOCK_CROP, size=W.CLOCK_IN: crops.append(crop) or real(y, w, h, crop, size)
        saved = W.prompt_seen
        try:
            W.prompt_seen = lambda f: (True, 1.0, None, "lock")
            w, h = 640, 360
            frame = (b"\x80" * (w * h), w, h)
            mem = {}
            outs = [W.eyes_without_ocr({}, mem, frame, None) for _ in range(3)]
        finally:
            W.clock_input, W.prompt_seen = real, saved
        self.assertEqual(crops, [W.LOCK_CROP] * 3, "the big clock's crop, not the menu bar's")
        self.assertEqual(outs[0]["screen"], "login")
        self.assertEqual(outs[0]["clock"], {"text": "10:56", "on": "npu", "ms": 0.95, "where": "lock"}, "read by the lock-screen model")
        self.assertEqual(W.NPU.started, [["/fake/clock.rknn", "/fake/lock-clock.rknn"]], "one worker holds both models")
        self.assertIs(outs[2]["lock_clock_ticking"], False, "three looks at the same time: stopped")
        self.assertNotIn("clock_ticking", outs[2], "its own key: the rules never see it, even if the lock watch then reaches the desktop")
        self.assertNotIn("clock_seen", mem, "and its own memory, apart from the menu bar's")
        for probe in ({"answers": None}, {"answers": False}):
            obs = dict(outs[2], beat_min=None, presence=None, video=True, arp=True, **probe)
            self.assertEqual(W.raw_state(dict(obs, screen="desktop")), W.raw_state({k: v for k, v in obs.items() if k not in ("clock", "lock_clock_ticking")} | {"screen": "desktop"}))
        self.assertIn("its lock-screen clock has stopped", W.plain_signs(outs[2]))

    def test_no_lock_model_means_no_lock_read_and_the_menu_bar_still_works(self):
        W.NPU = fake_npu(lock_model=False)
        self.assertIsNone(W.NPU.read(b"\x00" * 6144, lock=True))
        self.assertIsNone(W.NPU.why, "a missing lock model isn't a failure")
        self.assertEqual(W.NPU.read(b"\x00" * 6144), "Mon Nov 9 8:05 AM")
        self.assertEqual(W.NPU.started, [["/fake/clock.rknn"]])

    def test_signs_say_what_the_clock_reads(self):
        self.assertIn("its clock reads Mon Nov 9 8:05 AM", W.plain_signs({"clock": {"text": "Mon Nov 9 8:05 AM", "on": "npu"}}))


class AwaitingItsMac(unittest.TestCase):
    """A KVM adopted before its Mac arrived is quiet until USB shows that Mac, and never quiet again after that."""

    def test_usb_ends_the_wait_for_good(self):
        usb = {"online": False}

        class Kvmd(FakeKvmd):
            def json(self, path):
                return {"keyboard": dict(usb)} if path == "/hid" else FakeKvmd.json(self, path)

        mem, cfg = {}, {"awaiting_mac": True}
        look = lambda c=cfg: W.observe(c, Kvmd(online=False), None, mem, 1000).get("awaited")
        self.assertTrue(look())
        self.assertIsNone(look({}))
        usb["online"] = True
        self.assertIsNone(look())
        usb["online"] = False
        self.assertIsNone(look())

    def test_a_mac_on_the_screen_ends_the_wait_without_usb(self):
        class Kvmd(FakeKvmd):
            def json(self, path):
                return {"keyboard": {"online": False}} if path == "/hid" else FakeKvmd.json(self, path)

        for text, awaited in (("Finder File Edit View Go Window Help", None), ("", True)):
            self.assertEqual(W.observe({"awaiting_mac": True}, Kvmd(text=text), None, {}, 1000).get("awaited"), awaited)

    def test_waiting_is_no_failure_to_the_dead_mans_switch(self):
        urls = []

        def op(req, timeout):
            urls.append(req.full_url)
            raise OSError
        W.heartbeat({"watched_by": {"url": "https://hc-ping.com/abc"}}, {"state": "awaited"}, opener=op)
        self.assertEqual(urls, ["https://hc-ping.com/abc"])

class WedgedVideo(unittest.TestCase):
    """2026-12-24: HDMI dropped at a shutdown and came back, the encoder failed to start, and every grab hung on one old frame."""
    WEDGE = b"\0\0\0\1\x41" + bytes(range(90)) * 6
    LIVE = b"\0\0\0\1\x67" + bytes(80)

    def setUp(self):
        W.HOME = scratch()
        self.revived, self.log = [], []

    def look(self, dumps, signal=(2560, 1440)):
        """One look at a KVM whose dumps are `dumps` until its streamer restarts."""
        def run(cmd, **kw):
            line = " ".join(map(str, cmd))
            if "systemctl" in line:
                self.revived.append(1)
                return types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
            if self.revived:
                return types.SimpleNamespace(returncode=0, stdout=bytes(1280 * 720 * 3 // 2) if "rawvideo" in line else self.LIVE, stderr=b"")
            raise subprocess.TimeoutExpired("picture", kw["timeout"], b"" if "ffmpeg" in line else dumps.pop(0))
        with patch.multiple(W, SLEEP=lambda s: None, hdmi_mode=lambda *a, **k: signal, screen_read=lambda *a: ("unknown", "")):
            return W.frame_or_revive({}, object(), {"ledger": []}, 1_800_000_000_000, self.log.append, run)

    def test_a_dead_encoder_is_restarted_and_looked_at_again(self):
        self.assertEqual(self.look([self.WEDGE, self.WEDGE])[1:], (1280, 720))
        self.assertEqual(len(self.revived), 1)
        self.assertIn("one old frame", self.log[0])
        self.assertEqual(W.load("state.json", {})["ledger"][-1]["by"], "sitter")

    def test_an_ordinary_look_with_the_desktop_up_revives_too_and_keeps_it_in_the_sitters_own_ledger(self):
        kvmd = types.SimpleNamespace(json=lambda path: {"streamer": {"source": {"online": True}}})
        st, seen = {"ledger": []}, []
        with patch.object(W, "ocr_text", side_effect=RuntimeError("no OCR")), patch.multiple(W, hdmi_mode=lambda *a, **k: (2560, 1440), frame_or_revive=lambda cfg, kvmd, st, now, log: seen.append((st, log))):
            W.observe({}, kvmd, None, {}, 1, st, self.log.append)
        self.assertIs(seen[0][0], st)
        self.assertEqual(seen[0][1], self.log.append)

    def test_with_the_restart_budget_used_it_says_so_and_restarts_nothing(self):
        now = 1_800_000_000_000
        W.save("state.json", {"ledger": [{"at": now - i * 60000, "kind": "revive", "id": str(i)} for i in range(1, 7)]})
        with self.assertRaisesRegex(RuntimeError, "wedged: revive budget used"):
            self.look([self.WEDGE, self.WEDGE])
        self.assertEqual((self.revived, self.log), ([], []))

    def test_a_slow_or_silent_stream_is_left_alone(self):
        for dumps in ([self.WEDGE, self.WEDGE + b"more"], [self.LIVE, self.LIVE], [b"", b""]):
            with self.subTest(dumps=dumps), self.assertRaises(subprocess.TimeoutExpired):
                self.look(list(dumps))
        self.assertEqual(self.revived, [])
        self.assertTrue(W.load("state.json", {}).get("look_failed_at"), "the boot watch hears that a look failed")

    def test_a_timed_out_grab_ends_its_whole_pipeline_and_keeps_what_it_read(self):
        mark = "31.%d" % os.getpid()
        with self.assertRaises(subprocess.TimeoutExpired) as t:
            W.picture_bytes(subprocess.run, ["sh", "-c", "(echo early; sleep %s) | (cat; sleep %s)" % (mark, mark)], timeout=1)
        self.assertEqual(t.exception.output, b"early\n")
        self.assertNotIn("sleep " + mark, subprocess.run(["ps", "-Ao", "args"], capture_output=True, text=True).stdout)

    def test_a_shutdown_is_not_a_hang_and_a_boot_with_no_picture_yet_is_a_boot(self):
        kvmd = types.SimpleNamespace(json=lambda path: {"streamer": {"source": {"online": True}}})
        real = os.path.exists
        with patch.object(W, "hdmi_mode", lambda *a, **k: None), patch.object(W.os.path, "exists", lambda p: p == "/proc/gl-hw-info/hdmipatch" or real(p)):
            dark = W.observe({}, kvmd, None, {}, 1)
            self.assertFalse(W.video_live(kvmd))
        self.assertIs(dark["video"], False)
        self.assertEqual(W.raw_state(dict(dark, answers=False, arp=False)), "off")
        boot = {"pending": int(time.time() * 1000)}
        self.assertEqual(W.raw_state(dict(W.eyes_without_ocr({}, {}, None, boot), video=True, answers=False)), "filevault")


if __name__ == "__main__":
    unittest.main()


FRAMES = json.load(open(os.path.join(HERE, "fixtures", "comet-frames-20261108.json")))
# Luma grids (lum_grid) from real Comet frames of a Mac's lock screen, with a moving aerial wallpaper behind it.
LUM = {k: dict(v, _lum=base64.b64decode(v["_lum"])) for k, v in json.load(open(os.path.join(HERE, "fixtures", "comet-lum-20261109.json"))).items() if not k.startswith("_")}
FV = {k: dict(v, _lum=base64.b64decode(v["_lum"])) for k, v in json.load(open(os.path.join(HERE, "fixtures", "comet-filevault-20261109.json"))).items() if not k.startswith("_")}


class BootWatch(unittest.TestCase):
    """The boot watch only decides when to look closely. It asks to type only where the password field is visible on
    the KVM's own picture; a settled screen without it is "blind": reported, never typed into. The frames are features
    of real frames from a GL-RM1PE (V1.7.1) on a Mac mini, 2026-11-08."""

    def run_boot(self, frames, visible, kvm_up=1200):
        now, usb = 1_000_000, 16.8
        bw, act, note = W.boot_tick(None, now, {"usb": usb, "mode": (2560, 1440), "frame": None}, W.BOOT, kvm_up)
        self.assertIsNone(bw.get("boot_at"), "a running KVM does not count its own boot enumeration as the Mac's")
        now += 2000
        bw, act, note = W.boot_tick(bw, now, {"usb": usb + 900, "mode": None, "frame": None}, W.BOOT, kvm_up)
        self.assertTrue(bw.get("pending"), "a boot is pending until a desktop shows")
        log = []
        for f in frames:
            now += 3000
            bw, act, note = W.boot_tick(bw, now, {"usb": usb + 900, "mode": (2560, 1440), "frame": f, "prompt_visible": visible, "prompt_kind": "boot" if visible else None}, W.BOOT, kvm_up)
            log.append((act, note))
        return bw, log

    def test_real_frames_classify(self):
        self.assertEqual(W.classify_frame(FRAMES["desktop-2560"]), "desktop")
        for k in ("lock-1080", "lock-2560-after-edid-restore", "lock-2560-after-unlock-attempt", "lock-2560-later"):
            self.assertEqual(W.classify_frame(FRAMES[k]), "prompt_like", k)
        self.assertLess(W.thumb_diff(FRAMES["lock-2560-after-edid-restore"]["thumb"], FRAMES["lock-2560-later"]["thumb"]), W.BOOT["same_diff"])
        self.assertGreater(W.thumb_diff(FRAMES["desktop-2560"]["thumb"], FRAMES["lock-2560-later"]["thumb"]), W.BOOT["same_diff"])

    def test_a_boot_and_no_menu_bar_never_types_without_the_field(self):
        bw, log = self.run_boot([FRAMES["lock-2560-later"]] * 30, visible=False)
        acts = [a for a, _ in log]
        self.assertNotIn("type", acts)
        self.assertEqual(acts.count("blind"), 1, "blind is reported once a boot, never typed into")
        self.assertIn("blind unlock is unsupported", bw["stuck"])

    def test_the_visible_field_after_a_settled_boot_asks_to_type(self):
        bw, log = self.run_boot([FRAMES["lock-2560-later"]] * 12, visible=True)
        acts = [a for a, _ in log]
        first = acts.index("type")
        self.assertGreaterEqual((first + 1) * 3, W.BOOT["settle_sec"], "waits for the boot to settle")

    def test_the_desktop_ends_the_boot(self):
        bw, log = self.run_boot([FRAMES["lock-2560-later"]] * 3 + [FRAMES["desktop-2560"]], visible=True)
        self.assertEqual(log[-1][0], "desktop")
        self.assertIsNone(bw.get("pending"))

    def test_no_boot_no_typing(self):
        bw = None
        for k in range(30):
            bw, act, _ = W.boot_tick(bw, 1_000_000 + k * 3000, {"usb": 16.8, "mode": (2560, 1440), "frame": FRAMES["lock-2560-later"], "prompt_visible": True}, W.BOOT, 1200)
            self.assertNotEqual(act, "type")

    def test_hdmi_back_alone_is_not_a_boot(self):
        bw, _, _ = W.boot_tick(None, 0, {"usb": 16.8, "mode": (2560, 1440), "frame": None}, W.BOOT, 1200)
        bw, _, _ = W.boot_tick(bw, 2000, {"usb": 16.8, "mode": None, "frame": None}, W.BOOT, 1200)
        bw, act, note = W.boot_tick(bw, 9000, {"usb": 16.8, "mode": (2560, 1440), "frame": None}, W.BOOT, 1200)
        self.assertIn("not a boot", note)
        self.assertIsNone(bw.get("boot_at"))
        for k in range(30):
            bw, act, _ = W.boot_tick(bw, 12000 + k * 3000, {"usb": 16.8, "mode": (2560, 1440), "frame": FRAMES["lock-2560-later"], "prompt_visible": True}, W.BOOT, 1200)
            self.assertNotEqual(act, "type")

    def test_a_kvm_that_just_started_proves_nothing_by_itself(self):
        bw, _, note = W.boot_tick(None, 5000, {"usb": 16.8, "mode": (2560, 1440), "frame": None}, W.BOOT, 40)
        self.assertIsNone(bw.get("boot_at"), note)
        # Its HDMI receiver often hasn't locked yet: that dark proves nothing either.
        bw, _, _ = W.boot_tick(None, 5000, {"usb": 16.8, "mode": None, "frame": None}, W.BOOT, 40)
        bw, _, _ = W.boot_tick(bw, 8000, {"usb": 16.8, "mode": (2560, 1440), "frame": None}, W.BOOT, 43)
        self.assertIsNone(bw.get("boot_at"))

    def test_usb_and_hdmi_readers(self):
        d = "[   16.786538] dwc3 21500000.usb: device reset\n[   16.856062] android_work: sent uevent USB_STATE=CONFIGURED\n[ 2001.5] lt6911c x\n[ 2050.25] dwc3 21500000.usb: device reset\n"
        self.assertEqual(W.usb_last_enum(dmesg=d), 2050.25)
        files = {"/proc/gl-hw-info/hdmipatch": "1-002b\n", "/sys/bus/i2c/devices/1-002b/resolution": "2560x1440@60\n"}
        self.assertEqual(W.hdmi_mode(read=lambda p: files[p]), (2560, 1440))
        files["/sys/bus/i2c/devices/1-002b/resolution"] = "no signal\n"
        self.assertIsNone(W.hdmi_mode(read=lambda p: files[p]))

        def missing(p):
            raise OSError(p)

        class K:
            def json(self, p):
                return {"streamer": {"source": {"online": True, "resolution": {"width": 1920, "height": 1080}}}}
        self.assertEqual(W.hdmi_mode(read=missing, kvmd=K()), (1920, 1080), "a PiKVM without GL.iNet's receiver files asks kvmd")

    def test_frame_features_see_menu_bar_text(self):
        w, h = 320, 180
        smooth = bytes([90]) * (w * h)
        text = bytearray(smooth)
        for row in range(4, 20):
            for x in range(0, w, 4):
                text[row * w + x] = 230
        self.assertEqual(W.classify_frame(W.frame_features(smooth, w, h)), "prompt_like")
        self.assertEqual(W.classify_frame(W.frame_features(bytes(text), w, h)), "desktop")
        self.assertEqual(W.classify_frame(W.frame_features(bytes([3]) * (w * h), w, h)), "black")


class EyesWithoutOcr(unittest.TestCase):
    """What the rules see when kvmd can't OCR: they must never power-cycle a Mac that is only waiting at FileVault,
    and never one whose desktop clock still ticks."""

    w, h = 320, 180

    def desktop(self, minute):
        y = bytearray(bytes([90]) * (self.w * self.h))
        for row in range(4, 20):
            for x in range(0, self.w, 4):
                y[row * self.w + x] = 230
        y[2 * self.w + self.w - 10 - minute] = 7  # the clock's pixels move each minute
        return bytes(y), self.w, self.h

    def lock(self):
        return bytes([90]) * (self.w * self.h), self.w, self.h

    def test_after_a_boot_the_screen_is_named_as_it_is_and_the_rules_wait(self):
        for frame, shows in ((self.lock(), "unknown"), ((bytes([16]) * (320 * 180), 320, 180), "blank")):
            o = W.eyes_without_ocr({"name": "studio"}, {}, frame, {"pending": int(time.time() * 1000)})
            self.assertEqual((o["screen"], o["booting"]), (shows, True))
            self.assertEqual(W.raw_state(dict(o, answers=False, video=True)), "filevault", "waiting, never frozen")
            self.assertNotIn("FileVault", W.plain_signs(o))

    def test_stuck_at_the_prompt_says_why_in_the_message_signs(self):
        o = W.eyes_without_ocr({"name": "studio"}, {}, self.lock(), {"pending": int(time.time() * 1000), "stuck": "the password didn't take, 2 tries this boot. Fix: housesitter secret <mac> mac-password"})
        self.assertIn("housesitter secret studio mac-password", o["boot"])

    def test_no_boot_and_no_menu_bar_while_not_answering_is_a_hang(self):
        o = W.eyes_without_ocr({}, {}, self.lock(), {})
        self.assertEqual(o["screen"], "unknown")
        self.assertEqual(W.raw_state(dict(o, answers=False, video=True)), "hung")

    def test_a_ticking_desktop_clock_overrules_a_lost_network(self):
        mem = {}
        for minute in range(3):
            o = W.eyes_without_ocr({}, mem, self.desktop(minute), {})
        self.assertEqual(o["screen"], "desktop")
        self.assertTrue(o["clock_ticking"])
        self.assertEqual(W.raw_state(dict(o, answers=False, video=True)), "degraded", "never power-cycle a working Mac")

    def test_a_frozen_desktop_clock_is_a_hang(self):
        mem = {}
        for _ in range(3):
            o = W.eyes_without_ocr({}, mem, self.desktop(0), {})
        self.assertFalse(o["clock_ticking"])
        self.assertEqual(W.raw_state(dict(o, answers=False, video=True)), "hung")

    def test_once_with_frame_eyes_leaves_typing_to_the_boot_watch(self):
        d = scratch()
        old = W.HOME
        W.HOME = d
        try:
            W.save("state.json", {"mem": None, "ledger": [], "boot": {"pending": int(time.time() * 1000)}})

            class K:
                calls = []
                def json(self, p):
                    if "ocr" in p:
                        raise RuntimeError("HTTP 500")
                    return {"streamer": {"source": {"online": True, "resolution": {"width": 320, "height": 180}}}}
                def post(self, p, **kw):
                    self.calls.append(p)
                def get(self, p, **kw):
                    self.calls.append(p)
                    return b""
            orig_raw, orig_arp = W.frame_raw, W.arp_alive
            W.frame_raw = lambda kvmd, run=None: self.lock()
            W.arp_alive = lambda ips, macs: None
            try:
                k = K()
                cfg = {"name": "studio", "rules": {"filevault_wait_min": 0, "settle_min": 0}}
                for t in range(3):
                    st = W.once(cfg, k, None, lambda m: None, now=t * 60000)
            finally:
                W.frame_raw, W.arp_alive = orig_raw, orig_arp
            self.assertEqual(st["state"], "filevault")
            self.assertEqual(st["obs"]["eyes"], "frame")
            self.assertFalse(st["can"]["unlock"])
            self.assertFalse(any("hid/print" in c for c in k.calls), "the rules never type without OCR")
        finally:
            W.HOME = old


class OcrlessKvmd:
    """A real Comet at 2K: OCR answers 500, so every look is a frame decoded on the KVM (stubbed below)."""

    def __init__(self):
        self.posts, self.gets = [], []

    def json(self, path):
        if "snapshot" in path:
            raise RuntimeError("kvmd GET /streamer/snapshot -> HTTP 500")
        return {"streamer": {"source": {"online": True, "resolution": {"width": 2560, "height": 1440}}}}

    def get(self, path, timeout=15):
        self.gets.append(path)
        return b'{"ok":true}'

    def post(self, path, body=None, timeout=60):
        self.posts.append((path, body))
        return b'{"ok":true}'

    def typed(self):
        return [b for p, b in self.posts if p.startswith("/hid/print")]


class Safety(unittest.TestCase):
    """The independent safety review, 2026-11-08: no blind typing, a password gate, a guarded power cycle, write-ahead
    entries, limits that survive a KVM reboot, no reshaping, and a hardened KVM."""

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.saved = (W.usb_last_enum, W.hdmi_mode, W.frame_raw, W.frame_features, W.kvm_uptime_s, W.load_secret, W.arp_alive, W.tcp_answers)
        self.usb, self.frame, self.logs = 16.8, LUM["lock-later"], []
        W.usb_last_enum = lambda run=None: self.usb
        W.hdmi_mode = lambda read=None, kvmd=None: (2560, 1440)
        W.frame_raw = lambda kvmd, run=None: (b"", 2560, 1440)
        W.frame_features = lambda y, w, h: self.frame
        W.kvm_uptime_s = lambda read=None: 5000.0
        W.load_secret = lambda name, key=None: "pw-from-keychain" if name == "mac" else None
        self.kvmd = OcrlessKvmd()

    def tearDown(self):
        (W.usb_last_enum, W.hdmi_mode, W.frame_raw, W.frame_features, W.kvm_uptime_s, W.load_secret, W.arp_alive, W.tcp_answers) = self.saved

    def teach(self):
        # Taught during a boot: the kind the sitter may type at by itself.
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "an operator saw the FileVault field on the KVM's picture", kind="boot")

    def boot(self, cfg=None, start=1_000_000, ticks=20):
        cfg = cfg or {"name": "studio"}
        W.boot_watch(cfg, self.kvmd, self.logs.append, now=start)
        # A restart: HDMI goes dark, then the Mac enumerates the KVM's keyboard again.
        mode, W.hdmi_mode = W.hdmi_mode, lambda read=None, kvmd=None: None
        W.boot_watch(cfg, self.kvmd, self.logs.append, now=start + 1000)
        W.hdmi_mode = mode
        self.usb += 900
        t = start
        for k in range(1, ticks):
            t = start + k * 3000
            W.boot_watch(cfg, self.kvmd, self.logs.append, now=t)
        return t

    # 1. blind typing
    def test_blind_multi_display_is_refused_and_reported_even_when_verified(self):
        W.set_password_trust("verified", "test")
        self.boot()  # no taught prompt: the field is not on the KVM's picture
        self.assertEqual(self.kvmd.typed(), [])
        st = W.load("state.json", {})
        self.assertIn("blind unlock is unsupported", st["boot"]["stuck"])
        self.assertTrue(any("blind unlock is unsupported" in l for l in self.logs))

    def test_an_inbox_unlock_refuses_without_a_visible_field(self):
        W.set_password_trust("verified", "test")
        r = W.handle({"op": "unlock"}, {"name": "studio"}, self.kvmd, None, self.logs.append, 10**6, {"ledger": []})
        self.assertFalse(r["ok"])
        self.assertIn("no password prompt it was taught", r["result"])
        self.assertEqual(self.kvmd.typed(), [])

    def test_learn_prompt_takes_only_a_prompt_like_frame(self):
        with self.assertRaises(ValueError):
            W.learn_prompt([LUM["lock-a"], LUM["desktop"]], "x")
        self.assertFalse(W.prompt_visible(LUM["lock-later"]))
        self.teach()
        self.assertTrue(W.prompt_visible(LUM["lock-later"]))
        self.assertFalse(W.prompt_visible(LUM["desktop"]))
        self.assertFalse(W.prompt_visible(LUM["third-display-lock"]))

    # 2. the password gate
    def test_unverified_by_default_never_types_even_at_a_visible_field(self):
        self.teach()
        self.assertEqual(W.password_gate()["trust"], "unverified")
        self.boot()
        self.assertEqual(self.kvmd.typed(), [])
        self.assertIn("unverified", W.load("state.json", {})["boot"]["stuck"])

    def test_one_armed_trial_types_once_then_the_desktop_verifies_it(self):
        self.teach()
        W.set_password_trust("trial", "armed")
        t = self.boot(ticks=12)
        self.assertEqual(self.kvmd.typed(), [b"pw-from-keychain"])
        self.assertEqual(W.password_gate()["trust"], "trial")
        self.frame = LUM["desktop"]
        W.boot_watch({"name": "studio"}, self.kvmd, self.logs.append, now=t + 3000)
        self.assertEqual(W.password_gate()["trust"], "verified")

    def test_a_trial_that_never_reaches_the_desktop_goes_back_to_unverified_and_types_no_more(self):
        self.teach()
        W.set_password_trust("trial", "armed")
        self.boot(ticks=80)
        self.assertEqual(len(self.kvmd.typed()), 1, "one try on trial")
        self.assertEqual(W.password_gate()["trust"], "unverified")

    def test_a_desktop_without_our_try_never_verifies(self):
        self.teach()
        W.set_password_trust("trial", "armed")
        self.frame = LUM["desktop"]
        self.boot(ticks=5)
        self.assertEqual(self.kvmd.typed(), [])
        self.assertEqual(W.password_gate()["trust"], "trial")
        W.set_password_trust("unverified", "test")
        self.boot(ticks=5)
        self.assertEqual(W.password_gate()["trust"], "unverified")

    def test_a_new_password_resets_the_gate(self):
        W.set_password_trust("verified", "test")
        old = W.load_secret
        W.load_secret = self.saved[5]
        orig_stdin, orig_store = sys.stdin, W.store_secret
        try:
            import io
            sys.stdin = io.StringIO("new-password\n")
            W.store_secret = (lambda f: (lambda name, value, key=None: f(name, value, key=b"k" * 32)))(W.store_secret)
            self.assertEqual(W.main(["store-secret", "mac"]), 0)
        finally:
            sys.stdin, W.store_secret = orig_stdin, orig_store
            W.load_secret = old
        self.assertEqual(W.password_gate()["trust"], "unverified")

    def test_scoped_password_store_refuses_another_mac_before_reading_stdin(self):
        from unittest.mock import patch
        W.save("config.json", {"name": "target"})
        with patch.object(sys, "stdin") as stdin, patch.object(W, "store_secret") as store:
            self.assertEqual(W.main(["store-secret", "mac", "--for-mac", "other"]), 2)
            stdin.read.assert_not_called()
            store.assert_not_called()

    def test_dedicated_agent_requests_refuse_the_wrong_sitter_before_any_action(self):
        state = {}
        for op in ("look", "unlock", "power_cycle", "click", "type_secret", "status"):
            r = W.handle({"op": op, "args": {"expected_mac": "other"}}, {"name": "target"}, None, None, print, 0, state)
            self.assertEqual(r["code"], "action-unavailable", op)
            self.assertIn("not configured for the requested Mac", r["result"])
        self.assertEqual(state, {})
        r = W.handle({"op": "status", "args": {"expected_mac": "target"}}, {"name": "target"}, None, None, print, 0, {})
        self.assertTrue(r["ok"])
        self.assertEqual(r["result"]["name"], "target")

    def test_trial_is_only_armed_by_an_operator_command_never_from_the_inbox(self):
        self.assertNotIn("password_trial", W.OPS)
        r = W.handle({"op": "password_trial"}, {"name": "studio"}, self.kvmd, None, print, 0, {"ledger": []})
        self.assertEqual(r["code"], "action-unavailable")

    # limits survive a KVM reboot; write-ahead entries count
    def test_per_boot_and_hourly_limits_survive_a_kvm_reboot(self):
        self.teach()
        W.set_password_trust("verified", "test")
        self.boot(ticks=60)
        self.assertEqual(len(self.kvmd.typed()), W.BOOT["per_boot"])
        # The KVM reboots: its boot-watch memory comes back with it, but say it lost everything except the ledger.
        st = W.load("state.json", {})
        st.pop("boot", None)
        W.save("state.json", st)
        W.kvm_uptime_s = lambda read=None: 30.0
        self.boot(start=1_400_000, ticks=40)
        self.assertEqual(len(self.kvmd.typed()), W.BOOT["per_boot"], "no fresh tries after the KVM's own reboot")

    def test_a_started_entry_left_by_a_crash_counts(self):
        st = {"ledger": []}
        W.write_ahead(st, {"at": 1000, "kind": "unlock"})
        W.write_ahead(st, {"at": 50000, "kind": "unlock"})
        disk = W.load("state.json", {})
        self.assertEqual([e["result"] for e in disk["ledger"]], ["started", "started"])
        self.assertIn("tries since the Mac was last at its desktop", W.typing_budget(disk, 200000))
        W.write_ahead(st, {"at": 60000, "kind": "power_cycle"})
        self.assertEqual(len(W._recent(W.load("state.json", {})["ledger"], "power_cycle", 70000, 30)), 1)

    def test_a_request_is_written_ahead_before_the_plug_moves(self):
        seen = []

        class P:
            def cycle(self, s=10):
                seen.append([e["result"] for e in W.load("state.json", {}).get("ledger", []) if e["kind"] == "power_cycle"])
                return "ok"
        r = W.handle({"op": "power_cycle", "args": {"attended": True}}, {"name": "studio"}, self.kvmd, P(), print, 10**6, {"ledger": []})
        self.assertTrue(r["ok"])
        self.assertEqual(seen, [["started"]])
        self.assertEqual([e["result"] for e in W.load("state.json", {})["ledger"]], ["plug: ok"])

    def test_two_requests_past_the_same_guard_cut_the_power_once(self):
        cuts = []

        class P:
            def cycle(self, s=10):
                cuts.append(s)
                return "ok"
        late = {"ledger": []}  # read before the other one wrote anything
        with unittest.mock.patch.object(W, "cycle_guard", lambda *a: None):
            self.assertEqual(W.power_action("power_cycle", {}, self.kvmd, P(), {"ledger": []}, 10**6, "request"), "plug: ok")
            self.assertIn("budget used", W.power_action("power_cycle", {}, self.kvmd, P(), late, 10**6 + 500, "request"))
        self.assertEqual(len(cuts), 1)

    def test_merge_never_loses_another_writer_s_entry(self):
        W.save("state.json", {"ledger": [{"id": "a", "at": 1, "kind": "unlock", "result": "started"}]})
        mine = {"ledger": [{"id": "a", "at": 1, "kind": "unlock", "result": "typed"}, {"id": "b", "at": 2, "kind": "notify", "result": "x"}]}
        W.save_state(mine)
        self.assertEqual([(e["id"], e["result"]) for e in W.load("state.json", {})["ledger"]], [("a", "typed"), ("b", "x")])

    # 3. the power-cycle guard
    def guard(self, frames, answers=False, arp=False, cfg=None, now=10**9):
        it = iter(frames)
        W.frame_features = lambda y, w, h: next(it)
        W.tcp_answers = lambda health, connect=None: answers
        W.arp_alive = lambda ips, macs, **k: arp
        return W.cycle_guard(cfg or {"name": "studio", "mac_ips": ["10.0.0.5"]}, self.kvmd, now)

    def frozen(self):
        y = bytearray(bytes([90]) * (320 * 180))
        for row in range(4, 20):
            for x in range(0, 320, 4):
                y[row * 320 + x] = 230
        return bytes(y)

    def test_guard_allows_only_a_frozen_desktop_with_failing_probes(self):
        y = self.frozen()
        W.frame_raw = lambda kvmd, run=None: (y, 320, 180)
        real = self.saved[3]
        W.frame_features = real
        W.tcp_answers = lambda health, connect=None: False
        W.arp_alive = lambda ips, macs, **k: False
        self.assertIsNone(W.cycle_guard({"name": "studio", "mac_ips": ["10.0.0.5"]}, self.kvmd, 10**9))

    def test_guard_refuses_boot_filevault_login_black_unknown_and_live_clocks(self):
        for f in (FRAMES["lock-2560-later"], {"mean": 3, "top_edges": 0, "thumb": [3] * 576, "size": [2560, 1440]}):
            self.assertIn("only a frozen desktop", self.guard([f] * 3))
        W.save("state.json", {"boot": {"pending": 1}})
        self.assertEqual(self.guard([FRAMES["desktop-2560"]] * 3), "the Mac is booting")
        W.save("state.json", {})
        ticks = iter([(bytes([1]) * 10, 320, 180), (bytes([2]) * 10, 320, 180), (bytes([3]) * 10, 320, 180)])
        W.frame_raw = lambda kvmd, run=None: next(ticks)
        W.clock_sig = (lambda f: (lambda y, w, h: y[:1].hex()))(W.clock_sig)
        try:
            self.assertIn("still moving", self.guard([FRAMES["desktop-2560"]] * 3))
        finally:
            W.clock_sig = self.__class__.real_clock_sig

    def test_guard_refuses_when_the_mac_still_answers_or_nothing_can_tell(self):
        y = self.frozen()
        W.frame_raw = lambda kvmd, run=None: (y, 320, 180)
        self.assertEqual(self.guard([FRAMES["desktop-2560"]] * 3, answers=True), "it still answers on the network")
        self.assertIn("nothing confirms the hang", self.guard([FRAMES["desktop-2560"]] * 3, answers=None, arp=None))

    def test_the_rules_never_cut_power_on_a_screen_that_isnt_a_frozen_desktop(self):
        plug = FakePlug(on=True, watts=14)
        W.arp_alive = lambda ips, macs, **k: False
        W.tcp_answers = lambda health, connect=None: False
        cfg = {"name": "studio", "mac_ips": ["10.0.0.5"], "notify": {"kind": "webhook", "url": "https://example.invalid/h"}}
        W.save("state.json", {"mem": None, "ledger": [], "plug_proven": {"plug": None, "at": 1}})
        sent = []
        orig = W.notify
        W.notify = lambda cfg, s, b, opener=None: sent.append((s, b)) or "posted 200"
        try:
            for t in range(0, 12):
                W.once(cfg, self.kvmd, plug, self.logs.append, now=10**9 + t * 60000)
        finally:
            W.notify = orig
        self.assertEqual(plug.calls, [])
        self.assertTrue(any("won't power cycle" in b for _, b in sent), sent)

    def test_attended_is_an_explicit_override_but_budgets_still_hold(self):
        class P:
            n = 0
            def cycle(self, s=10):
                P.n += 1
                return "ok"
        st = {"ledger": []}
        self.assertFalse(W.handle({"op": "power_cycle"}, {"name": "studio"}, self.kvmd, P(), print, 10**9, st)["ok"])
        self.assertTrue(W.handle({"op": "power_cycle", "args": {"attended": True}}, {"name": "studio"}, self.kvmd, P(), print, 10**9, st)["ok"])
        self.assertFalse(W.handle({"op": "power_cycle", "args": {"attended": True}}, {"name": "studio"}, self.kvmd, P(), print, 10**9 + 60000, st)["ok"])
        self.assertEqual(P.n, 1)

    # 4. no reshaping, below every call
    def test_refuse_reshape_at_the_lowest_level(self):
        for method, path in (("POST", "/upgrade/edid"), ("POST", "/api/upgrade/edid?x=1"), ("GET", "/upgrade/reset_default"), ("POST", "/system/factory_reset"), ("POST", "/upgrade/firmware")):
            self.assertIsNotNone(W.refuse_reshape(method, path), path)
            with self.assertRaises(RuntimeError):
                W.Kvmd("/nonexistent.sock").request(method, path)
        self.assertIsNone(W.refuse_reshape("GET", "/upgrade/edid"))
        self.assertIsNone(W.refuse_reshape("POST", "/hid/events/send_key?key=ShiftLeft"))

    # 5. harden
    def test_harden_fails_unless_the_cloud_reads_back_disabled(self):
        class K:
            def __init__(self, status):
                self.status = status
            def get(self, p, timeout=15):
                return b"{}"
            def json(self, p):
                if isinstance(self.status, Exception):
                    raise self.status
                return self.status
        self.assertEqual(W.harden(K({"enabled": False}), {}, run=FakeTables(), gl=True)["gl_cloud"], "off (read back)")
        for bad in ({"enabled": True}, {}, RuntimeError("HTTP 500")):
            with self.assertRaises(Exception):
                W.harden(K(bad), {}, run=FakeTables(), gl=True)

    def test_ingress_is_lan_at_home_and_tailnet_only_elsewhere(self):
        self.assertEqual(W.ingress_mode({}), "lan")
        self.assertEqual(W.ingress_mode({"location": "home"}), "lan")
        self.assertEqual(W.ingress_mode({"location": "office"}), "tailnet")
        home = W.ingress_rules("lan")
        for t, nets in (("iptables", W.PRIVATE_V4), ("ip6tables", W.PRIVATE_V6)):
            for net in nets:
                self.assertIn([t, "-A", W.CHAIN, "-s", net, "-j", "RETURN"], home)
            for p in ("22", "80", "443"):
                self.assertIn([t, "-A", W.CHAIN, "-p", "tcp", "--dport", p, "-j", "DROP"], home, "#27: home drops what isn't private too")
        self.assertFalse(any("-s" in c for c in W.ingress_rules("tailnet")), "away: no address gets in, only tailscale0")
        away = W.ingress_rules("tailnet")
        for t in ("iptables", "ip6tables"):
            self.assertIn([t, "-A", W.CHAIN, "-i", "tailscale0", "-j", "RETURN"], away)
            for p in ("22", "80", "443"):
                self.assertIn([t, "-A", W.CHAIN, "-p", "tcp", "--dport", p, "-j", "DROP"], away)
        with self.assertRaises(RuntimeError):
            W.apply_ingress("tailnet", run=lambda c, **k: None, iface_up=lambda i: False)

    def test_ingress_is_read_back_and_fails_closed(self):
        t = FakeTables()
        self.assertIn("home: the LAN's private addresses and the tailnet, read back", W.apply_ingress("lan", run=t))
        rules = t.chains["iptables"][W.CHAIN]
        self.assertEqual(rules[-1][-1], "DROP")
        self.assertEqual(t.chains["iptables"]["INPUT"], [["-j", W.CHAIN]])
        W.apply_ingress("lan", run=t)
        self.assertEqual(t.chains["iptables"]["INPUT"], [["-j", W.CHAIN]], "applying twice jumps once")
        for broken in (FakeTables(drop_rule=["-s", "192.168.0.0/16"]), FakeTables(drop_rule=["--dport", "443"]), FakeTables(lose_input=True)):
            with self.assertRaises(RuntimeError) as e:
                W.apply_ingress("lan", run=broken)
            self.assertIn("refusing to call it done", str(e.exception))
        self.assertIsNone(W.ingress_readback("iptables", "lan", run=t))
        # The Comet's kernel, as found on hardware: no conntrack match. Both modes still apply, and say so.
        for mode in ("lan", "tailnet"):
            gl = FakeTables(conntrack=False)
            out = W.apply_ingress(mode, run=gl, iface_up=lambda i: True, joined=True)
            self.assertIn("no connection tracking", out)
            self.assertEqual(gl.chains["iptables"][W.CHAIN][-1][-1], "DROP")
        self.assertIsNotNone(W.ingress_readback("iptables", "tailnet", run=FakeTables()), "an empty chain never passes")

    def test_ingress_that_drifts_after_it_was_read_back_is_noticed(self):
        t = FakeTables()
        W.apply_ingress("lan", run=t)
        self.assertIsNone(W.ingress_drift("lan", run=t))
        self.assertIsNotNone(W.ingress_drift("tailnet", run=t), "home rules aren't away rules")
        t.chains["iptables"][W.CHAIN] = [r for r in t.chains["iptables"][W.CHAIN] if "80" not in r]
        self.assertIn("doesn't read back", W.ingress_drift("lan", run=t))
        t = FakeTables()
        W.apply_ingress("lan", run=t)
        t.chains["iptables"]["INPUT"] = []
        self.assertIn("INPUT doesn't jump", W.ingress_drift("lan", run=t))
        # The Comet: no ip6tables, so IPv6 must stay off on every interface but lo and tailscale0, new ones included.
        gl = FakeTables(v6=False)
        W.apply_ingress("tailnet", run=gl, iface_up=lambda i: True, joined=True, v6=True, v6_off=lambda: (True, {"eth0": True}))
        off = {"eth0": "1", "lo": "0", "tailscale0": "0", "all": "0"}
        read = lambda p: off[p.split("/")[-2]]  # noqa: E731
        self.assertIsNone(W.ingress_drift("tailnet", run=gl, v6=True, read=read, ifaces=list(off)))
        off["usb0"] = "0"
        self.assertIn("usb0", W.ingress_drift("tailnet", run=gl, v6=True, read=read, ifaces=list(off)))

    def test_weakened_rules_never_read_back_as_ours(self):
        """Morgan, on the 0.3.2 draft: rules that only contain the right words passed the readback."""
        weakenings = [
            lambda c: c.__setitem__(0, ["!", "-i", "lo", "-j", "RETURN"]),
            lambda c: [r.__setitem__(slice(0, 0), ["-i", "wg0"]) for r in c if r[-1] == "DROP"],
            lambda c: c.__setitem__(len(c) - 3, ["-p", "tcp", "-m", "tcp", "!", "--dport", "22", "-j", "DROP"]),
        ]
        for weaken in weakenings:
            t = FakeTables(conntrack=False)
            W.apply_ingress("lan", run=t)
            weaken(t.chains["iptables"][W.CHAIN])
            self.assertIsNotNone(W.ingress_readback("iptables", "lan", run=t, track=False), t.chains["iptables"][W.CHAIN])
            self.assertIsNotNone(W.ingress_drift("lan", run=t))
        t = FakeTables(conntrack=False)
        W.apply_ingress("lan", run=t)
        t.chains["iptables"]["INPUT"].insert(0, ["-p", "tcp", "--dport", "22", "-j", "ACCEPT"])
        self.assertIn("before jumping", W.ingress_drift("lan", run=t))
        W.apply_ingress("lan", run=t)
        self.assertEqual(t.chains["iptables"]["INPUT"][0], ["-j", W.CHAIN], "applying again puts the jump first")
        t.chains["iptables"]["INPUT"].append(["-j", W.CHAIN])
        self.assertIn("2 times", W.ingress_drift("lan", run=t))

    def test_recheck_reports_reordered_and_duplicate_rules_accurately_with_conntrack(self):
        # On a kernel with connection tracking, the 5-minute recheck (track=None) must distinguish a reordered chain
        # from a duplicate rule instead of counting the conntrack rule as an extra line.
        for conntrack in (True, False):
            t = FakeTables(conntrack=conntrack)
            W.apply_ingress("lan", run=t)
            c = t.chains["iptables"][W.CHAIN]
            c[0], c[1] = c[1], c[0]
            reordered = W.ingress_readback("iptables", "lan", run=t, track=None)
            self.assertIn("in another order", reordered)
            self.assertNotIn("a rule twice", reordered)
            self.assertIn("in another order", W.ingress_drift("lan", run=t))

        t = FakeTables(conntrack=True)
        W.apply_ingress("lan", run=t)
        c = t.chains["iptables"][W.CHAIN]
        c.append(list(c[-1]))
        self.assertIn("a rule twice", W.ingress_readback("iptables", "lan", run=t, track=None))

        t = FakeTables(conntrack=True)
        W.apply_ingress("lan", run=t)
        c = t.chains["iptables"][W.CHAIN]
        ct = next(r for r in c if "conntrack" in r)
        c.append(list(ct))
        self.assertIn("a rule twice", W.ingress_readback("iptables", "lan", run=t, track=None))

        t = FakeTables(conntrack=True)
        W.apply_ingress("lan", run=t)
        c = t.chains["iptables"][W.CHAIN]
        c[c.index(next(r for r in c if "conntrack" in r))] = ["-m", "conntrack", "--ctstate", "NEW", "-j", "RETURN"]
        forged = W.ingress_readback("iptables", "lan", run=t, track=None)
        self.assertIn("rules we didn't write", forged)
        self.assertIn("--ctstate NEW", forged)

    def test_the_sitter_rechecks_puts_back_and_tells_you_once_when_it_cant(self):
        told, kept, logs = [], [], []
        cfg = {"name": "mini"}
        step = lambda ing, now, apply, drift=lambda m: None: W.ingress_step(cfg, ing, now, logs.append, apply=apply, drift=drift, tell=lambda s, b, **how: told.append(s) or "posted", keep=kept.append)  # noqa: E731
        ing = step({}, 0, lambda m: "home, read back")
        self.assertTrue(ing["ok"])
        self.assertEqual(kept[-1]["detail"], "home, read back")
        self.assertEqual(ing["next"], W.INGRESS_RECHECK_SEC)
        ing = step(ing, 300000, lambda m: self.fail("no drift, so nothing to apply"))
        self.assertEqual(ing["checked_at"], 300000)
        ing = step(ing, 600000, lambda m: "home, read back", drift=lambda m: "INPUT doesn't jump to HOUSESITTER_IN")
        self.assertTrue(ing["ok"])
        self.assertTrue(any("drifted" in x for x in logs))

        def broken(m):
            raise RuntimeError("iptables-restore refused it (x); the rules from before are still in force")
        for minute in range(7):
            ing = step(ing if minute else {}, 1000000 + minute * 60000, broken)
        self.assertFalse(ing["ok"])
        self.assertEqual(told, ["mini's KVM isn't filtering who reaches it"], "once, after 5 minutes")
        self.assertEqual(ing["since"], 1000000)
        ing = step(ing, 1500000, lambda m: "home, read back")
        self.assertEqual(told[-1], "mini's KVM filters again")
        self.assertNotIn("alerted_at", ing)

    def test_a_kvm_with_no_ip6tables_binary_is_handled_like_one_that_cant_load_it(self):
        t = FakeTables()

        def run(cmd, **k):
            if cmd[0].startswith("ip6tables"):
                raise FileNotFoundError(2, "No such file or directory", cmd[0])
            return t(cmd, **k)
        out = W.apply_ingress("lan", run=run, v6=True, v6_off=lambda: (True, {"eth0": True}))
        self.assertIn("IPv6: off on eth0 (read back)", out)
        self.assertIsNone(W.ingress_drift("lan", run=run, v6=True, read=lambda p: "1", ifaces=["eth0"]))
        t.chains["iptables"][W.CHAIN].append(list(t.chains["iptables"][W.CHAIN][-1]))
        self.assertIn("a rule twice", W.ingress_drift("lan", run=run, v6=True, read=lambda p: "1", ifaces=["eth0"]))

    def test_a_refused_change_keeps_the_rules_that_were_there(self):
        t = FakeTables(conntrack=False)
        W.apply_ingress("lan", run=t)
        before = [list(r) for r in t.chains["iptables"][W.CHAIN]]
        t.refuse = ["--dport", "80"]
        with self.assertRaises(RuntimeError) as e:
            W.apply_ingress("tailnet", run=t, iface_up=lambda i: True, joined=True)
        self.assertIn("still in force", str(e.exception))
        self.assertEqual(t.chains["iptables"][W.CHAIN], before)
        self.assertIsNone(W.ingress_drift("lan", run=t))

    def test_the_kvm_reads_its_own_certificate_fingerprint(self):
        der = b"0\x82fake-der"
        pem = "-----BEGIN CERTIFICATE-----\n%s\n-----END CERTIFICATE-----\n" % base64.b64encode(der).decode()
        fp = W.cert_fingerprint(paths=("/x",), read=lambda p: pem)
        h = hashlib.sha256(der).hexdigest().upper()
        self.assertEqual(fp["sha256"], ":".join(h[i:i + 2] for i in range(0, len(h), 2)))


Safety.real_clock_sig = W.clock_sig


class ReviewFixes(unittest.TestCase):
    """Found by the independent code review of the safety change, 2026-11-08."""

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir

    def test_judging_survives_a_save_so_one_failure_counts_once(self):
        mem = {"state": "hung", "since": 0, "incident": {"started": 0, "failed": {}}}
        st = {"ledger": []}
        W.write_ahead(st, {"at": 60000, "kind": "power_cycle", "state": "hung"})
        W.finish(st, st["ledger"][-1], "plug: ok")
        for t in (20, 21, 22):
            st = W.load("state.json", {})
            mem, _ = W.judge(mem, st["ledger"], t * 60000)
            W.save_state(st)
        self.assertEqual(mem["incident"]["failed"].get("power_cycle", 0), 1)

    def test_a_slow_writer_never_rolls_back_another_s_fields(self):
        W.save("state.json", {"ledger": [], "seen_ids": ["old"], "inbox_etag": "e1"})
        slow = W.load("state.json", {})
        W.save("state.json", {"ledger": [], "seen_ids": ["old", "new"], "inbox_etag": "e2"})
        W.write_ahead(slow, {"at": 1, "kind": "power_cycle"})
        disk = W.load("state.json", {})
        self.assertEqual(disk["seen_ids"], ["old", "new"])
        self.assertEqual(disk["inbox_etag"], "e2")
        self.assertEqual(len(disk["ledger"]), 1)

    def test_away_needs_a_running_tailnet_not_just_an_interface(self):
        with self.assertRaises(RuntimeError):
            W.apply_ingress("tailnet", run=lambda c, **k: None, iface_up=lambda i: True, joined=False)
        self.assertIn("tailnet only", W.apply_ingress("tailnet", run=FakeTables(), iface_up=lambda i: True, joined=True))
        self.assertIn(["iptables", "-A", W.CHAIN, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "RETURN"], W.ingress_rules("tailnet"))
        status = lambda c, **k: type("R", (), {"returncode": 0, "stdout": json.dumps({"BackendState": "NeedsLogin"})})()  # noqa: E731
        self.assertFalse(W.tailnet_running(run=status))

    def test_a_fingerbot_never_presses_a_running_mac_and_a_cycle_is_its_long_press(self):
        class K(OcrlessKvmd):
            def __init__(self, online):
                OcrlessKvmd.__init__(self)
                self.online = online
            def json(self, path):
                return {"streamer": {"source": {"online": self.online}}}
        cfg = {"name": "studio", "power": {"kind": "fingerbot"}}
        orig = (W.arp_alive, W.tcp_answers)
        W.arp_alive, W.tcp_answers = (lambda ips, macs, **k: None), (lambda h, connect=None: None)
        try:
            k = K(True)
            r = W.handle({"op": "power_on"}, cfg, k, None, print, 10**9, {"ledger": []})
            self.assertFalse(r["ok"])
            self.assertEqual(k.gets, [])
            k = K(False)
            self.assertTrue(W.handle({"op": "power_on"}, cfg, k, None, print, 10**9, {"ledger": []})["ok"])
            k = K(False)
            r = W.handle({"op": "power_cycle", "args": {"attended": True}}, cfg, k, None, print, 10**9, {"ledger": []})
            self.assertTrue(r["ok"])
            self.assertIn("press_time=10000", k.gets[0], "a long press, not a tap")
            self.assertEqual(W.load("state.json", {})["ledger"][-1]["kind"], "press_power")
        finally:
            W.arp_alive, W.tcp_answers = orig


class LockScreenIsNotADesktop(unittest.TestCase):
    """Real frames through the GLKVM mirror, 2026-11-08: the lock screen's top-right icons once read as a menu bar."""

    def setUp(self):
        W.HOME = scratch()

    def test_real_mirror_frames(self):
        self.assertEqual(W.classify_frame(FRAMES["desktop-mirror-2560"]), "desktop")
        self.assertEqual(W.classify_frame(FRAMES["lockscreen-mirror-2560"]), "prompt_like")
        self.assertEqual(W.classify_frame(FRAMES["lockscreen-mirror-awake-2560"]), "prompt_like")

    def test_status_icons_top_right_are_not_a_menu_bar(self):
        w, h = 400, 60
        y = bytearray([100] * (w * h))
        for row in range(0, 40):
            for x in range(300, 400, 4):
                y[row * w + x] = 250
        self.assertEqual(W.frame_features(bytes(y), w, h)["top_edges"], 0)
        for row in range(0, 40):
            for x in range(0, 120, 4):
                y[row * w + x] = 250
        self.assertGreater(W.frame_features(bytes(y), w, h)["top_edges"], 40)

    def test_the_prompt_is_learned_through_a_moving_wallpaper(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "test")
        seen, match, refs, _ = W.prompt_seen(LUM["lock-later"])
        self.assertTrue(seen)
        self.assertGreaterEqual(match, W.PROMPT_RECALL)
        self.assertEqual(refs, 1)
        self.assertFalse(W.prompt_seen(LUM["desktop"])[0])

    def test_a_plain_bright_or_grey_frame_never_matches(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "test")
        n = len(LUM["lock-a"]["_lum"])
        for luma in (255, 200, 128, 3):
            f = {"mean": luma, "top_edges": 0, "_lum": bytes([luma]) * n}
            self.assertEqual(W.prompt_seen(f)[1], 0.0, luma)
            self.assertFalse(W.prompt_seen(f)[0], luma)


class Look(unittest.TestCase):
    """`housesitter look` and `doctor`: a read-only look and a tiny colour glimpse of the screen."""

    def setUp(self):
        W.HOME = scratch()

    @staticmethod
    def solid(w, h, y, u, v):
        return bytes([y]) * (w * h) + bytes([u]) * ((w // 2) * (h // 2)) + bytes([v]) * ((w // 2) * (h // 2))

    def test_glimpse_is_a_small_colour_picture(self):
        g = W.glimpse(self.solid(160, 90, 81, 90, 240), 160, 90)  # BT.601 red
        rgb = base64.b64decode(g["rgb"])
        self.assertEqual((g["w"], g["h"], len(rgb)), (40, 22, 40 * 22 * 3))
        r, gg, b = rgb[0], rgb[1], rgb[2]
        self.assertGreater(r, 200)
        self.assertLess(gg, 40)
        self.assertLess(b, 40)
        self.assertIsNone(W.glimpse(b"short", 160, 90))

    def test_look_from_a_picture_reads_it_and_presses_nothing(self):
        w, h = 2560, 1440
        frame = self.solid(w, h, 120, 128, 128)
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            return types.SimpleNamespace(returncode=0, stdout=frame)

        class NoKeys:
            def post(self, *a, **k):
                raise AssertionError("look must not press or type anything")

        out = W.look(NoKeys(), "/some/where/shot.png", run=run, now=5)
        self.assertEqual(out["from"], "shot.png")
        self.assertEqual(out["size"], [w, h])
        self.assertEqual(out["reads_as"], "prompt_like")
        self.assertEqual(out["prompt"], {"taught": 0, "match": 0.0, "visible": False, "kind": None, "grid": False, "click": None, "lessons": {"boot": 0, "lock": 0, "grid": 0}})
        self.assertEqual(out["glimpse"]["w"], 40)
        self.assertIn("ffmpeg", calls[0])
        self.assertEqual(W.look(NoKeys(), "x.png", run=lambda c, **k: types.SimpleNamespace(returncode=0, stdout=b""))["reads_as"], "none")

    def test_budgets_show_use_and_when_they_free_up(self):
        now = 10_000_000
        st = {"desktop_at": now - 50 * 60000, "ledger": [{"at": now - 40 * 60000, "kind": "unlock"}, {"at": now - 2 * 3600000, "kind": "power_cycle"}]}
        b = W.budgets(st, now)
        self.assertEqual(b["unlock_since_desktop"], [1, W.BOOT["per_boot"]])
        self.assertEqual(b["unlock_hour"], [1, W.DEFAULTS["unlocks_per_hour"]])
        self.assertEqual(b["unlock_hour_frees_at"], now - 40 * 60000 + 3600000)
        self.assertEqual(b["cycles_day"], [1, W.DEFAULTS["cycles_per_day"]])
        self.assertIsNone(b["blocked"])


class NeverEscape(unittest.TestCase):
    """At a macOS login window, Escape leaves the password field for the list of users (2026-11-08). The sitter's own
    keys are a lone Shift to wake the screen, a lone Backspace where the lock screen it was taught hides its field, and
    the password, then Return, at a field it can see. Its one Escape is at the second login's form, where the list of users is the way back. (An agent's own
    `key` request is that agent's choice, and passes through as asked.)"""

    def test_the_only_keys_the_sitter_presses_by_itself_are_shift_and_a_guarded_backspace_and_escape(self):
        src = open(os.path.join(HERE, "..", "device", "sitter.py")).read()
        import re
        self.assertEqual(sorted(set(re.findall(r"send_key\?key=(\w+)", src))), ["Backspace", "Enter", "Escape", "ShiftLeft"])
        # On a desktop Backspace deletes something, so it has one caller, which first looks for the hidden field.
        self.assertEqual((src.count("key=Backspace"), src.count("show_field(")), (1, 2))
        self.assertRegex(src, r"again = grab\(\) if hidden else None\n(.*\n){3}        hidden = hidden and field_hidden\(again\)\n(.*\n){2}        if hidden:\n\s+show_field\(")
        self.assertEqual(src.count("key=Escape"), 1)
        self.assertRegex(src, r'elif second_form_on\(f\) and k == "prompt_like":\n(.*\n){3}            if tries\["list"\] < 2 and \(form_ready\(les\["second_form"\], f\) or tries\["busy"\] >= 10\):\n.*\n\s+kvmd\.post\("/hid/events/send_key\?key=Escape"')
        # An agent's Escape at a login window is refused (LiveFindings).


class OnlyAfterABoot(unittest.TestCase):
    """By itself the sitter types only at a prompt that follows a boot. A plain lock screen is the owner's lock: it
    stays locked unless an operator asks or the config opts in (live finding, 2026-11-08; housesitter#7)."""

    def setUp(self):
        W.HOME = scratch()
        self.saved = (W.load_secret, W.arp_alive, W.has_secret)
        W.load_secret = lambda name, key=None: "pw" if name == "mac" else None
        W.has_secret = lambda name: name == "mac"
        W.arp_alive = lambda ips, macs: None
        W.set_password_trust("verified", "test")

    def tearDown(self):
        (W.load_secret, W.arp_alive, W.has_secret) = self.saved

    def test_the_rule(self):
        self.assertFalse(W.after_boot({}, {"screen": "login"}, {}))
        self.assertTrue(W.after_boot({}, {"screen": "login"}, {"pending": 5}, now=60000))
        self.assertFalse(W.after_boot({}, {"screen": "login"}, {"pending": 5}, now=5 + 16 * 60000), "a boot older than the watch's window grants nothing")
        self.assertTrue(W.after_boot({}, {"screen": "filevault"}, {}))
        self.assertTrue(W.after_boot({"unlock_lock_screen": True}, {"screen": "login"}, {}))

    def test_a_plain_lock_screen_stays_locked(self):
        kvmd = FakeKvmd(online=True, text="Ada Lovelace\nEnter Password\nSleep Restart Shut Down")
        for t in range(0, 6):
            st = W.once({"name": "studio", "user_names": ["Ada"]}, kvmd, None, lambda m: None, now=t * 60000)
            self.assertFalse(st["can"]["unlock"])
        self.assertEqual([p for p in kvmd.posts if "print" in p[0]], [])
        self.assertFalse(any(e.get("kind") == "unlock" for e in W.load("state.json", {}).get("ledger", [])))

    def test_without_ocr_status_says_it_can_unlock_once_filevault_is_taught(self):
        look = lambda *a: {"eyes": "frame", "video": True, "screen": "desktop"}  # noqa: E731
        can = lambda cfg: W.once(dict(cfg, name="studio"), FakeKvmd(online=True), None, lambda m: None, now=60000)["can"]["unlock"]  # noqa: E731
        with patch.object(W, "observe", look):
            self.assertFalse(can({}))
            old_lesson(W, [FV["filevault-023210"]], "FileVault", kind="boot")
            self.assertTrue(can({}))
            self.assertFalse(can({"boot_watch": False}))


class LiveFindings(unittest.TestCase):
    """From the independent review after the real restart (2026-11-08)."""

    def setUp(self):
        W.HOME = scratch()

    def tick(self, bw, now, usb, mode=(2560, 1440), frame=None, kvm_boot="b1", up=5000):
        return W.boot_tick(bw, now, {"usb": usb, "mode": mode, "frame": frame, "kvm_boot": kvm_boot}, W.BOOT, up)

    def test_a_usb_reset_without_a_dark_screen_is_not_a_boot(self):
        bw, _, _ = self.tick(None, 0, 10.0)
        bw, _, note = self.tick(bw, 3000, 900.0)
        self.assertIsNone(bw.get("pending"))
        self.assertIn("not a boot", note)
        bw, _, _ = self.tick(bw, 6000, 900.0, mode=None)
        bw, _, note = self.tick(bw, 9000, 1500.0)
        self.assertTrue(bw.get("pending"))
        self.assertIn("boot seen", note)

    def test_a_kvm_reboot_during_a_power_cut_still_sees_the_mac_boot(self):
        bw, _, _ = self.tick(None, 0, 30960.7, up=31000)
        # Power cut: the KVM reboots too, so its kernel clock restarts from zero and its boot id changes. Its own dark
        # proves nothing; the FileVault screen it was taught at a boot does.
        old_lesson(W, [FV["filevault-023210"], FV["filevault-023218"], FV["filevault-023224"]], "boot", kind="boot")
        bw, _, note = self.tick(bw, 60000, 16.9, mode=None, kvm_boot="b2", up=40)
        self.assertFalse(bw.get("pending"), note)
        f = FV["filevault-023232"]
        seen = W.prompt_seen(f)
        bw, _, note = W.boot_tick(bw, 63000, {"usb": 16.9, "mode": (2560, 1440), "frame": f, "kvm_boot": "b2", "prompt_visible": seen[0], "prompt_kind": seen[3]}, W.BOOT, 43)
        self.assertTrue(bw.get("pending"), note)

    def test_pulling_the_kvms_power_never_unlocks_a_lock_screen(self):
        # Morgan's review, round 2: a KVM reboot (a PoE blip, or someone pulling its cable) while the Mac sits at a
        # taught lock screen. No dark screen, so no boot, so never a type.
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "test")
        bw, _, _ = self.tick(None, 0, 30960.7, up=31000)
        for k in range(40):
            f = LUM["lock-later"]
            bw, act, note = W.boot_tick(bw, 60000 + k * 3000, {"usb": 16.9, "mode": (2560, 1440), "frame": f, "kvm_boot": "b2",
                                                                "prompt_visible": W.prompt_seen(f)[0], "prompt_kind": W.prompt_seen(f)[3]}, W.BOOT, 40 + k * 3)
            self.assertNotEqual(act, "type", note)
        self.assertIsNone(bw.get("pending"))

    def test_the_outbox_cannot_attend(self):
        r = W.handle({"op": "power_cycle", "args": {"attended": True}}, {"name": "studio"}, None, None, lambda m: None, 10**6, {"ledger": []}, via="outbox")
        self.assertFalse(r["ok"])
        self.assertIn("SSH only", r["result"])

    def test_no_escape_and_no_typing_from_agents_at_a_password_screen(self):
        W.save("status.json", {"obs": {"screen": "login"}})
        k = FakeKvmd()
        r = W.handle({"op": "key", "args": {"combo": "esc"}}, {"name": "studio"}, k, None, lambda m: None, 10**6, {"ledger": []})
        self.assertEqual(r["code"], "action-unavailable")
        r = W.handle({"op": "type", "args": {"text": "hunter2"}}, {"name": "studio"}, k, None, lambda m: None, 10**6, {"ledger": []})
        self.assertEqual(r["code"], "action-unavailable")
        self.assertEqual(k.posts, [])
        W.save("status.json", {"obs": {"screen": "desktop"}})
        self.assertTrue(W.handle({"op": "key", "args": {"combo": "esc"}}, {"name": "studio"}, k, None, lambda m: None, 10**6, {"ledger": []})["ok"])


class TaughtAtFileVault(unittest.TestCase):
    """The restart of 2026-11-09 on real frames: the sitter refused a FileVault screen it had only been taught as a lock
    screen; taught at the FileVault screen itself (during the boot, once), it matches every FileVault frame and nothing
    else: not the lock screen, and not the wallpaper the KVM saw on 2026-11-08, when no field ever reached its picture."""

    def setUp(self):
        W.HOME = scratch()

    def test_a_lock_screen_lesson_does_not_open_filevault(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        for k in ("filevault-023155", "filevault-023232"):
            self.assertFalse(W.prompt_seen(FV[k])[0], k)
            self.assertLess(W.prompt_seen(FV[k])[1], W.PROMPT_RECALL, k)

    def test_taught_at_filevault_it_sees_filevault_and_nothing_else(self):
        n = old_lesson(W, [FV["filevault-023210"], FV["filevault-023218"], FV["filevault-023224"]], "boot", kind="boot")
        self.assertEqual(n, 1)
        for k in ("filevault-023155", "filevault-023203", "filevault-023232"):
            seen = W.prompt_seen(FV[k])
            self.assertTrue(seen[0], k)
            self.assertEqual(seen[3], "boot", k)
        for k, f in (("lock", LUM["lock-a"]), ("lock later", LUM["lock-later"]), ("incident", FV["incident-no-field"]), ("third display", LUM["third-display-lock"])):
            seen = W.prompt_seen(f)
            self.assertFalse(seen[0], k)
            self.assertLess(seen[1], 0.1, k)
        self.assertFalse(W.prompt_seen(LUM["desktop"])[0])

    def test_the_restart_types_once_at_the_field(self):
        old_lesson(W, [FV["filevault-023210"], FV["filevault-023218"], FV["filevault-023224"]], "boot", kind="boot")
        bw, now = None, 1_000_000
        bw, _, _ = W.boot_tick(bw, now, {"usb": 30960.7, "mode": (2560, 1440), "frame": LUM["desktop"]}, W.BOOT, 31000)
        bw, _, _ = W.boot_tick(bw, now + 2000, {"usb": 30960.7, "mode": None, "frame": None}, W.BOOT, 31000)
        acts = []
        for k in range(12):
            f = FV["filevault-023232"]
            seen = W.prompt_seen(f)
            bw, act, note = W.boot_tick(bw, now + 32000 + k * 3000, {"usb": 30990.0, "mode": (2560, 1440), "frame": f, "prompt_visible": seen[0], "prompt_kind": seen[3]}, W.BOOT, 31040)
            acts.append(act)
        self.assertIn("type", acts)

    def test_a_kvm_that_just_started_sees_filevault_only_by_its_lesson(self):
        old_lesson(W, [FV["filevault-023210"], FV["filevault-023218"], FV["filevault-023224"]], "boot", kind="boot")
        f = FV["filevault-023232"]
        seen = W.prompt_seen(f)
        bw, _, note = W.boot_tick(None, 50000, {"usb": 16.9, "mode": (2560, 1440), "frame": f, "kvm_boot": "b2", "prompt_visible": seen[0], "prompt_kind": seen[3]}, W.BOOT, 40)
        self.assertTrue(bw.get("pending"), note)
        self.assertIn("FileVault prompt it was taught at a boot", note)
        # A running KVM never infers a boot from the picture alone.
        bw, _, _ = W.boot_tick(None, 0, {"usb": 16.9, "mode": (2560, 1440), "frame": f, "kvm_boot": "b2", "prompt_visible": seen[0], "prompt_kind": seen[3]}, W.BOOT, 4000)
        self.assertIsNone(bw.get("pending"))

    def test_a_lock_lesson_never_counts_as_a_boot(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        f = LUM["lock-later"]
        seen = W.prompt_seen(f)
        self.assertEqual(seen[3], "lock")
        bw, _, _ = W.boot_tick(None, 0, {"usb": 16.9, "mode": (2560, 1440), "frame": f, "kvm_boot": "b2", "prompt_visible": seen[0], "prompt_kind": seen[3]}, W.BOOT, 40)
        self.assertIsNone(bw.get("pending"))


class AgentsHands(unittest.TestCase):
    """An agent types and presses Escape only on a desktop read fresh from the KVM's picture; the outbox can't unlock a
    plain lock screen."""

    def setUp(self):
        W.HOME = scratch()

    def test_a_stale_desktop_status_does_not_let_an_agent_type_at_a_login_window(self):
        W.save("status.json", {"obs": {"screen": "desktop"}})
        k = FakeKvmd(text="Ari Mendelow Enter Password")
        r = W.handle({"op": "type", "args": {"text": "hello"}}, {"name": "studio", "user_names": ["Ari Mendelow"]}, k, None, lambda m: None, 10**6, {"ledger": []})
        self.assertEqual(r["code"], "action-unavailable", r)
        r = W.handle({"op": "key", "args": {"combo": "esc"}}, {"name": "studio", "user_names": ["Ari Mendelow"]}, k, None, lambda m: None, 10**6, {"ledger": []})
        self.assertEqual(r["code"], "action-unavailable", r)
        self.assertEqual(k.posts, [])

    def test_a_desktop_read_fresh_lets_an_agent_type(self):
        k = FakeKvmd()
        r = W.handle({"op": "type", "args": {"text": "hello"}}, {"name": "studio"}, k, None, lambda m: None, 10**6, {"ledger": []})
        self.assertTrue(r["ok"], r)

    def test_the_outbox_cannot_unlock_a_lock_screen(self):
        k = FakeKvmd(text="Ari Mendelow Enter Password")
        W.set_password_trust("verified", "test")
        saved = W.load_secret
        W.load_secret = lambda name, key=None: "pw" if name == "mac" else None
        try:
            r = W.handle({"op": "unlock"}, {"name": "studio", "user_names": ["Ari Mendelow"]}, k, None, lambda m: None, 10**6, {"ledger": []}, via="outbox")
        finally:
            W.load_secret = saved
        self.assertFalse(r["ok"], r)
        self.assertIn("blind unlock is unsupported", r["result"])
        self.assertFalse([p for p, _ in k.posts if "print" in p or "Enter" in p], "a lone Shift to wake the screen, nothing typed")


class OnlyTheBootLesson(unittest.TestCase):
    """Morgan's review, round 3: a dark screen and a keyboard re-enumeration also come from a sleep and wake, or a
    reseated cable. So the sitter types by itself only at the prompt taught during a boot, never at the lock screen."""

    def setUp(self):
        W.HOME = scratch()

    def test_a_wake_at_a_taught_lock_screen_is_reported_never_typed(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        bw, now = None, 1_000_000
        bw, _, _ = W.boot_tick(bw, now, {"usb": 900.0, "mode": (2560, 1440), "frame": LUM["desktop"]}, W.BOOT, 31000)
        bw, _, _ = W.boot_tick(bw, now + 2000, {"usb": 900.0, "mode": None, "frame": None}, W.BOOT, 31000)
        acts = []
        for k in range(20):
            f = LUM["lock-later"]
            seen = W.prompt_seen(f)
            bw, act, note = W.boot_tick(bw, now + 5000 + k * 3000, {"usb": 950.0, "mode": (2560, 1440), "frame": f, "prompt_visible": seen[0], "prompt_kind": seen[3]}, W.BOOT, 31010)
            acts.append(act)
        self.assertNotIn("type", acts)
        self.assertEqual(acts.count("blind"), 1)
        self.assertIn("If you locked it, there is nothing to do", bw["stuck"])

    def test_the_rules_never_type_at_a_lock_lesson_by_themselves(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        saved = W.frame_raw, W.frame_features
        try:
            W.frame_raw = lambda kvmd, run=None: (b"", 1, 1)
            W.frame_features = lambda y, w, h: LUM["lock-later"]
            class K:
                def json(self, p):
                    raise RuntimeError("no OCR on this KVM")
            self.assertFalse(W.see_field({}, K(), kinds=("boot",))[0])
            self.assertTrue(W.see_field({}, K(), kinds=W.kinds_for({}, "request"))[0], "asked for over SSH, the lock screen is fine")
        finally:
            W.frame_raw, W.frame_features = saved

    def test_ocr_unlock_alone_is_not_filevault(self):
        self.assertNotEqual(W.classify_screen("Ari Mendelow Enter Password Touch ID or Enter Password to Unlock", ["Ari Mendelow"]), "filevault")

    def test_no_keys_or_clicks_from_agents_at_a_password_screen(self):
        W.save("status.json", {"obs": {"screen": "login"}})
        k = FakeKvmd(text="Ari Mendelow Enter Password")
        for cmd in ({"op": "key", "args": {"combo": "enter"}}, {"op": "key", "args": {"combo": "a"}}, {"op": "click", "args": {"x": 1, "y": 1}}):
            r = W.handle(cmd, {"name": "studio"}, k, None, lambda m: None, 10**6, {"ledger": []})
            self.assertEqual(r["code"], "action-unavailable", cmd)
        self.assertEqual(k.posts, [])

    def test_filevault_lessons_need_a_recent_boot(self):
        self.assertFalse(W.boot_recent({"pending": 1000}, now=1000 + 16 * 60000))
        self.assertTrue(W.boot_recent({"pending": 1000}, now=1000 + 60000))
        self.assertFalse(W.boot_recent({}, now=1000))

    def test_a_lock_screen_cannot_be_filed_as_filevault(self):
        # Morgan's review, round 5: after a wake looks like a boot, someone runs learn-prompt --filevault at the lock
        # screen. If the sitter already knows that screen as the lock screen, it refuses.
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        with self.assertRaises(ValueError) as e:
            W.learn_prompt([LUM["lock-a"], LUM["lock-b"], LUM["lock-later"]], "wrong", kind="boot")
        self.assertIn("can't tell your lock screen from FileVault", str(e.exception))
        # The real FileVault screen is distinct, so it is learned.
        self.assertEqual(old_lesson(W, [FV["filevault-023210"], FV["filevault-023218"], FV["filevault-023224"]], "boot", kind="boot"), 2)

    def test_a_wake_reads_as_the_lock_screen_not_filevault(self):
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        saved = W.LAST_FRAME
        try:
            raw = (bytes(2560 * 1440), 2560, 1440)
            ff = W.frame_features
            W.frame_features = lambda y, w, h: LUM["lock-later"]
            o = W.eyes_without_ocr({"name": "studio"}, {}, raw, {"pending": int(time.time() * 1000)})
        finally:
            W.frame_features = ff
            W.LAST_FRAME = saved
        self.assertEqual(o["screen"], "login")



class AlertTest(unittest.TestCase):
    """alert-test: one real stuck message through the rules and the notify path, marked TEST, ledgered, once a day."""

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.cfg = {"name": "mini", "notify": {"kind": "ntfy", "url": "https://ntfy.sh/topic"}}
        self.reqs = []

        class R:
            status = 200

            def __enter__(s):
                return s

            def __exit__(s, *a):
                return False

        def opener(req, timeout=10):
            self.reqs.append(req)
            return R()
        self.opener = opener

    def test_sends_the_rules_stuck_message_marked_test_and_ledgers_it(self):
        W.save("state.json", {"mem": {"state": "healthy"}, "ledger": []})
        logs = []
        r = W.alert_test(self.cfg, None, None, logs.append, now=10 ** 12, opener=self.opener)
        self.assertTrue(r["ok"], r)
        self.assertEqual(len(self.reqs), 1)
        title = self.reqs[0].get_header("Title")
        title = title.decode() if isinstance(title, bytes) else title
        self.assertEqual(title, "TEST: mini is waiting to be unlocked")
        body = self.reqs[0].data.decode()
        self.assertTrue(body.startswith("TEST (housesitter alert-test; nothing is wrong). Seen by the housesitter on its KVM."))
        self.assertIn("waiting to be unlocked for 10+ min and the sitter has not unlocked it", body)
        self.assertEqual(r["sent"]["title"], title)
        st = W.load("state.json", {})
        self.assertEqual(st["mem"], {"state": "healthy"}, "the real memory is untouched")
        self.assertEqual([(e["kind"], e["test"]) for e in st["ledger"]], [("notify", True)])
        again = W.alert_test(self.cfg, None, None, logs.append, now=10 ** 12 + 3600000, opener=self.opener)
        self.assertFalse(again["ok"])
        self.assertIn("one a day", again["result"])
        self.assertEqual(len(self.reqs), 1)
        self.assertTrue(W.alert_test(self.cfg, None, None, logs.append, now=10 ** 12 + 3600000, opener=self.opener, again=True)["ok"])

    def test_no_target_sends_nothing(self):
        r = W.alert_test({"name": "mini"}, None, None, lambda m: None, opener=self.opener)
        self.assertFalse(r["ok"])
        self.assertEqual(self.reqs, [])

    def test_a_real_message_is_not_marked(self):
        W.notify(self.cfg, "mini is stuck at FileVault", "body", opener=self.opener)
        t = self.reqs[0].get_header("Title")
        self.assertEqual(t.decode() if isinstance(t, bytes) else t, "mini is stuck at FileVault")


class NamedSecrets(unittest.TestCase):
    """Any named secret, sealed like the Mac's password, and `type_secret`: the sitter types its own copy at a prompt an
    agent names, over SSH or the plugin's MCP only, 20 an hour, with an audit line that never holds the value."""
    VALUE = "Synthetic-Setup-Pass_27chars"

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self.key = W.device_key
        W.device_key = lambda paths=None: (b"t" * 32, "given")
        self.logs = []
        self.kvmd = FakeKvmd()
        W.store_secret("setup-password", self.VALUE)
        # The screen as the sitter's fresh picture sees it: a sudo prompt in a Terminal window, as 16x9 grey cells.
        self.screen = bytes(40 if (i % 16) in range(3, 13) and (i // 16) in range(2, 7) else 200 for i in range(144))
        self.grids = W.screen_grid
        W.screen_grid = lambda kvmd, width=1280: self.screen

    def tearDown(self):
        W.device_key = self.key
        W.screen_grid = self.grids

    def ask(self, args, via="ssh", now=10 ** 12, st=None):
        args = dict(args)
        if "seen" not in args:
            args["seen"] = W.frame_id(self.screen, now - 2000)  # the caller looked 2 s ago
        return W.handle({"op": "type_secret", "args": args}, {"name": "studio"}, self.kvmd, None, self.logs.append, now, st if st is not None else W.load("state.json", {"ledger": []}), via=via)

    def test_only_run_starts_the_resident_loop(self):
        import io
        W.save("config.json", {"name": "studio"})
        started, err = [], io.StringIO()
        orig, orig_err = W.record_boot_start, sys.stderr
        try:
            W.record_boot_start = lambda *a, **k: started.append(1)
            sys.stderr = err
            for argv in (["status"], [], ["do"], ["run", "extra"], ["cron-heal"]):
                self.assertEqual(W.main(argv), 2, argv)
        finally:
            W.record_boot_start, sys.stderr = orig, orig_err
        self.assertEqual(started, [])
        self.assertIn("nothing was started", err.getvalue())
        self.assertIn("sitter.py do status", err.getvalue())

    def test_any_well_formed_name_is_stored_and_listed_by_presence_only(self):
        W.store_secret("apple-account", "another-synthetic-value")
        import io
        out, orig = io.StringIO(), sys.stdout
        try:
            sys.stdout = out
            self.assertEqual(W.main(["secrets"]), 0)
        finally:
            sys.stdout = orig
        listed = json.loads(out.getvalue())
        self.assertEqual(listed, {"mac": False, "kvmd": False, "outbox": False, "plug": False, "ntfy": False, "apple-account": True, "setup-password": True})
        self.assertNotIn(self.VALUE, out.getvalue())
        self.assertNotIn("another-synthetic-value", out.getvalue())
        with self.assertRaises(ValueError):
            W.store_secret("Setup_Password", "x")
        self.assertIsNone(W.load_secret("../setup-password"), "a name outside the rule is never a path")
        self.assertEqual(W.forget()["forgot"], ["apple-account.cred", "setup-password.cred"])

    def test_types_its_own_copy_then_return_and_audits_without_the_value(self):
        r = self.ask({"name": "setup-password", "prompt": "sudo password prompt in Terminal", "enter": True, "by": "housesitter"})
        self.assertTrue(r["ok"], r)
        self.assertEqual(self.kvmd.posts, [("/hid/print?limit=0&slow=1", self.VALUE.encode("utf-8")), ("/hid/events/send_key?key=Enter", None)])
        self.assertEqual(r["result"], {"typed": "setup-password", "prompt": "sudo password prompt in Terminal", "enter": True})
        self.assertEqual(len(self.logs), 1)
        line = self.logs[0]
        for want in ("setup-password", "sudo password prompt in Terminal", "ssh:housesitter"):
            self.assertIn(want, line)
        st = W.load("state.json", {})
        e = st["ledger"][-1]
        self.assertEqual((e["kind"], e["secret"], e["prompt"], e["by"], e["result"]), ("type_secret", "setup-password", "sudo password prompt in Terminal", "ssh:housesitter", "typed setup-password and Return"))
        # The ledger's ids are random hex, which may hold any two digits: they're left out of the length check.
        for where in (line, json.dumps(r), json.dumps([{k: v for k, v in x.items() if k != "id"} for x in st["ledger"]])):
            self.assertNotIn(self.VALUE, where)
            self.assertNotIn(str(len(self.VALUE)), where, "not even its length")
        self.kvmd.posts = []
        self.assertTrue(self.ask({"name": "setup-password", "prompt": "Company Portal sign-in"}, now=10 ** 12 + 1000)["ok"])
        self.assertEqual(len(self.kvmd.posts), 1, "no Return unless asked")

    def test_never_through_the_outbox(self):
        now = 10 ** 12
        cmd = {"v": 1, "id": "t1", "op": "type_secret", "args": {"name": "setup-password", "prompt": "sudo in Terminal", "enter": True}, "at": now}

        class G:
            puts = []

            def get(self, gist, etag=None):
                return 200, "e1", {"files": {"studio.cmd.json": {"content": json.dumps(cmd)}}}

            def put(self, gist, files):
                G.puts.append(files)
                return 200, None, {}
        rep = W.poll_inbox({"name": "studio", "outbox": {"gist": "o", "inbox": "i"}}, G(), self.kvmd, None, self.logs.append, now=now)
        self.assertEqual(rep["code"], "action-unavailable")
        self.assertIn("never the GitHub outbox", rep["result"])
        self.assertEqual(self.kvmd.posts, [])
        self.assertNotIn(self.VALUE, json.dumps(G.puts))

    def test_twenty_an_hour_and_a_kvm_reboot_resets_nothing(self):
        t0 = 10 ** 12
        for i in range(W.TYPE_SECRETS_PER_HOUR):
            self.assertTrue(self.ask({"name": "setup-password", "prompt": "sudo in Terminal"}, now=t0 + i * 1000)["ok"])
        # A fresh process (the KVM rebooted) reads the ledger back from disk.
        r = self.ask({"name": "setup-password", "prompt": "sudo in Terminal"}, now=t0 + 30 * 60000, st=W.load("state.json", {}))
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("budget used (20 in the last hour)", r["result"])
        self.assertEqual(len(self.kvmd.posts), W.TYPE_SECRETS_PER_HOUR)
        self.assertTrue(self.ask({"name": "setup-password", "prompt": "sudo in Terminal"}, now=t0 + 3600000 + 1000)["ok"], "an hour later, one is free again")
        self.assertEqual(W.budgets(W.load("state.json", {}), t0 + 3600000 + 1000)["type_secret_hour"], [19, 20], "the first two have aged out; the one just typed counts")

    def test_refusals_say_why_with_reins_codes(self):
        cases = [
            ({"name": "Setup", "prompt": "sudo"}, "input-invalid"),
            ({"name": "setup-password"}, "input-invalid"),
            ({"name": "setup-password", "prompt": "two\nlines"}, "input-invalid"),
            ({"name": "setup-password", "prompt": "sudo", "enter": "yes"}, "input-invalid"),
            ({"name": "kvmd", "prompt": "sudo"}, "action-unavailable"),
            ({"name": "outbox", "prompt": "sudo"}, "action-unavailable"),
            ({"name": "apple-account", "prompt": "Setup Assistant"}, "action-unavailable"),
        ]
        for args, code in cases:
            self.assertEqual(self.ask(args)["code"], code, args)
        self.assertIn("housesitter secret studio apple-account --kvm", self.ask({"name": "apple-account", "prompt": "Setup Assistant"})["result"])
        self.assertEqual(self.kvmd.posts, [])
        self.assertEqual(self.logs, [])

    def test_the_macs_own_password_is_unlocks_at_a_password_screen(self):
        W.store_secret("mac", "synthetic-mac-password")
        W.save("status.json", {"obs": {"screen": "filevault"}})
        r = self.ask({"name": "mac", "prompt": "FileVault"})
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("use unlock", r["result"])
        W.save("status.json", {"obs": {"screen": "desktop"}})
        reads, orig = ["unknown"], W.screen_read
        W.screen_read = lambda cfg, kvmd: (reads[0], None)
        try:
            self.assertIn("use unlock", self.ask({"name": "mac", "prompt": "a lock screen it was never taught"})["result"], "a stale status is not enough: it reads the screen now")
            reads[0] = "desktop"
            self.assertTrue(self.ask({"name": "mac", "prompt": "an authentication sheet in System Settings"})["ok"])
        finally:
            W.screen_read = orig
        self.assertEqual(W.password_gate()["trust"], "unverified", "typing it elsewhere proves nothing about unlock")

    def test_types_only_if_nothing_moved_since_the_caller_looked(self):
        now = 10 ** 12
        seen = W.frame_id(self.screen, now - 2000)
        self.assertEqual(len(seen.split(".")[2]), 96, "a small id: 144 cells of 4 bits")
        ask = lambda **k: self.ask(dict({"name": "setup-password", "prompt": "sudo in Terminal", "seen": seen}, **k), now=now)
        for bad in (None, "", "f1.1.abc.def", seen[:-1] + ("0" if seen[-1] != "0" else "1"), seen.replace("f2.%d" % (now - 2000), "f2.%d" % now),
                    seen.replace(".live.", ".offline."), ".".join(p for i, p in enumerate(seen.split(".")) if i != 3)):
            r = ask(seen=bad)
            self.assertEqual(r["code"], "input-invalid", bad)
        old = self.ask({"name": "setup-password", "prompt": "sudo in Terminal", "seen": W.frame_id(self.screen, now - 31000)}, now=now)
        self.assertEqual(old["code"], "action-unavailable")
        self.assertIn("31 s old", old["result"])
        real = self.screen
        # Picture noise and a blinking caret: every cell a little different, two a little more.
        self.screen = bytes(min(255, b + (6 if i % 2 else -6) + (25 if i in (40, 41) else 0)) for i, b in enumerate(real))
        self.assertTrue(ask()["ok"])
        # The sheet closed (or another window came up) after the caller looked: never typed into what is there now.
        self.screen = bytes(255 - b for b in real)
        moved = ask()
        self.assertEqual(moved["code"], "action-unavailable")
        self.assertIn("the screen changed since the picture you judged", moved["result"])
        self.screen = bytes(2 + 6 * (i % 2) for i in range(144))
        self.assertIn("the KVM can't see the screen", ask(seen=W.frame_id(self.screen, now - 1000))["result"], "a black screen is as flat as the placeholder")
        W.screen_grid = lambda kvmd, width=1280: None
        self.assertIn("the check picture failed", ask()["result"])
        self.assertEqual(len([p for p in self.kvmd.posts if p[0].startswith("/hid/print")]), 1, "typed once: only when nothing moved")

    def test_screenshot_and_look_hand_out_a_frame_id_and_nothing_is_kept(self):
        class K(FakeKvmd):
            def get(self, path, timeout=15):
                return b"\xff\xd8fake-jpeg\xff\xd9"
        grid, orig = self.screen, W.frame_grid
        W.frame_grid = lambda jpg, run=None: grid if W.is_jpeg(jpg) else None
        try:
            r = W.handle({"op": "screenshot", "args": {}}, {"name": "studio"}, K(), None, self.logs.append, 10 ** 12, {})
        finally:
            W.frame_grid = orig
        at, cells, source = W.parse_frame_id(r["result"]["frame"])
        self.assertEqual((at, source), (10 ** 12, "live"))
        self.assertIsNone(W.frame_moved(cells, grid))
        self.assertFalse(os.path.exists(os.path.join(self.dir, "state.json")), "a frame id is carried by the caller, not kept by the sitter")

    def test_no_route_seals_a_secret_from_the_outbox_or_the_peer_link(self):
        self.assertEqual([o for o in W.OPS if "secret" in o], ["type_secret"])
        for op in ("store_secret", "store-secret"):
            r = W.handle({"op": op, "args": {"name": "x", "value": "y"}}, {"name": "studio"}, self.kvmd, None, self.logs.append, 1, {"ledger": []}, via="outbox")
            self.assertEqual(r["code"], "action-unavailable")
        self.assertIsNone(W.load_secret("x"))

    def test_a_typed_secret_is_not_a_rules_action(self):
        t0 = 10 ** 12
        st = {"ledger": [{"at": t0, "kind": "unlock", "state": "filevault", "result": "typed"}]}
        W.save("state.json", st)
        self.ask({"name": "setup-password", "prompt": "sudo"}, now=t0 + 60000)
        ledger = W.load("state.json", {})["ledger"]
        rules = [e for e in ledger if e.get("kind") != "type_secret"]
        m, judged = W.judge({"state": "filevault", "incident": {"started": t0 - 1, "failed": {}}}, rules, t0 + 10 * 60000)
        self.assertEqual(judged["kind"], "unlock", "the unlock is what gets judged, not the typed secret after it")


class SetupMode(unittest.TestCase):
    """Setup mode, set only by root: the KVM's cables are on another Mac, so the sitter acts on nothing by itself, and an
    agent's hands (and type_secret) work on any screen over SSH or MCP, never through the outbox."""

    def setUp(self):
        W.HOME = scratch()
        self.logs = []
        self.key, self.read, self.arp = W.device_key, W.screen_read, W.arp_alive
        W.device_key = lambda paths=None: (b"t" * 32, "given")
        W.screen_read = lambda cfg, kvmd: ("unknown", None)  # Setup Assistant: no menu bar
        W.save("status.json", {"obs": {"screen": "login"}})
        W.set_setup_mode(["on", "--mac", "laptop"])

    def tearDown(self):
        W.device_key, W.screen_read, W.arp_alive = self.key, self.read, self.arp

    def do(self, op, args=None, via="ssh", k=None):
        return W.handle({"op": op, "args": args or {}}, {"name": "mini"}, k or FakeKvmd(), FakePlug(), self.logs.append, int(time.time() * 1000), {"ledger": []}, via=via)

    def test_on_off_hours_and_expiry(self):
        s = W.setup_mode()
        self.assertEqual(s["mac"], "laptop")
        self.assertEqual(s["until"] - s["since"], 6 * 3600000)
        for bad in (["on"], ["on", "--mac", "laptop", "--hours", "25"], ["on", "--mac", "laptop", "--hours", "0"], ["on", "--mac", "two\nlines"], ["sideways"]):
            with self.assertRaises(ValueError, msg=bad):
                W.set_setup_mode(bad)
        self.assertEqual(W.main(["setup-mode", "on", "--mac", "laptop", "--hours", "99"]), 2)
        self.assertEqual(W.set_setup_mode(["on", "--mac", "laptop", "--hours", "24"])["setup"]["until"] - W.setup_mode()["since"], 24 * 3600000)
        self.assertEqual(self.do("status")["result"]["setup"]["mac"], "laptop")
        self.assertIsNone(W.setup_mode(now=W.setup_mode()["until"]), "it turns itself off at its expiry")
        self.assertFalse(os.path.exists(os.path.join(W.HOME, "setup.json")))
        self.assertIsNone(self.do("status")["result"]["setup"])
        W.set_setup_mode(["on", "--mac", "laptop"])
        self.assertEqual(W.set_setup_mode(["off"])["was"]["mac"], "laptop")
        self.assertIsNone(W.setup_mode())
        for bad in ("x", [1], {"mac": "laptop", "until": "soon"}):
            W.save("setup.json", bad)
            self.assertIsNone(W.setup_mode(), bad)
            self.assertFalse(os.path.exists(os.path.join(W.HOME, "setup.json")), "a malformed file is removed, never a crash")

    def test_hands_on_any_screen_over_ssh_never_through_the_outbox_and_no_escape_off_a_desktop(self):
        k = FakeKvmd(text="Welcome Continue")
        for op, args in (("click", {"x": 10, "y": 10, "w": 1280, "h": 720}), ("key", {"combo": "tab"}), ("type", {"text": "Ada"}), ("scroll", {"dy": -1})):
            self.assertTrue(self.do(op, args, k=k)["ok"], op)
        n = len(k.posts)
        self.assertEqual(self.do("type", {"text": "Ada"}, via="outbox", k=k)["code"], "action-unavailable")
        self.assertEqual(self.do("click", {"x": 10, "y": 10, "w": 1280, "h": 720}, via="outbox", k=k)["code"], "action-unavailable")
        r = self.do("key", {"combo": "esc"}, k=k)
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("never Escape there", r["result"])
        self.assertEqual(len(k.posts), n)
        W.set_setup_mode(["off"])
        self.assertEqual(self.do("type", {"text": "Ada"})["code"], "action-unavailable", "off: the normal rules are back")

    def test_type_secret_on_any_screen_keeps_its_frame_gate(self):
        W.store_secret("mac", "synthetic-mac-password")
        screen, grids = bytes(range(100, 244)), W.screen_grid
        W.screen_grid = lambda kvmd, width=1280: screen
        try:
            now = int(time.time() * 1000)
            k = FakeKvmd()
            r = self.do("type_secret", {"name": "mac", "prompt": "Setup Assistant's account password", "seen": W.frame_id(screen, now - 1000)}, k=k)
            self.assertTrue(r["ok"], r)
            self.assertEqual(self.do("type_secret", {"name": "mac", "prompt": "x", "seen": W.frame_id(screen, now - 1000)}, via="outbox")["code"], "action-unavailable")
            self.assertEqual(self.do("type_secret", {"name": "mac", "prompt": "x", "seen": "f1.1.x.y"})["code"], "input-invalid")
        finally:
            W.screen_grid = grids

    def test_no_unlock_power_or_lesson_typing_and_alerts_say_setting_up(self):
        for op in ("unlock", "want_desktop", "power_cycle", "power_on"):
            r = self.do(op)
            self.assertEqual(r["code"], "action-unavailable", op)
            self.assertIn("setup mode is on for laptop", r["result"])
        self.assertTrue(W.boot_watch({"name": "mini"}, FakeKvmd(), self.logs.append)["setup"], "no boot watch: no typing at any lesson")
        W.save("status.json", {})
        plug = FakePlug(on=True, watts=14)
        W.arp_alive = lambda ips, macs: False
        statuses = [W.once({"name": "mini", "mac_ips": []}, FakeKvmd(online=True, clocks=("9:41",)), plug, self.logs.append, now=t * 60000) for t in range(0, 8)]
        self.assertEqual(statuses[-1]["state"], "hung")
        self.assertEqual(plug.calls, [], "a frozen picture in setup mode is never power-cycled")
        self.assertEqual(statuses[-1]["setup"]["mac"], "laptop")
        self.assertFalse(statuses[-1]["can"]["plug"] or statuses[-1]["can"]["unlock"])
        sent = []

        class Resp:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False
        cfg = {"name": "mini", "notify": {"kind": "webhook", "url": "https://example.invalid/hook"}}
        W.perform_notify(cfg, {"kind": "notify", "why": "at the FileVault screen for 10+ min. Look: housesitter status <mac>"}, {"state": "hung"}, {"video": True}, opener=lambda req, timeout=10: (sent.append(req), Resp())[1])
        self.assertIn("mini's KVM is setting up laptop", sent[0].data.decode("utf-8"))
        self.assertIn("housesitter status mini", sent[0].data.decode("utf-8"), "commands name the sitter, not the setup label")


class TheAppRingsToo(unittest.TestCase):
    APP = W.APP_PUSH + "sealed"

    def rung(self, act, cfg=None, status=200):
        sent = []

        def opener(req, timeout):
            if req.full_url != self.APP and status != 200:
                raise OSError("no route")
            sent.append((req.full_url, req.data, req.get_header("Topic")))
            if req.full_url == self.APP:
                self.assertEqual(req.get_header("User-agent"), "housesitter")
            return Answer()

        class Answer(io.BytesIO):
            pass
        Answer.status = status
        phones = [self.APP, "https://web.push.apple.com/abc"]
        with patch.object(W, "load", lambda name, default: phones if name == "push.json" else default), patch.object(W, "setup_mode", lambda: None):
            try:
                W.perform_notify(dict({"name": "mini", "notify": {"kind": "webhook", "url": "https://example.invalid/hook"}}, **(cfg or {})), dict({"kind": "notify", "why": "frozen"}, **act), {"state": "hung"}, {}, opener=opener)
            except OSError:
                pass
        return [s for s in sent if s[0] != "https://example.invalid/hook"]

    def test_when_a_mac_needs_you_and_only_then(self):
        self.assertEqual(self.rung({}), [(self.APP, b"", "mac")], "no words, and only to the app")
        self.assertEqual(self.rung({"watch": "quiet"}), [(self.APP, b"", "mac")])
        self.assertEqual(self.rung({"recovered": True}) + self.rung({"watch": "back"}), [], "good news waits")
        self.assertEqual(self.rung({}, {"notify": {"kind": "webhook", "url": "https://example.invalid/hook", "test": True}}), [], "a test of the message")
        self.assertEqual(self.rung({}, status=500), [], "it is tried again, and would ring each time")

    def test_it_says_it_is_there_without_waking_the_phone(self):
        sent = []
        with patch.object(W, "load", lambda name, default: ["https://web.push.apple.com/abc", self.APP]):
            W.ring_app(opener=lambda req, timeout: sent.append(req.full_url) or io.BytesIO(), to="here/")
            W.ring_app(opener=lambda req, timeout: 1 / 0, to="here/")  # no internet costs the sitter nothing
        self.assertEqual(sent, [W.APP_PUSH + "here/sealed"])

    def test_the_house_checks_in_each_minute_even_when_looks_are_far_apart(self):
        now, sent = [0], []

        def sleep(seconds):
            now[0] += seconds
            if now[0] > 300:
                raise StopIteration

        def post(to):
            self.assertEqual(to, "here/")
            sent.append(now[0])
            now[0] += 7  # a slow post doesn't shift each subsequent deadline

        def thread(target, daemon):
            self.assertIs(target, W.check_in_house)
            return types.SimpleNamespace(start=target)

        cfg = {"name": "studio", "interval_sec": 600, "boot_watch": False}
        with patch.multiple(W, load=lambda *_: cfg, load_secret=lambda *_: None, has_secret=lambda *_: False,
                            record_boot_start=lambda: None, make_logger=lambda: lambda *_: None, make_power=lambda _: None,
                            ring_app=post, time=types.SimpleNamespace(monotonic=lambda: now[0], sleep=sleep),
                            threading=types.SimpleNamespace(Thread=thread)):
            with self.assertRaises(StopIteration):
                W.main(["run"])
        self.assertEqual(sent, [0, 60, 120, 180, 240, 300])


class FrameGridWithoutFilters(unittest.TestCase):
    """The Comet's ffmpeg has no filters at all, not even scale (22:33Z, 2026-11-19): every frame id was null."""

    @staticmethod
    def jpeg(w, h):
        sof = bytes([0xFF, 0xC0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3]) + bytes(9)
        return b"\xff\xd8" + bytes([0xFF, 0xE0, 0, 4, 0, 0]) + sof + b"\xff\xd9"

    def test_cells_are_the_mean_of_every_pixel(self):
        w, h = 160, 90
        buf = bytes(0 if x < 80 else 255 for y in range(h) for x in range(w))
        cells = W.gray_cells(buf, w, h)
        self.assertEqual(len(cells), 144)
        self.assertEqual([cells[j * 16 + i] for j in (0, 8) for i in (0, 7, 8, 15)], [0, 0, 255, 255] * 2)
        odd = bytes((x * 3 + y) % 256 for y in range(37) for x in range(53))  # sizes that don't divide into cells
        self.assertEqual(len(W.gray_cells(odd, 53, 37)), 144)
        self.assertEqual(W.jpeg_size(self.jpeg(1280, 720)), (1280, 720))

    def test_no_ffmpeg_filter_is_ever_asked_for(self):
        calls = []

        class Done:
            def __init__(self, out):
                self.stdout = out
                self.returncode = 0

        def ffmpeg(argv, input=None, capture_output=True, timeout=20):
            calls.append(argv)
            if any(a in ("-vf", "-af", "-filter", "-filter:v", "-filter_complex", "-lavfi", "-pix_fmt") or a.startswith("-filter") for a in argv):
                return Done(b"")  # "No such filter" (a -pix_fmt conversion needs scale too): nothing comes out
            n = int(argv[argv.index("-lowres") + 1]) if "-lowres" in argv else 0
            luma = (-(-1280 >> n)) * (-(-720 >> n))
            return Done(bytes(120 for _ in range(luma)) + bytes(luma // 2))  # yuvj420p: luma, then chroma
        g = W.frame_grid(self.jpeg(1280, 720), run=ffmpeg)
        self.assertEqual(g, bytes([120]) * 144)
        self.assertEqual(calls[0][calls[0].index("-lowres") + 1], "3", "decoded at an eighth of the size, about 160 wide")
        # A decoder without -lowres: the same cells from the JPEG's own size.
        calls.clear()
        no_lowres = lambda argv, **k: Done(b"" if "-lowres" in argv else bytes(120 for _ in range(1280 * 720)) + bytes(1280 * 720))
        self.assertEqual(W.frame_grid(self.jpeg(1280, 720), run=lambda argv, **k: (calls.append(argv), no_lowres(argv))[1]), bytes([120]) * 144)
        for argv in calls:
            self.assertFalse([a for a in argv if a in ("-vf", "-af", "-lavfi", "-filter_complex", "-pix_fmt") or a.startswith("-filter")], argv)

    def test_where_ffmpeg_cannot_decode_a_jpeg_the_frame_it_decoded_itself_is_used_then_let_go(self):
        w, h = 64, 36
        W.LAST_FRAME = (bytes(200 for _ in range(w * h)) + bytes(w * h // 2), w, h)
        orig = W.frame_grid
        W.frame_grid = lambda jpg, run=None: None
        try:
            self.assertEqual(W.grid_of(b"\xff\xd8x"), bytes([200]) * 144)
        finally:
            W.frame_grid = orig
        self.assertIsNone(W.LAST_FRAME, "no full-size frame stays in memory")

    def test_an_independent_jpeg_capture_cannot_reuse_the_failed_encoders_raw_frame(self):
        old = (bytes([16]) * (320 * 180 * 3 // 2), 320, 180)
        replies = iter([subprocess.CompletedProcess([], 1, b""), subprocess.CompletedProcess([], 0, self.jpeg(320, 180))])
        with patch.object(W, "LAST_FRAME", old), patch.object(W, "frame_raw", return_value=old), \
                patch.object(W, "frame_grid", return_value=None):
            jpg = W.frame_jpeg(object(), run=lambda *a, **k: next(replies), width=320)
            self.assertIsNone(W.grid_of(jpg))


class StreamerStaysUp(unittest.TestCase):
    """kvmd's streamer stays up between looks (the Comet's encoder ran out of CMA when it restarted for each picture,
    2026-11-19), and type_secret's check picture is retried before it refuses."""

    def setUp(self):
        self.etc = scratch()
        W.HOME = scratch()

    def test_set_in_override_d_read_back_and_kvmd_restarted_once(self):
        os.makedirs(os.path.join(self.etc, "override.d"))
        ran = []
        run = lambda argv, **k: (ran.append(argv), types.SimpleNamespace(returncode=0))[1]
        self.assertFalse(W.streamer_forever_set(self.etc))
        self.assertIn("set and read back; kvmd restarted", W.streamer_forever(run=run, etc=self.etc))
        with open(os.path.join(self.etc, "override.d", W.STREAMER_FILE)) as f:
            self.assertEqual(f.read(), "kvmd:\n    streamer:\n        forever: true\n")
        self.assertTrue(W.streamer_forever_set(self.etc))
        self.assertEqual(W.streamer_forever(run=run, etc=self.etc), "stays up (forever: true, read back)")
        self.assertEqual(len(ran), 1, "kvmd restarts only when the setting changed")
        self.assertIn("restart kvmd", ran[0][-1])

    def test_a_restart_that_did_not_happen_is_said_and_owed(self):
        os.makedirs(os.path.join(self.etc, "override.d"))
        self.assertIn("NOT applied yet", W.streamer_forever(run=lambda argv, **k: types.SimpleNamespace(returncode=1), etc=self.etc))

        def timeout(argv, **k):
            raise subprocess.TimeoutExpired(argv, 120)
        self.assertIn("NOT applied yet", W.streamer_forever(run=timeout, etc=self.etc), "set already, but the restart is still owed")
        self.assertIn("kvmd restarted", W.streamer_forever(run=lambda argv, **k: types.SimpleNamespace(returncode=0), etc=self.etc))
        self.assertEqual(W.streamer_forever(run=lambda argv, **k: types.SimpleNamespace(returncode=1), etc=self.etc), "stays up (forever: true, read back)")

    def test_override_yaml_appended_unless_it_has_its_own_kvmd_section(self):
        ov = os.path.join(self.etc, "override.yaml")
        with open(ov, "w") as f:
            f.write("vnc:\n    keymap: /usr/share/kvmd/keymaps/en-us")
        self.assertIn("set and read back", W.streamer_forever(run=lambda *a, **k: types.SimpleNamespace(returncode=0), etc=self.etc))
        with open(ov) as f:
            self.assertTrue(f.read().startswith("vnc:\n    keymap: /usr/share/kvmd/keymaps/en-us\nkvmd:\n"))
        other = scratch()
        with open(os.path.join(other, "override.yaml"), "w") as f:
            f.write("kvmd:\n    hid:\n        type: otg\n")
        self.assertIn("NOT set", W.streamer_forever(run=lambda *a, **k: None, etc=other))
        self.assertFalse(W.streamer_forever_set(other))

    def test_the_check_picture_is_tried_three_times_before_it_refuses(self):
        W.HOME = scratch()
        key, grids = W.device_key, W.screen_grid
        W.device_key = lambda paths=None: (b"t" * 32, "given")
        W.store_secret("setup-password", "synthetic-value")
        screen, tries = bytes((i * 37) % 256 for i in range(144)), []

        def flaky(kvmd, width=1280):
            tries.append(1)
            if len(tries) < 3:
                raise RuntimeError("no picture: kvmd gave no JPEG and the KVM couldn't decode a frame itself")
            return screen
        now = 10 ** 12
        ask = lambda: W.handle({"op": "type_secret", "args": {"name": "setup-password", "prompt": "sudo", "seen": W.frame_id(screen, now - 1000)}}, {"name": "mini"}, FakeKvmd(), None, lambda m: None, now, W.load("state.json", {"ledger": []}))
        try:
            W.screen_grid = flaky
            self.assertTrue(ask()["ok"], "the third picture worked")
            self.assertEqual(len(tries), 3)
            W.screen_grid = lambda kvmd, width=1280: (tries.append(1), None)[1]
            tries.clear()
            r = ask()
        finally:
            W.device_key, W.screen_grid = key, grids
        self.assertEqual(len(tries), 3)
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("the check picture failed 3 times", r["result"])
        self.assertNotIn("the screen changed since", r["result"])


class TheKvmCantSeeTheScreen(unittest.TestCase):
    """kvmd's "NO LIVE VIDEO" placeholder got a valid frame id on the real KVM (22:55Z, 2026-11-19), so a frame taken of
    the placeholder could pass type_secret's seen gate while the real screen was unseen."""
    SCREEN = bytes(40 if (i % 16) in range(3, 13) and (i // 16) in range(2, 7) else 200 for i in range(144))
    # The placeholder: near-black, with a little white text in the middle.
    PLACEHOLDER = bytes(30 if i in (71, 72, 87, 88) else 12 for i in range(144))

    def setUp(self):
        W.HOME = scratch()
        self.key, self.grids = W.device_key, W.screen_grid
        W.device_key = lambda paths=None: (b"t" * 32, "given")
        W.store_secret("setup-password", "synthetic-value")
        self.fresh = self.SCREEN
        W.screen_grid = lambda kvmd, width=1280: self.fresh

    def tearDown(self):
        W.device_key, W.screen_grid = self.key, self.grids

    def ask(self, seen, kvmd=None):
        k = kvmd or FakeKvmd()
        r = W.handle({"op": "type_secret", "args": {"name": "setup-password", "prompt": "sudo", "seen": seen}}, {"name": "mini"}, k, None, lambda m: None, 10 ** 12, W.load("state.json", {"ledger": []}))
        return r, [p for p in k.posts if p[0].startswith("/hid/print")]

    def test_a_placeholder_like_grid_is_flat_and_a_real_screen_is_not(self):
        self.assertTrue(W.grid_flat(self.PLACEHOLDER))
        self.assertTrue(W.grid_flat([8] * 144), "the all-A frame id seen on the KVM")
        self.assertFalse(W.grid_flat(self.SCREEN))
        _, cells, _ = W.parse_frame_id(W.frame_id(self.PLACEHOLDER, 10 ** 12))
        self.assertTrue(W.grid_flat(cells), "still flat after the id's 4-bit rounding")

    @staticmethod
    def dark_lines(left=6, top=10, lines=3, background=16):
        # Thin strokes in the 160x90 luma plane returned by the JPEG decoder.
        y = bytearray([background]) * (160 * 90)
        for row in range(top, top + lines * 10, 10):
            for x in range(left, left + 46, 2):
                y[row * 160 + x] = 184
        return bytes(y)

    def test_dim_prompt_motion_is_refused_even_with_identical_bright_marks_and_cell_averages(self):
        def picture(row):
            y = bytearray(self.dark_lines())
            y[row * 160 + 72:row * 160 + 88] = bytes([56]) * 16
            return y

        before, after = picture(43), picture(46)
        self.assertEqual(W.gray_cells(before, 160, 90), W.gray_cells(after, 160, 90))
        self.fresh = W.picture_grid(before, 160, 90)
        seen = W.frame_id(self.fresh, 10 ** 12 - 1000)
        self.assertTrue(self.ask(seen)[0]["ok"])
        self.fresh = W.picture_grid(after, 160, 90)
        reply, typed = self.ask(seen)
        self.assertEqual(typed, [])
        self.assertIn("changed", reply["result"])

    def test_dark_detail_survives_a_960_by_540_jpeg(self):
        source = self.dark_lines()

        def decoder(cmd, **kwargs):
            step = 1 << (int(cmd[cmd.index("-lowres") + 1]) if "-lowres" in cmd else 0)
            plane = bytes(source[(y // 6) * 160 + x // 6] for y in range(0, 540, step) for x in range(0, 960, step))
            return subprocess.CompletedProcess(cmd, 0, plane)

        self.fresh = W.frame_grid(FrameGridWithoutFilters.jpeg(960, 540), run=decoder)
        seen = W.frame_id(self.fresh, 10 ** 12 - 1000)
        self.assertTrue(self.ask(seen)[0]["ok"])
        self.fresh = W.picture_grid(self.dark_lines(top=11), 160, 90)
        self.assertEqual(self.ask(seen)[1], [])

    def test_raw_fallback_checks_fine_detail_and_forgets_the_frame(self):
        def raw(y):
            W.LAST_FRAME = (y + bytes(160 * 90 // 2), 160, 90)
            with patch.object(W, "frame_grid", return_value=None):
                result = W.grid_of(b"\xff\xd8synthetic")
            self.assertIsNone(W.LAST_FRAME)
            return result

        self.fresh = raw(self.dark_lines())
        seen = W.frame_id(self.fresh, 10 ** 12 - 1000)
        self.assertTrue(self.ask(seen)[0]["ok"])
        for y in (self.dark_lines(top=11), self.dark_lines(left=56, top=34), bytes([16]) * (160 * 90)):
            self.fresh = raw(y)
            self.assertEqual(self.ask(seen)[1], [])

    def test_live_dark_lines_must_be_identical_in_both_captures_even_with_a_region(self):
        now = 10 ** 12
        jpg = FrameGridWithoutFilters.jpeg(1280, 720)
        picture = self.dark_lines()
        moved = self.dark_lines(top=11)
        self.assertTrue(W.grid_flat(W.gray_cells(picture, 160, 90)))
        self.assertEqual(W.gray_cells(picture, 160, 90), W.gray_cells(moved, 160, 90))

        def decode(y):
            return W.frame_grid(jpg, run=lambda *a, **k: subprocess.CompletedProcess([], 0, y))

        k = FakeKvmd()
        k.get = lambda *a, **kw: jpg
        with patch.object(W, "frame_grid", return_value=decode(picture)):
            shot = W.handle({"op": "screenshot"}, {"name": "mini"}, k, None, lambda m: None, now - 1000, {})
        seen = shot["result"]["frame"]
        self.fresh = decode(picture)
        r, typed = self.ask(seen)
        self.assertTrue(r["ok"], r)
        self.assertEqual(len(typed), 1)
        band = bytearray([16]) * (160 * 90)
        for row in (49, 50):
            band[row * 160:(row + 1) * 160:2] = bytes([184]) * 80
        for bad in (self.dark_lines(left=56, top=34), self.dark_lines(background=0), bytes(band),
                    bytes([16]) * (160 * 90), bytes(15 + i % 3 for i in range(160 * 90)), moved):
            self.fresh = decode(bad)
            self.assertEqual(self.ask(seen)[1], [])
            if bad != moved:
                self.assertEqual(self.ask(W.frame_id(self.fresh, now - 1000))[1], [], "matching a blank screen or caption is not enough")
            self.fresh = decode(picture)
            self.assertEqual(self.ask(W.frame_id(decode(bad), now - 1000))[1], [])
        fields = seen.split(".")
        fields[2] = fields[2][:-2] + ("A" if fields[2][-2] != "A" else "B") + fields[2][-1]
        self.assertEqual(self.ask(".".join(fields))[0]["code"], "input-invalid")
        for invalid in (W.frame_id(self.fresh, now - 31000), W.frame_id(self.fresh, now - 1000, "offline"),
                        seen.replace(".live.", ".offline."), W.frame_id(W.gray_cells(picture, 160, 90), now - 1000)):
            self.assertEqual(self.ask(invalid)[1], [])
        self.assertEqual(self.ask(seen, FakeKvmd(online=False))[1], [])
        self.fresh = decode(moved)
        k.posts.clear()
        args = {"name": "setup-password", "prompt": "sudo", "seen": seen, "region": TypeSecretRegion.REGION}
        self.assertFalse(W.handle({"op": "type_secret", "args": args}, {}, k, None, lambda m: None, now, {})["ok"])
        self.assertEqual(k.posts, [])

    def test_rounding_cannot_turn_flat_averages_into_evidence(self):
        now = 10 ** 12
        boundary = bytes([15, 16] * 72)
        self.assertTrue(W.grid_flat(boundary))
        self.fresh = bytes([10, 26] * 72)
        self.assertEqual(self.ask(W.frame_id(boundary, now - 1000))[1], [])

    def test_a_frame_can_expire_while_the_sitter_is_getting_the_check_picture(self):
        now = 10 ** 12
        with patch.object(W.time, "monotonic", side_effect=[1, 5]):
            self.assertEqual(self.ask(W.frame_id(self.SCREEN, now - 29000))[1], [])

    def test_refused_when_the_judged_picture_or_the_check_picture_is_not_live_video(self):
        now = 10 ** 12
        for seen in (W.frame_id(self.SCREEN, now - 1000, "offline"), W.frame_id(self.PLACEHOLDER, now - 1000)):
            r, typed = self.ask(seen)
            self.assertEqual(r["code"], "action-unavailable", seen)
            self.assertIn("the KVM can't see the screen", r["result"])
            self.assertEqual(typed, [])
        self.fresh = self.PLACEHOLDER
        r, typed = self.ask(W.frame_id(self.SCREEN, now - 1000))
        self.assertIn("the KVM can't see the screen", r["result"])
        self.assertEqual(typed, [])

        class NoSignal(FakeKvmd):
            def json(self, path):
                return {"streamer": {"source": {"online": False}}} if path == "/streamer" else super().json(path)
        self.fresh = self.SCREEN
        r, typed = self.ask(W.frame_id(self.SCREEN, now - 1000), NoSignal())
        self.assertIn("the KVM can't see the screen", r["result"], "kvmd says no live video: the picture is its placeholder")
        self.assertEqual(typed, [])
        r, typed = self.ask(W.frame_id(self.SCREEN, now - 1000))
        self.assertTrue(r["ok"], r)

    def test_a_screenshot_without_live_video_gets_an_offline_id(self):
        class NoSignal(FakeKvmd):
            def get(self, path, timeout=15):
                return b"\xff\xd8placeholder\xff\xd9"

            def json(self, path):
                return {"streamer": {"source": {"online": False}}} if path == "/streamer" else super().json(path)
        orig = W.frame_grid
        W.frame_grid = lambda jpg, run=None: self.SCREEN
        try:
            r = W.handle({"op": "screenshot", "args": {}}, {"name": "mini"}, NoSignal(), None, lambda m: None, 10 ** 12, {})
        finally:
            W.frame_grid = orig
        self.assertEqual(W.parse_frame_id(r["result"]["frame"])[2], "offline")


class SnapshotsNeverRestartTheStreamer(unittest.TestCase):
    """Every snapshot the sitter takes asks kvmd the same thing and never changes the streamer: a change restarts it, and
    each start takes video-encoder memory from CMA, which ran out on the Comet (41 starts in 5 minutes, 2026-11-19)."""

    def test_every_snapshot_request_uses_identical_streamer_params(self):
        W.HOME = scratch()
        key = W.device_key
        W.device_key = lambda paths=None: (b"t" * 32, "given")

        class K(FakeKvmd):
            def get(self, path, timeout=15):
                self.calls.append(path)
                return b"\xff\xd8snapshot\xff\xd9"
        k = K()
        try:
            for width in (320, 640, 1280, 1920):
                W.handle({"op": "screenshot", "args": {"width": width}}, {"name": "mini"}, k, None, lambda m: None, 10 ** 12, {})
            W.screen_grid(k)
            W.screen_grid(k, width=640)
            W.snapshot_jpeg(k)
        finally:
            W.device_key = key
        snaps = [c for c in k.calls if c.startswith("/streamer/snapshot")]
        self.assertEqual(len(snaps), 7)
        self.assertEqual(set(snaps), {"/streamer/snapshot?allow_offline=1"})
        self.assertFalse([p for p, _ in k.posts if "set_params" in p], k.posts)

    def test_resizing_is_ours_without_any_ffmpeg_filter(self):
        sof = lambda w, h: b"\xff\xd8" + bytes([0xFF, 0xC0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3]) + bytes(9) + b"\xff\xd9"
        calls = []
        run = lambda argv, **k: (calls.append(argv), types.SimpleNamespace(returncode=0, stdout=b"\xff\xd8small\xff\xd9"))[1]
        self.assertEqual(W.shrink_jpeg(sof(2560, 1440), 1280, run=run), b"\xff\xd8small\xff\xd9")
        self.assertEqual(calls[0][calls[0].index("-lowres") + 1], "1")
        W.shrink_jpeg(sof(2560, 1440), 320, run=run)
        self.assertEqual(calls[1][calls[1].index("-lowres") + 1], "3")
        for argv in calls:
            self.assertFalse([a for a in argv if a in ("-vf", "-lavfi", "-filter_complex", "-pix_fmt", "-s") or a.startswith("-filter")], argv)
        self.assertEqual(W.shrink_jpeg(sof(1280, 720), 1280, run=run), sof(1280, 720), "already fits: as it is")
        self.assertEqual(len(calls), 2)
        broken = lambda argv, **k: types.SimpleNamespace(returncode=1, stdout=b"")
        self.assertEqual(W.shrink_jpeg(sof(2560, 1440), 640, run=broken), sof(2560, 1440), "a failed shrink keeps the picture")

    def test_streamer_restarts_are_counted_at_each_look(self):
        st = {}
        self.assertIsNone(W.note_streamer(st, 0, None), "no /proc: it can't tell")
        self.assertEqual(W.note_streamer(st, 0, [100]), 0)
        self.assertEqual(W.note_streamer(st, 60000, [100]), 0)
        self.assertEqual(W.note_streamer(st, 120000, [205]), 1)
        self.assertEqual(W.note_streamer(st, 180000, []), 1, "stopped is not a start")
        self.assertEqual(W.note_streamer(st, 240000, [311]), 2)
        self.assertEqual(W.note_streamer(st, 120000 + 3600000, [311]), 1, "an hour later the first has aged out")
        proc = scratch()
        for pid, comm in ((7, "ustreamer"), (8, "kvmd"), (9, "ustreamer")):
            os.makedirs(os.path.join(proc, str(pid)))
            with open(os.path.join(proc, str(pid), "comm"), "w") as f:
                f.write(comm + "\n")
        self.assertEqual(W.ustreamer_pids(proc), [7, 9])


class TypeSecretRegion(unittest.TestCase):
    """At the macOS lock-screen dialog, an animated wallpaper changed 5-18 of the 144 cells between screenshot and type
    (2026-11-19), so type_secret refused five times. A region around the prompt compares only that."""
    # 1280x720 screenshot; the dialog in the middle, about 400x250 pixels.
    REGION = {"left": 440, "top": 235, "right": 840, "bottom": 485, "width": 1280, "height": 720}

    def setUp(self):
        W.HOME = scratch()
        self.key, self.grids = W.device_key, W.screen_grid
        W.device_key = lambda paths=None: (b"t" * 32, "given")
        W.store_secret("setup-password", "synthetic-value")
        self.seen = bytes((i * 37) % 200 + 20 for i in range(144))
        self.fresh = self.seen
        W.screen_grid = lambda kvmd, width=1280: self.fresh

    def tearDown(self):
        W.device_key, W.screen_grid = self.key, self.grids

    def ask(self, region=None):
        k = FakeKvmd()
        args = {"name": "setup-password", "prompt": "the lock screen's password dialog", "seen": W.frame_id(self.seen, 10 ** 12 - 1000)}
        if region is not None:
            args["region"] = region
        r = W.handle({"op": "type_secret", "args": args}, {"name": "mini"}, k, None, lambda m: None, 10 ** 12, W.load("state.json", {"ledger": []}))
        return r, [p for p in k.posts if p[0].startswith("/hid/print")]

    def wallpaper_moves(self, cells):
        self.fresh = bytes((b + 90) % 256 if i in cells else b for i, b in enumerate(self.seen))

    def test_the_region_covers_the_prompt_and_is_never_one_cell(self):
        cells = W.region_cells(self.REGION)
        self.assertGreaterEqual(len(cells), W.FRAME_REGION_MIN_CELLS)
        self.assertTrue(all(W.central_cell(i) for i in cells))
        for bad in ({"left": 640, "top": 360, "right": 660, "bottom": 380, "width": 1280, "height": 720},  # one cell at most
                    {"left": 900, "top": 100, "right": 800, "bottom": 400, "width": 1280, "height": 720},  # inside out
                    {"left": 0, "top": 0, "right": 2000, "bottom": 400, "width": 1280, "height": 720},     # off the picture
                    {"left": 0, "top": 0, "right": 100}, "box"):
            r, typed = self.ask(bad)
            self.assertEqual(r["code"], "input-invalid", bad)
            self.assertEqual(typed, [])

    def test_an_animated_wallpaper_outside_the_region_does_not_stop_it(self):
        edges = [i for i in range(144) if not W.central_cell(i)][:18]
        self.wallpaper_moves(edges)
        r, typed = self.ask()
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("at the screen's edges, outside its central 60%", r["result"])
        self.assertIn("pass region", r["result"])
        r, typed = self.ask(self.REGION)
        self.assertTrue(r["ok"], r)
        self.assertEqual(len(typed), 1)

    def test_a_change_inside_the_region_still_refuses(self):
        inside = W.region_cells(self.REGION)
        self.wallpaper_moves(inside[:1])
        r, typed = self.ask(self.REGION)
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("parts of the region you gave changed", r["result"])
        self.assertEqual(typed, [])
        # A change in the middle of the screen, without a region: no hint about the edges.
        self.wallpaper_moves([i for i in range(144) if W.central_cell(i)][:6])
        r, _ = self.ask()
        self.assertNotIn("edges", r["result"])


class FakeCrontab:
    """In-memory BusyBox/Vixie crontab runner for testing cron_heal_* without touching the host's crontab."""

    def __init__(self, initial=None, missing_err="crontab: can't open 'root': No such file or directory\n", fail_write=False, fail_read=None, drop_on_readback=False):
        self.text = initial  # None means no crontab exists yet
        self.missing_err = missing_err
        self.fail_write = fail_write
        self.fail_read = fail_read
        self.drop_on_readback = drop_on_readback
        self.calls = []

    def __call__(self, argv, input=None, capture_output=True, text=True, timeout=15):
        self.calls.append((list(argv), input))
        if argv == ["crontab", "-l"]:
            if self.fail_read:
                return types.SimpleNamespace(returncode=1, stdout="", stderr=self.fail_read)
            if self.text is None:
                return types.SimpleNamespace(returncode=1, stdout="", stderr=self.missing_err)
            return types.SimpleNamespace(returncode=0, stdout=self.text, stderr="")
        if argv == ["crontab", "-"]:
            if self.fail_write:
                return types.SimpleNamespace(returncode=1, stdout="", stderr="crontab: read-only filesystem\n")
            self.text = "" if self.drop_on_readback else (input or "")
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        if argv == ["crontab", "-r"]:
            self.text = None
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        raise AssertionError(argv)


class BootStartAndCronHeal(unittest.TestCase):
    """BusyBox cron self-heal beside S99housesitter and honest boot-start reporting (#47)."""

    def setUp(self):
        self.dir = scratch()
        W.HOME = self.dir
        self._run_file = W.BOOT_RUN_FILE
        W.BOOT_RUN_FILE = os.path.join(self.dir, "run-boot.json")

    def tearDown(self):
        W.BOOT_RUN_FILE = self._run_file

    def test_cron_heal_install_from_empty_crontab_and_idempotency(self):
        for err in ("crontab: can't open 'root': No such file or directory\n", "no crontab for root\n"):
            ct = FakeCrontab(initial=None, missing_err=err)
            self.assertFalse(W.cron_heal_installed(run=ct))
            r1 = W.cron_heal_install(run=ct)
            self.assertTrue(r1["installed"] and r1["available"] and r1["changed"], r1)
            self.assertEqual(ct.text, W.CRON_LINE + "\n")
            self.assertTrue(W.cron_heal_installed(run=ct))
            writes_before = sum(1 for argv, _ in ct.calls if argv == ["crontab", "-"])
            r2 = W.cron_heal_install(run=ct)
            self.assertTrue(r2["installed"] and not r2["changed"], r2)
            self.assertEqual(sum(1 for argv, _ in ct.calls if argv == ["crontab", "-"]), writes_before, "idempotent: no unnecessary rewrite")

    def test_cron_heal_preserves_unrelated_lines_replaces_old_managed_and_removes_cleanly(self):
        other = [
            "# keep this comment",
            "* * * * * /userdata/ouro/bin/boot-start.sh",
            "7 * * * * /userdata/ouro/bin/publish-agent-status.py",
        ]
        old_managed = [
            "* * * * * /etc/init.d/S99housesitter start # housesitter-boot-heal",
            "* * * * * /etc/init.d/S99housesitter start # housesitter-boot-heal",
        ]
        ct = FakeCrontab(initial="\n".join(other + old_managed) + "\n")
        r = W.cron_heal_install(run=ct)
        self.assertTrue(r["installed"] and r["changed"], r)
        lines = ct.text.splitlines()
        self.assertEqual(lines, other + [W.CRON_LINE])

        # Removing removes ONLY housesitter's line, leaving all unrelated entries intact.
        rem = W.cron_heal_remove(run=ct)
        self.assertTrue(rem["removed"] and rem["changed"], rem)
        self.assertEqual(ct.text.splitlines(), other)
        self.assertFalse(W.cron_heal_installed(run=ct))
        rem2 = W.cron_heal_remove(run=ct)
        self.assertTrue(rem2["removed"] and not rem2["changed"])

        # Removing when our line was the only entry clears the crontab cleanly.
        only = FakeCrontab(initial=W.CRON_LINE + "\n")
        rem3 = W.cron_heal_remove(run=only)
        self.assertTrue(rem3["removed"] and rem3["changed"])
        self.assertIsNone(only.text)

    def test_cron_heal_handles_missing_binary_read_errors_and_readback_failures(self):
        def missing(argv, **k):
            raise FileNotFoundError(2, "No such file or directory", argv[0])
        r = W.cron_heal_install(run=missing)
        self.assertFalse(r["installed"])
        self.assertFalse(r["available"])
        self.assertFalse(W.cron_heal_installed(run=missing))

        # Unexpected crontab -l error never overwrites an unreadable crontab.
        unreadable = FakeCrontab(initial="* * * * * /keep/me\n", fail_read="crontab: permission denied\n")
        r2 = W.cron_heal_install(run=unreadable)
        self.assertFalse(r2["installed"])
        self.assertTrue(r2["available"])
        self.assertEqual(unreadable.text, "* * * * * /keep/me\n")
        self.assertIsNone(W.cron_heal_installed(run=unreadable))

        # Write failure and failed readback are reported honestly.
        self.assertFalse(W.cron_heal_install(run=FakeCrontab(fail_write=True))["installed"])
        rb = W.cron_heal_install(run=FakeCrontab(drop_on_readback=True))
        self.assertFalse(rb["installed"])
        self.assertIn("did not read back", rb["detail"])

    def test_record_boot_start_persists_across_restarts_and_resets_after_reboot(self):
        ct = FakeCrontab(initial=W.CRON_LINE + "\n")
        # First start after boot-1 via cron at uptime 72.4 s.
        rec = W.record_boot_start(now=1000, boot_id="boot-1", uptime_s=72.4, env={"HOUSESITTER_START_SOURCE": "cron"})
        self.assertEqual(rec, {"boot_id": "boot-1", "uptime_sec": 72.4, "at": 1000, "via": "cron"})
        self.assertTrue(os.path.exists(W.BOOT_RUN_FILE))

        # Later restart (adopt on day 3) within the same boot preserves the first start.
        rec2 = W.record_boot_start(now=900000, boot_id="boot-1", uptime_s=259200.0, env={"HOUSESITTER_START_SOURCE": "adopt"})
        self.assertEqual(rec2, rec)
        st = W.boot_status(boot_id="boot-1", uptime_s=259260.0, init="busybox", run=ct)
        self.assertEqual(st, {"init": "busybox", "uptime_sec": 259260.0, "started": True, "at_boot": True, "start_uptime_sec": 72.4, "at": 1000, "via": "cron", "cron_heal": True})

        # Simulated reboot: /run tmpfs cleared and new boot_id.
        os.remove(W.BOOT_RUN_FILE)
        early = W.boot_status(boot_id="boot-2", uptime_s=30.0, init="busybox", run=ct)
        self.assertEqual(early["started"], False)
        self.assertIsNone(early["at_boot"])

        late = W.boot_status(boot_id="boot-2", uptime_s=480.0, init="busybox", run=FakeCrontab(initial=None))
        self.assertEqual(late["started"], False)
        self.assertEqual(late["at_boot"], False)
        self.assertEqual(late["cron_heal"], False)

        # Manual start 8 minutes after boot-2 records at_boot=False.
        W.record_boot_start(now=2000, boot_id="boot-2", uptime_s=480.0, env={})
        after_manual = W.boot_status(boot_id="boot-2", uptime_s=500.0, init="busybox", run=ct)
        self.assertEqual(after_manual["started"], True)
        self.assertEqual(after_manual["at_boot"], False)
        self.assertIsNone(after_manual["via"])

        # Adopt start on a fresh boot is never reported as at_boot=True even at low uptime.
        os.remove(W.BOOT_RUN_FILE)
        W.record_boot_start(now=3000, boot_id="boot-3", uptime_s=45.0, env={"HOUSESITTER_START_SOURCE": "adopt"})
        self.assertEqual(W.boot_status(boot_id="boot-3", uptime_s=50.0, init="busybox", run=ct)["at_boot"], False)

        # Systemd detection via INVOCATION_ID and fallback to HOME/boot-start.json when /run is unwritable.
        unwritable = os.path.join(self.dir, "missing-dir", "run-boot.json")
        W.record_boot_start(now=4000, boot_id="boot-4", uptime_s=15.0, env={"INVOCATION_ID": "abc"}, run_file=unwritable)
        sys_st = W.boot_status(boot_id="boot-4", uptime_s=60.0, init="systemd", run_file=unwritable)
        self.assertEqual(sys_st["via"], "systemd")
        self.assertTrue(sys_st["at_boot"])
        self.assertNotIn("cron_heal", sys_st)
        # Fallback file ignores a previous boot_id after reboot.
        self.assertEqual(W.boot_status(boot_id="boot-5", uptime_s=400.0, init="systemd", run_file=unwritable)["started"], False)

    def test_handle_status_refreshes_boot_status_live_over_stale_pre_reboot_status(self):
        # status.json on disk still says pre-reboot healthy/at_boot=True; live boot_status sees new boot with no start.
        W.save("status.json", {"at": 1000, "state": "healthy", "boot": {"started": True, "at_boot": True}})
        orig = W.boot_status
        W.boot_status = lambda **k: {"init": "busybox", "uptime_sec": 480.0, "started": False, "at_boot": False, "cron_heal": False}
        try:
            rep = W.handle({"op": "status"}, {"name": "mini"}, FakeKvmd(), None, lambda m: None, 500000, {})
        finally:
            W.boot_status = orig
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["result"]["boot"]["started"], False)
        self.assertEqual(rep["result"]["boot"]["at_boot"], False)
        self.assertEqual(rep["result"]["boot"]["cron_heal"], False)

    def test_s99housesitter_syntax_idempotent_concurrent_start_and_start_source(self):
        script = os.path.join(ROOT, "device", "S99housesitter")
        chk = subprocess.run(["sh", "-n", script], capture_output=True, text=True)
        self.assertEqual(chk.returncode, 0, chk.stderr)

        # Run S99housesitter against a fake setsid + fake sitter.py in scratch space.
        fake_bin = os.path.join(self.dir, "bin")
        os.makedirs(fake_bin)
        setsid = os.path.join(fake_bin, "setsid")
        with open(setsid, "w") as f:
            f.write('#!/bin/sh\nexec python3 -c "import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])" "$@"\n')
        os.chmod(setsid, 0o755)
        starts_log = os.path.join(self.dir, "starts.log")
        with open(os.path.join(self.dir, "sitter.py"), "w") as f:
            f.write(
                "import os, signal, sys, time\n"
                "signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))\n"
                "with open(%r, 'a') as h:\n"
                "    h.write(f'{os.getpid()}:{os.environ.get(\"HOUSESITTER_START_SOURCE\", \"\")}\\n')\n"
                "for _ in range(300):\n"
                "    time.sleep(0.1)\n"
                # A killed test run never reaches the `finally` below, and the loop outlived one for 2.5 hours: end it from here.
                "    try: os.kill(%d, 0)\n"
                "    except OSError: os.kill(os.getppid(), signal.SIGKILL); break\n" % (starts_log, os.getpid())
            )
        pidf = os.path.join(self.dir, "housesitter.pid")
        lock = os.path.join(self.dir, "housesitter.lock")
        env = dict(os.environ, PATH=fake_bin + ":" + os.environ.get("PATH", ""),
                   HOUSESITTER_DIR=self.dir, HOUSESITTER_PIDF=pidf, HOUSESITTER_LOCK=lock)
        try:
            self.assertEqual(subprocess.run(["sh", script, "status"], env=env, capture_output=True).returncode, 3)
            # Two concurrent cron starts must spawn only one supervisor / sitter process.
            cron_env = dict(env, HOUSESITTER_START_SOURCE="cron")
            p1 = subprocess.Popen(["sh", script, "start"], env=cron_env)
            p2 = subprocess.Popen(["sh", script, "start"], env=cron_env)
            self.assertEqual(p1.wait(timeout=10), 0)
            self.assertEqual(p2.wait(timeout=10), 0)
            self.assertEqual(subprocess.run(["sh", script, "status"], env=env, capture_output=True).returncode, 0)
            # Wait briefly for the spawned python3 sitter.py to write its start line.
            for _ in range(30):
                if os.path.exists(starts_log) and open(starts_log).read().strip():
                    break
                time.sleep(0.1)
            lines = open(starts_log).read().strip().splitlines()
            self.assertEqual(len(lines), 1, "concurrent start spawned more than one sitter: %r" % (lines,))
            self.assertTrue(lines[0].endswith(":cron"), lines)
            # GL.iNet's `S99gl-cloud stop` kills every process whose name is exactly "sh"; the loop's must not be.
            loop = subprocess.run(["ps", "-o", "args=", "-p", open(pidf).read().strip()], capture_output=True, text=True).stdout
            self.assertTrue(loop.startswith("/bin/sh -c "), loop)
            # Second idempotent start does not spawn another.
            self.assertEqual(subprocess.run(["sh", script, "start"], env=cron_env, capture_output=True).returncode, 0)
            time.sleep(0.2)
            self.assertEqual(len(open(starts_log).read().strip().splitlines()), 1)
            # Restart replaces the sitter cleanly under lock and forwards adopt start source.
            adopt_env = dict(env, HOUSESITTER_START_SOURCE="adopt")
            self.assertEqual(subprocess.run(["sh", script, "restart"], env=adopt_env, capture_output=True).returncode, 0)
            for _ in range(30):
                if len(open(starts_log).read().strip().splitlines()) >= 2:
                    break
                time.sleep(0.1)
            lines = open(starts_log).read().strip().splitlines()
            self.assertEqual(len(lines), 2, lines)
            self.assertTrue(lines[1].endswith(":adopt"), lines)
            # A sitter the PID file has lost, and its page, which ignores being asked to stop, go too: one of each is left.
            with open(os.path.join(self.dir, "page.py"), "w") as f:
                f.write("import signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nprint(1, flush=True)\ntime.sleep(60)\n")
            page = subprocess.Popen([sys.executable, os.path.join(self.dir, "page.py")], stdout=subprocess.PIPE)
            page.stdout.readline()
            open(pidf, "w").close()
            self.assertEqual(subprocess.run(["sh", script, "start"], env=env, capture_output=True).returncode, 0)
            for _ in range(2):
                self.assertEqual(subprocess.run(["sh", script, "restart"], env=env, capture_output=True).returncode, 0)
            self.assertEqual(page.wait(timeout=5), -9)
            for _ in range(50):
                left = subprocess.run(["pgrep", "-f", self.dir + "/sitter.py run"], capture_output=True, text=True).stdout.split()
                if left:
                    break
                time.sleep(0.1)
            self.assertEqual(len(left), 1, left)
            # Stop cleanly ends it.
            self.assertEqual(subprocess.run(["sh", script, "stop"], env=env, capture_output=True).returncode, 0)
            self.assertEqual(subprocess.run(["sh", script, "status"], env=env, capture_output=True).returncode, 3)
            self.assertFalse(os.path.exists(lock))
        finally:
            subprocess.run(["sh", script, "stop"], env=env, capture_output=True)

    def test_cron_heal_cli_subcommand_exit_codes(self):
        orig = (W.cron_heal_install, W.cron_heal_installed, W.cron_heal_remove)
        try:
            W.cron_heal_install = lambda: {"installed": True, "available": True, "changed": True, "detail": "ok"}
            self.assertEqual(W.main(["cron-heal", "install"]), 0)
            W.cron_heal_install = lambda: {"installed": False, "available": False, "changed": False, "detail": "no crontab"}
            self.assertEqual(W.main(["cron-heal", "install"]), 0)
            W.cron_heal_install = lambda: {"installed": False, "available": True, "changed": False, "detail": "write failed"}
            self.assertEqual(W.main(["cron-heal", "install"]), 1)
            W.cron_heal_installed = lambda: True
            self.assertEqual(W.main(["cron-heal", "check"]), 0)
            W.cron_heal_installed = lambda: False
            self.assertEqual(W.main(["cron-heal", "check"]), 1)
            W.cron_heal_remove = lambda: {"removed": True, "available": True, "changed": True, "detail": "removed"}
            self.assertEqual(W.main(["cron-heal", "remove"]), 0)
        finally:
            W.cron_heal_install, W.cron_heal_installed, W.cron_heal_remove = orig



class OutboxTokenTest(unittest.TestCase):
    def test_records_expiry_and_refusal(self):
        import io, urllib.error
        class R:
            status = 200
            headers = {"github-authentication-token-expiration": "2027-01-01 00:00:00 UTC", "ETag": "e"}
            def read(self): return b"{}"
            def __enter__(self): return self
            def __exit__(self, *a): return False
        g = W.Gists("t", opener=lambda req, timeout: R())
        g.get("g")
        self.assertEqual(g.seen, {"expires": "2027-01-01 00:00:00 UTC", "rejected": None})
        def refuse(req, timeout): raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, io.BytesIO(b""))
        g.opener = refuse
        with self.assertRaises(urllib.error.HTTPError):
            g.get("g")
        self.assertEqual(g.seen, {"expires": None, "rejected": 401})
