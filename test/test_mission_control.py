"""Mission Control is the one screen without a menu bar where an agent may press a key, and only ctrl+up, which closes it.

The pictures are the top of real macOS 27.3 screens (a made-up Mac, drawn wallpapers), through H.264 as a KVM sends them.
On that same Mac ctrl+up changed nothing at the lock screen, the login window, its list of users or FileVault. Escape
emptied the password field, or left it for the list of users. Of the two pictures with Apple's own wallpaper (other-login,
other-users) only the corner with the icons is kept.
"""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import glob
import os
import struct
import sys
import tempfile
import unittest
import zlib
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "device"))
import sitter as W  # noqa: E402

PICTURES = os.path.join(HERE, "fixtures", "mission-control")
UP = {"op": "key", "args": {"combo": "ctrl+up"}}
OTHERS = ({"op": "key", "args": {"combo": "esc"}}, {"op": "key", "args": {"combo": "up"}}, {"op": "key", "args": {"combo": "ctrl+down"}},
          {"op": "key", "args": {"combo": "ctrl+shift+up"}}, {"op": "key", "args": {"combo": "up+ctrl"}}, {"op": "key", "args": {"combo": "ctrl+up+up"}},
          {"op": "key", "args": {"combo": "ctrl+ctrl+up"}}, {"op": "key", "args": {"combo": "return"}}, {"op": "type", "args": {"text": "hello"}},
          {"op": "click", "args": {"x": 700, "y": 400, "w": 1280, "h": 720}})


def picture(name):
    """A picture's brightness as the sitter decodes it: (bytes, width, height). Only its top is kept; the rest is plain grey."""
    with open(os.path.join(PICTURES, name + ".png"), "rb") as f:
        b = f.read()
    (w, rows), at, data = struct.unpack(">II", b[16:24]), 8, b""
    while at < len(b):
        n = struct.unpack(">I", b[at:at + 4])[0]
        if b[at + 4:at + 8] == b"IDAT":
            data += b[at + 8:at + 8 + n]
        at += 12 + n
    raw, h = zlib.decompress(data), w * 9 // 16
    return b"".join(raw[r * (w + 1) + 1:(r + 1) * (w + 1)] for r in range(rows)) + bytes([90]) * (w * (h - rows)), w, h


def names(start):
    return sorted(os.path.basename(p)[:-4] for p in glob.glob(os.path.join(PICTURES, start + "*.png")))


def drawn(w, h, points=2560, cy=20, back=76, plus=230, dx=0, dy=0, up=10, down=10, left=10, right=10, half=1):
    """A screen with a plus drawn where Mission Control has it, each pixel as much of it as it covers."""
    s, x, y = w / points, w - (26 - dx) * w / points, (cy + dy) * w / points
    out = [bytearray([back]) * w for _ in range(h)]

    def box(x0, y0, x1, y1):
        for r in range(max(0, int(y0)), min(h, int(y1) + 1)):
            for c in range(max(0, int(x0)), min(w, int(x1) + 1)):
                part = max(0, min(c + 1, x1) - max(c, x0)) * max(0, min(r + 1, y1) - max(r, y0))
                out[r][c] = max(out[r][c], int(back + (plus - back) * part)) if plus > back else min(out[r][c], int(back + (plus - back) * part))
    box(x - left * s, y - half * s, x + right * s, y + half * s)
    box(x - half * s, y - up * s, x + half * s, y + down * s)
    return b"".join(out)


class Kvmd:
    """A KVM that can't read text, or reads `text`."""

    def __init__(self, text=None):
        self.text, self.posts = text, []

    def json(self, path):
        if self.text is None:
            raise RuntimeError("no OCR on this KVM")
        return self.text

    def post(self, path, body=None, timeout=60):
        self.posts.append(path)


