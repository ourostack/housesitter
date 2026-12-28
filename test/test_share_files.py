"""Sharing identical files between worktrees (src/safe_swap.py, src/share_files.py), on made-up folders. macOS only."""
from hermetic import tearDownModule, ROOT, TMP  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import json
import mmap
import os
import signal
import subprocess
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(ROOT, "src"))

DARWIN = sys.platform == "darwin"
if DARWIN:
    import safe_swap as S
    import share_files as F

OLD = time.time() - 30 * 86400
BODY = os.urandom(40000)
count = 0


def put(p, data=BODY, mode=0o644, at=OLD):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data)
    os.chmod(p, mode)
    os.utime(p, (at, at))
    return p


def read(p):
    with open(p, "rb") as f:
        return f.read()


@unittest.skipUnless(DARWIN, "clones and swaps are macOS's")
class Base(unittest.TestCase):
    def setUp(self):
        global count
        count += 1
        self.d = os.path.join(TMP, "share%d" % count)
        self.a, self.b, self.stage = (os.path.join(self.d, x) for x in ("a", "b", "stage"))
        os.makedirs(self.a)
        os.makedirs(self.b)

    def staged(self):
        return sorted(x for x in os.listdir(self.stage) if x != "lock")


class Swap(Base):
    def go(self, during=None, make=None, n=1, sw=None):
        """Replace a/f with a copy of b/f. `during` runs once the names are swapped, before lsof is asked."""
        paths = [put(os.path.join(self.a, "f%d" % i), mode=0o755) for i in range(n)]
        src = put(os.path.join(self.b, "f"), at=OLD + 500)
        sw = sw or S.Swapper(self.stage)
        real = S.open_inodes
        if during:
            def hook(*a, **k):
                during(paths[0])
                return real(*a, **k)
            S.open_inodes = hook
        try:
            got = sw.replace([(p, make or (lambda tmp: S.clone(src, tmp))) for p in paths])
        finally:
            S.open_inodes = real
            sw.close()
        return (paths, got, src) if n > 1 else (paths[0], got[0], src)

    def test_a_closed_file_is_replaced_and_looks_the_same(self):
        folder = (OLD - 5, OLD - 5)
        put(os.path.join(self.a, "f0"))
        os.utime(self.a, folder)
        sw = S.Swapper(self.stage)
        p = os.path.join(self.a, "f0")
        src = put(os.path.join(self.b, "f"), at=OLD + 500)
        was = os.stat(p)
        self.assertEqual(sw.replace([(p, lambda t: S.clone(src, t))]), ["replaced"])
        sw.close()
        now = os.stat(p)
        self.assertNotEqual(now.st_ino, was.st_ino)
        self.assertEqual((now.st_mode, now.st_mtime_ns, now.st_size, now.st_gid), (was.st_mode, was.st_mtime_ns, was.st_size, was.st_gid))
        self.assertEqual(int(os.stat(self.a).st_mtime), int(folder[1]))
        self.assertTrue(F.shares(p, src, now.st_size))
        self.assertEqual(self.staged(), [])
        with open(p, "ab") as f:
            f.write(b"more")
        self.assertEqual(read(src), BODY)

    def test_a_copy_with_other_bytes_is_refused(self):
        p, got, _ = self.go(make=lambda t: put(t, BODY[:-1] + b"?"))
        self.assertEqual((got, read(p)), ("the copy differs", BODY))
        self.assertEqual(self.staged(), [])

    def test_a_program_writing_the_old_file_keeps_its_file(self):
        paths = [os.path.join(self.a, "f0")]
        put(paths[0])
        f = open(paths[0], "ab")
        ino = os.fstat(f.fileno()).st_ino

        def during(p):
            f.write(b"one")
            f.flush()
            self.assertRaises(PermissionError, open, p, "ab")  # so nobody can start a second version
        p, got, _ = self.go_existing(during)
        f.write(b"two")
        f.close()
        self.assertEqual(got, "left alone: in use")
        self.assertEqual((os.stat(p).st_ino, read(p)), (ino, BODY + b"onetwo"))
        self.assertEqual(self.staged(), [])

    def go_existing(self, during, **k):
        """go(), but keeps the file that's already there."""
        global put
        real = put
        put = lambda p, *a, **k: p if p == os.path.join(self.a, "f0") else real(p, *a, **k)  # noqa: E731
        try:
            return self.go(during, **k)
        finally:
            put = real

    def test_an_edit_that_finished_during_the_swap_is_kept(self):
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "r+b")

        def during(p):
            f.write(b"EDIT")
            f.close()
            t = [x for x in os.listdir(self.stage) if x.endswith(".new")][0]
            os.utime(os.path.join(self.stage, t), (OLD, OLD))  # even one that hides behind its old time
        p, got, _ = self.go_existing(during)
        self.assertEqual((got, read(p)), ("left alone: edited meanwhile", b"EDIT" + BODY[4:]))

    def test_a_mapped_file_is_in_use(self):
        p = put(os.path.join(self.a, "f0"))
        f = open(p, "r+b")
        m = mmap.mmap(f.fileno(), 0)
        f.close()
        p, got, _ = self.go_existing(lambda p: None)
        m[:3] = b"map"
        m.flush()
        m.close()
        self.assertEqual((got, read(p)[:3]), ("left alone: in use", b"map"))

    def test_a_program_that_replaces_the_file_wins(self):
        p, got, _ = self.go(lambda p: os.replace(put(p + ".tmp", b"theirs"), p))
        self.assertEqual((got, read(p), os.listdir(self.a)), ("replaced", b"theirs", ["f0"]))
        self.assertEqual(self.staged(), [])

    def test_a_replacement_just_before_the_swap_goes_back(self):
        real = S.swap
        calls = []

        def swap(a, b):
            if not calls:
                os.replace(put(b + ".tmp", b"theirs"), b)
            calls.append(b)
            real(a, b)
        S.swap = swap
        try:
            p, got, _ = self.go()
        finally:
            S.swap = real
        self.assertEqual((got, read(p)), ("left alone: replaced by another program meanwhile", b"theirs"))
        self.assertEqual(self.staged(), [])

    def test_a_file_deleted_or_moved_meanwhile(self):
        p, got, _ = self.go(os.unlink)
        self.assertEqual((got, os.path.exists(p)), ("replaced", False))
        self.setUp()
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "ab")
        p, got, _ = self.go_existing(lambda p: os.rename(p, p + "-moved"))
        f.write(b"x")
        f.close()
        self.assertEqual((got, read(p + "-moved")), ("left alone: in use", BODY + b"x"))

    def test_an_edit_with_nowhere_to_go_back_to_is_kept_and_named(self):
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "ab")

        def during(p):
            f.write(b"x")
            f.close()
            os.unlink(p)
        _, got, _ = self.go_existing(during)
        self.assertEqual(read(got.split("kept: ")[1]), BODY + b"x")

    def test_one_program_appends_while_another_saves_over_the_path(self):
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "ab")

        def during(p):
            f.write(b"x")
            f.flush()
            os.replace(put(p + ".tmp", b"theirs"), p)
        p, got, _ = self.go_existing(during)
        f.write(b"y")
        f.close()
        # Without us the save would win and the append would be lost with the old file. The save still wins; both are kept.
        self.assertEqual((read(p), read(got.split("kept: ")[1])), (b"theirs", BODY + b"xy"))

    def test_a_file_that_cannot_go_back_yet_waits_in_the_journal(self):
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "ab")

        def during(p):
            f.write(b"x")
            f.close()
            os.chmod(self.a, 0o555)
        sw = S.Swapper(self.stage)
        p, got, _ = self.go_existing(during, sw=sw)
        self.assertEqual((got, sw.stuck), ("failed: Permission denied", [p]))
        self.assertIn("failed", sw.replace([(p, None)])[0])
        os.chmod(self.a, 0o755)
        sw = S.Swapper(self.stage)
        sw.close()
        self.assertEqual((read(p), sw.stuck, sw.recovered, self.staged()), (BODY + b"x", [], 1, []))
        with open(p, "ab"):
            pass

    def test_a_save_just_before_the_swap_back_stays_at_the_path(self):
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "ab")
        f.write(b"x")
        real = S.Swapper._where

        def where(sw, fd):
            w = real(sw, fd)
            os.replace(put(w + ".tmp", b"theirs"), w)
            return w
        S.Swapper._where = where
        try:
            p, got, _ = self.go_existing(lambda p: f.flush())
        finally:
            S.Swapper._where = real
            f.close()
        self.assertEqual((read(p), read(got.split("kept: ")[1])), (b"theirs", BODY + b"x"))

    def test_a_new_file_somebody_made_writable_stays_and_so_does_an_edited_old_one(self):
        put(os.path.join(self.a, "f0"))
        f = open(os.path.join(self.a, "f0"), "ab")

        def during(p):
            f.write(b"old")
            f.close()
            os.chmod(p, 0o644)
            with open(p, "ab") as g:
                g.write(b"new")
        p, got, _ = self.go_existing(during)
        self.assertEqual((read(p), read(got.split("kept: ")[1])), (BODY + b"new", BODY + b"old"))

    def test_a_copy_made_writable_is_never_dropped(self):
        real = S.swap

        def swap(a, b):
            os.chmod(a, 0o644)
            raise OSError(1, "no")
        S.swap = swap
        try:
            _, got, _ = self.go()
        finally:
            S.swap = real
        self.assertTrue(got.startswith("kept: "), got)

    def test_a_change_of_mode_meanwhile_is_kept(self):
        put(os.path.join(self.a, "f0"))
        for hold in (False, True):
            f = open(os.path.join(self.a, "f0"), "ab")
            if not hold:
                f.close()
            p, _, _ = self.go_existing(lambda p: subprocess.run(["/bin/chmod", "+x", p], check=True))
            f.close()
            self.assertEqual(os.stat(p).st_mode & 0o777, 0o755)
            os.chmod(p, 0o644)

    def test_an_edit_while_the_copy_is_made_is_seen(self):
        real = S.same
        p = os.path.join(self.a, "f0")

        def same(a, b):
            r = real(a, b)
            with open(p, "ab") as f:
                f.write(b"x")
            return r
        S.same = same
        try:
            _, got, _ = self.go()
        finally:
            S.same = real
        self.assertEqual((got, read(p)), ("changed meanwhile", BODY + b"x"))

    def test_a_folder_turned_into_a_link_leads_nowhere(self):
        inner, out = os.path.join(self.a, "in"), os.path.join(self.d, "out")
        p = put(os.path.join(inner, "f"))
        ino = os.stat(put(os.path.join(out, "f"))).st_ino
        os.rename(inner, inner + "-was")
        os.symlink(out, inner)
        sw = S.Swapper(self.stage)
        self.assertIn("left alone", sw.replace([(p, lambda t: S.clone(p, t))])[0])
        sw.close()
        self.assertEqual(os.stat(p).st_ino, ino)

    def test_an_unreadable_journal_touches_nothing_and_says_so(self):
        os.makedirs(self.stage, 0o700)
        put(os.path.join(self.stage, "journal.json"), b"")
        put(os.path.join(self.stage, "1.new"), b"maybe the original")
        for _ in range(2):
            self.assertRaisesRegex(OSError, "journal can't be read", S.Swapper, self.stage)
        self.assertEqual(self.staged(), ["1.new", "journal.json"])

    def crash_after_swap(self, paths):
        code = CRASH % (os.path.join(ROOT, "src"), "open_inodes", 1, self.stage, paths, put(os.path.join(self.b, "f")))
        subprocess.run(["/usr/bin/python3", "-B", "-c", code])

    def test_one_file_that_cannot_be_opened_does_not_hold_up_the_others(self):
        paths = [put(os.path.join(self.a, "f%d" % i)) for i in range(3)]
        self.crash_after_swap(paths)
        os.chmod(paths[1], 0)
        sw = S.Swapper(self.stage)
        sw.close()
        self.assertEqual((sw.stuck, sw.recovered), ([paths[1]], 2))
        self.assertTrue(os.access(paths[0], os.W_OK) and os.access(paths[2], os.W_OK))
        os.chmod(paths[1], 0o444)
        sw = S.Swapper(self.stage)
        sw.close()
        self.assertEqual((sw.stuck, read(paths[1]), self.staged()), ([], BODY, []))

    def test_a_stop_while_a_save_goes_back_still_ends_with_the_save(self):
        p = put(os.path.join(self.a, "f0"))
        self.crash_after_swap([p])
        os.replace(put(p + ".tmp", b"theirs"), p)
        S.swap(os.path.join(os.path.realpath(self.stage), "1.new"), p)
        sw = S.Swapper(self.stage)
        sw.close()
        self.assertEqual((read(p), [read(k) for k in sw.kept]), (b"theirs", [BODY]))

    def test_a_folder_that_cannot_be_written_is_a_lasting_reason(self):
        p = put(os.path.join(self.a, "in", "f"))
        os.chmod(os.path.dirname(p), 0o555)
        sw = S.Swapper(self.stage)
        got = sw.replace([(p, lambda t: S.clone(p, t))])
        sw.close()
        os.chmod(os.path.dirname(p), 0o755)
        self.assertEqual(got, ["its folder can't be written"])

    def test_recovery_names_what_it_kept(self):
        p = put(os.path.join(self.a, "f0"))
        src = put(os.path.join(self.b, "f"))
        code = CRASH % (os.path.join(ROOT, "src"), "open_inodes", 1, self.stage, [p], src)
        subprocess.run(["/usr/bin/python3", "-B", "-c", code])
        with open(os.path.join(self.stage, "1.new"), "ab") as f:
            f.write(b"x")
        os.unlink(p)
        sw = S.Swapper(self.stage)
        sw.close()
        self.assertEqual([read(k) for k in sw.kept], [BODY + b"x"])

    def test_when_lsof_cannot_say_nothing_is_replaced(self):
        for bad in ("exit 0", "exit 1; ", "echo oops >&2; exit 1", "echo p1; exit 0", "exit 7"):
            lsof = os.path.join(self.d, "lsof")
            put(lsof, b"#!/bin/sh\n" + bad.encode() + b"\n", 0o755)
            p, got, _ = self.go(sw=S.Swapper(self.stage, lsof))
            # Status 1 and no output is lsof's way to say nobody has it open.
            self.assertEqual(got, "replaced" if bad == "exit 1; " else "left alone: in use", bad)
            self.assertEqual(read(p), BODY)

    def test_only_plain_files(self):
        x = lambda n: os.path.join(self.a, n)  # noqa: E731
        put(x("ok"))
        put(x("ro"), mode=0o444)
        put(x("setuid"), mode=0o4755)
        os.link(put(x("hard")), x("hard2"))
        os.symlink("ok", x("link"))
        subprocess.run(["/usr/bin/xattr", "-w", "user.note", "1", put(x("xattr"))], check=True)
        subprocess.run(["/bin/chmod", "+a", "everyone deny delete", put(x("acl"))], check=True)
        subprocess.run(["/usr/bin/chflags", "hidden", put(x("flag"))], check=True)
        self.assertEqual([n for n in sorted(os.listdir(self.a)) if S.plain(x(n), os.lstat(x(n)))], ["ok"])
        subprocess.run(["/bin/chmod", "-N", x("acl")], check=True)

    def test_one_run_at_a_time(self):
        sw = S.Swapper(self.stage)
        self.assertRaises(S.Busy, S.Swapper, self.stage)
        sw.close()
        S.Swapper(self.stage).close()

    def test_an_interrupted_run_is_finished_by_the_next(self):
        # Stop dead at each step of a batch of two, then let somebody edit whichever file they can.
        steps = ["os.replace", "swap", "open_inodes", "os.utime", "os.fchmod", "os.unlink"]
        for step in steps:
            for nth in (1, 2):
                with self.subTest(step=step, nth=nth):
                    self.setUp()
                    paths = [put(os.path.join(self.a, "f%d" % i)) for i in range(2)]
                    put(os.path.join(self.b, "f"), at=OLD + 9)
                    code = CRASH % (os.path.join(ROOT, "src"), step, nth, self.stage, paths, os.path.join(self.b, "f"))
                    subprocess.run(["/usr/bin/python3", "-B", "-c", code])
                    edited = []
                    for p in paths:
                        self.assertEqual(read(p), BODY)
                        if os.access(p, os.W_OK):
                            with open(p, "ab") as f:
                                f.write(b"later")
                            edited.append(p)
                    sw = S.Swapper(self.stage)
                    sw.close()
                    self.assertEqual(self.staged(), [])
                    for p in paths:
                        self.assertEqual(read(p), BODY + (b"later" if p in edited else b""))
                        self.assertEqual(os.stat(p).st_mode & 0o777, 0o644)

    def test_writers_racing_the_swap_lose_nothing(self):
        p = put(os.path.join(self.a, "f0"), b"")
        stop, wrote = [], []

        def writer():
            while not stop:
                try:
                    with open(p, "ab") as f:
                        f.write(b"%d\n" % len(wrote))
                    wrote.append(1)
                except PermissionError:
                    pass
                time.sleep(0.002)
        t = threading.Thread(target=writer)
        t.start()
        sw = S.Swapper(self.stage)
        for _ in range(25):
            sw.replace([(p, lambda tmp: S.clone(p, tmp))])
            time.sleep(0.02)
        stop.append(1)
        t.join()
        sw.close()
        self.assertEqual(read(p).split(), [b"%d" % i for i in range(len(wrote))])
        self.assertGreater(len(wrote), 5)


