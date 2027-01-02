"""The plugin's watcher (plugins/housesitter/watch.py): wakes the agent once per new thing, with a fake ouro."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import importlib.util
import json
import re
import os
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch

from fake_v2 import FakeV2
from plugin_base import FLEET, IN, OUT, PLUGIN, ROOT, PluginCase, iso, slurp
import peer  # noqa: E402
import watch  # noqa: E402

spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
PORTS = (watch.APP_PORT, watch.APP_HTTPS_PORT)


class WatchTest(PluginCase):
    def setUp(self):
        super().setUp()
        os.environ["HOUSESITTER_AGENT_STATE"] = os.path.join(self.dir, "bundle-state")
        self.write_status()
        self.lines = []
        self.now = time.time()
        self.w = watch.Watcher(clock=lambda: self.now, out=self.lines.append)

    def put_message(self, gist, name, msg, age=0):
        super().put_message(gist, name, dict(msg, at=peer.iso(self.now - age)))

    def test_a_message_over_an_hour_old_is_logged_and_never_delivered_or_owed_an_answer(self):
        self.put_message(IN, "20261109T100000Z-0000ff01.json", {"v": 1, "id": "ff01", "text": "the app restart failed"}, age=3700)
        self.put_message(IN, "20261109T100000Z-0000ff02.json", {"v": 1, "id": "ff02", "text": "look at the screen"}, age=3500)
        self.w.tick()
        st = self.w.tick()
        self.assertEqual([w["--id"] for w in self.wakes()], ["peer-ff02"])
        stale = [json.loads(ln) for ln in self.lines if json.loads(ln).get("event") == "stale"]
        self.assertEqual([(s["id"], s["summary"]) for s in stale], [("peer-ff01", "the app restart failed")])
        self.assertEqual(st["agent"]["pending"], 1)

    def wakes(self):
        out = []
        for c in self.ouro_calls():
            self.assertEqual(c[:3], ["msg", "--to", "housesitter"])
            m = re.match(r"^\[housesitter watch\] (\S+) (\S+) \(([^)]+)\): (.*) Details: (\S+)$", c[3], re.S)
            self.assertTrue(m, c[3])
            out.append(dict(zip(("--source", "--type", "--id", "--summary", "--payload"), m.groups())))
        return out

    def test_a_new_peer_message_wakes_the_agent_once_with_the_exact_command_line(self):
        text = "Mini's back up after the restart.\nCan you look at the screen?"
        self.put_message(IN, "20261109T100000Z-0000aa01.json", {"v": 1, "id": "aa01", "at": "2026-11-09T10:00:00Z", "from": "ouroboros@mini", "text": text})
        self.w.tick()
        calls = self.ouro_calls()
        self.assertEqual(len(calls), 1)
        payload = os.path.join(self.state, "events", "peer-aa01.json")
        self.assertEqual(calls[0], ["msg", "--to", "housesitter", "[housesitter watch] peer message (peer-aa01): %s Details: %s" % (text, payload), "--why",
                                    "Ari set this watcher up to tell you when something it watches changes. It saw: Ouroboros: %s" % " ".join(text.split())])
        body = json.loads(slurp(payload))
        self.assertEqual(body["message"]["text"], text)
        self.assertEqual((body["source"], body["type"]), ("peer", "message"))
        self.w.tick()
        self.assertEqual(len(self.ouro_calls()), 1)
        self.assertTrue(self.gh.requests[-2]["etag"])  # the second look at the in gist was conditional
        self.assertFalse(os.path.exists(os.path.join(self.state, "peer-seen.json")))  # peer_inbox's to mark, not the watcher's
        self.assertEqual(json.loads(slurp(os.path.join(self.state, "watch-seen.json"))), ["aa01"])
        wake = [json.loads(ln) for ln in self.lines if json.loads(ln).get("event") == "wake"]
        self.assertEqual([(w["source"], w["id"], w["ok"]) for w in wake], [("peer", "peer-aa01", True)])

    def test_it_sends_what_githubs_rate_limit_kept_queued_once_the_wait_is_over(self):
        self.gh.patch_fail.append((429, {"Retry-After": "120"}, "rate limit"))
        q = peer.send("queued", ts=self.now)
        self.assertEqual(q["status"], "queued")
        patches = lambda: [r for r in self.gh.requests if r["method"] == "PATCH"]
        self.now += 60
        self.w.tick()
        self.assertEqual(len(patches()), 1)  # GitHub's wait isn't over: nothing more written
        self.now += 61
        self.w.tick()
        self.assertEqual(len(patches()), 2)
        self.assertEqual(set(patches()[1]["body"]["files"]), {q["file"]})
        flushed = [json.loads(ln) for ln in self.lines if json.loads(ln).get("event") == "flush"]
        self.assertEqual([(f["sent"], f["queued"]) for f in flushed], [([q["id"]], 0)])
        self.w.tick()
        self.assertEqual(len(patches()), 2)

    def test_a_wake_during_a_planned_drill_says_it_is_one(self):
        peer.write_json(os.path.join(self.state, "drill.json"), {"label": "battle test row 9", "until": peer.iso(self.now + 600)})
        self.put_message(IN, "20261110T125123Z-0000dd01.json", {"v": 1, "id": "dd01", "at": "2026-11-10T12:51:23Z", "from": "ouroboros@mini", "text": "daemon down"})
        self.w.tick()
        self.assertTrue(self.ouro_calls()[0][3].endswith(peer.drill_note("battle test row 9")))

    def test_a_message_labelled_on_the_mac_carries_the_drill_into_the_wake(self):
        self.put_message(IN, "20261110T125123Z-0000dd02.json", {"v": 1, "id": "dd02", "at": "2026-11-10T12:51:23Z", "from": "ouroboros@mini", "text": "[planned drill: row 9] daemon down"})
        self.w.tick()
        self.assertTrue(self.ouro_calls()[0][3].endswith(peer.drill_note("row 9")))

    def test_a_message_the_agent_already_read_does_not_wake_it(self):
        os.makedirs(self.state, exist_ok=True)
        with open(os.path.join(self.state, "peer-seen.json"), "w") as f:
            json.dump(["bb01"], f)
        self.put_message(IN, "20261109T100000Z-0000bb01.json", {"v": 1, "id": "bb01", "at": "2026-11-09T10:00:00Z", "text": "old news"})
        self.w.tick()
        self.assertEqual(self.ouro_calls(), [])

    def test_a_failed_wake_is_tried_again(self):
        os.environ["FAKE_OURO_EXIT"] = "1"
        self.put_message(IN, "20261109T100000Z-0000cc01.json", {"v": 1, "id": "cc01", "at": "2026-11-09T10:00:00Z", "text": "hello?"})
        self.w.tick()
        self.assertFalse(json.loads(self.lines[-1])["ok"])
        self.w.tick()
        self.assertEqual(len(self.ouro_calls()), 1)  # it waits before the next try, and starts nothing meanwhile
        self.now += 31
        self.w.tick()
        self.now += 31
        self.w.tick()
        self.assertEqual(len(self.ouro_calls()), 2)  # each failure doubles the wait
        os.environ["FAKE_OURO_EXIT"] = "0"
        self.now += 30
        self.w.tick()
        self.assertEqual([w["--id"] for w in self.wakes()], ["peer-cc01"] * 3)
        self.w.tick()
        self.assertEqual(len(self.ouro_calls()), 3)

    def test_a_send_that_takes_too_long_is_sent_again_only_if_it_never_reached_the_inbox(self):
        sent, inbox = [], os.path.join(self.dir, "inbox.jsonl")

        def slow(cmd, timeout, **_):
            sent.append(cmd)
            if len(sent) == 2:
                with open(inbox, "a") as f:
                    f.write(json.dumps({"id": "msg-1", "content": cmd[cmd.index("--to") + 2]}) + "\n")
            raise subprocess.TimeoutExpired(cmd, timeout)
        self.w.run = slow
        self.put_message(IN, "20261109T100000Z-0000cc02.json", {"v": 1, "id": "cc02", "text": "are you there?"})
        with patch.dict(os.environ, HOUSESITTER_INBOX=inbox):
            for n in (1, 2, 2, 2):  # no inbox to read, so again; then it is there
                self.w.tick()
                self.assertEqual(len(sent), n)
                self.now += 60
                self.write_status(age=-60)

    def test_a_refused_wake_is_tried_once_and_ouroboros_is_told_once(self):
        os.environ["FAKE_OURO_EXIT"] = "1"
        os.environ["FAKE_OURO_STDERR"] = "ouro msg needs --why: say who asked you.\ncode: needs-why\n"
        for i in ("ee01", "ee02"):
            self.put_message(IN, "20261109T100000Z-0000%s.json" % i, {"v": 1, "id": i, "at": "2026-11-09T10:00:00Z", "text": "hello %s" % i})
        for _ in range(5):
            self.w.tick()
            self.now += 400
        woken = lambda: [w["--id"] for w in self.wakes() if w["--source"] == "peer"]
        self.assertEqual(woken(), ["peer-ee01", "peer-ee02"])
        told = [m for r in self.gh.requests if r["method"] == "PATCH" for m in r["body"]["files"].values() if m and "can't be woken" in m["content"]]
        self.assertEqual(len(told), 1)
        self.assertIn("needs-why", told[0]["content"])
        # A restart (an update) tries again; still refused, it says nothing new. Once it works, both messages arrive.
        watch.Watcher(clock=lambda: self.now, out=self.lines.append).tick()
        self.assertEqual(len([r for r in self.gh.requests if r["method"] == "PATCH"]), 1)
        del os.environ["FAKE_OURO_STDERR"]
        os.environ["FAKE_OURO_EXIT"] = "0"
        watch.Watcher(clock=lambda: self.now, out=self.lines.append).tick()
        self.assertEqual(woken()[-2:], ["peer-ee01", "peer-ee02"])
        self.assertEqual(json.loads(slurp(os.path.join(self.state, "watch-seen.json"))), ["ee01", "ee02"])
        self.assertFalse(os.path.exists(os.path.join(self.state, "watch-refused.json")))

    def test_a_refused_sitter_change_is_not_tried_at_every_look(self):
        self.w.tick()
        os.environ["FAKE_OURO_EXIT"] = "1"
        os.environ["FAKE_OURO_STDERR"] = "code: needs-why\n"
        for i in range(4):
            self.now += 60
            self.write_status(state="hung", age=-60 * (i + 1))
            self.w.tick()
        self.assertEqual(len(self.ouro_calls()), 1)

    def test_replies_count_only_after_delivery_even_when_the_inbox_is_unchanged(self):
        self.now = int(self.now)
        first = self.now * 1000
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)
        for mid in ("aa01", "aa02"):
            self.put_message(IN, "20261109T100000Z-0000%s.json" % mid,
                             {"id": mid, "at": iso(self.now), "text": "dummy question"})
        os.environ["FAKE_OURO_EXIT"] = "1"
        failed = self.w.tick()["agent"]
        self.assertEqual((failed["pending"], failed["oldest_at"], failed.get("last_wake_at")), (2, first, None))
        os.environ["FAKE_OURO_EXIT"] = "0"
        self.now += 30
        woke = self.w.tick()["agent"]
        self.assertEqual((woke["pending"], woke["oldest_at"], woke["last_wake_at"]), (2, first, first + 30000))
        self.assertIsNone(woke.get("last_turn_at"))
        peer.inbox()
        peer.send("unrelated update")
        self.gh.patch_fail.append((429, {"Retry-After": "120"}, "rate limit"))
        self.assertEqual(peer.send("dummy reply", re_id="aa02", ts=self.now)["status"], "queued")
        self.assertEqual(self.w.tick()["agent"]["pending"], 2)
        self.now += 121
        peer.flush(ts=self.now)
        self.w = watch.Watcher(clock=lambda: self.now, out=self.lines.append)
        sample = self.w.tick()["agent"]
        self.assertEqual((sample["pending"], sample["oldest_at"]), (1, first))
        self.assertIsNotNone(sample["last_reply_at"])
        self.assertEqual(sample["last_reply_created_at"], first + 30000, "flushing a queued reply preserves when it was written")
        self.assertNotIn("dummy", json.dumps(sample))
        self.assertNotIn("aa01", json.dumps(sample))
        peer.send("last reply", re_id="aa01", ts=self.now)
        self.put_message(IN, "20261109T100000Z-0000aa03.json", {"id": "aa03", "re": "earlier", "at": iso(self.now), "text": "reply"})
        done = self.w.tick()["agent"]
        self.assertEqual((done["pending"], done["oldest_at"]), (0, None))
        self.now += 30
        self.gh.fail = True
        self.assertEqual(self.w.tick()["agent"]["checked_at"], done["checked_at"])

    def test_a_reply_sent_between_polls_stays_answered(self):
        self.w.tick()
        get = peer.get_gist

        def slow_get(gid, etag=None):
            result = get(gid, etag)
            if gid == IN:
                self.put_message(IN, "20261109T100000Z-0000cc01.json", {"id": "cc01", "at": iso(self.now), "text": "dummy"})
                peer.send("already answered", re_id="cc01")
                self.now += 30
            return result

        with patch.object(peer, "get_gist", slow_get):
            self.w.tick()
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)

    def test_a_drill_cannot_raise_an_outage_notice_or_hide_an_unrelated_question(self):
        self.put_message(IN, "20261109T100000Z-0000cc01.json", {"id": "cc01", "at": iso(self.now), "text": "[planned drill: test] dummy"})
        self.w.tick()
        self.now += 700
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)
        self.put_message(IN, "20261109T101200Z-0000cc02.json", {"id": "cc02", "at": iso(self.now), "text": "ordinary question"})
        sample = self.w.tick()["agent"]
        self.assertEqual((sample["pending"], sample["oldest_at"]), (1, int(self.now * 1000)))

    def test_a_question_asked_during_a_drill_this_kvm_knows_of_is_still_owed_an_answer_after_it(self):
        with open(os.path.join(self.w.dir, "drill.json"), "w") as f:
            json.dump({"label": "test", "until": iso(self.now + 900)}, f)
        self.put_message(IN, "20261109T100000Z-0000cc01.json", {"id": "cc01", "at": iso(self.now), "text": "[planned drill: test] a question"})
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)
        self.now += 1000
        self.put_message(IN, "20261109T101640Z-0000cc02.json", {"id": "cc02", "at": iso(self.now), "text": "[planned drill: test] after its end"})
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)

    def test_only_a_settled_turn_updates_the_last_success(self):
        d = os.path.join(os.environ["HOUSESITTER_AGENT_STATE"], "daemon", "logs")
        os.makedirs(d)
        with open(os.path.join(d, "runtime.ndjson"), "w") as f:
            for outcome, at in (("settled", self.now - 60), ("errored", self.now)):
                print(json.dumps({"ts": iso(at), "event": "engine.turn_summary", "meta": {"outcome": outcome}}), file=f)
            f.write('{"ts":')
        self.assertEqual(self.w.tick()["agent"]["last_turn_at"], int(self.now - 60) * 1000)

    def test_sitter_state_changes_wake_once_each(self):
        self.w.tick()
        self.assertEqual(self.ouro_calls(), [])  # a healthy first look is the baseline
        self.write_status("filevault", "filevault")
        self.w.tick()
        self.w.tick()
        self.write_status("filevault", "login")
        self.w.tick()
        wakes = self.wakes()
        self.assertEqual([(w["--source"], w["--type"]) for w in wakes], [("sitter", "state-changed")] * 2)
        self.assertIn("filevault", wakes[0]["--summary"])
        self.assertIn("(was healthy, desktop)", wakes[0]["--summary"])
        self.assertIn("login", wakes[1]["--summary"])
        self.assertEqual(json.loads(slurp(wakes[1]["--payload"]))["status"]["obs"]["screen"], "login")

    def test_a_healthy_mac_that_locks_wakes_nobody_and_trouble_after_it_does(self):
        self.w.tick()
        for screen in ("login", "desktop", "login"):
            self.write_status("healthy", screen)
            self.w.tick()
        self.assertEqual(self.ouro_calls(), [])
        self.write_status("hung", "login")
        self.w.tick()
        self.write_status("healthy", "login")
        self.w.tick()
        self.assertEqual([w["--type"] for w in self.wakes()], ["state-changed"] * 2)

    def test_a_quiet_sitter_wakes_once_and_again_when_back(self):
        self.w.tick()
        self.write_status(age=200, interval=60)
        self.w.tick()
        self.w.tick()
        self.write_status()
        self.w.tick()
        self.assertEqual([w["--type"] for w in self.wakes()], ["heartbeat-stale", "heartbeat-back"])
        self.assertTrue(all(w["--source"] == "sitter" for w in self.wakes()))

    def test_no_status_file_is_a_quiet_sitter(self):
        os.rename(os.path.join(self.home, "status.json"), os.path.join(self.home, "gone.json"))
        self.w.tick()
        self.assertEqual([(w["--source"], w["--type"]) for w in self.wakes()], [("sitter", "heartbeat-stale")])

    def test_a_bad_status_file_never_crashes_it(self):
        with open(os.path.join(self.home, "status.json"), "w") as f:
            f.write("{half a file")
        self.w.tick()
        self.assertEqual(self.ouro_calls(), [])

    def test_the_mini_heartbeat_going_stale_and_coming_back(self):
        self.w.tick()
        self.assertEqual(self.ouro_calls(), [])
        self.now += 20 * 60  # nothing new written for 20 minutes
        self.write_status(age=-20 * 60)  # while the sitter kept writing its own
        self.w.tick()
        self.w.tick()
        self.gh.gists[FLEET]["aris-mac-mini.json"] = json.dumps({"at": iso(self.now - 30)})
        self.w.tick()
        wakes = self.wakes()
        self.assertEqual([(w["--source"], w["--type"]) for w in wakes], [("mini", "heartbeat-stale"), ("mini", "heartbeat-back")])
        self.assertIn("aris-mac-mini's heartbeat is stale", wakes[0]["--summary"])
        self.assertNotEqual(wakes[0]["--id"], wakes[1]["--id"])
        self.assertTrue(json.loads(slurp(wakes[0]["--payload"]))["stale"])

    def test_the_drill_file_is_one_simulated_incident_then_renamed(self):
        os.makedirs(self.state, exist_ok=True)
        drill = os.path.join(self.state, "simulate-incident")
        with open(drill, "w") as f:
            f.write("drill at 21:00")
        self.w.tick()
        self.w.tick()
        wakes = self.wakes()
        self.assertEqual([(w["--source"], w["--type"]) for w in wakes], [("mini", "heartbeat-stale")])
        self.assertTrue(wakes[0]["--id"].startswith("mini-simulated-"))
        self.assertTrue(wakes[0]["--summary"].startswith("DRILL"))
        self.assertIn("end to end like a real incident", wakes[0]["--summary"])
        self.assertIn("Note: drill at 21:00", wakes[0]["--summary"])
        p = json.loads(slurp(wakes[0]["--payload"]))
        self.assertEqual((p["simulated"], p["note"]), (True, "drill at 21:00"))
        self.assertFalse(os.path.exists(drill))
        self.assertEqual(len([n for n in os.listdir(self.state) if n.startswith("simulate-incident.consumed-")]), 1)
        self.assertEqual([q for q in self.gh.requests if q["method"] != "GET"], [])

    def test_network_errors_back_off_without_crashing(self):
        self.gh.fail = True
        self.w.tick()
        errs = [json.loads(ln) for ln in self.lines if json.loads(ln).get("event") == "error"]
        self.assertEqual({e["source"] for e in errs}, {"peer", "mini"})
        n = len(self.gh.requests)
        self.w.tick()
        self.assertEqual(len(self.gh.requests), n)  # backing off: not asked again yet
        self.gh.fail = False
        self.now += 120
        self.w.tick()
        self.assertGreater(len(self.gh.requests), n)

    def test_runs_once_as_a_script(self):
        r = subprocess.run([sys.executable, os.path.join(PLUGIN, "watch.py"), "--once"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=os.environ, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr.decode())
        self.assertEqual(json.loads(r.stdout.decode().splitlines()[0])["event"], "start")


class OnV2(PluginCase):
    """Housesitter on ouro-v2, with a strand on each KVM."""
    def setUp(self):
        super().setUp()
        state = os.path.join(self.dir, "Housesitter.ouro", "state")
        os.environ.update({"HOUSESITTER_AGENT_STATE": state, "HOUSESITTER_FLEET_GIST": "none", "HOUSESITTER_PEER_NAME": "housesitter@aris-mac-mini-kvm"})
        self.write_status()
        self.v2, self.now, self.lines = FakeV2(state), time.time(), []
        self.up = {"aris-mac-mini-kvm": True, "studio-kvm": False}
        self.w = watch.Watcher(clock=lambda: self.now, out=self.lines.append, run=self.doctor)
        settle = patch.object(watch.Watcher.turn, "__defaults__", (0.3,))
        settle.start()
        self.addCleanup(settle.stop)

    def tearDown(self):
        for t in self.v2.turns.values():
            t["over"].set()
        super().tearDown()

    def doctor(self, cmd, **_):
        self.assertEqual(cmd[:2], ["ouro-v2", "doctor"])  # the old engine is never asked for anything
        copies = [{"name": n, "here": here, "alive": True, "stopped": False} for n, here in self.up.items()]
        return subprocess.CompletedProcess(cmd, 0, json.dumps({"data": {"copies": copies}}).encode() if self.up else b"")

    def message(self, mid, host="aris-mac-mini", age=0):
        self.put_message(IN, time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(self.now - age)) + "-%s.json" % mid,
                         {"v": 1, "id": mid, "at": peer.iso(self.now - age), "from": "slugger@" + host, "text": "How is the Mac?"})

    def turns(self):
        return [body["inbound_key"] for path, body in self.v2.asked if path == "/v1/conversations/housesitter-watch/messages"]

    def test_a_message_becomes_one_turn_and_a_reply_to_its_event_answers_it(self):
        self.message("0000aa01")
        self.w.tick()
        self.w.tick()
        self.assertEqual(self.turns(), ["peer-0000aa01"])
        self.assertIn("How is the Mac?", self.v2.asked[0][1]["message"])
        peer.send("Fine.", re_id="peer-0000aa01", ts=self.now)
        self.v2.finish("peer-0000aa01", "Told them.")
        time.sleep(0.2)
        agent = self.w.tick()["agent"]
        self.assertEqual((agent["pending"], agent["last_turn_at"]), (0, int(self.now * 1000)))

    def test_with_its_daemon_down_the_message_waits_and_the_old_engine_never_starts(self):
        self.v2.stop()
        self.message("0000aa02")
        self.w.tick()
        self.assertFalse(json.loads(self.lines[-1])["ok"])
        self.v2.start()
        self.now += 31
        self.w.tick()
        self.assertEqual(self.turns(), ["peer-0000aa02"])

    def test_a_refusal_from_the_daemon_is_no_delivery(self):
        self.v2.refuse = 409
        self.message("0000aa03")
        self.w.tick()
        self.assertIn("answered 409", json.loads(self.lines[-1])["error"])

    def test_a_message_from_another_mac_is_its_own_kvms_while_that_one_is_up(self):
        self.message("0000aa04", host="Studio.local")
        self.w.tick()
        self.assertEqual(self.turns(), [])
        del self.up["studio-kvm"]  # its KVM went quiet
        self.now += 61
        st = self.w.tick()
        self.assertEqual(self.turns(), ["peer-0000aa04"])
        self.assertEqual(st["peer_left"], {})

    def test_one_the_other_strand_has_answered_is_left_alone_for_good(self):
        self.message("0000aa05", host="studio")
        del self.up["studio-kvm"]
        self.put_message(OUT, "20261231T100000Z-0000bb05.json", {"v": 1, "id": "0000bb05", "at": peer.iso(self.now), "from": "housesitter@studio-kvm", "text": "Fine.", "re": "0000aa05"})
        self.w.tick()
        self.now += 61
        self.w.tick()
        self.assertEqual(self.turns(), [])

    def test_a_kvm_that_comes_back_leaves_alone_what_another_answered_for_it(self):
        self.message("0000aa07")
        self.put_message(OUT, "20261231T100000Z-0000bb07.json", {"v": 1, "id": "0000bb07", "at": peer.iso(self.now), "from": "housesitter@studio-kvm", "text": "Fine.", "re": "0000aa07"})
        self.w.tick()
        self.assertEqual(self.turns(), [])

    def test_what_another_strand_answered_never_counts_as_waiting_here(self):
        self.message("0000aa09", host="studio")
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)
        self.put_message(OUT, "20261231T100000Z-0000bb09.json", {"v": 1, "id": "0000bb09", "at": peer.iso(self.now), "from": "housesitter@studio-kvm", "text": "Fine.", "re": "0000aa09"})
        self.now += 61
        self.w.tick()
        self.now += 61
        self.message("0000aa10", host="studio")  # the inbox changes, with the answered one still in it
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)

    def answer(self, mid):
        self.put_message(OUT, "20261231T100000Z-%s.json" % mid[::-1], {"v": 1, "id": mid[::-1], "at": peer.iso(self.now), "from": "housesitter@studio-kvm", "text": "Fine.", "re": mid})

    def test_one_waiting_here_is_cleared_by_another_strands_answer_with_the_inbox_unchanged(self):
        self.message("0000aa11")
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)
        self.now += 31
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)
        self.answer("0000aa11")
        self.now += 31
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)

    def test_reading_the_inbox_here_takes_nothing_over_and_drops_nothing(self):
        self.message("0000aa13", host="studio")
        self.w.tick()
        peer.inbox()
        self.now += 31
        self.assertEqual(self.w.tick()["agent"]["pending"], 0)
        del self.up["studio-kvm"]  # its KVM went quiet before it answered
        self.now += 61
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)
        self.assertEqual(self.turns(), ["peer-0000aa13"])

    def test_a_takeover_whose_wake_failed_is_tried_again_though_he_read_the_inbox(self):
        self.message("0000aa15", host="studio")
        self.w.tick()
        peer.inbox()
        del self.up["studio-kvm"]
        self.v2.refuse = 503
        self.now += 61
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)
        self.v2.refuse = None
        self.v2.asked.clear()
        self.now += 31
        self.assertEqual(self.w.tick()["peer_left"], {})
        self.assertEqual(self.turns(), ["peer-0000aa15"])

    def test_a_message_he_read_himself_wakes_him_no_second_time(self):
        self.message("0000aa14")
        peer.inbox()
        self.w.tick()
        self.assertEqual(self.w.tick()["agent"]["pending"], 1)
        self.assertEqual(self.turns(), [])

    def test_while_it_cannot_tell_who_is_up_a_message_is_kept_not_dropped(self):
        up, self.up = self.up, {}
        self.message("0000aa08", host="studio", age=watch.LEFT_SEC + 5)
        self.w.tick()
        self.now += 61
        self.w.tick()
        self.assertEqual(self.turns(), [])
        self.up = {"aris-mac-mini-kvm": True}
        self.now += 61
        self.w.tick()
        self.assertEqual(self.turns(), ["peer-0000aa08"])

    def test_exactly_one_strand_takes_a_message_from_a_mac_with_no_kvm(self):
        took = []
        for here in ("a-kvm", "b-kvm"):
            self.up = {n: n == here for n in ("a-kvm", "b-kvm")}
            took.append(watch.Watcher(clock=lambda: self.now, run=self.doctor).whose({"id": "x", "from": "ouroboros@laptop"}))
        self.assertEqual(took, ["mine", "another's"])

    def test_an_answer_that_comes_after_another_strands_is_not_sent(self):
        self.put_message(OUT, "20261231T100000Z-0000bb06.json", {"v": 1, "id": "0000bb06", "at": peer.iso(self.now - 5), "from": "housesitter@studio-kvm", "text": "Fine.", "re": "0000aa06"})
        got = peer.send("Fine, I think.", re_id="0000aa06", ts=self.now)
        self.assertIn("another strand", got["status"])
        self.assertEqual([m["id"] for m in peer.messages(peer.get_gist(OUT)[2])], ["0000bb06"])
        self.assertEqual(peer.send("One more thing.", ts=self.now)["status"], "sent")

class TheApp(PluginCase):
    """What the watcher tells the agent's daemon of the app on its KVM: a real page, with a stand-in for `tailscale`."""
    def setUp(self):
        super().setUp()
        state = os.path.join(self.dir, "Housesitter.ouro", "state")
        os.environ["HOUSESITTER_AGENT_STATE"] = state
        self.v2, self.lines = FakeV2(state), []
        self.addCleanup(lambda: self.v2.server and self.v2.stop())
        self.installed = os.path.join(os.environ["HOUSESITTER_HOME"], "page.py")
        open(self.installed, "w").close()
        self.page = page.serve(0)
        self.addCleanup(self.page.server_close)
        threading.Thread(target=self.page.serve_forever, daemon=True).start()
        self.addCleanup(self.page.shutdown)
        port = self.page.server_address[1]
        ports = patch.object(watch, "APP_PORT", port)
        ports.start()
        self.addCleanup(ports.stop)
        self.net = {"BackendState": "Running", "Self": {"Online": True, "DNSName": "attic-kvm.example.ts.net."}}
        self.owned = os.path.join(self.home, "config.json")
        with open(self.owned, "w") as f:
            json.dump({"owner": "ada@example.com"}, f)
        self.web = {"Web": {"attic-kvm.example.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:%d" % port}}}}}
        self.w = watch.Watcher(out=self.lines.append, run=self.tailscale)

    def tailscale(self, cmd, **_):
        self.assertIn(cmd[1:], (["status", "--json", "--peers=false"], ["serve", "status", "--json"]))  # it only asks
        said = self.net if cmd[1] == "status" else self.web
        if isinstance(said, Exception):
            raise said
        return subprocess.CompletedProcess(cmd, 0, json.dumps(said).encode("utf-8"))

    def told(self, looks=2):
        self.v2.apps = {}
        for _ in range(looks):
            self.w.tell_app()
        return self.v2.apps.get("Housesitter")

    def test_it_looks_where_the_page_is(self):
        self.assertEqual(PORTS, (page.PORT, page.HTTPS_PORT))

    def test_it_says_that_the_app_works_each_time_and_logs_it_once(self):
        self.assertEqual(self.told(), {"works": True})
        self.assertEqual(self.told(), {"works": True})
        self.assertEqual([json.loads(ln)["event"] for ln in self.lines], ["app"])

    def test_each_fault_is_told_with_what_is_wrong(self):
        up, shared = self.net, self.web
        here = shared["Web"]["attic-kvm.example.ts.net:8443"]
        for net, web, why in (
            ({"BackendState": "NeedsLogin"}, shared, "isn't connected (it says NeedsLogin)"),
            ({"BackendState": "Running", "Self": {"Online": False}}, shared, "lost its connection"),
            (dict(up, Self={"Online": True, "DNSName": "loft-kvm.example.ts.net."}), shared, "doesn't share its page under the KVM's name"),
            (up, {}, "run there: tailscale serve --bg --https=8443 http://127.0.0.1:%d" % watch.APP_PORT),
            (up, {"Web": {"attic-kvm.example.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:1"}}}}}, "doesn't share its page"),
            (up, {"Web": {"attic-kvm.example.ts.net:443": here}}, "doesn't share its page"),
            (FileNotFoundError(), shared, "can't tell whether phones reach it"),
            (up, subprocess.TimeoutExpired("tailscale", 10), "can't tell whether phones reach it"),
            ([], shared, "can't tell whether phones reach it"),
        ):
            with self.subTest(why=why, net=net):
                self.net, self.web = net, web
                told = self.told()
                self.assertIs(told["works"], False)
                self.assertIn(why, told["why"])

    def test_an_app_that_lets_nobody_write_does_not_work(self):
        os.remove(self.owned)
        self.assertIn("no owner can be read", self.told()["why"])

    def test_one_bad_look_is_not_told(self):
        self.assertEqual(self.told(), {"works": True})
        web, self.web = self.web, {}
        self.assertIsNone(self.told(looks=1))
        self.web = web
        self.assertEqual(self.told(looks=1), {"works": True})
        self.web = {}
        self.assertIsNone(self.told(looks=1))

    def test_a_page_that_stopped_is_told(self):
        self.page.shutdown()
        self.page.server_close()
        self.assertIn("its page doesn't answer on this KVM", self.told()["why"])

    def test_another_program_on_its_port_is_not_the_app(self):
        with patch.object(watch, "APP_PORT", self.v2.server.server_address[1]):
            self.assertIn("something else answers", self.told()["why"])

    def test_an_ouro_v2_from_before_apps_leaves_no_line_in_the_log(self):
        self.v2.apps = None
        self.w.tell_app()
        self.assertEqual(self.lines, [])

    def test_a_daemon_that_is_down_is_logged_once_and_told_when_it_is_back(self):
        self.v2.stop()
        self.w.tell_app()
        self.w.tell_app()
        self.assertEqual(len(self.lines), 1)
        self.assertIn("error", json.loads(self.lines[0]))
        self.v2.start()
        self.assertEqual(self.told(), {"works": True})

    def test_a_kvm_without_the_app_tells_nothing(self):
        os.remove(self.installed)
        self.assertIsNone(self.told())

    def test_an_agent_still_on_the_old_engine_is_told_nothing(self):
        with patch.object(watch, "on_v2", return_value=False):
            self.assertIsNone(self.told())

    def test_a_fault_in_one_look_does_not_end_the_next(self):
        with patch.object(self.w, "tell_app", side_effect=[RuntimeError("odd"), None, SystemExit]) as looks, patch.object(watch.time, "sleep"):
            self.assertRaises(SystemExit, self.w.keep_telling)
            self.assertEqual([json.loads(ln)["error"] for ln in self.lines], ["RuntimeError: odd"])
            looks.side_effect = [RuntimeError("odd"), SystemExit]
            with patch.object(self.w, "say", side_effect=OSError(28, "No space left on device")):
                self.assertRaises(SystemExit, self.w.keep_telling)

    def test_the_watcher_tells_it_while_it_runs_and_not_with_once(self):
        told = threading.Event()
        with patch.object(watch.Watcher, "keep_telling", lambda w: told.set()), patch.object(watch.Watcher, "say"), patch.object(watch.Watcher, "tick") as tick:
            watch.main(["--once"])
            self.assertFalse(told.is_set())
            tick.side_effect = lambda: told.wait(60) and sys.exit()
            self.assertRaises(SystemExit, watch.main, [])
        self.assertTrue(told.is_set())


if __name__ == "__main__":
    unittest.main()
