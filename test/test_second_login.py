"""The second login the sitter opens after a restart (device/sitter.py, "a second login, kept open"), against a pretend
Mac with two logins: it shows drawn screens, and clicks, keys and passwords move it from one to the next. Nothing here is
a recording of a real switch."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import functools
import json
import os
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "device"))
import sitter as W  # noqa: E402
from lock_frames import picture  # noqa: E402
from test_unlock_paths import G, TILE  # noqa: E402

NAMES = {"agent": "Aunt Pat", "second": "Dad East"}
WORDS = {"agent": "the agent's words", "second": "the second person's words"}
OTHER = {"agent": "second", "second": "agent"}
TITLE, ROW = (0.85, 17 / 600), (0.85, 65 / 600)
MIN = 60000
find = W.mark_find


@functools.lru_cache(None)
def drawn(**scene):
    return W.frame_features(*picture(**scene))


@functools.lru_cache(None)
def found(m, frame, *where):
    return find(json.loads(m), FRAMES[frame], *where)


FRAMES = {}


def quick_find(m, f, *where):
    """The real matcher, asked once per picture: the pretend Mac shows the same few again and again."""
    if not m or not f or not f.get("_lock"):
        return None
    FRAMES[id(f)] = f
    return found(json.dumps(m), id(f), *where)


class TwoLogins:
    """A Mac at the agent's desktop. Its screen is what the KVM sees; `report` is what its own check-in says."""

    def __init__(self):
        self.screen, self.who, self.open, self.boot = "desktop", "agent", {"agent"}, "boot-1"
        self.shift, self.busy, self.slow, self.words = 0, 0, 0, dict(WORDS)
        self.dead_menu, self.dead_row, self.refusal = False, None, "form"
        self.posts, self.typed, self.at, self.buffer = [], [], (0, 0), None

    def restart(self, boot):
        self.screen, self.who, self.open, self.boot = "desktop", "agent", {"agent"}, boot
        self.posts, self.typed = [], []

    def frame(self):
        if self.busy:
            self.busy -= 1
            if not self.busy:
                self.screen = "desktop"
            return drawn(who=NAMES[self.who], placeholder=False)
        if self.screen == "list":
            return G["grid-later"]
        if self.screen == "form":
            return drawn(who=NAMES[self.who])
        look = {"wallpaper": 0, "bar_luma": 240} if self.who == "agent" else {"wallpaper": 1, "bar_luma": 20}
        return drawn(field=False, hint=False, name=False, desktop=True, bar=NAMES[self.who], bar_dx=self.shift,
                     other=NAMES[OTHER[self.who]] if self.screen == "menu" else None, **look)

    def report(self, idle):
        return {"mac": "this-mac", "boot": self.boot, "front": self.who if self.screen in ("desktop", "menu") else "login", "open": "second" in self.open, "idle": idle}

    def hit(self, spot):
        return abs(self.at[0] - spot[0] - self.shift / 1000) < 0.02 and abs(self.at[1] - spot[1]) < 0.02

    def click(self):
        if self.screen == "menu" and self.hit(ROW):
            if self.dead_row != self.who:
                self.screen, self.who = "form", OTHER[self.who]
        elif self.screen in ("menu", "desktop") and self.hit(TITLE):
            self.screen = "desktop" if self.screen == "menu" or self.dead_menu else "menu"
        elif self.screen == "list" and abs(self.at[0] - TILE[0]) < 0.01 and abs(self.at[1] - TILE[1]) < 0.01:
            self.screen, self.who = "form", "agent"

    def post(self, path, body=None, timeout=60):
        self.posts.append(path)
        q = {k: v[0] for k, v in parse_qs(urlparse(path).query).items()}
        if "send_mouse_move" in path:
            self.at = tuple((int(q[k]) + 32768) / 65535 for k in ("to_x", "to_y"))
        elif "send_mouse_button" in path and q["state"] == "true":
            self.click()
        elif path.startswith("/hid/print"):
            self.buffer = body.decode()
        elif q.get("key") == "Escape" and self.screen == "form" and not self.busy:
            self.screen = "list"
        elif q.get("key") == "Enter" and self.buffer is not None:
            self.typed.append((self.who if self.screen == "form" else self.screen, self.buffer))
            if self.screen == "form" and self.buffer != self.words[self.who]:
                self.screen = self.refusal
                if self.refusal == "desktop":
                    self.who = "agent"
            elif self.screen == "form":
                self.open.add(self.who)
                if self.who == "second" and self.slow:
                    self.busy = self.slow
                else:
                    self.screen = "desktop"
            self.buffer = None
        return b'{"ok":true}'


