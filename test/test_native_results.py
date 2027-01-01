import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
import struct
import unittest
from unittest.mock import patch
import zlib


reader = runpy.run_path(str(Path("scripts") / "native-results.py"))


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)


def synthetic_png(scanline=b"\x00\x10\x20\x30\xff"):
    # In-memory decoder fixture, never footage or a file on a native evidence path.
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
            + png_chunk(b"IDAT", zlib.compress(scanline)) + png_chunk(b"IEND", b""))


class NativeContentTests(unittest.TestCase):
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
                return iter([] if pattern == "manifest.json" else [file])
            with self.subTest(name=name, data=data), patch.object(Path, "rglob", files), \
                    patch.object(Path, "is_file", return_value=True), patch.object(Path, "read_bytes", return_value=data), \
                    self.assertRaises((ValueError, UnicodeDecodeError)):
                reader["artifacts"]([root])

    def test_valid_json_and_text_keep_recorded_content_digest_and_distinct_identity(self):
        root = Path("recordings")
        bodies = {root / "check.json": b'{"passed":true}', root / "check.txt": b"PASS check: recorded",
                  root / "capture.png": synthetic_png()}
        def files(_self, pattern):
            return iter([] if pattern == "manifest.json" else bodies)
        def read(file):
            return bodies[file]
        with patch.object(Path, "rglob", files), patch.object(Path, "is_file", return_value=True), \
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
            return iter([] if pattern == "manifest.json" else [file])
        with patch.object(Path, "rglob", files), patch.object(Path, "is_file", return_value=True), \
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
        with patch.object(Path, "rglob", files), patch.object(Path, "is_file", return_value=True), \
                patch.object(Path, "read_text", return_value=json.dumps(records)), \
                self.assertRaisesRegex(ValueError, "Duplicate exported attachment identity"):
            reader["artifacts"]([root])


class NativeContextTests(unittest.TestCase):
    method = "FeelTests/testEveryScreen()"
    context = {"job": "feel-screens-13", "method": method, "scenario": {"hour": "13"}}

    def read(self, logged_contexts, result="passed", extra=""):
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
        log = "Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' started.\n"
        log += "".join("    t = 1.0s " + reader["CONTEXT"] + json.dumps(value) + "\n" for value in logged_contexts)
        log += f"Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' {result} (1.0 seconds).\n" + extra
        def files(_self, pattern):
            return iter([Path("first.xcresult") / "database.sqlite3"] if pattern == "database.sqlite3" else [])
        def exists(file):
            return file.name == "first.log"
        try:
            with patch.object(Path, "rglob", files), patch.object(Path, "is_file", exists), \
                    patch.object(Path, "read_text", return_value=log), patch.object(sqlite3, "connect", return_value=connection):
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


if __name__ == "__main__":
    unittest.main()
