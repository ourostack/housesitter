"""Compressing idle sessions' event logs (src/log_swap.py, src/compress_sessions.py), on made-up sessions. macOS only."""
from hermetic import tearDownModule, ROOT, TMP  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import json
import os
import subprocess
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(ROOT, "src"))

DARWIN = sys.platform == "darwin"
if DARWIN:
    import compress_sessions as C
    import log_swap as L
    import safe_swap as S

OLD = time.time() - 30 * 86400
LINES = b"".join(b'{"id":"made-up-%d","type":"note","text":"the same words again and again"}\n' % i for i in range(2000))
count = 0

# Dies at the nth call of one function, as a power cut or a kill would.
CRASH = """
import os, sys
sys.path.insert(0, %r)
import compress_sessions as C, log_swap as L, safe_swap as S
def die_at(owner, name, nth):
    real, seen = getattr(owner, name), []
    def f(*a, **k):
        seen.append(1)
        if len(seen) == nth:
            os._exit(9)
        return real(*a, **k)
    setattr(owner, name, f)
stage, paths, owner, name, nth = %r, %r, %s, %r, %d
sw = L.LogSwapper(stage)
die_at(owner, name, nth)
sw.replace([(p, lambda t, p=p: C.compress(p, t, 1e12)) for p in paths])
"""


def put(p, data=LINES, mode=0o600, at=OLD):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data)
    os.chmod(p, mode)
    os.utime(p, (at, at))
    return p


def read(p):
    with open(p, "rb") as f:
        return f.read()


def add(p, data):
    """As Copilot does it: open, add, close. Nothing here tries twice, so a refusal fails the test."""
    with open(p, "ab", buffering=0) as f:
        f.write(data)


