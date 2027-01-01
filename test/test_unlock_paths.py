"""The unlock paths our own install runs (housesitter #12-#17): the login window's list of users, the lock screen when
the config allows it, an agent's want_desktop request, attended tests with their own budget, the smart plug's password
and new address, IPv6 without ip6tables, a picture with no viewer, incidents that close, proof frames, and the one
message while it waits to be taught. Real frames where we have them (test/fixtures/comet-grid-20261109.json)."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import base64
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
import zlib
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "device"))
import sitter as W  # noqa: E402
from fake_tables import FakeTables  # noqa: E402
from lock_frames import picture, hdmi_picture, old_lesson  # noqa: E402

W.SLEEP = lambda sec: None


def scratch():
    return tempfile.mkdtemp()  # in the sandbox hermetic.py removes


def fixture(name):
    return {k: dict(v, _lum=base64.b64decode(v["_lum"])) for k, v in json.load(open(os.path.join(HERE, "fixtures", name))).items() if not k.startswith("_")}


G = fixture("comet-grid-20261109.json")
FV = fixture("comet-filevault-20261109.json")
LUM = fixture("comet-lum-20261109.json")
V02 = fixture("comet-restart-v02-20261109.json")
TILE = [0.4785, 0.8729]


class Keys:
    """A KVM that records every key, click and print."""

    def __init__(self):
        self.posts = []

    def post(self, path, body=None, timeout=60):
        self.posts.append((path, body))
        return b'{"ok":true}'

    def get(self, path, timeout=15):
        return b'{"ok":true}'

    def json(self, path):
        raise RuntimeError("no OCR on this KVM")

    def typed(self):
        return [b for p, b in self.posts if p.startswith("/hid/print")]

    def escapes(self):
        return [p for p, _ in self.posts if "Escape" in p]


def screens(*frames):
    """grab() for unlock_steps: each call returns the next frame; the last one repeats."""
    seq = list(frames)

    def grab():
        return seq.pop(0) if len(seq) > 1 else seq[0]
    return grab


def armed(trust="verified"):
    W.save("password.json", {"trust": trust, "why": "test", "at": 1})


PW = lambda name: "correct horse" if name == "mac" else None  # noqa: E731


class Base(unittest.TestCase):
    def setUp(self):
        W.HOME = scratch()
        armed()

    def teach(self, lock=True, grid=True):
        if lock:
            old_lesson(W, [G["field-a"], G["field-b"], G["field-c"]], "the login window's field form", kind="lock")
        if grid:
            W.learn_prompt([G["grid-a"], G["grid-b"], G["grid-c"]], "the list of users", kind="grid", click=TILE)


class GridLesson(Base):
    def test_a_grid_lesson_keeps_its_tile_and_is_never_a_password_prompt(self):
        self.teach(lock=False)
        refs = W.lessons()
        self.assertEqual(refs[0]["kind"], "grid")
        self.assertEqual(refs[0]["click"], TILE)
        for k in ("grid-later", "grid-later-2"):
            self.assertIsNotNone(W.grid_seen(G[k]), k)
            self.assertFalse(W.prompt_seen(G[k])[0], "a list of users is never typed into")

    def test_a_grid_needs_the_tile(self):
        with self.assertRaises(ValueError):
            W.learn_prompt([G["grid-a"], G["grid-b"], G["grid-c"]], "x", kind="grid")
        with self.assertRaises(ValueError):
            W.learn_prompt([G["grid-a"], G["grid-b"], G["grid-c"]], "x", kind="grid", click=[1.4, 0.5])

    def test_the_real_screens_stay_apart(self):
        self.teach()
        for k in ("field-a", "lock-x", "folded"):
            self.assertIsNone(W.grid_seen(G[k]), k)
            self.assertEqual(W.prompt_seen(G[k])[3], "lock", k)
        for k in ("filevault-023155", "filevault-023232"):
            self.assertIsNone(W.grid_seen(FV[k]), k)
        self.assertIsNone(W.grid_seen(LUM["desktop"]))
        self.assertEqual(W.lesson_counts(), {"boot": 0, "lock": 1, "grid": 1})


class StructuredLockLesson(Base):
    def teach_lock(self):
        frames = [W.frame_features(*picture()) for _ in range(3)]
        W.learn_prompt(frames, "synthetic field and Touch ID hint")

    def test_wallpaper_and_joint_layout_change_still_unlock_once(self):
        self.teach_lock()
        f = W.frame_features(*picture(wallpaper=1, dx=8, dy=-12, scale=2))
        k = Keys()
        result = W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", "request",
                                secret=PW, grab=screens(f, LUM["desktop"]))
        self.assertIn("desktop is back", result)
        self.assertEqual(k.typed(), [b"correct horse"])

    def test_small_shifts_do_not_depend_on_the_sampling_phase(self):
        for width, height in ((1280, 720), (2560, 1440)):
            f = W.frame_features(*hdmi_picture(width, height))
            ref = dict(W.lock_lesson([f] * 3), kind="lock")
            for dx, dy in ((0, 1), (0, 2), (0, 3), (1, 0), (-2, 3)):
                with self.subTest(size=(width, height), shift=(dx, dy)):
                    shifted = W.frame_features(*hdmi_picture(width, height, dx=dx, dy=dy, wallpaper=1))
                    self.assertTrue(W.prompt_seen(shifted, [ref])[0])

    def test_missing_widgets_wrong_layout_and_desktop_never_receive_password(self):
        self.teach_lock()
        for changes in ({"field": False}, {"hint": False}, {"hint_text": "Enter Password"}, {"hint_dy": -35}, {"desktop": True},
                        {"field": False, "hint": False}):
            with self.subTest(changes=changes):
                f = W.frame_features(*picture(wallpaper=1, **changes))
                k = Keys()
                W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", "request",
                               secret=PW, grab=screens(f), tries=1)
                self.assertEqual(k.typed(), [])

    def test_a_hidden_password_field_is_shown_with_backspace_before_anything_is_typed(self):
        self.teach_lock()
        hidden, shown = (W.frame_features(*picture(wallpaper=1, field=f)) for f in (False, True))
        for by, typed in (("request", [b"correct horse"]), ("rules", [])):
            with self.subTest(by=by):
                k = Keys()
                result = W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", by, secret=PW, grab=screens(hidden, hidden, shown, LUM["desktop"]))
                self.assertEqual(k.typed(), typed)
                pressed = [p for p, _ in k.posts if "Backspace" in p]
                self.assertEqual(len(pressed), 1 if typed else 0, result)
        self.assertEqual(W.eyes_without_ocr({}, {}, picture(wallpaper=1, field=False), {})["screen"], "login")

    def test_backspace_is_pressed_only_on_a_taught_lock_screen_and_never_for_ever(self):
        self.teach_lock()
        for changes in ({"field": False, "hint": False}, {"field": False, "hint_text": "Enter Password"}, {"field": False, "desktop": True}):
            with self.subTest(changes=changes):
                k = Keys()
                W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", "request", secret=PW, grab=screens(W.frame_features(*picture(wallpaper=1, **changes))))
                self.assertEqual([p for p, _ in k.posts if "Backspace" in p], [])
        hidden = W.frame_features(*picture(field=False))
        for cfg, frames in (({"unlock": False}, [hidden]), ({"dry_run": True}, [hidden]), ({}, [hidden, LUM["desktop"]])):
            with self.subTest(cfg=cfg):  # it may not type, or somebody unlocked the Mac meanwhile
                k = Keys()
                W.unlock_steps(cfg, k, {"ledger": []}, 10_000_000, "test", "request", secret=PW, grab=screens(*frames))
                self.assertEqual([p for p, _ in k.posts if "Backspace" in p], [])
        k = Keys()
        W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", "request", secret=PW, grab=screens(hidden))
        self.assertEqual((len([p for p, _ in k.posts if "Backspace" in p]), k.typed()), (2, []))

    def test_after_a_boot_a_hidden_field_over_moving_wallpaper_is_steady_enough_to_act_on(self):
        now = 10_000_000
        for lock_ok, act in ((True, "steps"), (False, "blind")):
            with self.subTest(lock_ok=lock_ok):
                bw, got = {"boot_at": now, "pending": now, "usb_seen": 1.0}, []
                for i in range(12):
                    f = dict(W.frame_features(*picture(field=False)), thumb=[(i % 2) * 200] * 576)
                    bw, a, note = W.boot_tick(bw, now + 60000 + i * 3000, {"usb": 1.0, "mode": (1000, 600), "frame": f, "hidden": True, "lock_ok": lock_ok})
                    got.append(a)
                self.assertIn(act, got)
                self.assertIn("lock screen", bw.get("stuck") or note)

    def test_plain_bright_and_noisy_pictures_are_not_a_lock_screen(self):
        self.teach_lock()
        import random
        rng = random.Random(17)
        f = W.frame_features(*picture())
        for pixels in (bytes([240]) * len(f["_lock"]), bytes([20]) * len(f["_lock"]),
                       bytes(rng.randrange(256) for _ in f["_lock"])):
            self.assertFalse(W.prompt_seen(dict(f, _lock=pixels))[0])

    def test_normal_unlock_policy_and_password_trust_still_apply(self):
        self.teach_lock()
        f = W.frame_features(*picture(wallpaper=1))
        k = Keys()
        W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", "rules", secret=PW, grab=screens(f))
        self.assertEqual(k.typed(), [])
        armed("unverified")
        W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "test", "request", secret=PW, grab=screens(f))
        self.assertEqual(k.typed(), [])

    def test_legacy_lock_match_cannot_bypass_a_structured_lesson(self):
        self.teach()
        self.teach_lock()
        self.assertFalse(W.prompt_seen(G["field-a"])[0])

    def test_a_lesson_needs_the_whole_form_and_never_learns_a_wallpaper(self):
        for changes in ({"field": False}, {"hint": False}, {"name": False}, {"field": False, "hint": False, "name": False}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                W.learn_prompt([W.frame_features(*picture(**changes))] * 3, "not a password form")
        self.assertEqual(W.lessons(), [])
        # A fine texture between the name and the hint isn't a field, and is no trouble behind one.
        with self.assertRaisesRegex(ValueError, "no empty password field"):
            W.lock_lesson([W.frame_features(*picture(wallpaper="grass", field=False))] * 3)
        W.lock_lesson([W.frame_features(*picture(wallpaper="grass"))] * 3)


class FileVaultByContrast(Base):
    """macOS 27.3 shows a dim prompt over the wallpaper: the bright-pixel FileVault lesson scored 44% on it (2026-12-21)."""

    def test_a_contrast_filevault_lesson_unlocks_after_a_boot_and_replaces_the_bright_one(self):
        self.teach()
        W.learn_prompt([W.frame_features(*picture()) for _ in range(3)], "synthetic", kind="boot")
        f = W.frame_features(*picture(wallpaper=1))
        self.assertEqual(W.prompt_seen(f)[0::3], (True, "boot"))
        for changes in ({"field": False}, {"hint": False}, {"hint_text": "Enter Password"}, {"desktop": True}):
            self.assertFalse(W.prompt_seen(W.frame_features(*picture(wallpaper=1, **changes)))[0], changes)


class WhatWasOnTheScreen(Base):
    def test_a_restart_with_no_word_from_the_mac_is_told_once_and_a_normal_one_is_not(self):
        start, late = 1_000_000, 1_000_000 + W.QUIET_MIN * 60000
        for watcher, desktop, quiet in ((start - 5000, False, True), (start - 5000, True, True), (start + 90000, False, False), (None, False, True), (None, True, False)):
            with self.subTest(watcher=watcher, desktop=desktop):
                bw = {"restart_at": start}
                self.assertFalse(W.quiet_restart(bw, late - 1, watcher, desktop), "not yet")
                self.assertEqual(W.quiet_restart(bw, late, watcher, desktop), quiet)
                self.assertFalse(W.quiet_restart(bw, late + 60000, watcher, desktop), "once a restart")

    def test_the_screen_is_kept_root_only_and_only_the_newest(self):
        class Out:
            returncode = 0
            stdout = b"\xff\xd8\xff" + b"x" * 200 + b"\xff\xd9"
        saved, W.LAST_FRAME = W.LAST_FRAME, (b"\0" * 24, 4, 4)
        try:
            paths = [W.keep_screen("refused", now=1000 + i, run=lambda *a, **k: Out) for i in range(W.SCREENS_KEPT + 3)]
        finally:
            W.LAST_FRAME = saved
        self.assertTrue(all(paths))
        self.assertEqual(os.stat(paths[-1]).st_mode & 0o777, 0o600)
        self.assertEqual(sorted(os.listdir(os.path.dirname(paths[-1]))), sorted(os.path.basename(x) for x in paths[-W.SCREENS_KEPT:]))

    def test_no_picture_never_stops_the_refusal(self):
        saved, W.LAST_FRAME = W.LAST_FRAME, None
        try:
            self.assertIsNone(W.keep_screen("refused"))
        finally:
            W.LAST_FRAME = saved

    def test_unlock_is_not_done_when_it_typed_nothing(self):
        steps, W.unlock_steps = W.unlock_steps, lambda *a, **k: "already at the desktop (no steps); nothing typed"
        try:
            r = W.handle({"op": "unlock"}, {"name": "mini"}, Keys(), None, lambda m: None, 10**6, {"ledger": []})
        finally:
            W.unlock_steps = steps
        self.assertEqual((r["ok"], r["code"]), (False, "action-unavailable"))


class FromTheGrid(Base):
    def test_over_ssh_it_clicks_the_tile_types_once_and_sees_the_desktop(self):
        self.teach()
        k, clicks, st = Keys(), [], {"ledger": []}
        res = W.unlock_steps({}, k, st, 10_000_000, "asked for", "request", secret=PW, grab=screens(G["grid-later"], G["field-a"], G["field-a"], LUM["desktop"]),
                             click=lambda x, y: clicks.append((x, y)))
        self.assertIn("desktop is back", res)
        self.assertIn("clicked the account's tile", res)
        self.assertIn("lock-screen prompt it was taught", res)
        self.assertEqual(clicks, [tuple(TILE)])
        self.assertEqual(k.typed(), [b"correct horse"])
        self.assertEqual(k.escapes(), [], "never Escape at a login window")
        self.assertEqual([e["kind"] for e in st["ledger"]], ["unlock"])

    def test_a_dark_screen_gets_a_shift_never_keys(self):
        self.teach()
        k = Keys()
        res = W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "x", "request", secret=PW, grab=screens(None, G["field-a"], LUM["desktop"]), click=lambda x, y: None)
        self.assertIn("woke a dark screen", res)
        self.assertEqual([p for p, _ in k.posts if "send_key" in p][0], "/hid/events/send_key?key=ShiftLeft")
        self.assertEqual(k.typed(), [b"correct horse"])

    def test_at_most_two_clicks_then_it_says_so(self):
        self.teach()
        k, clicks = Keys(), []
        res = W.unlock_steps({}, k, {"ledger": []}, 10_000_000, "x", "request", secret=PW, grab=screens(G["grid-later"]), click=lambda x, y: clicks.append((x, y)))
        self.assertTrue(res.startswith("refused"), res)
        self.assertEqual(len(clicks), 2)
        self.assertEqual(k.typed(), [])

    def test_already_at_the_desktop_types_nothing(self):
        k = Keys()
        res = W.unlock_steps({}, k, {"ledger": []}, 1, "x", "request", secret=PW, grab=screens(LUM["desktop"]))
        self.assertTrue(res.startswith("already at the desktop"))
        self.assertEqual(k.posts, [])

    def test_an_untaught_screen_is_never_typed_into(self):
        k = Keys()
        res = W.unlock_steps({}, k, {"ledger": []}, 1, "x", "request", secret=PW, grab=screens(G["field-a"]), click=lambda x, y: None)
        self.assertIn("blind unlock is unsupported", res)
        self.assertEqual(k.typed(), [])


class WithOcr(Base):
    def test_a_kvm_with_ocr_reads_the_words_and_types_once(self):
        class K(Keys):
            def json(self, path):
                return "FileVault Enter Password Restart"
        k = K()
        res = W.unlock_steps({}, k, {"ledger": []}, 1, "x", "outbox", secret=PW)
        self.assertTrue(res.startswith("typed the password at the filevault prompt it read"), res)
        self.assertEqual(k.typed(), [b"correct horse"])

    def test_with_ocr_a_lock_screen_from_the_outbox_still_needs_the_policy(self):
        class K(Keys):
            def json(self, path):
                return "Ada Enter Password"
        k = K()
        res = W.unlock_steps({"user_names": ["Ada"]}, k, {"ledger": []}, 1, "x", "outbox", secret=PW)
        self.assertTrue(res.startswith("refused"), res)
        self.assertEqual(k.typed(), [])


class Readopt(Base):
    def test_storing_the_same_password_keeps_its_proof_and_a_new_one_resets_it(self):
        saved = W.device_key
        old_in, old_out = sys.stdin, sys.stdout
        try:
            W.device_key = lambda paths=None: (b"k" * 32, "given")
            W.store_secret("mac", "correct horse")
            armed("verified")
            for value, trust in (("correct horse", "verified"), ("battery staple", "unverified")):
                sys.stdin, sys.stdout = io.StringIO(value + "\n"), io.StringIO()
                code = W.main(["store-secret", "mac"])
                out = sys.stdout.getvalue()
                sys.stdin, sys.stdout = old_in, old_out
                self.assertEqual(code, 0)
                self.assertEqual(W.password_gate()["trust"], trust, value)
                self.assertEqual("unchanged" in out, trust == "verified")
                self.assertNotIn(value, out)
        finally:
            W.device_key = saved
            sys.stdin, sys.stdout = old_in, old_out

    def test_look_counts_every_lesson(self):
        self.teach()
        W.save("config.json", {})
        self.assertEqual(W.lesson_counts(), {"boot": 0, "lock": 1, "grid": 1})


class TeachingSafely(Base):
    def test_a_list_of_users_is_never_taught_as_filevault(self):
        W.save("config.json", {"name": "mini"})
        self.assertEqual(W.main(["learn-prompt", "--grid", "0.5", "0.6", "--filevault"]), 2)
        self.assertEqual(W.lessons(), [])

    def test_the_waiting_message_never_suggests_filevault_for_a_screen_it_knows(self):
        self.teach()
        sent = []
        saved = W.usb_last_enum, W.hdmi_mode, W.frame_raw, W.frame_features, W.notify, W.kvm_uptime_s, W.kvm_boot_id
        try:
            W.hdmi_mode = lambda read=None, kvmd=None: (2560, 1440)
            W.frame_raw = lambda kvmd, run=None: (b"", 2560, 1440)
            W.kvm_uptime_s = lambda read=None: 40000
            W.kvm_boot_id = lambda read=None: "b1"
            W.notify = lambda cfg, subject, body, opener=None: sent.append(body) or "posted 200"
            usb = [900.0]
            W.usb_last_enum = lambda dmesg=None, run=None: usb[0]
            W.frame_features = lambda y, w, h: LUM["desktop"]
            W.boot_watch({"name": "mini"}, Keys(), lambda m: None, now=1_000_000)
            W.hdmi_mode = lambda read=None, kvmd=None: None
            W.boot_watch({"name": "mini"}, Keys(), lambda m: None, now=1_003_000)
            W.hdmi_mode = lambda read=None, kvmd=None: (2560, 1440)
            usb[0] = 950.0
            W.frame_features = lambda y, w, h: G["grid-later"]
            for i in range(20):
                W.boot_watch({"name": "mini"}, Keys(), lambda m: None, now=1_006_000 + i * 3000)
        finally:
            W.usb_last_enum, W.hdmi_mode, W.frame_raw, W.frame_features, W.notify, W.kvm_uptime_s, W.kvm_boot_id = saved
        self.assertEqual(len(sent), 1)
        self.assertNotIn("--filevault", sent[0])
        self.assertIn("housesitter unlock mini", sent[0])

    def test_a_failing_lock_watch_never_stops_the_rules(self):
        saved = W.observe, W.unlock_steps
        try:
            W.observe = lambda cfg, kvmd, power, mem, now, *_: {"eyes": "frame", "screen": "login", "video": True, "prompt": {"visible": True, "kind": "lock", "taught": 1, "match": 1.0, "grid": False}}

            def boom(*a, **k):
                raise RuntimeError("kvmd /hid/events/send_mouse_move -> HTTP 503")
            W.unlock_steps = boom
            status = W.once({"name": "mini", "unlock_lock_screen": True}, Keys(), None, lambda m: None, now=5_000_000)
        finally:
            W.observe, W.unlock_steps = saved
        self.assertIn("failed: kvmd", status["obs"]["lock_watch"])
        self.assertTrue(os.path.exists(os.path.join(W.HOME, "status.json")))


class LockScreenPolicy(Base):
    """unlock_lock_screen: off by default (the public product), "on_request" for our install (Ari, 2026-11-08)."""

    def test_off_by_default_nobody_but_you_unlocks_a_lock_screen(self):
        self.teach()
        self.assertEqual(W.lock_policy({}), False)
        for by in ("outbox", "rules", "boot-watch", "lock-watch"):
            k, clicks = Keys(), []
            res = W.unlock_steps({}, k, {"ledger": []}, 1, "x", by, secret=PW, grab=screens(G["grid-later"], G["field-a"]), click=lambda x, y: clicks.append(1))
            self.assertTrue(res.startswith("refused"), (by, res))
            self.assertEqual((clicks, k.typed()), ([], []), by)

    def test_want_desktop_is_refused_when_off(self):
        r = W.handle({"op": "want_desktop", "args": {"minutes": 5}}, {"name": "mini"}, Keys(), None, lambda m: None, 1, {"ledger": []}, via="outbox")
        self.assertEqual(r["code"], "action-unavailable")
        self.assertIn("unlock_lock_screen", r["result"])
        self.assertFalse(W.desktop_wanted(1))

    @patch.object(W, "kvm_boot_id", lambda: "synthetic-boot")
    def test_on_request_an_agent_asks_and_it_unlocks_from_the_grid(self):
        self.teach()
        cfg = {"name": "mini", "unlock_lock_screen": "on_request"}
        now = 10_000_000
        self.assertFalse(W.lock_allowed(cfg, now))
        self.assertEqual(W.kinds_for(cfg, "outbox", now), ("boot",))
        frames = screens(G["grid-later"], G["field-a"], G["field-a"], LUM["desktop"])
        saved = W.grab_frame, W.click_at
        clicks = []
        try:
            W.grab_frame = lambda kvmd: frames()
            W.click_at = lambda kvmd, x, y: clicks.append((x, y))
            W.load_secret = lambda name, key=None: PW(name)
            k = Keys()
            r = W.handle({"op": "want_desktop", "args": {"minutes": 7}}, cfg, k, None, lambda m: None, now, {"ledger": []}, via="outbox")
        finally:
            W.grab_frame, W.click_at = saved
            W.load_secret = REAL_LOAD_SECRET
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["result"]["minutes"], 5, "the outbox ceiling also limits a standing request")
        self.assertIn("desktop is back", r["result"]["unlock"])
        self.assertEqual(clicks, [tuple(TILE)])
        self.assertFalse(W.desktop_wanted(now), "it got the desktop, so the request is over")
        W.want_desktop(7, "outbox:fixture", now)
        self.assertTrue(W.desktop_wanted(now + 4 * 60000))
        self.assertEqual(W.kinds_for(cfg, "outbox", now + 60000), ("boot", "lock", "grid"))
        self.assertFalse(W.desktop_wanted(now + 5 * 60000))
        self.assertFalse(W.desktop_wanted(now + 4 * 60000), "a clock correction must not reopen the expired window")
        W.want_desktop(7, "ssh:fixture", now)
        self.assertTrue(W.desktop_wanted(now + 6 * 60000))
        self.assertFalse(W.desktop_wanted(now + 8 * 60000))

    def test_true_means_any_lock_screen(self):
        self.assertTrue(W.lock_allowed({"unlock_lock_screen": True}, 1))
        self.assertFalse(W.lock_allowed({"unlock_lock_screen": "yes"}, 1), "only true or on_request")
        self.assertTrue(W.after_boot({"unlock_lock_screen": True}, {"screen": "login"}, {}, 1))

    def test_the_boot_watch_follows_the_policy_at_the_list_of_users(self):
        bw, now = None, 1_000_000
        bw, _, _ = W.boot_tick(bw, now, {"usb": 900.0, "mode": (2560, 1440), "frame": LUM["desktop"]}, W.BOOT, 31000)
        bw, _, _ = W.boot_tick(bw, now + 2000, {"usb": 900.0, "mode": None, "frame": None}, W.BOOT, 31000)
        acts = {}
        for lock_ok in (False, True):
            b, got = dict(bw), []
            for i in range(12):
                b, act, _ = W.boot_tick(b, now + 30000 + i * 3000, {"usb": 950.0, "mode": (2560, 1440), "frame": G["grid-later"], "prompt_visible": False, "grid": True, "lock_ok": lock_ok}, W.BOOT, 31010)
                got.append(act)
            acts[lock_ok] = got
        self.assertEqual(acts[False].count("blind"), 1)
        self.assertNotIn("steps", acts[False])
        self.assertIn("steps", acts[True])

    def test_the_lock_watch_unlocks_only_when_allowed(self):
        calls = []
        saved = W.observe, W.unlock_steps
        try:
            W.observe = lambda cfg, kvmd, power, mem, now, *_: {"eyes": "frame", "screen": "login", "video": True, "prompt": {"visible": True, "kind": "lock", "taught": 1, "match": 1.0, "grid": False}}
            W.unlock_steps = lambda cfg, kvmd, st, now, why, by, log=None, secret=None: calls.append(by) or "typed the password; the desktop is back (typed)"
            W.once({"name": "mini"}, Keys(), None, lambda m: None, now=5_000_000)
            self.assertEqual(calls, [])
            W.once({"name": "mini", "unlock_lock_screen": "on_request"}, Keys(), None, lambda m: None, now=5_100_000)
            self.assertEqual(calls, [], "on_request with no request standing")
            W.want_desktop(10, "agent", 5_150_000)
            W.once({"name": "mini", "unlock_lock_screen": "on_request"}, Keys(), None, lambda m: None, now=5_200_000)
            self.assertEqual(calls, ["lock-watch"])
            W.once({"name": "mini", "unlock_lock_screen": "on_request"}, Keys(), None, lambda m: None, now=5_250_000)
            self.assertEqual(calls, ["lock-watch"], "locked again after the desktop was given: it stays locked")
        finally:
            W.observe, W.unlock_steps = saved


    def test_a_mac_locked_after_the_request_stays_locked(self):
        cfg, calls = {"name": "mini", "unlock_lock_screen": "on_request"}, []
        shows = lambda screen: {"eyes": "frame", "screen": screen, "video": True, "prompt": {"visible": screen == "login", "kind": "lock", "taught": 1, "match": 1.0, "grid": False}}
        saved = W.observe, W.unlock_steps
        try:
            W.unlock_steps = lambda cfg, kvmd, st, now, why, by, log=None, *_, **__: calls.append(by) or "already at the desktop (no steps); nothing typed"
            r = W.handle({"op": "want_desktop", "args": {"minutes": 15, "by": "housesitter"}}, cfg, Keys(), None, lambda m: None, 5_000_000, {"ledger": []}, via="ssh")
            self.assertTrue(r["ok"], r)
            W.observe = lambda *_: shows("login")
            W.once(cfg, Keys(), None, lambda m: None, now=5_780_000)
            self.assertEqual(calls, ["want-desktop"], "open when asked, locked 13 minutes later")
            # It couldn't be opened when asked, and then a person opened it: that is the desktop too.
            W.want_desktop(15, "ssh:housesitter", 6_000_000)
            W.observe = lambda *_: shows("desktop")
            W.once(cfg, Keys(), None, lambda m: None, now=5_990_000)
            self.assertTrue(W.desktop_wanted(6_000_000), "a look from before the request says nothing about it")
            W.once(cfg, Keys(), None, lambda m: None, now=6_060_000)
            W.observe = lambda *_: shows("login")
            W.once(cfg, Keys(), None, lambda m: None, now=6_120_000)
            self.assertEqual(calls, ["want-desktop"])
        finally:
            W.observe, W.unlock_steps = saved


REAL_LOAD_SECRET = W.load_secret


class AttendedTests(Base):
    def test_attended_tests_have_their_own_budget(self):
        rules = dict(W.DEFAULTS)
        st = {"ledger": [{"at": 1000 + i, "kind": "unlock", "result": "typed"} for i in range(3)], "desktop_at": 5000}
        self.assertIn("unlock budget used", W.typing_budget(st, 10_000, rules))
        self.assertIsNone(W.typing_budget(st, 10_000, rules, kind="unlock_test"))
        st = {"ledger": [{"at": 1000 + i * 10, "kind": "unlock_test", "result": "typed"} for i in range(30)], "desktop_at": 5000}
        self.assertIn("attended-test budget used (30", W.typing_budget(st, 10_000, rules, kind="unlock_test"))
        self.assertIsNone(W.typing_budget(st, 10_000, rules), "tests never use up the 3 an hour")
        b = W.budgets(st, 10_000, rules)
        self.assertEqual(b["unlock_test_hour"], [30, 30])
        self.assertEqual(b["unlock_hour"], [0, 3])

    def test_tries_since_the_desktop_count_every_kind(self):
        st = {"ledger": [{"at": 6000, "kind": "unlock_test"}, {"at": 7000, "kind": "unlock"}], "desktop_at": 5000}
        self.assertIn("2 tries since", W.typing_budget(st, 100_000, dict(W.DEFAULTS)))

    def test_an_attended_test_needs_a_verified_password_and_ssh(self):
        self.teach()
        armed("trial")
        res = W.type_at_field({}, Keys(), {"ledger": []}, 1, "x", "attended-test", secret=PW, visible=(True, "lock-screen", "frame"))
        self.assertIn("needs a verified password", res)
        r = W.handle({"op": "unlock", "args": {"attended_test": True}}, {}, Keys(), None, lambda m: None, 1, {"ledger": []}, via="outbox")
        self.assertEqual(r["code"], "action-unavailable")

    def test_an_attended_test_is_ledgered_as_one(self):
        self.teach()
        k, st = Keys(), {"ledger": []}
        res = W.unlock_steps({}, k, st, 10_000_000, "x", "attended-test", secret=PW, grab=screens(G["field-a"], LUM["desktop"]))
        self.assertIn("desktop is back", res)
        self.assertEqual([e["kind"] for e in st["ledger"]], ["unlock_test"])


class Plug(unittest.TestCase):
    def setUp(self):
        W.HOME = scratch()


class Ipv6WithoutIp6tables(unittest.TestCase):
    """#12: a GL-RM1PE can't load ip6tables (no modules.dep)."""

    def setUp(self):
        self.run_ = FakeTables(v6=False)

    def test_at_home_too_it_fails_closed_unless_ipv6_reads_back_off(self):
        with self.assertRaises(RuntimeError):
            W.apply_ingress("lan", run=self.run_, v6=True, v6_off=lambda: (False, {"eth0": False}))
        out = W.apply_ingress("lan", run=self.run_, v6=True, v6_off=lambda: (True, {"eth0": True}))
        self.assertIn("IPv6: off on eth0 (read back)", out)

    def test_away_it_fails_closed_unless_ipv6_reads_back_off(self):
        with self.assertRaises(RuntimeError) as e:
            W.apply_ingress("tailnet", run=self.run_, iface_up=lambda i: True, joined=True, v6=True, v6_off=lambda: (False, {"eth0": False, "wlan0": True}))
        self.assertIn("eth0", str(e.exception))
        out = W.apply_ingress("tailnet", run=self.run_, iface_up=lambda i: True, joined=True, v6=True, v6_off=lambda: (True, {"eth0": True}))
        self.assertIn("IPv6: off on eth0 (read back)", out)

    def test_ipv6_off_skips_the_tailnet_and_reads_back(self):
        files = {"/proc/sys/net/ipv6/conf/eth0/disable_ipv6": "0", "/proc/sys/net/ipv6/conf/tailscale0/disable_ipv6": "0"}
        ok, seen = W.ipv6_off_except_tailnet(ifaces=["all", "default", "lo", "eth0", "tailscale0"], read=lambda p: files[p], write=lambda p, v: files.__setitem__(p, v))
        self.assertTrue(ok)
        self.assertEqual(seen, {"eth0": True})
        self.assertEqual(files["/proc/sys/net/ipv6/conf/tailscale0/disable_ipv6"], "0")
        ok, seen = W.ipv6_off_except_tailnet(ifaces=["eth0"], read=lambda p: "0", write=lambda p, v: None)
        self.assertFalse(ok)

    def test_a_kernel_without_ipv6(self):
        self.assertIn("this kernel has none", W.apply_ingress("tailnet", run=self.run_, iface_up=lambda i: True, joined=True, v6=False))


