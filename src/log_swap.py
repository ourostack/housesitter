"""Replace a log, a file programs only add to, with a compressed copy, without refusing, losing or splitting a write (#1537).

safe_swap.py keeps the new file read-only while it checks. That isn't enough for a session's log: Copilot keeps the lines
it couldn't write and tries again, but loses them if it's closed first. So here the new file can be written from the start,
and the rest follows from the file only ever growing:

1. Make the copy in a private folder on the same volume, compare it byte for byte, give it the old one's mode and times, and
   have the disk store it for good.
2. Swap the two names in one step. Whoever opens the path from then on adds to the new file. Only a program that already had
   the old one open can still add to that.
3. Ask lsof who has the old file open. If somebody does, swap back, so the file in use is the one at the path.
4. The other file is in our folder, where nobody can open it. Once it's closed, any lines added to it go to the end of the
   one at the path, and it's deleted. If it was changed in another way, or the path is gone, it's kept and named.

A journal is on disk before the first swap, so whatever stops this, the next run on the same folder finishes the job. Until
then the path holds a whole file that can be read and written. It can't see files that root or another user has open."""
import ctypes
import errno
import fcntl
import json
import os
import stat
import time

import safe_swap as S

SYNC_VOLUME_FULLSYNC, SYNC_VOLUME_WAIT = 1, 2
WAIT = 5  # how long to wait for a program to close a file before a later run finishes it


def store(folder):
    """Everything written to this volume so far is on the disk itself. A compressed file's data isn't in the part fsync covers."""
    if S.libc.sync_volume_np(os.fsencode(folder), SYNC_VOLUME_FULLSYNC | SYNC_VOLUME_WAIT):
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e), folder)


def starts_alike(a, b, n):
    """Are the first n bytes of these two descriptors the same?"""
    at = 0
    while at < n:
        want = min(1 << 20, n - at)
        x, y = os.pread(a, want, at), os.pread(b, want, at)
        if len(x) != want or x != y:
            return False
        at += want
    return True


def holds(fd, tail, start):
    """Is this whole run of bytes already in the file, from `start` on?"""
    size, step, at = os.fstat(fd).st_size, max(1 << 20, len(tail)), start
    while at + len(tail) <= size:
        if tail in os.pread(fd, step + len(tail), at):
            return True
        at += step
    return False


