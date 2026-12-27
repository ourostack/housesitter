"""Replace files with ready-made copies of the same bytes, without losing or splitting an edit (#1540).

macOS gives no way to lock other programs out of a file, so a plain rename can lose an edit. Instead, in batches:

1. Make the copy in a private folder on the same volume, compare it byte for byte, and make it read-only.
2. Swap the two names in one step (RENAME_SWAP). A program can still finish with the old file, but nothing can start
   writing the new one, so there are never two files taking edits.
3. Ask lsof who still has an old file open, then compare the bytes again.
4. Nobody has it and nothing changed: give the new file the old one's times and mode, and drop the old one. Otherwise
   swap back: the old file, with every edit, is at its path again.

A program that opens a file for writing during steps 2 to 4 is refused ("permission denied"), so use this only on files
nobody is using. It can't see files that root or another user has open, and root ignores read-only.

A journal is on disk before the first swap, so whatever stops this, the next Swapper on the same folder finishes the job.
Standard library only; runs on the python3 that comes with git in Apple's command line tools."""
import ctypes
import errno
import fcntl
import json
import os
import resource
import stat
import subprocess

LSOF = "/usr/sbin/lsof"
RENAME_SWAP = 2
RENAME_NOFOLLOW_ANY = 16  # refuse a path with a link anywhere in it, so a folder swapped for a link can't lead elsewhere
F_FULLFSYNC = 51
F_GETPATH = 50
READ_ONLY = 0o444
BATCH = 128
BATCH_BYTES = 64 << 20  # few enough that the swapped files are only locked briefly
OURS_ONLY = {b"com.apple.provenance"}  # macOS adds it to what a program writes, and a program can't remove it
libc = ctypes.CDLL(None, use_errno=True)
if hasattr(libc, "acl_get_link_np"):
    libc.acl_get_link_np.restype = ctypes.c_void_p
    libc.acl_free.argtypes = [ctypes.c_void_p]


class Busy(Exception):
    """Another run has this folder."""


def _call(name, *args):
    if getattr(libc, name)(*args):
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e), name)


def swap(a, b):
    _call("renamex_np", os.fsencode(a), os.fsencode(b), RENAME_SWAP | RENAME_NOFOLLOW_ANY)


def clone(a, b):
    """b shares a's disk blocks. Never follows a link."""
    _call("clonefile", os.fsencode(a), os.fsencode(b), 1)


def lstat(p):
    try:
        return os.lstat(p)
    except (FileNotFoundError, NotADirectoryError):
        return None


def key(s):
    return (s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_mode, s.st_nlink)


def plain(p, s):
    """An ordinary file of ours with nothing attached that a copy would lose or bring along."""
    if s is None or not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or s.st_nlink != 1 or s.st_flags:
        return False
    if s.st_mode & 0o7000 or not s.st_mode & 0o200:  # a read-only file would look like our own copy (see _finish)
        return False
    buf = ctypes.create_string_buffer(4096)
    n = libc.listxattr(os.fsencode(p), buf, 4096, 1)
    if n < 0 or {x for x in buf.raw[:n].split(b"\0") if x} - OURS_ONLY:
        return False
    acl = libc.acl_get_link_np(os.fsencode(p), 0x100)
    if acl:
        libc.acl_free(acl)
        return False
    return True


def same(a, b):
    """The same bytes? Paths, or descriptors, which stay open."""
    with open(a, "rb", closefd=not isinstance(a, int)) as x, open(b, "rb", closefd=not isinstance(b, int)) as y:
        x.seek(0)
        y.seek(0)
        while True:
            m, n = x.read(1 << 20), y.read(1 << 20)
            if m != n:
                return False
            if not m:
                return True


