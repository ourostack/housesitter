"""Read Housesitter's native recordings without collapsing repeated XCTest methods.

Use: python scripts/native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]
The JSON is input to native-plan.mjs verify. Export xcresult attachments first.
Keep the complete SDK artifact root, including simulator-owned.json and shots/native-metadata.
One SDK recording emits a raw attempt; multiple separately rooted SDK executions emit
{job, attempts, ownedLedgers}. Preserve that envelope rather than wrapping it as one attempt.
The caller supplies actual REST run/job, whole-job seconds and producer evidence.
No simulator, service, or xcresulttool is started here.
Feel requires the fixture's paired raw lifecycle log and SDK index provenance.
The midnight recorder must retain a raw "Native movie: " JSON line with context,
udid, status="recorded", name, sha256, scenario={fixture, hour}, started_at and completed_at.
"""
import json
import hashlib
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import subprocess
import sys
import tempfile
import zlib
from collections import Counter
from datetime import datetime
from pathlib import PurePosixPath


CONTEXT = "HOUSESITTER_NATIVE_CONTEXT "
OWNER_CONTEXT = ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_JOB", "GITHUB_SHA")
START = re.compile(r"^Test Case '-\[(\S+) (test\S+)\]' started\.$")
END = re.compile(r"^Test Case '-\[(\S+) (test\S+)\]' (passed|failed|skipped) \(([0-9.]+) seconds\)\.$")

def read_json(data):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"Duplicate JSON key: {key}")
            result[key] = value
        return result

    def invalid_constant(value):
        raise ValueError(f"Invalid JSON constant: {value}")

    return json.loads(data, object_pairs_hook=unique_object, parse_constant=invalid_constant)


def owned_uid(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}", value):
        raise ValueError("Owned shutdown requires a canonical actual simulator UUID")
    return value.lower()


def validate_owned_ledger(ledger, expected=None, bind_environment=True):
    if not isinstance(ledger, dict) or not isinstance(ledger.get("context"), dict):
        raise ValueError("Owned shutdown has no actual SDK ownership context")
    ctx = ledger["context"]
    if any(not isinstance(ctx.get(key), str) or not ctx[key].strip() for key in OWNER_CONTEXT):
        raise ValueError("Owned shutdown has incomplete SDK ownership context")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", ctx["GITHUB_REPOSITORY"]) or any(
            not re.fullmatch(r"[1-9][0-9]*", ctx[key]) for key in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT")) or not re.fullmatch(
            r"[0-9a-f]{40}", ctx["GITHUB_SHA"]) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", ctx["GITHUB_JOB"]):
        raise ValueError("Owned shutdown has malformed SDK source/run context")
    for key in OWNER_CONTEXT:
        if expected is not None and key in expected and ctx[key] != expected[key]:
            raise ValueError(f"Owned shutdown has foreign {key} context")
        if bind_environment and key != "GITHUB_JOB" and os.environ.get(key) and ctx[key] != os.environ[key]:
            raise ValueError(f"Owned shutdown disagrees with collector {key}")
    name = ledger.get("name")
    if not isinstance(name, str) or not name.strip() or name in (".", "..") or re.search(r"[\\/:\x00-\x1f]", name):
        raise ValueError("Owned shutdown has no safe actual SDK recording name")
    if not isinstance(ledger.get("errors"), list) or ledger["errors"]:
        raise ValueError("Owned shutdown has lifecycle errors or missing error history")
    if not isinstance(ledger.get("created"), list) or not ledger["created"] or not isinstance(ledger.get("shutdown"), list):
        raise ValueError("Owned shutdown has no complete actual creation/shutdown history")
    created = {}
    for item in ledger["created"]:
        if not isinstance(item, dict) or any(not isinstance(item.get(key), str) or not item[key].strip() for key in ("device", "runtime")):
            raise ValueError("Owned shutdown has incomplete actual device/runtime creation")
        uid = owned_uid(item.get("udid"))
        if uid in created:
            raise ValueError("Owned shutdown has duplicate actual creations")
        created[uid] = item
    observed = set()
    for item in ledger["shutdown"]:
        if not isinstance(item, dict):
            raise ValueError("Owned shutdown has malformed observations")
        uid = owned_uid(item.get("udid"))
        if uid not in created:
            raise ValueError("Owned shutdown observes a foreign simulator")
        for key in ("before", "after"):
            snapshot = item.get(key)
            if not isinstance(snapshot, dict) or owned_uid(snapshot.get("udid")) != uid:
                raise ValueError("Owned shutdown observation has missing/foreign snapshot identity")
            if snapshot.get("state") not in ("Creating", "Shutdown", "Booting", "Booted", "Shutting Down", "Erasing", "Deleting"):
                raise ValueError("Owned shutdown has an incomplete/unknown simulator state")
            for field, creation in (("deviceTypeIdentifier", "device"), ("runtimeIdentifier", "runtime")):
                if field in snapshot and snapshot[field] != created[uid][creation]:
                    raise ValueError("Owned shutdown snapshot disagrees with actual creation metadata")
        if item["after"]["state"] != "Shutdown":
            raise ValueError("Owned shutdown observation did not observe Shutdown")
        observed.add(uid)
    if observed != set(created):
        raise ValueError("Owned shutdown is missing observations for actual creations")
    return created


