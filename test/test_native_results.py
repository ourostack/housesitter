import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
import struct
import subprocess
import sys
import unittest
from contextlib import nullcontext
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


class NativeMovieTests(unittest.TestCase):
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
