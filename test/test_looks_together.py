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

    def look(self, out, together, wait=0.0, what="raw", takes=0.6, dies=False, longest=45, sticks=False):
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
            if sticks:  # ended by its time limit, as run_group does
                with open(self.log, "a") as f:
                    f.write("end\n")
                raise subprocess.TimeoutExpired("picture", takes)
            with open(self.log, "a") as f:
                f.write("end\n")
            return b"%s %d" % (what.encode(), began)
        asked = time.monotonic_ns()
        try:
            got = sitter.taken_together(what, take, folder=self.looks, running=runs, longest=longest)
        except subprocess.TimeoutExpired:
            got = None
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
        got, taken, most = self.at_once([{"takes": 2}] * 8)
        self.assertLessEqual(taken, 2)
        self.assertEqual(most, 1)
        for asked, picture in got:
            self.assertGreaterEqual(int(picture.split()[1]), asked, "a picture from before it asked")

    def test_eight_at_once_with_a_slow_decoder_still_take_turns(self):
        _got, taken, most = self.at_once([{"takes": 5}] * 8)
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
        self.assertLessEqual(most[0], 3, "never more than there are lookers")

    def test_a_full_disk_costs_nobody_the_picture_they_took(self):
        os.makedirs(self.looks)
        with open(os.path.join(self.looks, "99999999999999999999-%d.ask" % os.getppid()), "w"):
            pass  # somebody waits
        with patch.object(sitter.os, "replace", side_effect=OSError(28, "No space left on device")):
            self.assertEqual(sitter.taken_together("raw", lambda: b"x", folder=self.looks, running=runs), b"x")
        self.assertEqual([n for n in os.listdir(self.looks) if ".pic" in n], [])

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

    def test_a_decoder_that_sticks_never_ends_in_one_for_everybody(self):
        """Ouroboros's case: it is ended at its limit, just when all who waited for it might give up."""
        start = time.monotonic()
        got, taken, most = self.at_once([{"wait": 0.05 * n, "takes": 3, "sticks": True, "longest": 15} for n in range(8)])
        self.assertEqual([p for _asked, p in got], [None] * 8, "each hears that there was no picture")
        self.assertEqual(most, 1)
        self.assertLessEqual(taken, 3)
        self.assertLess(time.monotonic() - start, 40)

    def test_a_note_too_old_to_be_true_stops_nobody(self):
        os.makedirs(self.looks)
        with open(os.path.join(self.looks, "%020d-%d.now" % (time.monotonic_ns() - int(50e9), os.getpid())), "w"):
            pass  # whoever left it died, and its number is another process's now
        self.assertEqual(sitter.taken_together("raw", lambda: b"x", folder=self.looks, running=runs), b"x")

    def test_where_notes_cannot_be_left_a_look_is_taken_as_before(self):
        self.assertEqual(sitter.taken_together("raw", lambda: b"x", folder="/dev/null/no"), b"x")


if __name__ == "__main__":
    unittest.main()