THERE_AND_BACK = [("second", WORDS["second"]), ("agent", WORDS["agent"])]


class Base(unittest.TestCase):
    CFG = {"name": "mini", "second_login": "dad"}

    @classmethod
    def setUpClass(cls):
        W.HOME = tempfile.mkdtemp()
        with patch.object(W, "SLEEP", lambda sec: None):
            W.learn_prompt([G["grid-a"], G["grid-b"], G["grid-c"]], "the list of users", kind="grid", click=TILE)
            mac = TwoLogins()
            for who, front in (("second", "agent"), ("agent", "second")):
                mac.screen, mac.who = "menu", front
                W.learn_switch(who, [*TITLE, *ROW], mac.frame, lambda x, y: W.click_at(mac, x, y), user="dad")
                mac.screen, mac.who = "form", who
                left = W.learn_switch(who, [], mac.frame, None, user="dad")["left"]
        assert left == [], left
        cls.lessons = {n: W.load(n, None) for n in ("prompt_refs.json", "second_login.json")}

    def setUp(self):
        W.HOME = tempfile.mkdtemp()
        for name, lesson in self.lessons.items():
            W.save(name, lesson)
        self.seal("mac", "1")
        self.seal("second-login", "1")
        W.set_password_trust("verified", "test")
        self.said, self.now, self.mac = [], int(time.time() * 1000), TwoLogins()
        for name, value in (("SLEEP", lambda sec: None), ("uptime_s", lambda: 1000), ("mark_find", quick_find),
                            ("load_secret", self.unseal),
                            ("notify", self.notify)):
            p = patch.object(W, name, value)
            p.start()
            self.addCleanup(p.stop)

    def seal(self, name, which):
        with open(os.path.join(W.HOME, name + ".cred"), "w") as f:
            f.write("sealed %s %s" % (name, which))

    def unseal(self, name, key=None):
        return WORDS["agent" if name == "mac" else "second"] if os.path.exists(os.path.join(W.HOME, name + ".cred")) else None

    def notify(self, cfg, title, body, *a, **k):
        self.said.append((title, body))
        return "posted 200"

    def state(self):
        return W.load("state.json", {"mem": None, "ledger": []})

    def tick(self, idle=120, cfg=None, minutes=1):
        self.now += minutes * MIN
        st = self.state()
        st["session"] = W.session_report(self.mac.report(idle), self.now)
        W.save("state.json", st)
        return W.second_tick(cfg or self.CFG, self.mac, now=self.now, grab=self.mac.frame)

    def status(self, cfg=None):
        return W.second_status(cfg or self.CFG, self.state(), self.now)

    def restarted(self):
        self.tick()
        self.mac.restart("boot-2")


class AfterARestart(Base):
    def test_it_opens_the_second_login_and_comes_back(self):
        self.assertEqual(self.tick()["phase"], "next")
        self.assertEqual(self.mac.posts, [], "setting it up in the middle of a boot does nothing")
        self.assertEqual(self.status()["state"], "ready")
        self.mac.restart("boot-2")
        self.mac.shift = 30  # other icons have loaded
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK)
        self.assertEqual((self.mac.screen, self.mac.who, self.mac.open), ("desktop", "agent", {"agent", "second"}))
        self.assertEqual(self.tick()["phase"], "open")
        self.assertEqual(self.status()["state"], "open")
        self.assertEqual([e["kind"] for e in self.state()["ledger"]], ["second_login", W.SWITCH_BACK], "FileVault's own tries stay whole")
        self.assertEqual(self.said, [])

    def test_a_login_its_owner_closed_stays_closed_until_the_next_restart(self):
        self.restarted()
        self.tick()
        self.tick()
        self.mac.open.discard("second")
        self.mac.posts = []
        self.tick()
        self.assertEqual(self.mac.posts, [])
        self.assertIn("stays closed", self.status()["text"])
        self.mac.restart("boot-3")
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK)

    def test_it_waits_for_a_person_but_not_for_its_own_nudge(self):
        self.restarted()
        self.tick(idle=5)
        self.assertEqual(self.mac.posts, [])
        self.assertIn("somebody is using the Mac", self.status()["text"])
        self.tick(idle=65 - 5)
        W.save("own_input.json", {"at": self.now + MIN - 4000})
        self.mac.restart("boot-2")
        W.save("second.json", dict(W.load("second.json", {}), phase="wait"))
        self.tick(idle=4)
        self.assertEqual(self.mac.typed, THERE_AND_BACK, "the input 4 seconds ago was the sitter's")

    def test_it_waits_while_another_login_is_in_front(self):
        self.restarted()
        self.mac.who = "second"
        self.tick()
        self.assertEqual(self.mac.posts, [])
        self.assertIn("isn't in front", self.status()["text"])

    def test_three_restarts_in_an_hour_leave_filevaults_tries_alone(self):
        self.tick()
        for n in (2, 3, 4):
            self.mac.restart("boot-%d" % n)
            self.tick()
            self.assertEqual(self.mac.typed, THERE_AND_BACK, n)
            self.tick()
        self.assertIsNone(W.typing_refusal(self.CFG, self.state(), self.now, "unlock"))