class MissionControl(unittest.TestCase):
    def setUp(self):
        W.HOME = tempfile.mkdtemp()
        # The last look is a minute old and saw a desktop: only a fresh picture can tell what is up now.
        W.save("status.json", {"obs": {"screen": "desktop"}})

    def ask(self, cmd, raw, text=None, via="ssh"):
        kvmd = Kvmd(text)
        with patch.object(W, "frame_raw", lambda k, **how: raw):
            r = W.handle(cmd, {"name": "studio"}, kvmd, None, lambda m: None, 10 ** 6, {"ledger": []}, via=via)
        return r, kvmd.posts

    def test_ctrl_up_closes_it_and_nothing_else_is_pressed(self):
        self.assertGreaterEqual(len(names("open-")), 8)
        for name in names("open-"):
            raw = picture(name)
            for via in ("ssh", "outbox"):
                r, posts = self.ask(UP, raw, via=via)
                self.assertTrue(r["ok"], (name, r))
                self.assertEqual(posts, ["/hid/events/send_shortcut?keys=ControlLeft,ArrowUp"], name)
            for cmd in OTHERS:
                r, posts = self.ask(cmd, raw)
                self.assertEqual((r["code"], posts), ("action-unavailable", []), (name, cmd))
                self.assertIn("Mission Control is open", r["result"], name)
                self.assertIn("ctrl+up", r["result"], "a refusal says the way out")

    def test_every_other_screen_without_a_menu_bar_takes_no_key_at_all(self):
        black = (bytes([16]) * (2560 * 1440), 2560, 1440)
        # Text at the very top of a full-screen app reads as a menu bar, here and before this, so this one has none there.
        app, w, h = picture("full-screen-terminal")
        self.assertFalse(W.mission_control(app, w, h))
        full = (bytes([app[0]]) * (w * 40) + app[w * 40:], w, h)
        screens = [(n, picture(n)) for n in names("other-")] + [("a full-screen app", full)]
        for kind in ("lock", "login", "users", "filevault"):
            self.assertTrue(any(n.startswith("other-" + kind) for n, _ in screens), kind)
        for name, raw in screens + [("black", black), ("no picture", None)]:
            for cmd in (UP,) + OTHERS:
                r, posts = self.ask(cmd, raw)
                self.assertEqual((r["code"], posts), ("action-unavailable", []), (name, cmd))
                self.assertNotIn("Mission Control is open", r["result"], name)

    def test_a_password_screen_the_sitter_knows_of_wins_over_any_picture(self):
        raw = picture(names("open-")[0])
        for screen in ("login", "filevault"):
            W.save("status.json", {"obs": {"screen": screen}})
            r, posts = self.ask(UP, raw)
            self.assertEqual((r["code"], posts), ("action-unavailable", []), screen)
        W.save("status.json", {"obs": {"screen": "desktop"}})
        W.save("state.json", {"boot": {"pending": 1}})
        self.assertEqual(self.ask(UP, raw)[1], [], "a boot is going on: FileVault may be next")

    def test_a_kvm_that_reads_text_looks_at_the_picture_too(self):
        r, posts = self.ask(UP, picture(names("open-")[0]), text="Desktop 1 Desktop 2")
        self.assertTrue(r["ok"], r)
        self.assertEqual(self.ask(UP, picture(names("other-lock")[0]), text="Desktop 1 Desktop 2")[1], [])

    def test_the_macs_password_is_never_typed_into_it(self):
        with patch.object(W, "frame_raw", lambda k, **how: picture(names("open-")[0])):
            self.assertIn("Mission Control", W.hands_refusal({}, Kvmd(), {}))

    def test_it_is_seen_at_every_size_macos_draws_it(self):
        for w, h, points in ((2560, 1440, 2560), (2560, 1440, 2048), (2560, 1440, 1920), (1920, 1080, 1504), (3840, 2160, 3008), (3840, 2160, 2560), (3840, 2160, 1920), (3840, 2160, 1504)):
            for cy in (20, 78):
                for back, plus in ((76, 230), (170, 230), (143, 78)):
                    self.assertTrue(W.mission_control(drawn(w, h, points, cy, back, plus), w, h), (w, points, cy, back))

    def test_what_only_looks_a_bit_like_it_is_not_it(self):
        w, h = 2560, 1440
        wrong = {"barely there": dict(plus=88), "a little to the left": dict(dx=-4), "a little lower": dict(dy=4), "only across": dict(up=0, down=0),
                 "only down": dict(left=0, right=0), "a tee": dict(up=0), "a corner": dict(up=0, left=0), "short arms": dict(up=6, down=6, left=6, right=6),
                 "a line right across": dict(left=300), "a line to the bottom": dict(down=200), "thick arms": dict(half=5)}
        self.assertTrue(W.mission_control(drawn(w, h), w, h))
        for why, how in wrong.items():
            self.assertFalse(W.mission_control(drawn(w, h, **how), w, h), why)
        busy = bytearray(drawn(w, h, plus=170))
        for r in range(40):
            for c in range(w - 60, w):
                if busy[r * w + c] != 170:
                    busy[r * w + c] = 20 if (r + c) % 2 else 150
        self.assertFalse(W.mission_control(bytes(busy), w, h), "what is around it isn't plain")
        for y in (b"", drawn(w, h)[:w * 100]):
            self.assertFalse(W.mission_control(y, w, h), "half a picture")


if __name__ == "__main__":
    unittest.main()
