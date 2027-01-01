"""Disposable-runner-only evidence; never install or operate a Housesitter job."""
import json
import math
import os
from pathlib import Path
import plistlib
import re
import selectors
import signal
import subprocess
import sys
import tempfile
import time


CASES = [
    ("scheduled backlog 1000", "house-agent", "^larger scheduled backlog 1000 read-only timing stand-in$"),
    ("scheduled backlog 10000", "house-agent", "^larger scheduled backlog 10000 read-only timing stand-in$"),
    ("pending updates 20 / 1 MiB log", "os-update", "^larger pending updates 20 read-only timing stand-in$"),
    ("pending updates 200 / 8 MiB log", "os-update", "^larger pending updates 200 read-only timing stand-in$"),
]


def safe_text(text):
    text = str(text)
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    text = re.sub(r"\x1b\][^\x07]*(?:\x07|\x1b\\)", "", text)
    text = "".join(c for c in text if c in "\n\t" or ord(c) >= 32 and not 127 <= ord(c) <= 159)
    for private in [os.environ.get("PROBE_OUTPUT"), str(Path.cwd()), str(Path.home()),
                    tempfile.gettempdir(), str(Path(tempfile.gettempdir()).resolve())]:
        if private:
            text = text.replace(private, "<temporary>")
    return text[:8000]


def capture_case(child, output, timeout=35):
    deadline = time.monotonic() + timeout
    captured, pending = bytearray(), bytearray()
    ready, pid_seen = False, False

    def observe(line):
        nonlocal ready, pid_seen
        message = line[2:] if line.startswith(b"# ") else line
        if message.startswith(b"PROBE_COMMAND_READY"):
            if ready or message != b"PROBE_COMMAND_READY":
                raise ValueError("The selected fixture reported invalid or duplicate readiness")
            Path(output + ".command-ready").write_text("ready")
            ready = True
        if message.startswith(b"PROBE_FIXTURE_PID"):
            marker, _, payload = message.partition(b" ")
            if marker != b"PROBE_FIXTURE_PID":
                raise ValueError("The selected fixture reported an invalid PID marker")
            record = json.loads(payload)
            pid = record.get("pid") if isinstance(record, dict) else None
            if pid_seen or type(pid) is not int or pid <= 0:
                raise ValueError("The selected fixture did not report one valid child PID")
            Path(output + ".fixture-pid.json").write_text(json.dumps({"pid": pid}))
            pid_seen = True

    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ)
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(child.args, timeout, output=bytes(captured))
            for key, _ in selector.select(timeout=min(remaining, 0.1)):
                chunk = os.read(key.fileobj.fileno(), 65536)
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                captured.extend(chunk)
                if len(captured) > 2 * 1024 * 1024:
                    raise RuntimeError("The selected synthetic case exceeded its 2-MiB output limit")
                pending.extend(chunk)
                while b"\n" in pending:
                    line, _, rest = pending.partition(b"\n")
                    observe(bytes(line).rstrip(b"\r"))
                    pending[:] = rest
        if pending:
            observe(bytes(pending).rstrip(b"\r"))
        child.wait(timeout=max(0.001, deadline - time.monotonic()))
    return bytes(captured).decode("utf-8", errors="replace")


def worker():
    output, name, file, pattern, gate, triggered = sys.argv[2:]
    Path(output + ".worker-pid").write_text(str(os.getpid()))
    signal.alarm(60)
    triggered = Path(triggered).read_text()
    ready = time.monotonic()
    Path(output + ".ready").write_text(str(ready))
    gate_deadline = time.monotonic() + 20
    while not Path(gate).exists() and time.monotonic() < gate_deadline:
        time.sleep(0.01)
    if not Path(gate).exists():
        raise TimeoutError("The shared barrier exceeded its 20-second deadline")
    start = time.monotonic()
    command = [os.environ["PROBE_NODE"], "--test", "--test-timeout=30000",
               "--test-name-pattern=" + pattern, "test/" + file + ".test.mjs"]
    try:
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              env={**os.environ, "PROBE_RECORD_PID": "1",
                                   "PROBE_COMMAND_READY": "1",
                                   "PROBE_COMMAND_GATE": gate + ".command"}) as child:
            Path(output + ".pid").write_text(str(child.pid))
            try:
                text = capture_case(child, output)
                code = child.returncode
            except (subprocess.TimeoutExpired, OSError, ValueError, RuntimeError) as error:
                child.kill()
                tail, _ = child.communicate(timeout=5)
                text = ((getattr(error, "output", None) or b"") + tail).decode("utf-8", errors="replace")
                text += "\n" + safe_text(error)
                code = 124 if isinstance(error, subprocess.TimeoutExpired) else 125
    except subprocess.TimeoutExpired as error:
        captured = error.stdout or ""
        text = captured.decode(errors="replace") if isinstance(captured, bytes) else captured
        text += "\nThe synthetic stand-in exceeded its bounded deadline"
        code = 124
    except (OSError, ValueError, RuntimeError) as error:
        text = safe_text(error)
        code = 125
    end = time.monotonic()
    temporary = Path(output + ".new")
    temporary.write_text(json.dumps({
        "name": name, "seconds": ready - float(triggered) + end - start,
        "startup_seconds": ready - float(triggered), "work_seconds": end - start,
        "work_start": start, "work_end": end, "code": code,
        "pass": re.search(r"^# pass 1$", text, re.M) is not None,
        "totals": re.findall(r"^# (?:tests|pass|fail|skipped) .*", text, re.M),
        "timing": [json.loads(m) for m in re.findall(r"PROBE_TIMING (\{[^\n]+\})", text)],
        "diagnostic": safe_text(text) if code else "",
    }))
    temporary.replace(output)
    if code or not re.search(r"^# pass 1$", text, re.M):
        print(safe_text(text))
        sys.exit(1)