class WhenItGoesWrong(Base):
    def test_a_refused_password_is_typed_once_until_it_is_sealed_again(self):
        self.mac.words["second"] = "changed since"
        self.restarted()
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK)
        self.assertEqual((self.mac.screen, self.mac.who), ("desktop", "agent"))
        self.tick()
        self.tick()
        self.assertEqual(len(self.said), 1)
        self.assertIn("refused its password", self.said[0][1])
        self.assertIn("housesitter secret mini second-login --kvm", self.said[0][1])
        self.mac.restart("boot-3")
        self.tick()
        self.assertEqual(self.mac.posts, [])
        self.assertIn("never typed again", self.status()["text"])
        self.mac.words["second"] = WORDS["second"]
        self.seal("second-login", "2")
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK)

    def test_a_slow_login_is_not_a_refused_password(self):
        self.mac.slow = 25
        self.restarted()
        self.tick()
        self.assertEqual(self.tick()["phase"], "open")
        self.assertEqual(self.mac.typed, THERE_AND_BACK)
        self.assertNotIn("refused_cred", W.load("second.json", {}))

    def died(self, **more):
        self.restarted()
        self.tick(idle=5)
        W.save("second.json", dict(W.load("second.json", {}), phase="away", started=self.now, goes=1, **more))

    def test_a_sitter_that_died_on_the_second_desktop_comes_back(self):
        self.died(typed=True)
        self.mac.who, self.mac.open = "second", {"agent", "second"}
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK[1:])
        self.assertEqual(self.tick()["phase"], "open")

    def test_a_sitter_that_died_at_the_second_form_comes_back_and_tries_again(self):
        self.died()
        self.mac.screen, self.mac.who = "form", "second"
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK[1:])
        self.assertEqual(len([p for p in self.mac.posts if "Escape" in p]), 1)
        self.tick()
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK[1:] + THERE_AND_BACK)
        self.assertEqual(self.tick()["phase"], "open")

    def test_a_menu_that_does_not_open_ends_in_one_message_with_nothing_typed(self):
        self.mac.dead_menu = True
        self.restarted()
        for _ in range(5):
            self.tick()
        self.assertEqual(self.mac.typed, [])
        self.assertEqual(len(self.said), 1)
        self.assertIn("--switch-to second <menu x>", self.said[0][1])
        self.assertEqual(self.status()["state"], "failed")

    def test_when_it_cannot_come_back_it_says_which_screen_is_in_front(self):
        self.mac.dead_row = "second"
        self.restarted()
        for _ in range(6):
            self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK[:1])
        self.assertEqual(len(self.said), 1)
        self.assertIn("In front now: the second login's desktop", self.said[0][1])
        self.assertIn("by hand", self.said[0][1])

    def test_a_refusal_that_ends_on_the_list_of_users_is_still_a_refusal(self):
        self.mac.words["second"], self.mac.refusal = "changed since", "list"
        self.restarted()
        self.tick()
        self.tick()
        self.assertIn("refused its password", self.said[0][1])
        self.mac.open.add("second")  # they log in themselves, with the new one
        self.tick()
        self.assertEqual(self.status()["state"], "not-ready", "it's open, but the next restart couldn't open it")
        self.mac.restart("boot-3")
        self.tick()
        self.assertEqual(self.mac.typed, [], "somebody else opening it says nothing about this password")

    def test_the_agents_desktop_is_no_proof_that_the_password_worked(self):
        self.mac.words["second"], self.mac.refusal = "changed since", "desktop"
        self.restarted()
        self.tick()
        self.mac.open.add("second")
        self.tick()
        self.mac.restart("boot-3")
        self.tick()
        self.assertEqual(self.mac.typed, [])
        self.assertIn("never typed again", self.status()["text"])

    def test_a_login_that_opens_after_the_way_back_is_neither_told_nor_a_refused_password(self):
        self.restarted()
        st = {"user": "dad", "boot": "boot-2", "bound": [W.second_stamp(), "this-mac"], "phase": "away", "since": self.now, "started": self.now,
              "goes": 1, "typed": True, "unproven": True, "refused_cred": W.second_cred(), "fail": "it didn't open in time"}
        for opens in (True, False):
            with self.subTest(opens=opens):
                W.save("second.json", st)
                self.now = st["started"]
                self.mac.open.discard("second")
                self.tick()
                self.assertEqual(self.said, [], "it may still be opening")
                if opens:
                    self.mac.open.add("second")
                for _ in range(20):
                    self.tick()
                self.assertEqual(self.status()["state"], "open" if opens else "failed")
                self.assertEqual("refused_cred" in W.load("second.json", {}), not opens)
                self.assertEqual(len(self.said), 0 if opens else 1)
        self.assertNotIn("tries again", self.said[0][1])
        W.save("second.json", dict(st, phase="failed", tell=True, read=self.state()["session"]["at"]))
        for minutes in (5, 20, 1):
            self.now += minutes * MIN
            W.second_tick(self.CFG, self.mac, now=self.now, grab=self.mac.frame)
        self.assertEqual(len(self.said), 2, "told once even if the check-ins stop")

    def test_the_agents_password_is_typed_once_even_if_the_kvm_fails_halfway(self):
        self.restarted()
        typed, real = [], W.type_password

        def halfway(kvmd, pw):
            if pw == WORDS["agent"]:
                typed.append(pw)
                raise OSError("the KVM stopped answering")
            real(kvmd, pw)
        with patch.object(W, "type_password", halfway):
            for _ in range(5):
                self.tick()
        self.assertEqual(len(typed), 1)

    def test_a_menu_click_that_fails_counts_as_a_try(self):
        self.restarted()
        with patch.object(self.mac, "post", side_effect=OSError("no answer")):
            for _ in range(4):
                self.tick()
        self.assertEqual(self.status()["state"], "failed")

    def test_check_ins_that_stop_while_away_are_told_after_an_earlier_wait_was(self):
        self.mac.dead_row = "second"
        self.restarted()
        for _ in range(33):
            self.tick(idle=5)
        self.assertEqual(len(self.said), 1)
        self.tick()
        self.assertTrue(W.second_out())
        self.now += 31 * MIN
        W.second_tick(self.CFG, self.mac, now=self.now, grab=self.mac.frame)
        self.assertEqual(len(self.said), 2)

    def test_a_clock_set_back_while_away_does_not_stall_it(self):
        self.died(typed=True)
        self.mac.who, self.mac.open = "second", {"agent", "second"}
        self.now -= 600 * MIN
        self.tick()
        self.tick()
        self.assertEqual((self.mac.screen, self.mac.who), ("desktop", "agent"))

    def test_the_agents_own_refused_password_is_typed_once_on_the_way_back(self):
        self.mac.words["agent"] = "changed since"
        self.restarted()
        for _ in range(6):
            self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK)
        self.assertIn("the login window", self.said[0][1])

    def test_waiting_long_is_told_once_whatever_it_waits_for(self):
        for waits_for, idle in (("somebody is using the Mac", 5), ("isn't in front", 120), ("stopped saying", None)):
            with self.subTest(waits_for=waits_for):
                self.setUp()
                self.restarted()
                self.mac.who = "agent" if idle != 120 else "second"
                self.tick(idle=5)
                for _ in range(40):
                    if idle is None:
                        self.now += MIN
                        W.second_tick(self.CFG, self.mac, now=self.now, grab=self.mac.frame)
                    else:
                        self.tick(idle=idle)
                self.assertEqual(len(self.said), 1)
                self.assertIn(waits_for, self.said[0][1])

    def test_a_message_that_could_not_be_sent_is_tried_again(self):
        self.mac.dead_menu = True
        self.restarted()
        with patch.object(W, "notify", side_effect=OSError("no network")):
            for _ in range(4):
                self.tick()
        self.assertEqual(self.said, [])
        self.tick()
        self.tick()
        self.assertEqual(len(self.said), 1)


