"""The fleet page (device/page.py): what it says about each Mac, who it answers, and what a Mac may tell it."""
import http.client
import importlib.util
import json
import os
import sys
import threading
import time
import unittest

from hermetic import ROOT, TMP, tearDownModule  # noqa: F401

spec = importlib.util.spec_from_file_location("page", os.path.join(ROOT, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
sys.path.insert(0, os.path.join(ROOT, "device"))
import sitter  # noqa: E402

NOW = 1800000000000
ME = {"Tailscale-User-Login": "ada@example.com"}


class PageCase(unittest.TestCase):
    def setUp(self):
        page.HOME = os.path.join(TMP, self.id())
        os.makedirs(page.HOME)
        self.put("config.json", {"name": "mini", "about": {"name": "Mac mini", "kind": "work", "agent": "Copilot"}})
        self.see("healthy")

    def put(self, name, value):
        with open(os.path.join(page.HOME, name), "w") as f:
            json.dump(value, f)

    def see(self, state, at=NOW, **more):
        self.put("status.json", dict({"state": state, "at": at, "obs": {}}, **more))


class Words(PageCase):
    def test_every_state_the_watchdog_can_reach_has_words(self):
        with open(os.path.join(ROOT, "spec", "watchdog-cases.json")) as f:
            states = set(json.dumps(json.load(f)).split('"')) & {"healthy", "degraded", "filevault", "hung", "off", "down", "unknown"}
        self.assertEqual(states | {"down", "unknown"}, set(page.WORDS))

    def test_a_healthy_mac_is_awake(self):
        m = page.own_mac(NOW)
        self.assertEqual((m["name"], m["kind"], m["agent"], m["word"], m["tone"]), ("Mac mini", "work", "Copilot", "Awake", "good"))

    def test_a_sitter_that_stopped_looking_is_never_shown_as_awake(self):
        self.see("healthy", at=NOW - 6 * 60000)
        self.assertEqual(page.own_mac(NOW)["word"], "No news")
        os.remove(os.path.join(page.HOME, "status.json"))
        self.assertEqual(page.own_mac(NOW)["word"], "No news")

    def test_a_mac_being_set_up_goes_by_its_own_name(self):
        self.see("filevault", setup={"mac": "M6 mini"})
        self.assertEqual([page.own_mac(NOW)[k] for k in ("name", "word")], ["M6 mini", "Being set up"])

    def test_the_page_never_carries_the_screen_or_what_the_sitter_holds(self):
        self.see("healthy", glimpse="SCREEN", secrets={"mac": True}, recent=[{"kind": "unlock"}])
        self.assertEqual(set(page.own_mac(NOW)), {"name", "kind", "agent", "word", "tone", "note", "at", "watts"})


class CheckIn(PageCase):
    def test_a_mac_that_checks_in_is_listed_and_goes_quiet_when_it_stops(self):
        self.assertIsNone(page.check_in({"name": "Studio", "kind": "personal", "agent": "Slugger", "problems": []}, NOW))
        self.assertEqual([m["name"] for m in page.macs(NOW)], ["Mac mini", "Studio"])
        self.see("healthy", at=NOW + 6 * 60000)
        late = page.macs(NOW + 6 * 60000)
        self.assertEqual([(m["name"], m["word"], m["tone"]) for m in late], [("Studio", "Not answering", "bad"), ("Mac mini", "Awake", "good")])

    def test_a_laptop_that_sleeps_is_nothing_to_look_at(self):
        page.check_in({"name": "Air", "laptop": True}, NOW - 9 * 3600000)
        air = page.macs(NOW)[-1]
        self.assertEqual((air["name"], air["word"], air["tone"]), ("Air", "Asleep or off", "quiet"))

    def test_a_problem_is_said_and_the_mac_comes_first(self):
        page.check_in({"name": "Studio", "problems": ["disk 3 GB free, below 20 GB"]}, NOW)
        first = page.macs(NOW)[0]
        self.assertEqual((first["name"], first["word"], first["note"]), ("Studio", "Needs a look", "Disk 3 GB free, below 20 GB."))

    def test_a_mac_gone_for_a_month_leaves(self):
        page.check_in({"name": "Old"}, NOW)
        page.check_in({"name": "New"}, NOW + page.GONE_MS)
        self.assertEqual([m["name"] for m in page.other_macs(NOW)], ["New"])

    def test_what_does_not_fit_is_refused(self):
        for bad in (None, [], {}, {"name": ""}, {"name": "a\nb"}, {"name": "x" * 65}, {"name": "x", "kind": "other"}, {"name": "x", "agent": 3}, {"name": "x", "problems": "all"}, {"name": "x", "problems": ["y" * 301]}):
            self.assertTrue(page.check_in(bad, NOW), bad)
        self.assertEqual(page.other_macs(NOW), [])


class Served(PageCase):
    def setUp(self):
        super().setUp()
        self.see("healthy", at=int(time.time() * 1000))
        self.server = page.serve(0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def ask(self, method, path, body=None, headers=ME):
        c = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        c.request(method, path, body=body, headers=headers)
        r = c.getresponse()
        out = r.status, r.read().decode("utf-8"), r
        c.close()
        return out

    def test_it_listens_on_loopback_only(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")

    def test_nobody_without_a_tailscale_sign_in_gets_anything(self):
        for method, path in (("GET", "/"), ("GET", "/api/macs"), ("GET", "/page.js"), ("POST", "/api/check-in")):
            self.assertEqual(self.ask(method, path, headers={})[0], 403, path)

    def test_the_first_page_already_has_the_macs(self):
        page.check_in({"name": "</script><b>x"})
        code, html, r = self.ask("GET", "/")
        self.assertEqual(code, 200)
        self.assertIn("Mac mini", html)
        self.assertNotIn("</script><b>", html)
        self.assertIn("default-src 'none'", r.getheader("Content-Security-Policy"))

    def test_every_file_the_page_asks_for_is_there_and_nothing_else_is(self):
        html = self.ask("GET", "/")[1]
        for path in [p.split('"')[0] for p in html.replace('src="', 'href="').split('href="')[1:]]:
            self.assertEqual(self.ask("GET", path)[0], 200, path)
        for path in ("/config.json", "/../page.py", "/page/../../config.json", "/%2e%2e/page.py"):
            self.assertEqual(self.ask("GET", path)[0], 404, path)

    def test_a_mac_checks_in_and_a_web_page_cannot(self):
        body = json.dumps({"name": "Studio"})
        self.assertEqual(self.ask("POST", "/api/check-in", body, dict(ME, Origin="https://evil.example"))[0], 403)
        self.assertEqual(self.ask("POST", "/api/check-in", "not json")[0], 400)
        self.assertEqual(self.ask("POST", "/api/check-in", body)[0], 200)
        self.assertEqual(sorted(m["name"] for m in json.loads(self.ask("GET", "/api/macs")[1])["macs"]), ["Mac mini", "Studio"])


class KeptBySitter(PageCase):
    def test_the_sitter_starts_the_page_once_and_again_when_it_ends(self):
        started, folder = [], os.path.join(ROOT, "device")
        sitter.HOME = page.HOME

        class Proc:
            code = None

            def poll(self):
                return self.code

        def popen(argv, **kw):
            started.append(argv)
            return Proc()
        p = sitter.keep_page(None, folder, popen)
        self.assertIs(sitter.keep_page(p, folder, popen), p)
        p.code = 1
        self.assertIsNot(sitter.keep_page(p, folder, popen), p)
        self.assertEqual([a[1] for a in started], [os.path.join(folder, "page.py")] * 2)
        self.assertIsNone(sitter.keep_page(None, page.HOME, popen), "a KVM without the page keeps watching")


if __name__ == "__main__":
    unittest.main()
