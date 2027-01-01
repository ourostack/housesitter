import importlib.util
from pathlib import Path
import tempfile
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location(
    "paired_probe", Path(__file__).resolve().parent.parent / "scripts" / "paired-launchd-2075.py"
)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


def pair(a=(1, 4), b=(1, 2)):
    return {"arms": {str(arm): {
        "work_start": 0, "work_end": 10,
        "timing": [{"command_start": span[0], "command_end": span[1],
                    "command_seconds": span[1] - span[0]}],
    } for arm, span in [(False, a), (True, b)]}}


class PairedProbeTests(unittest.TestCase):
    def test_load_reader_cannot_observe_partial_readiness(self):
        ready = Path("synthetic-load.ready")
        files = {}
        child = Mock(pid=42)
        child.poll.return_value = None
        identity = Mock(return_value="42 stable-python paired-probe.py load synthetic-load.ready")

        def write(path, text):
            files[path] = ""
            with self.assertRaisesRegex(RuntimeError, "deadline"):
                probe.load_identity(child, ready, identity, "paired-probe.py", timeout=0)
            files[path] = text

        def replace(path, target):
            files[target] = files.pop(path)

        with patch.object(Path, "exists", autospec=True, side_effect=lambda path: path in files), \
                patch.object(Path, "read_text", autospec=True, side_effect=lambda path: files[path]), \
                patch.object(Path, "write_text", autospec=True, side_effect=write), \
                patch.object(Path, "replace", autospec=True, side_effect=replace), \
                patch.object(probe.os, "getpid", return_value=42), \
                patch.object(probe.time, "monotonic", side_effect=[0, 0, 0, 501, 501]):
            probe.load(ready)
            self.assertEqual(probe.load_identity(child, ready, identity, "paired-probe.py"),
                             identity.return_value)
        self.assertEqual(files, {ready: '{"pid": 42}'})

    def test_load_identity_is_recorded_after_interpreter_startup(self):
        child = Mock(pid=42)
        child.poll.return_value = None
        ready = Mock()
        ready.exists.side_effect = [False, True]
        ready.read_text.return_value = '{"pid":42}'
        bootstrap = "42 Fri Jan 1 08:37:20 2027 /opt/python paired-probe.py load synthetic.ready"
        stable = "42 Fri Jan 1 08:37:20 2027 /Framework/Python paired-probe.py load synthetic.ready"
        identity = Mock(side_effect=lambda pid: stable if ready.read_text.called else bootstrap)
        with patch.object(probe.time, "sleep"):
            self.assertEqual(probe.load_identity(child, ready, identity, "paired-probe.py"), stable)
        identity.assert_called_once_with(42)

    def test_load_readiness_rejects_wrong_child_exit_and_deadline(self):
        for record in ['{"pid":true}', '{"pid":43}', '[]', 'not-json']:
            with self.subTest(record=record):
                child = Mock(pid=42)
                child.poll.return_value = None
                ready = Mock()
                ready.read_text.return_value = record
                identity = Mock()
                with self.assertRaises((RuntimeError, ValueError)):
                    probe.load_identity(child, ready, identity, "paired-probe.py")
                identity.assert_not_called()
        for exited, timeout, message in [(0, 10, "exited"), (None, 0, "deadline")]:
            child = Mock(pid=42)
            child.poll.return_value = exited
            ready = Mock()
            ready.exists.return_value = False
            with self.assertRaisesRegex(RuntimeError, message):
                probe.load_identity(child, ready, Mock(), "paired-probe.py", timeout)

    def test_overlapping_harnesses_do_not_prove_overlapping_commands(self):
        with self.assertRaisesRegex(ValueError, "did not overlap"):
            probe.command_pair(pair((1, 2), (3, 4)))
        self.assertEqual(probe.command_pair(pair()), (3, 1, 3, 2))

    def test_every_pair_and_cleanup_are_required_for_a_material_finding(self):
        clean = [{"absent": True}, {"exited": True}]
        self.assertTrue(probe.material_slowdown([pair()] * 4, None, clean))
        self.assertFalse(probe.material_slowdown([pair()] * 3 + [pair((1, 2.4))], None, clean))
        self.assertIsNone(probe.material_slowdown([pair()] * 3, None, clean))
        self.assertIsNone(probe.material_slowdown([pair()] * 4, "deadline", clean))
        self.assertIsNone(probe.material_slowdown([pair()] * 4, None, clean + [
            {"fixture_child": "missing exit record", "exited": False}
        ]))
        self.assertIsNone(probe.material_slowdown([pair()] * 4, None, []))

    def test_diagnostics_remove_controls_and_native_temporary_paths(self):
        text = str(Path(tempfile.gettempdir()) / "synthetic") + "\x1b[31mfailed\x1b[0m\x00\r\x7f\n"
        self.assertEqual(probe.safe_text(text), str(Path("<temporary>") / "synthetic") + "failed\n")

    def test_failed_pid_verification_remains_inconclusive_evidence(self):
        def timeout(pid):
            raise subprocess.TimeoutExpired(["ps", "-p", str(pid)], 5)
        result = probe.pid_exit(42, "fixture_child_pid", timeout)
        self.assertFalse(result["exited"])
        self.assertIn("timed out", result["error"])
        self.assertIsNone(probe.material_slowdown([pair()] * 4, None, [result]))

    def test_missing_expected_records_and_boolean_pids_never_verify_cleanup(self):
        root = Mock()
        root.glob.return_value = []
        for suffix, key in [(".pid", "test_pid"), (".worker-pid", "worker_pid")]:
            records = probe.recorded_pid_exits(root, [Path("missing-synthetic-arm.json")], suffix, key, lambda pid: "")
            self.assertEqual(len(records), 1)
            self.assertFalse(probe.cleanup_verified(records))
            self.assertIn("error", records[0])
        file = Mock()
        file.name = "invalid-synthetic-pid.json"
        file.read_text.return_value = '{"pid":true}'
        identity = Mock(return_value="")
        result = probe.recorded_pid_exit(file, "fixture_child_pid", identity, json_record=True)
        self.assertFalse(result["exited"])
        identity.assert_not_called()

    def test_streamed_readiness_and_pid_markers_are_recorded_by_the_runner(self):
        child = Mock()
        child.stdout.fileno.return_value = 1
        child.args = ["synthetic-fixture"]
        selector = Mock()
        selector.__enter__ = Mock(return_value=selector)
        selector.__exit__ = Mock(return_value=False)
        selector.get_map.side_effect = [True, True, True, False]
        selector.select.return_value = [(SimpleNamespace(fileobj=child.stdout), 1)]
        chunks = [b"# PROBE_COMMAND_REA", b'DY\n# PROBE_FIXTURE_PID {"pid":42}\n# pass 1\n', b""]
        with patch.object(probe.selectors, "DefaultSelector", return_value=selector), \
                patch.object(probe.os, "read", side_effect=chunks), \
                patch.object(Path, "write_text", autospec=True) as write:
            text = probe.capture_case(child, "synthetic-arm")
        self.assertIn("# pass 1", text)
        self.assertEqual([c.args[0].name for c in write.call_args_list],
                         ["synthetic-arm.command-ready", "synthetic-arm.fixture-pid.json"])
        self.assertEqual(write.call_args_list[1].args[1], '{"pid": 42}')
        child.wait.assert_called_once()

    def test_malformed_marker_after_valid_pid_is_rejected(self):
        for invalid in [b"{}", b"[]", b"true", b"not-json", b'{"pid":true}']:
            with self.subTest(marker=invalid):
                child = Mock()
                child.args = ["synthetic-fixture"]
                selector = Mock()
                selector.__enter__ = Mock(return_value=selector)
                selector.__exit__ = Mock(return_value=False)
                selector.get_map.return_value = True
                selector.select.return_value = [(SimpleNamespace(fileobj=child.stdout), 1)]
                text = b'# PROBE_COMMAND_READY\n# PROBE_FIXTURE_PID {"pid":42}\n# PROBE_FIXTURE_PID ' + invalid + b"\n"
                with patch.object(probe.selectors, "DefaultSelector", return_value=selector), \
                        patch.object(probe.os, "read", return_value=text), \
                        patch.object(Path, "write_text"):
                    with self.assertRaises(ValueError):
                        probe.capture_case(child, "synthetic-arm")


if __name__ == "__main__":
    unittest.main()
