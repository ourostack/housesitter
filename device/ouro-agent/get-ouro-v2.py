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
import urllib.error
import urllib.request

API = os.environ.get("HOUSESITTER_GITHUB_API", "https://api.github.com") + "/repos/ourostack/ouroboros"
WANT = "-aarch64-unknown-linux-gnu.tar.gz"


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "housesitter"}), timeout=120)


def ask(what):
    """GitHub's API, as this KVM's GitHub account when it has one: without, everything in the house shares 60 questions an hour."""
    try:
        with open(os.environ.get("HOUSESITTER_TOKEN_FILE", "/userdata/ouro/secrets/github-token")) as f:
            token = f.read().strip()
    except OSError:
        token = ""
    request = urllib.request.Request(API + what, headers={"User-Agent": "housesitter"})
    if token:
        request.add_unredirected_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(request, timeout=120) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if not token or e.code != 401:
            raise
    with get(API + what) as r:  # the token has ended, and these answers are public
        return json.load(r)


def newest():
    """The build for this KVM with the highest v2 number. The list of releases is no help: the old engine fills it. A tag can be there
    before its release, so the next ones down are tried too."""
    tags = [t["ref"].rsplit("/", 1)[1] for t in ask("/git/matching-refs/tags/v2-")]
    number = lambda tag: tuple(int(n) for n in tag[len("v2-"):].split("."))
    for tag in sorted((t for t in tags if t[len("v2-"):].replace(".", "").isdigit()), key=number, reverse=True)[:10]:
        try:
            assets = ask("/releases/tags/" + tag)["assets"]
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            continue
        for a in assets:
            if a["name"].endswith(WANT) and str(a.get("digest")).startswith("sha256:"):
                return a
    raise SystemExit("no ouro-v2 release for this KVM was found")


def main(folder):
    asset = newest()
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