class NoViewer(unittest.TestCase):
    """#13: with nobody watching, GLKVM says "streamer": null; the HDMI receiver still knows, and the sitter reads."""

    def setUp(self):
        W.HOME = scratch()

    def test_the_receiver_decides_video_and_a_frame_is_read(self):
        class K(Keys):
            def json(self, path):
                if path == "/streamer":
                    return {"streamer": None}
                raise RuntimeError("no OCR")
        saved = W.hdmi_mode, W.frame_raw, W.frame_features
        try:
            W.hdmi_mode = lambda read=None, kvmd=None: (2560, 1440)
            W.frame_raw = lambda kvmd, run=None: (b"", 2560, 1440)
            W.frame_features = lambda y, w, h: LUM["desktop"]
            obs = W.observe({}, K(), None, {}, 1)
        finally:
            W.hdmi_mode, W.frame_raw, W.frame_features = saved
        self.assertTrue(obs["video"])
        self.assertEqual(obs["hdmi"], "2560x1440")
        self.assertEqual(obs["screen"], "desktop")
        self.assertEqual(obs["eyes"], "frame")
        self.assertNotIn("ocr_error", obs, "#26: the frame route saw, so OCR's failure is a note, not a fault")
        self.assertEqual(obs["ocr_note"], "no OCR")
        self.assertNotIn("no OCR", W.plain_signs(obs), "a note, so never in a message's signs")