CRASH = """
import os, sys
sys.path.insert(0, %r)
import safe_swap as S
name, nth, seen = %r, %d, []
where, attr = (os, name[3:]) if name.startswith("os.") else (S, name)
sw = S.Swapper(%r)
real = getattr(where, attr)
def die(*a, **k):
    if name == "os.fchmod" and a[1] == S.READ_ONLY:
        return real(*a, **k)
    seen.append(1)
    if len(seen) == nth:
        os._exit(9)
    return real(*a, **k)
setattr(where, attr, die)
sw.replace([(p, lambda t: S.clone(%r, t)) for p in %r][:3]) if False else None
"""
CRASH = CRASH.replace("sw.replace([(p, lambda t: S.clone(%r, t)) for p in %r][:3]) if False else None",
                      "paths, src = %r, %r\nsw.replace([(p, lambda t: S.clone(src, t)) for p in paths])")


class Share(Base):
    def run_job(self, **over):
        job = {"stage": self.stage, "dir": self.a, "refs": [self.b], "until": time.time() + 60, "quiet": 3 * 86400, "min": 16384, "dry": False, **over}
        r = subprocess.run(["/usr/bin/python3", "-I", os.path.join(ROOT, "src", "share_files.py")], input=json.dumps(job), capture_output=True, text=True)
        self.assertEqual(r.stderr, "")
        return json.loads(r.stdout)

    def pair(self, name, data=BODY):
        put(os.path.join(self.b, name), data)
        return put(os.path.join(self.a, name), data)

    def test_same_files_are_shared_and_the_rest_left(self):
        p = self.pair("src/one")
        self.pair("small", b"tiny")
        put(os.path.join(self.a, "differs"), BODY[::-1])
        put(os.path.join(self.b, "differs"))
        put(os.path.join(self.a, "only-here"))
        self.pair("inner/.git/x")
        self.pair("inner/file")
        inner = os.stat(os.path.join(self.a, "inner/file")).st_ino
        dry = self.run_job(dry=True)
        self.assertFalse(os.path.exists(self.stage))
        self.assertEqual((dry["shared"], F.shares(p, os.path.join(self.b, "src/one"), len(BODY))), (1, False))
        got = self.run_job()
        self.assertEqual((got["done"], got["shared"], got["kept"], got["left"]), (True, 1, [], {"no match": 2}))
        self.assertTrue(F.shares(p, os.path.join(self.b, "src/one"), len(BODY)))
        self.assertEqual(os.stat(os.path.join(self.a, "inner/file")).st_ino, inner)
        self.assertEqual(self.run_job()["left"]["already shared"], 1)

    def test_a_worktree_in_use_or_changed_lately_is_left(self):
        self.pair("one")
        with open(os.path.join(self.a, "one"), "rb"):
            self.assertEqual(self.run_job()["busy"], "a running process uses it")
        p = subprocess.Popen(["/bin/sleep", "60"], cwd=self.a)
        try:
            self.assertEqual(self.run_job()["busy"], "a running process uses it")
        finally:
            p.kill()
            p.wait()
        put(os.path.join(self.a, "new"), b"x", at=time.time())
        got = self.run_job()
        self.assertEqual((got["busy"], got["shared"]), ("something in it changed lately", 0))

    def test_a_file_in_use_leaves_the_worktree_for_later(self):
        self.pair("one")
        lsof = os.path.join(self.d, "lsof")
        put(lsof, b'#!/bin/sh\ncase "$*" in *--*) exit 7;; esac\necho n/somewhere/else\n', 0o755)
        got = self.run_job(lsof=lsof)
        self.assertEqual((got["done"], got["left"]), (False, {"left alone: in use": 1}))

    def test_a_full_batch_under_launchds_open_file_limit(self):
        for i in range(S.BATCH * 2 + 1):
            self.pair("f%d" % i)
        import resource
        was = resource.getrlimit(resource.RLIMIT_NOFILE)
        resource.setrlimit(resource.RLIMIT_NOFILE, (256, was[1]))
        try:
            got = self.run_job()
        finally:
            resource.setrlimit(resource.RLIMIT_NOFILE, was)
        self.assertEqual((got["done"], got["shared"]), (True, S.BATCH * 2 + 1))

    def test_holes_are_not_shared_blocks(self):
        for d in (self.a, self.b):
            with open(os.path.join(d, "s"), "wb") as f:
                f.truncate(50 << 20)
        self.assertFalse(F.shares(os.path.join(self.a, "s"), os.path.join(self.b, "s"), 50 << 20))

    def share_two_batches(self, after_first):
        for i in range(4):
            self.pair("f%d" % i)
        sw, batch = S.Swapper(self.stage), S.BATCH
        real, calls = sw.replace, []

        def replace(items):
            got = real(items)
            calls.append(len(items))
            if len(calls) == 1:
                after_first()
            return got
        sw.replace, S.BATCH = replace, 2
        try:
            return F.share({"stage": self.stage, "dir": self.a, "refs": [self.b], "until": time.time() + 60, "quiet": 0, "min": 1, "dry": False}, sw), calls
        finally:
            S.BATCH = batch
            F.STOP.clear()
            sw.close()

    def test_a_preview_counts_before_any_state_folder_exists_and_makes_none(self):
        self.pair("one")
        nowhere = os.path.join(self.d, "Caches", "housesitter", "restart-copilot", "share-files")
        got = self.run_job(dry=True, stage=nowhere)
        self.assertEqual((got["done"], got["shared"]), (True, 1))
        self.assertFalse(os.path.exists(os.path.join(self.d, "Caches")))

    def test_a_stop_signal_ends_it_after_the_batch_under_way(self):
        was = signal.getsignal(signal.SIGTERM)
        F.catch_signals()
        try:
            got, calls = self.share_two_batches(lambda: os.kill(os.getpid(), signal.SIGTERM))
        finally:
            for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(s, was if s == signal.SIGTERM else signal.default_int_handler if s == signal.SIGINT else signal.SIG_DFL)
        self.assertEqual((got["done"], got["shared"], calls), (False, 2, [2]))

    def test_a_program_that_starts_using_it_ends_it_before_the_next_batch(self):
        real, now, busy = F.Watch.check, [], []

        def check(w):
            now.append(1)
            if busy:
                raise F.InUse("a running process uses it")
        F.Watch.check = check
        try:
            got, calls = self.share_two_batches(lambda: busy.append(1))
        finally:
            F.Watch.check = real
        self.assertEqual((got["done"], got["shared"], got["busy"], calls), (False, 2, "a running process uses it", [2]))

    def test_out_of_time_and_a_stop_leave_it_for_later(self):
        self.pair("one")
        got = self.run_job(until=time.time() - 1)
        self.assertEqual((got["done"], got["shared"], got["late"]), (False, 0, True))
        F.STOP.append(signal.SIGTERM)
        try:
            sw = S.Swapper(self.stage)
            got = F.share({"stage": self.stage, "dir": self.a, "refs": [self.b], "until": time.time() + 60, "quiet": 0, "min": 1, "dry": False}, sw)
            sw.close()
        finally:
            F.STOP.clear()
        self.assertEqual((got["done"], got["shared"]), (False, 0))

    def test_git_sees_nothing_changed(self):
        git = lambda d, *a: subprocess.run(["/usr/bin/git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", d, *a], capture_output=True, text=True, check=True).stdout  # noqa: E731
        git(self.a, "init", "-q")
        p = put(os.path.join(self.a, "one"))
        git(self.a, "add", ".")
        git(self.a, "commit", "-qm", "x")
        w = os.path.join(self.d, "w")
        git(self.a, "worktree", "add", "-q", w)
        for f in ("one", ".git"):
            os.utime(os.path.join(w, f), (OLD, OLD))
        self.assertEqual(self.run_job(dir=w, refs=[self.a])["shared"], 1)
        self.assertTrue(F.shares(p, os.path.join(w, "one"), len(BODY)))
        self.assertEqual(git(w, "diff-files"), "")  # its index already knows the new file
        self.assertEqual(git(w, "status", "--porcelain"), "")


if __name__ == "__main__":
    unittest.main()
