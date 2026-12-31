"""Looks at the screen that come at once share one picture (device/sitter.py, taken_together), each look in a process of its own as on a KVM."""
from hermetic import tearDownModule, ROOT  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import multiprocessing
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(ROOT, "device"))
import sitter  # noqa: E402

fork = multiprocessing.get_context("fork")


def runs(pid):
    """Like /proc on a KVM, where whoever started a look collects it at once: one that has ended isn't there."""
    stat = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], stdout=subprocess.PIPE).stdout.decode().strip()
    return bool(stat) and stat[0] != "Z"


class Together(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.looks, self.log = os.path.join(self.dir, "looks"), os.path.join(self.dir, "log")
        open(self.log, "w").close()

    def look(self, out, together, wait=0.0, what="raw", takes=0.6, dies=False, patience=20):
        """One look: asks after `wait`, and says when it asked, when its picture began and what it got."""
        together.wait()
        time.sleep(wait)

        def take():
            began = time.monotonic_ns()
            with open(self.log, "a") as f:
                f.write("begin\n")
            if dies:
                os._exit(1)
            time.sleep(takes)
            with open(self.log, "a") as f:
                f.write("end\n")
            return b"%s %d" % (what.encode(), began)
        asked = time.monotonic_ns()
        got = sitter.taken_together(what, take, folder=self.looks, running=runs, patience=patience)
        out.put((asked, got))

    def at_once(self, looks):
        out, together = fork.Queue(), fork.Barrier(len(looks))
        ps = [fork.Process(target=self.look, args=(out, together), kwargs=k) for k in looks]
        for p in ps:
            p.start()
        got = [out.get(timeout=30) for k in looks if not k.get("dies")]
        for p in ps:
            p.join()
        with open(self.log) as f:
            steps = f.read().split()
        most = now = 0
        for s in steps:
            now += 1 if s == "begin" else -1
            most = max(most, now)
        self.assertEqual([n for n in os.listdir(self.looks) if ".pic" in n], [], "no picture of the screen is left behind")
        return got, steps.count("begin"), most

    def test_eight_at_once_cost_two_pictures_and_never_two_at_a_time(self):
        got, taken, most = self.at_once([{"takes": 2, "patience": 60}] * 8)
        self.assertLessEqual(taken, 2)
        self.assertEqual(most, 1)
        for asked, picture in got:
            self.assertGreaterEqual(int(picture.split()[1]), asked, "a picture from before it asked")

    def test_eight_at_once_with_a_slow_decoder_still_take_turns(self):
        _got, taken, most = self.at_once([{"takes": 5, "patience": 20}] * 8)
        self.assertEqual(most, 1)
        self.assertLessEqual(taken, 3)

    def test_pictures_do_not_pile_up_while_looks_overlap(self):
        most = [0]

        def look_again(n):
            for _ in range(12):
                sitter.taken_together("raw", lambda: time.sleep(0.05) or b"x", folder=self.looks, running=runs)
        ps = [fork.Process(target=look_again, args=(n,)) for n in range(3)]
        for p in ps:
            p.start()
        while any(p.is_alive() for p in ps):
            try:
                most[0] = max(most[0], len([n for n in os.listdir(self.looks) if ".pic" in n]))
            except FileNotFoundError:
                pass
            time.sleep(0.01)
        self.assertLessEqual(most[0], 2)

    def test_a_full_disk_costs_nobody_the_picture_they_took(self):
        os.makedirs(self.looks)
        with open(os.path.join(self.looks, "99999999999999999999-%d.ask" % os.getppid()), "w"):
            pass  # somebody waits
        with patch.object(sitter.os, "replace", side_effect=OSError(28, "No space left on device")):
            self.assertEqual(sitter.taken_together("raw", lambda: b"x", folder=self.looks, running=runs), b"x")
        self.assertEqual([n for n in os.listdir(self.looks) if ".pic" in n], [])

    def test_one_that_gave_up_is_waited_for_by_nobody(self):
        out, together = fork.Queue(), fork.Barrier(1)
        first = fork.Process(target=self.look, args=(out, together), kwargs={"takes": 4, "patience": 0})
        first.start()
        time.sleep(1)
        start = time.monotonic()
        self.look(out, fork.Barrier(1), takes=0)
        self.assertLess(time.monotonic() - start, 3)
        first.join()

    def test_the_resident_sitter_waits_for_nobody(self):
        with patch.object(sitter, "WAITS_FOR_NOBODY", True), patch.object(sitter.sys, "platform", "linux"), patch.object(sitter, "taken_together", side_effect=AssertionError), \
                patch.object(sitter, "StreamWarm"), patch.object(sitter, "picture_bytes", return_value=b"x"):
            self.assertEqual(sitter._dump_frame(None, subprocess.run), b"x")

    def test_one_alone_waits_for_nobody(self):
        start = time.monotonic()
        self.at_once([{"takes": 0}])
        self.assertLess(time.monotonic() - start, 1)

    def test_one_that_dies_with_the_picture_is_passed_over(self):
        got, _taken, _most = self.at_once([{"dies": True}, {"wait": 0.1}])
        self.assertEqual(len(got), 1)

    def test_each_kind_of_picture_goes_to_who_asked_for_it(self):
        got, _taken, most = self.at_once([{"what": "raw"}, {"what": "jpeg", "wait": 0.05}, {"what": "raw", "wait": 0.1}, {"what": "jpeg", "wait": 0.15}])
        self.assertEqual(sorted(p.split()[0] for _asked, p in got), [b"jpeg", b"jpeg", b"raw", b"raw"])
        self.assertEqual(most, 1)

    def test_nobody_waits_for_ever(self):
        got, taken, _most = self.at_once([{"takes": 3}, {"wait": 0.1, "patience": 0.5, "takes": 0}])
        self.assertEqual((len(got), taken), (2, 2))

    def test_where_notes_cannot_be_left_a_look_is_taken_as_before(self):
        self.assertEqual(sitter.taken_together("raw", lambda: b"x", folder="/dev/null/no"), b"x")


if __name__ == "__main__":
    unittest.main()
