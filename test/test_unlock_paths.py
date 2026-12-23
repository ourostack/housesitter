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
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "device"))
import sitter as W  # noqa: E402
from fake_tables import FakeTables  # noqa: E402
from lock_frames import picture, hdmi_picture, REGIONS  # noqa: E402

W.SLEEP = lambda sec: None

SCRATCH = os.path.join(ROOT, ".scratch")


def scratch():
    os.makedirs(SCRATCH, exist_ok=True)
    return tempfile.mkdtemp(dir=SCRATCH)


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
            W.learn_prompt([G["field-a"], G["field-b"], G["field-c"]], "the login window's field form", kind="lock")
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
        W.learn_prompt(frames, "synthetic field and Touch ID hint", regions=REGIONS)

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
            ref = dict(W.lock_lesson([f] * 3, REGIONS), kind="lock")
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

    def test_hint_inside_field_cannot_substitute_for_the_field_border(self):
        # A wider field containing the hint is another layout macOS can show.
        regions = {"field": [0.410, 0.850, 0.590, 536 / 600], "hint": [0.420, 518 / 600, 0.580, 528 / 600]}
        f = W.frame_features(*picture(hint_dy=-27, placeholder=False, field_width=180))
        W.learn_prompt([f] * 3, "synthetic nested hint", regions=regions)
        self.assertTrue(W.prompt_seen(f)[0])
        missing = W.frame_features(*picture(field=False, hint_dy=-27))
        self.assertFalse(W.prompt_seen(missing)[0])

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

    def test_regions_must_be_separate_widgets_not_a_screen_or_wallpaper(self):
        f = W.frame_features(*picture())
        for regions in ({}, {"field": REGIONS["field"]}, {"field": REGIONS["field"], "hint": REGIONS["field"]},
                        {"field": [0, 0, 1, 1], "hint": REGIONS["hint"]}):
            with self.subTest(regions=regions), self.assertRaises(ValueError):
                W.learn_prompt([f] * 3, "bad annotation", regions=regions)
        f = W.frame_features(*picture(field=False, hint=False))
        with self.assertRaises(ValueError):
            W.learn_prompt([f] * 3, "just wallpaper", regions=REGIONS)


