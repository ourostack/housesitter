"""Every Python test file imports this first (`from hermetic import tearDownModule`), so the Python tests are hermetic
like the Node ones (test/setup.mjs): a fresh temporary HOME, TMPDIR and XDG folders, no HOUSESITTER_*, SHEPHERD_*,
DESK_*, XDG_*, GIT_* or npm_config_* setting inherited from the shell, and a tripwire (an audit hook) that refuses any
write under the real home outside the checkout and the sandbox. tearDownModule fails the module after a refused write,
even when the code under test swallowed the error."""
import atexit
import os
import pwd
import shutil
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REAL_HOMES = sorted({os.path.abspath(h) for h in (os.environ.get("HOME"), pwd.getpwuid(os.getuid()).pw_dir) if h})

SANDBOX = os.path.realpath(tempfile.mkdtemp(prefix="hs-py-"))
HOME = os.path.join(SANDBOX, "home")
TMP = os.path.join(SANDBOX, "tmp")
os.mkdir(HOME)
os.mkdir(TMP)
atexit.register(shutil.rmtree, SANDBOX, True)

for key in list(os.environ):
    if key.startswith(("HOUSESITTER_", "SHEPHERD_", "DESK_", "XDG_", "GIT_")) or key.lower().startswith("npm_config_"):
        del os.environ[key]
os.environ.update({
    "HOME": HOME, "TMPDIR": TMP,
    "XDG_CONFIG_HOME": os.path.join(HOME, ".config"), "XDG_CACHE_HOME": os.path.join(HOME, ".cache"),
    "XDG_STATE_HOME": os.path.join(HOME, ".local", "state"), "XDG_DATA_HOME": os.path.join(HOME, ".local", "share"),
})
tempfile.tempdir = None  # gettempdir() reads TMPDIR again
sys.dont_write_bytecode = True  # Apple's python3 keeps its bytecode under the real home

# Writes that reached (and were refused at) the real home; the guard test clears the one it makes on purpose.
REAL_WRITES = []


def _within(p, d):
    return p == d or p.startswith(d + os.sep)


def under_real_home(p):
    return any(_within(p, h) for h in REAL_HOMES) and not any(_within(p, a) for a in (ROOT, SANDBOX))


def _path(p):
    if isinstance(p, bytes):
        p = os.fsdecode(p)
    elif hasattr(p, "__fspath__"):
        p = os.fsdecode(os.fspath(p))
    return os.path.abspath(p) if isinstance(p, str) else None


_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
# event: the argument positions that are destinations.
_WRITES = {
    "os.mkdir": (0,), "os.remove": (0,), "os.rmdir": (0,), "os.rename": (0, 1), "os.chmod": (0,), "os.chown": (0,),
    "os.symlink": (1,), "os.link": (1,), "os.truncate": (0,), "os.utime": (0,), "shutil.rmtree": (0,),
    "shutil.copyfile": (1,), "shutil.copytree": (1,), "shutil.move": (0, 1),
}


def _hook(event, args):
    if event == "open":
        path, mode, flags = args
        if not ((isinstance(mode, str) and any(c in mode for c in "wax+")) or (isinstance(flags, int) and flags & _WRITE_FLAGS)):
            return
        at = (0,)
    elif event in _WRITES:
        at = _WRITES[event]
    else:
        return
    for i in at:
        p = _path(args[i]) if i < len(args) else None
        if p and under_real_home(p):
            REAL_WRITES.append("%s %s" % (event, p))
            raise PermissionError("a test tried to write under the real home: %s %s" % (event, p))


sys.addaudithook(_hook)


def tearDownModule():
    if REAL_WRITES:
        found = "; ".join(REAL_WRITES)
        del REAL_WRITES[:]
        raise AssertionError("tests wrote under the real home (refused): " + found)
