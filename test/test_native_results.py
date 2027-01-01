import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
import struct
import subprocess
import sys
import unittest
from contextlib import nullcontext, contextmanager
from types import SimpleNamespace
from unittest.mock import patch
import zlib


reader = runpy.run_path(str(Path("scripts") / "native-results.py"))


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)


def synthetic_png(scanline=b"\x00\x10\x20\x30\xff"):
    # In-memory decoder fixture, never footage or a file on a native evidence path.
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
            + png_chunk(b"IDAT", zlib.compress(scanline)) + png_chunk(b"IEND", b""))

def indexed_png(width, height, depth, palette, scanlines, interlace=0):
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, depth, 3, 0, 0, interlace))
            + png_chunk(b"PLTE", palette) + png_chunk(b"IDAT", zlib.compress(scanlines)) + png_chunk(b"IEND", b""))


def mp4_atom(kind, body):
    return struct.pack(">I4s", 8 + len(body), kind) + body


def owned_ledger(uid="12345678-1234-4234-8234-123456789abc"):
    return {"context": {"GITHUB_REPOSITORY": "ourostack/housesitter", "GITHUB_RUN_ID": "1",
                        "GITHUB_RUN_ATTEMPT": "1", "GITHUB_JOB": "native", "GITHUB_SHA": "a" * 40},
            "name": "sdk-simulator", "created": [{"udid": uid, "device": "device", "runtime": "runtime"}],
            "shutdown": [{"udid": uid, "before": {"udid": uid.upper(), "state": "Booted"},
                          "after": {"udid": uid.upper(), "state": "Shutdown"}}], "errors": []}


class NativeOwnershipTests(unittest.TestCase):
    def test_full_sdk_root_keeps_ordered_retry_metadata_paths_and_distinct_actual_devices(self):
        root = Path("recordings")
        expected = reader["native_expected"]("duo-chat")
        method = expected["expected"][0]["method"]
        uids = ["12345678-1234-4234-8234-123456789abc", "87654321-1234-4234-8234-123456789abc"]
        leaves = [root / "first", root / "second"]
        bodies = []
        for index, uid in enumerate(uids):
            bodies.append({"job": expected["id"], "cases": [{"method": method, "result": "failed" if index == 0 else "passed",
                "deviceId": uid, "contexts": [{"job": expected["id"], "method": method, "scenario": expected["scenario"]}],
                "source": "native-metadata/activities/0000.json"}], "artifacts": [], "rawLogs": [], "ownedLedgers": [],
                "sdkMetadata": [{"path": "native-metadata/index.json", "jsonContent": {"bundle": "/runner/feel/feel.xcresult"}},
                                {"path": "native-metadata/activities/0000.json", "jsonContent": {
                                    "testRuns": [{"activities": [{"startTime": 100 + index}]}]}}]})
        actual_read = reader["read"]
        def read_attempt(job, roots):
            return json.loads(json.dumps(bodies[leaves.index(roots[0])]))
        with patch.object(Path, "is_dir", return_value=True), patch.object(Path, "glob", return_value=iter([])), \
                patch.dict(actual_read.__globals__, {"sdk_folders": lambda _: [leaf / "native-metadata" for leaf in leaves],
                    "read": read_attempt, "read_owned_ledgers": lambda _: [], "native_logs": lambda _: []}):
            result = actual_read(expected["id"], [root])
        self.assertEqual([attempt["executionStartedAt"] for attempt in result["attempts"]], [100, 101])
        self.assertEqual(result["attempts"][1]["sdkMetadata"][0]["path"], str(Path("second") / "native-metadata" / "index.json"))
        self.assertEqual(result["attempts"][0]["cases"][0]["source"], str(Path("first") / "native-metadata" / "activities" / "0000.json"))
        self.assertEqual(len(reader["recorded_native_groups"](result)), 2)

    def test_actual_creation_snapshot_identity_and_all_observations_are_required(self):
        ledger = owned_ledger()
        ledger["shutdown"].append(json.loads(json.dumps(ledger["shutdown"][0])))
        self.assertEqual(set(reader["validate_owned_ledger"](ledger, bind_environment=False)),
                         {ledger["created"][0]["udid"]})
        mutations = [
            lambda value: value["created"].append(value["created"][0]),
            lambda value: value["created"][0].update(runtime=""),
            lambda value: value.update(shutdown=[]),
            lambda value: value["shutdown"][0]["after"].update(state="Booted"),
            lambda value: value["shutdown"][0]["before"].update(state="Unknown"),
            lambda value: value["shutdown"][0]["after"].update(udid="87654321-1234-4234-8234-123456789abc"),
            lambda value: value["shutdown"][0].update(udid="87654321-1234-4234-8234-123456789abc"),
            lambda value: value["shutdown"][0]["after"].update(runtimeIdentifier="foreign"),
            lambda value: value.update(errors=["failed stop"]),
            lambda value: value["context"].update(GITHUB_RUN_ATTEMPT="01"),
        ]
        for mutate in mutations:
            invalid = json.loads(json.dumps(ledger))
            mutate(invalid)
            with self.subTest(ledger=invalid), self.assertRaisesRegex(ValueError, "Owned shutdown"):
                reader["validate_owned_ledger"](invalid, bind_environment=False)
        with self.assertRaisesRegex(ValueError, "ownership context"):
            reader["validate_owned_ledger"]({"owned": True, "shutdown": "verified-owned"})

    def test_collector_binds_source_run_attempt_not_its_different_job(self):
        ledger = owned_ledger()
        environment = dict(ledger["context"], GITHUB_JOB="evidence")
        with patch.dict("os.environ", environment):
            reader["validate_owned_ledger"](ledger)
            for key in ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_SHA"):
                foreign = json.loads(json.dumps(ledger))
                foreign["context"][key] = {"GITHUB_REPOSITORY": "foreign/repo", "GITHUB_SHA": "b" * 40}.get(key, "2")
                with self.subTest(key=key), self.assertRaisesRegex(ValueError, "collector"):
                    reader["validate_owned_ledger"](foreign)

    def test_malformed_and_failed_ledgers_are_raw_diagnostics_never_human_attachments(self):
        root = Path("recordings")
        file = root / "sdk-simulator.owned.json"
        failed = owned_ledger()
        failed["errors"] = ["actual failed observation"]
        for body in (b"not-json", b"\xff", json.dumps(failed).encode()):
            with self.subTest(body=body), patch.object(Path, "rglob", lambda _, pattern: iter(
                    [file] if file.match(pattern) else [])), \
                    patch.object(Path, "is_file", lambda value: value == file), \
                    patch.object(Path, "read_bytes", return_value=body):
                envelopes = reader["read_owned_ledgers"]([root])
                self.assertEqual(reader["artifacts"]([root]), [])
            self.assertEqual(len(envelopes), 1)
            self.assertTrue(envelopes[0]["diagnostics"])
            self.assertEqual(envelopes[0]["bytes"], len(body))
            self.assertEqual(envelopes[0]["sha256"], hashlib.sha256(body).hexdigest())
            retained = (bytes.fromhex(envelopes[0]["rawHex"]) if "rawHex" in envelopes[0]
                        else envelopes[0]["textContent"].encode("utf-8"))
            self.assertEqual(retained, body)

    def test_exact_sdk_copy_role_is_collected_raw_without_becoming_human_evidence(self):
        root = Path("recordings")
        file = root / "shots" / "simulator-owned.json"
        ledger = owned_ledger()
        ledger["name"] = "ouro-duo-tour"
        ledger["context"]["GITHUB_JOB"] = "duo-tour"
        body = json.dumps(ledger).encode()
        with patch.dict("os.environ", dict(ledger["context"], GITHUB_JOB="evidence")), \
                patch.object(Path, "rglob", lambda _, pattern: iter([] if pattern in ("manifest.json", "*.owned.json") else [file])), \
                patch.object(Path, "is_file", lambda value: value == file), patch.object(Path, "read_bytes", return_value=body):
            records = reader["read_owned_ledgers"]([root])
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["path"], str(Path("shots") / "simulator-owned.json"))
            self.assertEqual(records[0]["diagnostics"], [])
            self.assertEqual(reader["artifacts"]([root]), [])
            ledger["context"]["GITHUB_RUN_ID"] = "2"
            with patch.object(Path, "read_bytes", return_value=json.dumps(ledger).encode()):
                self.assertTrue(reader["read_owned_ledgers"]([root])[0]["diagnostics"])
        self.assertFalse(reader["owned_filename"]("renamed-owned.json", ledger))
        self.assertTrue(reader["owned_filename"]("shots/simulator-owned.json", ledger))


