"""Read Housesitter's native recordings without collapsing repeated XCTest methods.

Use: python scripts/native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]
The JSON is input to native-plan.mjs verify. Export xcresult attachments first.
No simulator, service, or xcresulttool is started here.
"""
import json
import hashlib
from pathlib import Path
import re
import sqlite3
import struct
import sys
import zlib


CONTEXT = "HOUSESITTER_NATIVE_CONTEXT "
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


def identifier(owner, method):
    return owner.split(".")[-1] + "/" + method + "()"


def context(title):
    return read_json(title[len(CONTEXT):]) if title.startswith(CONTEXT) else None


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
        for log in sorted(root.rglob("test.log")):
            cases.extend(log_cases(log, root))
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
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colour]
    passes = [(0, 0, 1, 1)] if not interlace else [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
    rows = []
    for x, y, dx, dy in passes:
        pass_width = max(0, (width - x + dx - 1) // dx)
        pass_height = max(0, (height - y + dy - 1) // dy)
        if pass_width:
            rows.extend([1 + (pass_width * depth * channels + 7) // 8] * pass_height)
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
    return {"width": width, "height": height, "validation": "png-decoded"}


def movie_metadata(data):
    durations = []
    samples = 0
    media_bytes = 0

    def atoms(start, end):
        nonlocal samples, media_bytes
        offset = start
        while offset < end:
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
            payload = data[offset + header:offset + size]
            if kind in (b"moov", b"trak", b"mdia", b"minf", b"stbl"):
                atoms(offset + header, offset + size)
            elif kind == b"mvhd":
                if len(payload) < 20 or payload[0] not in (0, 1):
                    raise ValueError("Invalid MP4 movie header")
                if payload[0] == 0:
                    scale, duration = struct.unpack(">II", payload[12:20])
                else:
                    if len(payload) < 32:
                        raise ValueError("Truncated MP4 movie duration")
                    scale = struct.unpack(">I", payload[20:24])[0]
                    duration = struct.unpack(">Q", payload[24:32])[0]
                if scale <= 0:
                    raise ValueError("Invalid MP4 time scale")
                durations.append(duration / scale)
            elif kind == b"stsz":
                if len(payload) < 12:
                    raise ValueError("Truncated MP4 sample table")
                samples += struct.unpack(">I", payload[8:12])[0]
            elif kind == b"mdat":
                media_bytes += len(payload)
            offset += size

    atoms(0, len(data))
    if len(durations) != 1 or samples <= 0 or media_bytes <= 0:
        raise ValueError("MP4 has no single timed movie with recorded samples")
    return {"movie": True, "seconds": durations[0], "samples": samples, "mediaBytes": media_bytes}


def artifacts(roots):
    result = []
    physical_files = set()
    for index, root in enumerate(roots):
        exported = {}
        for manifest in root.rglob("manifest.json"):
            records = read_json(manifest.read_text(encoding="utf-8"))
            if not isinstance(records, list):
                raise ValueError(f"Malformed exported attachment manifest: {manifest.name}")
            for record in records:
                for attachment in record["attachments"]:
                    filename = attachment["exportedFileName"]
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
                        "method": record.get("testIdentifier", record.get("testName")),
                        "group": group[1] if group else None,
                    }
        for file in sorted(root.rglob("*")):
            if not file.is_file() or file.suffix.lower() not in (".png", ".mp4", ".json", ".txt"):
                continue
            if file.name == "manifest.json":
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
                item["validation"] = "mp4-parsed"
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
    return {"job": job, "cases": read_cases(roots[0]), "artifacts": artifacts(roots),
            "note": "Raw attempt. Supply hosted duration, producer and owned shutdown evidence before verification."}


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise ValueError("Use native-results.py JOB RESULT_DIRECTORY [ATTACHMENT_DIRECTORY ...]")
    print(json.dumps(read(sys.argv[1], [Path(path) for path in sys.argv[2:]]), ensure_ascii=True))
