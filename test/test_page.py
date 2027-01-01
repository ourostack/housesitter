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
from fake_v2 import FakeV2  # noqa: E402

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
    ID = "11111111-1111-4111-8111-111111111111"
    OTHER_ID = "22222222-2222-4222-8222-222222222222"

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

    def test_a_rejoined_mac_has_only_its_new_health_reading_even_after_the_old_one_goes_quiet(self):
        for device, when, problems in (("old", NOW, ["disk 3 GB free"]), ("new", NOW + 60000, [])):
            self.assertIsNone(page.check_in({"name": "Studio", "agent": "Ada", "problems": problems}, device, when))
        for when in (NOW + 60000, NOW + page.QUIET_MS + 60000):
            self.assertEqual([(m["name"], m["at"], m["word"]) for m in page.other_macs(when)],
                             [("Studio", NOW + 60000, "Awake")])
        self.assertEqual(set(page.load("macs.json", {})), {"old", "new"}, "a later check-in can prove they are distinct")
        page.check_in({"name": "Studio", "agent": "Ada"}, "old", NOW + 120000)
        self.assertEqual(len(page.other_macs(NOW + 120000)), 2)

    def test_distinct_same_name_macs_keep_their_health_when_their_evidence_overlaps(self):
        for device, when in (("one", NOW), ("two", NOW + 60000), ("one", NOW + 120000)):
            page.check_in({"name": "Studio", "agent": "Ada"}, device, when)
        self.assertEqual(len(page.other_macs(NOW + 120000)), 2)
        late = NOW + page.QUIET_MS + 120001
        page.check_in({"name": "Studio", "agent": "Ada"}, "two", late)
        self.assertEqual(sorted(m["word"] for m in page.other_macs(late)), ["Awake", "Not answering"])
        page.check_in({"name": "Studio", "agent": "Bea"}, "three", late + 1)
        self.assertEqual(len(page.other_macs(late + 1)), 3)

    def test_only_an_admitted_current_owners_list_proves_overlapping_presence_without_refreshing_health(self):
        self.put("config.json", {"owner": "ada@example.com"})
        for takes, owner, expected in ((True, "ada@example.com", 2), (False, "ada@example.com", 1), (True, "former@example.com", 1)):
            with self.subTest(takes=takes, owner=owner):
                self.put("macs.json", {})
                page.check_in({"name": "Studio", "agent": "Ada", "takes": takes}, "old", NOW, owner=True)
                page.check_in({"name": "Studio", "agent": "Ada", "takes": True}, "new", NOW + 60000, owner=True)
                self.put("asked.json", {"old": {"for": owner}})
                self.put("asked-at.json", {"old": NOW + 120000})
                rows = page.other_macs(NOW + page.QUIET_MS + 60000)
                self.assertEqual(len(rows), expected)
                if expected == 2:
                    self.assertEqual(rows[0]["word"], "Not answering", "a list is evidence of presence, not a health reading")

    def test_equal_times_and_unknown_legacy_first_seen_times_do_not_hide_distinct_macs(self):
        page.check_in({"name": "Studio"}, "one", NOW)
        page.check_in({"name": "Studio"}, "two", NOW)
        self.assertEqual(len(page.other_macs(NOW)), 2)
        known = page.load("macs.json", {})
        del known["one"]["since"]
        known["two"]["since"] = 0
        self.put("macs.json", known)
        self.assertEqual(len(page.other_macs(NOW)), 2)
        page.check_in({"name": "Studio"}, "new", NOW + 1)
        self.assertEqual([m["at"] for m in page.other_macs(NOW + 1)], [NOW + 1])

    def test_a_list_only_arrival_does_not_erase_the_last_health_reading(self):
        for mac_id in (None, self.ID):
            with self.subTest(mac_id=mac_id):
                self.put("macs.json", {})
                body = {"name": "Studio", "agent": "Ada", "takes": True, "mac_id": mac_id}
                page.check_in(body, "old", NOW, owner=True)
                page.check_in(body, "new", NOW + 60000, owner=True, asked_only=True)
                self.assertEqual([m["at"] for m in page.other_macs(NOW + 60000)], [NOW])

    def test_known_identities_distinguish_sequential_twins_and_a_later_rejoin_even_when_renamed(self):
        body = {"name": "Studio", "agent": "Ada", "mac_id": self.ID}
        page.check_in(body, "one", NOW)
        page.check_in(dict(body, mac_id=self.OTHER_ID, sleeps=True), "two", NOW + 60000)
        self.assertEqual(len(page.other_macs(NOW + 60000)), 2, "different identities need no overlapping heartbeat")
        page.check_in(dict(body, name="Workshop", agent="Bea"), "three", NOW + 120000)
        self.assertEqual([(m["name"], m["at"]) for m in page.other_macs(NOW + 120000)], [("Studio", NOW + 60000), ("Workshop", NOW + 120000)])
        self.assertNotIn("mac_id", page.other_macs(NOW + 120000)[0])
        page.check_in({"name": "Workshop", "agent": "Bea"}, "three", NOW + 180000)
        self.assertEqual(page.load("macs.json", {})["three"]["mac_id"], self.ID, "an older client on the same address keeps its identity")
        self.assertEqual(len(page.other_macs(NOW + 180000)), 2)

    def test_a_bad_identity_is_refused_without_changing_the_health_store(self):
        for value in ("", 1, "ABCDEFAB-ABCD-4ABC-8ABC-ABCDEFABCDEF", "../mac", "00000000-0000-0000-0000-000000000000"):
            with self.subTest(value=value):
                self.assertIsNotNone(page.check_in({"name": "Studio", "mac_id": value}, "one", NOW))
                self.assertEqual(page.load("macs.json", {}), {})

    def test_a_delayed_old_address_list_cannot_restore_its_stale_health(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        body = {"name": "Studio", "agent": "Ada", "takes": True, "mac_id": self.ID}
        page.check_in(body, "old", NOW, owner=True)
        page.check_in(body, "new", NOW + 60000, owner=True)
        self.assertIsNone(page.hear_asked({"agent": "Ada", "asks": [], "leave": []}, "old", NOW + 70000))
        self.assertEqual([(m["at"], m["word"]) for m in page.other_macs(NOW + page.QUIET_MS + 60000)], [(NOW + 60000, "Awake")])

    def test_departure_retires_all_addresses_of_that_identity_without_removing_its_twin(self):
        body = {"name": "Studio", "agent": "Ada", "mac_id": self.ID}
        page.check_in(body, "old", NOW)
        page.check_in(dict(body, mac_id=self.OTHER_ID), "twin", NOW)
        page.check_in(body, "new", NOW + 60000)
        page.check_in(dict(body, gone=True), "new", NOW + 120000)
        self.assertEqual(set(page.load("macs.json", {})), {"twin"})
        self.assertEqual([m["at"] for m in page.other_macs(NOW + 120000)], [NOW])

    def test_address_reuse_by_another_identity_cannot_inherit_health_or_asked_words(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        body = {"name": "Studio", "agent": "Ada", "takes": True, "mac_id": self.ID}
        cases = ((True, 120000, False), (False, 120000, False), (True, page.GONE_MS, False), (False, page.GONE_MS, False),
                 (True, page.GONE_MS + 1, True), (False, page.GONE_MS + 1, True))
        for asked_only, offset, pruned in cases:
            with self.subTest(asked_only=asked_only, offset=offset, pruned=pruned):
                self.put("macs.json", {})
                self.put("asked.json", {})
                self.put("asked-at.json", {})
                page.check_in(body, "old", NOW, owner=True)
                page.hear_asked(Asked.ASKED, "old", NOW)
                self.put("asked-at.json", {"old": NOW, "old machine": NOW})
                page.check_in(body, "new", NOW + 60000, owner=True)
                if pruned:
                    page.check_in({"name": "Attic"}, "unrelated", NOW + page.GONE_MS)
                page.check_in(dict(body, name="Workshop", agent="Bea", mac_id=self.OTHER_ID), "old", NOW + offset, owner=True, asked_only=asked_only)
                old = page.load("macs.json", {})["old"]
                self.assertEqual((old["name"], old["since"], old["at"]), ("Workshop", NOW + offset, 0 if asked_only else NOW + offset))
                self.assertNotIn("old", page.load("asked.json", {}))
                self.assertNotIn("old", page.load("asked-at.json", {}))
                self.assertNotIn("old machine", page.load("asked-at.json", {}))
                studios = [m for m in page.other_macs(NOW + page.QUIET_MS + 60000) if m["name"] == "Studio"]
                self.assertEqual([(m["at"], m["word"]) for m in studios], [(NOW + 60000, "Awake")])

    def test_same_name_twins_are_not_both_swallowed_by_an_ambiguous_kvm_name(self):
        self.put("config.json", {"about": {"name": "Studio"}})
        for device, mac_id in (("one", self.ID), ("two", self.OTHER_ID)):
            page.check_in({"name": "Studio", "mac_id": mac_id}, device, NOW)
        self.assertEqual(len(page.macs(NOW)), 3, "keep the KVM and both check-ins when nothing says which Mac it watches")

    def test_this_kvms_own_mac_has_one_row_with_what_the_mac_says_is_wrong(self):
        page.check_in({"name": "Mac mini", "problems": ["disk 3 GB free"]}, "m", NOW)
        self.assertEqual([(m["name"], m["word"], m["note"]) for m in page.macs(NOW)], [("Mac mini", "Needs a look", "Disk 3 GB free.")])
        self.see("hung")
        self.assertEqual([m["word"] for m in page.macs(NOW)], ["Frozen"])

    def test_a_character_this_python_does_not_know_costs_no_check_in(self):
        # U+1FAE9 is newer than Python 3.12, and U+0378 is in no Unicode yet: each is any character added later.
        for c in ("\U0001fae0", "\U0001fae9", "\u0378", "\u200e", "\u00a0"):
            said = {"name": "Studio " + c + "x", "agent": "Birch" + c + "x", "problems": [c + "Melt is waiting"]}
            self.assertIsNone(page.check_in(said, "s", NOW), ascii(c))
            self.assertEqual(page.load("macs.json", {})["s"]["problems"], said["problems"])
            self.assertIsNone(page.hear_asked({"agent": said["agent"], "asks": [], "leave": []}, "s", NOW), ascii(c))
        for c in ("\n", "\u2028", "\x1b", "\ud83d"):
            self.assertIsNotNone(page.check_in({"name": "Studio", "problems": ["two" + c + "lines"]}, "s", NOW), ascii(c))

    def test_a_mac_whose_name_was_cleaned_for_older_kvms_is_one_row_with_its_kvm(self):
        for own, clean in (("The Work\u00a0shop\u200e", "The Work shop"), ("\u0378 Studio", "Studio"), ("\uf8ff Studio", "Studio"), ("x" * 75, "x" * 64)):
            self.put("config.json", {"name": "mini", "about": {"name": own, "kind": "work", "agent": "Birch\u200e"}})
            page.check_in({"name": clean, "full": {"name": own, "agent": "Birch\u200e"}, "agent": "Birch", "display_names": ["Shop"], "problems": ["disk 3 GB free"]}, "m", NOW)
            page.check_in({"name": clean, "full": {"name": "two\nlines"}}, "n", NOW)
            self.assertEqual([(m["name"], m["word"], m.get("display_names")) for m in page.macs(NOW)], [(own, "Needs a look", ["Shop"]), (clean, "Awake", None)])

    def test_a_line_with_nothing_to_read_in_it_is_not_one(self):
        self.assertEqual([page.line(v, 64) for v in ("\u200b", " ", "\u00a0\u200e", "\u200bx", "\uf8ff")], [False, True, False, True, True])
        self.assertIsNone(page.check_in({"name": "Studio", "agent": " ", "problems": ["disk 3 GB free"]}, "s", NOW), "an older Mac says this")
        self.assertIsNone(page.check_in({"name": " ", "problems": ["disk 3 GB free"]}, "t", NOW))
        self.assertEqual([(m["name"], m["agent"]) for m in page.load("macs.json", {}).values() if m["problems"] == ["disk 3 GB free"]], [("Studio", None), ("A Mac with no name", None)])

    def test_memory_usage_stays_visible_without_replacing_the_kvms_status(self):
        problems = ["macOS's box saying that memory ran out is open on its screen", "most memory now: copilot 24.0 GB, claude 6.0 GB"]
        for state in ("healthy", "degraded", "hung", "unknown"):
            self.see(state)
            self.assertIsNone(page.check_in({"name": "Mac mini", "problems": problems}, "m", NOW))
            own, = page.macs(NOW)
            self.assertIn("Most memory now: copilot 24.0 GB, claude 6.0 GB.", own["note"])
            if state != "healthy":
                word, tone, note = page.WORDS[state]
                self.assertEqual((own["word"], own["tone"]), (word, tone))
                self.assertTrue(own["note"].startswith(note))
        self.see("healthy", at=NOW - 6 * 60000)
        own, = page.macs(NOW)
        self.assertIn("Most memory now:", own["note"])
        self.assertIn("stopped looking", own["note"])
        self.assertEqual(own["word"], "No news")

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

    def test_what_may_have_been_sent_elsewhere_is_held_until_a_phone_settles_it(self):
        a, b, c, begun = "a" * 32, "b" * 32, "c" * 32, []
        moves = [{"id": i, "text": "hi", "about": None, "at": "2026-12-28T09:59:00Z", "moves": True} for i in (a, b)]
        stays = {"id": c, "text": "hi", "about": None, "at": "2026-12-28T09:59:00Z"}

        def stopped(seconds, kept):
            self.put("waiting.json", kept)
            os.utime(os.path.join(page.HOME, "waiting.json"), (time.time() - seconds,) * 2)
            del begun[:]
            page.hold_left()
            page.next_up()
            return begun
        with patch.object(page, "Agent", MagicMock()), patch.object(page, "recent", lambda line: {"events": [], "lastSequence": 0}), patch.object(page, "offline", lambda: False), \
                patch.object(page, "begin", lambda text, turn, *x: begun.append(turn)):
            self.assertEqual(stopped(2, moves), [a], "a restart")
            self.assertEqual(stopped(-600, moves), [], "its clock went back")
            self.assertEqual(stopped(600, moves + [stays]), [c], "one that only this KVM was sent goes on by itself, past those held")
            self.assertEqual([row.get("held") for row in page.conversation()["said"]], [True, True])
            page.next_up()
            self.assertEqual(begun, [c], "reading releases nothing")
            self.assertEqual(page.say({"text": "new", "id": "d" * 32, "moves": True})[0], 200)
            self.assertEqual(begun, [c, "d" * 32], "and holds up nothing new")
            self.assertEqual(page.say({"cancel": a, "moved": True}), (200, {"sent": False}))
            self.assertEqual(page.say({"go": b})[0], 200)
            self.assertEqual((begun[2:], page.waiting()), ([b], []))
            self.assertEqual(page.say({"text": "hi", "id": a})[0], 410, "late, and refused")

            with patch.object(page, "offline", lambda: True):
                self.assertEqual(stopped(0, moves + [stays]), [c], "its network went while they waited")
                self.assertEqual([w.get("held") for w in page.waiting()], [True, True])

    def test_only_a_message_the_agent_never_had_is_given_back(self):
        a, b, c = "a" * 32, "b" * 32, "c" * 32
        row = {"text": "hi", "about": None, "at": "2026-12-28T09:59:00Z", "moves": True}
        back = lambda turn: page.say({"cancel": turn, "moved": True})
        self.addCleanup(page.TALKING.clear)
        with patch.object(page, "Agent", MagicMock()), patch.object(page, "recent", lambda line: {"events": [], "lastSequence": 0}):
            page.TALKING.add(c)
            self.put("waiting.json", [dict(row, id=a, given=c, told=[]), dict(row, id=b)])
            self.assertEqual((back(c), back(a), back(b)), ((200, {"sent": True}), (200, {"sent": True}), (200, {"sent": False})))
            self.assertEqual([w["id"] for w in page.waiting()], [a])
            with patch.object(page, "Agent", side_effect=AssertionError("it has said so already")):
                self.assertEqual(back(b), (200, {"sent": False}))
            with page.TELLING:  # the agent is slow to take another
                self.assertEqual(back("9" * 32), (200, {"sent": False}), "it was never told this one")
                page.claim("8" * 32)
                self.assertEqual(back("8" * 32)[0], 503, "one is on its way to the agent: ask again")
            self.assertFalse(page.claim("9" * 32), "and it never will be")
            for at, sent in (("2020-01-01T00:00:00Z", False), ("2999-01-01T00:00:00Z", True)):
                page.claim("7" * 32)
                with patch.object(page, "recent", lambda line: {"events": [{"occurredAt": at, "turnId": "x"}], "lastSequence": 900}):
                    self.assertEqual(back("7" * 32), (200, {"sent": sent}), "it isn't in the record" if not sent else "the record starts after it")
                page.save("cancelled.json", [])
            page.save("begun.json", {"7" * 32: "1970-01-01T00:00:00Z"})  # it had no clock, and all of the record is here
            with patch.object(page, "recent", lambda line: {"events": [{"occurredAt": "2026-12-28T10:00:00Z", "turnId": "x"}], "lastSequence": 1}):
                self.assertEqual(back("7" * 32), (200, {"sent": False}))
            d = "e" * 32
            self.put("waiting.json", [dict(row, id=d)])
            self.assertEqual((page.say({"go": d}), page.say({"go": b})), ((200, {"ok": True, "has": True}), (200, {"ok": True, "has": False})))
            self.assertEqual(back(d), (200, {"sent": True}), "its phone left it to this KVM, so no other phone moves it")
            self.assertEqual(page.held(page.waiting()), page.waiting(), "and it answers alone after a restart")
        page.TALKING.clear()
        with patch.object(page, "Agent", side_effect=OSError("the agent is down")):
            self.put("begun.json", {c: "2026-12-28T10:00:00Z"})
            self.assertEqual((back(c), back("d" * 32)), ((200, {"sent": True}), (200, {"sent": False})), "it may have acted on the one it began")

    def test_a_message_left_here_while_the_agent_was_asked_about_it_is_kept(self):
        turn, line, gone = "a" * 32, MagicMock(), []

        def ask(method, **more):
            if not gone:
                gone.append(page.go(turn))
            return {"events": [], "lastSequence": 0}
        line.ask, line.__enter__.return_value = ask, line
        self.put("waiting.json", [{"id": turn, "text": "hi", "about": None, "at": "2026-12-28T09:59:00Z", "moves": True}])
        page.claim(turn)
        with patch.object(page, "Agent", lambda: line), patch.object(page, "next_up", lambda: None):
            self.assertEqual(page.say({"cancel": turn, "moved": True}), (200, {"sent": True}))
        self.assertEqual((gone, [w["id"] for w in page.waiting()]), ([True], [turn]))

    def test_a_message_whose_receipt_was_lost_is_not_given_back(self):
        turn, line = "a" * 32, MagicMock()
        back = lambda: page.say({"cancel": turn, "moved": True})
        self.addCleanup(page.TALKING.clear)
        line.__enter__.return_value = line
        with patch.object(page, "Agent", lambda: line), patch.object(page, "recent", lambda line: {"events": [], "lastSequence": 0}), patch.object(page, "next_up", lambda: None):
            for answer, sent in ((OSError("timed out"), True), (page.Refused("no"), False), ({"accepted": False}, False)):
                page.save("cancelled.json", [])
                self.put("waiting.json", [])
                page.TALKING.add("b" * 32)
                line.ask = MagicMock(side_effect=[answer])
                self.assertEqual(page.say({"text": "hi", "id": turn, "moves": True})[0], 200)
                self.assertEqual(back(), (200, {"sent": sent}), repr(answer))
            page.TALKING.clear()
            page.save("cancelled.json", [])
            page.unclaim(turn)
            page.add(line, {"id": turn, "text": "hi", "about": None})
            self.assertNotIn(turn, page.load("begun.json", {}), "the turn had ended, so the agent was told nothing")

    def test_what_was_begun_outlasts_a_power_cut_when_another_is_refused(self):
        begun, refused, order, replace = "a" * 32, "b" * 32, [], os.replace
        page.claim(begun)
        page.claim(refused)
        with patch.object(page.os, "fsync", side_effect=lambda f: order.append("sync")), patch.object(page.os, "replace", side_effect=lambda *a: (order.append("replace"), replace(*a))):
            page.unclaim(refused)
        self.assertEqual(order[:2], ["sync", "replace"])
        self.assertEqual(list(page.load("begun.json", {})), [begun])

    def test_a_message_given_back_holds_up_none_behind_it(self):
        a, b, began = "a" * 32, "b" * 32, []
        self.put("waiting.json", [{"id": i, "text": "hi", "about": None, "at": "2026-12-28T09:59:00Z", "moves": True} for i in (a, b)])
        with patch.object(page, "offline", lambda: False), patch.object(page, "begin", lambda text, turn, *x: began.append(turn) or (page.refuse(a) or False if turn == a else None)):
            page.next_up()
        self.assertEqual((began, page.waiting()), ([a, b], []))

    def test_a_message_given_back_while_the_agent_was_asked_about_it_never_starts(self):
        turn, line = "a" * 32, MagicMock()

        def ask(method, **more):
            if method == "session.load":
                self.assertEqual(page.say({"cancel": turn, "moved": True}), (200, {"sent": False}))
                return {"events": [], "lastSequence": 0}
            self.assertNotIn(method, ("turn.start", "turn.say"))
        line.ask, line.__enter__.return_value = ask, line
        self.addCleanup(page.TALKING.clear)
        with patch.object(page, "Agent", lambda: line), patch.object(page, "next_up", lambda: None):
            self.assertEqual(page.say({"text": "hi", "id": turn, "moves": True})[0], 410)
            page.save("cancelled.json", [])
            page.TALKING.add("b" * 32)
            self.assertEqual(page.say({"text": "hi", "id": turn, "moves": True})[0], 410)
        self.assertEqual(page.waiting(), [])

    def test_a_message_that_was_stuck_here_does_not_start_after_the_phone_gave_up(self):
        with patch.object(page, "AWAY", -1), patch.object(page, "Agent", MagicMock()), patch.object(page, "begin") as begin:
            self.assertEqual(page.say({"text": "hi", "id": "a" * 32, "moves": True})[1].get("untaken"), True)
            begin.assert_not_called()
            self.assertEqual(page.say({"text": "hi", "id": "a" * 32})[0], 200)

    def test_a_message_whose_phone_has_hung_up_does_not_start(self):
        phone, connection = socket.socketpair()
        self.addCleanup(connection.close)
        left = lambda: page.Handler.left(MagicMock(connection=connection))
        with patch.object(page, "Agent", MagicMock()), patch.object(page, "begin") as begin:
            self.assertEqual(page.say({"text": "hi", "id": "a" * 32, "moves": True}, left)[0], 200)
            phone.close()
            self.assertEqual(page.say({"text": "hi", "id": "b" * 32, "moves": True}, left)[0], 503)
            begin.assert_called_once()

    def test_what_was_said_on_another_kvm_is_told_once_and_never_shown(self):
        before = [{"from": "me", "id": "c" * 32, "about": "Mac mini", "text": "is it\n\n[well]?"}, {"from": "agent", "id": "c" * 32, "text": "Yes."}]
        sent = []

        class Line:
            sock = MagicMock()

            def __enter__(self):
                return self

            def __exit__(self, *a):
                pass

            def ask(self, method, **more):
                if method in ("turn.start", "turn.say"):
                    sent.append(more["message"])
                return {"accepted": True, "events": [], "lastSequence": 0}

            def __iter__(self):
                threading.Event().wait()
        self.addCleanup(page.TALKING.clear)
        with patch.object(page, "Agent", Line):
            for bad in ("text", [7], [{"from": "app", "text": "x"}], [{"from": "me"}], [{"from": "me", "text": "x", "about": "two\nlines"}], before * 31):
                self.assertEqual(page.say({"before": bad})[0], 400, bad)
            self.assertEqual(page.say({"before": before, "more": 3})[0], 200)
            self.assertEqual(page.say({"text": "and now?", "id": "a" * 32, "about": "Mac mini"})[0], 200)
            page.say({"before": before + [{"from": "me", "text": "new"}]})
            for turn in "bd":
                self.assertEqual(page.say({"text": "and now?", "id": turn * 32, "about": "Mac mini"})[0], 200)
            self.assertEqual([("Yes." in x, "3 earlier messages are left out" in x, '"text": "new"' in x) for x in sent], [(True, True, False), (False, False, True), (False, False, False)])
            self.assertEqual([page.about_and_words(x) for x in sent], [("Mac mini", "and now?")] * 3)
            self.assertEqual(len(page.unheard()[0]), 1, "kept until the turn has read it, in case that is cut off")
        open_one = page.of_before([{"from": "me", "text": "restart it", "unanswered": "yes"}])
        self.assertIn("don't say it was done", page.asked("and now?", None, open_one))
        self.assertIn('"unanswered": true', page.asked("and now?", None, open_one))
        self.assertNotIn("unanswered", sent[0])
        page.keep_before([{"from": "me", "text": str(i)} for i in range(50)])
        page.keep_before([{"from": "me", "text": str(i)} for i in range(50, 100)])
        rows, more = page.unheard()
        self.assertEqual((len(rows), rows[-1]["text"], more), (60, "99", 41))

    def test_a_message_about_another_mac_says_whose_it_is_and_that_this_one_stays_alone(self):
        self.put("macs.json", {"100.64.0.9": {"at": NOW, "name": "Ada's [old] iMac", "kind": "personal", "agent": "Ada's agent", "problems": []}})
        for about, says, never in ((None, "The screen, keyboard and power your tools reach are Mac mini's.", "about"), ("Mac mini", "about “Mac mini”. You look after every Mac", "Do nothing"),
                                   ("Ada's [old] iMac", "Work on that one with mac_run, and do nothing to yours for this.", "Ada's agent")):
            heard = page.asked("tidy it up\n\n[please]", about)
            self.assertIn(says, heard)
            self.assertNotIn(never, heard.split("]\n\n")[0])
            self.assertEqual(page.about_and_words(heard), (about, "tidy it up\n\n[please]"), "the app gets back only the owner's words")
        self.assertEqual(page.about_and_words("About Mac mini: tidy it up"), ("Mac mini", "tidy it up"), "the app's first builds wrote it so")
        self.assertEqual(page.about_and_words("About lunch: soup"), (None, "About lunch: soup"))
        told = []
        with patch.object(page, "tell", lambda *a: told.append(a[:3:2]) or True):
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


class OneConversation(ServerCase):
    """Whichever Mac a message is about, the agent here gets it, and no other agent does."""
    ID = "11111111-2222-4333-8444-555555555555"

    def test_every_message_goes_to_the_agent_here_and_a_check_in_carries_none(self):
        told = []
        for device, name, agent in (("100.64.0.9", "Studio", "Ada's agent"), ("100.64.0.8", "Studio", "Grace"), ("100.64.0.7", "Garage", None)):
            page.check_in({"name": name, "agent": agent, "takes": True}, device)
        with patch.object(page, "tell", lambda *a: told.append(a) or True), patch.object(page, "may_control", lambda *a, **k: True):
            for about in ("Studio", "Garage", "Mac mini", "One that left", None):  # builds up to 27 call the words `message`, and two Macs may share a name
                body = json.dumps({"message": "It's slow.\nLook?", "about": about, "id": self.ID})
                self.assertEqual(self.ask("POST", "/api/talk", body, dict(ME, Origin="https://kvm-a.home.ts.net:8443", **{"X-Forwarded-Host": "kvm-a.home.ts.net:8443"}))[0], 200)
                self.assertEqual(told.pop()[:4], ("It's slow.\nLook?", self.ID, about, False))
        code, said, _ = self.ask("POST", "/api/check-in", json.dumps({"name": "Studio", "agent": "Grace", "takes": True}), dict(ME, **{"X-Forwarded-For": "100.64.0.8"}))
        self.assertEqual((code, json.loads(said)), (200, {"ok": True, "asked": False}))
        self.assertEqual(self.ask("POST", "/api/mail", json.dumps({"message": self.ID, "id": "b" * 32, "text": "Done"}), dict(ME, **{"X-Forwarded-For": "100.64.0.8"}))[0], 404, "no other agent can answer here")


class Jobs(ServerCase):
    """What Housesitter has another Mac do: given to that Mac's address, once."""
    MAC, OTHER, ID = "100.64.0.9", "100.64.0.8", "a" * 32

    def setUp(self):
        super().setUp()
        self.put("config.json", {"name": "mini", "owner": "ada@example.com"})
        for device, name in ((self.MAC, "Studio"), (self.OTHER, "Garage")):
            page.check_in({"name": name, "agent": "Ada"}, device, owner=True)
        p = patch.object(page, "job_for", lambda device, real=page.job_for: real(device, wait=0))
        p.start()
        self.addCleanup(p.stop)

    def leave(self, job=ID, to=MAC, ago=0):
        os.makedirs(os.path.join(page.HOME, "mac-jobs"), exist_ok=True)
        self.put("mac-jobs/%s.json" % job, {"id": job, "to": to, "command": "uptime", "timeout_sec": 5, "picture": None, "at": time.time() - ago})

    def ask_for(self, device, headers=ME, **body):
        code, out, _ = self.ask("POST", "/api/jobs", json.dumps(body), dict(headers, **{"X-Forwarded-For": device}))
        return code, json.loads(out)

    def test_a_job_goes_once_to_the_mac_it_is_for_and_only_that_mac_ends_it(self):
        self.leave()
        self.assertEqual(self.ask_for(self.OTHER), (200, {"job": None}))
        self.assertEqual(self.ask_for(self.MAC), (200, {"job": {"id": self.ID, "command": "uptime", "timeout_sec": 5, "picture": None}}))
        self.assertEqual(self.ask_for(self.MAC, id=self.ID, code=0)[0], 404, "nobody took it yet")
        self.assertEqual(self.ask_for(self.OTHER, take=self.ID)[0], 404)
        for _ in range(2):
            self.assertEqual(self.ask_for(self.MAC, take=self.ID), (200, {"ok": True}), "said again after a lost answer")
        self.assertEqual(self.ask_for(self.MAC), (200, {"job": None}))
        self.assertEqual(self.ask_for(self.OTHER, id=self.ID, code=0)[0], 404)
        for _ in range(2):
            self.assertEqual(self.ask_for(self.MAC, id=self.ID, code=0, stdout="up 3 days", stderr=7), (200, {"ok": True}))
        self.assertEqual(page.load("mac-jobs/%s.done" % self.ID, None), {"code": 0, "timed_out": False, "cut": False, "stdout": "up 3 days", "stderr": "", "picture": ""})

    def test_one_that_waited_too_long_never_runs(self):
        self.leave(ago=page.JOB_WAITS_S + 1)
        self.assertEqual(self.ask_for(self.MAC), (200, {"job": None}))
        os.rename(os.path.join(page.HOME, "mac-jobs", self.ID + ".json"), os.path.join(page.HOME, "mac-jobs", self.ID + ".back"))
        self.assertEqual(self.ask_for(self.MAC, take=self.ID)[0], 404, "nor one that was taken back after it was offered")

    def test_strangers_web_pages_and_macs_that_never_checked_in_get_none(self):
        self.leave()
        self.assertEqual(self.ask_for("100.64.0.7")[0], 404)
        self.assertEqual(self.ask_for(self.MAC, {"Tailscale-User-Login": "eve@example.com"})[0], 403)
        self.assertEqual(self.ask_for(self.MAC, dict(ME, Origin="https://evil.example"))[0], 403)
        self.assertEqual(self.ask_for(self.MAC, {})[0], 403)
        self.assertEqual(self.ask_for(self.MAC, id="../x")[1], {"job": {"id": self.ID, "command": "uptime", "timeout_sec": 5, "picture": None}}, "an id that is none ends nothing")


class Asked(ServerCase):
    """What the owner asked a Mac's own agent for, as that Mac says it."""
    MAC, OTHER = "100.64.0.9", "100.64.0.8"

    def setUp(self):
        super().setUp()
        p = patch.object(page, "may_control", lambda *a, **k: True)
        p.start()
        self.addCleanup(p.stop)

    def post(self, path, device, **body):
        code, out, _ = self.ask("POST", path, json.dumps(body), dict(ME, **{"X-Forwarded-For": device}))
        return code, json.loads(out)

    def check_in(self, device=MAC, name="Studio"):
        return self.post("/api/check-in", device, name=name, agent="Ada's agent", takes=True)

    ASKED = {"agent": "Ada’s agent", "leave": [{"id": "l1", "tool": "shell", "until": 5}], "asks": [{"id": "a1", "words": "paint\nthe shed", "asked": 1, "changed": 2, "waits": False, "parts": [
        {"text": "buy paint", "done": True, "at": 2}, {"text": "paint it", "done": False, "who": {"now": True, "next": None}}]}]}

    def tell_asked(self, device=MAC, headers=(), **more):
        code, out, _ = self.ask("POST", "/api/asked", json.dumps(dict(self.ASKED, **more)), dict(ME, **dict({"X-Forwarded-For": device}, **dict(headers))))
        return code, json.loads(out)

    def asked_for(self):
        return json.loads(self.ask("GET", "/api/asked")[1])["macs"]

    def test_list_check_in_needs_the_owner_and_does_not_refresh_health(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        probe = {"asked_from": "Studio", "kind": "personal", "agent": "Ada", "takes": True, "full": {"name": "Studio\u200e"}}
        other = dict(ME, **{"Tailscale-User-Login": "guest@example.com", "X-Forwarded-For": self.OTHER})
        code, body, _ = self.ask("POST", "/api/check-in", json.dumps(probe), other)
        self.assertEqual((code, json.loads(body)["asked"]), (200, False))
        self.assertEqual(page.load("macs.json", {}), {})
        self.assertIs(self.post("/api/check-in", self.MAC, **probe)[1]["asked"], True)
        self.assertEqual(self.tell_asked()[0], 200)
        self.assertEqual(self.asked_for()[0]["asks"][0]["words"], "paint\nthe shed")
        self.assertEqual(self.asked_for()[0]["mac"], "Studio\u200e")
        self.assertEqual(page.other_macs(NOW), [], "no health reading yet")
        self.assertEqual(self.post("/api/jobs", self.MAC)[0], 404)
        self.post("/api/check-in", self.MAC, name="Studio", agent="Ada", takes=True, sleeps=True, problems=["space is low"])
        before = page.load("macs.json", {})
        self.assertIs(self.post("/api/check-in", self.MAC, **probe)[1]["asked"], True)
        self.assertEqual(page.load("macs.json", {}), before)
        before[self.MAC]["at"] = 1
        self.put("macs.json", before)
        self.assertIs(self.post("/api/check-in", self.MAC, **probe)[1]["asked"], True)
        self.assertEqual(page.other_macs(NOW), [])
        self.assertIsNone(self.asked_for()[0]["at"], "an expired address does not bring its old list back")
        self.assertEqual(self.tell_asked()[0], 200)
        before = page.load("macs.json", {})
        self.put("config.json", {"owner": "new@example.com"})
        self.assertIs(self.post("/api/check-in", self.MAC, **probe)[1]["asked"], False)
        self.assertEqual(page.load("macs.json", {}), before)

    def test_what_the_owner_asked_for_is_kept_for_the_app_with_when_it_was_said(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.assertIs(self.post("/api/check-in", self.MAC, name="Studio", agent="Ada's agent", takes=True)[1]["asked"], True)
        self.assertEqual([(m["mac"], m["at"], m["quiet"], m["asks"]) for m in self.asked_for()], [("Studio", None, True, [])], "its silence isn't nothing")
        self.assertEqual(self.tell_asked(), (200, {"ok": True}))
        [mac] = self.asked_for()
        self.assertEqual(mac["id"], self.MAC)
        self.assertEqual((mac["mac"], mac["quiet"], mac["asks"][0]["words"], mac["asks"][0]["parts"][1]["who"], mac["leave"][0]["tool"]), ("Studio", False, "paint\nthe shed", {"now": True, "next": None}, "shell"))
        self.put("asked-at.json", {self.MAC: mac["at"] - page.QUIET_MS - 1000})
        self.assertIs(self.asked_for()[0]["quiet"], True, "a Mac that checks in but no longer says this is quiet about it")
        self.assertEqual(self.tell_asked(asks=[], leave=[])[0], 200)
        self.assertEqual([(m["quiet"], m["asks"]) for m in self.asked_for()], [(False, [])])

    def test_only_the_owners_own_macs_say_what_was_asked(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        other = {"Tailscale-User-Login": "someone@example.com"}
        self.assertIs(json.loads(self.ask("POST", "/api/check-in", json.dumps({"name": "Guest", "agent": "Bea", "takes": True}), dict(ME, **dict(other, **{"X-Forwarded-For": self.OTHER})))[1])["asked"], False)
        self.assertEqual(self.tell_asked(self.OTHER, other)[0], 403)
        self.assertEqual(self.tell_asked(headers={"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.tell_asked("100.64.0.77")[0], 400, "a Mac that never checked in")
        for wrong in ({"asks": [{"id": "a1"}]}, {"asks": None}, {"agent": ""}, {"leave": [{"id": "l1", "tool": 3, "until": 5}]}):
            self.assertEqual(self.tell_asked(**wrong)[0], 400)
        self.assertEqual([(m["id"], m["at"]) for m in self.asked_for()], [(self.MAC, None)], "nor does a guest's Mac count as silent")
        with patch.object(page, "may_control", lambda *a, **k: False):
            self.assertEqual(self.ask("GET", "/api/asked")[0], 403)

    def test_recorded_waits_cross_the_real_feed_allowlist_store_and_owner_read(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        report = json.loads(subprocess.check_output(["node", os.path.join(ROOT, "scripts", "asked-waits-sample.mjs")], text=True))
        self.assertEqual(self.tell_asked(**report)[0], 200)
        [said] = self.asked_for()[0]["asks"]
        parts = said["parts"]
        self.assertEqual(parts[0]["wait"]["state"], "waiting")
        self.assertIsNone(parts[0]["who"], "a known wait does not assign anyone")
        self.assertEqual(parts[1]["wait"]["since"], None, "no fabricated start time")
        self.assertEqual(parts[2]["wait"]["state"], "ready")
        self.assertFalse(parts[2]["done"], "completed dependencies do not tick the part")
        self.assertFalse(parts[2]["who"]["now"])
        self.assertIsNone(parts[3]["wait"], "none is recorded")
        self.assertNotIn("wait", parts[4], "finished parts ignore obsolete waits")
        self.assertGreater(self.asked_for()[0]["at"] - parts[0]["wait"]["since"], 119 * 60000)
        self.assertEqual(self.tell_asked(**report)[0], 200)
        self.assertEqual(self.asked_for()[0]["asks"][0]["parts"][0]["wait"], parts[0]["wait"], "check-in cannot reset a wait")
        self.assertNotIn("for", self.asked_for()[0])
        with patch.object(page, "may_control", lambda *a, **k: False):
            self.assertEqual(self.ask("GET", "/api/asked")[0], 403)
        self.put("config.json", {"owner": "new@example.com"})
        self.assertEqual(page.asked_for(), {"macs": []}, "wait words obey the existing owner boundary")

    def test_a_session_on_the_whole_of_an_ask_is_told_only_as_its_keeper_says_it(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        ask, other = self.ASKED["asks"][0], {"id": "m2", "name": "Loft", "ago": 1000, "parts": [{"ask": "a1", "part": 2, "now": False, "next": None}]}
        for said, told in (("this", "this"), ("several", "several"), (None, None), (True, None), (["this"], None)):
            self.assertEqual(self.tell_asked(asks=[dict(ask, working=said)], machine="m1", others=[other])[0], 200)
            keeper, loft = self.asked_for()
            self.assertEqual((keeper["asks"][0].get("working"), loft["mac"], loft["asks"][0].get("working")), (told, "Loft", None), said)

    def test_wait_allowlist_keeps_unknown_states_and_leaves_out_only_a_malformed_one(self):
        report = json.loads(json.dumps(self.ASKED))
        part = report["asks"][0]["parts"][1]
        part["wait"] = {"state": "future-state", "reason": "not checked", "since": None, "private": "must not leave"}
        self.assertEqual(page.of_asked(report)["asks"][0]["parts"][1]["wait"], {"state": "future-state", "reason": "not checked", "since": None})
        for wait in [{}, [], False, {"state": "waiting", "reason": "", "since": 1}, {"state": "waiting", "reason": "review", "since": True}, {"state": "waiting", "reason": "review", "since": -1}, {"state": "waiting", "reason": "review", "since": 9007199254740992}, {"state": "waiting", "reason": "\u001f"}, {"state": "\ud83d", "reason": "review"}, {"state": "waiting", "reason": "\ud83d"}]:
            part["wait"] = wait
            said = page.of_asked(report)
            self.assertNotIn("wait", said["asks"][0]["parts"][1], wait)
            self.assertEqual(said["leave"], self.ASKED["leave"])
        part["wait"] = None
        self.assertIsNone(page.of_asked(report)["asks"][0]["parts"][1]["wait"], "none is recorded, unlike an older Mac that can't say")
        del part["wait"]
        self.assertNotIn("wait", page.of_asked(report)["asks"][0]["parts"][1])

    def test_a_mac_that_joined_tailscale_again_is_not_two_macs_but_two_of_one_name_are(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        for device in (self.MAC, self.OTHER):
            self.check_in(device)
            self.assertEqual(self.tell_asked(device)[0], 200)
        macs = page.load("macs.json", {})
        macs[self.MAC]["at"] = macs[self.OTHER]["since"] + 1
        macs[self.OTHER]["at"] += 2 * 86400000
        self.put("macs.json", macs)
        self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, self.OTHER], "both were here at once")
        macs[self.MAC]["at"] = macs[self.OTHER]["since"] - 1
        at = page.load("asked-at.json", {})
        at[self.MAC] = macs[self.MAC]["at"]
        self.put("asked-at.json", at)
        self.put("macs.json", macs)
        self.assertEqual([m["id"] for m in self.asked_for()], [self.OTHER])
        self.assertEqual(self.tell_asked()[0], 200)
        self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, self.OTHER], "both still send lists")

    def test_rejoin_crosses_the_real_check_in_store_and_both_reads_without_a_stale_offline_row(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"], "about": {"name": "House"}})
        with patch.object(page.time, "time", return_value=NOW / 1000):
            self.assertEqual(self.check_in()[0], 200)
            self.assertEqual(self.tell_asked()[0], 200)
        with patch.object(page.time, "time", return_value=(NOW + 60000) / 1000):
            self.assertEqual(self.check_in(self.OTHER)[0], 200)
            self.assertEqual(self.tell_asked(self.OTHER)[0], 200)
        with patch.object(page.time, "time", return_value=(NOW + page.QUIET_MS + 60000) / 1000):
            self.see("healthy", at=NOW + page.QUIET_MS + 60000)
            code, out, _ = self.ask("GET", "/api/macs")
            self.assertEqual(code, 200)
            studio = [m for m in json.loads(out)["macs"] if m["name"] == "Studio"]
            self.assertEqual([(m["at"], m["word"], m["note"]) for m in studio], [(NOW + 60000, "Awake", None)])
            self.assertEqual([m["id"] for m in self.asked_for()], [self.OTHER])
            self.assertEqual(self.tell_asked()[0], 200)
            self.assertEqual(len([m for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"] if m["name"] == "Studio"]), 2,
                             "a fresh list proves that the old address is another Mac, without refreshing its health")
            self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, self.OTHER])
            self.assertEqual(sorted(m["word"] for m in page.other_macs(NOW + page.QUIET_MS + 60000)), ["Awake", "Not answering"])

    def test_identified_same_name_macs_keep_separate_lists_when_one_rejoins_again(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"], "about": {"name": "House"}})
        new = "100.64.0.7"
        for device, mac_id, when in ((self.MAC, CheckIn.ID, NOW), (self.OTHER, CheckIn.OTHER_ID, NOW + 60000), (new, CheckIn.ID, NOW + 120000)):
            with patch.object(page.time, "time", return_value=when / 1000):
                self.assertEqual(self.post("/api/check-in", device, name="Studio", agent="Ada", takes=True, mac_id=mac_id)[0], 200)
                self.assertEqual(self.tell_asked(device, asks=[] if device == self.OTHER else self.ASKED["asks"])[0], 200)
        with patch.object(page.time, "time", return_value=(NOW + 120000) / 1000):
            self.assertEqual([m["id"] for m in self.asked_for()], [self.OTHER, new])
            self.assertEqual([len(m["asks"]) for m in self.asked_for()], [0, 1], "no list crosses between twins")
            rows = [m for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"] if m["name"] == "Studio"]
            self.assertEqual(sorted(m["at"] for m in rows), [NOW + 60000, NOW + 120000])
            self.assertTrue(all("mac_id" not in m for m in rows + self.asked_for()), "the stable ID is not a public identifier")

    def test_a_legacy_rejoin_cannot_hide_known_twins_even_after_identity_recovers(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"], "about": {"name": "House"}})
        legacy, new = "100.64.0.7", "100.64.0.6"
        for device, mac_id, when in ((self.MAC, CheckIn.ID, NOW), (self.OTHER, CheckIn.OTHER_ID, NOW + 60000),
                                     (legacy, None, NOW + 120000), (new, CheckIn.ID, NOW + 180000)):
            body = {"name": "Studio", "agent": "Ada", "takes": True}
            if mac_id:
                body["mac_id"] = mac_id
            with patch.object(page.time, "time", return_value=when / 1000):
                self.assertEqual(self.post("/api/check-in", device, **body)[0], 200)
                self.assertEqual(self.tell_asked(device, asks=[] if device == self.OTHER else self.ASKED["asks"])[0], 200)
                if device in (legacy, new):
                    expected_at = [NOW, NOW + 60000, NOW + 120000] if device == legacy else [NOW + 60000, NOW + 180000]
                    expected_ids = [self.MAC, self.OTHER, legacy] if device == legacy else [self.OTHER, new]
                    with self.subTest(address=device, read="health"):
                        rows = [m for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"] if m["name"] == "Studio"]
                        self.assertEqual(sorted(m["at"] for m in rows), expected_at)
                    with self.subTest(address=device, read="asked"):
                        self.assertEqual([m["id"] for m in self.asked_for()], expected_ids)
        late = NOW + page.QUIET_MS + 180000
        with patch.object(page.time, "time", return_value=late / 1000):
            self.see("healthy", at=late)
            self.assertEqual(self.post("/api/check-in", self.OTHER, name="Studio", agent="Ada", takes=True, mac_id=CheckIn.OTHER_ID)[0], 200)
            self.assertEqual(self.tell_asked(self.OTHER, asks=[])[0], 200)
            rows = [m for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"] if m["name"] == "Studio"]
            self.assertEqual([m["word"] for m in rows], ["Awake", "Awake"])
            self.assertEqual([m["id"] for m in self.asked_for()], [self.OTHER, new])

    def test_a_list_only_twin_cannot_let_a_legacy_address_erase_known_health(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"], "about": {"name": "House"}})
        legacy = "100.64.0.7"
        for device, when, body in (
                (self.MAC, NOW, {"name": "Studio", "agent": "Ada", "takes": True, "mac_id": CheckIn.ID}),
                (self.OTHER, NOW + 60000, {"asked_from": "Studio", "agent": "Ada", "takes": True, "mac_id": CheckIn.OTHER_ID}),
                (legacy, NOW + 120000, {"name": "Studio", "agent": "Ada", "takes": True})):
            with patch.object(page.time, "time", return_value=when / 1000):
                self.assertEqual(self.post("/api/check-in", device, **body)[0], 200)
                self.assertEqual(self.tell_asked(device)[0], 200)
        with patch.object(page.time, "time", return_value=(NOW + 120000) / 1000):
            rows = [m for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"] if m["name"] == "Studio"]
            self.assertEqual(sorted(m["at"] for m in rows), [NOW, NOW + 120000], "a list is not fabricated health")
            self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, self.OTHER, legacy])

    def test_a_legacy_bridge_cannot_hide_a_known_twin_after_renaming_and_pruning(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"], "about": {"name": "House"}})
        day = 86400000
        legacy, new, late = "100.64.0.7", "100.64.0.6", NOW + page.GONE_MS + 1
        for device, mac_id, when, name in (
                (self.MAC, CheckIn.ID, NOW, "Studio"), (self.OTHER, CheckIn.OTHER_ID, NOW + 20 * day, "Studio"),
                (legacy, None, NOW + 21 * day, "Studio"), (new, CheckIn.ID, late, "Workshop")):
            body = {"name": name, "agent": "Ada", "takes": True}
            if mac_id:
                body["mac_id"] = mac_id
            with patch.object(page.time, "time", return_value=when / 1000):
                self.assertEqual(self.post("/api/check-in", device, **body)[0], 200)
                self.assertEqual(self.tell_asked(device, asks=[] if device == self.OTHER else self.ASKED["asks"])[0], 200)
        self.assertNotIn(self.MAC, page.load("macs.json", {}), "the earlier name no longer binds the legacy address")
        with patch.object(page.time, "time", return_value=late / 1000):
            rows = json.loads(self.ask("GET", "/api/macs")[1])["macs"]
            with self.subTest(read="health"):
                self.assertIn(("Studio", NOW + 20 * day), [(m["name"], m["at"]) for m in rows])
                self.assertIn(("Workshop", late), [(m["name"], m["at"]) for m in rows])
            with self.subTest(read="asked"):
                asked = {m["id"]: m for m in self.asked_for()}
                self.assertIn(self.OTHER, asked)
                self.assertEqual(asked[self.OTHER]["asks"], [])
                self.assertIn(new, asked)

    def test_list_only_rejoin_keeps_its_identity_through_handler_normalization(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        new = "100.64.0.7"
        for device, mac_id, when in ((self.MAC, CheckIn.ID, NOW), (self.OTHER, CheckIn.OTHER_ID, NOW + 60000), (new, CheckIn.ID, NOW + 120000)):
            with patch.object(page.time, "time", return_value=when / 1000):
                self.assertEqual(self.post("/api/check-in", device, asked_from="Studio", agent="Ada", takes=True, mac_id=mac_id)[0], 200)
                self.assertEqual(self.tell_asked(device)[0], 200)
        self.assertEqual(page.load("macs.json", {})[new]["mac_id"], CheckIn.ID)
        self.assertEqual([m["id"] for m in self.asked_for()], [self.OTHER, new])
        self.assertEqual(page.other_macs(NOW + 120000), [], "list-only admission still reports no health")

    def test_a_mac_whose_agent_does_not_say_is_never_taken_for_one_with_nothing(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        self.assertEqual(self.tell_asked()[0], 200)
        self.post("/api/check-in", self.MAC, name="Studio", agent="Ada's agent", takes=False)
        self.assertEqual([(m["at"], m["asks"]) for m in self.asked_for()], [(None, [])], "nor is what it said before kept up")
        macs = page.load("macs.json", {})
        del macs[self.MAC]["for"]
        self.put("macs.json", macs)
        self.assertEqual([m["at"] for m in self.asked_for()], [None], "last heard before the KVM kept whose it is")
        self.post("/api/check-in", self.MAC, name="Studio")
        self.assertEqual(self.asked_for(), [], "no agent lives there")

    def elsewhere(self, ago=60000, id="m2", **who):
        return {"id": id, "name": "laptop", "ago": ago, "parts": [{"ask": "a1", "part": 2, "now": who.get("now", False), "next": who.get("next")}]}

    def test_a_machine_no_kvm_hears_is_told_of_by_the_mac_that_does(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        self.assertEqual(self.tell_asked(machine="m1", others=[self.elsewhere(next=9)])[0], 200)
        studio, laptop = self.asked_for()
        self.assertEqual(set(studio), {"agent", "asks", "leave", "mac", "id", "at", "quiet"})
        self.assertEqual({k: laptop[k] for k in ("agent", "mac", "id", "quiet", "leave")}, {"agent": "Ada’s agent", "mac": "laptop", "id": "m2", "quiet": False, "leave": []})
        self.assertEqual(laptop["at"], studio["at"] - 60000)
        self.assertEqual([p["who"] for p in laptop["asks"][0]["parts"]], [None, {"now": False, "next": 9}])
        self.assertEqual([p["text"] for p in laptop["asks"][0]["parts"]], [p["text"] for p in studio["asks"][0]["parts"]], "the app joins them by these")
        kept = page.load("asked.json", {})
        self.tell_asked(machine="m1", others=[self.elsewhere(ago=page.QUIET_MS + 60000, next=9)])
        self.assertEqual(page.load("asked.json", {}), kept, "only when it was heard has changed")
        self.assertEqual([m["quiet"] for m in self.asked_for()], [False, True], "a machine gone quiet while the Mac that tells of it hasn't")
        self.tell_asked(machine="m1")
        self.assertEqual([m["mac"] for m in self.asked_for()], ["Studio"])
        self.assertEqual(list(page.load("asked-at.json", {})), [self.MAC])
        [ask], wait = self.ASKED["asks"], {"state": "waiting", "reason": "a review", "since": 1}
        self.tell_asked(machine="m1", others=[self.elsewhere()], asks=[dict(ask, parts=[ask["parts"][0], dict(ask["parts"][1], wait=wait)])])
        self.assertEqual([m["asks"][0]["parts"][1].get("wait", "can't say") for m in self.asked_for()], [wait, "can't say"], "what a part waits for is its keeper's to say")
        for wrong in ({"ago": -1}, {"ago": None}, {"name": "two\nlines"}, {"parts": [{"ask": "a1", "part": "2", "now": True, "next": None}]}):
            self.assertEqual(self.tell_asked(others=[dict(self.elsewhere(), **wrong), self.elsewhere(id="m9")])[0], 200)
            self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, "m9"], "it costs neither the Mac's own list nor another machine's")

    def test_a_machine_that_speaks_for_itself_or_through_two_macs_comes_once(self):
        self.put("config.json", {"owner": ME["Tailscale-User-Login"]})
        self.check_in()
        self.check_in(self.OTHER, "Laptop")
        self.tell_asked(machine="m1", others=[self.elsewhere(now=True)])
        self.tell_asked(self.OTHER, machine="m2", asks=[])
        self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, self.OTHER])
        at = page.load("asked-at.json", {})
        self.put("asked-at.json", dict(at, **{self.OTHER: at[self.OTHER] - page.QUIET_MS - 1000}))
        self.assertEqual([(m["mac"], m["id"], m["quiet"]) for m in self.asked_for()], [("Studio", self.MAC, False), ("Laptop", self.OTHER, True), ("Laptop", "m2", False)], "off Tailscale but still heard by its agent")
        self.tell_asked(self.OTHER, machine="m3", others=[self.elsewhere(ago=0)])
        [once] = [m for m in self.asked_for() if m["id"] == "m2"]
        self.assertEqual(once["asks"][0]["parts"][1]["who"], {"now": False, "next": None}, "the newer of the two words")
        self.tell_asked(self.OTHER, machine="m3", others=[dict(self.elsewhere(ago=0), parts=[])])
        self.assertEqual([m["id"] for m in self.asked_for()], [self.MAC, self.OTHER], "also when that is that it has nothing now")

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


class TalkOnV2(PageCase):
    """The conversation when Housesitter lives on ouro-v2, whose daemon keeps no times or ids of what was said."""
    def setUp(self):
        super().setUp()
        bundle = os.path.join(TMP, self.id() + "-bundles", "Housesitter.ouro")
        self.v2 = FakeV2(os.path.join(bundle, "state"))
        with open(os.path.join(bundle, "agent.json"), "w") as f:
            f.write("{}")
        self.told = []
        for name, value in (("AGENTS", os.path.dirname(bundle)), ("tell_phones", lambda *a, **k: self.told.append(a)), ("AGENT_SOCKET", "/nowhere")):
            p = patch.object(page, name, value)
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        for t in self.v2.turns.values():
            t["over"].set()
        self.until(lambda: not page.TALKING)

    def until(self, so):
        for _ in range(200):
            if so():
                return
            time.sleep(0.05)
        self.fail("it never came to that")

    def rows(self):
        return [(r["from"], r["text"], r.get("state")) for r in page.conversation()["said"]]

    def test_a_message_is_asked_once_and_its_answer_shows(self):
        self.assertEqual(page.say({"text": "Is it awake?", "id": "a" * 32})[0], 200)
        self.assertEqual(page.say({"text": "Is it awake?", "id": "a" * 32})[0], 200)
        self.until(lambda: self.v2.turns)
        self.assertTrue(page.conversation()["working"])
        self.v2.finish("a" * 32, "Yes, at its desktop.")
        self.until(lambda: self.told)
        self.assertEqual(self.rows(), [("me", "Is it awake?", None), ("agent", "Yes, at its desktop.", None)])
        self.assertEqual((page.conversation()["working"], len(self.v2.turns), self.told), (False, 1, [("answer", "a" * 32)]))

    def test_a_message_sent_meanwhile_is_read_by_the_turn_under_way(self):
        page.say({"text": "Is it awake?", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        page.say({"text": "And the other one?", "id": "b" * 32})
        self.assertEqual(self.rows()[1], ("me", "And the other one?", "waiting"))
        self.v2.finish("a" * 32, "Both are.")
        self.until(lambda: self.told)
        self.assertEqual(self.rows(), [("me", "Is it awake?", None), ("me", "And the other one?", "read"), ("agent", "Both are.", None)])
        self.assertEqual(list(self.v2.turns), ["a" * 32])

    def test_one_the_turn_ended_without_reading_starts_the_next(self):
        page.say({"text": "Is it awake?", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        page.say({"text": "And the other one?", "id": "b" * 32})
        self.v2.said.pop()
        self.v2.finish("a" * 32, "It is.")
        self.until(lambda: "b" * 32 in self.v2.turns)
        self.v2.finish("b" * 32, "That one too.")
        self.until(lambda: len(self.told) == 2)
        self.assertEqual([r[1] for r in self.rows()], ["Is it awake?", "It is.", "And the other one?", "That one too."])

    def test_a_turn_goes_on_through_a_restart_of_the_page_and_its_answer_is_found(self):
        page.note("a" * 32, "user_message", text=page.asked("Is it awake?", None))
        self.v2.turns["a" * 32] = {"over": threading.Event(), "report": {}}
        self.v2.said.append({"role": "user", "text": "Is it awake?"})
        self.v2.finish("a" * 32, "Yes.")  # while no page was there to hear it
        page.catch_up(wait=0.05)
        self.until(lambda: self.told)
        self.assertEqual(self.rows(), [("me", "Is it awake?", None), ("agent", "Yes.", None)])

    def test_a_restart_of_the_agent_in_the_middle_loses_nothing(self):
        page.say({"text": "Is it awake?", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        with patch.object(page.time, "sleep", lambda _s, real=time.sleep: real(0.02)):
            self.v2.stop()
            self.assertEqual(page.say({"text": "Hello?", "id": "b" * 32})[0], 503)
            self.v2.said.append({"role": "assistant", "text": "Yes."})  # the next one goes on with it
            self.v2.turns["a" * 32]["over"].set()
            self.v2.start()
            self.until(lambda: self.told)
        self.assertEqual(self.rows()[-1][:2], ("agent", "Yes."))

    def test_the_owner_is_the_person_the_agent_knows_and_their_leave_goes_back(self):
        os.makedirs(os.path.join(page.AGENTS, "Housesitter.ouro", "friends"))
        with open(os.path.join(page.AGENTS, "Housesitter.ouro", "friends", "f1.json"), "w") as f:
            json.dump({"externalIds": [{"provider": "local", "externalId": page.getpass.getuser()}]}, f)
        page.say({"text": "Restart it", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        self.assertEqual({k: self.v2.asked[0][1].get(k) for k in ("friend_id", "trust")}, {"friend_id": "f1", "trust": "family"})
        self.v2.approvals = [{"id": "p1", "session_id": page.TALK, "digest": "d1", "title": "Approve `shell`"}, {"id": "p2", "session_id": "another", "digest": "d2", "title": "no"}]
        self.v2.finish("a" * 32, "", approval={"checkpoint_id": "p1"})
        self.until(lambda: self.told)
        self.assertEqual((self.told, page.conversation()["asks"]), ([("leave", "a" * 32)], [{"id": "p1", "text": "Approve `shell`", "turn": "a" * 32}]))
        self.assertEqual(page.say({"ask": "p1", "allow": True})[0], 200)
        self.until(lambda: len(self.told) == 2)
        self.assertEqual((self.v2.decided, self.rows()[-1][:2]), ([("p1", "d1", True)], ("agent", "Done, as you said.")))

    def test_leave_nobody_gave_in_time_ends_the_turn_and_the_next_one_starts(self):
        page.say({"text": "Restart it", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        self.v2.finish("a" * 32, "", approval={"checkpoint_id": "p1"})  # it ran out before anybody looked: the list is empty
        self.until(lambda: not page.TALKING)
        self.assertEqual(self.rows()[-1][:2], ("app", page.ENDS["turn_cancelled"]))
        page.say({"text": "Is it awake?", "id": "b" * 32})
        self.until(lambda: "b" * 32 in self.v2.turns)

    def test_a_row_a_power_cut_tore_costs_only_itself(self):
        page.note("a" * 32, "user_message", text="Hello")
        with open(os.path.join(page.HOME, "talked.jsonl"), "a") as f:
            f.write('{"sequence": 2, "turn')
        page.note("a" * 32, "turn_completed")
        self.assertEqual([e["type"] for e in page.noted()], ["user_message", "turn_completed"])

    def test_a_turn_that_breaks_on_this_side_still_ends(self):
        with patch.object(page, "local_friend", side_effect=RuntimeError("odd")), patch.object(page.sys, "stderr", io.StringIO()):
            page.say({"text": "Hello", "id": "a" * 32})
            self.until(lambda: self.told)
        self.assertEqual(self.rows()[-1][:2], ("app", page.ENDS["turn_failed"]))

    def test_back_on_the_old_engine_its_turn_ends_nothing_is_sent_again_and_the_words_stay(self):
        page.say({"text": "Unlock it", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        with patch.object(page.time, "sleep", lambda _s, real=time.sleep: real(0.02)):
            os.remove(os.path.join(self.v2.state, "ouro.db"))
            self.v2.stop()
            self.v2.turns["a" * 32]["over"].set()
            self.until(lambda: not page.TALKING)
        self.assertEqual(page.noted()[-1]["type"], "turn_cancelled")
        page.note("b" * 32, "user_message", text="Cut off by the move")
        with patch.object(page, "begin", side_effect=AssertionError("sent again")):
            page.catch_up(wait=0.01)

        class Old(page.AgentV1):
            def __init__(self):
                pass

            def ask(self, method, **_):
                return {"lastSequence": 1, "events": [{"turnId": "c", "type": "user_message", "occurredAt": "2020-01-01T00:00:00Z", "data": {"text": "Earlier"}}]}
        self.assertEqual([e["turnId"][0] for e in page.recent(Old())["events"]], ["c", "a", "a", "b"])

    def back(self, turn):
        return page.say({"cancel": turn, "moved": True})[1]["sent"]

    def test_a_phone_gets_back_only_what_the_agent_cannot_have(self):
        self.assertFalse(self.back("c" * 32))
        self.assertEqual(page.say({"text": "late", "id": "c" * 32, "moves": True})[0], 410, "it went to another KVM, so it never starts here")
        page.say({"text": "Is it awake?", "id": "a" * 32, "moves": True})
        self.until(lambda: self.v2.turns)
        page.say({"text": "And the other one?", "id": "b" * 32, "moves": True})
        self.assertEqual((self.back("a" * 32), self.back("b" * 32)), (True, True), "the agent has both")
        self.v2.finish("a" * 32, "Both are.")
        self.until(lambda: self.told)
        self.assertEqual((self.back("a" * 32), self.back("b" * 32)), (True, True), "and answered both")
        self.assertEqual(list(self.v2.turns), ["a" * 32])

    def test_one_the_daemon_would_not_take_goes_back(self):
        page.say({"text": "Is it awake?", "id": "a" * 32, "moves": True})
        self.until(lambda: self.v2.turns)
        self.v2.refuse = 409
        page.say({"text": "And the other one?", "id": "b" * 32, "moves": True})
        self.v2.refuse = None
        self.assertFalse(self.back("b" * 32))
        self.v2.finish("a" * 32, "It is.")
        self.until(lambda: self.told)
        self.assertEqual((self.rows(), list(self.v2.turns)), ([("me", "Is it awake?", None), ("agent", "It is.", None)], ["a" * 32]))

    def cut_off(self, gone, moves=True):
        """A turn under way when this KVM's page stopped, `gone` seconds ago. The daemon goes on with it by itself."""
        self.v2.turns["a" * 32] = {"over": threading.Event(), "report": {}}
        page.note("a" * 32, "user_message", text=page.asked("Restart the Mac", None))
        if moves:
            self.put("running.json", {"a" * 32: False})
            os.utime(os.path.join(page.HOME, "running.json"), (time.time() - gone,) * 2)
        page.hold_left()
        page.catch_up(wait=0.05)

    def test_a_message_its_phone_may_have_moved_is_noted_until_its_turn_ends(self):
        page.say({"text": "Restart the Mac", "id": "a" * 32, "moves": True})
        self.assertEqual(page.running(), {"a" * 32: False})
        self.v2.finish("a" * 32, "Done.")
        self.until(lambda: self.told)
        self.assertEqual(page.running(), {})
        page.say({"text": "Is it awake?", "id": "b" * 32})
        self.assertEqual(page.running(), {}, "no other KVM can have this one")
        self.until(lambda: "b" * 32 in self.v2.turns)
        page.say({"text": "And restart it", "id": "c" * 32, "moves": True})
        self.assertEqual(page.running(), {"b" * 32: False}, "but what it reads meanwhile can be elsewhere too")

    def test_after_a_power_cut_what_the_other_kvm_may_have_done_is_stopped(self):
        self.cut_off(3600)
        self.until(lambda: self.told)
        self.assertEqual(self.rows(), [("me", "Restart the Mac", None), ("app", page.ENDS["turn_cancelled"], None)])
        self.assertEqual((self.v2.turns["a" * 32]["report"]["status"], page.running(), self.back("a" * 32)), ("cancelled", {}, True))

    def test_a_short_restart_or_a_home_with_one_kvm_goes_on_with_the_turn(self):
        for gone, moves in ((2, True), (3600, False)):
            with self.subTest(gone=gone, moves=moves):
                self.told.clear()
                self.v2.turns.clear()
                if os.path.exists(os.path.join(page.HOME, "talked.jsonl")):
                    os.remove(os.path.join(page.HOME, "talked.jsonl"))
                self.cut_off(gone, moves)
                self.v2.finish("a" * 32, "Done.")
                self.until(lambda: self.told and not page.TALKING)
                self.assertEqual(self.rows()[-1][:2], ("agent", "Done."))
                self.assertFalse([path for path, _ in self.v2.asked if path.endswith("/cancel")])

    def test_what_was_answered_before_a_power_cut_keeps_its_answer(self):
        self.v2.said.append({"role": "assistant", "text": "Restarted."})
        with patch.object(page, "catch_up", lambda **_: None):
            self.cut_off(3600)
        self.v2.turns["a" * 32]["over"].set()
        page.catch_up(wait=0.05)
        self.until(lambda: self.told)
        self.assertEqual(self.rows()[-1][:2], ("agent", "Restarted."))

    def test_leave_asked_before_a_power_cut_is_declined(self):
        self.v2.approvals = [{"id": "p1", "session_id": page.TALK, "digest": "d1", "title": "Approve `shell`"}]
        with patch.object(page, "catch_up", lambda **_: None):
            self.cut_off(3600)
        with patch.object(page.AgentV2, "stop", lambda *_: None), patch.object(page.AgentV2, "http", autospec=True, side_effect=self.waits_for_leave(page.AgentV2.http)):
            page.catch_up(wait=0.05)
            self.until(lambda: self.told)
        self.assertEqual((self.v2.decided, self.told, self.rows()[-1][:2]), ([("p1", "d1", False)], [("answer", "a" * 32)], ("app", page.ENDS["turn_cancelled"])))
        self.v2.turns.clear()

    def waits_for_leave(self, http):
        return lambda line, path, *a, **k: {"status": "awaiting_approval", "text": "", "approval": {"checkpoint_id": "p1"}} if path.endswith("/messages") else http(line, path, *a, **k)

    def test_what_a_turn_was_told_stays_with_it_before_the_page_has_picked_it_up_again(self):
        page.note("a" * 32, "user_message", text="Is it awake?")
        page.note("a" * 32, "said", asked="b" * 32, text="And the other one?")
        page.claim("b" * 32)
        page.waiting(lambda _: [{"id": "b" * 32, "text": "And the other one?", "about": None, "moves": True, "held": True, "given": "a" * 32, "told": []}])
        self.assertTrue(self.back("b" * 32), "the turn may be reading it")
        page.note("a" * 32, "turn_completed")
        self.assertFalse(self.back("b" * 32), "it ended without")

    def test_what_was_said_on_another_kvm_goes_along_once_also_through_a_restart_of_the_page(self):
        page.say({"before": [{"from": "me", "id": "e" * 32, "text": "Call it Otto"}, {"from": "agent", "id": "e" * 32, "text": "Otto it is."}]})
        page.say({"text": "What is it called?", "id": "a" * 32})
        self.until(lambda: self.v2.turns)
        self.assertIn("Otto it is.", self.v2.asked[0][1]["message"])
        self.assertEqual(self.rows(), [("me", "What is it called?", None)])
        page.TALKING.clear()  # the page stops and starts again
        page.catch_up(wait=0.05)
        self.until(lambda: len(self.v2.asked) > 1)
        self.assertEqual(self.v2.asked[1][1], self.v2.asked[0][1], "the same turn goes on, told the same")
        self.v2.finish("a" * 32, "Otto.")
        self.until(lambda: self.told)
        page.say({"text": "Thanks", "id": "b" * 32})
        self.until(lambda: "b" * 32 in self.v2.turns)
        self.assertNotIn("Otto it is.", self.v2.asked[-1][1]["message"])

    def test_while_the_agent_is_down_the_app_hears_so(self):
        self.v2.stop()
        self.assertEqual(page.say({"text": "Hello?", "id": "a" * 32})[0], 503)
        self.assertEqual(page.noted(), [])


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