def structured_movie(sample=b"\x00\x00\x00\x02\x65\x00", terminator=b""):
    # Table/NAL-shaped data for structural and mocked-adapter tests, NOT playable footage.
    video = bytearray(78)
    video[6:8] = b"\x00\x01"
    video[24:28] = struct.pack(">HH", 1, 1)
    configuration = b"\x01\x64\x00\x1f\xff\xe1\x00\x02\x67\x01\x01\x00\x02\x68\x01"
    description = b"\x00" * 4 + struct.pack(">I", 1) + mp4_atom(b"avc1", video + mp4_atom(b"avcC", configuration) + terminator)
    sizes = b"\x00" * 4 + struct.pack(">IIII", 0, 2, len(sample), len(sample))
    timings = b"\x00" * 4 + struct.pack(">III", 1, 2, 6450)
    chunks = b"\x00" * 4 + struct.pack(">IIII", 1, 1, 2, 1)
    dref = b"\x00" * 4 + struct.pack(">I", 1) + mp4_atom(b"url ", b"\x00\x00\x00\x01")
    track = b"\x00" * 12 + struct.pack(">I", 1) + b"\x00" * 68
    timed = b"\x00" * 12 + struct.pack(">II", 1000, 12900)
    ftyp = mp4_atom(b"ftyp", b"isom\x00\x00\x00\x00isom")

    def moov(offset):
        tables = (mp4_atom(b"stsd", description) + mp4_atom(b"stsz", sizes) + mp4_atom(b"stts", timings)
                  + mp4_atom(b"stsc", chunks) + mp4_atom(b"stco", b"\x00" * 4 + struct.pack(">II", 1, offset)))
        media = mp4_atom(b"mdhd", timed + b"\x00" * 4) + mp4_atom(b"hdlr", b"\x00" * 8 + b"vide")
        media += mp4_atom(b"minf", mp4_atom(b"dinf", mp4_atom(b"dref", dref)) + mp4_atom(b"stbl", tables))
        return mp4_atom(b"moov", mp4_atom(b"mvhd", timed + b"\x00" * 80)
                        + mp4_atom(b"trak", mp4_atom(b"tkhd", track) + mp4_atom(b"mdia", media)))

    header = moov(0)
    return ftyp + moov(len(ftyp) + len(header) + 8) + mp4_atom(b"mdat", sample * 2)