class FileVaultByContrast(Base):
    """macOS 27.3 shows a dim prompt over the wallpaper: the bright-pixel FileVault lesson scored 44% on it (2026-12-21)."""

    def test_a_contrast_filevault_lesson_unlocks_after_a_boot_and_replaces_the_bright_one(self):
        self.teach()
        W.learn_prompt([W.frame_features(*picture()) for _ in range(3)], "synthetic", kind="boot", regions=REGIONS)
        f = W.frame_features(*picture(wallpaper=1))
        self.assertEqual(W.prompt_seen(f)[0::3], (True, "boot"))
        for changes in ({"field": False}, {"hint": False}, {"hint_text": "Enter Password"}, {"desktop": True}):
            self.assertFalse(W.prompt_seen(W.frame_features(*picture(wallpaper=1, **changes)))[0], changes)

    def test_regions_are_never_for_a_list_of_users(self):
        with self.assertRaises(ValueError):
            W.learn_prompt([W.frame_features(*picture())] * 3, "x", kind="grid", click=TILE, regions=REGIONS)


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
            W.observe = lambda cfg, kvmd, power, mem, now: {"eyes": "frame", "screen": "login", "video": True, "prompt": {"visible": True, "kind": "lock", "taught": 1, "match": 1.0, "grid": False}}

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
            W.observe = lambda cfg, kvmd, power, mem, now: {"eyes": "frame", "screen": "login", "video": True, "prompt": {"visible": True, "kind": "lock", "taught": 1, "match": 1.0, "grid": False}}
            W.unlock_steps = lambda cfg, kvmd, st, now, why, by, log=None, secret=None: calls.append(by) or "typed the password; the desktop is back (typed)"
            W.once({"name": "mini"}, Keys(), None, lambda m: None, now=5_000_000)
            self.assertEqual(calls, [])
            W.once({"name": "mini", "unlock_lock_screen": "on_request"}, Keys(), None, lambda m: None, now=5_100_000)
            self.assertEqual(calls, [], "on_request with no request standing")
            W.want_desktop(10, "agent", 5_150_000)
            W.once({"name": "mini", "unlock_lock_screen": "on_request"}, Keys(), None, lambda m: None, now=5_200_000)
            self.assertEqual(calls, ["lock-watch"])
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

    def test_digest_auth_answers_a_401(self):
        seen = []

        class R:
            def __init__(self, body): self.body = body
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return self.body

        def opener(req, timeout=5):
            seen.append(req)
            if not req.get_header("Authorization"):
                raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {"WWW-Authenticate": 'Digest qop="auth", realm="shellyplugusg4-abc", nonce="60dc59c6", algorithm=SHA-256'}, io.BytesIO(b""))
            return R(b'{"output": true, "apower": 9.5}')
        p = W.ShellyHttp("http://10.0.0.9", opener=opener, password="s3cret")
        self.assertEqual(p.status(), {"on": True, "watts": 9.5})
        auth = seen[-1].get_header("Authorization")
        f = dict(x.split("=", 1) for x in auth[len("Digest "):].replace('"', "").split(", "))
        h = lambda s: hashlib.sha256(s.encode()).hexdigest()  # noqa: E731
        want = h("%s:%s:%s:%s:auth:%s" % (h("admin:shellyplugusg4-abc:s3cret"), "60dc59c6", f["nc"], f["cnonce"], h("GET:/rpc/Switch.GetStatus?id=0")))
        self.assertEqual(f["response"], want)
        self.assertNotIn("s3cret", auth)

    def test_a_moved_plug_is_found_again_by_its_mac(self):
        urls = []

        class R:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return b'{"output": false, "apower": 0}'

        def opener(req, timeout=5):
            urls.append(req.full_url)
            if "10.0.0.9" in req.full_url:
                raise urllib.error.URLError("no route to host")
            return R()
        p = W.ShellyHttp("http://10.0.0.9", opener=opener, mac="AA:BB:CC:00:11:22", refind=lambda mac: "http://10.0.0.42" if mac == "AA:BB:CC:00:11:22" else None)
        self.assertEqual(p.status(), {"on": False, "watts": 0})
        self.assertEqual(p.url, "http://10.0.0.42")

    def test_find_shelly_asks_every_address_for_the_mac(self):
        got = W.find_shelly("aa:bb:cc:00:11:22", subnet="192.168.50", probe=lambda ip: {"mac": "AABBCC001122"} if ip.endswith(".77") else {"mac": "000000000000"})
        self.assertEqual(got, "http://192.168.50.77")
        self.assertIsNone(W.find_shelly("aa:bb:cc:00:11:22", subnet="192.168.50", probe=lambda ip: {}))

    def test_bluetooth_answers_a_401_with_the_auth_object(self):
        sent = []

        class Gatt:
            def __init__(self):
                self.out = b""

            def __enter__(self): return self
            def __exit__(self, *a): return False

            def write(self, uuid, data):
                if uuid == W.SHELLY_BLE["tx_ctl"]:
                    self.want, self.buf = int.from_bytes(data, "big"), b""
                if uuid == W.SHELLY_BLE["data"]:
                    self.buf += data
                    if len(self.buf) < self.want:
                        return
                    sent.append(json.loads(self.buf))
                    req = sent[-1]
                    rep = {"id": req["id"], "result": {"output": True, "apower": 3}} if "auth" in req else {"id": req["id"], "error": {"code": 401, "message": json.dumps({"realm": "shellyplugusg4-abc", "nonce": 7, "nc": 1})}}
                    self.out = json.dumps(rep).encode()
                    self.parts = [self.out]

            def read(self, uuid):
                if uuid == W.SHELLY_BLE["rx_ctl"]:
                    return len(self.out).to_bytes(4, "big")
                return self.parts.pop(0) if self.parts else b""
        g = Gatt()
        p = W.ShellyBle("AA:BB", connect=lambda mac: g, password="s3cret")
        self.assertEqual(p.status(), {"on": True, "watts": 3})
        auth = sent[-1]["auth"]
        self.assertEqual(sent[-1]["params"], {"id": 0}, "auth goes in the frame, beside params")
        self.assertEqual((auth["realm"], auth["nc"]), ("shellyplugusg4-abc", 1), "firmware before 2.0 sends nc")
        self.assertNotIn("s3cret", json.dumps(sent))
        h = lambda s: hashlib.sha256(s.encode()).hexdigest()  # noqa: E731
        self.assertEqual(auth["response"], h("%s:7:1:%s:auth:%s" % (h("admin:shellyplugusg4-abc:s3cret"), auth["cnonce"], h("dummy_method:dummy_uri"))))
        a2 = W.shelly_rpc_auth({"message": json.dumps({"realm": "r", "nonce": "AAAA"})}, "pw", cnonce=5)
        self.assertEqual(a2["nc"], "00000001", "firmware 2.0+: eight hex digits")

    def test_make_power_reads_the_sealed_password(self):
        key = b"k" * 32
        W.store_secret("plug", "s3cret", key)
        saved = W.load_secret
        try:
            W.load_secret = lambda name, k=None: saved(name, key)
            p = W.make_power({"power": {"kind": "shelly", "url": "http://10.0.0.9", "mac": "AA", "auth": True}})
        finally:
            W.load_secret = saved
        self.assertEqual((p.password, p.mac), ("s3cret", "AA"))
        self.assertIsNone(W.make_power({"power": {"kind": "shelly", "url": "http://10.0.0.9"}}).password)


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
        W.learn_prompt([FV["filevault-023155"], FV["filevault-023203"], FV["filevault-023210"]], "FileVault", kind="boot")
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
        W.learn_prompt([G["field-a"], G["field-b"], G["field-c"]], "the login window's field form", kind="lock")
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
        W.learn_prompt([v for k, v in sorted(FV.items()) if k.startswith("filevault")][:3], "filevault", kind="boot")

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
                            observe=lambda cfg, kvmd, power, mem, at: {"eyes": "frame", "video": True, "screen": "desktop" if frame((at - start) / 60000) is LUM["desktop"] else "filevault" if W.boot_recent(W.load("state.json", {}).get("boot"), at) else "unknown", "clock_ticking": True},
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
        W.learn_prompt([prompt] * 3, "synthetic", kind="boot")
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
        W.learn_prompt([LUM["lock-a"], LUM["lock-b"], LUM["lock-c"]], "lock")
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
            W.observe = lambda cfg, kvmd, power, mem, now: {"eyes": "frame", "screen": "filevault", "video": True}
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
