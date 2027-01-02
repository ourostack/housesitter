"""After a plugin update, the KVM's watcher runs the new code by itself: device/kvm-plugin.py, run as Housesitter sends it."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import base64
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import unittest

from plugin_base import IN, PLUGIN, ROOT, PluginCase, iso, slurp
from fake_v2 import FakeV2

NAMES = (".claude-plugin/plugin.json", ".mcp.json", "mcp/server.py", "peer.py", "watch.py")
RELEASE = json.loads(slurp(os.path.join(PLUGIN, NAMES[0])))["version"]
HZ = os.sysconf("SC_CLK_TCK")


class Case(PluginCase):
    def setUp(self):
        super().setUp()
        self.dir = os.path.realpath(self.dir)
        self.state = os.path.join(self.dir, "state")
        self.root = os.path.join(self.dir, "plugins", "housesitter")
        self.watch = os.path.join(self.root, "watch.py")
        for name in NAMES:
            os.makedirs(os.path.dirname(os.path.join(self.root, name)), exist_ok=True)
            shutil.copy(os.path.join(PLUGIN, name), os.path.join(self.root, name))
        self.older()

    def older(self):
        with open(self.watch, "a") as f:
            f.write("# an earlier release\n")
        self.set_version("0.0.1")

    def set_version(self, version):
        with open(os.path.join(self.root, NAMES[0]), "w") as f:
            json.dump({"name": "housesitter", "version": version}, f)

    def helper(self, update=True, proc="/proc"):
        files = {n: base64.b64encode(slurp(os.path.join(PLUGIN, n), "rb")).decode() for n in NAMES} if update else {}
        script = "%s\nmain(%r, %r, proc=%r)\n" % (slurp(os.path.join(ROOT, "device", "kvm-plugin.py")), RELEASE, files, proc)
        r = subprocess.run([sys.executable, "-IB", "-", self.root], input=script.encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def until(self, what, seconds=30):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if what():
                return True
            time.sleep(0.02)
        return False


class OneWatcher(Case):
    """A process that stands for the watcher, described in a /proc of the test's own."""
    def setUp(self):
        super().setUp()
        self.proc = os.path.join(self.dir, "proc")
        self.addCleanup(shutil.rmtree, self.proc)  # also ends what the helper left running
        self.p = subprocess.Popen(["sleep", "120"])
        self.addCleanup(self.p.wait)
        self.addCleanup(self.p.kill)
        os.makedirs(os.path.join(self.state, "events"))
        self.put("sys/kernel/random/boot_id", "boot-1\n")
        self.uptime(1000)
        self.started(100)
        self.put("7/cmdline", "sh\0-c\0while true; do nice -n 10 python3 %s; sleep 10; done\0" % self.watch)
        self.put("%d/cmdline" % self.p.pid, "python3\0%s\0" % self.watch)
        self.put("%d/environ" % self.p.pid, "HOUSESITTER_STATE_DIR=%s\0HOUSESITTER_WATCH_SEC=1\0" % self.state)
        os.symlink("/", os.path.join(self.proc, str(self.p.pid), "cwd"))
        self.save()

    def put(self, name, text):
        path = os.path.join(self.proc, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)

    def uptime(self, seconds):
        self.put("uptime", "%.2f 1\n" % seconds)

    def started(self, seconds, parent=7):
        self.put("%d/stat" % self.p.pid, "%d (python3) S %d %s %d 0" % (self.p.pid, parent, " ".join(["0"] * 17), seconds * HZ))

    def write(self, name):
        path = os.path.join(self.state, name)
        with open(path + ".tmp", "w") as f:
            f.write("{}")
        os.replace(path + ".tmp", path)

    def save(self):
        self.write("watch-state.json")

    def ask(self, update=True):
        return self.helper(update, self.proc)

    def ended(self, seconds=30):
        return self.until(lambda: self.p.poll() is not None, seconds)

    def ended_once_it_saves(self):
        for _ in range(6):  # as the watcher does, at every look
            self.save()
            if self.ended(6):
                return True
        return False

    def test_an_old_watcher_is_ended_at_its_next_rest_while_nobody_waits(self):
        r = self.ask()
        self.assertEqual((r["state"], r["previous"], r["watcher"]), ("current", "0.0.1", "changing"))
        self.assertNotIn("old_tools", r)
        lock = os.open(os.path.dirname(self.root), os.O_RDONLY)
        self.addCleanup(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)  # the next update is not kept out
        self.assertFalse(self.ended(1.5), "ended before it had saved what it knows")
        self.assertEqual(self.ask(update=False)["watcher"], "old")
        self.assertTrue(self.ended_once_it_saves())
        self.assertEqual(self.p.returncode, -signal.SIGTERM)

    def test_one_that_is_waking_the_agent_is_ended_only_after_it_has_saved_that(self):
        self.put("%d/environ" % self.p.pid, "HOUSESITTER_STATE_DIR=%s\0HOUSESITTER_WATCH_SEC=4\0" % self.state)
        self.assertEqual(self.ask()["watcher"], "changing")
        self.save()
        time.sleep(0.2)
        self.write("events/peer-m1.json")
        self.assertFalse(self.ended(3), "ended in the middle of a wake")
        self.assertTrue(self.ended_once_it_saves())

    def test_one_that_has_never_woken_the_agent_has_no_events_folder(self):
        os.rmdir(os.path.join(self.state, "events"))
        self.ask()
        self.assertTrue(self.ended_once_it_saves())

    def test_one_on_the_current_code_is_left_alone_whatever_the_clock_says(self):
        self.ask()
        self.started(1001)
        for day in (0, time.time() + 10 ** 8):
            os.utime(os.path.join(self.root, NAMES[0]), (day, day))
            r = self.ask()
            self.assertEqual(r["state"], "current")
            self.assertNotIn("watcher", r)
        self.assertNotIn("watcher", self.ask(update=False))

    def test_a_release_with_the_same_watcher_leaves_it_alone(self):
        self.ask()
        self.started(1001)
        self.set_version("0.0.2")
        self.uptime(2000)
        r = self.ask()
        self.assertEqual(r["previous"], "0.0.2")
        self.assertNotIn("watcher", r)

    def test_one_started_after_the_kvm_was_restarted_runs_the_current_code(self):
        self.ask()
        self.put("sys/kernel/random/boot_id", "boot-2\n")
        self.uptime(50)
        self.started(20)
        self.assertNotIn("watcher", self.ask())

    def test_one_that_an_earlier_housesitter_left_on_the_old_code_is_changed_over(self):
        shutil.copy(os.path.join(PLUGIN, "watch.py"), self.watch)
        self.set_version(RELEASE)  # updated before anyone kept a record
        self.assertEqual(self.ask(update=False)["watcher"], "unknown")
        self.assertEqual(self.ask()["watcher"], "changing")

    def test_one_that_nothing_would_start_again_is_only_told(self):
        self.put("8/cmdline", "-sh\0")
        self.started(100, parent=8)
        self.assertEqual(self.ask()["watcher"], "by-hand")
        self.save()
        self.assertFalse(self.ended(1.5))

    def test_one_run_by_hand_is_told_even_while_the_init_scripts_own_is_changed_over(self):
        other = subprocess.Popen(["sleep", "120"])
        self.addCleanup(other.wait)
        self.addCleanup(other.kill)
        shutil.copytree(os.path.join(self.proc, str(self.p.pid)), os.path.join(self.proc, str(other.pid)), symlinks=True)
        self.put("8/cmdline", "-sh\0")
        self.put("%d/stat" % other.pid, "%d (python3) S 8 %s %d 0" % (other.pid, " ".join(["0"] * 17), 100 * HZ))
        self.assertEqual(self.ask()["watcher"], "by-hand")
        self.assertTrue(self.ended_once_it_saves())
        self.assertIsNone(other.poll())

    def test_without_a_record_the_update_still_counts_and_nothing_is_ended(self):
        os.mkdir(os.path.join(self.root, ".watcher-code"))
        r = self.ask()
        self.assertEqual((r["state"], r["previous"], r["watcher"]), ("current", "0.0.1", "unknown"))
        self.assertNotIn("problem", r)
        self.save()
        self.assertFalse(self.ended(1.5))


