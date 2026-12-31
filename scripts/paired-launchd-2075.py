"""Disposable-runner-only evidence; never install or operate a Housesitter job."""
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import subprocess
import sys
import time


CASES = [
    ("check-in", "house-agent", "^scheduled check-in read-only timing stand-in$"),
    ("heartbeat", "heartbeat", "^a healthy app: both probes answer and nothing happens$"),
    ("macOS updates", "os-update", "^outside every trigger, or with a person at the Mac overnight, nothing is touched$"),
    ("steer", "steer", "^a healthy pass changes nothing and says nothing$"),
    ("fleet run", "fleet-run", "^a request older than a day is not run, and is answered as expired; a future one waits$"),
    ("hold", "hold", "^a dry run changes nothing and says what it would do$"),
    ("calendar jobs", "calendar-jobs", "^dry run is read-only and reports actionable would-kick without reserving it$"),
]


def safe_text(text):
    text = str(text)
    for private in [os.environ.get("PROBE_OUTPUT"), str(Path.cwd()), str(Path.home())]:
        if private:
            text = text.replace(private, "<temporary>")
    return text[:8000]


def worker():
    output, name, file, pattern, gate, triggered = sys.argv[2:]
    triggered = Path(triggered).read_text()
    ready = time.monotonic()
    Path(output + ".ready").write_text(str(ready))
    while not Path(gate).exists():
        time.sleep(0.01)
    start = time.monotonic()
    command = [os.environ["PROBE_NODE"], "--test", "--test-timeout=10000",
               "--test-name-pattern=" + pattern, "test/" + file + ".test.mjs"]
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=15)
        text = result.stdout
        code = result.returncode
    except subprocess.TimeoutExpired as error:
        captured = error.stdout or ""
        text = captured.decode(errors="replace") if isinstance(captured, bytes) else captured
        text += "\nThe synthetic stand-in exceeded its 15-second deadline"
        code = 124
    except OSError as error:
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
        "diagnostic": safe_text(text) if code else "",
    }))
    temporary.replace(output)
    if code or not re.search(r"^# pass 1$", text, re.M):
        print(safe_text(text))
        sys.exit(1)


def load():
    end = time.monotonic() + 160
    while time.monotonic() < end:
        start = time.monotonic()
        while time.monotonic() - start < 0.08:
            sum(i * i for i in range(10000))
        time.sleep(0.02)


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true" or sys.platform != "darwin":
        raise RuntimeError("This probe runs only on a disposable GitHub-hosted macOS runner")
    root = Path(os.environ["PROBE_OUTPUT"])
    root.mkdir()
    script = str(Path(__file__).resolve())
    repo = str(Path.cwd())
    node = subprocess.check_output(["which", "node"], text=True).strip()
    domain = "gui/" + str(os.getuid())
    owned = []
    loaders = []
    rows = []
    gap = None
    cleanup = []
    deadline = time.monotonic() + 140
    def timed_out(_signum, _frame):
        raise TimeoutError("The hard 140-second measurement deadline expired")
    signal.signal(signal.SIGALRM, timed_out)
    signal.setitimer(signal.ITIMER_REAL, 140)

    def lc(*args):
        return subprocess.run(["/bin/launchctl", *args], capture_output=True, text=True, timeout=5)

    def diagnostic(result):
        # Retain the runner error without its temporary or home paths.
        text = (result.stderr or result.stdout).strip()[:1500]
        for private in [repo, str(root), str(Path.home())]:
            text = text.replace(private, "<temporary>")
        return "exit %d: %s" % (result.returncode, text)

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
            "measurement": "scheduled check-in; other six unchanged synthetic stand-ins",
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
        for _ in range(min(2, os.cpu_count() or 1)):
            loaders.append(subprocess.Popen([sys.executable, script, "load"]))
        time.sleep(5)
        for index, (name, file, pattern) in enumerate(CASES):
            for round_number in range(4):
                if time.monotonic() + 40 > deadline:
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
                labels = launched
                ready_limit = time.monotonic() + 10
                while not all(Path(str(f) + ".ready").exists() for _, _, f, _ in labels) and time.monotonic() < ready_limit:
                    time.sleep(0.05)
                if not all(Path(str(f) + ".ready").exists() for _, _, f, _ in labels):
                    raise RuntimeError(name + ": both launchd workers did not reach the shared start barrier")
                gate.write_text("go")
                limit = time.monotonic() + 17
                while not all(f.exists() for _, _, f, _ in labels) and time.monotonic() < limit:
                    time.sleep(0.1)
                for label, interactive, result_file, at in labels:
                    if not result_file.exists():
                        raise RuntimeError(name + ": a stand-in did not complete within 17 seconds")
                    result = json.loads(result_file.read_text())
                    result["spawn_type"] = spawn_type(label)
                    if result["spawn_type"] != types[str(interactive)]:
                        raise RuntimeError(name + ": effective class changed during measurement")
                    if result["code"] != 0 or not result["pass"]:
                        raise RuntimeError(name + ": the selected synthetic case did not pass")
                    pair["arms"][str(interactive)] = result
                    stop(label)
                a, b = pair["arms"].values()
                if min(a["work_end"], b["work_end"]) <= max(a["work_start"], b["work_start"]):
                    raise RuntimeError(name + ": matched stand-ins did not overlap; pair is not comparable")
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
                    child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=5)
                cleanup.append({"load_pid": child.pid, "exited": child.poll() is not None})
            except (OSError, subprocess.TimeoutExpired) as error:
                cleanup.append({"load_pid": child.pid, "exited": False, "error": safe_text(error)})
        (root / "cleanup.json").write_text(json.dumps(cleanup, indent=2))
        lines = [
            "# Seven-job launchd probe",
            "Read-only synthetic test stand-ins, not real installed observations. "
            "Durations include launch-to-worker latency plus the test harness and fixture; barrier waiting is excluded. No production classifications changed.",
            "Two bounded 80%-duty CPU workers; four concurrent matched pairs per job, alternating launch order.",
            "Measurement has a hard 140-second deadline; load self-expires at 160 seconds. "
            "At most two owned jobs and two load processes receive bounded cleanup; the workflow has an eight-minute hard deadline.",
            "A slowdown requires all four pairs >=1.5x and >=1 second saved; noisy or incomplete results prove none.",
            "| Job | Omitted ProcessType, s | Interactive, s |",
            "| --- | --- | --- |",
        ]
        for name, _, _ in CASES:
            pairs = [r for r in rows if r["job"] == name]
            arms = [", ".join("%.3f" % r["arms"][str(arm)]["seconds"] for r in pairs) or "unmeasured" for arm in [False, True]]
            lines.append("| %s | %s | %s |" % (name, *arms))
        lines.append("Capability/measurement gap: " + (gap or "none"))
        lines.append("Cleanup: " + ("verified" if all(r.get("absent", r.get("exited", False)) for r in cleanup) else "unverified"))
        (root / "summary.md").write_text("\n".join(lines) + "\n")
        print("\n".join(lines))


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "worker":
        worker()
    elif len(sys.argv) > 1 and sys.argv[1] == "load":
        load()
    else:
        main()
