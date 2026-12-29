"""The fleet page (device/page.py): what it says about each Mac, who it answers, and what a Mac may tell it."""
from hermetic import tearDownModule, ROOT, TMP  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import base64
import http.client
import importlib.util
import hashlib
import io
import json
import os
import queue
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
sys.path.insert(0, os.path.join(ROOT, "device"))
import sitter  # noqa: E402

NOW = 1800000000000
ME = {"Tailscale-User-Login": "ada@example.com"}


class PageCase(unittest.TestCase):
    def setUp(self):
        page.HOME = os.path.join(TMP, self.id())
        os.makedirs(page.HOME)
        self.put("config.json", {"name": "mini", "about": {"name": "Mac mini", "kind": "work", "agent": "Copilot"}})
        self.see("healthy")

    def put(self, name, value):
        with open(os.path.join(page.HOME, name), "w") as f:
            json.dump(value, f)

    def see(self, state, at=NOW, **more):
        self.put("status.json", dict({"state": state, "at": at, "obs": {}}, **more))


class Words(PageCase):
    def test_every_state_the_watchdog_can_reach_has_words(self):
        with open(os.path.join(ROOT, "spec", "watchdog-cases.json")) as f:
            scenarios = json.load(f)["scenarios"]

        def states(v):
            if isinstance(v, dict):
                return ({v["state"]} if isinstance(v.get("state"), str) else set()).union(*map(states, v.values()))
            return set().union(*map(states, v)) if isinstance(v, list) else set()
        self.assertGreater(len(states(scenarios)), 4)
        self.assertLessEqual(states(scenarios), set(page.WORDS))

    def test_a_healthy_mac_is_awake(self):
        m = page.own_mac(NOW)
        self.assertEqual((m["name"], m["kind"], m["agent"], m["word"], m["tone"]), ("Mac mini", "work", "Copilot", "Awake", "good"))

    def test_a_sitter_that_stopped_looking_is_never_shown_as_awake(self):
        self.see("healthy", at=NOW - 6 * 60000)
        self.assertEqual(page.own_mac(NOW)["word"], "No news")
        os.remove(os.path.join(page.HOME, "status.json"))
        self.assertEqual(page.own_mac(NOW)["word"], "No news")

    def test_a_mac_being_set_up_goes_by_its_own_name(self):
        self.see("filevault", setup={"mac": "M6 mini"})
        self.assertEqual([page.own_mac(NOW)[k] for k in ("name", "word")], ["M6 mini", "Being set up"])

    def test_the_page_never_carries_the_screen_or_what_the_sitter_holds(self):
        self.see("healthy", glimpse="SCREEN", secrets={"mac": True}, recent=[{"kind": "unlock"}])
        self.assertEqual(set(page.own_mac(NOW)), {"name", "kind", "agent", "word", "tone", "note", "at", "watts", "action", "since"})


class CheckIn(PageCase):
    def test_a_mac_that_checks_in_is_listed_and_goes_quiet_when_it_stops(self):
        self.assertIsNone(page.check_in({"name": "Studio", "kind": "personal", "agent": "Slugger", "problems": []}, "s", NOW))
        self.assertEqual([m["name"] for m in page.macs(NOW)], ["Mac mini", "Studio"])
        self.see("healthy", at=NOW + 6 * 60000)
        late = page.macs(NOW + 6 * 60000)
        self.assertEqual([(m["name"], m["word"], m["tone"]) for m in late], [("Studio", "Not answering", "bad"), ("Mac mini", "Awake", "good")])

    def test_a_laptop_that_sleeps_is_nothing_to_look_at(self):
        page.check_in({"name": "Air", "sleeps": True}, "a", NOW - 9 * 3600000)
        air = page.macs(NOW)[-1]
        self.assertEqual((air["name"], air["word"], air["tone"]), ("Air", "Asleep or off", "quiet"))

    def test_a_problem_is_said_and_the_mac_comes_first(self):
        page.check_in({"name": "Studio", "problems": ["disk 3 GB free, below 20 GB"]}, "s", NOW)
        first = page.macs(NOW)[0]
        self.assertEqual((first["name"], first["word"], first["note"]), ("Studio", "Needs a look", "Disk 3 GB free, below 20 GB."))

    def test_a_mac_gone_for_a_month_leaves(self):
        page.check_in({"name": "Old"}, "o", NOW)
        page.check_in({"name": "New"}, "n", NOW + page.GONE_MS)
        self.assertEqual([m["name"] for m in page.other_macs(NOW)], ["New"])

    def test_a_renamed_mac_keeps_one_row_and_one_that_leaves_has_none(self):
        page.check_in({"name": "Old name"}, "100.64.0.9", NOW)
        page.check_in({"name": "New name"}, "100.64.0.9", NOW)
        self.assertEqual([m["name"] for m in page.other_macs(NOW)], ["New name"])
        page.check_in({"name": "New name", "gone": True}, "100.64.0.9", NOW)
        self.assertEqual(page.other_macs(NOW), [])

    def test_this_kvms_own_mac_has_one_row_with_what_the_mac_says_is_wrong(self):
        page.check_in({"name": "Mac mini", "problems": ["disk 3 GB free"]}, "m", NOW)
        self.assertEqual([(m["name"], m["word"], m["note"]) for m in page.macs(NOW)], [("Mac mini", "Needs a look", "Disk 3 GB free.")])
        self.see("hung")
        self.assertEqual([m["word"] for m in page.macs(NOW)], ["Frozen"])

    def test_a_display_name_neither_moves_nor_hides_a_prompt(self):
        self.put("config.json", {"name": "birch-mini", "about": {"agent": "Birch"}})
        prompt = ["a system prompt is waiting on its screen"]
        body = {"name": "birch-mini", "agent": "Birch", "display_names": ["Birch's Mac mini"], "problems": prompt}
        self.assertIsNone(page.check_in(body, "b", NOW))
        window, = page.macs(NOW)
        self.assertEqual((window["name"], window["display_names"], window["word"]), ("birch-mini", ["Birch's Mac mini"], "Needs a look"))
        self.assertEqual(window["note"], "A system prompt is waiting on its screen.")
        self.assertIsNone(page.check_in(dict(body, display_names=["not\none line"]), "b", NOW))
        self.assertFalse(page.macs(NOW)[0].get("display_names"))
        self.assertEqual(page.macs(NOW)[0]["word"], "Needs a look")
        self.assertIsNone(page.check_in(dict(body, problems=[]), "b", NOW))
        self.assertEqual(page.macs(NOW)[0]["word"], "Awake")
        self.assertIsNone(page.check_in(dict(body, name="birchwood-mini", display_names=["birch-mini"]), "other", NOW))
        other, own = page.macs(NOW)
        self.assertEqual((other["name"], other["display_names"], other["word"]), ("birchwood-mini", ["birch-mini"], "Needs a look"))
        self.assertEqual((own["name"], own["word"]), ("birch-mini", "Awake"))

    def test_what_does_not_fit_is_refused(self):
        for bad in (None, [], {}, {"name": ""}, {"name": "a\nb"}, {"name": "x" * 65}, {"name": "x", "kind": "other"}, {"name": "x", "agent": 3}, {"name": "x", "problems": "all"}, {"name": "x", "problems": ["y" * 301]}):
            self.assertTrue(page.check_in(bad, "b", NOW), bad)
        self.assertEqual(page.other_macs(NOW), [])