@unittest.skipUnless(DARWIN, "this compression and these swaps are macOS's")
class Logs(unittest.TestCase):
    def setUp(self):
        global count
        count += 1
        self.d = os.path.realpath(TMP) + "/logs%d" % count
        self.stage, self.root = os.path.join(self.d, "stage"), os.path.join(self.d, "session-state")
        self.wait, L.WAIT = L.WAIT, 1

    def tearDown(self):
        L.WAIT = self.wait

    def session(self, name="one", **k):
        p = put(os.path.join(self.root, name, "events.jsonl"), **k)
        os.utime(os.path.dirname(p), (OLD, OLD))
        return p

    def staged(self):
        return sorted(x for x in os.listdir(self.stage) if x != "lock")

    def go(self, p, during=None, make=None, blind=()):
        """Replace it. `during` runs once, when the names are swapped and nobody has asked yet who has the old file open."""
        real, calls = S.open_inodes, []

        def hook(*a, **k):
            calls.append(1)
            if len(calls) == 2 and during:
                during()
            return None if len(calls) in blind else real(*a, **k)
        S.open_inodes = hook
        sw = L.LogSwapper(self.stage)
        try:
            return sw.replace([(p, make or (lambda t: C.compress(p, t, time.time() + 60)))])[0]
        finally:
            S.open_inodes = real
            sw.close()

    def again(self):
        sw = L.LogSwapper(self.stage)
        sw.close()
        return sw

    def test_an_idle_log_is_compressed_and_looks_the_same(self):
        p = self.session()
        was = os.stat(p)
        self.assertEqual(self.go(p), "replaced")
        now = os.stat(p)
        self.assertTrue(now.st_flags & C.UF_COMPRESSED)
        self.assertLess(now.st_blocks, was.st_blocks / 2)
        self.assertEqual((read(p), now.st_mode, now.st_mtime_ns, now.st_birthtime, now.st_gid), (LINES, was.st_mode, was.st_mtime_ns, was.st_birthtime, was.st_gid))
        self.assertEqual(int(os.stat(os.path.dirname(p)).st_mtime), int(OLD))
        add(p, b"later\n")
        self.assertEqual((read(p), self.staged()), (LINES + b"later\n", []))

    # The three cases the first attempt failed (the drain's note on #1537).
    def test_two_programs_adding_to_both_copies_end_up_in_one_file(self):
        p = self.session()
        got, held = [], []

        def during():
            held[0].write(b"old\n")
            add(p, b"new\n")
        real = S.swap

        def swap(a, b):
            if not held:
                held.append(open(b, "ab", buffering=0))  # it opened the file just before the swap
            real(a, b)
        S.swap = swap
        try:
            got = self.go(p, during)
        finally:
            S.swap = real
        held[0].write(b"old again\n")
        held[0].close()
        self.again()
        self.assertEqual(got, "left alone: in use")
        self.assertEqual(sorted(read(p)[len(LINES):].splitlines()), [b"new", b"old", b"old again"])
        self.assertEqual((read(p)[:len(LINES)], self.staged()), (LINES, []))

    def test_a_single_write_during_the_swap_is_never_refused(self):
        p = self.session()
        self.assertEqual(self.go(p, lambda: add(p, b"once\n")), "replaced")
        self.assertEqual((read(p), self.staged()), (LINES + b"once\n", []))

    def test_a_stop_at_any_step_leaves_a_whole_file_that_takes_writes(self):
        for owner, name, times in (("C", "compress", 2), ("L", "store", 1), ("os", "replace", 1), ("S", "swap", 2), ("S", "open_inodes", 2), ("L", "starts_alike", 2), ("os", "unlink", 3)):
            for nth in range(1, times + 1):
                with self.subTest(step=name, nth=nth):
                    self.setUp()
                    paths = [self.session("s%d" % i) for i in range(2)]
                    r = subprocess.run([sys.executable, "-B", "-c", CRASH % (os.path.join(ROOT, "src"), self.stage, paths, owner, name, nth)], capture_output=True, text=True)
                    self.assertEqual(r.returncode, 9, r.stderr)
                    for p in paths:
                        self.assertEqual((read(p), os.stat(p).st_mode & 0o777), (LINES, 0o600))
                        add(p, b"after\n")
                    self.assertEqual(self.again().stuck, [])
                    self.assertEqual([read(p) for p in paths], [LINES + b"after\n"] * 2)
                    self.assertEqual(self.staged(), [])

    def test_lines_are_joined_once_even_if_stopped_just_after(self):
        p = self.session()
        r = subprocess.run([sys.executable, "-B", "-c", CRASH % (os.path.join(ROOT, "src"), self.stage, [p], "S", "open_inodes", 2)])
        self.assertEqual(r.returncode, 9)
        old = os.path.join(self.stage, "1.new")
        add(old, b"mine\n")
        add(p, b"theirs\n")
        real = os.unlink

        def unlink(x, *a, **k):
            if x == old:
                raise OSError(5, "stopped here")
            real(x, *a, **k)
        os.unlink = unlink
        try:
            self.assertEqual(self.again().stuck, [p])
        finally:
            os.unlink = real
        self.assertEqual(self.again().stuck, [])
        self.assertEqual((read(p), self.staged()), (LINES + b"theirs\nmine\n", []))

    def test_lines_half_joined_when_stopped_are_finished_not_repeated(self):
        for done, theirs in ((b"line-one\nli", b""), (b"", b""), (b"line-one\nline-two\n", b"after\n")):
            self.setUp()
            p = self.session()
            r = subprocess.run([sys.executable, "-B", "-c", CRASH % (os.path.join(ROOT, "src"), self.stage, [p], "S", "open_inodes", 2)])
            self.assertEqual(r.returncode, 9)
            add(os.path.join(self.stage, "1.new"), b"line-one\nline-two\n")
            with open(os.path.join(self.stage, "journal.json")) as f:
                jobs = json.load(f)
            jobs[0]["from"] = len(LINES)
            put(os.path.join(self.stage, "journal.json"), json.dumps(jobs).encode())
            add(p, done + theirs)
            self.again()
            self.assertEqual(read(p), LINES + b"line-one\nline-two\n" + theirs)

    def test_the_same_line_added_to_both_copies_is_there_twice(self):
        p, held = self.session(), []

        def during():
            held[0].write(b"tick\n")
            held[0].close()
            add(p, b"tick\n")
        self.assertEqual(self.go_held(p, held, during), "replaced")
        self.assertEqual(read(p), LINES + b"tick\ntick\n")

    def go_held(self, p, held, during, mode="ab", **k):
        """go(), with the old file opened by somebody just before the swap."""
        real = S.swap

        def swap(a, b):
            if not held:
                held.append(open(b, mode, buffering=0))
            real(a, b)
        S.swap = swap
        try:
            return self.go(p, during, **k)
        finally:
            S.swap = real

    def test_when_lsof_fails_after_the_swap_the_file_in_use_is_at_the_path(self):
        p, held = self.session(), []
        got = self.go_held(p, held, lambda: held[0].write(b"one\n"), blind=range(2, 100))
        held[0].write(b"two\n")
        self.assertEqual((got, read(p)), ("in use", LINES + b"one\ntwo\n"))
        held[0].close()
        self.assertEqual((self.again().stuck, read(p), self.staged()), ([], LINES + b"one\ntwo\n", []))

    def test_when_lsof_fails_after_the_swap_a_new_line_stays_at_the_path(self):
        p = self.session()
        self.assertEqual(self.go(p, lambda: add(p, b"one\n"), blind=range(2, 100)), "in use")
        self.assertEqual(read(p), LINES + b"one\n")
        self.assertEqual((self.again().stuck, read(p), self.staged()), ([], LINES + b"one\n", []))

    def test_joined_lines_are_not_joined_again_when_lsof_fails_next(self):
        p = self.session()
        subprocess.run([sys.executable, "-B", "-c", CRASH % (os.path.join(ROOT, "src"), self.stage, [p], "S", "open_inodes", 2)])
        add(os.path.join(self.stage, "1.new"), b"mine\n")
        add(p, b"theirs\n")
        unlink, ask = os.unlink, S.open_inodes
        self.addCleanup(setattr, os, "unlink", unlink)
        self.addCleanup(setattr, S, "open_inodes", ask)

        def fail(x, *a, **k):
            if x.endswith("1.new"):
                raise OSError(5, "stopped here")
            unlink(x, *a, **k)
        os.unlink = fail
        self.again()
        os.unlink = unlink
        S.open_inodes = lambda *a, **k: None
        self.again()
        S.open_inodes = ask
        self.assertEqual((self.again().stuck, read(p)), ([], LINES + b"theirs\nmine\n"))

    def test_an_added_line_survives_a_log_made_read_only(self):
        for both in (False, True):
            self.setUp()
            p, held = self.session(), []

            def during():
                held[0].write(b"old\n")
                held[0].close()
                if both:
                    add(p, b"new\n")
                os.chmod(p, 0o444)
            got = self.go_held(p, held, during)
            if both:
                self.assertEqual((read(p), read(got.split("kept: ")[1])), (LINES + b"new\n", LINES + b"old\n"))
            else:
                self.assertEqual((read(p), self.staged()), (LINES + b"old\n", []))

    def test_a_dangling_link_at_the_path_settles(self):
        p = self.session()

        def during():
            os.unlink(p)
            os.symlink("nowhere", p)
        L.WAIT = 20  # lsof answers only once the link has settled, and can be slow
        self.assertEqual((self.go(p, during), os.readlink(p), self.staged()), ("replaced", "nowhere", []))

    def test_a_line_in_the_old_file_while_somebody_reads_the_new_one(self):
        p, held, reader = self.session(), [], []

        def during():
            held[0].write(b"one\n")
            held[0].close()
            reader.append(open(p, "rb"))
        got = self.go_held(p, held, during)
        self.assertEqual((got, read(p), os.fstat(reader[0].fileno()).st_ino, self.staged()), ("replaced", LINES + b"one\n", os.stat(p).st_ino, []))
        reader[0].close()

    def test_an_error_after_the_names_changed_never_deletes_the_original(self):
        p, held = self.session(), []
        real = S.Swapper._swap

        def swap(sw, *a):
            if not held:
                held.append(open(p, "ab", buffering=0))
                real(sw, *a)
                raise PermissionError(13, "asked too late")
            real(sw, *a)
        S.Swapper._swap = swap
        try:
            self.go(p)
        finally:
            S.Swapper._swap = real
        held[0].write(b"one\n")
        held[0].close()
        self.again()
        self.assertEqual((read(p), self.staged()), (LINES + b"one\n", []))

    def test_a_save_while_lines_are_joined_keeps_them(self):
        p, held = self.session(), []
        real = L.LogSwapper._add

        def slow(*a):
            real(*a)
            os.replace(put(p + ".tmp", b"saved"), p)

        def during():
            held[0].write(b"old\n")
            held[0].close()
            add(p, b"new\n")
        L.LogSwapper._add = slow
        try:
            got = self.go_held(p, held, during)
        finally:
            L.LogSwapper._add = real
        self.assertEqual((read(p), read(got.split("kept: ")[1])), (b"saved", LINES + b"old\n"))

    def test_a_short_reader_of_the_old_file_does_not_hide_a_writer_of_the_new(self):
        p, held, writer = self.session(), [], []
        real, calls = L.LogSwapper._finish_log, []

        def finish(*a):
            calls.append(1)
            if len(calls) == 2:
                held[0].close()  # just after the names went back for it
            return real(*a)
        L.LogSwapper._finish_log = finish
        try:
            def during():
                writer.append(open(p, "ab", buffering=0))
                writer[0].write(b"one\n")
                held[0].read(1)
            got = self.go_held(p, held, during, "rb")
        finally:
            L.LogSwapper._finish_log = real
        writer[0].write(b"two\n")
        writer[0].close()
        self.assertEqual((read(p), self.again().stuck, self.staged()), (LINES + b"one\ntwo\n", [], []), got)

    def test_a_rewrite_at_the_path_stays_while_somebody_reads_the_old_file(self):
        p, held = self.session(), []

        def during():
            with open(p, "wb") as f:
                f.write(b"rewritten\n")
        self.go_held(p, held, during, "rb")
        self.assertEqual(read(p), b"rewritten\n")
        held[0].close()
        self.assertEqual((self.again().stuck, read(p), self.staged()), ([], b"rewritten\n", []))

    def saves(self, p, *steps):
        real, todo = S.swap, list(steps)

        def swap(a, b):
            if todo:
                todo.pop(0)()
            real(a, b)
        S.swap = swap
        try:
            return self.go(p)
        finally:
            S.swap = real

    def test_the_newest_of_two_saves_wins_and_it_settles(self):
        p = self.session()
        save = lambda x: lambda: os.replace(put(p + ".tmp", x), p)  # noqa: E731
        got = self.saves(p, save(b"save-1"), save(b"save-2"))
        self.assertEqual((read(p), read(got.split("kept: ")[1])), (b"save-2", b"save-1"))
        self.assertEqual((self.again().stuck, self.staged()), ([], ["kept"]))

    def test_a_save_and_then_a_deletion_settles(self):
        p = self.session()
        real = S.open_inodes
        calls = []

        def hook(*a, **k):
            calls.append(1)
            if len(calls) == 2:
                os.unlink(p)
            return real(*a, **k)
        S.open_inodes = hook
        self.addCleanup(setattr, S, "open_inodes", real)
        real_swap, todo = S.swap, [1]

        def swap(a, b):
            if todo:
                todo.pop()
                os.replace(put(b + ".tmp", b"saved"), b)
            real_swap(a, b)
        S.swap = swap
        self.addCleanup(setattr, S, "swap", real_swap)
        sw = L.LogSwapper(self.stage)
        got = sw.replace([(p, lambda t: S.clone(p, t))])[0]
        sw.close()
        self.assertEqual((read(got.split("kept: ")[1]), os.path.exists(p), sw.stuck), (b"saved", False, []))

    def test_a_save_over_the_path_wins_and_an_addition_to_the_old_file_is_kept(self):
        p = self.session()
        real, held = S.swap, []

        def swap(a, b):
            if not held:
                held.append(open(b, "ab", buffering=0))
            real(a, b)

        def during():
            held[0].write(b"old\n")
            os.replace(put(p + ".tmp", b"saved\n"), p)
            held[0].close()
        S.swap = swap
        try:
            got = self.go(p, during)
        finally:
            S.swap = real
        self.assertEqual((read(p), read(got.split("kept: ")[1])), (b"saved\n", LINES + b"old\n"))

    def test_a_save_just_before_the_swap_goes_back(self):
        p = self.session()
        real, calls = S.swap, []

        def swap(a, b):
            if not calls:
                os.replace(put(b + ".tmp", b"saved\n"), b)
            calls.append(1)
            real(a, b)
        S.swap = swap
        try:
            got = self.go(p)
        finally:
            S.swap = real
        self.assertEqual((got, read(p), self.staged()), ("left alone: replaced by another program meanwhile", b"saved\n", []))

    def test_an_old_file_that_was_rewritten_goes_back(self):
        p = self.session()
        real, calls = S.swap, []

        def swap(a, b):
            if not calls:
                with open(b, "r+b") as f:
                    f.write(b"EDIT")
            calls.append(1)
            real(a, b)
        S.swap = swap
        try:
            got = self.go(p)
        finally:
            S.swap = real
        self.assertEqual((got, read(p), self.staged()), ("left alone: edited meanwhile", b"EDIT" + LINES[4:], []))

    def test_a_session_deleted_or_moved_meanwhile(self):
        p = self.session()
        d = os.path.dirname(p)
        self.assertEqual(self.go(p, lambda: (os.unlink(p), os.rmdir(d))), "replaced")
        self.assertEqual((os.path.exists(d), self.staged()), (False, []))
        p = self.session("two")
        self.assertEqual(self.go(p, lambda: (add(p, b"x\n"), os.rename(os.path.dirname(p), os.path.dirname(p) + "-moved"))), "replaced")
        self.assertEqual(read(os.path.dirname(p) + "-moved/events.jsonl"), LINES + b"x\n")

    def test_an_open_file_and_an_lsof_that_cannot_say_are_left_alone(self):
        p = self.session()
        ino = os.stat(p).st_ino
        real = S.swap
        S.swap = lambda a, b: self.fail("it was swapped while open")
        try:
            with open(p, "rb"):
                self.assertEqual(self.go(p), "left alone: in use")
        finally:
            S.swap = real
        lsof = put(os.path.join(self.d, "lsof"), b"#!/bin/sh\necho oops >&2; exit 1\n", 0o755)
        sw = L.LogSwapper(self.stage, lsof)
        self.assertEqual(sw.replace([(p, lambda t: S.clone(p, t))]), ["left alone: the open files could not be read"])
        sw.close()
        self.assertEqual(os.stat(p).st_ino, ino)

    def test_programs_adding_all_the_time_lose_nothing_and_are_never_refused(self):
        p = self.session(data=b"")
        stop, wrote, errors = [], [[], []], []

        def writer(k):
            n = 0
            while not stop:
                line = b"%d-%d\n" % (k, n)
                try:
                    add(p, line)
                except OSError as e:
                    errors.append(e)
                    return
                wrote[k].append(line)
                n += 1
                time.sleep(0.002)
        ts = [threading.Thread(target=writer, args=(k,)) for k in range(2)]
        for t in ts:
            t.start()
        got, end = [], time.time() + 8
        while time.time() < end:
            # Skip the "changed meanwhile" check now and then, so swaps really meet the writers.
            real = S.key
            S.key = lambda s: (s.st_ino,)
            try:
                got.append(self.go(p, make=lambda t: S.clone(p, t)))
            finally:
                S.key = real
        stop.append(1)
        for t in ts:
            t.join()
        self.assertEqual(self.again().stuck, [])
        self.assertEqual(errors, [])
        self.assertEqual(sorted(read(p).splitlines(True)), sorted(wrote[0] + wrote[1]))
        self.assertIn("replaced", got)
        self.assertFalse([x for x in got if x.startswith("kept")])

    def test_a_session_that_wakes_or_goes_while_copies_are_made_is_left(self):
        a, b, c = (self.session(x) for x in "abc")
        real = C.compress

        def slow(src, tmp, until):
            if src == a:
                put(os.path.dirname(a) + "/inuse.%d.lock" % os.getpid())
            if src == b:
                got = real(src, tmp, until)
                os.unlink(b)
                os.rmdir(os.path.dirname(b))
                return got
            return real(src, tmp, until)
        C.compress = slow
        self.addCleanup(setattr, C, "compress", real)
        sw = L.LogSwapper(self.stage)
        job = {"root": self.root, "until": time.time() + 60, "quiet": 5 * 86400, "min": 65536, "dry": False, "spare": 0}
        out = C.run(job, sw)
        sw.close()
        self.assertEqual((out["compressed"], out["left"]["in use"]), (1, 1))
        self.assertTrue(os.stat(c).st_flags & C.UF_COMPRESSED)
        self.assertFalse(os.stat(a).st_flags & C.UF_COMPRESSED)
        self.assertEqual((C.busy(os.path.dirname(b), 0), self.staged()), ("gone", []))

    def test_nothing_is_compressed_when_the_disk_is_nearly_full(self):
        p = self.session()
        self.assertEqual(self.run_it(spare=1 << 60)["left"], {"too little free space": 1})
        self.assertFalse(os.stat(p).st_flags & C.UF_COMPRESSED)

    def run_it(self, **k):
        job = {"stage": self.stage, "root": self.root, "until": time.time() + 60, "quiet": 5 * 86400, "min": 65536, "dry": False, "spare": 0, **k}
        r = subprocess.run([sys.executable, "-I", "-B", os.path.join(ROOT, "src", "compress_sessions.py")], input=json.dumps(job), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_only_idle_sessions_nobody_has(self):
        p = {n: self.session(n) for n in ("idle", "stale-lock", "locked", "recent-file", "deep", "open", "recent")}
        self.session("small", data=b"x\n")
        noise = self.session("noise", data=os.urandom(200000))
        d = lambda n: os.path.dirname(p[n])  # noqa: E731
        dead = subprocess.Popen(["/usr/bin/true"])
        dead.wait()
        put(d("stale-lock") + "/inuse.%d.lock" % dead.pid)
        put(d("locked") + "/inuse.%d.lock" % os.getpid())
        put(d("recent-file") + "/plan.md", at=time.time())
        put(d("deep") + "/files/a/b", at=time.time())
        os.utime(p["recent"], (time.time(), time.time()))
        for x in p.values():
            os.utime(os.path.dirname(x), (OLD, OLD))
        small = lambda: sorted(n for n, x in p.items() if os.stat(x).st_flags & C.UF_COMPRESSED)  # noqa: E731
        dry = self.run_it(dry=True)
        self.assertEqual((small(), os.path.exists(self.stage), dry["compressed"]), ([], False, 4))  # idle, stale-lock, open and noise
        with open(p["open"], "rb"):
            out = self.run_it()
        self.assertEqual(small(), ["idle", "stale-lock"])
        self.assertEqual((out["compressed"], out["done"], out["left"]), (2, True, {"in use": 2, "used lately": 3, "no copy": 1}))
        self.assertGreater(out["bytes"], 100000)
        self.assertFalse(os.stat(noise).st_flags & C.UF_COMPRESSED)
        self.assertEqual(self.run_it()["compressed"], 1)  # the one that was open
        for x in p.values():
            self.assertEqual(read(x), LINES)


if __name__ == "__main__":
    unittest.main()
