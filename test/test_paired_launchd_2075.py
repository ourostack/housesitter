import importlib.util
from pathlib import Path
import tempfile
import subprocess
import unittest
from unittest.mock import Mock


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


if __name__ == "__main__":
    unittest.main()