def open_inodes(paths, lsof=LSOF, timeout=120):
    """The inodes among these files that some process has open, mapped or running; None when lsof can't say."""
    try:
        r = subprocess.run([lsof, "-nP", "-w", "-F", "pi", "--", *paths], capture_output=True, text=True, errors="replace", timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    if r.stderr.strip() or r.returncode not in (0, 1):
        return None
    if not r.stdout.strip():
        return set() if r.returncode == 1 else None
    found = {int(x[1:]) for x in r.stdout.splitlines() if x[:1] == "i" and x[1:].isdigit()}
    return found or None


class Swapper:
    def __init__(self, stage, lsof=LSOF):
        os.makedirs(stage, mode=0o700, exist_ok=True)
        stage = os.path.realpath(stage)
        self.stage, self.lsof, self.n = stage, lsof, 0
        self.stuck = []  # paths this couldn't finish; nothing more is replaced until a later run has
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        want = 1024 if hard == resource.RLIM_INFINITY else min(1024, hard)
        if soft != resource.RLIM_INFINITY and soft < want:  # launchd gives 256; a batch keeps one open per file
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
        s = os.lstat(stage)
        if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
            raise OSError(errno.EPERM, "not a private folder of ours", stage)
        self.dev, self.journal = s.st_dev, os.path.join(stage, "journal.json")
        self.lock = os.open(os.path.join(stage, "lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(self.lock)
            raise Busy(stage)
        self.kept = []  # files recovery had nowhere to put back
        try:
            self.recovered = self.recover()
        except BaseException:
            os.close(self.lock)
            raise

    def close(self):
        os.close(self.lock)

    # ---- one batch: items are (path, make). make(tmp) writes the copy, or returns False for "no copy, leave it".
    def replace(self, items):
        """What became of each item, in order: replaced, or why it was left as it was. Paths must have no links in them."""
        if self.stuck:
            return ["failed: an earlier file isn't finished"] * len(items)
        out, ready = [], []
        try:
            for path, make in items:
                got = self._prepare(path, make)
                if isinstance(got, dict):
                    ready.append((len(out), got))
                out.append(got)
            if not ready:
                return out
            jobs = [j for _, j in ready]
            self._write(jobs)
            dirs = {}
            try:
                for j in jobs:
                    self._swap_in(j, dirs)
            finally:
                self._settle(jobs, dirs)
            for i, j in ready:
                out[i] = j["result"]
            self._close_journal(jobs)
            return out
        finally:
            for _, j in ready:
                os.close(j.pop("fd"))

    def _prepare(self, path, make):
        s = lstat(path)
        if not plain(path, s):
            return "not a plain file"
        if s.st_dev != self.dev:
            return "on another volume"
        if not os.access(os.path.dirname(path), os.W_OK):
            return "its folder can't be written"
        self.n += 1
        tmp = os.path.join(self.stage, "%d.new" % self.n)
        fd = None
        try:
            if make(tmp) is False:
                return "no copy"
            t = os.lstat(tmp)
            if not stat.S_ISREG(t.st_mode) or not same(path, tmp):
                return "the copy differs"
            fd = os.open(tmp, os.O_RDONLY | os.O_NOFOLLOW)
            if t.st_gid != s.st_gid:
                try:
                    os.fchown(fd, -1, s.st_gid)
                except OSError:
                    return "its group can't be kept"
            os.fchmod(fd, READ_ONLY)
            now = lstat(path)
            if now is None or key(now) != key(s):
                return "changed meanwhile"
            job = {"path": path, "tmp": tmp, "old": s.st_ino, "new": t.st_ino, "mode": stat.S_IMODE(s.st_mode),
                   "atime": s.st_atime_ns, "mtime": s.st_mtime_ns, "fd": fd}
            fd = tmp = None
            return job
        except OSError as e:
            return "failed: %s" % e.strerror
        finally:
            if fd is not None:
                os.close(fd)
            if tmp and os.path.lexists(tmp):
                os.unlink(tmp)

    def _write(self, jobs):
        part = self.journal + ".part"
        with open(part, "w") as f:
            json.dump([{k: v for k, v in j.items() if k != "fd"} for j in jobs], f)
            f.flush()
            fcntl.fcntl(f, F_FULLFSYNC)  # on macOS fsync alone leaves it in the drive's cache
        os.replace(part, self.journal)
        with open(self.journal) as f:
            fcntl.fcntl(f, F_FULLFSYNC)  # and its name

    def _close_journal(self, jobs):
        """Forget what's finished. What isn't stays in the journal, for the next run to try again."""
        left = [j for j in jobs if os.path.lexists(j["tmp"])]
        self.stuck = [j["path"] for j in left]
        if left:
            self._write(left)
        else:
            os.unlink(self.journal)

    def _swap(self, j, path, dirs):
        """Swap the two names. The folder keeps its own modified time unless somebody else changed it too."""
        d = os.path.dirname(path)
        before = lstat(d)
        swap(j["tmp"], path)
        after = lstat(d)
        if before and after:
            first, ours = dirs.get(d, (before, before.st_mtime_ns))
            dirs[d] = (first if before.st_mtime_ns == ours else None, after.st_mtime_ns) if first else (None, 0)

    def _swap_in(self, j, dirs):
        try:
            self._swap(j, j["path"], dirs)
        except OSError:
            pass  # the path is gone or can't be written; _settle sees the copy still here

    def _settle(self, jobs, dirs):
        here = [j["tmp"] for j in jobs if os.path.lexists(j["tmp"])]
        held = open_inodes(here, self.lsof) if here else set()
        for j in jobs:
            try:
                j["result"] = self._finish(j, held, dirs)
            except OSError as e:
                j["result"] = "failed: %s" % e.strerror  # both files stay where they are, and in the journal
        self._dates(dirs)

    def _dates(self, dirs):
        """Give the folders their own modified times back, unless somebody else changed them too."""
        for d, (first, ours) in dirs.items():
            now = lstat(d)
            if first and now and now.st_mtime_ns == ours:
                try:
                    os.utime(d, ns=(first.st_atime_ns, first.st_mtime_ns))
                except OSError:
                    pass

    def _finish(self, j, held, dirs):
        path, tmp, fd = j["path"], j["tmp"], j["fd"]
        for _ in range(8):
            t = lstat(tmp)
            if t is None:
                return "done before"
            if t.st_ino == j["new"]:  # never swapped in, or swapped back out: the path has the file it should
                return self._drop(j)
            if t.st_ino == j["old"]:
                break
            # Somebody renamed their own file over the path just before the swap. Theirs goes back.
            j["why"] = "replaced by another program meanwhile"
            here = lstat(path)
            if here is not None and here.st_ino == j["old"]:  # a run stopped halfway through putting theirs back
                self._swap(j, path, dirs)
                return self._keep(j)  # nobody has asked yet whether the old one is in use
            if here is None or here.st_ino != j["new"]:  # and they've already put a newer one there
                return self._keep(j)
            self._swap(j, path, dirs)
        else:
            return self._keep(j)
        closed = held is not None and j["old"] not in held
        now = stat.S_IMODE(os.fstat(fd).st_mode) if fd is not None else READ_ONLY
        if now & 0o200:
            # Either a run was stopped just after it let go of the new file, or somebody made it writable themselves. The
            # new file may have edits by now, so it stays.
            if closed and self._as_recorded(j):
                os.unlink(tmp)
                return "replaced"
            return self._keep(j)
        if closed and fd is not None and self._as_recorded(j) and same(tmp, fd):
            os.utime(fd, ns=(j["atime"], j["mtime"]))
            os.fchmod(fd, j["mode"] | (now & ~READ_ONLY))  # with what a chmod +x added meanwhile; last: from here on it can be edited
            os.unlink(tmp)
            return "replaced"
        # In use, edited, or not known: the old file goes back to wherever the new one is now, even if it was moved.
        j["why"] = "edited meanwhile" if closed else "in use"
        where = self._where(fd) if fd is not None else None
        if not where:
            return self._keep(j)
        self._swap(j, where, dirs)
        for _ in range(8):
            t = lstat(tmp)
            if t is None or t.st_ino in (j["new"], j["old"]):
                break
            self._swap(j, where, dirs)  # somebody saved a newer file there just before; theirs goes back
        if t is not None and t.st_ino == j["new"] and now != READ_ONLY:
            os.chmod(where, j["mode"] | (now & ~READ_ONLY))
        return self._drop(j) if t is not None and t.st_ino == j["new"] else self._keep(j)

    def _drop(self, j):
        """The new file isn't wanted. It's only a copy, unless somebody made it writable."""
        if os.lstat(j["tmp"]).st_mode & 0o200:
            return self._keep(j)
        os.unlink(j["tmp"])
        return "left alone: %s" % j.get("why", "it moved or was replaced meanwhile")

    def _as_recorded(self, j):
        s = os.lstat(j["tmp"])
        return s.st_mtime_ns == j["mtime"] and stat.S_IMODE(s.st_mode) == j["mode"] and plain(j["tmp"], s)

    def _where(self, fd):
        """Where our copy is now; None when it was deleted or replaced."""
        if not os.fstat(fd).st_nlink:
            return None
        p = os.fsdecode(fcntl.fcntl(fd, F_GETPATH, b"\0" * 1024).split(b"\0", 1)[0])
        s = lstat(p)
        return p if s is not None and s.st_ino == os.fstat(fd).st_ino else None

    def _keep(self, j):
        """Not ours to delete and nowhere to put it back: keep it, and say where."""
        d = os.path.join(self.stage, "kept")
        os.makedirs(d, mode=0o700, exist_ok=True)
        to = os.path.join(d, "%d-%s" % (os.lstat(j["tmp"]).st_ino, os.path.basename(j["path"])[-120:]))
        os.rename(j["tmp"], to)
        return "kept: %s" % to

    def recover(self):
        """Finish what an interrupted run left. Returns how many files it settled."""
        try:
            with open(self.journal) as f:
                jobs = json.load(f)
        except FileNotFoundError:
            jobs = []
        except ValueError:  # the files here may be originals, so nothing is touched
            raise OSError(errno.EINVAL, "the journal can't be read; the files beside it may be originals", self.journal)
        dirs = {}
        for j in jobs:
            try:  # by its number, so a file moved since is found too
                j["fd"] = os.open("/.vol/%d/%d" % (self.dev, j["new"]), os.O_RDONLY)
            except FileNotFoundError:
                j["fd"] = None
            except OSError:  # it's there but can't be opened: this one waits, the others are finished
                j["fd"], j["waits"] = None, True
        try:
            left = [j for j in jobs if os.path.lexists(j["tmp"])]
            self._settle([j for j in left if not j.pop("waits", False)], dirs)
        finally:
            for j in jobs:
                if j["fd"] is not None:
                    os.close(j["fd"])
        if jobs:
            self.kept = [j["result"][6:] for j in left if j.get("result", "").startswith("kept: ")]
            self._close_journal(jobs)
            if self.stuck:
                return len(left) - len(self.stuck)
        # Copies made before the journal was written. Nothing was swapped yet, so they're only copies.
        for n in os.listdir(self.stage):
            if n.endswith(".new") or n.endswith(".part"):
                os.unlink(os.path.join(self.stage, n))
        return len(left) if jobs else 0
