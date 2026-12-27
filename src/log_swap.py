"""Replace a log, a file programs only add to, with a compressed copy, without refusing, losing or splitting a write (#1537).

safe_swap.py keeps the new file read-only while it checks. That isn't enough for a session's log: Copilot keeps the lines
it couldn't write and tries again, but loses them if it's closed first. So here the new file can be written from the start,
and the rest follows from the file only ever growing:

1. Make the copy in a private folder on the same volume, compare it byte for byte, give it the old one's mode and times, and
   have the disk store it for good.
2. Ask lsof who has the log open, and if nobody has, swap the two names in one step. Whoever opens the path from then on
   gets the new file. Only a program that opened the old one in the moment between can still add to that.
3. Ask lsof again. A file somebody has open belongs at the path, so if it's the old one, the names are swapped back. So does
   the only one that grew. If lsof can't say, that alone decides.
4. The other file is in our folder, where nobody can open it. Once it's closed it's deleted. If both grew, its new lines
   go to the end of the one at the path first. If both were changed and one isn't just the other with more lines, or a program
   saved a newer file over the path, the one that isn't at the path is kept and named.

A journal is on disk before the first swap, so whatever stops this, the next run on the same folder finishes the job. Until
then the path holds a file with every line from before the swap, and it can be read and written. If a program opened the old
file in the moment before the swap and we were stopped before step 3, the lines it adds are joined by that next run.
It can't see files that root or another user has open. macOS stores a compressed file in full again when a program opens it to
write, so that needs the file's whole size free."""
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
ROUNDS = 40  # and how often to look at most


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


def landed(fd, tail, at):
    """How much of `tail` an interrupted run already added to this file, after byte `at`."""
    size, step, pos = os.fstat(fd).st_size, max(1 << 20, len(tail)), at
    while pos + len(tail) <= size:
        if tail in os.pread(fd, step + len(tail), pos):
            return len(tail)
        pos += step
    end = os.pread(fd, len(tail), max(at, size - len(tail)))
    return next((k for k in range(min(len(end), len(tail)), 0, -1) if end.endswith(tail[:k])), 0)