class NativeContentTests(unittest.TestCase):
    def test_indexed_png_reconstructs_filters_and_checks_actual_palette_samples(self):
        palette = b"\x00\x00\x00"
        for depth, byte in ((8, 255), (4, 240), (2, 192), (1, 128)):
            with self.subTest(depth=depth), self.assertRaisesRegex(ValueError, "outside its palette"):
                reader["png_metadata"](indexed_png(1, 1, depth, palette, bytes([0, byte])))
        # Padding bits aren't pixels, and encoded bytes aren't yet palette indices.
        reader["png_metadata"](indexed_png(1, 1, 4, palette, b"\x00\x0f"))
        two = palette + b"\xff\xff\xff"
        reader["png_metadata"](indexed_png(2, 1, 8, two, b"\x01\x01\xff"))
        reader["png_metadata"](indexed_png(1, 2, 8, two, b"\x00\x01\x02\xff"))
        for scanlines, width, height in ((b"\x01\x01\x01", 2, 1), (b"\x00\x01\x02\x01", 1, 2),
                                         (b"\x00\x01\x04\x01", 1, 2), (b"\x03\x01\x02", 2, 1)):
            with self.subTest(scanlines=scanlines), self.assertRaisesRegex(ValueError, "outside its palette"):
                reader["png_metadata"](indexed_png(width, height, 8, two, scanlines))
        reader["png_metadata"](indexed_png(2, 2, 8, palette, b"\x00\x00\x00\x00\x00\x00\x00", 1))
        with self.assertRaisesRegex(ValueError, "outside its palette"):
            reader["png_metadata"](indexed_png(2, 2, 8, palette, b"\x00\x00\x00\x00\x00\x00\xff", 1))

    def test_png_requires_complete_crc_checked_decompressed_image(self):
        self.assertEqual(reader["png_metadata"](synthetic_png()),
                         {"width": 1, "height": 1, "validation": "png-decoded"})
        for data in (synthetic_png()[:24], synthetic_png()[:-12], synthetic_png(b"\x00"),
                     synthetic_png(b"\x05\x10\x20\x30\xff"),
                     synthetic_png()[:40] + b"\x01" + synthetic_png()[41:]):
            with self.subTest(length=len(data)), self.assertRaises((ValueError, zlib.error)):
                reader["png_metadata"](data)

    def test_filesystem_artifact_reader_rejects_signature_only_png_and_non_json(self):
        root = Path("recordings")
        for name, data in (("capture.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 16),
                           ("evidence.json", b"not-json"), ("evidence.json", b'{"job":1,"job":2}'),
                           ("evidence.json", b'{"value":NaN}'), ("evidence.txt", b"\xff")):
            file = root / name
            def files(_self, pattern):
                return iter([file] if file.match(pattern) else [])
            with self.subTest(name=name, data=data), patch.object(Path, "rglob", files), \
                    patch.object(Path, "is_file", lambda path: path == file), patch.object(Path, "read_bytes", return_value=data), \
                    self.assertRaises((ValueError, UnicodeDecodeError)):
                reader["artifacts"]([root])

    def test_valid_json_and_text_keep_recorded_content_digest_and_distinct_identity(self):
        root = Path("recordings")
        bodies = {root / "check.json": b'{"passed":true}', root / "check.txt": b"PASS check: recorded",
                  root / "capture.png": synthetic_png()}
        def files(_self, pattern):
            return iter(file for file in bodies if file.match(pattern))
        def read(file):
            return bodies[file]
        with patch.object(Path, "rglob", files), patch.object(Path, "is_file", lambda path: path in bodies), \
                patch.object(Path, "read_bytes", read):
            artifacts = reader["artifacts"]([root])
        self.assertEqual(len(artifacts), 3)
        for artifact in artifacts:
            body = bodies[root / artifact["path"]]
            self.assertEqual(artifact["sha256"], hashlib.sha256(body).hexdigest())
            self.assertEqual(artifact["bytes"], len(body))
        self.assertEqual(next(a for a in artifacts if a["name"] == "check.json")["jsonContent"], {"passed": True})

    def test_overlapping_roots_cannot_turn_one_recording_into_two(self):
        root = Path("recordings")
        file = root / "capture.png"
        def files(_self, pattern):
            return iter([file] if file.match(pattern) else [])
        with patch.object(Path, "rglob", files), patch.object(Path, "is_file", lambda path: path == file), \
                patch.object(Path, "read_bytes", return_value=synthetic_png()), \
                self.assertRaisesRegex(ValueError, "Duplicate physical recording"):
            reader["artifacts"]([root, root])

    def test_duplicate_manifest_export_identity_is_rejected(self):
        root = Path("recordings")
        manifest = root / "manifest.json"
        attachment = {"exportedFileName": "check.json", "suggestedHumanReadableName": "check.json"}
        records = [{"testIdentifier": "FeelTests/testEveryScreen()", "attachments": [attachment, attachment]}]
        def files(_self, pattern):
            return iter([manifest] if pattern == "manifest.json" else [])
        with patch.object(Path, "rglob", files), patch.object(Path, "is_file", lambda path: path.name in ("manifest.json", "check.json")), \
                patch.object(Path, "read_text", return_value=json.dumps(records)), \
                self.assertRaisesRegex(ValueError, "Duplicate exported attachment identity"):
            reader["artifacts"]([root])


class NativeContextTests(unittest.TestCase):
    method = "FeelTests/testEveryScreen()"
    context = {"job": "feel-screens-13", "method": method, "scenario": {"hour": "13"}}

    def read(self, logged_contexts, result="passed", extra="", database_activities=(), log_activities=(), other_logs=None):
        connection = sqlite3.connect(":memory:")
        connection.executescript("""
CREATE TABLE TestCases(identifier TEXT);
CREATE TABLE TestCaseRuns(testCase_fk INTEGER,result TEXT,duration REAL);
CREATE TABLE Activities(parent_fk INTEGER,testCaseRun_fk INTEGER,title TEXT,startTime REAL);
CREATE TABLE Attachments(activity_fk INTEGER,name TEXT,uniformTypeIdentifier TEXT,uuid TEXT,timestamp REAL);
INSERT INTO TestCases VALUES ('FeelTests/testEveryScreen()');
INSERT INTO TestCaseRuns VALUES (1,'Success',1);
INSERT INTO Activities VALUES (NULL,1,'case root',0);
""")
        connection.execute("INSERT INTO Activities VALUES (1,NULL,?,1)",
                           (reader["CONTEXT"] + json.dumps(self.context),))
        for index, title in enumerate(database_activities):
            connection.execute("INSERT INTO Activities VALUES (1,NULL,?,?)", (title, index + 2))
        log = "Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' started.\n"
        log += "".join("    t = 1.0s " + reader["CONTEXT"] + json.dumps(value) + "\n" for value in logged_contexts)
        log += "".join("    t = 2.0s " + title + "\n" for title in log_activities)
        log += f"Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' {result} (1.0 seconds).\n" + extra
        bodies = {Path("first.log"): log, **{Path(name): body for name, body in (other_logs or {}).items()}}
        def files(_self, pattern):
            if pattern == "database.sqlite3":
                return iter([Path("first.xcresult") / "database.sqlite3"])
            return iter(file for file in bodies if file.match(pattern))
        def exists(file):
            return file in bodies
        try:
            with patch.object(Path, "rglob", files), patch.object(Path, "is_file", exists), \
                    patch.object(Path, "read_text", lambda file, **kwargs: bodies[file]), patch.object(sqlite3, "connect", return_value=connection):
                return reader["read_cases"](Path("."))
        finally:
            connection.close()

    def test_equal_database_log_contexts_are_retained_not_discarded(self):
        cases = self.read([self.context])
        self.assertEqual(cases[0]["contexts"], [self.context])
        self.assertEqual(cases[0]["logContexts"], [self.context])
        self.assertEqual(cases[0]["logSource"], "first.log")

    def test_same_passing_method_with_opposite_scenario_is_rejected(self):
        opposite = {"job": "feel-screens-22", "method": self.method, "scenario": {"hour": "22"}}
        with self.assertRaisesRegex(ValueError, "Inconsistent log/database scenario"):
            self.read([opposite])

    def test_missing_and_duplicate_raw_contexts_are_rejected(self):
        for values in ([], [self.context, self.context]):
            with self.subTest(values=values), self.assertRaisesRegex(ValueError, "Inconsistent log/database scenario"):
                self.read(values)

    def test_extra_native_log_method_cannot_be_discarded(self):
        extra = ("Test Case '-[HousesitterUITests.FeelTests testDoesNotExist]' started.\n"
                 "Test Case '-[HousesitterUITests.FeelTests testDoesNotExist]' passed (1.0 seconds).\n")
        with self.assertRaisesRegex(ValueError, "Extra/missing native cases"):
            self.read([self.context], extra=extra)

    def test_database_cannot_suppress_opposite_log_actions_or_extra_native_logs(self):
        good = 'Swipe left "Screen"'
        wrong = 'Swipe right "Wrong screen"'
        with self.assertRaisesRegex(ValueError, "log/database ordered activities"):
            self.read([self.context], database_activities=[good], log_activities=[wrong])
        extra = ("Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' started.\n"
                 f"    t = 1.0s {reader['CONTEXT']}{json.dumps(self.context)}\n"
                 f"    t = 2.0s {wrong}\n"
                 "Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' passed (1.0 seconds).\n")
        with self.assertRaisesRegex(ValueError, "extra native log.*ordered activities"):
            self.read([self.context], database_activities=[good], log_activities=[good], other_logs={"test.log": extra})
        foreign = extra.replace(json.dumps(self.context), json.dumps(dict(self.context, job="feel-screens-22")))
        with self.assertRaisesRegex(ValueError, "extra native log.*scenario"):
            self.read([self.context], database_activities=[good], log_activities=[good], other_logs={"test.log": foreign})
        cases = self.read([self.context], database_activities=[good], log_activities=[good],
                          other_logs={"build.log": "compiler setup diagnostics, no native test\n"})
        self.assertEqual(cases[0]["activities"], ["case root", good])
        cases = self.read([self.context], database_activities=["Ouro Feel: a", "Ouro Feel: b"],
                          log_activities=["Ouro Feel: b", "Ouro Feel: a"])
        self.assertEqual(reader["feel_checks"](cases[0]["activities"]), ["Ouro Feel: b", "Ouro Feel: a"])
        with self.assertRaisesRegex(ValueError, "log/database Feel checks"):
            self.read([self.context], database_activities=["Ouro Feel: missing"], log_activities=["Ouro Feel: other"])

    def test_failed_prior_attempts_are_separate_and_only_real_failures_allow_partial_prefixes(self):
        plan_file = Path("app") / "UITests" / "NativeCases.json"
        plan_text = plan_file.read_text()
        scenario = reader["native_expected"]("feel-screens-13")["scenario"]
        native = dict(self.context, scenario=scenario)
        def read_attempts(wrong=False, first_result="Failure", first_complete=False):
            connections = {}
            for name, result in (("first", first_result), ("second", "Success")):
                connection = sqlite3.connect(":memory:")
                connection.executescript("""
CREATE TABLE TestCases(identifier TEXT);
CREATE TABLE TestCaseRuns(testCase_fk INTEGER,result TEXT,duration REAL);
CREATE TABLE Activities(parent_fk INTEGER,testCaseRun_fk INTEGER,title TEXT,startTime REAL);
CREATE TABLE Attachments(activity_fk INTEGER,name TEXT,uniformTypeIdentifier TEXT,uuid TEXT,timestamp REAL);
""")
                connection.execute("INSERT INTO TestCases VALUES (?)", (self.method,))
                connection.execute("INSERT INTO TestCaseRuns VALUES (1,?,1)", (result,))
                for index, title in enumerate([reader["CONTEXT"] + json.dumps(native), 'Swipe left "Screen"', 'Tap "Next" Button']):
                    connection.execute("INSERT INTO Activities VALUES (NULL,1,?,?)", (title, index))
                connections[name] = connection
            first_action = 'Swipe right Wrong' if wrong else 'Swipe left "Screen"'
            first = ("Test Case '-[FeelTests testEveryScreen]' started.\n"
                     f"    t = 1.0s {reader['CONTEXT']}{json.dumps(native)}\n"
                     f"    t = 2.0s {first_action}\n")
            second = first + '    t = 3.0s Tap "Next" Button\n' + "Test Case '-[FeelTests testEveryScreen]' passed (1.0 seconds).\n"
            if first_complete:
                first = second
            index = Path("native-metadata") / "index.json"
            bodies = {Path("first.log"): first, Path("second.log"): second,
                      index: json.dumps({"bundle": "second.xcresult", "cases": []})}
            sdk_case = {"method": self.method, "result": "passed", "seconds": 1, "contexts": [native],
                        "activities": ['Swipe left "Screen"', 'Tap "Next" Button'], "attachments": [], "source": "sdk.json"}
            def files(_root, pattern):
                if pattern == "database.sqlite3":
                    return iter(Path(name + ".xcresult") / "database.sqlite3" for name in connections)
                return iter(file for file in bodies if file.match(pattern))
            try:
                with patch.object(Path, "rglob", files), patch.object(Path, "is_file", lambda file: file in bodies), \
                        patch.object(Path, "read_text", lambda file, **kwargs: plan_text if file.name == "NativeCases.json" else bodies[file]), \
                        patch.object(sqlite3, "connect", lambda location, **kwargs: connections["first" if "first.xcresult" in location else "second"]), \
                        patch.dict(reader["read_cases"].__globals__, {"sdk_cases": lambda root: ([sdk_case], [index])}):
                    return reader["read_cases"](Path("."))
            finally:
                for connection in connections.values():
                    connection.close()
        cases = read_attempts()
        self.assertEqual(cases[0]["result"], "passed")
        self.assertEqual(cases[0]["rawOtherAttempts"][0]["cases"][0]["result"], "failed")
        with self.assertRaisesRegex(ValueError, "ordered activities"):
            read_attempts(wrong=True)
        with self.assertRaisesRegex(ValueError, "log/database result"):
            read_attempts(first_result="Success")
        with self.assertRaisesRegex(ValueError, "unnecessary passing retry"):
            read_attempts(first_result="Success", first_complete=True)

    def test_readable_database_log_and_sdk_disagreements_cannot_be_discarded(self):
        for change in ("none", "scenario", "result", "gesture", "attachment", "method"):
            sdk_case = {"method": self.method, "result": "passed", "seconds": 1, "source": "sdk.json",
                        "contexts": [self.context], "activities": [], "attachments": []}
            if change == "scenario":
                sdk_case["contexts"] = [dict(self.context, job="feel-screens-22")]
            elif change == "result":
                sdk_case["result"] = "failed"
            elif change == "gesture":
                sdk_case["activities"] = ['Swipe right "Screen"']
            elif change == "attachment":
                sdk_case["attachments"] = [{"name": "extra.txt", "uuid": "unexpected"}]
            elif change == "method":
                sdk_case["method"] = "FeelTests/testForeign()"
            with self.subTest(change=change), patch.dict(reader["read_cases"].__globals__,
                    {"sdk_cases": lambda root: ([sdk_case], [])}):
                if change == "none":
                    cases = self.read([self.context])
                    self.assertEqual(cases[0]["databaseContexts"], [self.context])
                    self.assertEqual(cases[0]["logContexts"], [self.context])
                else:
                    with self.assertRaisesRegex(ValueError, "SDK"):
                        self.read([self.context])


class NativeSDKTests(unittest.TestCase):
    method = "DuoTests/testAMacFollowsTheFold()"
    root = Path("sdk-recording")

    def test_sdk_failure_display_aliases_do_not_replace_attachment_identity_or_names(self):
        uuid = "F134EFD8-9ECE-4190-A3F6-12F80BFA8AFC"
        aliases = [
            (f'Debug description for `"Ask Housesitter" Button`_0_{uuid}.txt',
             'Debug description for `"Ask Housesitter" Button`'),
            (f'Debug description for `"Frozen since 555 PM" Button`_0_{uuid}.txt',
             'Debug description for `"Frozen since 5:55 PM" Button`'),
            ("UI Snapshot 2027-01-01 at 06.30.46 PM", "kXCTAttachmentLegacySnapshot"),
            ("Synthesized Event 2027-01-01 at 06.30.16 PM", "kXCTAttachmentLegacySynthesizedEvent"),
            ("Screen Recording 2027-01-01 at 06.29.50 PM.mp4", "kXCTAttachmentScreenRecording"),
        ]
        for sdk, database in aliases:
            with self.subTest(sdk=sdk):
                self.assertTrue(reader["attachment_alias"](sdk, database))
                self.assertFalse(reader["attachment_alias"](sdk, "Wrong capture"))
        self.assertFalse(reader["attachment_alias"]("UI Snapshot made up", "kXCTAttachmentLegacySnapshot"))
        self.assertFalse(reader["attachment_alias"]("Picture.png", "Wrong picture.png"))

    def documents(self):
        native = {"job": "duo-mac", "method": self.method, "scenario": {}}
        names = ["ouro-feel-ready_0_12345678-1234-1234-1234-123456789ABC.txt",
                 "ouro-feel-ready_1_12345678-1234-1234-1234-123456789ABC.json"]
        return {
            "native-metadata/tests.json": {"testNodes": [{"nodeType": "Test Suite", "children": [
                {"nodeType": "Test Case", "nodeIdentifier": self.method, "result": "Passed", "durationInSeconds": 1}]}]},
            "native-metadata/index.json": {"bundle": "original.xcresult", "cases": [
                {"identifier": self.method, "file": "activities/0000.json"}]},
            "native-metadata/activities/0000.json": {"testIdentifier": self.method, "testRuns": [{
                "device": {"modelName": "fixture"}, "activities": [
                    {"title": reader["CONTEXT"] + json.dumps(native), "childActivities": [
                        {"title": 'Swipe left "Screen"'},
                        {"title": "Ouro Feel: ready", "attachments": [
                            {"name": name, "uuid": f"00000000-0000-0000-0000-{index:012d}"} for index, name in enumerate(names)]}]}]}]},
            "manifest.json": [{"testIdentifier": self.method, "attachments": [
                {"exportedFileName": f"{index}.{'txt' if index == 0 else 'json'}",
                 "suggestedHumanReadableName": name} for index, name in enumerate(names)]}],
            "0.txt": "PASS ready: fixture",
            "1.json": {"check": "ready", "passed": True, "summary": "fixture"},
        }

    @contextmanager
    def filesystem(self, documents):
        bodies = {self.root / name: (value if isinstance(value, bytes) else
                  (value if isinstance(value, str) else json.dumps(value)).encode("utf-8"))
                  for name, value in documents.items()}
        with patch.object(Path, "is_file", lambda file: file in bodies), \
                patch.object(Path, "is_dir", return_value=True), \
                patch.object(Path, "rglob", lambda directory, pattern: iter(
                    file for file in bodies if directory in file.parents and file.match(pattern))), \
                patch.object(Path, "glob", lambda directory, pattern: iter(
                    file for file in bodies if file.parent == directory and file.match(pattern))), \
                patch.object(Path, "read_text", lambda file, **kwargs: bodies[file].decode("utf-8")), \
                patch.object(Path, "read_bytes", lambda file: bodies[file]), \
                patch.object(Path, "resolve", lambda file, **kwargs: file.absolute()), \
                patch.object(Path, "stat", lambda file, **kwargs: SimpleNamespace(st_size=len(bodies[file]))):
            yield

    def test_genuine_tree_and_nested_activities_not_encoded_names_define_cases_and_proof(self):
        documents = self.documents()
        with self.filesystem(documents):
            recording = reader["read"]("duo-mac", [self.root])
        case = recording["cases"][0]
        self.assertEqual(case["method"], self.method)
        self.assertEqual(case["activities"], ['Swipe left "Screen"', "Ouro Feel: ready"])
        self.assertEqual(case["sdkRun"]["device"], {"modelName": "fixture"})
        self.assertEqual(len(recording["artifacts"]), 2)
        self.assertEqual(len(recording["sdkMetadata"]), 3)
        self.assertTrue(all(artifact["method"] == self.method for artifact in recording["artifacts"]))
        self.assertEqual(len({artifact["group"] for artifact in recording["artifacts"]}), 1)

    def test_non_native_build_logs_are_retained_without_invented_native_cases(self):
        documents = self.documents()
        documents["build.log"] = "compiler setup diagnostics, no native test\n"
        with self.filesystem(documents):
            recording = reader["read"]("duo-mac", [self.root])
        self.assertEqual(len(recording["cases"]), 1)
        self.assertEqual(recording["rawLogs"][0]["textContent"], documents["build.log"])

    def test_raw_owner_ledgers_bind_actual_sdk_device_not_requested_or_marker_fields(self):
        documents = self.documents()
        ledger = owned_ledger()
        uid = ledger["created"][0]["udid"]
        documents["sdk-simulator.owned.json"] = ledger
        documents["native-metadata/tests.json"]["devices"] = [{"deviceId": uid}]
        device = documents["native-metadata/activities/0000.json"]["testRuns"][0]["device"]
        device["deviceId"] = uid.upper()
        with self.filesystem(documents), patch.dict("os.environ", dict(ledger["context"], GITHUB_JOB="evidence")):
            recording = reader["read"]("duo-mac", [self.root])
        self.assertEqual(len(recording["artifacts"]), 2)
        self.assertEqual(recording["ownedLedgers"][0]["ledger"], ledger)
        self.assertEqual(recording["ownedLedgers"][0]["diagnostics"], [])
        device["deviceId"] = "87654321-1234-4234-8234-123456789abc"
        with self.filesystem(documents), patch.dict("os.environ", dict(ledger["context"], GITHUB_JOB="evidence")):
            recording = reader["read"]("duo-mac", [self.root])
        self.assertTrue(recording["ownedLedgers"][0]["diagnostics"])
        self.assertEqual(recording["ownedLedgers"][0]["ledger"], ledger)

    def test_sdk_ancestor_attachment_aliases_keep_all_references_but_not_duplicate_captures(self):
        documents = self.documents()
        parent = documents["native-metadata/activities/0000.json"]["testRuns"][0]["activities"][0]
        parent["attachments"] = parent["childActivities"][1]["attachments"]
        with self.filesystem(documents):
            recording = reader["read"]("duo-mac", [self.root])
            case = recording["cases"][0]
            self.assertEqual(len(case["attachments"]), 2)
            self.assertEqual(sum(len(value["activityPaths"]) for value in case["sdkAttachmentReferences"]), 4)
        documents["native-metadata/activities/0000.json"]["testRuns"][0]["activities"].append(
            {"title": "unrelated duplicated capture", "attachments": parent["attachments"]})
        with self.filesystem(documents), self.assertRaisesRegex(ValueError, "Duplicate/inconsistent SDK"):
            reader["read"]("duo-mac", [self.root])

    def test_fold_bootstrap_and_final_checks_belong_to_the_actual_independent_start(self):
        activities = [{"title": "Open bot.ouro.housesitter"}, {"title": "Ouro Feel: a list stays filled"},
                      {"title": "the chat, open, by day"}, {"title": "Ouro Feel: the keyboard has a way down"},
                      {"title": "Open bot.ouro.housesitter"}, {"title": "the clock on the house, half open, after dark"},
                      {"title": "the house, half open, after dark"}]
        contexts = reader["fold_capture_scenarios"](activities)
        self.assertEqual(contexts[1], {"hour": "13", "posture": "open", "route": "chat"})
        self.assertEqual(contexts[3], contexts[1])
        self.assertEqual(contexts[5], {"hour": "22", "posture": "half open", "route": "house"})
        with self.assertRaisesRegex(ValueError, "Inconsistent actual fold"):
            reader["fold_capture_scenarios"]([{"title": "a Mac, open, by day"}, {"title": "the chat, open, by day"}])

    def test_fold_reference_digests_bind_actual_content_and_keep_json_text_capture_checks(self):
        documents = self.documents()
        method = "FeelTests/testEveryScreenInEveryFold()"
        documents["native-metadata/tests.json"]["testNodes"][0]["children"][0]["nodeIdentifier"] = method
        documents["native-metadata/index.json"]["cases"][0]["identifier"] = method
        document = documents["native-metadata/activities/0000.json"]
        document["testIdentifier"] = method
        check = document["testRuns"][0]["activities"][0]["childActivities"][1]
        document["testRuns"][0]["activities"] = [
            {"title": "Open bot.ouro.housesitter"},
            {"title": "the house, open, by day", "childActivities": [check]}]
        documents["manifest.json"][0]["testIdentifier"] = method
        documents["source.json"] = {"family": "fold", "run": 53109688256, "executed": False}
        def summarize():
            with self.filesystem(documents):
                recording = reader["read"]("original-fold", [self.root])
                return reader["original_fold_summary"](recording, self.root)
        before = summarize()
        self.assertEqual(before["cases"][0]["partitions"][0]["captures"], {"ready": 1})
        documents["1.json"]["measures"] = {"pictures": 2}
        after = summarize()
        self.assertNotEqual(before["cases"][0]["exportSha256"], after["cases"][0]["exportSha256"])
        self.assertEqual(before["cases"][0]["attachmentSha256"], after["cases"][0]["attachmentSha256"])
        documents["1.json"]["passed"] = False
        with self.assertRaisesRegex(ValueError, "inconsistent/failed"):
            summarize()

    def test_sdk_screenshot_names_use_the_explicit_manifest_and_decoded_content_not_the_filename(self):
        documents = self.documents()
        attachment = {"name": "Picture", "uuid": "12345678-1234-1234-1234-123456789ABC"}
        documents["native-metadata/activities/0000.json"]["testRuns"][0]["activities"].append(
            {"title": "Capture Picture", "attachments": [attachment]})
        documents["manifest.json"][0]["attachments"].append(
            {"exportedFileName": "not-the-picture-name.png",
             "suggestedHumanReadableName": "Picture_0_12345678-1234-1234-1234-123456789ABC.png"})
        documents["not-the-picture-name.png"] = synthetic_png()
        with self.filesystem(documents):
            recording = reader["read"]("duo-mac", [self.root])
            image = recording["cases"][0]["attachments"][-1]
            self.assertEqual(image, dict(attachment, type="public.png"))
            self.assertIsNone(recording["cases"][0]["sdkAttachments"][-1]["type"])
        documents["not-the-picture-name.png"] = synthetic_png()[:24]
        with self.filesystem(documents), self.assertRaises(ValueError):
            reader["read"]("duo-mac", [self.root])

    def test_missing_foreign_duplicate_or_malformed_sdk_evidence_fails(self):
        mutations = [
            lambda docs: docs["native-metadata/activities/0000.json"].update(testIdentifier="DuoTests/testForeign()"),
            lambda docs: docs["native-metadata/index.json"]["cases"][0].update(identifier="DuoTests/testForeign()"),
            lambda docs: docs["native-metadata/index.json"]["cases"][0].update(file="activities/../../foreign.json"),
            lambda docs: docs["native-metadata/tests.json"]["testNodes"][0]["children"].append(
                {"nodeType": "Test Case", "nodeIdentifier": self.method, "result": "Passed", "durationInSeconds": 1}),
            lambda docs: docs.pop("native-metadata/activities/0000.json"),
            lambda docs: docs["native-metadata/activities/0000.json"]["testRuns"][0].update(activities=None),
            lambda docs: docs["manifest.json"][0].update(testIdentifier="DuoTests/testForeign()"),
            lambda docs: docs["manifest.json"][0]["attachments"].pop(),
            lambda docs: docs["manifest.json"][0]["attachments"][0].update(suggestedHumanReadableName="wrong.txt"),
            lambda docs: docs.update({"native-metadata/activities/foreign.json":
                                     docs["native-metadata/activities/0000.json"]}),
            lambda docs: docs["native-metadata/activities/0000.json"].update(testName="testForeign()"),
            lambda docs: docs["native-metadata/activities/0000.json"]["testRuns"][0]["activities"][0]
                ["childActivities"][1]["attachments"][0].update(uuid="not-an-sdk-uuid"),
            lambda docs: docs["native-metadata/activities/0000.json"]["testRuns"][0]["activities"][0].update(
                title=reader["CONTEXT"] + json.dumps({"job": "duo-mac", "method": "DuoTests/testForeign()", "scenario": {}})),
            lambda docs: docs["native-metadata/activities/0000.json"]["testRuns"][0]["activities"].append(
                {"title": docs["native-metadata/activities/0000.json"]["testRuns"][0]["activities"][0]["title"]}),
        ]
        for index, mutate in enumerate(mutations):
            documents = self.documents()
            mutate(documents)
            with self.subTest(index=index), self.filesystem(documents), self.assertRaises(ValueError):
                reader["read"]("duo-mac", [self.root])

    def test_logs_must_agree_with_sdk_method_result_context_and_ordered_actions(self):
        context = {"job": "duo-mac", "method": self.method, "scenario": {}}
        for change in ("none", "scenario", "result", "gesture", "method", "empty"):
            documents = self.documents()
            log_context = dict(context, job="duo-other") if change == "scenario" else context
            log_method = "testForeign" if change == "method" else "testAMacFollowsTheFold"
            result = "failed" if change == "result" else "passed"
            gesture = 'Swipe right "Screen"' if change == "gesture" else 'Swipe left "Screen"'
            documents["test.log"] = (f"Test Case '-[DuoTests {log_method}]' started.\n"
                f" t = 0.0s {reader['CONTEXT']}{json.dumps(log_context)}\n"
                f" t = 0.0s {gesture}\n t = 0.0s Ouro Feel: ready\n"
                f"Test Case '-[DuoTests {log_method}]' {result} (1.0 seconds).\n") if change != "empty" else ""
            with self.subTest(change=change), self.filesystem(documents):
                if change == "none":
                    self.assertEqual(len(reader["read_cases"](self.root)), 1)
                else:
                    with self.assertRaisesRegex(ValueError, "SDK.*log"):
                        reader["read_cases"](self.root)

    def test_empty_interrupted_sdk_is_retained_but_never_invents_a_success(self):
        documents = {"native-metadata/tests.json": {"testNodes": []},
                     "native-metadata/index.json": {"bundle": "interrupted.xcresult", "cases": []}}
        with self.filesystem(documents):
            recording = reader["read"]("duo-mac", [self.root])
            self.assertEqual(recording["cases"], [])
            self.assertEqual(len(recording["sdkMetadata"]), 2)
            with self.assertRaisesRegex(ValueError, "No completed native cases"):
                reader["read_cases"](self.root)
        documents["test.log"] = "Test Case '-[DuoTests testAMacFollowsTheFold]' started.\n"
        with self.filesystem(documents):
            recording = reader["read"]("duo-mac", [self.root])
            self.assertEqual(recording["cases"], [])
            self.assertEqual(len(recording["rawLogs"]), 1)
            with self.assertRaisesRegex(ValueError, "Unfinished native case"):
                reader["read_cases"](self.root)
        documents["test.log"] += "Test Case '-[DuoTests testAMacFollowsTheFold]' passed (1.0 seconds).\n"
        with self.filesystem(documents), self.assertRaisesRegex(ValueError, "Missing/extra cases"):
            reader["read"]("duo-mac", [self.root])
        documents.pop("test.log")
        documents["native-metadata/activities/0000.json"] = self.documents()["native-metadata/activities/0000.json"]
        with self.filesystem(documents), self.assertRaises(ValueError):
            reader["read"]("duo-mac", [self.root])

    def test_portable_sdk_keeps_explicit_nonportable_database_uncertainty_not_corruption(self):
        documents = self.documents()
        documents["database.sqlite3"] = "retained original bytes"
        for reason in ("unsupported file format", "database disk image is malformed"):
            with self.subTest(reason=reason), self.filesystem(documents), \
                    patch.object(sqlite3, "connect", side_effect=sqlite3.DatabaseError(reason)):
                if "unsupported" in reason:
                    cases = reader["read_cases"](self.root)
                    self.assertEqual(cases[0]["unreadableDatabases"][0]["reason"], reason)
                else:
                    with self.assertRaises(sqlite3.DatabaseError):
                        reader["read_cases"](self.root)

    def test_only_the_actual_virtual_failure_description_is_not_a_database_attachment(self):
        attachment = {"name": "Complete Issue Description.txt", "lifetime": "",
                      "uuid": "ffffffff-0000-4000-8000-000000000001"}
        for failure, payload, lifetime in ((True, False, ""), (False, False, ""), (True, True, ""),
                                          (True, False, "keepAlways")):
            with self.subTest(failure=failure, payload=payload, lifetime=lifetime):
                item = {**attachment, "lifetime": lifetime}
                if payload:
                    item["payloadId"] = "actual-payload"
                details = reader["sdk_run_details"](self.method, {
                    "activities": [{"title": "Diagnostic", "isAssociatedWithFailure": failure, "attachments": [item]}]})
                self.assertEqual(details["sdkAttachments"],
                                 [{"name": item["name"], "uuid": item["uuid"], "type": None}])
                self.assertEqual(details["sdkGeneratedDiagnostics"],
                                 [item] if failure and not payload and lifetime == "" else [])

    def test_multiple_sdk_roots_reconcile_every_sibling_database_and_keep_uncertainty(self):
        documents, connections = {}, {}
        native = {"job": "duo-mac", "method": self.method, "scenario": {}}
        for number, name in enumerate(("one", "two"), 1):
            exports = self.documents()
            exports["native-metadata/index.json"]["bundle"] = name + ".xcresult"
            exports["native-metadata/activities/0000.json"]["testRuns"][0]["activities"][0]["startTime"] = number * 10
            if name == "one":
                exports["native-metadata/tests.json"]["testNodes"][0]["children"][0]["result"] = "Failed"
                generated = {"name": "Complete Issue Description.txt", "lifetime": "",
                             "uuid": "ffffffff-0000-4000-8000-000000000001"}
                exports["native-metadata/activities/0000.json"]["testRuns"][0]["activities"].append(
                    {"title": "Failure diagnostic", "isAssociatedWithFailure": True, "attachments": [generated]})
                exports["manifest.json"][0]["attachments"].append(
                    {"exportedFileName": "2.txt", "suggestedHumanReadableName": generated["name"]})
                exports["2.txt"] = "actual SDK-generated failure description"
            documents.update({name + "/shots/" + path: value for path, value in exports.items()})
            connection = sqlite3.connect(":memory:")
            self.addCleanup(connection.close)
            connection.executescript("""
                CREATE TABLE TestCases(identifier TEXT);
                CREATE TABLE TestCaseRuns(testCase_fk INTEGER,result TEXT,duration REAL);
                CREATE TABLE Activities(parent_fk INTEGER,testCaseRun_fk INTEGER,title TEXT,startTime REAL);
                CREATE TABLE Attachments(activity_fk INTEGER,name TEXT,uniformTypeIdentifier TEXT,uuid TEXT,timestamp REAL,testIssue_fk INTEGER);
                CREATE TABLE TestIssues(testCaseRun_fk INTEGER);
            """)
            connection.execute("INSERT INTO TestCases VALUES (?)", (self.method,))
            connection.execute("INSERT INTO TestCaseRuns VALUES (1,?,1)", ("Failure" if name == "one" else "Success",))
            connection.execute("INSERT INTO TestIssues VALUES (1)")
            for index, title in enumerate((reader["CONTEXT"] + json.dumps(native), 'Swipe left "Screen"', "Ouro Feel: ready")):
                connection.execute("INSERT INTO Activities VALUES (NULL,1,?,?)", (title, number * 10 + index))
            attachments = exports["native-metadata/activities/0000.json"]["testRuns"][0]["activities"][0]["childActivities"][1]["attachments"]
            for attachment in attachments:
                connection.execute("INSERT INTO Attachments VALUES (3,?,NULL,?,0,NULL)",
                                   (attachment["name"], attachment["uuid"]))
            connection.execute("UPDATE Attachments SET activity_fk=NULL,testIssue_fk=1 WHERE rowid=1")
            documents[name + ".xcresult/Data/database.sqlite3"] = connection.serialize()
            connections[name] = connection
        def connect(filename, **options):
            return connections["one" if "one.xcresult" in filename else "two"]
        with self.filesystem(documents), patch.object(sqlite3, "connect", side_effect=connect):
            recording = reader["read"]("duo-mac", [self.root])
            self.assertEqual(len(recording["attempts"]), 2)
            for name, attempt in zip(("one", "two"), recording["attempts"]):
                self.assertEqual(attempt["cases"][0]["databaseSource"],
                                 str(Path(name + ".xcresult") / "Data" / "database.sqlite3"))
            self.assertEqual(recording["attempts"][0]["cases"][0]["sdkGeneratedDiagnostics"], [generated])
            connections["one"].execute("UPDATE TestIssues SET testCaseRun_fk=2")
            with self.assertRaisesRegex(ValueError, "SDK/database native attachments"):
                reader["read"]("duo-mac", [self.root])
            connections["one"].execute("UPDATE TestIssues SET testCaseRun_fk=1")
            connections["one"].execute("UPDATE Activities SET title=? WHERE title LIKE 'Swipe%'", ('Swipe right "Wrong screen"',))
            with self.assertRaisesRegex(ValueError, "SDK/database"):
                reader["read"]("duo-mac", [self.root])
        with self.filesystem(documents), patch.object(sqlite3, "connect", side_effect=sqlite3.DatabaseError("unsupported file format")):
            recording = reader["read"]("duo-mac", [self.root])
            for name, attempt in zip(("one", "two"), recording["attempts"]):
                self.assertEqual(attempt["cases"][0]["unreadableDatabases"],
                    [{"source": str(Path(name + ".xcresult") / "Data" / "database.sqlite3"),
                      "reason": "unsupported file format"}])


class NativeRESTTests(unittest.TestCase):
    def test_actual_nonexecuted_sdk_builder_is_not_a_native_execution(self):
        sha = "a" * 40
        run = {"id": 99, "run_attempt": 1, "head_sha": sha,
               "repository": {"full_name": "ourostack/housesitter"}, "event": "workflow_dispatch"}
        commit = {"sha": sha, "tree": {"sha": "b" * 40}, "parents": []}
        skipped = {"name": "app / Native (feel-clock) / Build ${{ inputs.name }} for the phones",
                   "status": "completed", "conclusion": "skipped", "runner_id": None,
                   "steps": [], "labels": ["xcode-27"]}
        env = {"GITHUB_REPOSITORY": "ourostack/housesitter", "GITHUB_RUN_ID": "99",
               "GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": sha, "GITHUB_EVENT_NAME": "workflow_dispatch"}
        def ask(path):
            return commit if "/git/commits/" in path else run
        with patch.dict("os.environ", env):
            for change in ({}, {"runner_id": 1}, {"conclusion": "cancelled"}, {"steps": [{"name": "ran"}]}):
                with self.subTest(change=change), patch.dict(reader["ci_recordings"].__globals__,
                        {"current_rest_jobs": lambda *args: [{**skipped, **change}]}):
                    error = "lacks the three native builders" if not change else "unrecognized native child"
                    with self.assertRaisesRegex(ValueError, error):
                        reader["ci_recordings"](Path("artifacts"), ask)

    def test_actual_jobs_collect_every_page_and_reject_old_missing_or_duplicate_records(self):
        run = {"id": 99, "run_attempt": 2, "head_sha": "a" * 40}
        jobs = [{"id": index + 1, "run_id": 99, "run_attempt": 2, "head_sha": "a" * 40} for index in range(101)]
        calls = []
        def ask(path):
            calls.append(path)
            return {"total_count": 101, "jobs": jobs[:100] if path.endswith("page=1") else jobs[100:]}
        self.assertEqual(reader["current_rest_jobs"]("ourostack/housesitter", run, ask), jobs)
        self.assertEqual(len(calls), 2)
        self.assertIn("/attempts/2/jobs?per_page=100&page=2", calls[1])
        for change in ("old", "duplicate", "missing", "changed"):
            def invalid(path):
                result = ask(path)
                if path.endswith("page=2"):
                    result = json.loads(json.dumps(result))
                    if change == "old":
                        result["jobs"][0]["run_attempt"] = 1
                    elif change == "duplicate":
                        result["jobs"][0]["id"] = 1
                    elif change == "missing":
                        result["jobs"] = []
                    else:
                        result["total_count"] = 102
                return result
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "pagination"):
                reader["current_rest_jobs"]("ourostack/housesitter", run, invalid)

    def test_tested_merge_attests_both_actual_parents_without_rewriting_rest_heads(self):
        recording = {"run": {"head_sha": "a" * 40, "event": "pull_request"},
            "sourceCommit": {"sha": "b" * 40, "tree": {"sha": "d" * 40},
                             "parents": [{"sha": "c" * 40}, {"sha": "a" * 40}]},
            "sourceEvent": {"name": "pull_request", "merge": "b" * 40, "base": "c" * 40, "head": "a" * 40}}
        self.assertEqual(reader["tested_revision"](recording), "b" * 40)
        self.assertEqual(recording["run"]["head_sha"], "a" * 40)
        for change in ("parent", "event", "tree", "head"):
            value = json.loads(json.dumps(recording))
            if change == "parent":
                value["sourceCommit"]["parents"][0]["sha"] = "e" * 40
            elif change == "event":
                value["run"]["event"] = "workflow_dispatch"
            elif change == "tree":
                value["sourceCommit"]["tree"]["sha"] = "not-a-git-sha"
            else:
                value["sourceEvent"]["head"] = "e" * 40
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "actual|tested"):
                reader["tested_revision"](value)

