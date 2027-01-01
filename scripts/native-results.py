"""Read Housesitter's native recordings without collapsing repeated XCTest methods.

Use: python scripts/native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]
The JSON is input to native-plan.mjs verify. Export xcresult attachments first.
No simulator, service, or xcresulttool is started here.
"""
import json
from pathlib import Path
import re
import sqlite3
import struct
import sys


CONTEXT = "HOUSESITTER_NATIVE_CONTEXT "
OWNED = (
    "WITH RECURSIVE OwnedActivities(id,owner) AS ("
    "SELECT rowid,testCaseRun_fk FROM Activities WHERE testCaseRun_fk IS NOT NULL "
    "UNION ALL SELECT a.rowid,o.owner FROM Activities a JOIN OwnedActivities o ON a.parent_fk=o.id "
    "WHERE a.testCaseRun_fk IS NULL) "
)
START = re.compile(r"^Test Case '-\[(\S+) (test\S+)\]' started\.$")
END = re.compile(r"^Test Case '-\[(\S+) (test\S+)\]' (passed|failed|skipped) \(([0-9.]+) seconds\)\.$")


def identifier(owner, method):
    return owner.split(".")[-1] + "/" + method + "()"


def context(title):
    return json.loads(title[len(CONTEXT):]) if title.startswith(CONTEXT) else None


def log_cases(log, root):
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
    if current is not None:
        raise ValueError(f"Unfinished native case: {current['method']}")
    return cases


def read_cases(root):
    cases = []
    databases = sorted(root.rglob("database.sqlite3"))
    for database in databases:
        bundle = next((parent for parent in database.parents if parent.suffix == ".xcresult"), None)
        native_log = root / (bundle.stem + ".log") if bundle else root / "test.log"
        if not native_log.is_file() and len(databases) == 1:
            native_log = next(iter(sorted(root.rglob("test.log"))), native_log)
        logged = log_cases(native_log, root) if native_log.is_file() else []
        with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as connection:
            for run, method, result, seconds in connection.execute(
                "SELECT r.rowid,t.identifier,r.result,r.duration FROM TestCaseRuns r "
                "JOIN TestCases t ON r.testCase_fk=t.rowid ORDER BY r.rowid"
            ):
                if result not in ("Success", "Failure", "Skipped"):
                    raise ValueError(f"Unknown native result: {result}")
                activities = connection.execute(
                    OWNED + "SELECT a.title FROM Activities a JOIN OwnedActivities o ON a.rowid=o.id "
                    "WHERE o.owner=? ORDER BY a.startTime,a.rowid", (run,)
                ).fetchall()
                attachments = connection.execute(
                    OWNED + "SELECT a.name,a.uniformTypeIdentifier,a.uuid FROM Attachments a "
                    "JOIN OwnedActivities o ON a.activity_fk=o.id WHERE o.owner=? "
                    "ORDER BY a.timestamp,a.rowid", (run,)
                ).fetchall()
                matching = [case for case in logged if case["method"] == method]
                if len(matching) > 1:
                    raise ValueError(f"Duplicate logged method in one raw attempt: {method}")
                titles = [title for title, in activities if not title.startswith(CONTEXT)]
                if matching:
                    if matching[0]["result"] != {"Success": "passed", "Failure": "failed", "Skipped": "skipped"}[result]:
                        raise ValueError(f"Inconsistent log/database result: {method}")
                    # The modern database omits many batched Feel activities, but the native log keeps them.
                    titles = [title for title in titles if not title.startswith("Ouro Feel:")]
                    titles += [title for title in matching[0]["activities"] if title.startswith("Ouro Feel:")]
                cases.append({
                    "method": method, "result": {"Success": "passed", "Failure": "failed", "Skipped": "skipped"}[result],
                    "seconds": seconds, "source": str(database.relative_to(root)), "run": run,
                    "contexts": [value for title, in activities if (value := context(title)) is not None],
                    "activities": titles,
                    "attachments": [{"name": name, "type": kind, "uuid": uuid} for name, kind, uuid in attachments
                                    if name != "housesitter-native-context.json"],
                })
    if not databases:
        for log in sorted(root.rglob("test.log")):
            cases.extend(log_cases(log, root))
    if not cases:
        raise ValueError("No completed native cases; a no-test retry is not proof")
    return cases


def artifacts(roots):
    result = []
    for index, root in enumerate(roots):
        exported = {}
        for manifest in root.rglob("manifest.json"):
            records = json.loads(manifest.read_text(encoding="utf-8"))
            if not isinstance(records, list):
                raise ValueError(f"Malformed exported attachment manifest: {manifest.name}")
            for record in records:
                for attachment in record["attachments"]:
                    file = manifest.parent / attachment["exportedFileName"]
                    if not file.is_file():
                        raise ValueError(f"Missing exported attachment: {file.name}")
                    exported[file.resolve()] = {
                        "name": re.sub(r"_\d+_[0-9A-F-]{36}(?=\.)", "", attachment["suggestedHumanReadableName"]),
                        "method": record.get("testIdentifier", record.get("testName")),
                    }
        for file in sorted(root.rglob("*")):
            if not file.is_file() or file.suffix.lower() not in (".png", ".mp4", ".json", ".txt"):
                continue
            if file.name == "manifest.json":
                continue
            data = file.read_bytes()
            item = {"path": str(file.relative_to(root)), "root": index, "bytes": len(data),
                    "name": exported.get(file.resolve(), {}).get("name", file.name),
                    "method": exported.get(file.resolve(), {}).get("method")}
            if file.suffix.lower() == ".png":
                if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
                    raise ValueError(f"Not a PNG recording: {file.name}")
                item.update(width=struct.unpack(">I", data[16:20])[0], height=struct.unpack(">I", data[20:24])[0])
            elif file.suffix.lower() == ".mp4":
                # ffprobe's duration is separately required by the verifier's movie obligation.
                if len(data) < 12 or data[4:8] != b"ftyp":
                    raise ValueError(f"Not an MP4 recording: {file.name}")
                item["movie"] = True
            result.append(item)
    return result


def read(job, roots):
    if not roots or any(not root.is_dir() for root in roots):
        raise ValueError("Every recording/attachment directory must exist")
    return {"job": job, "cases": read_cases(roots[0]), "artifacts": artifacts(roots),
            "note": "Raw attempt. Supply hosted duration, producer, shutdown and ffprobe evidence before verification."}


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise ValueError("Use native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]")
    print(json.dumps(read(sys.argv[1], [Path(path) for path in sys.argv[2:]]), ensure_ascii=True))