class AnotherMacOrPerson(Base):
    def test_another_computer_that_runs_this_macs_watch_is_not_a_restart(self):
        self.tick()
        st = self.state()
        other = dict(self.mac.report(120), mac="a-laptop", boot="its-own-boot")
        W.watch_check({"by": "laptop", "session": other}, st, self.now, "ssh", self.CFG)
        self.assertEqual(st["session"]["mac"], "this-mac")
        W.watch_check({"by": "laptop"}, st, self.now, "ssh", self.CFG)
        self.assertEqual(st["session"]["mac"], "this-mac")
        self.assertEqual(self.tick()["phase"], "next")

    def test_two_computers_that_report_are_named_with_what_to_do(self):
        self.tick()
        st, other = self.state(), dict(self.mac.report(120), mac="a-laptop")
        st["session"]["by"] = "mini"
        W.watch_check({"by": "laptop", "session": other}, st, self.now, "ssh", self.CFG)
        W.watch_check({"by": "mini", "session": self.mac.report(120)}, st, self.now, "ssh", self.CFG)
        said = W.second_status(self.CFG, st, self.now)
        self.assertEqual(said["state"], "not-ready")
        self.assertRegex(said["text"], "goes by mini.*ignores laptop")
        self.assertIn("watch-kvm mini --uninstall", said["fix"])
        W.watch_check({"by": "mini", "stop": True}, st, self.now, "ssh", self.CFG)
        W.watch_check({"by": "laptop", "session": other}, st, self.now, "ssh", self.CFG)
        self.assertEqual(st["session"]["mac"], "a-laptop")
        self.assertNotIn("not", st["session"])

    def test_a_different_person_needs_their_own_lessons_and_password(self):
        self.tick()
        mum = dict(self.CFG, second_login="mum")
        self.tick(cfg=mum)
        self.mac.restart("boot-2")
        self.tick(cfg=mum)
        self.assertIn("--switch-to second", self.status(mum)["fix"])
        W.save("second_login.json", dict(self.lessons["second_login.json"], user="mum"))
        self.tick(cfg=mum)
        self.assertIn("another person", self.status(mum)["text"])
        self.assertEqual(self.mac.posts, [])
        self.seal("second-login", "2")
        self.assertEqual(self.tick(cfg=mum)["phase"], "away")

    def test_turning_it_off_deletes_the_password_and_the_restart_it_knew(self):
        self.tick()
        W.second_off(self.state(), lambda m: None)
        self.assertEqual([n for n in ("second-login.cred", "second_login.json", "second.json") if os.path.exists(os.path.join(W.HOME, n))], [])
        self.assertTrue(os.path.exists(os.path.join(W.HOME, "mac.cred")))
        self.assertIsNone(self.state()["session"])
        self.mac.restart("boot-2")
        self.assertEqual(self.tick()["phase"], "next")

    def test_a_password_stored_before_it_was_ever_on_is_left_alone(self):
        os.remove(os.path.join(W.HOME, "second_login.json"))
        W.second_off(self.state(), lambda m: None)
        self.assertTrue(os.path.exists(os.path.join(W.HOME, "second-login.cred")))


