"""Disposable loopback page and local v2 daemon for the #1959 native-client comparison."""
import importlib.util
import json
import os
import sys
import threading
import time

root, home, name = sys.argv[1:4]
sys.path.insert(0, os.path.join(root, "test"))
from fake_v2 import FakeV2

spec = importlib.util.spec_from_file_location("phone_page", os.path.join(root, "device", "page.py"))
page = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page)
page.HOME = home
page.socket.getfqdn = lambda host="": "localhost"
page.AGENTS = os.path.join(home, "agents")
bundle = os.path.join(page.AGENTS, "Housesitter.ouro")
os.makedirs(bundle, exist_ok=True)
with open(os.path.join(bundle, "agent.json"), "w") as file:
    json.dump({"enabled": True}, file)
page.save("config.json", {"name": name, "about": {"name": name}})
page.save("status.json", {"state": "healthy", "at": int(time.time() * 1000), "obs": {}})
page.Handler.person = lambda self: True
page.Handler.owner = lambda self: True
page.Handler.from_app = lambda self: self.headers.get("Origin", "").startswith("http://127.0.0.1:")
page.tell_phones = lambda *args: None
page.work = lambda: {"now": None, "past": []}
daemon = FakeV2(os.path.join(bundle, "state"))


def finish():
    finished = set()
    accepted = page.load("accepted.json", [])
    while True:
        with daemon.lock:
            turns = list(daemon.turns)
        for turn in turns:
            if turn not in finished:
                with daemon.lock:
                    message = daemon.said[-1]["text"]
                accepted.append({"turn": turn, "generation": os.getpid()})
                page.save("accepted.json", accepted)
                words = page.about_and_words(message)[1]
                daemon.finish(turn, "%s answers: %s" % (name, words))
                finished.add(turn)
        time.sleep(0.05)


threading.Thread(target=finish, daemon=True).start()
original_get, original_post, original_answer, original_say = (
    page.Handler.do_GET, page.Handler.do_POST, page.Handler.answer, page.say
)


def say(body):
    result = original_say(body)
    if result[0] == 200 and body.get("text") and os.path.exists(os.path.join(home, "lose-response")):
        with open(os.path.join(home, "network-down"), "w"):
            pass
    return result


def answer(self, *args):
    if os.path.exists(os.path.join(home, "network-down")):
        self.close_connection = True
        return
    original_answer(self, *args)


def get(self):
    if os.path.exists(os.path.join(home, "network-down")):
        self.close_connection = True
        return
    original_get(self)


def post(self):
    if os.path.exists(os.path.join(home, "network-down")):
        self.close_connection = True
        return
    original_post(self)


page.Handler.do_GET, page.Handler.do_POST, page.Handler.answer, page.say = get, post, answer, say
server = page.serve(page.load("port.json", 0))
page.save("port.json", server.server_address[1])
print("http://127.0.0.1:%d" % server.server_address[1], flush=True)
server.serve_forever()