def load(ready):
    end = time.monotonic() + 500
    pending = ready.with_suffix(".pending")
    pending.write_text(json.dumps({"pid": os.getpid()}))
    pending.replace(ready)
    while time.monotonic() < end:
        start = time.monotonic()
        while time.monotonic() - start < 0.08:
            sum(i * i for i in range(10000))
        time.sleep(0.02)


def load_identity(child, ready, identity, script, timeout=10):
    # macOS Python can re-exec into its app bundle before entering this script.
    deadline = time.monotonic() + timeout
    while not ready.exists():
        if child.poll() is not None:
            raise RuntimeError("The owned load worker exited before readiness")
        if time.monotonic() >= deadline:
            raise RuntimeError("The owned load worker did not become ready within its deadline")
        time.sleep(0.05)
    record = json.loads(ready.read_text())
    pid = record.get("pid") if isinstance(record, dict) else None
    if type(pid) is not int or pid != child.pid or child.poll() is not None:
        raise RuntimeError("Load readiness did not identify the running owned child")
    current = identity(child.pid)
    if not current or script + " load " not in current:
        raise RuntimeError("Could not confirm the ready owned load process")
    return current


def command_span(arm):
    timing = arm["timing"]
    if len(timing) != 1:
        raise ValueError("The selected case must report exactly one command interval")
    timing = timing[0]
    start, end, seconds = [timing[k] for k in ["command_start", "command_end", "command_seconds"]]
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in [start, end, seconds]):
        raise ValueError("The command interval must contain finite numeric timestamps")
    if seconds <= 0 or end <= start or not math.isclose(end - start, seconds, abs_tol=1e-6):
        raise ValueError("The command-only duration does not match its interval")
    return start, end, seconds


def command_pair(pair):
    a, b = [command_span(pair["arms"][str(arm)]) for arm in [False, True]]
    if min(a[1], b[1]) <= max(a[0], b[0]):
        raise ValueError("The matched commands did not overlap; the pair is not comparable")
    return a[2], b[2], a[2] / b[2], a[2] - b[2]


def cleanup_verified(cleanup):
    return bool(cleanup) and all(r.get("absent", r.get("exited", False)) for r in cleanup)


def material_slowdown(pairs, gap, cleanup):
    if len(pairs) != 4 or gap or not cleanup_verified(cleanup):
        return None
    return all(command_pair(p)[2] >= 1.5 and command_pair(p)[3] >= 1 for p in pairs)


def pid_exit(pid, key, identity, wait=0):
    try:
        if type(pid) is not int or pid <= 0:
            raise ValueError("No valid owned PID was recorded")
        limit = time.monotonic() + wait
        current = identity(pid)
        while current and time.monotonic() < limit:
            time.sleep(0.1)
            current = identity(pid)
        return {key: pid, "exited": not current}
    except (OSError, RuntimeError, subprocess.TimeoutExpired, ValueError) as error:
        return {key: pid, "exited": False, "error": safe_text(error)}


def recorded_pid_exit(file, key, identity, wait=0, json_record=False):
    try:
        pid = json.loads(file.read_text()).get("pid") if json_record else int(file.read_text())
        return pid_exit(pid, key, identity, wait)
    except (OSError, ValueError, AttributeError) as error:
        return {"pid_file": file.name, "exited": False, "error": safe_text(error)}