class NotReady(Base):
    def test_it_touches_nothing_until_everything_for_the_way_there_and_back_is_in_place(self):
        def without(key):
            W.save("second_login.json", {k: v for k, v in self.lessons["second_login.json"].items() if k != key})
        cases = [("--switch-to %s" % words.split()[0], lambda key=key: without(key), {}) for key, _, words in W.SECOND_SCREENS]
        cases += [("--grid", lambda: W.save("prompt_refs.json", []), {}),
                  ("secret mini second-login --kvm", lambda: os.remove(os.path.join(W.HOME, "second-login.cred")), {}),
                  ("setup-mode off", lambda: W.save("setup.json", {"mac": "mini", "until": self.now + 999 * MIN}), {}),
                  ("housesitter doctor mini", lambda: W.set_password_trust("unverified", "test"), {}),
                  ("housesitter doctor mini", lambda: None, {"unlock": False}),
                  (None, lambda: None, {"dry_run": True})]
        for fix, breakit, extra in cases:
            with self.subTest(fix=fix, extra=extra):
                self.setUp()
                self.restarted()
                breakit()
                cfg = dict(self.CFG, **extra)
                self.tick(cfg=cfg)
                self.assertEqual(self.mac.posts, [])
                status = self.status(cfg)
                self.assertEqual(status["state"], "not-ready")
                self.assertIn(fix or "", status.get("fix", ""))
                self.tick(cfg=cfg, minutes=31)
                self.tick(cfg=cfg)
                self.assertEqual(len(self.said), 1, "one message, after half an hour")

    def test_a_check_in_that_says_nothing_about_logins_is_reported(self):
        W.watch_check({"by": "mini"}, self.state(), self.now, "ssh", self.CFG)
        self.assertIsNone(W.second_tick(self.CFG, self.mac, now=self.now, grab=self.mac.frame))
        self.assertIn("watch-kvm mini --install", self.status()["fix"])


