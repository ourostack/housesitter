import http.client
import importlib.util
import json
import os
import pathlib
import subprocess
import threading

release = pathlib.Path(os.environ["PROBE_RELEASE"])
output = pathlib.Path(os.environ["PROBE_EVIDENCE"])
output.mkdir(parents=True, exist_ok=True)
spec = importlib.util.spec_from_file_location("released_page", release / "device" / "page.py")
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
now = 1800000000000
page.time.time = lambda: now / 1000
page.socket.getfqdn = lambda host="": "localhost"
real_may_control = page.may_control


def fictional_whois(command, **kwargs):
    if command != ["tailscale", "whois", "--json", "100.64.0.1"]:
        raise RuntimeError(f"Unexpected fictional identity lookup: {command}")
    return subprocess.CompletedProcess(command, 0, json.dumps({
        "UserProfile": {"LoginName": "evaluator@example.invalid"},
        "Node": {"Hostinfo": {"OS": "iOS"}},
    }))


page.may_control = lambda login, address: real_may_control(login, address, run=fictional_whois)
observations = []

for scenario in ("legacy-rejoin", "identified-rejoin", "sequential-twins", "overlapping-twins", "twins-then-rejoin", "list-only-rejoin", "delayed-old-list"):
    page.HOME = str(output / scenario)
    pathlib.Path(page.HOME).mkdir()
    page.save("config.json", {"owner": "evaluator@example.invalid", "name": "Fictional house", "about": {"name": "House"}})
    page.save("status.json", {"state": "healthy", "at": now, "obs": {}})
    server = page.serve(0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    headers = {"Tailscale-User-Login": "evaluator@example.invalid"}

    def request(method, route, address=None, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
        sent_headers = dict(headers)
        sent_headers["X-Forwarded-For"] = address or "100.64.0.1"
        connection.request(method, route, json.dumps(body) if body is not None else None, sent_headers)
        response = connection.getresponse()
        value = json.loads(response.read())
        connection.close()
        if response.status != 200:
            raise RuntimeError(f"{scenario}: {route}: {response.status}: {value}")
        return value

    def report(address, identity=None, list_only=False):
        body = {"name": "Studio", "agent": "Fictional agent", "takes": True}
        if identity:
            body["mac_id"] = identity
        if list_only:
            body = {"asked_from": "Studio", "agent": "Fictional agent", "takes": True, "full": body, **({"mac_id": identity} if identity else {})}
        request("POST", "/api/check-in", address, body)
        request("POST", "/api/asked", address, {"agent": "Fictional agent", "asks": [{"id": address, "words": "Paint the fictional shed", "asked": 1, "changed": 2, "waits": False, "parts": [{"text": "Choose fictional paint", "done": False, "who": None}]}], "leave": []})

    one = "11111111-1111-4111-8111-111111111111"
    two = "22222222-2222-4222-8222-222222222222"
    try:
        now = 1800000000000
        report("100.64.0.9", None if scenario in ("legacy-rejoin", "overlapping-twins", "delayed-old-list") else one, scenario == "list-only-rejoin")
        now += 60000
        report("100.64.0.8", two if scenario in ("sequential-twins", "twins-then-rejoin") else None if scenario in ("legacy-rejoin", "overlapping-twins", "delayed-old-list") else one, scenario == "list-only-rejoin")
        if scenario == "overlapping-twins":
            now += 60000
            report("100.64.0.9")
        if scenario == "twins-then-rejoin":
            now += 60000
            report("100.64.0.7", one)
        if scenario == "delayed-old-list":
            now += 60000
            request("POST", "/api/asked", "100.64.0.9", {"agent": "Fictional agent", "asks": [], "leave": []})
        now = 1800000000000 + page.QUIET_MS + 60000
        page.save("status.json", {"state": "healthy", "at": now, "obs": {}})
        macs = request("GET", "/api/macs")
        asked = request("GET", "/api/asked")
        rows = [m for m in macs["macs"] if m["name"] == "Studio"]
        result = {"scenario": scenario, "macs": rows, "asked": asked, "syntheticNow": now}
        observations.append(result)
        print(json.dumps(result), flush=True)
        (output / "page-observations.json").write_text(json.dumps(observations, indent=2))
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        if thread.is_alive():
            raise RuntimeError("Owned fictional HTTP server did not exit")