class IncidentsClose(unittest.TestCase):
    """#14: no probe and no heartbeat: a ticking desktop is up."""

    def test_a_ticking_desktop_is_healthy_without_a_probe(self):
        self.assertEqual(W.raw_state({"screen": "desktop", "clock_ticking": True, "arp": True, "video": True}), "healthy")
        self.assertEqual(W.raw_state({"screen": "desktop", "clock_ticking": True, "arp": None, "video": True}), "healthy")
        self.assertNotEqual(W.raw_state({"screen": "desktop", "clock_ticking": True, "arp": False, "video": True}), "healthy")
        self.assertNotEqual(W.raw_state({"screen": "desktop", "clock_ticking": None, "arp": True, "video": True}), "healthy")
        self.assertEqual(W.raw_state({"answers": False, "screen": "desktop", "clock_ticking": True, "video": True}), "degraded", "a probe that fails still counts")

    def test_a_filevault_incident_closes_and_is_remembered(self):
        mem, ledger = None, []
        mem, _ = W.tick(mem, ledger, {"screen": "filevault", "video": True, "arp": True}, 0, {"unlock": False, "notify": True})
        self.assertIsNotNone(mem["incident"])
        mem, _ = W.tick(mem, ledger, {"screen": "desktop", "clock_ticking": True, "video": True, "arp": True}, 120000, {"unlock": False, "notify": True})
        self.assertEqual(mem["state"], "healthy")
        self.assertIsNone(mem["incident"])