class LogSwapper(S.Swapper):
    def replace(self, items, fit=lambda path: None):
        """As Swapper.replace, for files that only grow. `fit` is asked just before each swap; a reason leaves the file alone."""
        if self.stuck:
            return ["failed: an earlier file isn't finished"] * len(items)
        out, ready = [], []
        for path, make in items:
            got = self._prepare(path, make)
            if isinstance(got, dict):
                ready.append((len(out), got))
            out.append(got)
        if not ready:
            return out
        jobs, dirs = [j for _, j in ready], {}
        store(self.stage)
        self._note(jobs)
        reasons = [fit(j["path"]) for j in jobs]
        held = S.open_inodes([j["tmp"] for j in jobs] + [j["path"] for j in jobs if os.path.lexists(j["path"])], self.lsof)
        for j, why in zip(jobs, reasons):
            now = S.lstat(j["path"])
            if why or held is None or j["old"] in held:
                j["why"] = why or ("the open files could not be read" if held is None else "in use")
            elif now is None or S.key(now) != tuple(j["key"]):
                j["why"] = "changed meanwhile"
            else:
                try:
                    self._swap(j, j["path"], dirs)
                except OSError as e:
                    j["why"] = "it couldn't be swapped (%s)" % e.strerror
            t = S.lstat(j["tmp"])
            if "why" in j and t is not None and t.st_ino == j["new"]:
                os.unlink(j["tmp"])  # it never left our folder
        self._settle_logs(jobs, dirs)
        for i, j in ready:
            out[i] = "left alone: %s" % j["why"] if j["result"] == "done before" and "why" in j else j["result"]
        return out

    def _note(self, jobs):
        self._write([{k: v for k, v in j.items() if k not in ("key", "result")} for j in jobs])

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
        end, rounds = time.time() + WAIT, 0
        left = [j for j in jobs if os.path.lexists(j["tmp"])]
        for j in jobs:
            j["result"] = "done before"
        while left:
            rounds += 1
            here = [(j, S.lstat(j["path"])) for j in left]
            paths = [j["path"] for j, x in here if x is not None and x.st_ino in (j["old"], j["new"])]
            held = S.open_inodes([j["tmp"] for j in left] + paths, self.lsof)
            if held is None and rounds < ROUNDS and not all(map(os.path.lexists, paths)):
                continue  # lsof gives no answer when one was deleted meanwhile
            for j in left:
                try:
                    j["result"] = self._finish_log(j, held, dirs, left)
                except OSError as e:
                    j["result"] = "failed: %s" % e.strerror  # both files stay where they are, and in the journal
            left = [j for j in left if j["result"] in ("again", "in use") or j["result"].startswith("failed: ")]
            again = any(j["result"] == "again" for j in left)
            if not left or rounds >= ROUNDS or (time.time() >= end and not again):
                break
            if not again:
                time.sleep(0.25)
        self._dates(dirs)
        self.stuck = [j["path"] for j in left]
        if left:
            self._note(left)
        else:
            os.unlink(self.journal)

    def _finish_log(self, j, held, dirs, left):
        """Settle one, or say "again" after a swap that needs another look, or "in use" to wait."""
        tmp, path, n = j["tmp"], j["path"], j["size"]
        ours = (j["old"], j["new"])
        t, here = os.lstat(tmp), S.lstat(path)
        if t.st_ino not in ours:
            # Somebody saved their own file over the path just before a swap, so it came here. It goes back, unless a newer
            # one is there by now, or it was deleted.
            back = j.setdefault("back", [])
            if here is None or t.st_ino in back or here.st_ino not in (*ours, *back):
                return self._keep(j)
            j["why"] = "replaced by another program meanwhile"
            back.append(t.st_ino)
            self._swap(j, path, dirs)
            return "again"
        mine = (t.st_size, t.st_mtime_ns) == (n, j["mtime"])  # nobody added to the one here
        at_path = here is not None and here.st_ino in ours
        # The other file, by its number, so one whose folder was renamed since is found too.
        other = "/.vol/%d/%d" % (self.dev, j["new"] if t.st_ino == j["old"] else j["old"])
        fd = os.open(tmp, os.O_RDONLY | os.O_NOFOLLOW)
        to = None
        try:
            try:
                to = os.open(other, os.O_RDONLY)  # opening it to write would undo the compression
            except FileNotFoundError:
                pass
            o = os.fstat(to) if to is not None else None
            there = o is not None and o.st_nlink > 0
            theirs = there and (o.st_size, o.st_mtime_ns) == (n, j["mtime"])  # nobody added to that one
            alike = there and t.st_size >= n and o.st_size >= n and starts_alike(fd, to, n)
            grew = alike and theirs and not mine and at_path and "from" not in j  # only the one here did
            if held is None:
                if grew:
                    j["why"] = "edited meanwhile"
                    self._swap(j, path, dirs)
                return "in use"
            if t.st_ino in held:
                if at_path and here.st_ino not in held and (alike or theirs):
                    j["why"] = "in use"
                    self._swap(j, path, dirs)  # the one somebody has open belongs at the path
                    return "again"
                return "in use"
            if grew and here.st_ino not in held:  # else its lines are added to the one somebody has open
                j["why"] = "edited meanwhile"
                self._swap(j, path, dirs)
                return "again"
            if there and not alike and not mine:
                if at_path and theirs:
                    j["why"] = "edited meanwhile"
                    self._swap(j, path, dirs)
                    return "again"
                return self._keep(j)  # both were changed, and not only added to
            if not there and not mine:
                # Deleted, or somebody saved over it. That would have ended the old file without us too, so only what was
                # added to it since is worth keeping.
                return self._keep(j)
            if there and alike and t.st_size > n:
                try:
                    self._add(fd, to, other, j, t.st_size - n, left)
                except PermissionError:  # the one at the path was made read-only
                    return self._keep(j)
                if not os.fstat(to).st_nlink:  # saved over just now, perhaps without the lines
                    return self._keep(j)
        finally:
            os.close(fd)
            if to is not None:
                os.close(to)
        os.unlink(tmp)
        return "replaced" if t.st_ino == j["old"] else "left alone: %s" % j.get("why", "it moved or was replaced meanwhile")

    def _add(self, fd, to, other, j, extra, left):
        """Lines that went to the file nobody can open any more, to the end of the other. Once, also after an interruption."""
        n, tail = j["size"], b""
        while len(tail) < extra:
            more = os.pread(fd, extra - len(tail), n + len(tail))
            if not more:
                raise OSError(errno.EIO, "it got shorter")
            tail += more
        if "from" in j:
            tail = tail[landed(to, tail, j["from"]):]
        else:
            j["from"] = os.fstat(to).st_size
            self._note(left)
        with open(other, "ab", buffering=0) as f:
            while tail:
                tail = tail[f.write(tail):]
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