class LogSwapper(S.Swapper):
    def replace(self, items):
        """As Swapper.replace, for files that only grow. `make` may set its own times and mode; the old file's are used."""
        if self.stuck:
            return ["failed: an earlier file isn't finished"] * len(items)
        out, ready = [], []
        held = S.open_inodes([p for p, _ in items if os.path.lexists(p)] or [self.stage], self.lsof)
        if held is None:
            return ["the open files could not be read"] * len(items)
        for path, make in items:
            s = S.lstat(path)
            got = "in use" if s is not None and s.st_ino in held else self._prepare(path, make)
            if isinstance(got, dict):
                ready.append((len(out), got))
            out.append(got)
        if not ready:
            return out
        jobs = [j for _, j in ready]
        store(self.stage)
        self._write([{k: v for k, v in j.items() if k != "key"} for j in jobs])
        dirs = {}
        for j in jobs:
            now = S.lstat(j["path"])
            if now is not None and S.key(now) == tuple(j["key"]):
                try:
                    self._swap(j, j["path"], dirs)
                except OSError as e:
                    j["why"] = "it couldn't be swapped (%s)" % e.strerror
            else:
                j["why"] = "changed meanwhile"
        self._settle_logs(jobs, dirs)
        for i, j in ready:
            out[i] = j["result"]
        return out

    def _prepare(self, path, make):
        s = S.lstat(path)
        if not S.plain(path, s):
            return "not a plain file"
        if s.st_dev != self.dev:
            return "on another volume"
        if not os.access(os.path.dirname(path), os.W_OK):
            return "its folder can't be written"
        self.n += 1
        tmp = os.path.join(self.stage, "%d.new" % self.n)
        try:
            if make(tmp) is False:
                return "no copy"
            t = os.lstat(tmp)
            if not stat.S_ISREG(t.st_mode) or not S.same(path, tmp):
                return "the copy differs"
            if t.st_gid != s.st_gid:
                try:
                    os.chown(tmp, -1, s.st_gid)
                except OSError:
                    return "its group can't be kept"
            os.chmod(tmp, stat.S_IMODE(s.st_mode))
            os.utime(tmp, ns=(s.st_atime_ns, s.st_mtime_ns))
            now = S.lstat(path)
            if now is None or S.key(now) != S.key(s):
                return "changed meanwhile"
            job = {"path": path, "tmp": tmp, "old": s.st_ino, "new": t.st_ino, "size": t.st_size, "mtime": s.st_mtime_ns, "key": S.key(s)}
            tmp = None
            return job
        except OSError as e:
            return "failed: %s" % e.strerror
        finally:
            if tmp and os.path.lexists(tmp):
                os.unlink(tmp)

    def _settle_logs(self, jobs, dirs):
        end = time.time() + WAIT
        left = [j for j in jobs if os.path.lexists(j["tmp"])]
        for j in jobs:
            j["result"] = "done before"
        while left:
            held = S.open_inodes([j["tmp"] for j in left], self.lsof)
            for j in left:
                try:
                    j["result"] = self._finish_log(j, held, dirs)
                except OSError as e:
                    j["result"] = "failed: %s" % e.strerror  # both files stay where they are, and in the journal
            left = [j for j in left if j["result"] == "in use" or j["result"].startswith("failed: ")]
            if not left or time.time() >= end:
                break
            time.sleep(0.25)
        self._dates(dirs)
        self.stuck = [j["path"] for j in left]
        if left:
            self._write([{k: v for k, v in j.items() if k not in ("key", "result")} for j in left])
        else:
            os.unlink(self.journal)

    def _finish_log(self, j, held, dirs):
        tmp, path, n = j["tmp"], j["path"], j["size"]
        t = os.lstat(tmp)
        if t.st_ino not in (j["old"], j["new"]):
            # Somebody saved their own file over the path just before the swap. Theirs goes back.
            j["why"] = "replaced by another program meanwhile"
            self._swap(j, path, dirs)
            return "in use"  # what's here now is ours, or a newer save; look again
        if held is None or t.st_ino in held:
            if t.st_ino == j["old"] and held is not None:
                j["why"] = "in use"
                other = S.lstat(path)
                if other is not None and other.st_ino == j["new"]:
                    self._swap(j, path, dirs)
            return "in use"
        same = t.st_size == n and t.st_mtime_ns == j["mtime"]
        if t.st_ino == j["new"] and same:  # only a copy, and nobody added to it
            os.unlink(tmp)
            return "left alone: %s" % j.get("why", "it moved or was replaced meanwhile")
        # The file at the path, by its number, so one whose folder was renamed since is found too.
        other = "/.vol/%d/%d" % (self.dev, j["new"] if t.st_ino == j["old"] else j["old"])
        fd = os.open(tmp, os.O_RDONLY | os.O_NOFOLLOW)
        to = None
        try:
            try:
                to = os.open(other, os.O_RDONLY)  # opening it to write would undo the compression
            except FileNotFoundError:
                pass
            o = os.fstat(to) if to is not None else None
            if o is None or not o.st_nlink:
                # Deleted, or somebody saved over it. That would have ended the old file without us too, so only what was
                # added to it since is worth keeping.
                if not same:
                    return self._keep(j)
            elif t.st_size < n or o.st_size < n or not starts_alike(fd, to, n):
                here = S.lstat(path)
                if t.st_ino == j["old"] and here is not None and here.st_ino == j["new"] and (o.st_size, o.st_mtime_ns) == (n, j["mtime"]):
                    j["why"] = "edited meanwhile"
                    self._swap(j, path, dirs)
                    return "in use"
                return self._keep(j)  # rewritten, not added to
            elif t.st_size > n:
                self._add(fd, to, other, n, t.st_size - n)
        finally:
            os.close(fd)
            if to is not None:
                os.close(to)
        os.unlink(tmp)
        return "replaced" if t.st_ino == j["old"] else "left alone: %s" % j.get("why", "it moved or was replaced meanwhile")

    def _add(self, fd, to, other, n, extra):
        """Lines that went to the file nobody can open any more, to the end of the other. Once, also after an interruption."""
        tail = b""
        while len(tail) < extra:
            more = os.pread(fd, extra - len(tail), n + len(tail))
            if not more:
                raise OSError(errno.EIO, "it got shorter")
            tail += more
        if holds(to, tail, n):
            return
        with open(other, "ab", buffering=0) as f:
            if f.write(tail) != len(tail):
                raise OSError(errno.EIO, "only part of it was written")
            fcntl.fcntl(f, S.F_FULLFSYNC)

    def recover(self):
        """Finish what an interrupted run left. Returns how many files it settled."""
        try:
            with open(self.journal) as f:
                jobs = json.load(f)
        except FileNotFoundError:
            jobs = []
        except ValueError:
            raise OSError(errno.EINVAL, "the journal can't be read; the files beside it may be originals", self.journal)
        if jobs:
            self._settle_logs(jobs, {})
            self.kept = [j["result"][6:] for j in jobs if j["result"].startswith("kept: ")]
            if self.stuck:
                return len(jobs) - len(self.stuck)
        for x in os.listdir(self.stage):  # copies made before the journal was written, so nothing was swapped yet
            if x.endswith((".new", ".part")):
                os.unlink(os.path.join(self.stage, x))
        return len(jobs)