class ProofFrames(unittest.TestCase):
    """#15: a desktop never leaves the KVM in a proof, unless asked."""

    def setUp(self):
        W.HOME = scratch()
        self.saved = W.frame_raw, W.frame_features, W.LAST_FRAME

    def tearDown(self):
        W.frame_raw, W.frame_features, W.LAST_FRAME = self.saved

    def fake(self, f):
        def raw(kvmd, run=None):
            W.LAST_FRAME = (bytes(16 * 16 * 3 // 2), 16, 16)
            return (bytes(256), 16, 16)
        W.frame_raw = raw
        W.frame_features = lambda y, w, h: f

    def test_desktop_withheld_prompt_kept(self):
        calls = []
        jpeg = b"\xff\xd8" + b"x" * 300 + b"\xff\xd9"
        run = lambda cmd, **k: calls.append(cmd) or type("R", (), {"returncode": 0, "stdout": jpeg})()  # noqa: E731
        self.fake(LUM["desktop"])
        out = W.proof_frame(Keys(), run=run, now=5)
        self.assertEqual((out["reads_as"], out["jpeg"]), ("desktop", None))
        self.assertEqual(calls, [])
        out = W.proof_frame(Keys(), all_frames=True, run=run, now=5)
        self.assertTrue(out["jpeg"])
        old_lesson(W, [FV["filevault-023155"], FV["filevault-023203"], FV["filevault-023210"]], "FileVault", kind="boot")
        self.fake(FV["filevault-023232"])
        out = W.proof_frame(Keys(), run=run, now=6)
        self.assertEqual(base64.b64decode(out["jpeg"]), jpeg)
        self.assertNotIn("scale", " ".join(calls[-1]), "the Comet's ffmpeg has no scale filter")

    def test_no_menu_bar_is_not_enough(self):
        """Fleet-tooling, 2026-11-09: proof kept a logout frame with the Dock and an unread badge, because a frame without
        a menu bar read as prompt_like. Now a non-desktop frame is kept only at a taught screen or during a boot."""
        jpeg = b"\xff\xd8" + b"x" * 300 + b"\xff\xd9"
        run = lambda cmd, **k: type("R", (), {"returncode": 0, "stdout": jpeg})()  # noqa: E731
        now = 10 ** 12
        self.fake(V02["logout"])
        out = W.proof_frame(Keys(), run=run, now=now)
        self.assertEqual(out["reads_as"], "prompt_like")
        self.assertIsNone(out["jpeg"])
        self.assertIn("not a taught screen", out["withheld"])
        self.assertTrue(W.proof_frame(Keys(), all_frames=True, run=run, now=now)["jpeg"])
        W.save("state.json", {"boot": {"pending": now - 60000, "boot_at": now - 60000}})
        self.assertIsNone(W.proof_frame(Keys(), run=run, now=now)["jpeg"], "a bright frame isn't a boot screen, even during a boot")
        # The fixture is full-range grey; the Comet's own luma is limited-range, where this frame's mean is 17 (not black).
        self.fake(dict(V02["apple-logo"], mean=17.2))
        self.assertEqual(W.proof_frame(Keys(), run=run, now=now)["reads_as"], "prompt_like")
        self.assertTrue(W.proof_frame(Keys(), run=run, now=now)["jpeg"], "the boot's Apple logo is the proof")
        W.save("state.json", {"boot": {"pending": now - 16 * 60000, "boot_at": now - 16 * 60000}})
        self.assertIsNone(W.proof_frame(Keys(), run=run, now=now)["jpeg"], "a stale boot grants nothing")

    def test_a_dock_on_a_black_wallpaper_is_not_a_boot_screen(self):
        """Review, 2026-11-09: a desktop whose menu bar hides reads as prompt_like for the whole boot window."""
        logo = V02["apple-logo"]
        self.assertTrue(W.boot_screen(logo))
        dock = dict(logo, thumb=list(logo["thumb"]))
        for x in range(10, 22):
            dock["thumb"][17 * 32 + x] = 200
        self.assertFalse(W.boot_screen(dock))
        banner = dict(logo, thumb=list(logo["thumb"]))
        banner["thumb"][1 * 32 + 28] = 220
        self.assertFalse(W.boot_screen(banner))
        self.assertFalse(W.boot_screen(dict(logo, mean=80)))
        self.assertFalse(W.boot_screen(None))

    def test_a_taught_screen_is_kept_without_a_boot(self):
        jpeg = b"\xff\xd8" + b"x" * 300 + b"\xff\xd9"
        run = lambda cmd, **k: type("R", (), {"returncode": 0, "stdout": jpeg})()  # noqa: E731
        old_lesson(W, [G["field-a"], G["field-b"], G["field-c"]], "the login window's field form", kind="lock")
        self.fake(G["field-a"])
        self.assertTrue(W.proof_frame(Keys(), run=run, now=10 ** 12)["jpeg"])

    def test_withhold_rules(self):
        self.assertIsNone(W.proof_withhold("black", False, None, 0))
        self.assertIsNone(W.proof_withhold("none", False, None, 0))
        self.assertIn("a desktop", W.proof_withhold("desktop", True, {"pending": 0}, 0))
        self.assertIsNone(W.proof_withhold("prompt_like", True, None, 0))


class ARestartInTheDark(unittest.TestCase):
    """A macOS update on 2026-12-23 restarted a Mac twice behind a black screen, and its owner was told twice that it was
    waiting at a password screen. HDMI's video range makes black luma 16. Every picture here is drawn, not recorded."""

    W_, H_ = 1280, 720

    def setUp(self):
        W.HOME = scratch()
        self.sent, self.log = [], []

    def shot(self, *lit, black=16):
        """A black picture with (x0, y0, x1, y1) blocks drawn on it, bright enough to read."""
        y = bytearray([black]) * (self.W_ * self.H_)
        for x0, y0, x1, y1 in lit:
            for row in range(y0, y1):
                y[row * self.W_ + x0:row * self.W_ + x1] = bytes([235]) * (x1 - x0)
        return W.frame_features(bytes(y), self.W_, self.H_)

    def teach(self):
        old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")

    def run_mac(self, minutes, frame, boots=(0,)):
        """Every 3 s the boot watch looks, and every minute the rules do. `boots`: the minutes at which it restarts;
        `frame`: minute -> what is on the screen."""
        start = W.CLOCK_SET + 86400000
        cfg = {"name": "mini", "notify": {"url": "https://example.invalid"}}
        now = [start - 6000]
        usb = lambda **kw: 900.0 + sum(now[0] >= start + b * 60000 for b in boots)  # noqa: E731
        mode = lambda **kw: None if any(-3000 <= now[0] - start - b * 60000 < 0 for b in boots) else (1280, 720)  # noqa: E731
        with patch.multiple(W, usb_last_enum=usb, hdmi_mode=mode, frame_raw=lambda *a, **kw: (b"", 1280, 720),
                            frame_features=lambda *a: frame((now[0] - start) / 60000), kvm_uptime_s=lambda: 40000, kvm_boot_id=lambda: "b1",
                            notify=lambda cfg, title, body, **kw: self.sent.append(((now[0] - start) / 60000, title, body)) or "posted 200",
                            observe=lambda cfg, kvmd, power, mem, at, *_: {"eyes": "frame", "video": True, "screen": "desktop" if frame((at - start) / 60000) is LUM["desktop"] else "filevault" if W.boot_recent(W.load("state.json", {}).get("boot"), at) else "unknown", "clock_ticking": True},
                            boot_status=lambda: None, ustreamer_pids=lambda: [], streamer_forever_set=lambda: False):
            while now[0] <= start + minutes * 60000:
                W.boot_watch(cfg, Keys(), self.log.append, now=now[0])
                if (now[0] - start) % 60000 == 0:
                    W.once(cfg, Keys(), None, self.log.append, now=now[0])
                now[0] += 3000

    def test_black_is_black_in_either_range_and_anything_drawn_on_it_is_not(self):
        for black in (0, 16):
            self.assertEqual(W.classify_frame(self.shot(black=black)), "black", black)
        for name, lit in (("a line of text", (600, 640, 680, 650)), ("a pointer", (640, 360, 650, 376)), ("a progress bar", (540, 500, 740, 504))):
            f = self.shot(lit)
            self.assertLess(f["mean"], W.BOOT["video_black_mean"], name)
            self.assertEqual(W.classify_frame(f), "prompt_like", name)

    def test_a_sparse_prompt_on_black_is_still_recognised(self):
        prompt = self.shot((610, 560, 670, 600), (560, 630, 720, 640))
        self.assertLess(prompt["mean"], W.BOOT["video_black_mean"])
        old_lesson(W, [prompt] * 3, "synthetic", kind="boot")
        self.assertEqual(W.prompt_seen(prompt)[0::3], (True, "boot"))
        self.assertFalse(W.prompt_seen(self.shot())[0])

    def test_real_prompts_are_never_black(self):
        for name, f in [*FV.items(), *G.items(), *LUM.items()]:
            self.assertNotEqual(W.classify_frame(dict(f, lit=0)), "black", name)

    def test_an_update_that_restarts_twice_and_comes_back_says_nothing(self):
        self.teach()
        dark, logo = self.shot(), self.shot((620, 300, 660, 340), (540, 500, 740, 504))
        self.run_mac(25, lambda m: LUM["desktop"] if m >= 13 else logo if m >= 7 else dark, boots=(0, 5))
        self.assertEqual(self.sent, [])

    def test_a_lock_screen_it_knows_is_told_at_once_even_after_an_updates_logo(self):
        self.teach()
        old_lesson(W, [LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
        logo = self.shot((620, 300, 660, 340), (540, 500, 740, 504))
        self.run_mac(5, lambda m: LUM["lock-later"] if m >= 2 else logo)
        self.assertEqual([title for _, title, _ in self.sent], ["mini is waiting at a password screen"])
        self.assertLess(self.sent[0][0], 2.5)
        self.assertEqual(len([line for line in self.log if "not told yet" in line]), 1, "the unknown screen is kept once")

    def test_a_mac_that_stays_dark_is_told_once_ten_minutes_after_its_last_restart(self):
        self.teach()
        dark = self.shot()
        self.run_mac(40, lambda m: dark, boots=(0, 5))
        self.assertEqual([(round(at), title) for at, title, _ in self.sent], [(15, "mini restarted and is not back at work")])
        self.assertIn("a dark screen", self.sent[0][2])

    def test_an_untaught_mac_is_told_of_the_screen_after_the_dark_and_never_of_the_dark(self):
        dark = self.shot()
        self.run_mac(8, lambda m: FV["filevault-023232"] if m >= 3 else dark)
        self.assertEqual([title for _, title, _ in self.sent], ["mini is waiting at a password screen"])
        self.assertGreaterEqual(self.sent[0][0], 3)

    def test_a_black_picture_is_the_dark_that_a_restart_needs(self):
        bw, _, _ = W.boot_tick(None, 0, {"usb": 1.0, "mode": (1280, 720), "frame": self.shot()}, W.BOOT, 40000)
        bw, _, note = W.boot_tick(bw, 3000, {"usb": 2.0, "mode": (1280, 720), "frame": None}, W.BOOT, 40000)
        self.assertIn("boot seen", note)


def startup(name, size=1, black=16):
    """The recorded start-up picture, every `size`th pixel of it, with this Mac's black at `black`."""
    with open(os.path.join(HERE, "fixtures", "comet-startup-20261109.json")) as f:
        r = json.load(f)[name]
    (w, h), y = r["size"], zlib.decompress(base64.b64decode(r["y"]))
    y = b"".join(y[row * w:(row + 1) * w:size] for row in range(0, h, size))
    if black == 0:
        y = y.translate(bytes(max(0, min(255, (v - 16) * 255 // 219)) for v in range(256)))
    return y, w // size, h // size


def drawn(y, w, h, *boxes):
    y = bytearray(y)
    for x0, y0, x1, y1, luma in boxes:
        for row in range(y0, y1):
            y[row * w + x0:row * w + x1] = bytes([luma]) * (x1 - x0)
    return W.frame_features(bytes(y), w, h)


class RestartOrLock(Base):
    """#1960: a Mac that restarted to its login screen is logged in; one that woke, or that a person locked, never is.
    The login, lock, FileVault and start-up pictures are recorded; what the Mac does between them is acted out."""
    MATCHERS = (W.prompt_seen, W.grid_seen, W.field_hidden)
    taught = None

    @classmethod
    def setUpClass(cls):
        cls.LOGO = {k: W.frame_features(*startup(k)) for k in ("logo-large", "logo-small")}
        cls.DARK = W.frame_features(bytes([16]) * (320 * 180), 320, 180)
        cls.TERMINAL = W.frame_features(bytes([16]) * (320 * 100) + bytes([200]) * 90 + bytes([16]) * (320 * 80 - 90), 320, 180)  # full screen, black, one line of text
        y, w, h = startup("logo-large")
        cls.ALONE = drawn(y, w, h, (1040, 1275, 1520, 1296, 16))
        cls.LOGIN, cls.LOCKED, cls.FILEVAULT = G["grid-later"], G["lock-x"], FV["filevault-023232"]
        cls.APP = W.frame_features(*picture(wallpaper=1, field=False, hint=False))  # full screen, so no menu bar

    def setUp(self):
        self.fresh()

    def run_mac(self, *scenes, opens="desktop", cfg=None, secret=PW, fails=(), busy=(), between=None, kvm_up=40000, enumerates=True, user_in=None, watch=True, state=None, odd=(), report_after=5, elsewhere=None, break_print=False, unplugged=(), slow=None, clock_set=None, again=(), dark_seen=True):
        """`scenes`: (seconds, picture) in order, after a dark screen and the keyboard enumerating again, which a restart
        and a wake both do. In the first scene that is a login screen, a click on the list of users brings its password
        field and the password brings `opens`; later ones only show what they say. `fails` and `busy`: (from, to) seconds
        with no picture, or with a sitter that doesn't look; `odd`: with one it doesn't know; `unplugged`: with no signal.
        `dark_seen`: False when HDMI had a signal all along, as with stuck video. `again`: the seconds at which the keyboard enumerates once more. `clock_set`: the second the KVM's clock is set; until then it says 1970.
        `slow`: (second, seconds) for the first look from then on, which takes that long and shows its end. `user_in`: the second
        somebody logs in; `report_after` that, or after the sitter's own login, the Mac's own watch (`watch`) reports every
        minute, whatever is on the screen; "silent" is one that stops with the restart for good, False none at all. `elsewhere`: the second from which another computer does. Time passes while it acts."""
        start, k, self.sent, self.typed_at = W.CLOCK_SET + 86400000, Keys(), [], []
        now, first = [start - (6000 if enumerates else 0)], next((i for i, (_, f) in enumerate(scenes) if f in (self.LOGIN, self.LOCKED)), None)
        sec = lambda: (now[0] - start) / 1000  # noqa: E731
        self.now = now
        told_time = lambda: now[0] if clock_set is None or sec() >= clock_set else 20000 + int(sec() * 1000)  # noqa: E731
        within = lambda spans: any(a <= sec() < b for a, b in spans)  # noqa: E731
        post = k.post
        st = W.load("state.json", {})
        st.update({"desktop_at": start - 90000, "watcher": {"by": "mini", "at": start - 60000} if watch else None}, **(state or {}))
        W.save("state.json", st)
        reported = [None]

        def mac_reports():
            since = min([t for t in (user_in, self.typed_at[0] if self.typed_at and opens else None) if t is not None], default=None)
            if elsewhere is not None:
                since = elsewhere
            if watch is True and since is not None and sec() >= since + report_after and (reported[0] is None or sec() - reported[0] >= 60):
                reported[0] = sec()
                st = W.load("state.json", {})
                st["watcher"] = {"by": "mini", "at": told_time()}
                W.save("state.json", st)

        def timed(path, *a, **kw):
            if path.startswith("/hid/print"):
                if break_print:
                    raise OSError("the keyboard is gone")
                self.typed_at.append(sec())
            return post(path, *a, **kw)
        k.post = timed

        def frame(*_):
            if within(odd):
                return self.APP
            at, i = sec(), -1
            for i, (length, _) in enumerate(scenes):
                at -= length
                if at < 0:
                    break
            shown = scenes[i][1]
            if i != first:
                return shown
            if k.typed() and opens:
                return {"desktop": LUM["desktop"], "app": self.APP}[opens]
            return G["field-a"] if any("mouse_button" in p for p, _ in k.posts) else shown

        waits, matched = [slow] if slow else [], {}

        def once(match):  # the lessons don't change during a run, and matching the same picture again is most of its time
            if match not in self.MATCHERS:
                return match  # a test's own, which acts each time it is asked

            def of(f, *a, **kw):
                key = (match, id(f))
                if a or f is None:
                    return match(f, *a, **kw)
                if key not in matched:
                    matched[key] = match(f, **kw)
                return matched[key]
            return of

        def frame_raw(*a, **kw):
            if waits and sec() >= waits[0][0]:
                now[0] += waits.pop()[1] * 1000
            return None if within(fails) else (b"", 2560, 1440)

        def sleep(s):
            now[0] += int(s * 1000)
            mac_reports()
        with patch.multiple(W, prompt_seen=once(W.prompt_seen), grid_seen=once(W.grid_seen), field_hidden=once(W.field_hidden),
                            usb_last_enum=lambda **kw: 900.0 + (enumerates and now[0] >= start) + sum(sec() >= t for t in again), hdmi_mode=lambda **kw: None if (now[0] < start and dark_seen) or within(unplugged) else (2560, 1440),
                            frame_raw=frame_raw, frame_features=frame, SLEEP=sleep,
                            startup_logo=lambda f, bar=True: any(f is v for v in self.LOGO.values()) if bar else f is self.ALONE,
                            kvm_uptime_s=lambda: kvm_up + sec(), kvm_boot_id=lambda: "b1",
                            notify=lambda cfg, title, body, **kw: self.sent.append((sec(), body)) or "posted 200"):
            while sec() < sum(length for length, _ in scenes):
                if not within(busy):
                    W.boot_watch(dict({"name": "mini"}, **(cfg or {})), k, lambda m: None, now=told_time(), secret=secret)
                if between:
                    between(sec(), now[0])
                now[0] += 3000
                mac_reports()
        return k

    def fresh(self, trust="verified"):
        W.HOME = scratch()
        armed(trust)
        if self.taught is None:  # the same lessons every time, and learning them takes longer than the restart
            self.teach()
            type(self).taught = W.lessons()
        W.save("prompt_refs.json", self.taught)

    def assertLoggedIn(self, k, msg=None):
        self.assertEqual(k.typed(), [b"correct horse"], msg)
        self.assertEqual(W.load("state.json", {})["ledger"][-1]["by"], "restart", msg)
        self.assertEqual(self.sent, [], msg)

    def assertLeftAlone(self, k, msg=None):
        self.assertEqual(k.posts, [], "no key, no click: %s" % (msg,))
        self.assertEqual(len(self.sent), 1, "its owner hears of it once: %s" % (msg,))

    def restart(self, *then, logo=9):
        return ((6, self.DARK), (logo, self.LOGO["logo-large"]), (6, self.DARK)) + then

    def test_a_restart_ends_logged_in(self):
        for name, logo in self.LOGO.items():
            for screen in (self.LOGIN, self.LOCKED):
                self.fresh()
                self.assertLoggedIn(self.run_mac((6, self.DARK), (9, logo), (6, self.DARK), (300, screen)), name)
                self.assertGreaterEqual(self.typed_at[0], 21 + 60)

    def test_a_restart_past_filevault_ends_logged_in_though_no_look_caught_the_logo(self):
        old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
        self.assertLoggedIn(self.run_mac((6, self.DARK), (9, self.FILEVAULT), (6, self.DARK), (300, self.LOGIN)))

    def test_a_wake_to_the_lock_screen_or_the_list_of_users_is_left_alone(self):
        for screen in (self.LOCKED, self.LOGIN):
            for user_in in (None, 0):  # None: a watch that has stopped reporting
                self.fresh()
                self.assertLeftAlone(self.run_mac((6, self.DARK), (400, screen), user_in=user_in))
                self.assertIn("If you locked it, there is nothing to do", self.sent[0][1])

    STUCK = {"dark_seen": False, "busy": [(-3, 48), (51, 78), (81, 108)], "fails": [(48, 108)]}  # #2023's log: a revive, then looks that time out

    def test_a_crash_behind_stuck_video_is_seen_as_a_restart(self):
        k = self.run_mac((400, self.LOGIN), user_in=None, watch="silent", **self.STUCK)
        self.assertLeftAlone(k)
        self.fresh()
        old_lesson(W, [v for n, v in sorted(FV.items()) if n.startswith("filevault")][:3], "filevault", kind="boot")
        self.assertEqual(set(self.run_mac((160, self.FILEVAULT), (60, self.DARK), **self.STUCK).typed()), {b"correct horse"})
        self.fresh()
        self.assertLeftAlone(self.run_mac((63, self.DARK), (9, self.LOGO["logo-large"]), (6, self.DARK), (300, self.LOGIN), dark_seen=False, busy=[(-3, 48)], fails=[(48, 54)]), "a virtual machine shows the logo too")
        self.fresh()
        self.run_mac((760, self.APP), watch="silent", **self.STUCK)
        self.assertEqual(len(self.sent), 1, "no screen it knows: its owner still hears")
        self.fresh()  # it was one of the rules' looks that failed, and the picture is back when the keyboard is
        self.assertLeftAlone(self.run_mac((400, self.LOGIN), watch="silent", dark_seen=False, busy=[(-3, 48)], state={"look_failed_at": W.CLOCK_SET + 86400000 - 30000}))

    def test_a_wake_or_a_cable_behind_stuck_video_never_opens_a_locked_screen(self):
        for how in (self.STUCK, {"dark_seen": False, "fails": [(0, 3)]}, {"dark_seen": False, "fails": [(0, 3), (100, 104), (200, 204)], "again": (100, 200)}):
            for screen in (self.LOCKED, self.LOGIN):
                for user_in in (None, 0):  # None: a watch that has stopped reporting
                    self.fresh()
                    self.assertLeftAlone(self.run_mac((500, screen), user_in=user_in, **how), (how, user_in))
        for shown in (self.TERMINAL, self.DARK):  # at work, a virtual machine starts, and the Mac is locked; its own watch is dead
            self.fresh()
            k = self.run_mac((24, shown), (12, self.LOGO["logo-large"]), (3, self.APP), (200, self.LOCKED), user_in=0, watch="silent", dark_seen=False, fails=[(0, 3)])
            self.assertEqual(k.posts, [])
        for watch in (False, "silent"):
            self.fresh()
            self.assertLeftAlone(self.run_mac((800, self.LOCKED), watch=watch, dark_seen=False, fails=[(0, 3), (100, 104)], again=(100,)), "it never restarted, so nothing says so later")

    def test_stuck_video_never_undoes_a_dark_screen_that_was_seen(self):
        k = self.run_mac((6, self.DARK), (201, self.ALONE), (9, self.LOGO["logo-large"]), (6, self.DARK), (200, self.LOGIN), watch="silent", fails=[(190, 193)], again=(200,))
        self.assertLoggedIn(k)

    def test_pulling_the_kvms_power_after_stuck_video_says_nothing(self):
        failed = {"look_failed_at": W.CLOCK_SET + 86400000 - 60000, "boot": {"kvm_boot": "b0"}}
        self.assertEqual((self.run_mac((400, self.LOCKED), user_in=0, enumerates=False, kvm_up=40, state=failed).posts, self.sent), ([], []))

    def test_a_pause_with_good_video_is_not_stuck_video(self):
        self.run_mac((300, self.APP), user_in=0, dark_seen=False, busy=[(-3, 15)])
        self.assertEqual(self.sent, [])

    def test_a_cable_with_the_screen_in_sight_is_still_no_restart(self):
        self.assertEqual((self.run_mac((400, self.LOCKED), dark_seen=False).posts, self.sent), ([], []))

    def test_a_mac_locked_after_its_restart_is_left_alone_however_little_was_seen(self):
        """Somebody logs in at `at` and locks it `gap` seconds later: automatic login, FileVault, or by hand while it waits.
        A desktop is caught, or nothing is: an app, no picture, or a sitter busy elsewhere."""
        for at in (15, 21, 60, 150):
            for gap in (6, 9, 15, 45):
                for what, meanwhile, how in (("a desktop", LUM["desktop"], {}), ("an app", self.APP, {}), ("a dark screen", self.DARK, {}),
                                             ("no picture", self.APP, {"fails": [(at, at + gap)]}), ("a busy sitter", self.APP, {"busy": [(at, at + gap)]})):
                    self.fresh()
                    wait = ((at - 15, self.LOCKED),) if at > 15 else ()
                    k = self.run_mac((6, self.DARK), (9, self.LOGO["logo-large"]), *wait, (gap, meanwhile), (400, self.LOCKED), user_in=at, **how)
                    self.assertTrue(all(t < at for t in self.typed_at), (what, at, gap, self.typed_at))

    def test_a_failed_try_is_told_of_on_a_mac_with_no_watch(self):
        """And one that worked isn't, whatever the screen did just after it. After a long update it types at FileVault too."""
        end, long = ((6, self.DARK), (760, self.LOCKED)), ((720, self.LOGO["logo-large"]),)
        slept = (6, self.DARK), (110, self.LOCKED), (60, self.DARK), (700, self.LOCKED)
        dims = (6, self.DARK), (90, self.LOCKED), (700, self.DARK)
        for opens, before, then, tries, told, how in ((None, long, slept, 2, 1, {}), ("app", (), slept, 1, 1, {}), (None, (), end, 1, 1, {"odd": [(105, 125)]}), ("app", (), end, 1, 0, {"odd": [(105, 125)]}),
                                                      (None, (), dims, 1, 1, {}), ("app", (), dims, 1, 0, {}),
                                                      (None, (), end, 1, 1, {"odd": [(105, 108)]}), ("app", (), end, 1, 0, {"odd": [(105, 108)]}),
                                                      (None, (), end, 1, 1, {"unplugged": [(82, 130)]}), ("app", (), end, 1, 0, {"unplugged": [(82, 130)]})):
            self.fresh()
            old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
            k = self.run_mac((6, self.DARK), *before, (9, self.FILEVAULT), *then, watch=False, opens=opens, **how)
            self.assertEqual((len(k.typed()), len([at for at, _ in self.sent if at > self.typed_at[-1]])), (tries, told), (opens, how, self.sent))
            if (opens, then) == ("app", slept):
                self.assertIn("If you logged in and locked it, there is nothing to do", self.sent[-1][1])

    def test_it_never_says_it_wont_type_while_it_still_may(self):
        self.assertLoggedIn(self.run_mac((6, self.DARK), (21, self.LOGO["logo-large"]), (9, self.APP), (200, self.LOGIN)))
        self.fresh()
        k = self.run_mac((6, self.DARK), (21, self.LOGO["logo-large"]), (400, self.APP))
        self.assertEqual((k.posts, len(self.sent)), ([], 1), self.sent)

    def test_a_locked_screen_stays_locked_whatever_the_macs_own_watch_says(self):
        """None, one that can't reach the KVM, one that died before the restart, and one that is slow to report."""
        day = W.CLOCK_SET + 86400000
        watches = ({"watch": False}, {"watch": "silent"},
                   {"watch": False, "state": {"desktop_at": day - 3 * 86400000, "watcher": {"by": "mini", "at": day - 2 * 86400000}}}, {"report_after": 60}, {"report_after": 90})
        for at in (15, 21, 30, 45, 60, 69, 75):
            for gap in (15, 30, 45):
                for how in watches + ({"watch": "silent", "fails": [(at, at + gap)]}, {"watch": "silent", "busy": [(at, at + gap)]}):
                    self.locked_after(self.APP, at, gap, **how)

    def locked_after(self, shown, at, gap, **how):
        """Somebody logs in `at` seconds after the restart began, uses the Mac for `gap` and locks it."""
        self.fresh()
        wait = ((at - 15, self.LOCKED),) if at > 15 else ()
        k = self.run_mac((6, self.DARK), (9, self.LOGO["logo-large"]), *wait, (gap, shown), (300, self.LOCKED), user_in=at, **how)
        self.assertEqual(k.posts, [], (at, gap, how))
        self.assertLessEqual(len(self.sent), 1, (at, gap, how))

    def test_a_dark_screen_or_no_signal_hides_nobody(self):
        """A black app, a black picture, and a cable out, a Mac used on another display or a KVM that can't say."""
        for at in (15, 21, 45, 60, 69):
            for gap in (15, 45, 120):
                self.locked_after(self.TERMINAL, at, gap, watch="silent")
                self.locked_after(self.DARK, at, gap, watch="silent")
                self.locked_after(self.APP, at, gap, watch="silent", unplugged=[(at, at + gap)])

    def test_a_slow_look_hides_nobody(self):
        """A picture can take a minute, when the KVM's video has to be restarted for it."""
        for looks in range(57, 97, 3):
            for takes in (15, 40, 90):
                self.fresh()
                at, gap = looks + 1, takes - 3
                self.run_mac(*self.restart((at - 21, self.LOCKED), (gap, self.APP), (300, self.LOCKED)), user_in=at, watch="silent", slow=(looks, takes))
                self.assertTrue(all(t < at for t in self.typed_at), (looks, takes, self.typed_at))
                self.fresh()
                k = self.run_mac(*self.restart((400, self.LOCKED)), watch="silent", slow=(looks, takes))
                self.assertEqual(len(k.typed()) + len(self.sent), 1, "logged in, or told why not: %s" % ((looks, takes, self.sent),))

    def test_a_report_at_any_moment_before_the_last_key_stops_it(self):
        self.run_mac(*self.restart((300, self.LOGIN)))
        typed = self.typed_at[0]
        first = W.CLOCK_SET + 86400000
        for name in ("prompt_seen", "grid_seen", "field_hidden", "typing_refusal", "save_state"):
            self.fresh()
            real, done = getattr(W, name), []

            def reporting(*a, **kw):
                if self.now and self.now[0] >= first + int((typed - 5) * 1000) and not done:
                    done.append(1)
                    st = W.load("state.json", {})
                    st["watcher"] = {"by": "mini", "at": self.now[0]}
                    W.save("state.json", st)
                return real(*a, **kw)
            with patch.object(W, name, reporting):
                k = self.run_mac(*self.restart((300, self.LOGIN)))
            self.assertTrue(done, name)
            self.assertEqual(k.typed(), [], name)

    def test_somebody_who_logs_in_as_it_is_about_to_is_never_followed_by_its_password(self):
        for busy in (12, 15, 30):
            for at in range(45, 100, 3):
                self.fresh()
                k = self.run_mac(*self.restart((400, self.LOCKED)), user_in=at, busy=[(at, at + busy)])
                self.assertTrue(all(t < at for t in self.typed_at), (at, busy, self.typed_at))

    def test_a_report_while_it_clicks_stops_it(self):
        self.run_mac(*self.restart((400, self.LOGIN)))
        clicked = self.typed_at[0]
        self.fresh()
        k = self.run_mac(*self.restart((400, self.LOGIN)), user_in=clicked - 6)
        self.assertEqual(k.typed(), [])

    def test_without_reports_up_to_the_restart_it_is_told_of(self):
        """No watch, or one that stopped hours before: its silence says nothing about who is at the Mac."""
        for how in ({"watch": False}, {"state": {"watcher": {"by": "mini", "at": W.CLOCK_SET + 86400000 - 8 * 3600000}}}):
            self.fresh()
            self.assertLeftAlone(self.run_mac(*self.restart((300, self.LOGIN)), **how), how)

    def test_reports_from_elsewhere_or_a_clock_set_back_are_told_not_passed_over(self):
        for how in ({"elsewhere": 0}, {"watch": False, "state": {"watcher": {"by": "mini", "at": W.CLOCK_SET + 86400000 + 40 * 60000}}}):
            self.fresh()
            k = self.run_mac(*self.restart((400, self.LOGIN)), **how)
            self.assertEqual((k.typed(), len(self.sent)), ([], 1), (how, self.sent))
            self.assertIn("has reported since" if "elsewhere" in how else "It restarted or woke", self.sent[0][1])

    def test_a_display_that_sleeps_at_the_login_screen_is_told_of(self):
        for lit in (30, 50):
            self.fresh()
            self.assertLeftAlone(self.run_mac(*self.restart((lit, self.LOGIN), (60, self.DARK), (200, self.LOGIN))), lit)
            self.assertIn("it lost sight of the screen or saw something", self.sent[0][1])
            self.fresh()
            self.assertLeftAlone(self.run_mac(*self.restart((lit, self.LOGIN), (900, self.DARK))), lit)
            self.assertIn("nothing it runs after login has reported since", self.sent[0][1])

    def test_the_logo_can_stand_alone_before_its_bar(self):
        for alone in (3, 18, 60):
            self.fresh()
            # assertLoggedIn: and nobody was told that it never types
            self.assertLoggedIn(self.run_mac((6, self.DARK), (alone, self.ALONE), (9, self.LOGO["logo-large"]), (6, self.DARK), (300, self.LOGIN)), alone)
            self.fresh()
            self.assertEqual(self.run_mac((6, self.DARK), (alone, self.ALONE), (300, self.LOGIN)).posts, [], "without its bar it proves nothing")

    def test_a_login_that_worked_is_never_called_a_wrong_password(self):
        for opens in ("app", "desktop"):
            for used in (30, 60, 300):
                for watch in (True, "silent"):  # one that never reports again is told of, as after any restart
                    self.fresh()
                    k = self.run_mac(*self.restart((60 + used, self.LOCKED), (300, self.LOCKED)), opens=opens, watch=watch)
                    self.assertEqual(len(k.typed()), 1, (opens, used))
                    self.assertEqual([body for _, body in self.sent if watch is True or "nothing it runs after login has reported" not in body], [], (opens, used, watch))

    def test_a_mac_locked_soon_after_its_login_is_not_told_of_as_a_wrong_password(self):
        for used in (6, 9, 15, 30, 40):
            for how in ({"watch": False}, {"watch": "silent"}):
                self.fresh()
                old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
                k = self.run_mac((6, self.DARK), (9, self.FILEVAULT), (6, self.DARK), (62 + used, self.LOCKED), (300, self.LOCKED), opens="app", **how)
                self.assertEqual((len(k.typed()), [b for _, b in self.sent if "didn't open it" in b]), (1, []), (used, how))

    def test_it_says_it_cannot_log_in_only_while_the_mac_still_waits(self):
        k = self.run_mac(*self.restart((160, self.LOGIN)), user_in=82, odd=[(82, 9999)], report_after=60)
        self.assertEqual((k.typed(), self.sent), ([], []))

    def test_a_second_restart_ends_logged_in(self):
        logo = self.LOGO["logo-large"]
        lesson = [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3]
        for dark, enumerates in ((9, 3), (9, 6), (30, 3), (30, 27), (75, 72)):  # from the login screen, only FileVault proves it
            for start, typed in ((self.FILEVAULT, [b"correct horse"]), (logo, [])):
                self.fresh()
                old_lesson(W, lesson, "filevault", kind="boot")
                k = self.run_mac(*self.restart((24, self.LOCKED), (dark, self.DARK), (9, start), (6, self.DARK), (200, self.LOCKED)), again=(45 + enumerates,), opens="desktop")
                self.assertEqual(k.typed(), typed, (dark, enumerates))  # at FileVault itself where that stands long enough
                if not typed:
                    self.assertEqual(len(self.sent), 1, (dark, enumerates))
        self.fresh()  # the screen flickers there, and the keyboard comes back
        self.assertEqual(self.run_mac(*self.restart((6, self.LOCKED), (6, self.DARK), (200, self.LOCKED)), again=(28,), opens="desktop").typed(), [b"correct horse"])
        for bare in (3, 18, 40):  # an update's second part
            self.fresh()
            self.assertLoggedIn(self.run_mac((6, self.DARK), (30, logo), (6, self.DARK), (bare, self.ALONE), (30, logo), (6, self.DARK), (200, self.LOGIN), again=(39,)), bare)
        self.fresh()  # the keyboard comes back just as the screen goes dark
        self.assertLoggedIn(self.run_mac((6, self.DARK), (30, logo), (18, self.DARK), (30, logo), (6, self.DARK), (200, self.LOGIN), again=(36,)))

    def test_the_keyboard_coming_back_never_reopens_a_used_mac(self):
        logo, app = (12, self.LOGO["logo-large"]), (3, self.APP)
        for used, again in ((150, 198), (60, 75), (60, 48)):
            self.fresh()
            k = self.run_mac(*self.restart((24, self.LOCKED), (used, self.TERMINAL), logo, app, (120, self.LOCKED)), user_in=45, watch="silent", again=(again,))
            self.assertEqual(k.posts, [], (used, again))

    def test_a_mac_nothing_was_typed_at_is_told_of(self):
        """Its account's tile was clicked, and the field that came up is one it wasn't taught."""
        old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
        k = self.run_mac((6, self.DARK), (9, self.FILEVAULT), (6, self.DARK), (760, self.LOGIN), watch=False, odd=[(82, 9999)])
        self.assertEqual((k.typed(), len(self.sent)), ([], 1), self.sent)

    def test_it_never_says_it_will_not_type_and_then_does(self):
        k = self.run_mac((6, self.DARK), (33, self.TERMINAL), (9, self.LOGO["logo-large"]), (6, self.DARK), (200, self.LOCKED), opens="desktop")
        self.assertEqual((k.typed(), self.sent), ([b"correct horse"], []))

    def test_a_password_that_may_have_worked_is_not_called_wrong(self):
        old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
        self.run_mac((6, self.DARK), (9, self.FILEVAULT), (6, self.DARK), (84, self.LOCKED), (3, self.APP), (300, self.LOCKED), watch=False, opens=None)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("something else showed for a moment", self.sent[0][1])

    def test_without_a_watch_only_a_password_that_may_have_gone_in_is_silence(self):
        def click(*_):
            raise OSError("timed out")
        start = ((6, self.DARK), (9, self.FILEVAULT), (6, self.DARK))
        for screen, odd, how, broken in ((self.LOCKED, 100, {"break_print": True}, W.click_at), (self.LOGIN, 82, {}, click)):
            self.fresh()
            old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
            with patch.object(W, "click_at", broken):
                k = self.run_mac(*start, (760, screen), watch=False, odd=[(odd, 9999)], **how)
            self.assertEqual((self.typed_at, len([at for at, _ in self.sent if at > odd])), ([], 1), (how, self.sent))

    def test_a_moment_of_something_else_just_after_typing_is_not_a_wrong_password(self):
        start = ((6, self.DARK), (9, self.FILEVAULT), (6, self.DARK))
        for then, how, said in ((((63, self.LOCKED), (300, self.LOCKED)), {"opens": "app"}, "something else showed for a moment"),
                                (((400, self.LOCKED),), {"opens": None, "odd": [(94, 96)]}, "something else showed for a moment"),
                                (((84, self.LOCKED), (6, self.TERMINAL), (300, self.LOCKED)), {"opens": None}, "something else showed for a moment"),
                                (((400, self.LOCKED),), {"opens": None}, "the password it typed didn't open it")):
            self.fresh()
            old_lesson(W, [v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")
            self.run_mac(*start, *then, watch=False, **how)
            self.assertEqual(len(self.sent), 1, self.sent)
            self.assertIn(said, self.sent[0][1])

    def test_a_desktop_seen_after_the_restart_means_the_logo_proves_nothing(self):
        k = self.run_mac(*self.restart((30, LUM["desktop"]), (60, self.TERMINAL), (12, self.LOGO["logo-large"]), (3, self.APP), (120, self.LOCKED)), user_in=21, watch="silent", again=(75,))
        self.assertEqual(k.posts, [])

    def test_a_virtual_machine_starting_in_a_session_after_the_restart(self):
        """The Mac's own watch died with the restart, so only the pictures tell."""
        logo, app = (12, self.LOGO["logo-large"]), (3, self.APP)
        for used in (24, 300):
            for shown, how in ((self.TERMINAL, {}), (self.DARK, {}), (self.APP, {"unplugged": [(45, 45 + used)]})):
                self.fresh()
                k = self.run_mac(*self.restart((24, self.LOCKED), (used, shown), logo, app, (120, self.LOCKED)), user_in=45, watch="silent", **how)
                self.assertEqual((k.posts, len(self.sent) <= 1), ([], True), (used, how, self.sent))
        for before in ((24, self.LOCKED),), ():  # it logs in by itself, or somebody does
            self.fresh()
            k = self.run_mac(*self.restart(*before, (9, self.APP), (30, self.LOGO["logo-large"]), (9, self.APP), (120, self.LOCKED)), user_in=21, watch="silent")
            self.assertEqual(k.posts, [], before)

    def test_a_try_that_fails_says_what_went_wrong(self):
        for how, why in (({"cfg": {"dry_run": True}}, "dry"), ({"break_print": True}, "the keyboard is gone")):
            self.fresh()
            self.run_mac(*self.restart((400, self.LOGIN)), **how)
            self.assertEqual(len(self.sent), 1, (how, self.sent))
            self.assertIn(why, self.sent[0][1])
            self.assertNotIn("lost sight", self.sent[0][1])

    def test_a_mac_it_logged_in_and_somebody_then_locked_is_left_alone(self):
        for screen in (self.LOGIN, self.LOCKED):
            for opens in ("desktop", "app"):
                for stays in (90, 105, 120, 300):
                    self.fresh()
                    k = self.run_mac((3, self.DARK), (6, self.LOGO["logo-large"]), (stays, screen), (400, self.LOCKED), opens=opens)
                    self.assertEqual(len(k.typed()), 1, (opens, stays))
                    self.assertLess(self.typed_at[0], 9 + stays)

    def test_the_rules_seeing_a_desktop_ends_it(self):
        def rules_saw_a_desktop(sec, now):
            if sec == 45:
                st = W.load("state.json", {})
                st["desktop_at"] = now
                W.save("state.json", st)
        self.assertEqual(self.run_mac(*self.restart((400, self.LOCKED)), between=rules_saw_a_desktop).posts, [])

    def test_a_startup_picture_inside_somebodys_session_proves_nothing(self):
        """A full-screen virtual machine starting, right after a wake or a power cut only the KVM had."""
        for before in (0, 3, 30, 20 * 60):
            for how in ({}, {"kvm_up": 5, "enumerates": False}):
                self.fresh()
                k = self.run_mac((3, self.DARK), (before, self.APP), (12, self.LOGO["logo-large"]), (3, self.APP), (400, self.LOCKED), user_in=-60, **how)
                self.assertEqual(k.posts, [], (before, how))
        logo, app, locked = (12, self.LOGO["logo-large"]), (3, self.APP), (100, self.LOCKED)
        wakes = ((3, self.DARK), logo, app, locked), ((3, self.DARK), app, logo, app, locked)
        for watch in ({"watch": False}, {"watch": False, "state": {"watcher": {"by": "mini", "at": W.CLOCK_SET + 86400000 - 20 * 60000}}}, {"user_in": 0}, {"user_in": 0, "report_after": 60}):
            for scenes in wakes:
                for how in ({}, {"kvm_up": 5, "enumerates": False}):
                    self.fresh()
                    self.assertEqual(self.run_mac(*scenes, **watch, **how).posts, [], (watch, how))
            self.fresh()
            k = self.run_mac(*self.restart((24, self.LOCKED), (30, self.TERMINAL), logo, app, locked), **dict(watch, user_in=45))
            self.assertEqual(k.posts, [], watch)

    def test_an_update_that_restarts_twice_ends_logged_in(self):
        """The Mac's watch has been quiet for as long as the first part took, and that still means nobody is logged in."""
        start = W.CLOCK_SET + 86400000
        r = {"stopped": True, "began_at": start, "proof_at": start + 20 * 60000}
        now = start + 21 * 60000
        self.assertTrue(W.reports_stopped(r, start - 60000, now))
        self.assertFalse(W.reports_stopped(dict(r, stopped=False), start - 60000, now))
        self.assertFalse(W.reports_stopped(r, start + 60000, now), "somebody logged in after the first")
        self.assertFalse(W.reports_stopped(r, start - 60000, now + 5 * 60000), "too long ago to be one update")

    def test_a_failed_try_is_told_of_however_long_the_restart_took(self):
        update = (6, self.DARK), (720, self.LOGO["logo-large"]), (6, self.DARK), (110, self.LOCKED)
        for after, how in (((60, self.DARK), (700, self.LOCKED)), {}), (((760, self.LOCKED),), {"odd": [(860, 875)]}):
            self.fresh()
            k = self.run_mac(*update, *after, opens=None, **how)
            self.assertEqual(len(k.typed()), 1, how)
            self.assertEqual(len([at for at, _ in self.sent if at > self.typed_at[0]]), 1, (how, self.sent))
        self.fresh()
        k = self.run_mac(*update, (760, self.LOCKED), opens="app")
        self.assertEqual((len(k.typed()), [at for at, _ in self.sent if at > self.typed_at[0]]), (1, []))

    def test_one_odd_look_changes_nothing(self):
        """An unknown picture (the logo before its bar, say), or a failed one."""
        for screen in (self.LOGIN, self.LOCKED):
            for at in (0, 3, 9, 15, 18, 21, 48, 75, 78, 81, 84, 87):
                for how in ("odd", "fails"):
                    self.fresh()
                    self.assertLoggedIn(self.run_mac(*self.restart((400, screen)), **{how: [(at, at + 1)]}), (at, how))

    def test_a_restart_it_cannot_log_in_says_why_once_however_long_it_took(self):
        why = "It restarted to its login screen, and its housesitter can't log it in: "
        refusals = (("unverified", {}), ("verified", {"cfg": {"unlock": False}}), ("verified", {"secret": lambda name: None}))
        for minutes, (trust, how) in [(1, r) for r in refusals] + [(m, refusals[0]) for m in (14, 17, 60)]:
            self.fresh(trust)
            k = self.run_mac((6, self.DARK), (minutes * 60, self.LOGO["logo-small"]), (6, self.DARK), (15 * 60, self.LOGIN), **how)
            self.assertEqual(k.posts, [], minutes)
            told = [body for at, body in self.sent if at >= 12 + minutes * 60]
            self.assertEqual(len(told), 1, (minutes, how, self.sent))
            self.assertTrue(told[0].startswith(why), told)

    def test_an_update_longer_than_the_boot_watch_still_ends_logged_in(self):
        for minutes in (17, 60):
            self.fresh()
            k = self.run_mac((6, self.DARK), (minutes * 60, self.LOGO["logo-small"]), (6, self.DARK), (300, self.LOGIN))
            self.assertEqual(k.typed(), [b"correct horse"], minutes)

    def test_a_password_that_does_not_open_it_is_tried_once_and_told_only_once_a_slow_login_would_be_done(self):
        k = self.run_mac(*self.restart((600, self.LOCKED)), opens=None)
        self.assertEqual(len(k.typed()), 1)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("the password it typed didn't open it", self.sent[0][1])
        self.assertGreater(self.sent[0][0], self.typed_at[0] + 120)
        self.fresh()
        k = self.run_mac(*self.restart((180, self.LOCKED), (120, self.LOCKED), (30, LUM["desktop"])), opens=None, user_in=150)
        self.assertEqual((len(k.typed()), self.sent), (1, []), "a login that took a minute")

    def test_a_power_cut_that_takes_the_kvm_down_too(self):
        old = {"boot": {"kvm_boot": "b0", "tick_at": W.CLOCK_SET + 86400000 - 58000, "usb_seen": 900.0, "proof_at": W.CLOCK_SET + 1000, "restart": {"phase": "over"}}}
        for up in (5, 60, 120):
            self.fresh()
            k = self.run_mac((21, self.LOGO["logo-large"]), (6, self.DARK), (300, self.LOGIN), kvm_up=up, enumerates=False, state=old)
            self.assertLoggedIn(k, up)
            self.fresh()
            k = self.run_mac((6, self.DARK), (400, self.LOCKED), kvm_up=up, enumerates=False)
            self.assertEqual(k.posts, [], "only the KVM lost power: %s" % up)

    def test_a_kvm_whose_clock_is_not_set_yet(self):
        """It says 1970 until its network is up. The dark screen it saved was hours ago."""
        start = W.CLOCK_SET + 86400000
        for clock_set in (12, 40, 500):
            for off in (60000, 9 * 3600000):
                boot = {"kvm_boot": "b0", "usb_seen": 900.0, "tick_at": start - off, "dark_at": start - off - 5 * 3600000}
                how = {"kvm_up": 5, "enumerates": False, "clock_set": clock_set}
                self.fresh()
                k = self.run_mac((21, self.LOGO["logo-large"]), (6, self.DARK), (200, self.LOGIN), state={"boot": boot, "watcher": {"by": "mini", "at": start - off - 30000}}, **how)
                self.assertLoggedIn(k, (clock_set, off))
                for watcher in (None, {"by": "mini", "at": start - off - 3 * 86400000}):
                    self.fresh()
                    k = self.run_mac((12, self.LOGO["logo-large"]), (3, self.APP), (150, self.LOCKED), watch=False, state={"boot": boot, "watcher": watcher}, **how)
                    self.assertEqual(k.posts, [], ("only the KVM lost power", clock_set, watcher))
                self.fresh()
                k = self.run_mac((12, self.LOGO["logo-large"]), (3, self.APP), (150, self.LOCKED), user_in=0, state={"boot": boot, "watcher": {"by": "mini", "at": start - off - 30000}}, **how)
                self.assertEqual(k.posts, [], ("the Mac's watch goes on", clock_set))

    def test_a_kvm_that_restarted_forgets_the_restart_it_saw(self):
        r = {"phase": "login", "proof": 500, "look": 505, "since": 503}
        self.assertEqual(W.restart_step(r, "login", 508)["phase"], "login")
        self.assertEqual(W.restart_step(r, "login", 40)["phase"], "over")
        obs = {"usb": 1.0, "mode": (2560, 1440), "frame": self.LOCKED, "prompt_visible": True, "prompt_kind": "lock", "kvm_boot": "b2"}
        bw = {"kvm_boot": "b1", "usb_seen": 1.0, "boot_at": 1000, "pending": 1000, "restart": r}
        for up in (30, 508):
            self.assertNotEqual((W.boot_tick(bw, 60000, obs, W.BOOT, up)[0]["restart"] or {}).get("phase"), "login", up)

    def test_the_startup_picture_is_known_at_any_size_and_nothing_else_is(self):
        for name in self.LOGO:
            for size in (1, 2):
                for black in (0, 16):
                    self.assertTrue(W.startup_logo(W.frame_features(*startup(name, size, black))), (name, size, black))
        y, w, h = startup("logo-large")
        logo, bar = (1190, 620, 1362, 822), (1040, 1275, 1520, 1296)
        for why, boxes in {"no bar": [(*bar, 16)], "no logo": [(*logo, 16)], "a line of text too": [(1100, 1000, 1460, 1020, 235)],
                           "a block for a logo": [(1201, 629, 1352, 814, 235)], "a broken bar": [(1200, 1275, 1300, 1296, 16)],
                           "a status icon": [(2500, 10, 2520, 30, 235)]}.items():
            self.assertFalse(W.startup_logo(drawn(y, w, h, *boxes)), why)
            self.assertEqual(W.startup_logo(drawn(y, w, h, *boxes), bar=False), why == "no bar", why)
        self.assertFalse(W.startup_logo(W.frame_features(y, w, h), bar=False))
        for changes in ({}, {"field": False}, {"wallpaper": 1}, {"desktop": True}):
            self.assertFalse(W.startup_logo(W.frame_features(*picture(**changes))), changes)


class WaitingToBeTaught(unittest.TestCase):
    """#16: one message while it waits at a password screen it can't type at, and the log names the lesson."""

    def setUp(self):
        W.HOME = scratch()

    def test_one_message_a_boot_and_the_rules_count_it(self):
        sent = []
        saved = W.usb_last_enum, W.hdmi_mode, W.frame_raw, W.frame_features, W.notify, W.kvm_uptime_s, W.kvm_boot_id
        try:
            W.hdmi_mode = lambda read=None, kvmd=None: (2560, 1440)
            W.frame_raw = lambda kvmd, run=None: (b"", 2560, 1440)
            W.kvm_uptime_s = lambda read=None: 40000
            W.kvm_boot_id = lambda read=None: "b1"
            W.notify = lambda cfg, subject, body, opener=None: sent.append((subject, body)) or "posted 200"
            usb = [900.0]
            W.usb_last_enum = lambda dmesg=None, run=None: usb[0]
            W.frame_features = lambda y, w, h: LUM["desktop"]
            W.boot_watch({"name": "mini"}, Keys(), lambda m: None, now=1_000_000)
            W.hdmi_mode = lambda read=None, kvmd=None: None
            W.boot_watch({"name": "mini"}, Keys(), lambda m: None, now=1_003_000)
            W.hdmi_mode = lambda read=None, kvmd=None: (2560, 1440)
            usb[0] = 950.0
            W.frame_features = lambda y, w, h: FV["filevault-023232"]
            for i in range(20):
                W.boot_watch({"name": "mini"}, Keys(), lambda m: None, now=1_006_000 + i * 3000)
        finally:
            W.usb_last_enum, W.hdmi_mode, W.frame_raw, W.frame_features, W.notify, W.kvm_uptime_s, W.kvm_boot_id = saved
        self.assertEqual(len(sent), 1, sent)
        self.assertIn("mini is waiting at a password screen", sent[0][0])
        self.assertIn("learn-prompt mini --i-see-the-field --filevault", sent[0][1])
        told = W.load("state.json", {})["boot"]["told_at"]
        st = W.load("state.json", {})
        st["mem"] = {"state": "filevault", "since": told, "raw": "filevault", "raw_since": told, "incident": {"started": told - 1000, "notified_at": None, "failed": {}}}
        W.save("state.json", st)
        saved = W.observe
        try:
            W.observe = lambda cfg, kvmd, power, mem, now, *_: {"eyes": "frame", "screen": "filevault", "video": True}
            status = W.once({"name": "mini", "notify": {"url": "x"}}, Keys(), None, lambda m: None, now=told + 11 * 60000)
        finally:
            W.observe = saved
        self.assertEqual(status["incident"]["notified_at"], told)
        self.assertNotIn("notify", [a["kind"] for a in status["actions"]], "it already told you")

    def test_the_log_names_the_lesson(self):
        W.save("password.json", {"trust": "verified"})
        res = W.type_at_field({}, Keys(), {"ledger": []}, 1, "x", "boot-watch", secret=PW, visible=(True, "FileVault", "frame"))
        self.assertTrue(res.startswith("typed the password at the FileVault prompt it was taught"), res)
        self.assertNotIn("prompt_like", res)


if __name__ == "__main__":
    unittest.main()
