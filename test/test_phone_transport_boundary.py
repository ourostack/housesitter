"""#1959 boundary evidence, not phone acceptance or a transfer implementation.

Runs current page functions with fictional in-memory agents. No HTTP server,
daemon, device, filesystem store, identity override or saved diagnostic is used.
"""
import copy
import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

if sys.platform != "win32":
    from hermetic import tearDownModule  # noqa: F401

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
TURN = "11111111-1111-4111-8111-111111111111"
NEXT = "22222222-2222-4222-8222-222222222222"


class Endpoint:
    def __init__(self, name):
        spec = importlib.util.spec_from_file_location(name, ROOT / "device" / "page.py")
        self.page = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.page)
        self.name, self.available = name, True
        self.files, self.events, self.starts = {}, [], []
        self.permissions = []
        self.page.load = lambda key, default: copy.deepcopy(self.files.get(key, default))
        self.page.save = lambda key, value: self.files.update({key: copy.deepcopy(value)})
        self.page.waiting = lambda change=None: []
        self.page.next_up = lambda: None
        self.page.macs = lambda: [{"name": name}]
        self.page.Agent = self.agent
        self.page.begin = self.begin

    def agent(self):
        if not self.available:
            raise OSError("fictional endpoint unavailable")
        return self

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def ask(self, method, **params):
        if method != "session.load":
            raise AssertionError("unexpected agent operation: " + method)
        after, limit = params.get("afterSequence", 0), params["limit"]
        return {
            "events": copy.deepcopy([e for e in self.events if e["sequence"] > after][:limit]),
            "lastSequence": self.events[-1]["sequence"] if self.events else 0,
            "pendingPermissions": copy.deepcopy(self.permissions),
        }

    def event(self, turn, kind, text=None):
        self.events.append({
            "sequence": len(self.events) + 1,
            "turnId": turn,
            "type": kind,
            "occurredAt": "2027-01-01T00:00:00Z",
            "data": {} if text is None else {"text": text},
        })

    def begin(self, text, turn, about):
        if not self.available:
            raise OSError("fictional endpoint unavailable")
        if self.page.told(self, turn):
            return
        self.starts.append(turn)
        self.event(turn, "user_message", text)
        self.event(turn, "assistant_delivery", self.name + " fictional answer")
        self.event(turn, "turn_completed")

    def send(self, turn=TURN, **extra):
        return self.page.say(dict({"id": turn, "text": "Fictional request"}, **extra))


class PhoneTransportBoundary(unittest.TestCase):
    def setUp(self):
        self.a, self.b = Endpoint("Maple"), Endpoint("Cedar")
        self.network = patch("socket.socket", side_effect=AssertionError("network forbidden"))
        self.processes = patch("subprocess.Popen", side_effect=AssertionError("process forbidden"))
        self.network.start()
        self.processes.start()
        self.addCleanup(self.network.stop)
        self.addCleanup(self.processes.stop)

    def test_either_absent_before_send_can_leave_one_local_owner(self):
        for absent in ("a", "b"):
            with self.subTest(absent=absent):
                endpoints = [Endpoint("Maple"), Endpoint("Cedar")]
                endpoints[0 if absent == "a" else 1].available = False
                chosen = next(e for e in endpoints if e.available)
                self.assertEqual(chosen.send()[0], 200)
                self.assertEqual(sum(len(e.starts) for e in endpoints), 1)
                self.assertEqual(len([r for r in chosen.page.conversation()["said"]
                                     if r["from"] == "agent"]), 1)

    def test_both_up_selected_endpoint_is_the_only_one_sent_to(self):
        self.assertEqual(self.a.send()[0], 200)
        self.assertEqual((self.a.starts, self.b.starts), ([TURN], []))

    def test_missing_acceptance_response_same_endpoint_resend_starts_once(self):
        self.a.send()  # Discard the response, not the accepted action.
        self.assertEqual(self.a.send()[0], 200)
        self.assertEqual(self.a.starts, [TURN])
        self.assertEqual(self.a.page.say({"cancel": TURN}), (200, {"sent": True}))

    def test_cancel_before_acceptance_prevents_late_same_endpoint_send(self):
        self.assertEqual(self.a.page.say({"cancel": TURN}), (200, {"sent": False}))
        self.assertEqual(self.a.send()[0], 410)
        self.assertEqual(self.a.starts, [])

    def test_uncertain_destination_has_no_supported_transfer_capability(self):
        self.a.send()
        self.a.available = False
        self.assertEqual(self.a.page.say({"cancel": TURN})[0], 503)
        self.assertNotIn("moves", self.b.page.conversation())
        self.assertEqual(self.b.starts, [])
        self.a.available = True
        self.assertEqual(self.a.page.say({"cancel": TURN}), (200, {"sent": True}))
        self.assertEqual(self.a.starts, [TURN])

    def test_network_only_loss_replay_demonstrates_two_underlying_actions(self):
        self.a.send()
        self.a.available = False
        self.assertEqual(self.a.page.say({"cancel": TURN, "moved": True})[0], 503)
        self.assertEqual(self.b.send()[0], 200)
        self.assertEqual(self.a.starts + self.b.starts, [TURN, TURN],
                         "negative evidence: cross-copy replay violates no-duplicate-action")
        self.a.available = True
        for endpoint in (self.a, self.b):
            self.assertEqual(endpoint.page.say({"cancel": TURN}), (200, {"sent": True}))

    def test_moves_is_ignored_and_before_go_do_not_transfer_ownership(self):
        self.assertEqual(self.a.send(moves=True)[0], 200)
        self.assertNotIn("moves", self.a.page.conversation())
        self.assertEqual(self.b.page.say({"before": [{"from": "me", "text": "Fiction"}]})[0], 400)
        self.assertEqual(self.b.page.say({"go": TURN})[0], 400)
        self.assertEqual(self.b.starts, [])

    def test_recovery_preserves_local_records_not_one_cross_copy_history(self):
        self.a.send()
        self.a.available = False
        self.b.send(NEXT)
        self.a.available = True
        records = [endpoint.page.conversation()["said"] for endpoint in (self.a, self.b)]
        self.assertEqual([{r["id"] for r in rows} for rows in records], [{TURN}, {NEXT}])
        self.assertEqual(len(self.a.starts + self.b.starts), 2)

    def test_conversation_boundary_exposes_only_a_bounded_event_tail(self):
        for number in range(450):
            self.a.event(str(number), "assistant_delivery", "Fiction " + str(number))
        said = [row for row in self.a.page.conversation()["said"] if row["from"] == "agent"]
        self.assertEqual(len(said), 400)
        self.assertEqual((said[0]["text"], said[-1]["text"]), ("Fiction 50", "Fiction 449"))

    def test_permission_record_does_not_supply_original_turn_binding(self):
        self.a.permissions = [{"requestId": "fictional-permission", "title": "Fictional task",
                               "turnId": TURN}]
        asks = self.a.page.conversation()["asks"]
        self.assertEqual(asks, [{"id": "fictional-permission", "text": "Fictional task"}])
        self.assertNotIn("turn", asks[0],
                         "negative evidence: notification cannot identify the originating turn")


if __name__ == "__main__":
    unittest.main(verbosity=2)