def read_owned_ledgers(roots):
    result, physical = [], set()
    for index, root in enumerate(roots):
        files = set(root.rglob("*.owned.json")) | set(root.rglob("simulator-owned.json"))
        for file in sorted(files):
            data = file.read_bytes()
            item = {"path": str(file.relative_to(root)), "root": index, "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(), "ledger": None, "diagnostics": []}
            try:
                item["textContent"] = data.decode("utf-8")
                item["ledger"] = read_json(item["textContent"])
                validate_owned_ledger(item["ledger"])
                if not owned_filename(item["path"], item["ledger"]):
                    raise ValueError("Owned shutdown filename disagrees with actual SDK recording name")
                if file.resolve() in physical:
                    raise ValueError("Duplicate physical SDK ownership ledger across roots")
            except (ValueError, UnicodeDecodeError) as error:
                item["diagnostics"].append(str(error))
                if "textContent" not in item:
                    item["rawHex"] = data.hex()
            physical.add(file.resolve())
            result.append(item)
    return result


def owned_filename(path, ledger):
    parts = re.split(r"[\\/]", path)
    return parts[-1] == ledger["name"] + ".owned.json" or (
        parts[-1] == "simulator-owned.json" and ledger["context"]["GITHUB_JOB"] in ("duo-tour", "phone", "phone-again"))


def sdk_attempt_uids(attempt):
    cases = attempt.get("cases")
    metadata = attempt.get("sdkMetadata")
    if not isinstance(cases, list) or not isinstance(metadata, list) or not metadata:
        raise ValueError("Owned shutdown needs actual retained SDK test/device metadata")
    if any(not isinstance(case, dict) or not isinstance(case.get("method"), str) for case in cases):
        raise ValueError("Owned shutdown has malformed raw native cases")
    expected = {case["method"]: case for case in cases}
    seen, devices, trees, physical, documents, indexes, raw_cases = set(), set(), [], set(), {}, [], []
    for item in metadata:
        document = item.get("jsonContent") if isinstance(item, dict) else None
        if not isinstance(document, dict) or not isinstance(item.get("textContent"), str) or not isinstance(item.get("path"), str):
            raise ValueError("Owned shutdown has malformed raw SDK metadata")
        raw = item["textContent"].encode("utf-8")
        if read_json(item["textContent"]) != document or item.get("bytes") != len(raw) or item.get("sha256") != hashlib.sha256(raw).hexdigest():
            raise ValueError(f"Owned shutdown raw SDK metadata content/digest disagree: {item['path']}")
        parts = re.split(r"[\\/]", item["path"])
        if type(item.get("root")) is not int or item["root"] < 0 or any(not part or part in (".", "..") or ":" in part for part in parts):
            raise ValueError("Owned shutdown has no relative raw SDK metadata identity")
        identity = (item["root"], tuple(parts))
        if identity in physical:
            raise ValueError("Owned shutdown has duplicate physical raw SDK metadata")
        physical.add(identity)
        if "testNodes" in document:
            trees.append(document)
        if parts[-1] == "index.json":
            indexes.append((item["root"], parts[:-1], document))
        if "testIdentifier" not in document:
            continue
        method = document["testIdentifier"]
        if not isinstance(method, str) or method not in expected or method in seen:
            raise ValueError("Owned shutdown SDK metadata has foreign/duplicate actual methods")
        if "testName" in document and document["testName"] != method.split("/", 1)[1]:
            raise ValueError("Owned shutdown raw SDK testName/testIdentifier disagree")
        seen.add(method)
        documents[method] = identity
        runs = document.get("testRuns")
        if not isinstance(runs, list) or len(runs) != 1 or not isinstance(runs[0], dict) or not isinstance(runs[0].get("device"), dict):
            raise ValueError("Owned shutdown SDK metadata has no actual test device")
        uid = owned_uid(runs[0]["device"].get("deviceId"))
        reported = expected[method].get("sdkRun")
        if not isinstance(reported, dict) or not isinstance(reported.get("device"), dict) or owned_uid(reported["device"].get("deviceId")) != uid:
            raise ValueError("Owned shutdown formatter/actual SDK device identities disagree")
        details = sdk_run_details(method, runs[0])
        case = expected[method]
        if case.get("contexts") != details["contexts"] or case.get("activities") != details["activities"]:
            raise ValueError("Owned shutdown raw SDK/formatted scenario or ordered activities disagree")
        attachments = case.get("attachments")
        if not isinstance(attachments, list) or len(attachments) != len(details["attachments"]):
            raise ValueError("Owned shutdown raw SDK/formatted native attachments disagree")
        for formatted, actual in zip(attachments, details["attachments"]):
            if not isinstance(formatted, dict) or formatted.get("name") != actual["name"] or owned_uid(formatted.get("uuid")) != owned_uid(actual["uuid"]):
                raise ValueError("Owned shutdown raw SDK/formatted native attachment identities disagree")
            if formatted.get("type") != actual["type"]:
                name = re.sub(r"_\d+_[0-9A-F-]{36}(?=\.)", "", actual["name"])
                verified_png = any(artifact.get("method") == method and artifact.get("name") in (name, name + ".png")
                                   and artifact.get("validation") == "png-decoded" for artifact in attempt.get("artifacts", []))
                if actual["type"] is not None or formatted.get("type") != "public.png" or not verified_png:
                    raise ValueError("Owned shutdown raw SDK/formatted native attachment types disagree")
        if "sdkAttachments" in case:
            values = case["sdkAttachments"]
            if not isinstance(values, list) or any(not isinstance(item, dict) for item in values) or [
                    {key: value for key, value in item.items() if key != "scenario"} for item in values] != details["sdkAttachments"]:
                raise ValueError("Owned shutdown raw SDK/formatted complete attachment records disagree")
        if "sdkAttachmentReferences" in case and case["sdkAttachmentReferences"] != details["sdkAttachmentReferences"]:
            raise ValueError("Owned shutdown raw SDK/formatted attachment activity associations disagree")
        if "sdkGeneratedDiagnostics" in case and case["sdkGeneratedDiagnostics"] != details["sdkGeneratedDiagnostics"]:
            raise ValueError("Owned shutdown raw SDK/generated diagnostic association disagrees")
        raw_cases.append(dict(details, method=method, result=case.get("result"), seconds=case.get("seconds")))
        devices.add(uid)
    if seen != set(expected) or len(trees) != 1 or (cases and len(devices) != 1):
        raise ValueError("Owned shutdown lacks complete actual SDK case/device coverage")
    if len(indexes) > 1:
        raise ValueError("Owned shutdown has duplicate raw SDK indexes")
    for root, folder, index in indexes:
        if not isinstance(index.get("bundle"), str) or not index["bundle"] or not isinstance(index.get("cases"), list):
            raise ValueError("Owned shutdown has malformed raw SDK index")
        indexed = set()
        for entry in index["cases"]:
            if not isinstance(entry, dict) or not isinstance(entry.get("identifier"), str) or not isinstance(entry.get("file"), str):
                raise ValueError("Owned shutdown has malformed raw SDK index association")
            method = entry["identifier"]
            parts = re.split(r"[\\/]", entry["file"])
            if method in indexed or any(not part or part in (".", "..") or ":" in part for part in parts) or documents.get(method) != (root, tuple(folder + parts)):
                raise ValueError("Owned shutdown raw SDK index/activity identities disagree")
            indexed.add(method)
        if indexed != seen:
            raise ValueError("Owned shutdown raw SDK index lacks actual case coverage")
    tree_methods = {}

    def walk(nodes):
        if not isinstance(nodes, list):
            raise ValueError("Owned shutdown has malformed actual SDK tests tree")
        for node in nodes:
            if not isinstance(node, dict):
                raise ValueError("Owned shutdown has malformed actual SDK test node")
            if node.get("nodeType") == "Test Case":
                method = node.get("nodeIdentifier")
                if not isinstance(method, str) or method in tree_methods:
                    raise ValueError("Owned shutdown has duplicate/foreign actual SDK tests")
                duration = node.get("durationInSeconds")
                if type(duration) not in (int, float) or not math.isfinite(duration) or duration < 0:
                    raise ValueError("Owned shutdown has malformed actual SDK case duration")
                tree_methods[method] = ({"Passed": "passed", "Failed": "failed", "Skipped": "skipped"}.get(node.get("result")),
                                        duration)
            walk(node.get("children", []))

    walk(trees[0].get("testNodes"))
    if tree_methods != {method: (case["result"], case.get("seconds")) for method, case in expected.items()}:
        raise ValueError("Owned shutdown actual SDK tests and raw result records disagree")
    logs = attempt.get("rawLogs", [])
    if not isinstance(logs, list):
        raise ValueError("Owned shutdown has malformed retained raw native logs")
    prior = {}
    for case in cases:
        for other in case.get("rawOtherAttempts", []):
            if not isinstance(other, dict) or not isinstance(other.get("source"), str) or not isinstance(other.get("cases"), list):
                raise ValueError("Owned shutdown has malformed other raw database attempts")
            if other["source"] in prior and prior[other["source"]] != other["cases"]:
                raise ValueError("Owned shutdown has contradictory other raw database attempts")
            prior[other["source"]] = other["cases"]
    physical_logs = set()
    for log in logs:
        if not isinstance(log, dict) or not isinstance(log.get("textContent"), str) or not isinstance(log.get("path"), str):
            raise ValueError("Owned shutdown lacks original raw native log content")
        data = log["textContent"].encode("utf-8")
        if log.get("bytes") != len(data) or log.get("sha256") != hashlib.sha256(data).hexdigest():
            raise ValueError("Owned shutdown raw native log bytes/digest disagree")
        parts = re.split(r"[\\/]", log["path"])
        if type(log.get("root")) is not int or log["root"] < 0 or any(not part or part in (".", "..") or ":" in part for part in parts):
            raise ValueError("Owned shutdown lacks relative raw native log identity")
        identity = (log["root"], tuple(parts))
        if identity in physical_logs:
            raise ValueError("Owned shutdown has duplicate physical raw native logs")
        physical_logs.add(identity)
        if not any(START.match(line) or END.match(line) or CONTEXT in line for line in log["textContent"].splitlines()):
            continue
        logged = logged_cases(log["textContent"], log["path"], allow_unfinished=True)
        other = log.get("databaseSource")
        if other in prior:
            if not prior[other] and all(case["result"] == "unfinished" for case in logged):
                continue
            reconcile_cases(prior[other], logged, "retained prior native log")
        elif not cases and all(case["result"] == "unfinished" for case in logged):
            continue
        else:
            if other is not None and not any(case.get("databaseSource") == other for case in cases):
                raise ValueError("Owned shutdown retained native log has foreign attempt association")
            reconcile_cases(raw_cases, logged, "retained native log")
    if "devices" in trees[0]:
        values = trees[0]["devices"]
        if not isinstance(values, list) or any(not isinstance(value, dict) for value in values):
            raise ValueError("Owned shutdown actual SDK devices tree is malformed")
        tree_devices = [owned_uid(value.get("deviceId")) for value in values]
        if len(set(tree_devices)) != len(tree_devices) or (cases and set(tree_devices) != devices):
            raise ValueError("Owned shutdown SDK run/tree device identities disagree")
        if not cases:
            devices.update(tree_devices)
    return devices


def native_job_context(job, leaf):
    name = job.get("name") if isinstance(job, dict) else None
    if not isinstance(name, str):
        raise ValueError("Owned shutdown needs the actual named native REST leaf")
    components = name.split(" / ")
    matches = [(index, match[1]) for index, component in enumerate(components)
               if (match := re.fullmatch(r"Native \(([^()]+)\)", component))]
    if len(matches) != 1 or matches[0][1] != leaf or matches[0][0] > 1 or (
            matches[0][0] == 1 and components[0] != "app") or any(not component for component in components):
        raise ValueError("Owned shutdown REST named native leaf association disagrees")
    suffix = components[matches[0][0] + 1:]
    if (leaf.startswith("app-") or leaf == "off-network") and not suffix:
        return "native", {"native"}
    if leaf.startswith(("duo-", "fold-")) and suffix == [
            f"{leaf} on an iPhone Duo, folded (xcode-27, Xcode 27.1)"]:
        return "duo-tour", {"duo-tour"}
    if leaf.startswith("feel-") and len(suffix) == 1:
        if suffix == [f"{leaf} on iPhone Duo"]:
            return "phone", {"phone"}
        if suffix == [f"{leaf} on iPhone Duo, on a fresh runner"]:
            return "phone-again", {"phone", "phone-again"}
    raise ValueError("Owned shutdown cannot bind the actual native SDK child job")


def native_events(recording, prefix):
    events = []
    for attempt in recording["attempts"]:
        for log in attempt.get("rawLogs", []):
            for line in log["textContent"].splitlines():
                if line.startswith(prefix):
                    value = read_json(line[len(prefix):])
                    if not isinstance(value, dict):
                        raise ValueError("Native lifecycle log has malformed recorded JSON")
                    events.append((attempt, log["path"], value))
    return events


def lifecycle_time(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
        raise ValueError("Native lifecycle has invalid recorded time/deadline")
    return float(value)


def inside_native_job(start, end, job):
    try:
        began = datetime.fromisoformat(job["started_at"].replace("Z", "+00:00")).timestamp()
        finished = datetime.fromisoformat(job["completed_at"].replace("Z", "+00:00")).timestamp()
    except (KeyError, TypeError, ValueError, AttributeError) as error:
        raise ValueError("Native lifecycle lacks actual REST job timestamps") from error
    if not began - 1 <= start < end <= finished + 1:
        raise ValueError("Native lifecycle times escape the actual native REST job")


def tested_revision(recording):
    run = recording["run"]
    commit = recording.get("sourceCommit")
    if commit is None:
        return run["head_sha"]
    sha = commit.get("sha") if isinstance(commit, dict) else None
    parents = commit.get("parents") if isinstance(commit, dict) else None
    tree = commit.get("tree") if isinstance(commit, dict) else None
    if not isinstance(sha, str) or not re.fullmatch("[0-9a-f]{40}", sha) or not isinstance(tree, dict) or not re.fullmatch(
            "[0-9a-f]{40}", str(tree.get("sha", ""))) or not isinstance(parents, list) or any(
            not isinstance(parent, dict) or not re.fullmatch("[0-9a-f]{40}", str(parent.get("sha", ""))) for parent in parents):
        raise ValueError("Native proof lacks its actual tested Git commit/tree/parents")
    if sha != run["head_sha"]:
        event = recording.get("sourceEvent", {})
        if run.get("event") != "pull_request" or event.get("name") != "pull_request" or (
                event.get("head") != run["head_sha"] or event.get("merge") != sha or
                [parent["sha"] for parent in parents] != [event.get("base"), event.get("head")]):
            raise ValueError("Native tested merge revision does not match the actual PR event and REST run head")
    return sha


def verify_fixture_lifetime(recording, names, owner_contexts, final_uid):
    starts, ends = {}, {}
    for prefix, target in (("Native fixture started: ", starts), ("Native fixture: ", ends)):
        for attempt, path, event in native_events(recording, prefix):
            uid = owned_uid(event.get("udid"))
            if uid not in names or event.get("context") != owner_contexts[names[uid]]:
                raise ValueError("Native fixture has foreign actual SDK owner/UID context")
            pid = event.get("pid")
            start = lifecycle_time(event.get("started_at"))
            if type(pid) is not int or pid <= 0:
                raise ValueError("Native fixture has no actual recorded process ID")
            key = (uid, names[uid][1], pid, start)
            if key in target and (target[key][2] != event or target[key][1] != path):
                raise ValueError("Native fixture has duplicate/inconsistent lifecycle observations")
            target[key] = (attempt, path, event)
    if not starts or set(starts) != set(ends):
        raise ValueError("Native fixture lacks paired actual start and stopped exit")
    observed, observed_uids = set(), set()
    for key, (_, _, start) in starts.items():
        attempt, _, end = ends[key]
        uid, sdk_job, _, began = key
        deadline = lifecycle_time(start.get("deadline"))
        finished = lifecycle_time(end.get("completed_at"))
        limit = deadline - began
        if limit <= 0 or not limit.is_integer() or not began < finished <= deadline + 1:
            raise ValueError("Native fixture has inconsistent deadline/completion times")
        if end.get("status") != "stopped" or end.get("reason") != "native tests exported" or "error" in end:
            raise ValueError("Native fixture did not actually stop after native export")
        indexes = [item for item in attempt["sdkMetadata"] if re.split(r"[\\/]", item["path"])[-1] == "index.json"]
        if len(indexes) != 1:
            raise ValueError("Native fixture lacks its actual SDK index provenance")
        index = indexes[0]
        metadata = end.get("metadata")
        bundle = index["jsonContent"].get("bundle")
        recorded_metadata = index["jsonContent"].get("metadata")
        if not isinstance(metadata, str) or not isinstance(bundle, str) or not isinstance(recorded_metadata, str):
            raise ValueError("Native fixture has missing actual SDK index path")
        file, source = PurePosixPath(metadata), PurePosixPath(bundle)
        relative = re.split(r"[\\/]", index["path"])
        if not file.is_absolute() or not source.is_absolute() or ".." in file.parts or ".." in source.parts or (
                metadata != recorded_metadata or relative[-2:] != ["native-metadata", "index.json"] or
                file.parts[-2:] != ("native-metadata", "index.json") or source.parent not in file.parents):
            raise ValueError("Native fixture actual SDK index provenance disagrees")
        if uid not in sdk_attempt_uids(attempt):
            raise ValueError("Native fixture stopped for another SDK attempt's actual UID")
        job = recording["nativeJob"] if uid == final_uid and sdk_job == names[final_uid][1] else attempt.get("nativeJob")
        if not isinstance(job, dict):
            raise ValueError("Native fixture prior SDK job needs its actual REST record")
        context_job, _ = native_job_context(job, recording["job"])
        context = owner_contexts[names[uid]]
        if context_job != sdk_job or type(job.get("id")) is not int or job["id"] <= 0 or job.get("status") != "completed" or (
                type(job.get("run_id")) is not int or job["run_id"] != int(context["GITHUB_RUN_ID"])) or job.get("head_sha") != recording["run"]["head_sha"] or (
                "run_attempt" in job and (type(job["run_attempt"]) is not int or job["run_attempt"] != int(context["GITHUB_RUN_ATTEMPT"]))):
            raise ValueError("Native fixture actual REST child job/context disagree")
        inside_native_job(began, finished, job)
        observed.add(sdk_job)
        observed_uids.add(uid)
    if final_uid not in observed_uids or names[final_uid][1] not in observed or any(owner[1] not in observed for owner in names.values()):
        raise ValueError("Native fixture lacks actual lifetime evidence for each SDK job")


def verify_movie_context(recording, names, owner_contexts, final_uid):
    movies = [artifact for attempt in recording["attempts"] for artifact in attempt["artifacts"]
              if artifact["name"] == "midnight-every-mac-well.mp4"]
    events = native_events(recording, "Native movie: ")
    if not movies:
        if events:
            raise ValueError("Native movie recorder belongs to another native leaf")
        return
    if len(movies) != 1 or len(events) != 1:
        raise ValueError("Native movie lacks its single raw recorder context")
    movie = movies[0]
    _, _, event = events[0]
    if owned_uid(event.get("udid")) != final_uid or event.get("context") != owner_contexts[names[final_uid]]:
        raise ValueError("Native movie recorder has foreign actual SDK owner/UID")
    if event.get("status") != "recorded" or event.get("name") != movie["name"] or event.get("sha256") != movie["sha256"] or (
            event.get("scenario") != {"fixture": "midnight-every-mac-well", "hour": "0"}):
        raise ValueError("Native movie lacks its actual original midnight recorder context/digest")
    start, end = lifecycle_time(event.get("started_at")), lifecycle_time(event.get("completed_at"))
    if end - start < movie["seconds"] - 0.05:
        raise ValueError("Native movie recorder timing cannot contain the decoded movie")
    inside_native_job(start, end, recording["nativeJob"])


def verify_owned_recordings(recordings, require_duration=True):
    physical, job_ids, source = set(), set(), None
    for recording in recordings:
        validate_native_sequence(recorded_native_groups(recording), native_expected(recording["job"]))
        run, job = recording.get("run"), recording.get("nativeJob")
        if not isinstance(run, dict) or not isinstance(job, dict) or not isinstance(run.get("repository"), dict):
            raise ValueError("Owned shutdown requires actual REST whole-job/run/source metadata")
        repository = run["repository"].get("full_name")
        if repository != "ourostack/housesitter" or type(run.get("id")) is not int or run["id"] <= 0 or type(run.get("run_attempt")) is not int or run["run_attempt"] <= 0 or not isinstance(run.get("head_sha"), str):
            raise ValueError("Owned shutdown has foreign/malformed actual REST source context")
        if type(job.get("id")) is not int or job["id"] <= 0 or job["id"] in job_ids or type(job.get("run_id")) is not int or job["run_id"] != run["id"] or job.get("head_sha") != run["head_sha"] or (
                "run_attempt" in job and (type(job["run_attempt"]) is not int or job["run_attempt"] != run["run_attempt"])):
            raise ValueError("Owned shutdown has duplicate/foreign actual REST job identity")
        job_ids.add(job["id"])
        final_job, allowed_jobs = native_job_context(job, recording.get("job"))
        expected = {"GITHUB_REPOSITORY": repository, "GITHUB_RUN_ID": str(run["id"]),
                    "GITHUB_RUN_ATTEMPT": str(run["run_attempt"]), "GITHUB_SHA": tested_revision(recording)}
        if source is not None and expected != source:
            raise ValueError("Owned shutdown cannot mix native source/run/attempts across leaves")
        source = expected
        if require_duration:
            try:
                seconds = (datetime.fromisoformat(job["completed_at"].replace("Z", "+00:00")) -
                           datetime.fromisoformat(job["started_at"].replace("Z", "+00:00"))).total_seconds()
            except (KeyError, TypeError, ValueError, AttributeError) as error:
                raise ValueError("Owned shutdown has no actual REST whole-job timestamps") from error
            if job.get("status") != "completed" or job.get("conclusion") != "success" or not 0 < seconds < 600 or type(recording.get("seconds")) not in (int, float) or abs(recording["seconds"] - seconds) > 0.001:
                raise ValueError("Owned shutdown whole-job duration/result disagrees with actual REST metadata")
        attempts = recording.get("attempts")
        if not isinstance(attempts, list) or not attempts:
            raise ValueError("Owned shutdown has no retained raw native attempts")
        if not isinstance(recording.get("ownedLedgers", []), list):
            raise ValueError("Owned shutdown has malformed raw leaf ledgers")
        envelopes = list(recording.get("ownedLedgers", []))
        for attempt in attempts:
            if not isinstance(attempt, dict) or not isinstance(attempt.get("ownedLedgers", []), list):
                raise ValueError("Owned shutdown has malformed raw attempt ownership")
            envelopes.extend(attempt.get("ownedLedgers", []))
            actual = attempt.get("nativeJob", job)
            if actual.get("id") != job["id"]:
                role, _ = native_job_context(actual, recording["job"])
                if final_job != "phone-again" or role != "phone" or actual.get("run_id") != run["id"] or actual.get("head_sha") != run["head_sha"] or actual.get("run_attempt") != run["run_attempt"] or not any(
                        step.get("name") == "The tests gave no result" and step.get("conclusion") == "success" for step in actual.get("steps", [])):
                    raise ValueError("Owned shutdown fresh SDK job has no actual prior no-verdict record")
                if require_duration:
                    actual_job_seconds(actual, success=False)
            elif actual != job:
                raise ValueError("Owned shutdown has inconsistent aliases of the actual REST native job")
        if not envelopes:
            raise ValueError("Owned shutdown needs actual SDK UID ledgers; markers are not evidence")
        creations, names, contexts, last_by_name, owner_contexts = {}, {}, None, {}, {}
        for envelope in envelopes:
            if not isinstance(envelope, dict) or not isinstance(envelope.get("textContent"), str) or not isinstance(envelope.get("path"), str):
                raise ValueError("Owned shutdown requires the complete original raw ledger")
            parts = re.split(r"[\\/]", envelope["path"])
            if type(envelope.get("root")) is not int or envelope["root"] < 0 or any(not part or part in (".", "..") or ":" in part for part in parts):
                raise ValueError("Owned shutdown has no relative physical ledger identity")
            raw = envelope["textContent"].encode("utf-8")
            if envelope.get("bytes") != len(raw) or envelope.get("sha256") != hashlib.sha256(raw).hexdigest():
                raise ValueError("Owned shutdown raw ledger bytes/digest disagree")
            ledger = read_json(envelope["textContent"])
            if ledger != envelope.get("ledger") or envelope.get("diagnostics", []):
                raise ValueError("Owned shutdown raw ledger/formatter diagnostics disagree")
            created = validate_owned_ledger(ledger, expected, bind_environment=False)
            sdk_job = ledger["context"]["GITHUB_JOB"]
            if sdk_job not in allowed_jobs:
                raise ValueError("Owned shutdown has foreign actual SDK GITHUB_JOB context")
            if not owned_filename(envelope["path"], ledger):
                raise ValueError("Owned shutdown raw filename/SDK name association disagrees")
            shared = {key: value for key, value in ledger["context"].items() if key != "GITHUB_JOB"}
            if contexts is not None and contexts != shared:
                raise ValueError("Owned shutdown mixes SDK ownership contexts within one leaf")
            contexts = shared
            owner = (ledger["name"], sdk_job)
            owner_contexts[owner] = {key: ledger["context"][key] for key in OWNER_CONTEXT}
            for uid, item in created.items():
                if uid in creations and (names[uid] != owner or creations[uid]["device"] != item["device"] or creations[uid]["runtime"] != item["runtime"]):
                    raise ValueError("Owned shutdown physical creation metadata disagree across attempts")
                creations[uid], names[uid] = item, owner
            # Complete later snapshots may extend, but never erase, an SDK name's creation history.
            history = list(created)
            previous = last_by_name.get(owner, [])
            if history[:len(previous)] != previous and previous[:len(history)] != history:
                raise ValueError("Owned shutdown lost/reordered actual SDK creation history")
            last_by_name[owner] = history if len(history) >= len(previous) else previous
        all_devices, final_devices = set(), set()
        for attempt in attempts:
            devices = sdk_attempt_uids(attempt)
            if not devices <= set(creations):
                raise ValueError("Owned shutdown actual SDK current/final UID is missing or foreign")
            device_names = {}
            for item in attempt["sdkMetadata"]:
                document = item["jsonContent"]
                values = list(document.get("devices", []))
                values.extend(run["device"] for run in document.get("testRuns", []) if "device" in run)
                for value in values:
                    uid = owned_uid(value.get("deviceId"))
                    name = value.get("deviceName")
                    if not isinstance(name, str) or not name.strip():
                        raise ValueError("Owned shutdown lacks actual SDK simulator name evidence")
                    if uid in device_names and device_names[uid] != name:
                        raise ValueError("Owned shutdown actual SDK simulator names disagree")
                    device_names[uid] = name
            if not devices <= set(device_names) or any(uid not in names or names[uid][0] != device_names[uid] for uid in devices):
                raise ValueError("Owned shutdown actual SDK simulator name/ledger owner disagree")
            all_devices.update(devices)
            if devices:
                final_devices = devices
        if not all_devices or not all_devices <= set(creations) or len(final_devices) != 1:
            raise ValueError("Owned shutdown actual SDK current/final UID is missing or foreign")
        final_uid = next(iter(final_devices))
        if names[final_uid][1] != final_job:
            raise ValueError("Owned shutdown actual final SDK GITHUB_JOB/REST child job disagree")
        if last_by_name[names[final_uid]][-1] != final_uid:
            raise ValueError("Owned shutdown actual SDK final UID disagrees with final creation")
        if recording["job"].startswith("feel-"):
            verify_fixture_lifetime(recording, names, owner_contexts, final_uid)
        verify_movie_context(recording, names, owner_contexts, final_uid)
        if physical & set(creations):
            raise ValueError("Owned shutdown reuses a physical UID across different native leaves")
        physical.update(creations)
    return {"leaves": len(recordings), "physicalUIDs": len(physical)}


def identifier(owner, method):
    return owner.split(".")[-1] + "/" + method + "()"


def context(title):
    if not title.startswith(CONTEXT):
        return None
    value = read_json(title[len(CONTEXT):])
    if not isinstance(value, dict) or not isinstance(value.get("job"), str) or not isinstance(value.get("method"), str) or not isinstance(value.get("scenario"), dict):
        raise ValueError("Malformed native scenario context")
    return value


def logged_cases(text, source, allow_unfinished=False):
    cases = []
    current = None
    for line in text.splitlines():
        if match := START.match(line):
            if current is not None:
                raise ValueError("Unfinished native case before the next case")
            current = {"method": identifier(*match.groups()), "source": source,
                       "contexts": [], "activities": [], "attachments": []}
        elif match := END.match(line):
            method = identifier(*match.groups()[:2])
            if current is None or current["method"] != method:
                raise ValueError(f"No matching native start for {method}")
            current.update(result=match[3], seconds=float(match[4]))
            cases.append(current)
            current = None
        elif match := re.match(r"\s*t =\s*[0-9.]+s (.*)", line):
            if current is not None:
                title = match[1].strip()
                if title.startswith(CONTEXT):
                    current["contexts"].append(context(title))
                else:
                    current["activities"].append(title)
            elif match[1].strip().startswith(CONTEXT):
                raise ValueError("Native scenario context has no actual logged case")
    if current is not None and not allow_unfinished:
        raise ValueError(f"Unfinished native case: {current['method']}")
    if current is not None:
        cases.append(dict(current, result="unfinished", seconds=None))
    return cases


def log_cases(log, root, allow_unfinished=False):
    return logged_cases(log.read_text(encoding="utf-8"), str(log.relative_to(root)), allow_unfinished)


def native_logs(root):
    known = set(root.rglob("test.log"))
    return sorted(known | {file for file in root.rglob("*.log") if file not in known and
                  any(START.match(line) or END.match(line) or CONTEXT in line
                      for line in file.read_text(encoding="utf-8").splitlines())})


def fold_capture_scenarios(activities):
    routes = {
        "the clock on the house": "house", "the house": "house", "its own work": "house",
        "what you asked for": "part", "a part's recorded wait": "part",
        "a Mac": "mac", "controlling a Mac, typing": "mac",
        "the chat": "chat", "the chat, typing": "chat", "the chat, scrolled up": "chat",
    }
    starts = [0] + [index for index, activity in enumerate(activities)
                    if index and activity["title"] in ("Open bot.ouro.housesitter", "Launch bot.ouro.housesitter")]
    contexts = {}
    for start, end in zip(starts, starts[1:] + [len(activities)]):
        scenario = None
        for activity in activities[start:end]:
            match = re.fullmatch(r"(.+), (open|half open), (by day|after dark)", activity["title"])
            if match and match[1] in routes:
                current = {"hour": "13" if match[3] == "by day" else "22", "posture": match[2], "route": routes[match[1]]}
                if scenario is not None and current != scenario:
                    raise ValueError("Inconsistent actual fold startup/scene context")
                scenario = current
        for index in range(start, end):
            contexts[index] = scenario
    return contexts


def sdk_run_details(method, run):
    titles, attachments = [], []
    attachment_records, attachment_paths, generated = {}, {}, set()

    def walk_activities(children, path=()):
        if not isinstance(children, list):
            raise ValueError("Malformed SDK activities/childActivities")
        for position, activity in enumerate(children):
            if not isinstance(activity, dict) or not isinstance(activity.get("title"), str):
                raise ValueError("Malformed SDK activity title")
            titles.append(activity["title"])
            current_path = path + (position,)
            values = activity.get("attachments", [])
            if not isinstance(values, list):
                raise ValueError("Malformed SDK activity attachments")
            for attachment in values:
                if not isinstance(attachment, dict) or not isinstance(attachment.get("name"), str) or not attachment["name"]:
                    raise ValueError("Malformed SDK native attachment identity")
                try:
                    identity = owned_uid(attachment.get("uuid"))
                except ValueError as error:
                    raise ValueError("Malformed SDK native attachment identity") from error
                previous_paths = attachment_paths.get(identity, [])
                if previous_paths:
                    if attachment_records[identity] != attachment or any(
                            previous == current_path or not (previous == current_path[:len(previous)] or
                                                             current_path == previous[:len(current_path)])
                            for previous in previous_paths):
                        raise ValueError("Duplicate/inconsistent SDK native attachment reference")
                else:
                    attachment_records[identity] = attachment
                    attachments.append({"name": attachment["name"], "type": attachment.get("uniformTypeIdentifier"),
                                        "uuid": attachment["uuid"]})
                attachment_paths.setdefault(identity, []).append(current_path)
                if activity.get("isAssociatedWithFailure") is True and attachment["name"] == "Complete Issue Description.txt" and (
                        attachment.get("lifetime") == "" and "payloadId" not in attachment):
                    generated.add(identity)
            walk_activities(activity.get("childActivities", []), current_path)

    if "activities" not in run:
        raise ValueError("Missing SDK run activities")
    walk_activities(run["activities"])
    contexts = [context(title) for title in titles if title.startswith(CONTEXT)]
    if len(contexts) > 1 or any(value["method"] != method for value in contexts):
        raise ValueError("Duplicate/inconsistent SDK scenario method context")
    return {"contexts": contexts, "activities": [title for title in titles if not title.startswith(CONTEXT)],
            "attachments": [dict(attachment) for attachment in attachments if attachment["name"] != "housesitter-native-context.json"],
            "sdkAttachments": attachments, "sdkAttachmentReferences": [
                {"uuid": attachment_records[identity]["uuid"], "activityPaths": paths}
                for identity, paths in attachment_paths.items()],
            "sdkGeneratedDiagnostics": [attachment_records[identity] for identity in attachment_records if identity in generated],
            "sdkRun": {key: value for key, value in run.items() if key != "activities"}}


def sdk_folders(root):
    return ([root] if (root / "tests.json").is_file() else []) + sorted(
        path.parent for path in root.rglob("tests.json") if path.parent.name == "native-metadata")


def sdk_cases(root):
    """Read SDK identities from the tests tree, never from requested identifiers or encoded filenames."""
    folders = sdk_folders(root)
    if len(folders) > 1:
        raise ValueError("Duplicate SDK metadata for one raw attempt")
    if not folders:
        return None
    folder = folders[0]
    proof_files = [folder / "tests.json"]
    tree = read_json(proof_files[0].read_text(encoding="utf-8"))
    nodes = {}

    def walk_nodes(children):
        if not isinstance(children, list):
            raise ValueError("Malformed SDK testNodes/children")
        for node in children:
            if not isinstance(node, dict):
                raise ValueError("Malformed SDK test node")
            if node.get("nodeType") == "Test Case":
                method = node.get("nodeIdentifier")
                seconds = node.get("durationInSeconds")
                if not isinstance(method, str) or not re.fullmatch(r"\w+/test\w+\(\)", method):
                    raise ValueError("Malformed SDK test identifier")
                if method in nodes:
                    raise ValueError("Duplicate SDK test identifier")
                if node.get("result") not in ("Passed", "Failed", "Skipped") or type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds < 0:
                    raise ValueError("Malformed SDK test result/duration")
                nodes[method] = node
            walk_nodes(node.get("children", []))

    if not isinstance(tree, dict) or "testNodes" not in tree:
        raise ValueError("Missing SDK testNodes")
    walk_nodes(tree["testNodes"])
    files = sorted((folder / "activities").glob("*.json"))
    indexed = {}
    index = folder / "index.json"
    if index.is_file():
        proof_files.append(index)
        document = read_json(index.read_text(encoding="utf-8"))
        if not isinstance(document, dict) or not isinstance(document.get("bundle"), str) or not document["bundle"] or not isinstance(document.get("cases"), list):
            raise ValueError("Malformed SDK metadata index")
        for entry in document["cases"]:
            if not isinstance(entry, dict) or not isinstance(entry.get("identifier"), str) or not isinstance(entry.get("file"), str):
                raise ValueError("Malformed SDK activity index entry")
            path = entry["file"].replace("\\", "/")
            if not re.fullmatch(r"activities/[^/:\\]+\.json", path) or entry["identifier"] in indexed or path in indexed.values():
                raise ValueError("Duplicate/unsafe SDK activity index association")
            indexed[entry["identifier"]] = path
        if set(indexed.values()) != {file.relative_to(folder).as_posix() for file in files}:
            raise ValueError("Missing/extra indexed SDK activity files")
    cases = []
    seen = set()
    for file in files:
        document = read_json(file.read_text(encoding="utf-8"))
        if not isinstance(document, dict):
            raise ValueError("Malformed SDK activity document")
        method = document.get("testIdentifier")
        if not isinstance(method, str) or method not in nodes or method in seen:
            raise ValueError("Foreign/duplicate SDK activity testIdentifier")
        if "testName" in document and document["testName"] != method.split("/", 1)[1]:
            raise ValueError("Inconsistent SDK activity testName/testIdentifier")
        if index.is_file() and indexed.get(method) != file.relative_to(folder).as_posix():
            raise ValueError("SDK index/activity identity mismatch")
        seen.add(method)
        runs = document.get("testRuns")
        if not isinstance(runs, list) or len(runs) != 1 or not isinstance(runs[0], dict):
            raise ValueError("SDK activity must retain exactly one actual run per raw case")
        details = sdk_run_details(method, runs[0])
        if method == "FeelTests/testEveryScreenInEveryFold()":
            scenarios = fold_capture_scenarios(runs[0]["activities"])
            paths = {item["uuid"]: item["activityPaths"] for item in details["sdkAttachmentReferences"]}
            for attachment in details["sdkAttachments"]:
                if attachment["name"] == "housesitter-native-context.json":
                    continue
                scenario = scenarios[paths[attachment["uuid"]][0][0]]
                if scenario is None:
                    raise ValueError("Fold capture has no actual startup/scene context")
                attachment["scenario"] = scenario
            details["attachments"] = [dict(attachment) for attachment in details["sdkAttachments"]
                                      if attachment["name"] != "housesitter-native-context.json"]
        node = nodes[method]
        cases.append({"method": method, "result": {"Passed": "passed", "Failed": "failed", "Skipped": "skipped"}[node["result"]],
                      "seconds": node["durationInSeconds"], "source": str(file.relative_to(root)),
                      **details})
        proof_files.append(file)
    if seen != set(nodes):
        raise ValueError("Missing SDK activity for actual tests tree case")
    source = folder / "source.json"
    if source.is_file():
        provenance = read_json(source.read_text(encoding="utf-8"))
        if not isinstance(provenance, dict) or type(provenance.get("executed")) is not bool:
            raise ValueError("Malformed SDK reference provenance")
        proof_files.append(source)
    return cases, proof_files


def significant_activities(titles):
    return [title.strip() for title in titles if re.match(
        r"^(?:Double[ -]tap|Tap|Pinch|Press|Swipe|Type|Rotate|Set device orientation)\b", title, re.I)]


def feel_checks(titles):
    return [title.strip() for title in titles if title.startswith("Ouro Feel:")]


def scene_titles(titles):
    return [title.strip() for title in titles if re.search(r", (?:open|half open|shut), (?:by day|after dark)$", title)]


def reconcile_cases(primary, secondary, label):
    if len({case["method"] for case in primary}) != len(primary) or len({case["method"] for case in secondary}) != len(secondary):
        raise ValueError(f"Duplicate methods between SDK and {label}")
    if {case["method"] for case in primary} != {case["method"] for case in secondary}:
        raise ValueError(f"Missing/extra cases between SDK and {label}")
    for case in primary:
        other = next(value for value in secondary if value["method"] == case["method"])
        partial = case["result"] == "failed" and other["result"] == "unfinished"
        if (not partial and (case["result"] != other["result"] or abs(case["seconds"] - other["seconds"]) > 0.01)) or (
                case["contexts"] != other["contexts"] and not (partial and case["contexts"][:len(other["contexts"])] == other["contexts"])):
            raise ValueError(f"Inconsistent SDK/{label} result/scenario contexts: {case['method']}")
        for select in (significant_activities, scene_titles):
            expected, recorded = select(case["activities"]), select(other["activities"])
            if expected != recorded and not (case["result"] == "failed" and expected[:len(recorded)] == recorded):
                raise ValueError(f"Inconsistent SDK/{label} ordered activities: {case['method']}")
        expected, recorded = Counter(feel_checks(case["activities"])), Counter(feel_checks(other["activities"]))
        if expected != recorded and not (case["result"] == "failed" and recorded <= expected):
            raise ValueError(f"Inconsistent SDK/{label} Feel checks: {case['method']}")


def execution_identity(source):
    if not isinstance(source, str) or not source:
        raise ValueError("Native attempt needs its actual XCTest source identity")
    parts = re.split(r"[\\/]", source)
    if ".." in parts:
        raise ValueError("Malformed native execution source identity")
    for index, part in enumerate(parts):
        if part.endswith(".xcresult"):
            return "/".join(parts[:index + 1])
    raise ValueError("Native attempt needs its actual XCTest bundle identity")


def native_expected(job):
    plan = read_json((Path(__file__).resolve().parent.parent / "app" / "UITests" / "NativeCases.json").read_text(encoding="utf-8"))
    matches = [value for value in plan["jobs"] if value["id"] == job]
    if len(matches) != 1:
        raise ValueError("Unknown recorded native job/scenario inventory")
    return matches[0]


def validate_native_sequence(groups, expected):
    remaining = {case["method"]: case["result"] for case in expected["expected"]}
    nonempty, per_sdk = 0, {}
    for index, group in enumerate(groups):
        cases = group["cases"]
        if not isinstance(cases, list):
            raise ValueError("Malformed raw native attempt cases")
        if not cases:
            continue
        job = group.get("nativeJob")
        if not isinstance(job, dict):
            job = {}
        sdk_id = job.get("id")
        per_sdk[sdk_id] = per_sdk.get(sdk_id, 0) + 1
        diagnostic = expected["id"].startswith("feel-") and bool(job) and native_job_context(job, expected["id"])[0] == "phone" and any(
            step.get("name") == "The tests gave no result" and step.get("conclusion") == "success" for step in job.get("steps", [])) and any(
            future.get("nativeJob") and native_job_context(future["nativeJob"], expected["id"])[0] == "phone-again" for future in groups[index + 1:])
        nonempty += 1
        methods = [case.get("method") for case in cases]
        if nonempty > (4 if expected["id"].startswith("feel-") else 2) or per_sdk[sdk_id] > 2:
            raise ValueError("Native proof has extra/unnecessary native retries")
        if diagnostic:
            original = {case["method"]: case["result"] for case in expected["expected"]}
            if len(set(methods)) != len(methods) or not set(methods) <= set(original) or any(
                    case.get("result") not in ("passed", "failed", "skipped") or
                    (case.get("result") == "skipped" and original[case["method"]] != "skipped") or
                    (case.get("contexts") and case["contexts"] != [{"job": expected["id"], "method": case["method"], "scenario": expected["scenario"]}])
                    for case in cases):
                raise ValueError("No-verdict SDK job has unknown/invalid cases or inconsistent finite scenario context")
            remaining = original
            continue
        if len(set(methods)) != len(methods) or set(methods) != set(remaining):
            raise ValueError("Native attempt has unknown/missing/extra methods or unnecessary passing retry")
        failed = {}
        for case in cases:
            method = case["method"]
            if method.startswith(("DuoTests/", "FeelTests/")) and case.get("contexts") != [
                    {"job": expected["id"], "method": method, "scenario": expected["scenario"]}]:
                raise ValueError("Native prior attempt has inconsistent finite scenario context")
            result = case.get("result")
            if result == "failed" and remaining[method] == "passed":
                failed[method] = "passed"
            elif result != remaining[method]:
                raise ValueError("Native prior attempt has invalid result or new delegated skip")
        remaining = failed
    if not nonempty or remaining:
        raise ValueError("Native proof has missing/failed required cases; an empty retry is not proof")


def recorded_native_groups(recording):
    groups = []
    for attempt in recording["attempts"]:
        indexes = [item["jsonContent"] for item in attempt["sdkMetadata"]
                   if re.split(r"[\\/]", item["path"])[-1] == "index.json"]
        if len(indexes) > 1:
            raise ValueError("duplicate raw SDK indexes")
        if len(indexes) != 1:
            raise ValueError("Native attempt lacks actual SDK bundle execution identity")
        source = execution_identity(indexes[0].get("bundle"))
        sources = {execution_identity(case["databaseSource"]) for case in attempt["cases"] if case.get("databaseSource")}
        if len(sources) > 1:
            raise ValueError("Native attempt mixes database execution identities")
        if sources:
            source = next(iter(sources))
        devices = {case["deviceId"].lower() for case in attempt["cases"] if case.get("deviceId")}
        if len(devices) > 1:
            raise ValueError("One native execution mixes actual SDK device identities")
        device = next(iter(devices), "")
        if not attempt["cases"]:
            device = "empty:" + next(item["path"] for item in attempt["sdkMetadata"]
                                     if re.split(r"[\\/]", item["path"])[-1] == "index.json")
        identity = (source, device)
        prior = {}
        for case in attempt["cases"]:
            for other in case.get("rawOtherAttempts", []):
                prior_source = execution_identity(other.get("source"))
                prior_devices = {value["deviceId"].lower() for value in other["cases"] if value.get("deviceId")}
                if len(prior_devices) > 1:
                    raise ValueError("One prior execution mixes actual SDK device identities")
                matches = [group["identity"] for group in groups if group["identity"][0] == prior_source]
                prior_identity = (prior_source, next(iter(prior_devices), device))
                if not prior_devices and len(matches) == 1:
                    prior_identity = matches[0]
                if prior_identity in prior and prior[prior_identity]["cases"] != other["cases"]:
                    raise ValueError("Contradictory aliases of one native execution")
                prior[prior_identity] = other
        for prior_identity, other in prior.items():
            aliases = [group for group in groups if group["identity"] == prior_identity]
            if prior_identity == identity:
                reconcile_cases(attempt["cases"], other["cases"], "same-execution alias")
            elif aliases:
                reconcile_cases(aliases[0]["cases"], other["cases"], "prior-execution alias")
            else:
                groups.append(dict(other, identity=prior_identity, nativeJob=attempt.get("nativeJob", recording.get("nativeJob"))))
        if any(group["identity"] == identity for group in groups):
            raise ValueError("Duplicate actual native execution, not an independent retry")
        groups.append({"identity": identity, "cases": attempt["cases"], "nativeJob": attempt.get("nativeJob", recording.get("nativeJob"))})
    return groups


def attachment_alias(sdk_name, database_name):
    if sdk_name == database_name:
        return True
    decoded = re.sub(r"_\d+_[0-9A-F-]{36}(?=\.[^./\\]+$)", "", sdk_name, flags=re.I)
    if decoded != sdk_name:
        for original in (database_name, database_name.replace(":", "")):
            if decoded == original or decoded in {original + extension for extension in (".txt", ".json", ".png", ".jpg", ".jpeg")}:
                return True
    diagnostic = {"kXCTAttachmentLegacySnapshot": ("UI Snapshot", ""),
                  "kXCTAttachmentLegacySynthesizedEvent": ("Synthesized Event", ""),
                  "kXCTAttachmentScreenRecording": ("Screen Recording", ".mp4")}.get(database_name)
    if diagnostic is not None:
        prefix, extension = diagnostic
        return re.fullmatch(re.escape(prefix) + r" \d{4}-\d{2}-\d{2} at \d{2}\.\d{2}\.\d{2} [AP]M" +
                            re.escape(extension), sdk_name) is not None
    return False


def read_cases(root, allow_empty=False, *, sdk=None, databases=None, logs=None):
    cases = []
    sdk = sdk if sdk is not None else sdk_cases(root)
    databases = sorted(root.rglob("database.sqlite3")) if databases is None else sorted(databases)
    logs = native_logs(root) if logs is None else logs
    unreadable = []
    used_logs, groups, execution_starts = set(), {}, {}
    if sdk is not None:
        readable = []
        for database in databases:
            try:
                with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as connection:
                    began = connection.execute("SELECT MIN(startTime) FROM Activities").fetchone()[0]
                    execution_starts[str(database.relative_to(root))] = began if type(began) in (int, float) and math.isfinite(began) else None
                    connection.execute("SELECT r.rowid,t.identifier,r.result,r.duration FROM TestCaseRuns r JOIN TestCases t ON r.testCase_fk=t.rowid").fetchall()
            except sqlite3.DatabaseError as error:
                if not any(message in str(error).lower() for message in ("unsupported", "not supported", "no such table:", "no such column:", "no such collation:")):
                    raise
                unreadable.append({"source": str(database.relative_to(root)), "reason": str(error)})
            else:
                readable.append(database)
        databases = readable
    for database in databases:
        bundle = next((parent for parent in database.parents if parent.suffix == ".xcresult"), None)
        native_log = root / (bundle.stem + ".log") if bundle else root / "test.log"
        if not native_log.is_file() and len(databases) == 1:
            native_log = next(iter(logs), native_log)
        logged = log_cases(native_log, root, allow_unfinished=True) if native_log.is_file() else []
        if native_log.is_file():
            used_logs.add(native_log.resolve())
        group = []
        database_methods = []
        with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as connection:
            activity_rows = connection.execute(
                "SELECT rowid,parent_fk,testCaseRun_fk,title FROM Activities ORDER BY startTime,rowid"
            ).fetchall()
            parents = {row: parent for row, parent, _, _ in activity_rows}
            owners = {row: owner for row, _, owner, _ in activity_rows if owner is not None}

            def owner_of(row):
                trail = []
                visited = set()
                while row not in owners and row in parents:
                    if row in visited:
                        raise ValueError("Cycle in native activity ancestry")
                    visited.add(row)
                    trail.append(row)
                    row = parents[row]
                owner = owners.get(row)
                for child in trail:
                    owners[child] = owner
                return owner

            activity_groups = {}
            for row, _, _, title in activity_rows:
                activity_groups.setdefault(owner_of(row), []).append(title)
            attachment_groups = {}
            for activity, name, kind, uuid in connection.execute(
                "SELECT activity_fk,name,uniformTypeIdentifier,uuid FROM Attachments ORDER BY timestamp,rowid"
            ):
                attachment_groups.setdefault(owner_of(activity), []).append((name, kind, uuid))
            columns = {row[1] for row in connection.execute("PRAGMA table_info(Attachments)")}
            if "testIssue_fk" in columns:
                for name, kind, uuid, owner in connection.execute(
                    "SELECT a.name,a.uniformTypeIdentifier,a.uuid,i.testCaseRun_fk FROM Attachments a "
                    "JOIN TestIssues i ON a.testIssue_fk=i.rowid WHERE a.activity_fk IS NULL ORDER BY a.timestamp,a.rowid"
                ):
                    attachment_groups.setdefault(owner, []).append((name, kind, uuid))
            for run, method, result, seconds in connection.execute(
                "SELECT r.rowid,t.identifier,r.result,r.duration FROM TestCaseRuns r "
                "JOIN TestCases t ON r.testCase_fk=t.rowid ORDER BY r.rowid"
            ):
                database_methods.append(method)
                if result not in ("Success", "Failure", "Skipped"):
                    raise ValueError(f"Unknown native result: {result}")
                activities = activity_groups.get(run, [])
                attachments = attachment_groups.get(run, [])
                matching = [case for case in logged if case["method"] == method]
                if len(matching) > 1:
                    raise ValueError(f"Duplicate logged method in one raw attempt: {method}")
                titles = [title for title in activities if not title.startswith(CONTEXT)]
                contexts = [value for title in activities if (value := context(title)) is not None]
                if native_log.is_file() and len(matching) != 1:
                    raise ValueError(f"Missing corresponding logged native case: {method}")
                if matching:
                    partial = result == "Failure" and matching[0]["result"] == "unfinished"
                    if not partial and matching[0]["result"] != {"Success": "passed", "Failure": "failed", "Skipped": "skipped"}[result]:
                        raise ValueError(f"Inconsistent log/database result: {method}")
                    if not partial and abs(matching[0]["seconds"] - seconds) > 0.01:
                        raise ValueError(f"Inconsistent log/database duration: {method}")
                    if matching[0]["contexts"] != contexts and not (partial and contexts[:len(matching[0]["contexts"])] == matching[0]["contexts"]):
                        raise ValueError(f"Inconsistent log/database scenario contexts: {method}")
                    for select in (significant_activities, scene_titles):
                        expected, recorded = select(titles), select(matching[0]["activities"])
                        if expected != recorded and not (result == "Failure" and expected[:len(recorded)] == recorded):
                            raise ValueError(f"Inconsistent log/database ordered activities: {method}")
                    database_checks, log_checks = feel_checks(titles), feel_checks(matching[0]["activities"])
                    # Concurrent batched Feel checks have the same recorded names/counts, not a stable DB row order.
                    if not Counter(database_checks) <= Counter(log_checks) and not (
                            result == "Failure" and Counter(log_checks) <= Counter(database_checks)):
                        raise ValueError(f"Inconsistent log/database Feel checks: {method}")
                    # The modern database omits many batched Feel activities, but the native log keeps them.
                    if not partial:
                        titles = [title for title in titles if not title.startswith("Ouro Feel:")]
                        titles += [title for title in matching[0]["activities"] if title.startswith("Ouro Feel:")]
                group.append({
                    "method": method, "result": {"Success": "passed", "Failure": "failed", "Skipped": "skipped"}[result],
                    "seconds": seconds, "source": str(database.relative_to(root)), "run": run,
                    "contexts": contexts,
                    "logContexts": matching[0]["contexts"] if matching else None,
                    "logSource": str(native_log.relative_to(root)) if matching else None,
                    "activities": titles,
                    "attachments": [{"name": name, "type": kind, "uuid": uuid} for name, kind, uuid in attachments
                                    if name != "housesitter-native-context.json"],
                })
            if sorted(case["method"] for case in logged) != sorted(database_methods) and native_log.is_file() and not (
                    not database_methods and all(case["result"] == "unfinished" for case in logged)):
                raise ValueError("Extra/missing native cases between the database and raw log")
        groups[str(database.relative_to(root))] = group
        cases.extend(group)
    prior = []
    if sdk is not None and len(groups) > 1:
        indexes = [file for file in sdk[1] if file.name == "index.json"]
        if len(indexes) != 1:
            raise ValueError("Multiple raw database attempts need actual SDK bundle association")
        bundle_name = Path(read_json(indexes[0].read_text(encoding="utf-8"))["bundle"]).name
        selected = [source for source in groups if bundle_name in Path(source).parts]
        if len(selected) != 1:
            raise ValueError("Actual SDK bundle/database attempt association disagrees")
        cases = groups[selected[0]]
        prior = [{"source": source, "cases": values, "started_at": execution_starts[source]}
                 for source, values in groups.items() if source != selected[0]]
        prior.sort(key=lambda value: (value["started_at"] is not None, value["started_at"] or 0))
        current_start = execution_starts[selected[0]]
        if current_start is not None and any(value["started_at"] is not None and value["started_at"] > current_start for value in prior):
            raise ValueError("Actual SDK selected an older native database execution")
        contexts = {case["contexts"][0]["job"] for case in sdk[0] if case["contexts"]}
        if len(contexts) != 1:
            raise ValueError("Multiple database attempts need a finite actual SDK scenario inventory")
        validate_native_sequence(prior + [{"source": selected[0], "cases": cases}], native_expected(next(iter(contexts))))
    if not databases:
        for log in logs:
            cases.extend(log_cases(log, root, allow_unfinished=allow_empty and sdk is not None and not sdk[0]))
    if sdk is not None:
        actual, _ = sdk
        if databases:
            reconcile_cases(actual, cases, "database")
            for case in actual:
                previous = next(value for value in cases if value["method"] == case["method"])
                # XCTest synthesizes this failure description afresh for each API/export request.
                generated_ids = {item["uuid"] for item in case.get("sdkGeneratedDiagnostics", [])}
                required = [item for item in case["attachments"] if item["uuid"] not in generated_ids]
                if Counter(item["uuid"] for item in previous["attachments"]) != Counter(
                        item["uuid"] for item in required) or any(
                        not attachment_alias(item["name"], original["name"])
                        for item in required for original in previous["attachments"]
                        if item["uuid"] == original["uuid"]):
                    raise ValueError("Inconsistent SDK/database native attachments")
                case["databaseSource"] = previous["source"]
                case["databaseRun"] = previous["run"]
                case["databaseContexts"] = previous["contexts"]
                case["logContexts"] = previous.get("logContexts")
                case["logSource"] = previous.get("logSource")
                case["rawOtherAttempts"] = prior
        else:
            if logs:
                for log in logs:
                    logged = log_cases(log, root, allow_unfinished=True)
                    if not actual and allow_empty and all(case["result"] == "unfinished" for case in logged):
                        continue
                    reconcile_cases(actual, logged, "log")
                for case in actual:
                    previous = next(value for value in cases if value["method"] == case["method"])
                    case["logContexts"] = previous["contexts"]
                    case["logSource"] = previous["source"]
        cases = actual
        for case in cases:
            case["unreadableDatabases"] = unreadable
    if databases:
        for log in logs:
            if log.resolve() not in used_logs:
                reconcile_cases(cases, log_cases(log, root, allow_unfinished=True), "extra native log")
    if not cases:
        if allow_empty and sdk is not None and not sdk[0]:
            return []
        raise ValueError("No completed native cases; a no-test retry is not proof")
    return cases


def png_metadata(data):
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Not a PNG recording")
    offset = 8
    header = None
    palette = None
    compressed = bytearray()
    ended = False
    idat_ended = False
    while offset < len(data):
        if len(data) - offset < 12:
            raise ValueError("Truncated PNG chunk")
        length, kind = struct.unpack(">I4s", data[offset:offset + 8])
        end = offset + 12 + length
        if end > len(data):
            raise ValueError("Truncated PNG payload")
        payload = data[offset + 8:end - 4]
        crc = struct.unpack(">I", data[end - 4:end])[0]
        if zlib.crc32(kind + payload) & 0xffffffff != crc:
            raise ValueError("Invalid PNG chunk checksum")
        if header is None and kind != b"IHDR":
            raise ValueError("PNG must begin with IHDR")
        if kind == b"IHDR":
            if header is not None or length != 13:
                raise ValueError("Invalid/duplicate PNG header")
            header = struct.unpack(">IIBBBBB", payload)
        elif kind == b"PLTE":
            if palette is not None or compressed or not length or length % 3 or length > 768:
                raise ValueError("Invalid PNG palette")
            palette = payload
        elif kind == b"IDAT":
            if idat_ended or not length:
                raise ValueError("Invalid PNG image data")
            compressed.extend(payload)
        elif kind == b"IEND":
            if length or end != len(data):
                raise ValueError("Invalid PNG end/trailing data")
            ended = True
        elif kind[:1].isupper():
            raise ValueError(f"Unknown critical PNG chunk: {kind!r}")
        if compressed and kind not in (b"IDAT", b"IEND"):
            idat_ended = True
        offset = end
    if not header or not ended or not compressed:
        raise ValueError("PNG has no complete recorded image")
    width, height, depth, colour, compression, filtering, interlace = header
    depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
    if not width or not height or width * height > 20_000_000 or depth not in depths.get(colour, ()) or compression or filtering or interlace not in (0, 1):
        raise ValueError("Invalid/oversized PNG image format")
    if colour == 3 and (palette is None or len(palette) // 3 > 2 ** depth):
        raise ValueError("Indexed PNG lacks a valid palette")
    if palette is not None and colour in (0, 4):
        raise ValueError("Greyscale PNG cannot have a palette")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colour]
    passes = [(0, 0, 1, 1)] if not interlace else [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
    rows = []
    pass_rows = []
    for x, y, dx, dy in passes:
        pass_width = max(0, (width - x + dx - 1) // dx)
        pass_height = max(0, (height - y + dy - 1) // dy)
        if pass_width:
            row_size = 1 + (pass_width * depth * channels + 7) // 8
            rows.extend([row_size] * pass_height)
            pass_rows.append((pass_width, pass_height, row_size))
    expected = sum(rows)
    decoder = zlib.decompressobj()
    image = decoder.decompress(compressed, expected + 1)
    if len(image) != expected or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
        raise ValueError("PNG image data does not match its dimensions")
    offset = 0
    for row_size in rows:
        if image[offset] > 4:
            raise ValueError("Invalid PNG scanline filter")
        offset += row_size
    if colour == 3:
        offset = 0
        for pass_width, pass_height, row_size in pass_rows:
            previous = bytearray(row_size - 1)
            for _ in range(pass_height):
                filtering = image[offset]
                row = bytearray(image[offset + 1:offset + row_size])
                for index in range(len(row)):
                    left = row[index - 1] if index else 0
                    above = previous[index]
                    corner = previous[index - 1] if index else 0
                    if filtering == 1:
                        predictor = left
                    elif filtering == 2:
                        predictor = above
                    elif filtering == 3:
                        predictor = (left + above) // 2
                    elif filtering == 4:
                        estimate = left + above - corner
                        distances = [abs(estimate - value) for value in (left, above, corner)]
                        predictor = (left, above, corner)[distances.index(min(distances))]
                    else:
                        predictor = 0
                    row[index] = (row[index] + predictor) & 255
                for pixel in range(pass_width):
                    bit = pixel * depth
                    value = (row[bit // 8] >> (8 - depth - bit % 8)) & ((1 << depth) - 1)
                    if value >= len(palette) // 3:
                        raise ValueError("Indexed PNG sample is outside its palette")
                previous = row
                offset += row_size
    return {"width": width, "height": height, "validation": "png-decoded"}


def movie_metadata(data):
    def atoms(start, end, quicktime_terminator=False):
        result = []
        offset = start
        while offset < end:
            # QuickTime visual descriptions may terminate their extension list with a 32-bit zero.
            if quicktime_terminator and end - offset == 4 and data[offset:end] == b"\x00" * 4:
                break
            if end - offset < 8:
                raise ValueError("Truncated MP4 atom")
            size, kind = struct.unpack(">I4s", data[offset:offset + 8])
            header = 8
            if size == 1:
                if end - offset < 16:
                    raise ValueError("Truncated extended MP4 atom")
                size = struct.unpack(">Q", data[offset + 8:offset + 16])[0]
                header = 16
            elif size == 0:
                size = end - offset
            if size < header or offset + size > end:
                raise ValueError("Invalid MP4 atom size")
            result.append((kind, offset + header, offset + size))
            offset += size
        return result

    def one(boxes, kind):
        matching = [(start, end) for name, start, end in boxes if name == kind]
        if len(matching) != 1:
            raise ValueError(f"MP4 needs exactly one {kind.decode()} box")
        return matching[0]

    def payload(boxes, kind):
        start, end = one(boxes, kind)
        return data[start:end]

    def timed(header, kind):
        if not header or header[0] not in (0, 1) or len(header) < ({b"mvhd": (100, 112), b"mdhd": (24, 36)}[kind][header[0]]):
            raise ValueError("Invalid MP4 timed header")
        scale_at, duration_at, duration_size = (12, 16, 4) if header[0] == 0 else (20, 24, 8)
        if len(header) < duration_at + duration_size:
            raise ValueError("Truncated MP4 timed header")
        scale = int.from_bytes(header[scale_at:scale_at + 4], "big")
        duration = int.from_bytes(header[duration_at:duration_at + duration_size], "big")
        if scale <= 0 or duration <= 0:
            raise ValueError("Invalid MP4 time scale/duration")
        return duration / scale

    def table(boxes, kind, width):
        body = payload(boxes, kind)
        if len(body) < 8 or body[:4] != b"\x00" * 4:
            raise ValueError(f"Invalid MP4 {kind.decode()} table")
        count = int.from_bytes(body[4:8], "big")
        if not count or count > 5_000_000 or len(body) != 8 + count * width:
            raise ValueError(f"Truncated/empty MP4 {kind.decode()} table")
        return [body[8 + index * width:8 + (index + 1) * width] for index in range(count)]

    top = atoms(0, len(data))
    if not top or top[0][0] != b"ftyp":
        raise ValueError("MP4 needs its file type before media")
    media = [(start, end) for kind, start, end in top if kind == b"mdat" and end > start]
    if not media:
        raise ValueError("MP4 has no media payload")
    moov = atoms(*one(top, b"moov"))
    seconds = timed(payload(moov, b"mvhd"), b"mvhd")
    tracks = []
    for kind, start, end in moov:
        if kind != b"trak":
            continue
        track = atoms(start, end)
        mdia = atoms(*one(track, b"mdia"))
        handler = payload(mdia, b"hdlr")
        if len(handler) < 12:
            raise ValueError("Truncated MP4 media handler")
        if handler[8:12] != b"vide":
            continue
        timed(payload(mdia, b"mdhd"), b"mdhd")
        tkhd = payload(track, b"tkhd")
        id_at = 12 if tkhd and tkhd[0] == 0 else 20
        if not tkhd or tkhd[0] not in (0, 1) or len(tkhd) < (84, 96)[tkhd[0]]:
            raise ValueError("Invalid MP4 video track header")
        track_id = int.from_bytes(tkhd[id_at:id_at + 4], "big")
        minf = atoms(*one(mdia, b"minf"))
        dinf = atoms(*one(minf, b"dinf"))
        dref = payload(dinf, b"dref")
        if len(dref) < 8 or dref[:8] != b"\x00\x00\x00\x00\x00\x00\x00\x01":
            raise ValueError("MP4 must use one self-contained data reference")
        references = atoms(one(dinf, b"dref")[0] + 8, one(dinf, b"dref")[1])
        if len(references) != 1 or references[0][0] not in (b"url ", b"alis") or data[references[0][1]:references[0][2]] != b"\x00\x00\x00\x01":
            raise ValueError("External MP4 data references are not allowed")
        stbl = atoms(*one(minf, b"stbl"))
        description = payload(stbl, b"stsd")
        if len(description) < 8 or description[:8] != b"\x00\x00\x00\x00\x00\x00\x00\x01":
            raise ValueError("MP4 must describe one recorded H.264 video codec")
        entries = atoms(one(stbl, b"stsd")[0] + 8, one(stbl, b"stsd")[1])
        if len(entries) != 1 or entries[0][0] != b"avc1":
            raise ValueError("Missing/unsupported MP4 H.264 codec description")
        entry_start, entry_end = entries[0][1:]
        entry = data[entry_start:entry_end]
        if len(entry) < 78 or entry[6:8] != b"\x00\x01":
            raise ValueError("Truncated/external MP4 visual sample description")
        width, height = struct.unpack(">HH", entry[24:28])
        configuration = payload(atoms(entry_start + 78, entry_end, quicktime_terminator=True), b"avcC")
        if len(configuration) < 7 or configuration[0] != 1 or (configuration[4] & 3) == 2:
            raise ValueError("Invalid MP4 AVC configuration")
        nal_length = (configuration[4] & 3) + 1
        at = 6
        sps_count = configuration[5] & 31
        if not sps_count:
            raise ValueError("Missing MP4 AVC sequence parameters")
        for parameter_type, count in ((7, sps_count), (8, None)):
            if count is None:
                if at >= len(configuration):
                    raise ValueError("Missing MP4 AVC picture parameters")
                count, at = configuration[at], at + 1
                if not count:
                    raise ValueError("Missing MP4 AVC picture parameters")
            for _ in range(count):
                if at + 2 > len(configuration):
                    raise ValueError("Truncated MP4 AVC parameters")
                length = int.from_bytes(configuration[at:at + 2], "big")
                at += 2
                if not length or at + length > len(configuration) or configuration[at] & 31 != parameter_type:
                    raise ValueError("Invalid MP4 AVC parameter payload")
                at += length
        sizes_body = payload(stbl, b"stsz")
        if len(sizes_body) < 12 or sizes_body[:4] != b"\x00" * 4:
            raise ValueError("Invalid MP4 sample sizes")
        fixed_size, sample_count = struct.unpack(">II", sizes_body[4:12])
        if not sample_count or sample_count > 5_000_000 or len(sizes_body) != 12 + (0 if fixed_size else sample_count * 4):
            raise ValueError("Truncated/empty MP4 sample sizes")
        sizes = [fixed_size] * sample_count if fixed_size else list(struct.unpack(f">{sample_count}I", sizes_body[12:]))
        timings = [struct.unpack(">II", row) for row in table(stbl, b"stts", 8)]
        if sum(count for count, _ in timings) != sample_count or any(not count or not delta for count, delta in timings):
            raise ValueError("MP4 sample timing/count mismatch")
        chunks = [struct.unpack(">III", row) for row in table(stbl, b"stsc", 12)]
        offset_kind = b"stco" if any(name == b"stco" for name, _, _ in stbl) else b"co64"
        offsets = [int.from_bytes(row, "big") for row in table(stbl, offset_kind, 4 if offset_kind == b"stco" else 8)]
        if any(name == b"stco" for name, _, _ in stbl) and any(name == b"co64" for name, _, _ in stbl):
            raise ValueError("Duplicate MP4 chunk-offset tables")
        if chunks[0][0] != 1 or any(not per_chunk or description_id != 1 or first > len(offsets) for first, per_chunk, description_id in chunks) or any(a[0] >= b[0] for a, b in zip(chunks, chunks[1:])):
            raise ValueError("Invalid MP4 sample-to-chunk mapping")
        sample, mapping = 0, 0
        extents = []
        for number, offset in enumerate(offsets, 1):
            while mapping + 1 < len(chunks) and chunks[mapping + 1][0] <= number:
                mapping += 1
            chunk_start = offset
            for _ in range(chunks[mapping][1]):
                if sample >= sample_count or not sizes[sample]:
                    raise ValueError("MP4 sample count/size mismatch")
                end = offset + sizes[sample]
                if not any(start <= offset < end <= media_end for start, media_end in media):
                    raise ValueError("MP4 sample offset/size is outside media payload")
                at, picture = offset, False
                while at < end:
                    if at + nal_length >= end:
                        raise ValueError("Truncated MP4 AVC sample")
                    length = int.from_bytes(data[at:at + nal_length], "big")
                    at += nal_length
                    if not length or at + length > end or data[at] & 128 or not 1 <= (data[at] & 31) <= 23:
                        raise ValueError("Malformed MP4 AVC sample payload")
                    picture |= 1 <= (data[at] & 31) <= 5
                    at += length
                if not picture:
                    raise ValueError("MP4 video sample has no coded picture")
                offset, sample = end, sample + 1
            extents.append((chunk_start, offset))
        if sample != sample_count or any(left[1] > right[0] for left, right in zip(sorted(extents), sorted(extents)[1:])):
            raise ValueError("MP4 overlapping/missing video samples")
        if not track_id or not width or not height or width * height > 20_000_000:
            raise ValueError("MP4 has no valid video dimensions/track identity")
        tracks.append({"id": track_id, "codec": "avc1", "samples": sample_count, "width": width, "height": height})
    if not tracks or len({track["id"] for track in tracks}) != len(tracks):
        raise ValueError("MP4 has no distinct recorded video tracks")
    return {"movie": True, "seconds": seconds, "samples": sum(track["samples"] for track in tracks),
            "mediaBytes": sum(end - start for start, end in media), "videoTracks": tracks}


def decode_movie(file, metadata, digest):
    if sys.platform != "darwin" or os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        return {"status": "unverified", "reason": "Full AVFoundation decode requires standard GitHub-hosted macOS; structure is not playable-video proof."}
    adapter = Path(__file__).with_name("native-movie.swift").resolve()
    with tempfile.TemporaryDirectory(prefix=".native-movie-", dir=Path.cwd()) as cache:
        try:
            result = subprocess.run(["/usr/bin/swift", "-module-cache-path", cache, str(adapter), str(file.resolve()), digest],
                                    capture_output=True, text=True, timeout=180, check=False)
        except subprocess.TimeoutExpired as error:
            raise ValueError("Hosted AVFoundation movie decode timed out") from error
    if result.returncode:
        raise ValueError("Hosted AVFoundation movie decode failed: " + result.stderr[-500:])
    proof = read_json(result.stdout)
    if isinstance(proof, dict):
        proof["adapterSha256"] = hashlib.sha256(adapter.read_bytes()).hexdigest()
    return validate_movie_decode(proof, metadata, digest)


def validate_movie_decode(proof, metadata, digest):
    tracks = proof.get("tracks") if isinstance(proof, dict) else None
    if not isinstance(tracks, list) or any(not isinstance(track, dict) or any(type(track.get(key)) is not int for key in ("id", "frames", "width", "height", "distinctFrames")) or not 2 <= track["distinctFrames"] <= track["frames"] for track in tracks):
        raise ValueError("Hosted AVFoundation proof has no completely decoded changing video")
    expected = [{"id": track["id"], "frames": track["samples"], "width": track["width"], "height": track["height"]} for track in metadata["videoTracks"]]
    actual = [{key: track[key] for key in ("id", "frames", "width", "height")} for track in tracks]
    adapter = Path(__file__).with_name("native-movie.swift").resolve()
    if proof.get("status") != "completed" or proof.get("decoder") != "AVFoundation" or proof.get("sha256") != digest or sorted(actual, key=lambda track: track["id"]) != sorted(expected, key=lambda track: track["id"]) or type(proof.get("seconds")) not in (int, float) or abs(proof["seconds"] - metadata["seconds"]) > 0.05 or proof.get("adapterSha256") != hashlib.sha256(adapter.read_bytes()).hexdigest():
        raise ValueError("Hosted AVFoundation proof does not match the original movie's digest/tracks/duration")
    return proof


def artifacts(roots):
    result = []
    physical_files = set()
    movies = [file for root in roots for file in root.rglob("midnight-every-mac-well.mp4") if file.is_file()]
    decoders = [(index, root, file) for index, root in enumerate(roots)
                for file in root.rglob("native-movie-decoded.json") if file.is_file()] if movies else []
    if decoders and (len(decoders) != 1 or len(movies) != 1):
        raise ValueError("The native movie needs one unambiguous recorded decoder result")
    decoder = None
    if decoders:
        index, root, file = decoders[0]
        raw = file.read_bytes()
        text = raw.decode("utf-8")
        decoder = {"name": file.name, "path": str(file.relative_to(root)), "root": index,
                   "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                   "textContent": text, "jsonContent": read_json(text), "validation": "json-parsed"}
    for index, root in enumerate(roots):
        sdk = sdk_cases(root)
        metadata = {file.resolve() for file in sdk[1]} if sdk is not None else set()
        exported = {}
        manifest_methods = set()
        for manifest in root.rglob("manifest.json"):
            records = read_json(manifest.read_text(encoding="utf-8"))
            if not isinstance(records, list):
                raise ValueError(f"Malformed exported attachment manifest: {manifest.name}")
            for record in records:
                if not isinstance(record, dict) or not isinstance(record.get("attachments"), list):
                    raise ValueError("Malformed exported attachment association")
                method = record.get("testIdentifier", record.get("testName"))
                if sdk is not None and method not in {case["method"] for case in sdk[0]}:
                    raise ValueError("Exported attachment has foreign SDK method")
                if sdk is not None and method in manifest_methods:
                    raise ValueError("Duplicate SDK manifest method association")
                manifest_methods.add(method)
                for attachment in record["attachments"]:
                    if not isinstance(attachment, dict) or not isinstance(attachment.get("suggestedHumanReadableName"), str):
                        raise ValueError("Malformed exported native attachment")
                    filename = attachment.get("exportedFileName")
                    if not isinstance(filename, str) or Path(filename).name != filename or filename in (".", ".."):
                        raise ValueError("Exported attachment must have one relative filename")
                    file = manifest.parent / filename
                    if not file.is_file():
                        raise ValueError(f"Missing exported attachment: {file.name}")
                    if file.resolve() in exported:
                        raise ValueError(f"Duplicate exported attachment identity: {file.name}")
                    group = re.search(r"_\d+_([0-9A-F-]{36})(?=\.)", attachment["suggestedHumanReadableName"])
                    exported[file.resolve()] = {
                        "name": re.sub(r"_\d+_[0-9A-F-]{36}(?=\.)", "", attachment["suggestedHumanReadableName"]),
                        "method": method,
                        "group": group[1] if group else None,
                    }
        if sdk is not None:
            clean = lambda name: re.sub(r"_\d+_[0-9A-F-]{36}(?=\.)", "", name)
            expected = []
            for case in sdk[0]:
                for attachment in case["sdkAttachments"]:
                    name = clean(attachment["name"])
                    # SDK screenshot names can omit the PNG extension added by its export manifest.
                    if not any(item["method"] == case["method"] and item["name"] == name for item in exported.values()) and any(
                            item["method"] == case["method"] and item["name"] == name + ".png" for item in exported.values()):
                        name += ".png"
                    expected.append((case["method"], name))
            expected.sort()
            actual = sorted((item["method"], item["name"]) for item in exported.values())
            if actual != expected:
                raise ValueError("Missing/extra/inconsistent SDK native attachment exports")
        for file in sorted(root.rglob("*")):
            if not file.is_file() or file.suffix.lower() not in (".png", ".mp4", ".json", ".txt"):
                continue
            if file.name == "manifest.json" or file.name.endswith(".owned.json") or file.name == "simulator-owned.json" or file.resolve() in metadata or (
                    decoders and file.resolve() == decoders[0][2].resolve()):
                continue
            if file.resolve() in physical_files:
                raise ValueError(f"Duplicate physical recording across roots: {file.name}")
            physical_files.add(file.resolve())
            data = file.read_bytes()
            item = {"path": str(file.relative_to(root)), "root": index, "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "name": exported.get(file.resolve(), {}).get("name", file.name),
                    "method": exported.get(file.resolve(), {}).get("method"),
                    "group": exported.get(file.resolve(), {}).get("group")}
            if file.suffix.lower() == ".png":
                item.update(png_metadata(data))
            elif file.suffix.lower() == ".mp4":
                if len(data) < 12 or data[4:8] != b"ftyp":
                    raise ValueError(f"Not an MP4 recording: {file.name}")
                item.update(movie_metadata(data))
                if decoder is not None and file.name == "midnight-every-mac-well.mp4":
                    item["decode"] = validate_movie_decode(decoder["jsonContent"], item, item["sha256"])
                    item["decodeSource"] = decoder
                else:
                    item["decode"] = decode_movie(file, item, item["sha256"])
                item["validation"] = "mp4-decoded" if item["decode"]["status"] == "completed" else "mp4-structured"
            elif file.suffix.lower() == ".json":
                item["textContent"] = data.decode("utf-8")
                item["jsonContent"] = read_json(item["textContent"])
                item["validation"] = "json-parsed"
                if item["name"] == "housesitter-native-context.json":
                    item["context"] = item["jsonContent"]
            else:
                item["textContent"] = data.decode("utf-8")
                item["validation"] = "text-decoded"
            result.append(item)
    return result


def read(job, roots):
    if not roots or any(not root.is_dir() for root in roots):
        raise ValueError("Every recording/attachment directory must exist")
    folders = sdk_folders(roots[0])
    if len(folders) > 1:
        if len(roots) != 1:
            raise ValueError("Multiple SDK attempts require their separately associated artifact roots")
        leaves = [folder.parent for folder in folders]
        if any(left == right or left in right.parents or right in left.parents
               for index, left in enumerate(leaves) for right in leaves[index + 1:]):
            raise ValueError("Overlapping SDK attempt recording roots")
        attempts = []
        for leaf in leaves:
            attempt = read(job, [leaf])
            prefix = str(leaf.relative_to(roots[0]))
            prefix_attempt(attempt, prefix)
            starts = [activity["startTime"] for item in attempt["sdkMetadata"]
                      for run in item["jsonContent"].get("testRuns", []) for activity in run.get("activities", [])
                      if type(activity.get("startTime")) in (int, float) and math.isfinite(activity["startTime"])]
            if attempt["cases"] and not starts:
                raise ValueError("Multiple SDK attempts lack actual activity execution timestamps")
            attempt["executionStartedAt"] = min(starts) if starts else None
            attempts.append(attempt)
        attempts.sort(key=lambda value: (value["executionStartedAt"] is not None, value["executionStartedAt"] or 0))
        starts = [attempt["executionStartedAt"] for attempt in attempts if attempt["cases"]]
        if len(set(starts)) != len(starts):
            raise ValueError("Ambiguous actual SDK execution order")
        for file in roots[0].rglob("*.log"):
            relative = str(file.relative_to(roots[0]))
            if any(item["path"] == relative for attempt in attempts for item in attempt["rawLogs"]) or any(
                    part.endswith(".xcresult") for part in file.relative_to(roots[0]).parts):
                continue
            attach_outer_log(attempts, raw_evidence_file(file, roots[0]))
        databases = list(roots[0].rglob("database.sqlite3"))
        selected, used_databases = [], set()
        for attempt in attempts:
            indexes = [item for item in attempt["sdkMetadata"] if Path(item["path"]).name == "index.json"]
            if len(indexes) != 1:
                raise ValueError("Every SDK execution needs its actual single bundle index")
            bundle_name = Path(indexes[0]["jsonContent"]["bundle"]).name
            associated = [file for file in databases if any(
                parent.name == bundle_name and parent.suffix == ".xcresult" for parent in file.parents)]
            if any(file in used_databases for file in associated):
                raise ValueError("Raw native database has ambiguous SDK execution association")
            used_databases.update(associated)
            selected.append(associated)
        if used_databases != set(databases):
            raise ValueError("Raw native database lacks an actual SDK execution association")
        native = set(native_logs(roots[0]))
        for attempt, associated in zip(attempts, selected):
            if not associated:
                continue
            logs = [roots[0] / item["path"] for item in attempt["rawLogs"] if roots[0] / item["path"] in native]
            attempt["cases"] = read_cases(roots[0], allow_empty=True,
                sdk=(attempt["cases"], [roots[0] / item["path"] for item in attempt["sdkMetadata"]]),
                databases=associated, logs=logs)
        for file in roots[0].rglob("*"):
            if not file.is_file() or any(leaf in file.parents for leaf in leaves):
                continue
            relative = file.relative_to(roots[0])
            if any(part.endswith(".xcresult") for part in relative.parts):
                continue
            if file.name.endswith(".owned.json") or relative == Path("simulator-owned.json"):
                continue
            if file.suffix.lower() in (".png", ".mp4", ".json", ".txt"):
                raise ValueError("Root attachment lacks an actual SDK execution association: " + str(relative))
        result = {"job": job, "attempts": attempts, "ownedLedgers": read_owned_ledgers(roots),
                  "note": "Every SDK attempt retained at its full artifact-root path; supply actual REST job/run and producer evidence."}
        return result
    sdk = sdk_cases(roots[0])
    metadata = [{"path": str(file.relative_to(roots[0])), "root": 0, "bytes": file.stat().st_size,
                 "sha256": hashlib.sha256(file.read_bytes()).hexdigest(), "textContent": file.read_bytes().decode("utf-8"),
                 "jsonContent": read_json(file.read_bytes().decode("utf-8"))}
                for file in sdk[1]] if sdk is not None else []
    cases = read_cases(roots[0], allow_empty=True)
    logs = []
    for file in sorted(set(roots[0].rglob("*.log")) | set(native_logs(roots[0]))):
        data = file.read_bytes()
        item = {"path": str(file.relative_to(roots[0])), "root": 0, "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(), "textContent": data.decode("utf-8")}
        sources = {case["databaseSource"] for case in cases if case.get("logSource") == item["path"] and case.get("databaseSource")}
        sources.update(other["source"] for case in cases for other in case.get("rawOtherAttempts", [])
                       if any(value.get("logSource") == item["path"] for value in other["cases"]))
        if len(sources) > 1:
            raise ValueError("Native log has ambiguous actual database attempt association")
        if sources:
            item["databaseSource"] = next(iter(sources))
        logs.append(item)
    files = artifacts(roots)
    if sdk is not None:
        for case in cases:
            for attachment in case["attachments"]:
                name = re.sub(r"_\d+_[0-9A-F-]{36}(?=\.)", "", attachment["name"])
                if attachment["type"] is None and any(
                        artifact["method"] == case["method"] and artifact["name"] in (name, name + ".png") and
                        artifact["validation"] == "png-decoded" for artifact in files):
                    attachment["type"] = "public.png"
    ledgers = read_owned_ledgers(roots)
    if ledgers:
        try:
            devices = sdk_attempt_uids({"cases": cases, "sdkMetadata": metadata, "artifacts": files, "rawLogs": logs})
            created = {owned_uid(item["udid"]) for envelope in ledgers if not envelope["diagnostics"]
                       for item in envelope["ledger"]["created"]}
            if not devices <= created:
                raise ValueError("Owned shutdown actual SDK UID is absent from actual creations")
        except ValueError as error:
            for envelope in ledgers:
                envelope["diagnostics"].append(str(error))
    return {"job": job, "cases": cases, "artifacts": files,
            "sdkMetadata": metadata, "rawLogs": logs, "ownedLedgers": ledgers,
            "note": "Raw attempt. Supply hosted duration, producer and owned shutdown evidence before verification."}


def native_rest(path):
    result = subprocess.run(["gh", "api", path], capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise ValueError(f"Actual native REST read failed ({result.returncode}): {result.stderr.strip()}")
    return read_json(result.stdout)


def current_rest_jobs(repository, run, ask=native_rest):
    jobs, ids, total = [], set(), None
    page = 1
    while total is None or len(jobs) < total:
        payload = ask(f"repos/{repository}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100&page={page}")
        values, count = payload.get("jobs"), payload.get("total_count")
        if not isinstance(values, list) or type(count) is not int or count < 0 or (total is not None and count != total):
            raise ValueError("Actual native REST job pagination is malformed or changed during collection")
        total = count
        for job in values:
            if not isinstance(job, dict) or type(job.get("id")) is not int or job["id"] <= 0 or job["id"] in ids or (
                    job.get("run_id") != run["id"] or job.get("run_attempt") != run["run_attempt"] or job.get("head_sha") != run["head_sha"]):
                raise ValueError("Actual native REST job pagination duplicates or mixes source/run/attempts")
            ids.add(job["id"])
            jobs.append(job)
        if len(jobs) > total or len(values) > 100 or (len(jobs) < total and len(values) != 100):
            raise ValueError("Actual native REST job pagination omitted required jobs")
        page += 1
    return jobs


def actual_job_seconds(job, *, success=True):
    try:
        seconds = (datetime.fromisoformat(job["completed_at"].replace("Z", "+00:00")) -
                   datetime.fromisoformat(job["started_at"].replace("Z", "+00:00"))).total_seconds()
    except (KeyError, TypeError, ValueError, AttributeError) as error:
        raise ValueError("Native evidence lacks actual complete REST job timestamps") from error
    if job.get("status") != "completed" or (success and job.get("conclusion") != "success") or not 0 < seconds < 600:
        raise ValueError("Every executed native/builder job must actually finish below ten minutes")
    return seconds


def raw_evidence_file(file, root):
    raw = file.read_bytes()
    return {"path": str(file.relative_to(root)), "root": 0, "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(), "textContent": raw.decode("utf-8")}


def prefix_attempt(attempt, prefix):
    for field in ("sdkMetadata", "artifacts", "rawLogs", "ownedLedgers"):
        for item in attempt.get(field, []):
            item["path"] = str(Path(prefix) / item["path"])
            if item.get("decodeSource"):
                item["decodeSource"]["path"] = str(Path(prefix) / item["decodeSource"]["path"])

    def prefix_case(case):
        for field in ("source", "databaseSource", "logSource"):
            if case.get(field):
                case[field] = str(Path(prefix) / case[field])
        for other in case.get("rawOtherAttempts", []):
            other["source"] = str(Path(prefix) / other["source"])
            for value in other["cases"]:
                prefix_case(value)
    for case in attempt["cases"]:
        prefix_case(case)


def attach_outer_log(attempts, log):
    text = log["textContent"]
    indexes = [(attempt, item["jsonContent"]) for attempt in attempts for item in attempt["sdkMetadata"]
               if Path(item["path"]).name == "index.json"]
    ends = [read_json(line[len("Native fixture: "):]) for line in text.splitlines() if line.startswith("Native fixture: ")]
    if ends:
        matching = [attempt for attempt, index in indexes if all(
            end.get("metadata") == index.get("metadata") and owned_uid(end.get("udid")) in sdk_attempt_uids(attempt) for end in ends)]
    elif logged_cases(text, log["path"], allow_unfinished=True):
        def log_stem(bundle):
            stem = Path(bundle).stem
            return "test" if stem in ("duo", "feel") else re.sub("^feel-attempt-", "test-attempt-", stem)
        matching = [attempt for attempt, index in indexes if log_stem(index.get("bundle", "")) == Path(log["path"]).stem]
    else:
        parent = Path(log["path"]).parent
        matching = [attempt for attempt, _ in indexes if any(
            parent in Path(item["path"]).parents for item in attempt["sdkMetadata"])]
        if len(matching) > 1:
            matching = [matching[-1]]
    if len(matching) != 1:
        raise ValueError("Root raw log lacks an unambiguous actual SDK execution association: " + log["path"])
    matching[0]["rawLogs"].append(log)


def ci_recordings(root, ask=native_rest):
    repository, run_id, attempt_number, revision = (os.environ.get(key) for key in
        ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_SHA"))
    if repository != "ourostack/housesitter" or not run_id or not run_id.isdigit() or not attempt_number or not attempt_number.isdigit() or (
            not revision or not re.fullmatch("[0-9a-f]{40}", revision)):
        raise ValueError("Complete native evidence needs this workflow's actual source/run/attempt context")
    run = ask(f"repos/{repository}/actions/runs/{run_id}/attempts/{attempt_number}")
    if run.get("id") != int(run_id) or run.get("run_attempt") != int(attempt_number) or run.get("repository", {}).get("full_name") != repository:
        raise ValueError("Actual REST run disagrees with the evidence collector's run/attempt")
    commit = ask(f"repos/{repository}/git/commits/{revision}")
    commit = {key: commit.get(key) for key in ("sha", "tree", "parents")}
    event = {"name": os.environ.get("GITHUB_EVENT_NAME")}
    if event["name"] == "pull_request":
        payload = read_json(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))["pull_request"]
        event.update(head=payload["head"]["sha"], base=payload["base"]["sha"], merge=payload["merge_commit_sha"])
    source = {"run": run, "sourceCommit": commit, "sourceEvent": event}
    if tested_revision(source) != revision:
        raise ValueError("The actual tested Git commit is not the collector's checkout")
    jobs = current_rest_jobs(repository, run, ask)
    plan = read_json((Path(__file__).resolve().parent.parent / "app" / "UITests" / "NativeCases.json").read_text(encoding="utf-8"))["jobs"]
    planned = {value["id"]: value for value in plan}
    leaves = {name: {} for name in planned}
    builders = {}
    for job in jobs:
        parts = job.get("name", "").split(" / ")
        if parts in [["build-" + profile] for profile in ("app", "duo", "feel")] or (
                len(parts) == 2 and parts[0] == "app" and parts[1] in ("build-app", "build-duo", "build-feel")):
            profile = parts[-1][6:]
            if profile in builders:
                raise ValueError("Actual REST metadata has duplicate native profile builders")
            actual_job_seconds(job)
            builders[profile] = job
        matches = [match[1] for part in parts if (match := re.fullmatch(r"Native \(([^()]+)\)", part))]
        if not matches:
            continue
        if len(matches) != 1 or matches[0] not in planned:
            raise ValueError("Actual REST metadata contains an unplanned native leaf")
        leaf = matches[0]
        try:
            role, _ = native_job_context(job, leaf)
        except ValueError:
            if job.get("status") == "completed" and job.get("conclusion") == "skipped" and (
                    job.get("runner_id") in (None, 0)) and job.get("steps") == []:
                continue
            if any(label in ("macos-26", "xcode-27", "self-hosted") for label in job.get("labels", [])):
                raise ValueError("Actual REST metadata contains an unrecognized native child job")
            continue
        if role in leaves[leaf]:
            raise ValueError("Actual REST metadata has duplicate native child jobs")
        leaves[leaf][role] = job
    if set(builders) != {"app", "duo", "feel"}:
        raise ValueError("Actual REST metadata lacks the three native builders")
    build_evidence = {}
    for profile, job in builders.items():
        folder = root / ("native-build-" + profile)
        card = read_json((folder / "source.json").read_text(encoding="utf-8"))
        if card.get("revision") != revision:
            raise ValueError("The compiled native profile belongs to another tested revision")
        files = [raw_evidence_file(folder / name, root) for name in ("source.json", "build.log")]
        if profile == "app":
            files += [raw_evidence_file(folder / name, root) for name in ("producer-tests.tap", "core-tests.log", "sealed-fixture.json")]
            tap = next(value["textContent"] for value in files if value["path"].endswith("producer-tests.tap"))
            counts = {key: int(value) for key, value in re.findall(r"^# (tests|pass|fail|skipped) (\d+)$", tap, re.M)}
            if counts.get("tests", 0) <= 0 or counts.get("pass") != counts["tests"] or counts.get("fail") != 0 or counts.get("skipped") != 0:
                raise ValueError("The genuine Node-to-phone producer did not pass every case")
            if not any(step.get("name") == "The core and actual Node-to-phone producer, once" and step.get("conclusion") == "success" for step in job.get("steps", [])):
                raise ValueError("The actual REST builder did not finish the Node-to-phone producer step")
            read_json(next(value["textContent"] for value in files if value["path"].endswith("sealed-fixture.json")))
        build_evidence[profile] = {"job": job, "files": files}
    recordings = []
    folders = [file for file in root.iterdir() if file.is_dir() and not file.name.startswith("native-build-")]
    used = set()
    for leaf, roles in leaves.items():
        executed = {role: job for role, job in roles.items() if type(job.get("runner_id")) is int and job["runner_id"] > 0}
        if not executed:
            raise ValueError("Actual REST metadata has no executed native job for " + leaf)
        final_role = "phone-again" if "phone-again" in executed else next(iter(executed))
        final = executed[final_role]
        seconds = actual_job_seconds(final)
        recording = dict(source, job=leaf, nativeJob=final, seconds=seconds, attempts=[], ownedLedgers=[])
        for role, job in executed.items():
            actual_job_seconds(job, success=role == final_role)
            if role != final_role and not any(step.get("name") == "The tests gave no result" and step.get("conclusion") == "success" for step in job.get("steps", [])):
                raise ValueError("A fresh SDK runner has no actual prior no-verdict record")
            if role == "native":
                candidates = [file for file in folders if file.name == "native-" + leaf]
            elif role == "duo-tour":
                candidates = [file for file in folders if file.name == "duo-tour-" + leaf]
            else:
                pattern = "feel-" + leaf + "-iPhone-Duo" + ("-broken-runner" if role == "phone" and "phone-again" in executed else "")
                candidates = [file for file in folders if re.fullmatch(re.escape(pattern) + r"(?:-try-\d+)?", file.name)]
            if len(candidates) != 1 or candidates[0] in used:
                raise ValueError("Native raw artifact is missing/ambiguous for actual SDK job " + leaf + "/" + role)
            folder = candidates[0]
            used.add(folder)
            native_root = folder / "duo-out" if (folder / "duo-out").is_dir() else folder
            raw = read(leaf, [native_root])
            attempts = raw.get("attempts", [raw])
            for value in attempts:
                prefix_attempt(value, str(native_root.relative_to(root)))
                value["nativeJob"] = job
                recording["attempts"].append(value)
            for envelope in raw.get("ownedLedgers", []):
                if "attempts" in raw:
                    envelope["path"] = str(native_root.relative_to(root) / envelope["path"])
                    recording["ownedLedgers"].append(envelope)
        profile = "duo" if planned[leaf]["family"] in ("duo", "fold") else "feel" if leaf.startswith("feel-") else "app"
        recording["buildEvidence"] = build_evidence[profile]
        recording["producers"] = []
        if "scripts/page-sample.py" in planned[leaf]["producer"]:
            page_logs = [value for attempt in recording["attempts"] for value in attempt["rawLogs"]
                         if Path(value["path"]).name == "page-sample.log"]
            if not page_logs or not any("http://127.0.0.1:4173" in value["textContent"] for value in page_logs):
                raise ValueError("The actual synthetic page producer never bound its fixture endpoint")
            recording["producers"].append("scripts/page-sample.py")
        if "scripts/off-network-sample.mjs" in planned[leaf]["producer"]:
            if not build_evidence["app"]["files"] or not any(value["path"].endswith("sealed-fixture.json") for value in build_evidence["app"]["files"]):
                raise ValueError("The actual Node-to-phone producer has no retained generated fixture")
            recording["producers"].append("scripts/off-network-sample.mjs")
        recordings.append(recording)
    if set(folders) != used:
        raise ValueError("Native artifact collection contains extra/unassociated raw job bundles")
    return recordings


def original_fold_summary(recording, root):
    """Compact identity/content digests retain every actual native capture, not a guessed inventory."""
    def digest(value):
        return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()

    provenance = read_json((root / "source.json").read_text(encoding="utf-8"))
    if provenance.get("executed") is not False or provenance.get("family") != "fold" or provenance.get("run") != 53109688256:
        raise ValueError("Original fold summary requires its retained read-only SDK provenance")
    summary = {"schema": 1, "originalRun": provenance["run"], "exportRun": 53147384136, "executed": False, "cases": []}
    for case in recording["cases"]:
        exports = [artifact for artifact in recording["artifacts"] if artifact["method"] == case["method"]]
        groups = {}
        for artifact in exports:
            groups.setdefault(artifact["group"], []).append(artifact)
        for group, values in groups.items():
            if group is None or len(values) != 2:
                raise ValueError("Original fold capture lacks distinct JSON/text identities")
            documents = [artifact for artifact in values if artifact["name"].endswith(".json")]
            texts = [artifact for artifact in values if artifact["name"].endswith(".txt")]
            if len(documents) != 1 or len(texts) != 1:
                raise ValueError("Original fold capture lacks one JSON/text pair")
            content = documents[0]["jsonContent"]
            if content.get("passed") is not True or texts[0]["textContent"].splitlines()[0] != f"PASS {content['check']}: {content['summary']}":
                raise ValueError("Original fold capture has inconsistent/failed JSON/text content")
        gestures = [title for title in case["activities"] if re.match(
            r"^(Double[ -]tap|Tap|Pinch|Press|Swipe|Type|Rotate|Set device orientation)\b", title, re.I)]
        projected = [{key: artifact[key] for key in ("name", "method", "group", "bytes", "sha256")} for artifact in exports]
        entry = {"method": case["method"], "result": case["result"], "seconds": case["seconds"],
                 "activitySha256": hashlib.sha256((root / case["source"]).read_bytes()).hexdigest(),
                 "gestureCount": len(gestures), "gestureSha256": digest(gestures),
                 "attachmentSha256": digest(case["sdkAttachments"]), "exportSha256": digest(projected),
                 "nativeAttachments": len(case["sdkAttachments"]),
                 "nativeReferences": sum(len(value["activityPaths"]) for value in case["sdkAttachmentReferences"]),
                 "partitions": []}
        scenarios = {}
        for attachment in case["sdkAttachments"]:
            scenario = attachment["scenario"]
            key = (scenario["hour"], scenario["posture"], scenario["route"])
            scenarios.setdefault(key, []).append(attachment)
        for (hour, posture, route), attachments in scenarios.items():
            capture_groups = {re.search(r"_\d+_([0-9A-F-]{36})(?=\.)", attachment["name"])[1] for attachment in attachments}
            selected = [artifact for artifact in exports if artifact["group"] in capture_groups]
            checks = {}
            for artifact in selected:
                if artifact["name"].endswith(".json"):
                    check = artifact["jsonContent"]["check"]
                    checks[check] = checks.get(check, 0) + 1
            if len(selected) != len(attachments) or len(selected) != sum(checks.values()) * 2:
                raise ValueError("Original fold scenario missing/extra native captures")
            entry["partitions"].append({"hour": hour, "posture": posture, "route": route, "captures": checks,
                                        "attachmentSha256": digest(attachments),
                                        "exportSha256": digest([{key: artifact[key] for key in ("name", "method", "group", "bytes", "sha256")}
                                                                for artifact in selected])})
        summary["cases"].append(entry)
    return summary


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise ValueError("Use native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]")
    if sys.argv[1] == "--ci":
        if len(sys.argv) != 3:
            raise ValueError("Use native-results.py --ci ARTIFACT_DIRECTORY")
        result = ci_recordings(Path(sys.argv[2]))
    else:
        result = read(sys.argv[1], [Path(path) for path in sys.argv[2:]])
    print(json.dumps(result, ensure_ascii=True))