@unittest.skipUnless(sys.platform == "linux", "needs a real /proc")
class TheLoop(Case):
    """The init script's loop with a real watcher and a fake ouro-v2, updated while the turn it asked for goes on."""
    def setUp(self):
        super().setUp()
        self.v2 = FakeV2(os.path.join(self.dir, "v2"))
        self.addCleanup(self.v2.stop)
        self.write_status()
        env = dict(os.environ, HOUSESITTER_AGENT_STATE=self.v2.state, HOUSESITTER_FLEET_GIST="none",
                   HOUSESITTER_STATE_DIR=self.state, HOUSESITTER_WATCH_SEC="2")
        self.log = open(os.path.join(self.dir, "watch.log"), "ab")
        self.addCleanup(self.log.close)
        self.loop = subprocess.Popen(["sh", "-c", "while true; do nice -n 10 python3 %s; sleep 1; done" % self.watch],
                                     env=env, stdout=self.log, stderr=self.log, start_new_session=True)
        self.addCleanup(self.stop)
        self.assertTrue(self.until(self.watcher), "the watcher didn't start")

    def stop(self):
        if self.loop.poll() is None:
            os.killpg(self.loop.pid, signal.SIGTERM)
            self.loop.wait()

    def watcher(self):
        for pid in filter(str.isdigit, os.listdir("/proc")):
            try:
                if slurp("/proc/%s/cmdline" % pid, "rb").split(b"\0")[:2] == [b"python3", self.watch.encode()]:
                    return pid
            except OSError:
                pass
        return None

    def test_it_runs_the_new_code_and_the_message_under_way_is_asked_once(self):
        self.put_message(IN, time.strftime("%Y%m%dT%H%M%SZ-0000aa01.json", time.gmtime()),
                         {"v": 1, "id": "0000aa01", "at": iso(time.time()), "from": "someone@aris-mac-mini", "text": "How is the Mac?"})
        self.assertTrue(self.until(lambda: "peer-0000aa01" in self.v2.turns), "the message didn't reach the agent")
        before = self.watcher()
        self.assertEqual(self.helper()["watcher"], "changing")
        self.assertTrue(self.until(lambda: self.watcher() not in (None, before)), "the old code still runs")
        self.assertNotIn("watcher", self.helper())
        now = self.watcher()
        self.v2.turns["peer-0000aa01"]["over"].set()
        time.sleep(5)
        self.assertEqual(self.watcher(), now)
        self.assertEqual(len([1 for path, _ in self.v2.asked if path.endswith("/messages")]), 1)

    def test_one_that_was_stopped_stays_stopped(self):
        self.stop()
        self.assertTrue(self.until(lambda: not self.watcher()))
        self.assertNotIn("watcher", self.helper())
        time.sleep(3)
        self.assertIsNone(self.watcher())


if __name__ == "__main__":
    unittest.main()