class OtherKvms(PageCase):
    HERE = "kvm-mini.example.ts.net"
    MAC = {"name": "Studio", "kind": "personal", "agent": None, "word": "Frozen", "tone": "bad", "note": "It has power.", "at": NOW, "watts": 12, "since": NOW}

    def hear(self, *kvms, now=NOW):
        self.see("healthy", at=now)
        self.assertIsNone(page.check_in({"name": "Air", "kvms": list(kvms)}, "air", now, here=self.HERE))
        return {m["name"]: m for m in page.macs(now)}

    def test_only_a_recently_read_peer_gets_a_watch_and_only_the_owner_sees_native_app_enrollment(self):
        self.put("config.json", {"name": "mini", "owner": ME["Tailscale-User-Login"]})
        peer = {"kvm": "kvm-b.example.ts.net", "online": True, "mac": self.MAC}

        def seen(login=ME, now=NOW):
            handler = object.__new__(page.Handler)
            handler.headers = login
            with patch.object(page.time, "time", return_value=now / 1000):
                return next(m for m in handler.seen(handler.owner())["macs"] if m.get("page"))

        self.assertNotIn("watch", self.hear(dict(peer, mac=None))["kvm-b"])
        self.hear(peer)
        self.assertIs(seen()["watch"]["app"], False, "a phone has never registered")
        self.assertEqual(seen(dict(ME, **{"X-Forwarded-For": "air"}))["watch"]["check_in_at"], NOW)
        self.assertNotIn("check_in_at", seen(dict(ME, **{"X-Forwarded-For": "other"}))["watch"])
        with patch("builtins.open", side_effect=PermissionError):
            self.assertIsNone(page.app_registered())
        for phones, app in [([], False), (["https://web.push.apple.com/web"], False), (["invalid"], None), ({}, None)]:
            self.put("push.json", phones)
            self.assertIs(seen()["watch"]["app"], app)
        self.put("push.json", [])
        self.assertEqual(page.say({"phone": "https://%s/private-address" % page.APP})[0], 200)
        self.assertIs(seen()["watch"]["app"], True)
        self.assertNotIn("private-address", json.dumps(seen()))
        self.assertIsNone(seen({"Tailscale-User-Login": "other@example.com"})["watch"]["app"])
        self.assertNotIn("watch", seen(now=NOW + 150001))
        self.assertNotIn("watch", seen(now=NOW - 1))

    def test_a_silent_kvm_rings_the_app_once_and_a_mac_that_slept_rings_nothing(self):
        said, silent = {"kvm": "kvm-b.example.ts.net", "online": True, "mac": dict(self.MAC, name="Studio")}, {"kvm": "kvm-b.example.ts.net", "online": False}
        rung, minute = [], [0]

        class Now:
            def __init__(self, target, args, daemon):
                self.start = lambda: rung.append((minute[0],) + args)

        def minutes(start, count, kvm):
            for minute[0] in range(start, start + count):
                self.hear(kvm, now=NOW + minute[0] * 60000)
        with patch.object(page.threading, "Thread", Now):
            minutes(0, 2, said)
            minutes(2, 20, silent)
            self.assertEqual(rung, [(8, "mac")], "after five minutes of no answer, once")
            last_check = NOW + 21 * 60000
            row = next(m for m in page.macs(last_check) if m["name"] == "Studio")
            self.assertNotIn("page", row, "a watch must not restore the silent KVM's controls")
            self.assertEqual(row["watch"], {"target": "kvm-b", "at": last_check, "answered_at": NOW + 60000, "app": None})
            self.assertFalse(any(m.get("watch") for m in page.macs(last_check + 150001)))
            self.assertEqual(self.hear(silent, now=NOW + 22 * 60000)["Studio"]["silent"], {"kvm": "kvm-b.example.ts.net", "since": NOW + 60000, "checked_in": None}, "a Mac that asks can tell its agent")
            page.check_in({"name": "Studio"}, "studio", NOW + 22 * 60000)
            self.assertEqual(self.hear(silent, now=NOW + 22 * 60000)["Studio"]["silent"]["checked_in"], NOW + 22 * 60000, "the KVM is down, its Mac is not")
            minutes(23, 1, said)
            self.assertNotIn("silent", self.hear(said, now=NOW + 24 * 60000)["Studio"])
            minutes(60, 4, silent)
            self.assertEqual(len(rung), 1, "the Mac that asks was asleep; a few misses after it wakes are no silence")
            minutes(64, 4, silent)
            self.assertEqual(len(rung), 2)

    def test_a_kvm_that_joins_the_tailnet_is_on_the_page_then_its_mac_is(self):
        new = {"kvm": "kvm-studio.example.ts.net", "online": True, "mac": None}
        got = self.hear(new, {"kvm": self.HERE, "online": True, "mac": self.MAC})
        self.assertEqual(set(got), {"Mac mini", "Air", "kvm-studio"})
        self.assertEqual((got["kvm-studio"]["word"], "page" in got["kvm-studio"]), ("No Mac yet", False))
        got = self.hear(dict(new, mac=dict(self.MAC, action=["unlock", "Unlock"])))
        self.assertEqual((got["Studio"]["word"], got["Studio"]["page"]), ("Frozen", "https://kvm-studio.example.ts.net:8443/"))
        self.assertNotIn("action", got["Studio"])
        self.assertIn("Studio", self.hear())  # one Mac that can't see it doesn't take it off
        self.assertEqual(set(self.hear(now=NOW + 6 * 60000)), {"Mac mini", "Air"})  # off the tailnet, off the page

    def test_a_kvm_that_goes_silent_keeps_its_mac_and_says_so(self):
        kvm = {"kvm": "kvm-studio.example.ts.net", "online": True, "mac": self.MAC}
        self.hear(kvm)
        silent, later = dict(kvm, mac=None, online=False), NOW + 6 * 60000
        self.assertEqual(self.hear(silent)["Studio"]["word"], "Frozen")  # another Mac read it a moment ago
        self.hear(silent, now=NOW + 3 * 60000)
        got = self.hear(silent, now=later)["Studio"]
        self.assertNotIn("page", got)
        self.assertEqual((got["word"], got["note"], got["tone"]), ("No news", page.NO_KVM, "bad"))
        page.check_in({"name": "Studio"}, "studio", later)
        got = {m["name"]: m for m in page.macs(later)}["Studio"]
        self.assertEqual((got["word"], got["note"], got["tone"]), ("Awake", page.NO_KVM, "warn"))

    def test_two_macs_with_one_name_are_both_there(self):
        self.hear({"kvm": "kvm-b.example.ts.net", "online": True, "mac": dict(self.MAC, name="Mac mini")})
        self.assertEqual([(m["name"], m["word"]) for m in page.macs(NOW)][:1] + [len(page.macs(NOW))], [("Mac mini", "Frozen"), 3])

    def test_only_addresses_on_this_tailnet_and_plain_facts_are_kept(self):
        got = self.hear({"kvm": "evil.example.com", "online": True}, {"kvm": "x/../y.example.ts.net", "online": True}, "junk", {"kvm": 3},
                        {"kvm": "kvm-a.example.ts.net", "online": True, "mac": {"name": "<b>", "tone": "loud", "word": "x", "at": 1}},
                        {"kvm": "kvm-c.example.ts.net", "online": True, "mac": dict(self.MAC, watts=float("inf"))})
        self.assertEqual(set(got), {"Mac mini", "Air", "kvm-a", "kvm-c"})
        self.assertEqual(got["kvm-a"]["word"], "No Mac yet")


