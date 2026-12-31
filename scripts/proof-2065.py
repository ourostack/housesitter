"""Verification-only probe: real updater, disposable copies of the test's sitter."""

import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest


REPO = Path(__file__).resolve().parents[1]
FIX = "e545073ca020839c5e6217653c1c4117e1366432"
ROOT = Path(os.environ["RUNNER_TEMP"]) / "proof-2065-attempt-4"
ROOT.mkdir()


def source(ref, name):
    return subprocess.check_output(["git", "show", f"{ref}:{name}"], cwd=REPO, text=True)


def case(name, ref, ignore_requests=False):
    home = ROOT / name
    home.mkdir()
    print(f"Created disposable fixture: {home}", flush=True)
    old = 'VERSION = "0.3.33"\n# old\n'
    files = {
        "sitter.py": 'VERSION = "0.3.33"\n# fixed: sitter_sha256\n',
        "page.py": "# page\n",
        "page/app.js": "new",
    }
    for filename, text in {
        "sitter.py": old,
        "page.py": "# page\n",
        "page/app.js": "old",
        "config.json": json.dumps({"name": "studio", "interval_sec": 1}),
        "status.json": json.dumps({"at": int(time.time() * 1000), "sitter": "0.3.33"}),
    }.items():
        target = home / filename
        target.parent.mkdir(exist_ok=True)
        target.write_text(text)

    test = source(ref, "test/kvm-update.test.mjs")
    fixture = test.split("write('looks.py', `", 1)[1].split("`);", 1)[0]
    # Start only once the updater has sampled its baseline, so the pause is observed,
    # not merely hoped for. The production guard and its lock are unchanged.
    fixture = fixture.replace(
        "while True:",
        'while not os.path.exists(home + "/begin"): time.sleep(0.01)\nwhile True:',
        1,
    )
    before = '        if looks == "taking requests":  # each one starts right after a look, and leaves only its id\n'
    assert fixture.count(before) == 1
    fixture = fixture.replace(
        before,
        '        print("status written; deliberate pause begins", flush=True)\n'
        '        time.sleep(0.5)\n'
        '        print("deliberate pause ends; request write follows", flush=True)\n' + before,
    )
    (home / "looks.py").write_text(fixture)
    updater = source(ref, "device/kvm-update.py")
    if ignore_requests:
        first = "fresh = taken == seen"
        second = "fresh = fresh and looks(home)[1] == seen"
        assert updater.count(first) == updater.count(second) == 1
        updater = updater.replace(first, "fresh = True").replace(second, "fresh = True")
    (home / "updater.py").write_text(updater)
    module = {"__name__": "disposable_updater"}
    exec(compile(updater, str(home / "updater.py"), "exec"), module)
    original_looks = module["looks"]
    observations = []

    def sampled(folder):
        result = original_looks(folder)
        observations.append({"seen_ids": result[1]})
        if not (home / "begin").exists():
            (home / "begin").touch()
        return result

    module["looks"] = sampled
    want = {
        "release": "0.6.230",
        "sitter": "0.3.33",
        "files": {f: hashlib.sha256(s.encode()).hexdigest() for f, s in files.items()},
        "adopt": {},
    }
    contents = {f: base64.b64encode(s.encode()).decode() for f, s in files.items()}
    started = time.monotonic()
    with (home / "stand-in.log").open("w") as log:
        sitter = subprocess.Popen(
            [sys.executable, "-IB", str(home / "looks.py"), str(home), "taking requests"],
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        print(f"Owned stand-in PID {sitter.pid}; deadline 15 seconds", flush=True)
        try:
            result = module["apply"](
                home, want, contents, f"printf x >> '{home}/restarts'", True, home / "proc", 1
            )
        finally:
            if sitter.poll() is None:
                cmdline = Path(f"/proc/{sitter.pid}/cmdline").read_bytes()
                assert str(home / "looks.py").encode() in cmdline
                sitter.terminate()
            sitter.wait(timeout=5)
            print(f"Owned stand-in PID {sitter.pid} exited; no process left running", flush=True)
    elapsed = time.monotonic() - started
    assert elapsed < 15, elapsed
    trace = (home / "stand-in.log").read_text()
    assert "status written; deliberate pause begins" in trace, trace
    restarts = len((home / "restarts").read_bytes()) if (home / "restarts").exists() else 0
    actual = [bool(result.get("waiting")), restarts]
    assertion_error = None
    try:
        unittest.TestCase().assertEqual(actual, [True, 0])
    except AssertionError as error:
        assertion_error = str(error)
    output = {
        "case": name,
        "revision": ref,
        "ignores_newly_seen_requests": ignore_requests,
        "expected_safe_result": [True, 0],
        "actual": actual,
        "safety_assertion_passes": actual == [True, 0],
        "safety_assertion_error": assertion_error,
        "result": result,
        "observations": observations,
        "stand_in_trace": trace.splitlines(),
        "elapsed_seconds": round(elapsed, 3),
    }
    (home / "result.json").write_text(json.dumps(output, indent=2) + "\n")
    print(json.dumps(output, sort_keys=True), flush=True)
    if name == "merged-fix":
        assert actual == [True, 0], output
        assert result["waiting"] == "the sitter is busy with a request", output
        assert (home / "sitter.py").read_text() == old
        assert observations[-1]["seen_ids"] == [1], output
    else:
        # Both controls must reproduce the original safety assertion's exact failure,
        # not fail for imports, timeouts, lack of looks or unrelated update errors.
        assert actual == [False, 1], output
        assert assertion_error and "[False, 1] != [True, 0]" in assertion_error, output
        assert result.get("updated") is True, output
        assert result.get("restarted") is True, output
        assert not result.get("problem"), output
    return output


outputs = [
    case("without-merged-fix", FIX + "^"),
    case("merged-fix", FIX),
    case("negative-control-ignores-requests", FIX, ignore_requests=True),
]
summary = {"cases": outputs, "proof_passes": True}
(ROOT / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
print("PROOF PASS: old [false,1]; merged [true,0]; request-blind control [false,1]", flush=True)
