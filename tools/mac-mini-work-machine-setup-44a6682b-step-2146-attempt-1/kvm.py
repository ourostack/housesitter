import importlib.util
import json
import os
import pathlib
import sys

release = pathlib.Path(os.environ["RELEASE_ROOT"])
root = pathlib.Path(os.environ["PROOF_ROOT"])
sys.path.insert(0, str(release / "device"))
spec = importlib.util.spec_from_file_location("page", release / "device" / "page.py")
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
receipts = json.loads((root / "installed-receipts.json").read_text())
version = json.loads((release / "package.json").read_text())["version"]
for row in receipts:
    home = root / "kvm" / row["case"]
    home.mkdir(parents=True)
    page.HOME = str(home)
    now = 1800000000000
    page.save("config.json", {"owner": "synthetic-owner"})
    page.save("macs.json", {"synthetic-home": {"name": "Home", "agent": "verifier", "for": "synthetic-owner", "takes": True, "at": now, "since": now}})
    error = page.hear_asked(dict(row["report"], agent="verifier"), "synthetic-home", now)
    assert error is None, error
    kept = page.asked_for(now)
    print(json.dumps({"version": version, "case": row["case"], "kvm": kept}))
    if row["case"] == "claim-current" and version == "0.6.333":
        assert any(m["mac"] == "a Dev Box" for m in kept["macs"]), kept