class ServerCase(PageCase):
    def setUp(self):
        super().setUp()
        self.see("healthy", at=int(time.time() * 1000))
        self.server = page.serve(0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def ask(self, method, path, body=None, headers=ME):
        c = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        c.request(method, path, body=body, headers=headers)
        r = c.getresponse()
        out = r.status, r.read().decode("utf-8", "replace"), r
        c.close()
        return out


class Served(ServerCase):
    def test_it_listens_on_loopback_only(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")

    def test_nobody_without_a_tailscale_sign_in_gets_anything(self):
        for method, path in (("GET", "/"), ("GET", "/api/macs"), ("GET", "/page.js"), ("POST", "/api/check-in")):
            self.assertEqual(self.ask(method, path, headers={})[0], 403, path)

    def test_every_file_the_app_asks_for_is_there_and_kept_for_when_the_kvm_is_down(self):
        code, html, r = self.ask("GET", "/")
        self.assertEqual(code, 200)
        self.assertIn("default-src 'none'", r.getheader("Content-Security-Policy"))
        asked = [p.split('"')[0] for p in html.replace('src="', 'href="').split('href="')[1:]]
        with open(os.path.join(ROOT, "device", "page", "sw.js")) as f:
            kept = json.loads("[%s]" % f.read().split("[", 1)[1].split("]")[0].replace("'", '"').strip().rstrip(","))
        for path in asked + kept:
            self.assertEqual(self.ask("GET", path)[0], 200, path)
        self.assertEqual(set(asked) - set(kept) - {"/app.webmanifest", "/icon-180.png", "/favicon.svg"}, set())
        for path in ("/config.json", "/../page.py", "/page/../../config.json", "/%2e%2e/page.py"):
            self.assertEqual(self.ask("GET", path)[0], 404, path)

    def test_a_silent_kvm_rings_only_the_app(self):
        app = "https://%s/sealed" % page.APP
        self.put("push.json", ["https://web.push.apple.com/abc", app])
        sent = []
        page.push("mac", lambda ask, timeout: sent.append(ask.full_url) or io.BytesIO())
        self.assertEqual(sent, [app])

    def test_only_the_kvms_of_this_tailnet_may_read_from_another_address(self):
        self.put("kvms.json", {"kvm-b.home.ts.net": {"mac": None, "read": 0, "listed": NOW, "online": True}})
        for origin, want in (("https://kvm-b.home.ts.net:8443", True), ("https://kvm-b.home.ts.net", False), ("https://evil.example", False)):
            r = self.ask("GET", "/api/macs", headers=dict(ME, Origin=origin, **{"X-Forwarded-Host": "kvm-a.home.ts.net:8443"}))[2]
            self.assertEqual(r.getheader("Access-Control-Allow-Origin"), origin if want else None)

    def test_a_mac_checks_in_and_a_web_page_cannot(self):
        body = json.dumps({"name": "Studio"})
        self.assertEqual(self.ask("POST", "/api/check-in", body, dict(ME, Origin="https://evil.example"))[0], 403)
        self.assertEqual(self.ask("POST", "/api/check-in", "not json")[0], 400)
        self.assertEqual(self.ask("POST", "/api/check-in", "[" * 60000)[0], 400)
        self.assertEqual(self.ask("POST", "/api/check-in", body)[0], 200)
        self.assertEqual(sorted(m["name"] for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"]), ["Mac mini", "Studio"])

    def test_a_mac_that_asks_gets_what_checks_in_for_the_house_and_no_address(self):
        self.put("push.json", ["https://web.push.apple.com/abc", "https://%s/sealed" % page.APP])
        ask = lambda **more: json.loads(self.ask("POST", "/api/check-in", json.dumps(dict({"name": "Studio"}, **more)))[1])
        self.assertEqual(ask(), {"ok": True})
        self.assertEqual(ask(house=True), {"ok": True, "house": [hashlib.sha256(b"sealed").hexdigest()]})
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        want = json.dumps({"name": "Studio", "house": True, "watch_agent": True})
        def keys(login, device):
            headers = {"Tailscale-User-Login": login, "X-Forwarded-For": device}
            return json.loads(self.ask("POST", "/api/check-in", want, headers)[1])["house"]
        self.assertEqual(keys("other@example.com", "192.0.2.1"), page.houses())
        first = keys(ME["Tailscale-User-Login"], "192.0.2.1")
        self.assertEqual(first, page.houses("192.0.2.1"))
        self.assertNotEqual(first, keys(ME["Tailscale-User-Login"], "192.0.2.2"))
        self.assertNotIn("sealed", first[0])


class Control(ServerCase):
    """Who may control the Mac, and what the page then offers. The controls themselves run on the fake KVM in
    test/page-control.test.mjs."""
    def whois(self, login="ada@example.com", system="iOS"):
        self.put("config.json", {"name": "mini", "owner": "ada@example.com"})
        return lambda *a, **k: page.subprocess.CompletedProcess([], 0, json.dumps({"Node": {"Hostinfo": {"OS": system}}, "UserProfile": {"LoginName": login}}).encode())

    def test_only_the_owner_on_a_phone_may_control(self):
        self.assertTrue(page.may_control("ada@example.com", "100.64.0.2", self.whois()))
        self.assertTrue(page.may_control("ada@example.com", "100.64.0.2", self.whois(system="android")))
        self.assertFalse(page.may_control("ada@example.com", "100.64.0.2", self.whois(system="macOS")), "a Mac's agents have the owner's sign-in too")
        self.assertFalse(page.may_control("ada@example.com", "100.64.0.2", self.whois(login="bob@example.com")))
        self.assertIs(page.may_control("ada@example.com", "100.64.0.2", self.whois(system=None)), False, "a device that names no system is no phone")
        self.assertFalse(page.may_control("bob@example.com", "100.64.0.2", self.whois()))
        self.assertFalse(page.may_control("ada@example.com", "--help", self.whois()))
        self.assertFalse(page.may_control("ada@example.com", None, self.whois()))
        ok = self.whois()
        self.put("config.json", {"name": "mini"})
        self.assertFalse(page.may_control("ada@example.com", "100.64.0.2", ok), "no owner on record: nobody")

    def test_an_owner_lookup_fails_once_then_recovers(self):
        good = self.whois()
        run = MagicMock(side_effect=[good(), subprocess.TimeoutExpired("tailscale", 10), good()])
        may_control = page.may_control
        headers = dict(ME, **{"X-Forwarded-For": "100.64.0.2"})
        with patch.object(page, "may_control", lambda login, address: may_control(login, address, run)):
            code, body, _ = self.ask("GET", "/api/macs", headers=headers)
            self.assertEqual(code, 200)
            self.assertIn("action", json.loads(body)["macs"][0])
            code, body, _ = self.ask("GET", "/api/macs", headers=headers)
            self.assertEqual(code, 503)
            answer = json.loads(body)
            self.assertIn("identity", answer["error"].lower())
            self.assertNotIn("action", answer["macs"][0])
            self.assertIn("own", answer)
            code, body, _ = self.ask("GET", "/api/macs", headers=headers)
            self.assertEqual(code, 200)
            self.assertIn("action", json.loads(body)["macs"][0])

    def test_failed_lookups_are_unknown_and_never_grant_control(self):
        good = self.whois()
        invalid = [OSError(), subprocess.TimeoutExpired("tailscale", 10),
                   subprocess.CompletedProcess([], 1, good().stdout),
                   subprocess.CompletedProcess([], 0, b"not json"),
                   subprocess.CompletedProcess([], 0, b"\xff"),
                   subprocess.CompletedProcess([], 0, b"[]"),
                   subprocess.CompletedProcess([], 0, b'{"Node": {}}')]
        for result in invalid:
            with self.subTest(result=result):
                run = MagicMock(side_effect=result if isinstance(result, Exception) else None,
                                return_value=None if isinstance(result, Exception) else result)
                self.assertIsNone(page.may_control("ada@example.com", "100.64.0.2", run))
                self.assertLess(run.call_args.kwargs["timeout"], 5, "or a phone, which waits 5 seconds, never hears why")
        run = MagicMock(side_effect=OSError())
        self.assertIs(page.may_control("other@example.com", "100.64.0.2", run), False)
        self.assertIs(page.may_control("ada@example.com", "--help", run), False)
        run.assert_not_called()

        may_control = page.may_control
        headers = dict(ME, Origin="https://kvm", **{"X-Forwarded-Host": "kvm", "X-Forwarded-For": "100.64.0.2"})
        with patch.object(page, "may_control", lambda login, address: may_control(login, address, run)), patch.object(page, "do") as do:
            for method, path in (("GET", "/api/screen"), ("GET", "/api/hands"), ("GET", "/api/talk"), ("GET", "/api/work"),
                                 ("POST", "/api/do"), ("POST", "/api/talk")):
                code, body, _ = self.ask(method, path, "{}", headers)
                self.assertEqual(code, 503, path)
                self.assertIn("identity", json.loads(body)["error"].lower())
            do.assert_not_called()

    def test_anyone_else_sees_no_controls_and_cannot_use_them(self):
        self.assertNotIn("action", json.loads(self.ask("GET", "/api/macs")[1])["macs"][0])
        mine = dict(ME, Origin="https://kvm", **{"X-Forwarded-Host": "kvm"})
        for method, path in (("POST", "/api/do"), ("POST", "/api/talk"), ("GET", "/api/talk"), ("GET", "/api/work"), ("GET", "/api/screen"), ("GET", "/api/hands")):
            self.assertEqual(self.ask(method, path, "{}", mine)[0], 403, path)

    def test_little_of_the_picture_waits_for_a_phone_on_a_slow_link(self):
        """What waits here is how far behind the phone's picture is."""
        with tempfile.TemporaryDirectory(dir="/tmp") as d, socket.socket(socket.AF_UNIX) as kvm, socket.create_server(("127.0.0.1", 0)) as web, socket.socket() as phone:
            kvm.bind(os.path.join(d, "s"))
            kvm.listen()
            phone.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 16384)
            phone.connect(web.getsockname())
            here = web.accept()[0]
            asked = types.SimpleNamespace(connection=here, headers={}, close_connection=False)
            relay = threading.Thread(target=page.Handler.relay, args=(asked, os.path.join(d, "s"), "/ws"))
            relay.start()
            video, waiting = kvm.accept()[0], 0
            video.settimeout(1)
            try:
                while waiting < 8 << 20:
                    waiting += video.send(bytes(65536))
            except socket.timeout:
                pass
            self.assertTrue(here.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY))
            phone.close()
            video.close()
            relay.join(30)
            here.close()
            self.assertLess(waiting, 1 << 20)

    def test_what_was_done_to_a_mac_comes_from_the_records_with_why(self):
        def unlock(at, by, **more):
            return dict({"at": at, "kind": "unlock", "by": by, "result": "typed the password", "id": str(at)}, **more)
        page.JOURNAL = os.path.join(page.HOME, "journal.jsonl")
        self.addCleanup(setattr, page, "JOURNAL", page.JOURNAL)
        self.put("state.json", {"ledger": [
            unlock(NOW - 90 * 60000, "boot-watch", why="steady for 4 frames"),
            unlock(NOW - 80 * 60000, "request"),
            {"at": NOW - 70 * 60000, "kind": "type_secret", "by": "ssh:builder", "prompt": "Allow full disk access", "result": "typed mac and Return"},
            {"at": NOW - 65 * 60000, "kind": "wait", "result": "waited"},
            {"at": NOW - 60 * 60000, "kind": "power_cycle_refused", "by": "rules", "result": "refused: request expired"},
            unlock(NOW - 50 * 60000, "request", fixed=False, why="asked for in the app"),
            {"at": NOW - 40 * 60000, "kind": "type_secret", "by": "ssh:operator", "prompt": "Install the update", "result": "typed mac and Return"},
        ]})
        rows = [{"ts": (NOW - 80 * 60000) / 1000 + 5, "started_ts": (NOW - 80 * 60000) / 1000 - 1, "tool": "sitter_unlock", "ok": True, "note": "Back after its update"}]
        rows += [{"ts": (NOW - s * 1000) / 1000, "started_ts": (NOW - s * 1000) / 1000 - 1, "tool": "sitter_click", "ok": True, "note": n} for s, n in ((90, "Closing my windows"), (60, None))]
        with open(page.JOURNAL, "w") as f:
            f.write("\n".join(["not json"] + [json.dumps(r) for r in rows]))
        got = page.work(NOW)
        self.assertEqual(got["now"], {"text": "Using its screen", "why": "Closing my windows", "since": NOW - 60000, "by": "housesitter"})
        self.assertEqual([(d["text"], d["why"], d["by"], d["ok"]) for d in got["past"]], [
            ("Typed a password for it", "Install the update", None, True),
            ("Couldn't unlock it", None, "you", False),
            ("Couldn't restart it", "It was frozen.", "watchdog", False),
            ("Typed a password for it", "Allow full disk access", "builder", True),
            ("Unlocked it", "Back after its update", "housesitter", True),
            ("Unlocked it", "It had started and was waiting for its password.", "watchdog", True),
        ])
        self.assertEqual(page.work(NOW + 10 * 60000)["now"], None, "it stopped, so nothing is under way")

    def test_its_own_work_comes_from_the_cards_on_its_desk(self):
        page.AGENTS = os.path.join(page.HOME, "AgentBundles")
        self.assertIsNone(page.own_work(NOW), "no agent")
        desk = os.path.join(page.AGENTS, "Sitter.ouro", "desk")
        os.makedirs(desk)
        with open(os.path.join(page.AGENTS, "Sitter.ouro", "agent.json"), "w") as f:
            f.write("{}")
        self.assertIsNone(page.own_work(NOW), "an empty desk")

        def ago(h):
            return page.datetime.datetime.fromtimestamp(NOW / 1000 - h * 3600, page.datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        def put(path, title, status, h, body="It keeps filling up.\n", more=""):
            os.makedirs(os.path.join(desk, path))
            with open(os.path.join(desk, path, "task.md"), "w", encoding="utf-8") as f:
                f.write("---\nschema_version: 1\ntitle: %s\nstatus: %s\ncreated: '%s'\nupdated: '%s'\ntrack: house\n%s---\n%s" % (title, status, ago(h), ago(h), more, body))
        put("house/room", ">-\n  Making room for my\n  own records", "processing", 1)
        put("house/left", "Left half done", "processing", 5)
        put("house/later", "From the future", "processing", -1)
        put("house/asked", "Being talked over", "collaborating", 0)
        put("house/cord", "Setting up the new laptop", "blocked", 50, "It starts on Monday.\n\n## Progress log\n\n- 2026-12-01: Blocker: The first thing.\n- 2026-12-02: Going again.\n- 2026-12-03: Blocker: Its cord has to go in the smart plug.\n")
        put("house/silent", "Left with no word", "blocked", 60)
        put("house/_archive/clock", "'Fixed the clock''s start'", "done", 2, "\n## Steps\n\n| Step | State |\n|---|---|\n| do-it | delivered |\n\nIt started\nin 1970.\n\n## Progress log\n", "flow:\n  delivered_at: '%s'\n" % ago(30))
        put("house/list", '"Wrote the list \\U0001F389"', "done", 20, "## Message\n\nsomeone's words\n")
        put("house/broken", '"\\x07"', "done", 1)
        put("private/reminder", "Not for the app", "processing", 0)
        self.assertEqual(page.own_work(NOW), {
            "now": {"text": "Making room for my own records", "why": "It keeps filling up.", "since": NOW - 3600000},
            "waiting": [{"text": "Setting up the new laptop", "why": "It starts on Monday.", "needs": "Its cord has to go in the smart plug.", "since": NOW - 50 * 3600000},
                        {"text": "Left with no word", "why": "It keeps filling up.", "needs": None, "since": NOW - 60 * 3600000}],
            "past": [{"text": "Wrote the list \U0001F389", "why": None, "at": NOW - 20 * 3600000}, {"text": "Fixed the clock's start", "why": "It started in 1970.", "at": NOW - 30 * 3600000}]})

    def test_a_plug_is_said_to_be_the_macs_only_once_it_was_seen(self):
        self.assertNotIn("plug", page.own_mac(NOW))
        self.put("config.json", {"name": "mini", "power": {"mac": "AA:BB"}})
        self.see("healthy", obs={"plug_on": True, "watts": 0})
        self.assertEqual(page.own_mac(NOW)["plug"], {"on": True, "mac": None})
        self.put("state.json", {"plug_feeds": "AA:BB"})
        self.assertEqual(page.own_mac(NOW)["plug"], {"on": True, "mac": True})
        self.put("config.json", {"name": "mini", "power": {"kind": "command"}})
        self.assertIsNone(page.own_mac(NOW)["plug"]["mac"], "another plug was seen, not this one")
        self.see("healthy", obs={"plug_on": 1})
        self.assertNotIn("plug", page.own_mac(NOW))
        self.assertFalse(page.plug_said({"on": 1, "mac": None}) or page.plug_said("on"))

    def test_a_kvm_with_no_agent_says_so(self):
        page.AGENTS = os.path.join(page.HOME, "AgentBundles")
        self.assertIsNone(page.housesitter())
        for name, on in (("Off", False), ("Housesitter", True)):
            os.makedirs(os.path.join(page.AGENTS, name + ".ouro"))
            with open(os.path.join(page.AGENTS, name + ".ouro", "agent.json"), "w") as f:
                json.dump({"enabled": on}, f)
        self.assertEqual(page.housesitter(), "Housesitter")

    def test_each_state_offers_the_one_thing_it_needs(self):
        plug, key = {"can": {"plug": True}}, {"password": "verified"}
        for state, more, want in (("healthy", plug, None), ("filevault", key, "unlock"), ("filevault", {"password": "unverified", "secrets": {"mac": True}}, None), ("healthy", dict(key, obs={"screen": "login"}), "unlock"),
                                  ("hung", plug, "power_cycle"), ("hung", {}, None), ("off", plug, "power_on"), ("off", dict(plug, setup={"mac": "new"}), None)):
            self.see(state, **more)
            got = page.own_mac(NOW)["action"]
            self.assertEqual(got and got[0], want, (state, more))


class FromPage(PageCase):
    def ask(self, cmd, answer="typed the password"):
        seen = []
        with patch.object(sitter, "unlock_steps", lambda *a, **k: seen.append(a[5]) or answer), patch.object(sitter, "SLEEP", lambda s: None), patch.object(sitter, "video_live", lambda k: True), \
                patch.object(sitter, "power_action", lambda kind, *a, **k: seen.append((kind, k["attended"])) or "refused: the Mac is booting"):
            return sitter.from_page(cmd, {"name": "mini"}, None, object(), print, NOW, {}), seen

    def test_an_unlock_from_the_page_is_the_owners_own_request(self):
        rep, seen = self.ask({"op": "unlock"})
        self.assertEqual((rep["ok"], seen), (True, ["request"]))

    def test_a_restart_keeps_every_check_and_takes_no_override(self):
        rep, seen = self.ask({"op": "power_cycle"})
        self.assertEqual((rep["ok"], rep["result"], seen), (False, "refused: the Mac is booting", [("power_cycle", False)]))
        self.assertEqual(self.ask({"op": "power_cycle", "args": {"attended": True}})[1], [])
        self.assertEqual(self.ask({"op": "type_secret", "args": {"name": "mac"}})[1], [])

    def test_what_the_sitter_says_reads_well_on_a_phone(self):
        for op, ok, result, want in (("unlock", True, "typed the password at the FileVault prompt; the desktop is back (typed)", "Unlocked."),
                                     ("unlock", False, "typed the password at the FileVault prompt, but no desktop within 20 s (typed)", "Password typed. It may still be starting."),
                                     ("power_cycle", False, "refused: the desktop's clock is still moving (or unreadable): it isn't frozen. If you have looked and want it anyway: housesitter power-cycle <mac> --attended", "Not restarted: it doesn't look frozen."),
                                     ("power_on", True, "plug: on", "Its power is on. It's starting."), ("click", False, "failed: no route", "That didn't work: failed: no route.")):
            self.assertEqual(page.in_words(op, {"ok": ok, "result": result}), want)


class Push(PageCase):
    HERE = "https://web.push.apple.com/abc"

    def send(self, answer=None):
        sent = []

        def opener(ask, timeout):
            sent.append(ask)
            if answer:
                raise answer
            return io.BytesIO()
        page.push("answer", opener)
        return sent

    def test_a_phone_is_told_with_a_signature_apple_accepts_and_no_words(self):
        self.assertEqual(self.send(), [], "no phone asked for it")
        self.assertEqual(page.say({"phone": self.HERE})[0], 200)
        page.say({"phone": self.HERE})
        ask, = self.send()
        self.assertEqual((ask.get_header("Topic"), ask.get_header("User-agent")), ("answer", "housesitter"))
        self.assertEqual((ask.full_url, ask.data), (self.HERE, b""))
        token, key = ask.get_header("Authorization")[len("vapid t="):].split(", k=")
        words, proof = token.rsplit(".", 1)

        def raw(text):
            return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
        self.assertEqual(json.loads(raw(words.split(".")[1]))["aud"], "https://web.push.apple.com")
        self.assertEqual((len(raw(proof)), len(raw(key)), raw(key)[0]), (64, 65, 4))
        path = page.push_key()[0]
        self.assertEqual(os.stat(path).st_mode & 0o077, 0, "only root reads the key")
        nums = [n.lstrip(b"\0") for n in (raw(proof)[:32], raw(proof)[32:])]
        nums = [b"\0" + n if n[0] > 127 else n for n in nums]
        body = b"".join(b"\x02" + bytes([len(n)]) + n for n in nums)
        for name, data in (("sig", b"\x30" + bytes([len(body)]) + body), ("words", words.encode("ascii"))):
            with open(os.path.join(page.HOME, name), "wb") as f:
                f.write(data)
        said = subprocess.run(["openssl", "dgst", "-sha256", "-prverify", path, "-signature", os.path.join(page.HOME, "sig"), os.path.join(page.HOME, "words")], stdout=subprocess.PIPE).stdout
        self.assertIn(b"Verified OK", said)

    def test_a_phone_that_took_the_app_off_is_forgotten_and_a_fault_is_not(self):
        page.say({"phone": self.HERE})
        for code, left in ((500, [self.HERE]), (410, [])):
            self.send(urllib.error.HTTPError(self.HERE, code, "", {}, io.BytesIO()))
            self.assertEqual(page.load("push.json", None), left)

    def test_only_apple_and_google_can_be_sent_to(self):
        for bad in ("http://web.push.apple.com/a", "https://web.push.apple.com.evil.example/a", "https://web.push.apple.com@evil.example/a", "https://192.168.0.1/a", 7, ""):
            self.assertEqual(page.say({"phone": bad})[0], 400, bad)
        self.assertEqual(page.load("push.json", []), [])
        self.assertEqual(page.say({"phone": "https://housesitter-push.mendelow-studio.workers.dev/sealed"})[0], 200, "the app's own")

    def test_the_phone_is_told_when_the_agent_needs_leave_and_when_the_turn_ends(self):
        events, told = queue.Queue(), queue.Queue()

        class Line:
            sock = type("S", (), {"settimeout": lambda self, s: None})()

            def ask(self, method, **more):
                self.turn = more.get("turnId")
                return {"events": [], "lastSequence": 0}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                pass

            def __iter__(self):
                return ({"event": e, "turnId": t or self.turn} for e, t in iter(events.get, None))
        with patch.object(page, "Agent", Line), patch.object(page, "tell_phones", lambda kind="answer", turn=None: told.put((kind, turn))):
            page.tell("restart it?", "a-turn")
            events.put(("permission.requested", "someone else's"))
            events.put(("text.delta", None))
            events.put(("permission.requested", None))
            self.assertEqual(told.get(timeout=5), ("leave", "a-turn"))
            self.assertEqual((len(page.TALKING), told.qsize()), (1, 0), "told once, while the turn waits")
            self.put("desktop_wanted.json", {"by": "ssh:housesitter", "at": int(time.time() * 1000), "until": 1 << 50})
            events.put(("turn.completed", None))
            self.assertEqual(told.get(timeout=5), ("answer", "a-turn"))
            self.assertEqual(page.load("desktop_wanted.json", None), {}, "what it asked of the Mac's screen ends with its job")
            theirs = {"by": "ssh:agent", "at": int(time.time() * 1000) + 60000, "until": 1 << 50}
            self.put("desktop_wanted.json", theirs)
            page.tell("and now?", "b-turn")
            events.put(("turn.completed", None))
            self.assertEqual(told.get(timeout=5), ("answer", "b-turn"))
            self.assertEqual(page.load("desktop_wanted.json", None), theirs, "someone else's request is theirs")
        self.assertFalse(page.TALKING)

    def test_a_message_starts_one_turn_across_a_restart_and_a_cancelled_one_never_does(self):
        journal, up = [], [True]

        class Line:
            sock = type("S", (), {"settimeout": lambda self, s: None})()

            def ask(self, method, **more):
                if method == "turn.start":
                    time.sleep(0.05)
                    if not up[0]:
                        raise OSError("the daemon hung up")
                    journal.append({"turnId": more["turnId"]})
                return {"events": list(journal), "lastSequence": len(journal)}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                pass

            def __iter__(self):
                return iter(())
        a, b, answers = "a" * 32, "b" * 32, []

        def twice(turn):
            both = [threading.Thread(target=lambda: answers.append(page.say({"text": "hi", "id": turn})[0])) for _ in range(2)]
            [t.start() for t in both]
            [t.join() for t in both]
        with patch.object(page, "Agent", Line), patch.object(page, "tell_phones", lambda *a: None):
            up[0] = False
            twice(a)
            self.assertEqual((answers, journal), ([503, 503], []), "neither is told it went")
            up[0] = True
            del answers[:]
            twice(a)
            page.TALKING.clear()  # what a restart of the page forgets
            self.assertEqual(page.say({"text": "hi", "id": a})[0], 200)
            self.assertEqual((answers, len(journal)), ([200, 200], 1))
            self.assertEqual(page.say({"cancel": a}), (200, {"sent": True}))
            self.assertEqual(page.say({"cancel": b}), (200, {"sent": False}))
            self.assertEqual((page.say({"text": "hi", "id": b})[0], len(journal)), (410, 1), "late, and refused")
        page.TALKING.clear()

    def test_a_turn_that_ends_while_the_page_reads_is_never_called_stopped(self):
        event = {"type": "user_message", "turnId": "a" * 32, "occurredAt": "2026-12-25T00:00:00Z", "data": {"text": "hi"}}

        def read_while(change):
            def read(line):
                change()
                return {"events": [event]}
            with patch.object(page, "Agent", MagicMock()), patch.object(page, "recent", read):
                got = page.conversation()
            return got["working"], [row["from"] for row in got["said"]]
        self.addCleanup(page.TALKING.clear)
        page.TALKING.add(event["turnId"])
        self.assertEqual(read_while(page.TALKING.clear), (True, ["me"]), "its answer comes with the next look")
        self.assertEqual(read_while(lambda: page.TALKING.add(event["turnId"])), (True, ["me"]), "one that begins")
        page.TALKING.clear()
        self.assertEqual(read_while(lambda: None), (False, ["me", "app"]), "one that nothing runs any more was cut off")

    def test_a_turn_that_was_cut_off_still_says_so_after_the_next_message(self):
        def row(kind, turn, **data):
            return {"type": kind, "turnId": turn * 32, "occurredAt": "2026-12-25T00:00:00Z", "data": data}
        events = [row("user_message", "a", text="check the Mac"), row("user_message", "a", text="and its disk", messageId="m"),
                  row("user_message", "b", text="hello?"), row("assistant_delivery", "b", text="It is fine."), row("turn_completed", "b")]
        with patch.object(page, "Agent", MagicMock()), patch.object(page, "recent", lambda line: {"events": events}):
            said = page.conversation()["said"]
        self.assertEqual([(r["from"], r["text"]) for r in said], [
            ("me", "check the Mac"), ("me", "and its disk"), ("app", "It was stopped before it finished."), ("me", "hello?"), ("agent", "It is fine.")])

    def test_what_you_send_while_it_works_reaches_the_turn_or_starts_the_next(self):
        journal, line_of, new = [], {}, [True]

        class Line:
            """The agent's daemon: one turn at a time, and only a newer one takes `turn.say`."""
            sock = type("S", (), {"settimeout": lambda self, s: None})()

            def ask(self, method, **more):
                if method == "turn.start":
                    self.events = line_of[more["turnId"]] = queue.Queue()
                    self.note("user_message", more["turnId"], text=more["message"])
                if method == "turn.say":
                    if not new[0]:
                        raise ValueError("unknown method")
                    line_of.setdefault("said", []).append((more["turnId"], more["messageId"], more["message"]))
                    return {"accepted": True}
                return {"events": list(journal), "lastSequence": len(journal)}

            def note(self, kind, turn, **data):
                journal.append({"type": kind, "turnId": turn, "occurredAt": "2026-12-24T10:00:00Z", "data": data})
                line_of[turn].put({"event": kind.replace("_", "."), "turnId": turn, **data})

            def __enter__(self):
                return self

            def __exit__(self, *a):
                pass

            def __iter__(self):
                return iter(self.events.get, None)
        a, b, c, d = ("%s" % x * 32 for x in "abcd")
        rows = lambda: [(row["text"], row.get("state")) for row in page.conversation()["said"] if row["from"] == "me"]

        def until(test):
            end = time.monotonic() + 5
            while not test() and time.monotonic() < end:
                time.sleep(0.01)
            self.assertTrue(test())
        with patch.object(page, "Agent", Line), patch.object(page, "tell_phones", lambda *x: None):
            self.assertEqual(page.say({"text": "a long job", "id": a})[0], 200)
            for _ in range(2):  # a phone that lost the answer sends it again
                self.assertEqual(page.say({"text": "stop", "id": b})[0], 200)
            self.assertEqual([x[:2] for x in line_of["said"]], [(a, b)], "once, into the turn under way")
            self.assertEqual(rows(), [("a long job", None), ("stop", "waiting")])
            self.assertEqual(page.say({"cancel": b}), (200, {"sent": True}))
            Line().note("user_message", a, text=line_of["said"][0][2], messageId=b)
            until(lambda: not page.waiting())
            self.assertEqual(rows(), [("a long job", None), ("stop", "read")])
            self.assertEqual(page.say({"text": "stop", "id": b})[0], 200)
            self.assertFalse(page.waiting(), "it has read it, so it isn't sent again")

            new[0] = False  # one that can't take them, or whose turn ends first: they start the next turn, in order
            page.say({"text": "and this", "id": c})
            page.say({"text": "then that", "id": d})
            Line().note("turn_completed", a)
            until(lambda: page.TALKING == {c})
            self.assertEqual(rows()[2:], [("and this", None), ("then that", "waiting")])
            Line().note("turn_completed", c)
            until(lambda: page.TALKING == {d})
            self.assertEqual((rows()[2:], page.waiting()), ([("and this", None), ("then that", None)], []))
            Line().note("turn_completed", d)
            until(lambda: not page.TALKING)

    def test_what_waited_when_the_page_stopped_is_answered_once(self):
        a, b, c = ("%s" % x * 32 for x in "abc")
        journal, busy, starts = [], [False], []

        def note(kind, turn, **data):
            journal.append({"type": kind, "turnId": turn, "occurredAt": "2026-12-28T10:00:00Z", "data": data})

        class Line:
            sock = type("S", (), {"settimeout": lambda self, s: None})()

            def ask(self, method, **more):
                if method == "turn.start":
                    if busy[0]:
                        raise ValueError("a turn is already active")
                    starts.append(more["turnId"])
                    note("user_message", more["turnId"], text=more["message"])
                if method == "turn.say":
                    note("user_message", more["turnId"], text=more["message"], messageId=more["messageId"])
                return {"events": list(journal), "lastSequence": len(journal)}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                pass

            def __iter__(self):
                threading.Event().wait(0.2)
                note("turn_completed", starts[-1])
                return iter([{"event": "user.message", "turnId": starts[-1], "messageId": c}, {"event": "turn.completed", "turnId": starts[-1]}])
        kept = [{"id": i, "text": t, "about": None, "at": "2026-12-28T09:59:00Z"} for i, t in ((b, "check the garage"), (c, "and the attic"))]
        rows = lambda: [(row["text"], row.get("state")) for row in page.conversation()["said"]]
        self.addCleanup(page.TALKING.clear)
        with patch.object(page, "Agent", Line), patch.object(page, "tell_phones", lambda *x: None):
            self.put("waiting.json", kept)
            note("user_message", a, text="a long job")
            for w in kept:  # the daemon does this as it cancels the turn of a page that stopped
                note("user_message", a, text=w["text"], messageId=w["id"])
            busy[0] = True  # it hasn't quite ended that turn
            self.assertEqual(rows(), [("a long job", None), ("It was stopped before it finished.", None), ("check the garage", "waiting"), ("and the attic", "waiting")])
            page.TALKING.add(a)
            self.assertEqual(rows()[-2:], [("check the garage", "read"), ("and the attic", "read")], "the turn that read them still runs, and they are about to leave the list")
            page.TALKING.clear()
            note("turn_cancelled", a)
            busy[0] = False
            page.catch_up(0.01)
            self.assertEqual((starts, page.waiting()), ([b], []), "nobody opened the conversation, and one turn answers both")
            end = time.monotonic() + 5
            while page.TALKING and time.monotonic() < end:
                time.sleep(0.01)
            self.assertEqual(rows(), [("a long job", None), ("It was stopped before it finished.", None), ("check the garage", None), ("and the attic", "read")])

            self.put("waiting.json", kept)  # it stopped again before it could note that they were read
            page.catch_up(0.01)
            self.assertEqual((starts, page.waiting()), ([b], []), "neither is answered twice")

    def test_a_message_about_another_mac_says_whose_it_is_and_that_this_one_stays_alone(self):
        self.put("macs.json", {"100.64.0.9": {"at": NOW, "name": "Ada's [old] iMac", "kind": "personal", "agent": "Ada's agent", "problems": []}})
        for about, says, never in ((None, "The only Mac you can see or touch is Mac mini, where Copilot lives.", "about"), ("Mac mini", "about “Mac mini”. The only Mac", "do nothing"),
                                   ("Ada's [old] iMac", "do nothing to it or to yours", "Ada's agent")):
            heard = page.asked("tidy it up\n\n[please]", about)
            self.assertIn(says, heard)
            self.assertNotIn(never, heard.split("]\n\n")[0])
            self.assertEqual(page.about_and_words(heard), (about, "tidy it up\n\n[please]"), "the app gets back only the owner's words")
        self.assertEqual(page.about_and_words("About Mac mini: tidy it up"), ("Mac mini", "tidy it up"), "the app's first builds wrote it so")
        self.assertEqual(page.about_and_words("About lunch: soup"), (None, "About lunch: soup"))
        told = []
        with patch.object(page, "tell", lambda *a: told.append(a[::2]) or True):
            for more in ({"words": "hi", "about": "Mac mini"}, {"text": "About Mac mini: hi"}, {"text": "hi"}):
                self.assertEqual(page.say(dict(more, id="a" * 32))[0], 200)
            self.assertEqual(page.say({"text": "hi", "id": "a" * 32, "about": "two\nlines"})[0], 400)
        self.assertEqual(told, [("hi", "Mac mini"), ("hi", "Mac mini"), ("hi", None)])

    def test_an_open_app_is_not_told_what_it_already_read(self):
        told = []
        with patch.object(page, "push", lambda kind, turn: told.append(kind)):
            with patch.object(page.time, "sleep", lambda s: page.READ.__setitem__(0, time.monotonic() + 1)):
                page.tell_phones()
            self.assertEqual(told, [])
            page.READ[0] = 0.0
            page.tell_phones("leave", wait=0)
        self.assertEqual(told, ["leave"])


class Mail(ServerCase):
    """What the owner sends another Mac's own agent: kept here until that Mac has it, and never seen by the agent here."""
    MAC, OTHER, ID = "100.64.0.9", "100.64.0.8", "11111111-2222-4333-8444-555555555555"

    def setUp(self):
        super().setUp()
        heard, self.told, self.rang = {"events": []}, [], []
        for name, value in (("Agent", type("A", (), {"__enter__": lambda s: s, "__exit__": lambda s, *a: None})), ("recent", lambda line: heard),
                            ("tell", lambda *a: self.told.append(a) or True), ("tell_phones", lambda *a: self.rang.append(a)), ("may_control", lambda *a, **k: True)):
            p = patch.object(page, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.check_in()

    def post(self, path, device="100.64.0.2", **body):
        code, out, _ = self.ask("POST", path, json.dumps(body), dict(ME, **{"X-Forwarded-For": device, "Tailscale-User-Name": "=?utf-8?q?Ad=C3=A1_Example?="}, **({"Origin": "https://kvm-a.home.ts.net:8443", "X-Forwarded-Host": "kvm-a.home.ts.net:8443"} if path == "/api/talk" else {})))
        return code, json.loads(out)

    def check_in(self, device=MAC, name="Studio", takes=True):
        return self.post("/api/check-in", device, name=name, agent="Ada's agent", takes=takes)[1].get("mail")

    def send(self, turn=ID, **more):
        return self.post("/api/talk", **dict({"message": "It's slow.\nLook?", "about": "Studio", "id": turn}, **more))

    def said(self):
        return page.conversation()["said"]

    def later(self, minutes):
        self.put("macs.json", {k: dict(m, at=m["at"] - minutes * 60000) for k, m in page.load("macs.json", {}).items()})

    ASKED = {"agent": "Ada’s agent", "leave": [{"id": "l1", "tool": "shell", "until": 5}], "asks": [{"id": "a1", "words": "paint\nthe shed", "asked": 1, "changed": 2, "waits": False, "parts": [
        {"text": "buy paint", "done": True, "at": 2}, {"text": "paint it", "done": False, "who": {"now": True, "next": None}}]}]}

    def tell_asked(self, device=MAC, headers=(), **more):
        code, out, _ = self.ask("POST", "/api/asked", json.dumps(dict(self.ASKED, **more)), dict(ME, **dict({"X-Forwarded-For": device}, **dict(headers))))
        return code, json.loads(out)

    def asked_for(self):
        return json.loads(self.ask("GET", "/api/asked")[1])["macs"]

    def test_what_the_owner_asked_for_is_kept_for_the_app_with_when_it_was_said(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.assertIs(self.post("/api/check-in", self.MAC, name="Studio", agent="Ada's agent", takes=True)[1]["asked"], True)
        self.assertEqual([(m["mac"], m["at"], m["quiet"], m["asks"]) for m in self.asked_for()], [("Studio", None, True, [])], "its silence isn't nothing")
        self.assertEqual(self.tell_asked(), (200, {"ok": True}))
        [mac] = self.asked_for()
        self.assertEqual(mac["to"], self.MAC)
        self.assertEqual((mac["mac"], mac["quiet"], mac["takes"], mac["asks"][0]["words"], mac["asks"][0]["parts"][1]["who"], mac["leave"][0]["tool"]), ("Studio", False, True, "paint\nthe shed", {"now": True, "next": None}, "shell"))
        self.put("asked-at.json", {self.MAC: mac["at"] - page.QUIET_MS - 1000})
        self.assertIs(self.asked_for()[0]["quiet"], True, "a Mac that checks in but no longer says this is quiet about it")
        self.assertEqual(self.tell_asked(asks=[], leave=[])[0], 200)
        self.assertEqual([(m["quiet"], m["asks"]) for m in self.asked_for()], [(False, [])])

    def test_only_the_owners_own_macs_say_what_was_asked(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        other = {"Tailscale-User-Login": "someone@example.com"}
        self.assertIs(json.loads(self.ask("POST", "/api/check-in", json.dumps({"name": "Guest", "agent": "Bea", "takes": True}), dict(ME, **dict(other, **{"X-Forwarded-For": self.OTHER})))[1])["asked"], False)
        self.assertEqual(self.tell_asked(self.OTHER, other)[0], 403)
        self.assertEqual(self.tell_asked(headers={"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.tell_asked("100.64.0.77")[0], 400, "a Mac that never checked in")
        for wrong in ({"asks": [{"id": "a1"}]}, {"asks": None}, {"agent": ""}, {"leave": [{"id": "l1", "tool": 3, "until": 5}]}):
            self.assertEqual(self.tell_asked(**wrong)[0], 400)
        self.assertEqual([(m["to"], m["at"]) for m in self.asked_for()], [(self.MAC, None)], "nor does a guest's Mac count as silent")
        with patch.object(page, "may_control", lambda *a, **k: False):
            self.assertEqual(self.ask("GET", "/api/asked")[0], 403)

    def test_a_mac_that_joined_tailscale_again_is_not_two_macs(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        for device in (self.MAC, self.OTHER):
            self.post("/api/check-in", device, name="Studio", agent="Ada's agent", takes=True)
            self.assertEqual(self.tell_asked(device)[0], 200)
        macs = page.load("macs.json", {})
        macs[self.MAC]["at"] -= 2 * 86400000
        self.put("macs.json", macs)
        self.assertEqual([m["to"] for m in self.asked_for()], [self.OTHER])

    def test_a_new_owner_never_reads_what_the_last_one_asked(self):
        new = "new@example.com"
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        self.assertEqual(self.tell_asked()[0], 200)
        self.put("config.json", {"owner": new})
        self.assertEqual(page.asked_for(), {"macs": []})
        self.check_in(self.OTHER, "Studio B")
        self.assertEqual(self.tell_asked(self.OTHER, {"Tailscale-User-Login": new})[0], 200)
        self.assertEqual([m["mac"] for m in page.asked_for()["macs"] if m["asks"]], ["Studio B"])
        self.assertNotIn(self.MAC, page.load("asked.json", {}), "nor is it kept")

    def test_it_waits_for_its_mac_and_is_answered_there(self):
        self.assertEqual(self.send(), (200, {"ok": True}))
        self.assertEqual(self.send(), (200, {"ok": True}), "sent again after a lost reply")
        self.assertEqual([row["passed"] for row in self.said()], ["Ada’s agent hasn’t got this yet"])
        self.assertEqual(self.check_in(self.OTHER, "Studio B"), [], "another Mac never gets it")
        for _ in range(2):  # given again until that Mac says its agent has it
            [got] = self.check_in()
            self.assertEqual({k: got[k] for k in ("id", "text", "about", "by")}, {"id": self.ID, "text": "It's slow.\nLook?", "about": "Studio", "by": "Adá Example"})
        self.assertEqual(self.said()[0]["passed"], "Ada’s agent may not have this yet", "handed over isn't had")
        for wrong in (self.OTHER, "100.64.0.2"):
            self.assertEqual(self.post("/api/mail", wrong, message=self.ID)[0], 404)
            self.assertEqual(self.post("/api/mail", wrong, message=self.ID, id="b" * 32, text="Not me")[0], 404)
        self.assertEqual(self.post("/api/mail", self.MAC, message=self.ID)[0], 200)
        self.assertEqual((self.said()[0]["passed"], self.check_in()), ("Ada’s agent has it", []))
        for answer, new in (("b", True), ("b", False), ("c", True)):
            self.assertEqual(self.post("/api/mail", self.MAC, message=self.ID, id=answer * 32, text="Done " + answer), (200, {"ok": True, "new": new}))
        self.assertEqual([(row["from"], row.get("who"), row["text"]) for row in self.said()], [("me", "Ada’s agent", "It's slow.\nLook?"), ("agent", "Ada’s agent", "Done b"), ("agent", "Ada’s agent", "Done c")])
        self.assertEqual(self.rang, [("answer", "b" * 32), ("answer", "c" * 32)], "one notification for each")
        self.assertEqual(self.told, [], "and the agent here never had any of it")
        self.assertEqual(self.post("/api/mail", self.MAC, message=self.ID, id="nope", text="x")[0], 400)
        self.assertEqual(self.ask("POST", "/api/mail", json.dumps({"message": self.ID}), dict(ME, Origin="https://evil.example", **{"X-Forwarded-For": self.MAC}))[0], 403)

    def test_it_is_kept_while_the_kvm_restarts_and_the_mac_is_away(self):
        self.send()
        for minutes, more in ((5, ""), (180, ". Studio may need a look."), (60 * 72, ". Studio may need a look.")):
            self.later(minutes)
            self.assertEqual(self.said()[0]["passed"], "Ada’s agent hasn’t got this yet" + more)
        self.assertNotIn("quiet", self.said()[0], "builds up to 20 offer that Mac's window for it, where there is nothing to do")
        self.assertEqual([m["id"] for m in self.check_in()], [self.ID], "from the file, as after a restart")

    def test_a_message_for_a_mac_that_left_says_it_may_never_arrive(self):
        self.send()
        self.put("macs.json", {})
        self.assertEqual(self.said()[0]["passed"], "Ada’s agent may never get this, because Housesitter no longer hears from Studio.")

    def test_a_late_message_is_about_the_agent_and_names_its_mac_only_when_that_must_change(self):
        self.send()
        self.later(5)
        for word, words in (("Awake", ""),
                            ("Off", ". It will once Studio is turned on."),
                            ("Frozen", ". It will once Studio is restarted."),
                            ("Waiting for its password", ". It will once Studio is unlocked."),
                            ("Not answering", "")):
            now = int(time.time() * 1000)
            row = {"name": "Studio", "kind": None, "agent": "Ada's agent", "word": word, "tone": "good" if word == "Awake" else "bad", "note": None, "at": now, "since": None}
            self.put("kvms.json", {"kvm-b.home.ts.net": {"mac": row, "read": now, "listed": now, "online": True}})
            self.assertEqual(self.said()[0]["passed"], "Ada’s agent hasn’t got this yet" + words)
        row.update(word="Off", agent="Grace")
        self.put("kvms.json", {"kvm-b.home.ts.net": {"mac": row, "read": now, "listed": now, "online": True}})
        self.assertNotIn("Studio", self.said()[0]["passed"], "a KVM's Mac with another agent is another Mac")
        row.update(agent="Ada's agent")
        self.put("kvms.json", {"kvm-b.home.ts.net": {"mac": row, "read": now, "listed": now, "online": True}})
        self.check_in()
        self.later(5)
        self.assertEqual(self.said()[0]["passed"], "Ada’s agent may not have this yet. It will once Studio is turned on.", "its Mac collected it, then went quiet")

    def test_an_agent_without_a_name_is_still_not_a_mac(self):
        self.post("/api/check-in", self.MAC, name="Studio", takes=True)
        self.send()
        self.assertEqual(self.said()[0]["passed"], "The agent on Studio hasn’t got this yet")
        self.post("/api/check-in", self.MAC, name="Studio", takes=False)
        self.assertEqual(self.send("b" * 32)[1]["error"], "No agent on Studio gets messages from the app, so nobody got this.")

    def test_a_mac_that_joined_tailscale_again_gets_what_waited(self):
        self.send()
        self.later(5)
        self.assertEqual(self.check_in(self.OTHER), [], "for a day it may be a second Mac")
        self.assertEqual(self.said()[0]["passed"], "Ada’s agent may never get this, because more than one Mac is called Studio.")
        self.later(60 * 25)
        self.post("/api/check-in", "100.64.0.7", name="Studio", agent="Grace", takes=True)
        self.assertEqual(page.due("100.64.0.7"), [], "never another agent's Mac")
        self.assertEqual([m["id"] for m in self.check_in(self.OTHER)], [self.ID])
        self.assertEqual(self.post("/api/mail", self.OTHER, message=self.ID, id="b" * 32, text="Done")[0], 200)
        self.assertEqual(self.said()[0]["passed"], "Ada’s agent has it")

    def test_a_laptop_back_at_a_new_address_after_a_month_still_gets_it_and_can_answer(self):
        self.post("/api/check-in", self.MAC, name="Studio", agent="Ada's agent", takes=True, sleeps=True)
        self.send()
        self.send("b" * 32)
        self.post("/api/mail", self.MAC, message="b" * 32)
        self.check_in(self.OTHER)
        self.assertEqual(self.post("/api/mail", self.OTHER, message="b" * 32, id="c" * 32, text="Done")[0], 200, "at once, from the new address")
        self.assertEqual(self.post("/api/mail", self.OTHER, message=self.ID, id="d" * 32, text="Done")[0], 404, "but not one it never had")
        self.later(60 * 24 * 31)
        self.assertEqual([m["id"] for m in self.check_in(self.OTHER)], [self.ID], "and never again the one its agent has")

    def test_a_new_mac_with_a_renamed_ones_old_name_gets_none_of_its_messages(self):
        self.send()
        self.check_in(name="Studio old")
        self.assertEqual(self.check_in(self.OTHER), [])
        self.assertEqual([m["id"] for m in self.check_in(name="Studio old")], [self.ID])

    def test_it_can_be_taken_back_and_says_when_it_may_have_been_seen(self):
        self.send()
        self.assertEqual(self.post("/api/talk", take_back=self.ID), (200, {"unseen": True}))
        self.assertEqual((self.said()[0]["passed"], self.said()[0]["back"], self.check_in()), ("Taken back", False, []))
        self.send("b" * 32)
        self.check_in()
        self.assertEqual(self.post("/api/talk", take_back="b" * 32), (200, {"unseen": False}))
        self.assertEqual((self.said()[1]["passed"], self.check_in()), ("Taken back, but Ada’s agent may have seen it", []))
        self.post("/api/mail", self.MAC, message="b" * 32)
        self.assertEqual(self.said()[1]["passed"], "Taken back, but Ada’s agent has it")
        self.send("c" * 32)
        self.post("/api/mail", self.MAC, message="c" * 32)
        self.assertEqual((self.post("/api/talk", take_back="c" * 32)[1], self.said()[2]["passed"]), ({"unseen": False}, "Ada’s agent has it"), "too late")
        self.assertEqual(self.post("/api/talk", cancel="d" * 32), (200, {"sent": False}))
        self.assertEqual(self.send("d" * 32)[0], 410, "one the phone gave up on never goes")
        self.assertEqual(self.post("/api/talk", cancel="c" * 32), (200, {"sent": True}))

    def test_two_macs_with_one_name_are_told_apart_by_you(self):
        self.post("/api/check-in", self.OTHER, name="Studio", agent="Grace", takes=True)
        code, asked = self.send()
        self.assertEqual((code, sorted(w["to"] for w in asked["which"])), (409, [self.OTHER, self.MAC]))
        self.assertEqual((self.said(), self.told), ([], []), "nothing went to either")
        self.assertEqual(self.send(to="100.64.0.77")[0], 409)
        self.assertEqual(self.send(to=self.OTHER)[0], 200)
        self.assertEqual((self.check_in(), [m["id"] for m in page.due(self.OTHER)]), ([], [self.ID]))

    def test_a_mac_that_takes_none_says_so_and_this_kvms_own_goes_to_the_agent_here(self):
        self.check_in(takes=False)
        self.assertEqual(self.send()[0], 409)
        self.assertIn("Ada’s agent can’t get messages from the app", self.send()[1]["error"])
        self.post("/api/check-in", "100.64.0.7", name="Mac mini", agent=page.own_mac(0)["agent"], takes=True)
        self.assertEqual(self.send(about="Mac mini")[0], 200)
        self.assertEqual(([t[0] for t in self.told], page.mail()), (["It's slow.\nLook?"], []))

    def test_leave_given_to_the_agent_here_sends_it_no_message(self):
        with patch.object(page.Agent, "ask", lambda *a, **k: {}, create=True):
            self.assertEqual(self.post("/api/talk", ask="r1", allow=True), (200, {"ok": True}))
        self.assertEqual((self.told, page.mail()), ([], []))

    def test_twins_with_a_kvm_never_get_each_others_messages(self):
        own = page.own_mac(0)
        self.check_in("100.64.0.7", own["name"])  # another Mac, with this KVM's Mac's name and another agent
        code, asked = self.send(about=own["name"])
        self.assertEqual((code, sorted(w["to"] for w in asked["which"])), (409, ["100.64.0.7", "own"]))
        self.post("/api/check-in", "100.64.0.6", name=own["name"], agent=own["agent"], takes=True)  # this KVM's own Mac
        self.assertEqual(sorted(w["to"] for w in self.send(about=own["name"])[1]["which"]), ["100.64.0.7", "own"], "listed once")
        now = int(time.time() * 1000)
        self.put("kvms.json", {"kvm-b.home.ts.net": {"mac": {"name": "Studio", "agent": "Ada's agent", "word": "Awake", "tone": "good", "note": None}, "read": now, "listed": now, "online": True}})
        self.assertEqual(self.send("a" * 32)[0], 200, "one Mac, known by its KVM and by itself")
        self.post("/api/check-in", self.OTHER, name="Studio", agent="Grace", takes=True)
        self.assertEqual(sorted(w["to"] for w in self.send("b" * 32)[1]["which"]), [self.OTHER, self.MAC])
        self.assertEqual(self.send("b" * 32, to="100.64.0.77")[0], 409, "one that is gone is not swapped for its twin")
        self.assertEqual(self.told, [])

    def test_a_message_for_the_agent_that_has_a_part_reaches_it_on_this_kvms_own_mac_too(self):
        own, device = page.own_mac(0), "100.64.0.6"
        self.post("/api/check-in", device, name=own["name"], agent=own["agent"], takes=True)
        self.assertEqual(self.send(about=own["name"], to=device), (200, {"ok": True}))
        self.assertEqual((self.told, [m["to"] for m in page.mail()]), ([], [device]))

    def test_twins_that_nothing_tells_apart_get_nothing_and_a_new_address_is_no_twin(self):
        self.check_in(self.OTHER)
        self.assertIn("can’t be told apart", self.send()[1]["error"])
        self.later(60 * 23)
        self.check_in(self.OTHER)
        self.assertIn("can’t be told apart", self.send()[1]["error"], "it may be off for the night")
        self.later(60 * 25)
        self.check_in(self.OTHER)
        self.post("/api/check-in", self.MAC, name="Studio", agent="Ada's agent", takes=True, sleeps=True)
        self.later(60 * 25)
        self.check_in(self.OTHER)
        self.assertIn("can’t be told apart", self.send()[1]["error"], "a laptop may be away for days")
        self.check_in()
        self.later(60 * 25)
        self.check_in(self.OTHER)
        self.assertEqual(self.send()[0], 200)
        self.assertEqual([m["to"] for m in page.mail()], [self.OTHER])

    def test_no_waiting_message_is_dropped_for_newer_ones(self):
        ids = ["%032x" % i for i in range(160)]
        for turn in ids[:120]:
            self.send(turn)
            self.post("/api/mail", self.MAC, message=turn)
        self.assertEqual(len(page.mail()), 120, "each may still be answered")
        for turn in ids[:120]:
            self.assertEqual(self.post("/api/mail", self.MAC, message=turn, id=turn, text="Done")[0], 200)
        self.assertEqual([m["id"] for m in page.mail()], ids[20:120])
        self.assertEqual({self.send(turn)[0] for turn in ids[120:]}, {200})
        self.assertEqual([self.send("%032x" % (200 + i))[0] for i in range(11)], [200] * 10 + [409])
        self.assertEqual(len(self.check_in()), 50)

    def test_what_a_mac_says_now_is_what_you_read(self):
        self.send()
        self.check_in(takes=False)
        self.assertEqual(self.said()[0]["passed"], "Ada’s agent no longer gets messages from the app, and doesn’t have this.")
        self.assertEqual(self.send("b" * 32, message="a\0b")[0], 400, "no program takes that as its input")

    def test_answers_from_other_macs_are_read_while_the_agent_here_is_down(self):
        self.send()
        self.post("/api/mail", self.MAC, message=self.ID, id="b" * 32, text="Done")
        for error in (OSError("no agent"), ValueError("it said no")):
            with patch.object(page, "recent", side_effect=error):
                self.assertEqual([row["text"] for row in self.said()], ["It's slow.\nLook?", "Done", "Housesitter isn’t answering just now, so some of its messages may be missing here."])
        page.mail(lambda kept: [])
        with patch.object(page, "recent", side_effect=OSError("no agent")):
            self.assertRaises(OSError, page.conversation)

    def test_a_message_sent_again_stays_with_the_agent_it_was_for(self):
        self.send()
        self.put("macs.json", {})
        self.assertEqual(self.send(), (200, {"ok": True}))
        self.assertEqual(self.told, [])


class Shared(unittest.TestCase):
    def test_when_tailscale_will_not_share_the_page_the_log_says_why(self):
        def run(result):
            def go(*a, **k):
                if isinstance(result, Exception):
                    raise result
                return result
            return go
        done = page.subprocess.CompletedProcess
        self.assertIsNone(page.share(run(done([], 0, b""))))
        self.assertEqual(page.share(run(done([], 1, b"denied\n"))), "denied")
        self.assertIn("https://login", page.share(run(page.subprocess.TimeoutExpired([], 30, output=b"To enable, visit: https://login.example"))))
        self.assertIn("tailscale", page.share(run(FileNotFoundError("no tailscale"))))


class KeptBySitter(PageCase):
    def test_the_sitter_starts_the_page_once_and_again_when_it_ends(self):
        started, told, folder = [], [], os.path.join(ROOT, "device")
        sitter.HOME = page.HOME

        class Proc:
            code = None

            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdin.close = lambda: told.append(json.loads(self.stdin.getvalue()))

            def poll(self):
                return self.code

        def popen(argv, **kw):
            started.append(argv)
            return Proc()
        p = sitter.keep_page(None, None, folder, popen)
        self.assertIs(sitter.keep_page(p, None, folder, popen), p)
        p.code = 1
        self.assertIsNot(sitter.keep_page(p, None, folder, popen), p)
        self.assertEqual([a[1] for a in started], [os.path.join(folder, "page.py")] * 2)
        self.assertIsNone(sitter.keep_page(None, None, page.HOME, popen), "a KVM without the page keeps watching")


if __name__ == "__main__":
    unittest.main()
