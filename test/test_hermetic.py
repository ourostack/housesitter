"""The Python tests are hermetic (test/hermetic.py): a fresh sandboxed HOME, no inherited HOUSESITTER_* settings, and a
write under the real home is refused and recorded even when the caller swallows the error."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import os
import tempfile
import unittest

import hermetic


class Hermetic(unittest.TestCase):
    def test_home_temp_and_xdg_sit_in_the_sandbox(self):
        for p in (os.path.expanduser("~"), tempfile.gettempdir(), os.environ["XDG_CONFIG_HOME"], os.environ["XDG_CACHE_HOME"]):
            self.assertTrue(p.startswith(hermetic.SANDBOX + os.sep), p)
        self.assertEqual([k for k in os.environ if k.startswith(("HOUSESITTER_", "SHEPHERD_", "DESK_", "GIT_"))], [])

    def test_a_write_under_the_real_home_is_refused_and_recorded(self):
        real = os.path.join(hermetic.REAL_HOMES[0], "Library", "Caches", "shepherd")
        f = os.path.join(real, "hermetic-guard.json")
        before = len(hermetic.REAL_WRITES)
        with self.assertRaises(PermissionError):
            os.mkdir(real)  # not makedirs(exist_ok=True): that swallows the refusal where the folder already exists
        with self.assertRaises(PermissionError):
            open(f, "w")
        try:
            with open(f, "a") as fh:
                fh.write("{}")
        except OSError:
            pass  # swallowed, as a courtesy write would
        self.assertFalse(os.path.exists(f))
        self.assertEqual(len(hermetic.REAL_WRITES), before + 3)
        del hermetic.REAL_WRITES[before:]


if __name__ == "__main__":
    unittest.main()