class NativeMovieTests(unittest.TestCase):
    def test_recorded_decoder_is_bound_to_its_movie_not_a_human_attachment_or_second_build(self):
        root = Path("recording")
        movie = root / "midnight-every-mac-well.mp4"
        decoder = root / "native-movie-decoded.json"
        data = structured_movie()
        proof = {"decoder": "AVFoundation", "status": "completed", "sha256": hashlib.sha256(data).hexdigest(),
                 "seconds": 12.9, "tracks": [{"id": 1, "frames": 2, "width": 1, "height": 1, "distinctFrames": 2}],
                 "adapterSha256": hashlib.sha256((Path("scripts") / "native-movie.swift").read_bytes()).hexdigest()}
        files = {movie: data, decoder: json.dumps(proof).encode()}
        actual_bytes = Path.read_bytes
        def entries(path, pattern):
            return iter([file for file in files if pattern == "*" or file.name == pattern])
        with patch.object(Path, "rglob", entries), patch.object(Path, "is_file", lambda path: path in files), \
                patch.object(Path, "read_bytes", lambda path: files[path] if path in files else actual_bytes(path)), \
                patch.dict(reader["artifacts"].__globals__, {"sdk_cases": lambda root: None}), \
                patch.object(subprocess, "run") as run:
            recorded = reader["artifacts"]([root])
            self.assertEqual([item["name"] for item in recorded], [movie.name])
            self.assertEqual(recorded[0]["decode"], proof)
            self.assertEqual(recorded[0]["decodeSource"]["textContent"].encode(), files[decoder])
            self.assertEqual(recorded[0]["decodeSource"]["sha256"], hashlib.sha256(files[decoder]).hexdigest())
            run.assert_not_called()
            for field in ("sha256", "adapterSha256"):
                files[decoder] = json.dumps({**proof, field: "b" * 64}).encode()
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, "does not match"):
                    reader["artifacts"]([root])

    def test_structure_requires_codec_tables_offsets_and_coded_picture_payload(self):
        movie = structured_movie()
        metadata = reader["movie_metadata"](movie)
        self.assertEqual(metadata["seconds"], 12.9)
        self.assertEqual(metadata["videoTracks"], [{"id": 1, "codec": "avc1", "samples": 2, "width": 1, "height": 1}])
        self.assertEqual(reader["movie_metadata"](structured_movie(terminator=b"\x00" * 4)), metadata)
        with self.assertRaisesRegex(ValueError, "Truncated MP4 atom"):
            reader["movie_metadata"](structured_movie(terminator=b"junk"))
        for name in (b"avc1", b"stsd", b"stts", b"stsc", b"stco"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                reader["movie_metadata"](movie.replace(name, b"junk", 1))
        outside = bytearray(movie)
        start = outside.index(b"stco") + 12
        outside[start:start + 4] = struct.pack(">I", len(movie) + 100)
        with self.assertRaisesRegex(ValueError, "outside media payload"):
            reader["movie_metadata"](outside)
        with self.assertRaisesRegex(ValueError, "Malformed MP4 AVC sample"):
            reader["movie_metadata"](structured_movie(b"not-video"))
        fake = (mp4_atom(b"ftyp", b"isom") + mp4_atom(b"moov", mp4_atom(b"mvhd", b"\x00" * 12 + struct.pack(">II", 1000, 12900))
                + mp4_atom(b"trak", mp4_atom(b"mdia", mp4_atom(b"minf", mp4_atom(b"stbl",
                    mp4_atom(b"stsz", b"\x00" * 8 + struct.pack(">I", 387))))))) + mp4_atom(b"mdat", b"not-video"))
        with self.assertRaises(ValueError):
            reader["movie_metadata"](fake)

    def test_non_hosted_platform_never_claims_decoded_video(self):
        with patch.object(sys, "platform", "win32"), patch.object(subprocess, "run") as run:
            proof = reader["decode_movie"](Path("movie.mp4"), reader["movie_metadata"](structured_movie()), "a" * 64)
        self.assertEqual(proof["status"], "unverified")
        run.assert_not_called()

    def test_trusted_adapter_requires_complete_decode_original_digest_and_frame_variety(self):
        metadata = reader["movie_metadata"](structured_movie())
        proof = {"decoder": "AVFoundation", "status": "completed", "sha256": "a" * 64, "seconds": 12.9,
                 "tracks": [{"id": 1, "frames": 2, "width": 1, "height": 1, "distinctFrames": 2}]}
        def invoke(value, code=0):
            with patch.object(sys, "platform", "darwin"), \
                    patch.dict("os.environ", {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"}), \
                    patch.object(reader["tempfile"], "TemporaryDirectory", return_value=nullcontext("owned-cache")), \
                    patch.object(subprocess, "run", return_value=SimpleNamespace(returncode=code, stdout=json.dumps(value), stderr="decode failed")) as run:
                result = reader["decode_movie"](Path("movie.mp4"), metadata, "a" * 64)
                self.assertEqual(run.call_args.kwargs["timeout"], 180)
                self.assertEqual(run.call_args.args[0][0], "/usr/bin/swift")
                return result
        self.assertEqual(invoke(proof)["status"], "completed")
        for field, value in (("status", "failed"), ("sha256", "b" * 64), ("tracks", [])):
            with self.subTest(field=field), self.assertRaises(ValueError):
                invoke(dict(proof, **{field: value}))
        still = dict(proof, tracks=[dict(proof["tracks"][0], distinctFrames=1)])
        with self.assertRaisesRegex(ValueError, "changing video"):
            invoke(still)
        with self.assertRaisesRegex(ValueError, "decode failed"):
            invoke(proof, 1)
        with patch.object(sys, "platform", "darwin"), \
                patch.dict("os.environ", {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"}), \
                patch.object(reader["tempfile"], "TemporaryDirectory", return_value=nullcontext("owned-cache")), \
                patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("swift", 180)), \
                self.assertRaisesRegex(ValueError, "timed out"):
            reader["decode_movie"](Path("movie.mp4"), metadata, "a" * 64)

if __name__ == "__main__":
    unittest.main()