def recorded_pid_exits(root, launched, suffix, key, identity, wait=0):
    files = set(root.glob("*" + suffix)) | {Path(str(f) + suffix) for f in launched}
    return [recorded_pid_exit(f, key, identity, wait) for f in sorted(files)]


def main():
    if (os.environ.get("GITHUB_ACTIONS") != "true" or sys.platform != "darwin"
            or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("This probe runs only on a disposable GitHub-hosted macOS runner")
    root = Path(os.environ["PROBE_OUTPUT"])
    root.mkdir()
    script = str(Path(__file__).resolve())
    repo = str(Path.cwd())
    node = subprocess.check_output(["which", "node"], text=True).strip()
    domain = "gui/" + str(os.getuid())
    owned = []
    loaders = []
    loader_identities = {}
    rows = []
    gap = None
    cleanup = []
    fixture_children = []
    launched_results = []
    deadline = time.monotonic() + 480
    def timed_out(_signum, _frame):
        raise TimeoutError("The hard 480-second measurement deadline expired")
    signal.signal(signal.SIGALRM, timed_out)
    signal.setitimer(signal.ITIMER_REAL, 480)

    def lc(*args):
        return subprocess.run(["/bin/launchctl", *args], capture_output=True, text=True, timeout=5)

    def diagnostic(result):
        # Retain the runner error without its temporary or home paths.
        text = (result.stderr or result.stdout).strip()[:1500]
        for private in [repo, str(root), str(Path.home())]:
            text = text.replace(private, "<temporary>")
        return "exit %d: %s" % (result.returncode, text)

    def identity(pid):
        result = subprocess.run(["/bin/ps", "-p", str(pid), "-o", "pid=,lstart=,command="],
                                capture_output=True, text=True, timeout=5)
        if result.returncode not in [0, 1]:
            raise RuntimeError("Could not verify an owned process identity")
        return result.stdout.strip()

    def start(label, interactive, program, run_at_load=True):
        file = root / (label + ".plist")
        plist = {
            "Label": label, "ProgramArguments": program, "RunAtLoad": run_at_load,
            "WorkingDirectory": repo, "StandardOutPath": str(root / (label + ".log")),
            "StandardErrorPath": str(root / (label + ".log")),
            "EnvironmentVariables": {"PATH": os.environ["PATH"], "PROBE_NODE": node, "PROBE_OUTPUT": str(root)},
        }
        if interactive:
            plist["ProcessType"] = "Interactive"
        file.write_bytes(plistlib.dumps(plist))
        owned.append(label)
        result = lc("bootstrap", domain, str(file))
        if result.returncode:
            raise RuntimeError("launchctl bootstrap %s: %s" % (label, diagnostic(result)))

    def spawn_type(label):
        result = lc("print", domain + "/" + label)
        match = re.search(r"^\s*spawn type = (.+)$", result.stdout, re.M)
        if result.returncode or not match:
            raise RuntimeError("launchctl print %s did not report the effective spawn type: %s" % (label, diagnostic(result)))
        return match[1]

    def stop(label):
        result = lc("bootout", domain + "/" + label)
        absent = lc("print", domain + "/" + label)
        cleanup.append({"label": label, "bootout": result.returncode, "absent": absent.returncode == 113})
        if absent.returncode != 113:
            raise RuntimeError("temporary launchd job removal was not verified")
        owned.remove(label)

    def measured_load():
        if any(child.poll() is not None for child in loaders):
            raise RuntimeError("A bounded load worker ended before its matched pair")
        top = subprocess.check_output(
            ["/usr/bin/top", "-l", "1", "-n", "0"], text=True, timeout=5
        )
        cpu = re.search(r"^CPU usage:\s*(.+)$", top, re.M)
        if not cpu:
            raise RuntimeError("top did not report CPU usage; busy load is unverified")
        return {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "load": os.getloadavg(),
            "cpu": cpu[1],
        }

    try:
        (root / "runner.json").write_text(json.dumps({
            "cpu_count": os.cpu_count(), "architecture": os.uname().machine,
            "runner_environment": os.environ.get("RUNNER_ENVIRONMENT"),
            "image": os.environ.get("ImageOS"), "image_version": os.environ.get("ImageVersion"),
            "macos": subprocess.check_output(["/usr/bin/sw_vers"], text=True, timeout=5),
            "node": subprocess.check_output([node, "--version"], text=True, timeout=5).strip(),
            "python": sys.version, "commit": os.environ.get("GITHUB_SHA"),
            "memory_bytes": subprocess.check_output(["/usr/sbin/sysctl", "-n", "hw.memsize"], text=True, timeout=5).strip(),
            "domain": "gui/<synthetic-runner-uid>",
            "measurement": "larger synthetic backlog and pending-update fixtures only; no scaling attribution against earlier runners",
        }))
        inspected = lc("print", domain)
        if inspected.returncode:
            raise RuntimeError("The standard hosted runner has no usable GUI launchd domain: " + diagnostic(inspected))
        types = {}
        for interactive in [False, True]:
            label = "bot.ouro.probe2075.preflight." + str(int(interactive))
            start(label, interactive, ["/bin/sleep", "1"])
            types[str(interactive)] = spawn_type(label)
            stop(label)
        (root / "capability.json").write_text(json.dumps(types))
        if types["True"] != "interactive (4)" or types["False"] == types["True"]:
            raise RuntimeError("launchd did not distinguish omitted ProcessType from Interactive")
        # Both arms of every pair see the same two 80%-duty, self-expiring workers.
        for index in range(min(2, os.cpu_count() or 1)):
            ready = root / ("load-%d.ready" % index)
            child = subprocess.Popen([sys.executable, script, "load", str(ready)])
            loaders.append(child)
            loader_identities[child.pid] = load_identity(child, ready, identity, script)
        (root / "processes.json").write_text(json.dumps([
            {"pid": c.pid, "identity": safe_text(loader_identities[c.pid]),
             "ready": True, "deadline_seconds": 500} for c in loaders
        ], indent=2))
        time.sleep(5)
        for index, (name, file, pattern) in enumerate(CASES):
            for round_number in range(4):
                if time.monotonic() + 65 > deadline:
                    raise RuntimeError("The bounded probe deadline left some pairs unmeasured")
                before = measured_load()
                pair = {"job": name, "round": round_number + 1, "before": before, "arms": {}}
                labels = []
                order = [False, True] if round_number % 2 == 0 else [True, False]
                pair["order"] = order
                gate = root / ("gate-%d-%d" % (index, round_number))
                for interactive in order:
                    label = "bot.ouro.probe2075.j%d.r%d.c%d" % (index, round_number, interactive)
                    result_file = root / (label + ".json")
                    # Bootstrap both idle jobs before either launch request.
                    start(label, interactive, [sys.executable, script, "worker", str(result_file), name, file, pattern, str(gate), str(root / (label + ".trigger"))], False)
                    actual = spawn_type(label)
                    if actual != types[str(interactive)]:
                        raise RuntimeError(name + ": effective class differs from preflight (" + actual + ")")
                    at = None
                    labels.append((label, interactive, result_file, at))
                launched = []
                for label, interactive, result_file, _ in labels:
                    at = time.monotonic()
                    # A timestamp file is prepared before kickstart, then read by the worker.
                    (root / (label + ".trigger")).write_text(str(at))
                    request = lc("kickstart", domain + "/" + label)
                    if request.returncode:
                        raise RuntimeError("launchctl kickstart %s: %s" % (label, diagnostic(request)))
                    launched.append((label, interactive, result_file, at))
                    launched_results.append(result_file)
                    if file == "house-agent":
                        fixture_children.append(Path(str(result_file) + ".fixture-pid.json"))
                labels = launched
                ready_limit = time.monotonic() + 10
                while not all(Path(str(f) + ".ready").exists() for _, _, f, _ in labels) and time.monotonic() < ready_limit:
                    time.sleep(0.05)
                if not all(Path(str(f) + ".ready").exists() for _, _, f, _ in labels):
                    raise RuntimeError(name + ": both launchd workers did not reach the shared start barrier")
                gate.write_text("go")
                command_ready_limit = time.monotonic() + 25
                while not all(Path(str(f) + ".command-ready").exists() for _, _, f, _ in labels) and time.monotonic() < command_ready_limit:
                    time.sleep(0.05)
                if not all(Path(str(f) + ".command-ready").exists() for _, _, f, _ in labels):
                    raise RuntimeError(name + ": both fixtures did not reach the command barrier")
                Path(str(gate) + ".command").write_text("go")
                limit = time.monotonic() + 40
                while not all(f.exists() for _, _, f, _ in labels) and time.monotonic() < limit:
                    time.sleep(0.1)
                for label, interactive, result_file, at in labels:
                    if not result_file.exists():
                        raise RuntimeError(name + ": a stand-in did not complete within 40 seconds")
                    result = json.loads(result_file.read_text())
                    result["spawn_type"] = spawn_type(label)
                    if result["spawn_type"] != types[str(interactive)]:
                        raise RuntimeError(name + ": effective class changed during measurement")
                    if result["code"] != 0 or not result["pass"] or len(result["timing"]) != 1:
                        raise RuntimeError(name + ": the selected synthetic case did not pass")
                    pair["arms"][str(interactive)] = result
                    stop(label)
                a, b = pair["arms"].values()
                if min(a["work_end"], b["work_end"]) <= max(a["work_start"], b["work_start"]):
                    raise RuntimeError(name + ": matched stand-ins did not overlap; pair is not comparable")
                command_pair(pair)
                pair["after"] = measured_load()
                rows.append(pair)
                (root / "pairs.json").write_text(json.dumps(rows, indent=2))
    except (RuntimeError, subprocess.TimeoutExpired, TimeoutError, OSError, ValueError, subprocess.CalledProcessError) as error:
        gap = safe_text(error)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        for label in list(owned):
            try:
                stop(label)
            except (RuntimeError, subprocess.TimeoutExpired, OSError) as error:
                cleanup.append({"label": label, "error": safe_text(error)})
        for child in loaders:
            try:
                if child.poll() is None:
                    if identity(child.pid) != loader_identities.get(child.pid):
                        raise RuntimeError("Load identity changed; refusing to signal it")
                    child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    if child.poll() is None:
                        if identity(child.pid) != loader_identities.get(child.pid):
                            raise RuntimeError("Load identity changed; refusing to kill it")
                        child.kill()
                    child.wait(timeout=5)
                cleanup.append({"load_pid": child.pid, "exited": child.poll() is not None})
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
                cleanup.append({"load_pid": child.pid, "exited": False, "error": safe_text(error)})
        cleanup.extend(recorded_pid_exits(root, launched_results, ".pid", "test_pid", identity))
        cleanup.extend(recorded_pid_exits(root, launched_results, ".worker-pid", "worker_pid", identity, wait=5))
        for file in fixture_children:
            if not file.exists():
                cleanup.append({"fixture_child": file.name, "exited": False,
                                "error": "No fixture-child exit record; cleanup is unverified"})
                continue
            cleanup.append(recorded_pid_exit(file, "fixture_child_pid", identity, json_record=True))
        (root / "cleanup.json").write_text(json.dumps(cleanup, indent=2))
        lines = [
            "# Larger-state launchd probe",
            "Read-only synthetic test stand-ins, not real installed observations. "
            "Command-only intervals exclude construction, assertions and both barriers. Outer durations include launch-to-worker "
            "latency, the test harness, fixture and command-barrier waiting; the initial worker barrier is excluded. No production classifications changed.",
            "Two bounded 80%-duty CPU workers; four concurrent matched pairs per job, alternating launch order.",
            "Measurement has a hard 480-second deadline; load readiness has a 10-second deadline and load self-expires at 500 seconds; each worker has a 60-second alarm, "
            "20-second worker and command barrier limits and a 35-second test deadline. The workflow has a twelve-minute hard deadline.",
            "Material slowdown requires all four command-only pairs >=1.5x and >=1 second saved. "
            "Any deadline, incomplete pair or unverified cleanup is inconclusive. Earlier small fixtures are not rerun, so scaling cannot be attributed.",
            "| Job | Round | Omitted command, s | Interactive command, s | Ratio | Saved, s | Outer omitted / Interactive, s |",
            "| --- | --- | --- | --- | --- | --- | --- |",
        ]
        verdicts = []
        for name, _, _ in CASES:
            pairs = [r for r in rows if r["job"] == name]
            for pair in pairs:
                a, b, ratio, saved = command_pair(pair)
                outer = [pair["arms"][str(arm)]["seconds"] for arm in [False, True]]
                lines.append("| %s | %d | %.6f | %.6f | %.3f | %.6f | %.3f / %.3f |" %
                             (name, pair["round"], a, b, ratio, saved, *outer))
            material = material_slowdown(pairs, gap, cleanup)
            verdicts.append("%s: %s." % (name, "inconclusive" if material is None else
                                     "meets the material-slowdown criterion" if material else
                                     "does not meet the material-slowdown criterion"))
        lines.extend(["", *verdicts, ""])
        lines.append("Capability/measurement gap: " + (gap or "none"))
        lines.append("Cleanup: " + ("verified" if cleanup_verified(cleanup) else "unverified"))
        (root / "summary.md").write_text("\n".join(lines) + "\n")
        print("\n".join(lines))
        if gap or len(rows) != len(CASES) * 4 or not cleanup_verified(cleanup):
            sys.exit(1)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "worker":
        worker()
    elif len(sys.argv) > 1 and sys.argv[1] == "load":
        load(Path(sys.argv[2]))
    else:
        main()
