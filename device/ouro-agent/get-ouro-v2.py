#!/usr/bin/env python3
"""Puts the newest ouro-v2 for this KVM into a folder. The firmware has no curl; Python checks the archive against the SHA-256 GitHub
keeps of it before anything is unpacked. Usage: get-ouro-v2.py <folder>"""
import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
import urllib.request

API = os.environ.get("HOUSESITTER_GITHUB_API", "https://api.github.com") + "/repos/ourostack/ouroboros/releases?per_page=30"
WANT = "-aarch64-unknown-linux-gnu.tar.gz"


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "housesitter"}), timeout=120)


def newest(releases):
    """The v2 release with the highest number that has a build for this KVM: GitHub lists by date, and a release can be put out late."""
    number = lambda tag: tuple(int(n) for n in tag[len("v2-"):].split("."))
    ours = [(number(r["tag_name"]), a) for r in releases if r["tag_name"].startswith("v2-") and r["tag_name"][3:].replace(".", "").isdigit() and not r.get("draft")
            for a in r["assets"] if a["name"].endswith(WANT) and str(a.get("digest")).startswith("sha256:")]
    if not ours:
        raise SystemExit("no ouro-v2 release for this KVM was found")
    return max(ours, key=lambda o: o[0])[1]


def main(folder):
    with get(API) as r:
        asset = newest(json.load(r))
    os.makedirs(folder, exist_ok=True)
    work = tempfile.mkdtemp(dir=os.path.dirname(os.path.abspath(folder)))
    try:
        path, seen = os.path.join(work, "a.tgz"), hashlib.sha256()
        with get(asset["browser_download_url"]) as r, open(path, "wb") as f:
            for part in iter(lambda: r.read(1 << 18), b""):
                seen.update(part)
                f.write(part)
        if "sha256:" + seen.hexdigest() != asset["digest"]:
            raise SystemExit("%s isn't what GitHub published, so it wasn't installed" % asset["name"])
        with tarfile.open(path) as t:
            for m in t:
                if m.isfile() and "/" in m.name and os.path.basename(m.name) != "LICENSE":
                    to = os.path.join(folder, os.path.basename(m.name))
                    with t.extractfile(m) as src, open(to + ".new", "wb") as out:
                        shutil.copyfileobj(src, out)
                    os.chmod(to + ".new", 0o755)
                    os.replace(to + ".new", to)
    finally:
        shutil.rmtree(work)


if __name__ == "__main__":
    main(sys.argv[1])
