"""Read Housesitter's native recordings without collapsing repeated XCTest methods.

Use: python scripts/native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]
The JSON is input to native-plan.mjs verify. Export xcresult attachments first.
No simulator, service, or xcresulttool is started here.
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
        for file in sorted(root.rglob("*.owned.json")):
            data = file.read_bytes()
            item = {"path": str(file.relative_to(root)), "root": index, "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(), "ledger": None, "diagnostics": []}
            try:
                item["textContent"] = data.decode("utf-8")
                item["ledger"] = read_json(item["textContent"])
                validate_owned_ledger(item["ledger"])
                if file.name != item["ledger"]["name"] + ".owned.json":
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


def sdk_attempt_uids(attempt):
    cases = attempt.get("cases")
    metadata = attempt.get("sdkMetadata")
    if not isinstance(cases, list) or not isinstance(metadata, list) or not metadata:
        raise ValueError("Owned shutdown needs actual retained SDK test/device metadata")
    if any(not isinstance(case, dict) or not isinstance(case.get("method"), str) for case in cases):
        raise ValueError("Owned shutdown has malformed raw native cases")
    expected = {case["method"]: case for case in cases}
    seen, devices, trees, physical, documents, indexes = set(), set(), [], set(), {}, []
    for item in metadata:
        document = item.get("jsonContent") if isinstance(item, dict) else None
        if not isinstance(document, dict) or not isinstance(item.get("textContent"), str) or not isinstance(item.get("path"), str):
            raise ValueError("Owned shutdown has malformed raw SDK metadata")
        raw = item["textContent"].encode("utf-8")
        if read_json(item["textContent"]) != document or item.get("bytes") != len(raw) or item.get("sha256") != hashlib.sha256(raw).hexdigest():
            raise ValueError("Owned shutdown raw SDK metadata content/digest disagree")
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
        if "sdkAttachments" in case and [{key: value for key, value in item.items() if key != "scenario"} for item in case["sdkAttachments"]] != details["sdkAttachments"]:
            raise ValueError("Owned shutdown raw SDK/formatted complete attachment records disagree")
        if "sdkAttachmentReferences" in case and case["sdkAttachmentReferences"] != details["sdkAttachmentReferences"]:
            raise ValueError("Owned shutdown raw SDK/formatted attachment activity associations disagree")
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
                tree_methods[method] = {"Passed": "passed", "Failed": "failed", "Skipped": "skipped"}.get(node.get("result"))
            walk(node.get("children", []))

    walk(trees[0].get("testNodes"))
    if tree_methods != {method: case["result"] for method, case in expected.items()}:
        raise ValueError("Owned shutdown actual SDK tests and raw result records disagree")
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


def verify_owned_recordings(recordings, require_duration=True):
    physical, job_ids, source = set(), set(), None
    for recording in recordings:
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
        expected = {"GITHUB_REPOSITORY": repository, "GITHUB_RUN_ID": str(run["id"]),
                    "GITHUB_RUN_ATTEMPT": str(run["run_attempt"]), "GITHUB_SHA": run["head_sha"]}
        if source is not None and expected != source:
            raise ValueError("Owned shutdown cannot mix native source/run/attempts across leaves")
        source = expected
        if require_duration:
            from datetime import datetime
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
        if not envelopes:
            raise ValueError("Owned shutdown needs actual SDK UID ledgers; markers are not evidence")
        creations, names, contexts, last_by_name = {}, {}, None, {}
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
            if re.split(r"[\\/]", envelope["path"])[-1] != ledger["name"] + ".owned.json":
                raise ValueError("Owned shutdown raw filename/SDK name association disagrees")
            if contexts is not None and contexts != ledger["context"]:
                raise ValueError("Owned shutdown mixes SDK ownership contexts within one leaf")
            contexts = ledger["context"]
            for uid, item in created.items():
                if uid in creations and (names[uid] != ledger["name"] or creations[uid]["device"] != item["device"] or creations[uid]["runtime"] != item["runtime"]):
                    raise ValueError("Owned shutdown physical creation metadata disagree across attempts")
                creations[uid], names[uid] = item, ledger["name"]
            # Complete later snapshots may extend, but never erase, an SDK name's creation history.
            history = list(created)
            previous = last_by_name.get(ledger["name"], [])
            if history[:len(previous)] != previous and previous[:len(history)] != history:
                raise ValueError("Owned shutdown lost/reordered actual SDK creation history")
            last_by_name[ledger["name"]] = history if len(history) >= len(previous) else previous
        all_devices, final_devices = set(), set()
        for attempt in attempts:
            devices = sdk_attempt_uids(attempt)
            all_devices.update(devices)
            if devices:
                final_devices = devices
        if not all_devices or not all_devices <= set(creations) or len(final_devices) != 1:
            raise ValueError("Owned shutdown actual SDK current/final UID is missing or foreign")
        final_uid = next(iter(final_devices))
        if last_by_name[names[final_uid]][-1] != final_uid:
            raise ValueError("Owned shutdown actual SDK final UID disagrees with final creation")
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


def log_cases(log, root, allow_unfinished=False):
    cases = []
    current = None
    for line in log.read_text(encoding="utf-8").splitlines():
        if match := START.match(line):
            if current is not None:
                raise ValueError("Unfinished native case before the next case")
            current = {"method": identifier(*match.groups()), "source": str(log.relative_to(root)),
                       "contexts": [], "activities": [], "attachments": []}
        elif match := END.match(line):
            method = identifier(*match.groups()[:2])
            if current is None or current["method"] != method:
                raise ValueError(f"No matching native start for {method}")
            current.update(result=match[3], seconds=float(match[4]))
            cases.append(current)
            current = None
        elif current is not None:
            if match := re.match(r"\s*t =\s*[0-9.]+s (.*)", line):
                title = match[1].strip()
                if title.startswith(CONTEXT):
                    current["contexts"].append(context(title))
                else:
                    current["activities"].append(title)
    if current is not None and not allow_unfinished:
        raise ValueError(f"Unfinished native case: {current['method']}")
    return cases


def native_logs(root):
    known = set(root.rglob("test.log"))
    return sorted(known | {file for file in root.rglob("*.log") if file not in known and
                  any(START.match(line) or END.match(line) for line in file.read_text(encoding="utf-8").splitlines())})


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
    attachment_records, attachment_paths = {}, {}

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
            "sdkRun": {key: value for key, value in run.items() if key != "activities"}}


def sdk_cases(root):
    """Read SDK identities from the tests tree, never from requested identifiers or encoded filenames."""
    folders = ([root] if (root / "tests.json").is_file() else []) + sorted(
        path.parent for path in root.rglob("tests.json") if path.parent.name == "native-metadata")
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


def reconcile_cases(primary, secondary, label):
    if len({case["method"] for case in primary}) != len(primary) or len({case["method"] for case in secondary}) != len(secondary):
        raise ValueError(f"Duplicate methods between SDK and {label}")
    if {case["method"] for case in primary} != {case["method"] for case in secondary}:
        raise ValueError(f"Missing/extra cases between SDK and {label}")
    for case in primary:
        other = next(value for value in secondary if value["method"] == case["method"])
        if case["result"] != other["result"] or case["contexts"] != other["contexts"] or abs(case["seconds"] - other["seconds"]) > 0.01:
            raise ValueError(f"Inconsistent SDK/{label} result/scenario contexts: {case['method']}")
        # Compare every recorded action, retaining parameters/targets and the known Feel checks.
        significant = lambda titles: [title.strip() for title in titles if re.match(r"^(?:Double[ -]tap|Tap|Pinch|Press|Swipe|Type|Rotate|Set device orientation)\b", title, re.I)]
        checks = lambda titles: [title.strip() for title in titles if title.startswith("Ouro Feel:")]
        if significant(case["activities"]) != significant(other["activities"]) or checks(case["activities"]) != checks(other["activities"]):
            raise ValueError(f"Inconsistent SDK/{label} ordered activities: {case['method']}")


def read_cases(root, allow_empty=False):
    cases = []
    sdk = sdk_cases(root)
    databases = sorted(root.rglob("database.sqlite3"))
    unreadable = []
    if sdk is not None:
        readable = []
        for database in databases:
            try:
                with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as connection:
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
            native_log = next(iter(sorted(root.rglob("test.log"))), native_log)
        logged = log_cases(native_log, root) if native_log.is_file() else []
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
                    if matching[0]["result"] != {"Success": "passed", "Failure": "failed", "Skipped": "skipped"}[result]:
                        raise ValueError(f"Inconsistent log/database result: {method}")
                    if matching[0]["contexts"] != contexts:
                        raise ValueError(f"Inconsistent log/database scenario contexts: {method}")
                    # The modern database omits many batched Feel activities, but the native log keeps them.
                    titles = [title for title in titles if not title.startswith("Ouro Feel:")]
                    titles += [title for title in matching[0]["activities"] if title.startswith("Ouro Feel:")]
                cases.append({
                    "method": method, "result": {"Success": "passed", "Failure": "failed", "Skipped": "skipped"}[result],
                    "seconds": seconds, "source": str(database.relative_to(root)), "run": run,
                    "contexts": contexts,
                    "logContexts": matching[0]["contexts"] if matching else None,
                    "logSource": str(native_log.relative_to(root)) if matching else None,
                    "activities": titles,
                    "attachments": [{"name": name, "type": kind, "uuid": uuid} for name, kind, uuid in attachments
                                    if name != "housesitter-native-context.json"],
                })
            if sorted(case["method"] for case in logged) != sorted(database_methods) and native_log.is_file():
                raise ValueError("Extra/missing native cases between the database and raw log")
    if not databases:
        for log in native_logs(root):
            cases.extend(log_cases(log, root, allow_unfinished=allow_empty and sdk is not None and not sdk[0]))
    if sdk is not None:
        actual, _ = sdk
        if databases:
            reconcile_cases(actual, cases, "database")
            for case in actual:
                previous = next(value for value in cases if value["method"] == case["method"])
                if sorted((item["name"], item["uuid"]) for item in previous["attachments"]) != sorted(
                        (item["name"], item["uuid"]) for item in case["attachments"]):
                    raise ValueError("Inconsistent SDK/database native attachments")
                case["databaseSource"] = previous["source"]
                case["databaseContexts"] = previous["contexts"]
                case["logContexts"] = previous.get("logContexts")
                case["logSource"] = previous.get("logSource")
        else:
            logs = native_logs(root)
            if logs:
                reconcile_cases(actual, cases, "log")
                for case in actual:
                    previous = next(value for value in cases if value["method"] == case["method"])
                    case["logContexts"] = previous["contexts"]
                    case["logSource"] = previous["source"]
        cases = actual
        for case in cases:
            case["unreadableDatabases"] = unreadable
        if not cases and allow_empty:
            return []
    if not cases:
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
    tracks = proof.get("tracks") if isinstance(proof, dict) else None
    if not isinstance(tracks, list) or any(not isinstance(track, dict) or any(type(track.get(key)) is not int for key in ("id", "frames", "width", "height", "distinctFrames")) or not 2 <= track["distinctFrames"] <= track["frames"] for track in tracks):
        raise ValueError("Hosted AVFoundation proof has no completely decoded changing video")
    expected = [{"id": track["id"], "frames": track["samples"], "width": track["width"], "height": track["height"]} for track in metadata["videoTracks"]]
    actual = [{key: track[key] for key in ("id", "frames", "width", "height")} for track in tracks]
    if proof.get("status") != "completed" or proof.get("decoder") != "AVFoundation" or proof.get("sha256") != digest or sorted(actual, key=lambda track: track["id"]) != sorted(expected, key=lambda track: track["id"]) or type(proof.get("seconds")) not in (int, float) or abs(proof["seconds"] - metadata["seconds"]) > 0.05:
        raise ValueError("Hosted AVFoundation proof does not match the original movie's digest/tracks/duration")
    proof["adapterSha256"] = hashlib.sha256(adapter.read_bytes()).hexdigest()
    return proof


def artifacts(roots):
    result = []
    physical_files = set()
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
            if file.name == "manifest.json" or file.name.endswith(".owned.json") or file.resolve() in metadata:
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
    sdk = sdk_cases(roots[0])
    metadata = [{"path": str(file.relative_to(roots[0])), "root": 0, "bytes": file.stat().st_size,
                 "sha256": hashlib.sha256(file.read_bytes()).hexdigest(), "textContent": file.read_bytes().decode("utf-8"),
                 "jsonContent": read_json(file.read_bytes().decode("utf-8"))}
                for file in sdk[1]] if sdk is not None else []
    logs = [{"path": str(file.relative_to(roots[0])), "bytes": file.stat().st_size,
             "sha256": hashlib.sha256(file.read_bytes()).hexdigest()} for file in native_logs(roots[0])]
    cases = read_cases(roots[0], allow_empty=True)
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
            devices = sdk_attempt_uids({"cases": cases, "sdkMetadata": metadata, "artifacts": files})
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
    print(json.dumps(read(sys.argv[1], [Path(path) for path in sys.argv[2:]]), ensure_ascii=True))