class TheAgentsPassword(Base):
    def test_no_lesson_makes_the_second_form_a_place_for_it(self):
        agent, second = drawn(who=NAMES["agent"]), drawn(who=NAMES["second"])
        for kind in ("lock", "boot"):
            W.save("prompt_refs.json", [])
            W.learn_prompt([agent] * 3, "the agent's form", kind=kind)
            self.assertTrue(W.prompt_seen(agent)[0])
            self.assertFalse(W.prompt_seen(second)[0], kind)
            hidden = drawn(who=NAMES["second"], field=False)
            self.assertEqual(W.field_hidden(drawn(who=NAMES["agent"], field=False)), kind == "lock")
            self.assertFalse(W.field_hidden(hidden))
            with patch.object(W, "frame_raw", return_value=picture(who=NAMES["second"])):
                self.assertFalse(W.see_field({}, self.mac, ("boot", "lock"))[0])


class Teaching(Base):
    def test_two_logins_it_cannot_tell_apart_are_refused(self):
        with self.assertRaisesRegex(ValueError, "can't tell this name"):
            W.learn_switch("second", [], lambda: drawn(who=NAMES["agent"]), None, user="dad")
        self.assertEqual(W.second_lessons(), self.lessons["second_login.json"])

    def test_another_resolution_starts_the_lessons_again(self):
        got = W.learn_switch("second", [], lambda: drawn(who=NAMES["second"], scale=2), None, user="dad")
        self.assertEqual(got["left"], ["second_menu", "agent_menu", "agent_form"])

    def test_the_menus_name_has_to_close_the_menu(self):
        self.mac.screen = "menu"
        with self.assertRaisesRegex(ValueError, "didn't close the menu"):
            W.learn_switch("second", [0.5, 0.5, *ROW], self.mac.frame, lambda x, y: W.click_at(self.mac, x, y))

    def test_a_menu_is_taught_on_the_right_desktop(self):
        self.mac.screen = "menu"
        with self.assertRaisesRegex(ValueError, "isn't in front"):
            W.learn_switch("agent", [*TITLE, *ROW], self.mac.frame, None, {"at": self.now, "front": "agent"}, self.now)


class OneAtATime(Base):
    def ask(self, op, cfg=None, **args):
        return W.handle({"op": op, "args": args}, cfg or self.CFG, self.mac, None, lambda m: None, self.now, self.state())

    def test_commands_wait_for_a_run_and_a_run_waits_for_commands(self):
        with W.Hands(alone=True) as mine:
            self.assertTrue(mine)
            for op in ("key", "screenshot"):
                self.assertIn("second login", self.ask(op, combo="a")["result"])
            self.assertTrue(self.ask("watch_check", by="mini")["ok"])
        self.assertEqual(self.mac.posts, [])
        self.restarted()
        with W.Hands():
            self.tick()
            self.assertEqual(self.mac.posts, [])
        self.assertIn("a command is using the Mac", self.status()["text"])
        self.tick()
        self.assertEqual(self.mac.typed, THERE_AND_BACK)

    def test_no_picture_leaves_the_kvm_while_the_other_desktop_may_be_showing(self):
        self.mac.dead_row = "second"
        self.restarted()
        for _ in range(6):
            self.tick()
        self.assertEqual(self.status()["state"], "failed")
        with patch.object(W, "handle_op", return_value={"ok": True}) as through:
            for op, args in (("screenshot", {}), ("look", {}), ("click", {}), ("type", {}), ("key", {}), ("type_secret", {}), ("notify", {"screenshot": True})):
                self.assertFalse(self.ask(op, **args)["ok"], op)
            through.assert_not_called()
            for op in ("notify", "status", "unlock", "power_cycle"):
                self.assertTrue(self.ask(op)["ok"], op)
            self.mac.screen, self.mac.who = "desktop", "agent"
            self.tick()
            self.assertTrue(self.ask("screenshot")["ok"], "the agent's desktop is back")

    def stuck_there(self):
        self.mac.dead_row = "second"
        self.restarted()
        for _ in range(6):
            self.tick()

    def test_turning_it_off_or_naming_somebody_else_keeps_the_other_desktop_private(self):
        for cfg in ({"name": "mini"}, dict(self.CFG, second_login="mum")):
            with self.subTest(cfg=cfg), patch.object(W, "handle_op", return_value={"ok": True}):
                self.setUp()
                self.stuck_there()

                def turn(mac, front):
                    self.now += MIN
                    self.mac.screen, self.mac.who = "desktop", front
                    st = self.state()
                    W.watch_check({"by": "mini", "session": dict(self.mac.report(120), mac=mac)}, st, self.now, "ssh", cfg)
                    if cfg.get("second_login"):
                        W.second_tick(cfg, self.mac, now=self.now, grab=self.mac.frame)
                    else:
                        W.second_off(self.state(), lambda m: None)
                turn("this-mac", "second")
                turn("a-laptop", "agent")
                self.assertFalse(self.ask("screenshot", cfg)["ok"])
                if not cfg.get("second_login"):
                    self.assertFalse(os.path.exists(os.path.join(W.HOME, "second-login.cred")), "the password goes at once")
                turn("this-mac", "agent")
                self.assertTrue(self.ask("screenshot", cfg)["ok"])
                self.assertEqual(os.path.exists(os.path.join(W.HOME, "second.json")), bool(cfg.get("second_login")))

    def test_naming_somebody_else_while_it_is_away_keeps_the_other_desktop_private(self):
        mum, st = dict(self.CFG, second_login="mum"), None
        self.restarted()
        self.tick(idle=5)
        st = self.state()  # the last check-in from before it left says the agent's desktop is in front
        W.save("second.json", dict(W.load("second.json", {}), phase="away", out=True, started=self.now + 1000, goes=1))
        self.mac.who = "second"
        W.save("state.json", st)
        for _ in range(3):
            self.now += 2000
            W.second_tick(mum, self.mac, now=self.now, grab=self.mac.frame)
            self.assertFalse(self.ask("screenshot", mum)["ok"])
        self.assertIn("switches back", self.status(mum)["text"])
        self.assertIn("switches back", self.status({"name": "mini"})["text"], "and after turning it off")
        self.mac.who = "agent"
        self.tick(cfg=mum)
        self.assertFalse(W.second_out())

    def test_a_restart_the_boot_watch_proves_ends_the_block(self):
        self.stuck_there()
        for phase, blocked in (("starting", True), ("proved", False)):
            with patch.object(W, "boot_tick", return_value=({"restart": {"phase": phase}}, None, None)), \
                    patch.object(W, "usb_last_enum", return_value=0), patch.object(W, "hdmi_mode", return_value=None):
                W.boot_watch(self.CFG, self.mac, lambda m: None, self.now)
            self.assertEqual(W.second_out(), blocked)

    def test_its_password_is_never_typed_for_an_agent(self):
        got = self.ask("type_secret", name="second-login", prompt="a prompt", seen="1:x")
        self.assertFalse(got["ok"])
        self.assertEqual(self.mac.posts, [])

    def test_the_check_in_names_the_login_only_when_one_is_configured(self):
        report = self.mac.report(9)
        st = self.state()
        answer = W.watch_check({"by": "mini", "session": report}, st, self.now, "ssh", {"name": "mini"})
        self.assertNotIn("second_login", answer["result"])
        self.assertNotIn("session", st)
        answer = W.watch_check({"by": "mini", "session": report}, st, self.now, "ssh", self.CFG)
        self.assertEqual(answer["result"]["second_login"], "dad")
        self.assertEqual(st["session"], dict(report, at=self.now, by="mini"))


if __name__ == "__main__":
    unittest.main()
