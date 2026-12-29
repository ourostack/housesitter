"""The job that keeps the line to Apple's push service open (src/push_line.py), with made-up packets. Nothing here is sent."""
from hermetic import tearDownModule  # noqa: F401  (first: a sandboxed HOME and a write tripwire)
import io
import os
import random
import socket
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
import push_line as P  # noqa: E402

mac = unittest.skipUnless(sys.platform == "darwin", "needs macOS")

CARD, ROUTER = b"\xbb" * 6, b"\xaa" * 6
MAC, APPLE = socket.inet_aton("192.0.2.5"), socket.inet_aton("17.0.0.9")


def frame(ours=True, seq=1000, ack=5000, size=0, flags=P.ACK, stamps=(7, 8), window=2048, extra=b"", sport=50000, ip_options=b"", cut=66, card=CARD, to=ROUTER):
    src, dst, a, b = (MAC, APPLE, sport, 5223) if ours else (APPLE, MAC, 5223, sport)
    options = (b"\1\1\x08\x0a" + struct.pack("!II", *stamps) if stamps else b"") + extra
    tcp = struct.pack("!HHIIBBHHH", a, b, seq, ack, (20 + len(options)) // 4 << 4, flags, window, 0, 0) + options
    ip = struct.pack("!BBHHHBBH", 0x40 | 5 + len(ip_options) // 4, 0, 20 + len(ip_options) + len(tcp) + size, 1, 0x4000, 64, 6, 0) + src + dst + ip_options
    return ((to + card if ours else CARD + ROUTER) + b"\x08\x00" + ip + tcp + b"x" * size)[:cut]


def tcpdump(raw, wanted, *how):
    with tempfile.NamedTemporaryFile() as f:
        f.write(struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 66, 1) + struct.pack("<IIII", 0, 0, len(raw), len(raw)) + raw)
        f.flush()
        return subprocess.run(["/usr/sbin/tcpdump", "-n", *how, "-r", f.name, wanted], capture_output=True, text=True).stdout


class Case(unittest.TestCase):
    def setUp(self):
        self.told = []
        self.lines = P.Lines(MAC, CARD, 60, tell=lambda **f: self.told.append(f))

    def saw(self, now, **f):
        self.lines.saw(frame(**f), now)

    def one(self, now):
        frames = self.lines.due(now)
        self.assertEqual(len(frames), 1)
        return P.parse(frames[0]), frames[0]


class Keepalive(Case):
    def test_it_is_old_news_to_the_far_end_with_the_macs_own_ack_window_and_stamps(self):
        self.saw(0, seq=1000, size=300, ack=5000)
        self.saw(0.1, ours=False, seq=5000, ack=1300, size=400)
        self.saw(0.2, seq=1300, ack=5400, window=99, stamps=(70, 80))
        p, _ = self.one(61)
        self.assertEqual((p["seq"], p["ack"], p["window"], p["size"], p["flags"]), (1299, 5400, 99, 0, P.ACK))
        self.assertEqual(p["stamps"], struct.pack("!II", 70, 80))
        self.assertEqual((p["src"], p["dst"], p["sport"], p["dport"], p["ether"]), (MAC, APPLE, 50000, 5223, ROUTER + CARD))

    def test_never_ahead_of_what_the_far_end_says_it_got(self):
        self.saw(0, seq=1000, size=300)
        self.saw(0.1, ours=False, ack=1300)
        self.saw(1, seq=1300, size=500)
        self.saw(1.1, ours=False, ack=1200)
        self.assertEqual(self.one(61)[0]["seq"], 1299)

    def test_the_sequence_wraps(self):
        self.saw(0, seq=0xFFFFFFF0, size=16)
        self.saw(1, ours=False, ack=0)
        self.assertEqual(self.one(61)[0]["seq"], 0xFFFFFFFF)
        self.saw(62, ours=False, ack=4)
        self.saw(63, seq=4)
        self.assertEqual(self.one(123)[0]["seq"], 3)

    def test_its_own_keepalive_coming_back_through_the_capture_changes_nothing(self):
        self.saw(0, seq=1000, size=300)
        self.saw(0.1, ours=False, ack=1300)
        _, first = self.one(60)
        self.lines.saw(first, 60)
        self.saw(60.1, ours=False, seq=5000, ack=1300)
        self.assertEqual(self.one(120)[1], first)

    def test_a_sack_is_not_repeated(self):
        self.lines.saw(frame(extra=b"\1\1\5\x0a" + b"\0" * 8, cut=200), 0)
        self.assertEqual(len(self.one(60)[1]), 66)

    def test_no_stamps_when_the_connection_has_none(self):
        self.saw(0, stamps=None)
        p, raw = self.one(60)
        self.assertIsNone(p["stamps"])
        self.assertEqual(len(raw), 54)

    @mac
    def test_tcpdump_finds_both_checksums_right(self):
        for stamps in (None, (1, 2), (0xFFFFFFFF, 0xFFFFFFFF)):
            for _ in range(20):
                raw = P.keepalive(P.parse(frame(stamps=stamps, ack=random.getrandbits(32), window=random.getrandbits(16))), random.getrandbits(32))
                said = tcpdump(raw, "", "-vv")
                self.assertIn("(correct)", said)
                self.assertNotIn("bad cksum", said)
                self.assertIn("length 0", said)


class When(Case):
    def test_only_once_the_mac_has_sent_nothing_for_a_minute(self):
        self.saw(0)
        self.assertEqual(self.lines.due(59.9), [])
        self.one(60)
        self.assertEqual(self.lines.due(119.9), [])

    def test_packets_from_the_far_end_do_not_put_it_off(self):
        self.saw(0)
        self.saw(50, ours=False)
        self.one(60)

    def test_a_new_connection_starts_at_the_macs_first_packet_after_the_handshake(self):
        self.saw(0, seq=4_000_000_000)
        self.saw(2, seq=10, flags=P.SYN)
        self.saw(2.1, ours=False, ack=11, flags=P.SYN | P.ACK)
        self.assertEqual(self.lines.due(100), [])
        self.saw(101, seq=11, ack=77)
        self.assertEqual(self.one(161)[0]["seq"], 10)

    def test_not_after_a_reset_or_a_goodbye_even_when_last_packets_follow(self):
        for flags in (P.RST, P.RST | P.ACK, P.FIN | P.ACK):
            for ours in (True, False):
                self.setUp()
                self.saw(0)
                self.saw(1, ours=ours, flags=flags)
                if flags & P.FIN:
                    self.saw(2)
                    self.saw(2, ours=False)
                self.assertEqual((self.lines.due(70), self.lines.due(500), self.lines.lines), ([], [], {}))

    def test_only_the_macs_own_card_can_start_or_change_one(self):
        self.saw(0, ours=False)
        self.saw(0, ours=False, flags=P.SYN)
        self.saw(0, card=b"\xcc" * 6)
        self.saw(0, to=b"\xff" * 6)
        self.assertEqual(self.lines.lines, {})
        self.saw(0)
        self.saw(1, card=b"\xcc" * 6, seq=9, window=1)
        self.assertEqual(self.one(60)[0]["window"], 2048)

    def test_there_is_an_end_to_how_many(self):
        for port in range(2000):
            self.saw(0, sport=port)
        self.assertEqual(len(self.lines.due(60)), P.MOST)

    def test_its_echo_does_not_replace_a_newer_packet_of_the_macs(self):
        self.saw(0, ack=5000)
        _, mine = self.one(60)
        self.saw(60, ack=6000)
        self.lines.saw(mine, 60)
        self.assertEqual(self.one(120)[0]["ack"], 6000)

    def test_each_connection_has_its_own_clock(self):
        self.saw(0)
        self.saw(30, sport=50001)
        self.assertEqual(self.one(60)[0]["sport"], 50000)
        self.assertEqual(self.one(90)[0]["sport"], 50001)

    def test_ten_without_an_answer_and_it_waits_for_the_macs_next_packet(self):
        self.saw(0)
        self.assertEqual(sum(len(self.lines.due(60 * n)) for n in range(1, 40)), 10)
        self.assertEqual(self.told, [{"asked": 50000, "unanswered_before": 1}, {"gave_up_on": 50000, "unanswered": 10}])
        self.saw(3000)
        self.one(3060)

    def test_an_answer_gives_it_ten_again(self):
        self.saw(0)
        for n in range(1, 40):
            self.one(60 * n)
            if n % 5 == 0:
                self.saw(60 * n + 1, ours=False)

    def test_another_macs_packets_are_left_alone(self):
        other = P.Lines(socket.inet_aton("192.0.2.6"), CARD, 60)
        other.saw(frame(), 0)
        other.saw(frame(ours=False), 0)
        self.assertEqual(other.lines, {})


class Says(Case):
    def test_an_answer_counts_once(self):
        self.saw(0)
        self.lines.due(60)
        self.saw(60.5, ours=False)
        self.saw(61, ours=False)
        self.lines.hour()
        self.lines.hour()
        self.assertEqual(self.told, [{"open": 1, "keepalives": 1, "answered": 1}, {"open": 1, "keepalives": 0, "answered": 0}])

    def test_a_reset_in_answer_says_so(self):
        self.saw(0)
        self.lines.due(60)
        self.saw(60.1, ours=False, flags=P.RST)
        self.assertEqual(self.told, [{"closed": 50000, "how": "reset", "answering_a_keepalive": True}])

    def test_data_that_arrives_after_minutes_with_none(self):
        self.saw(0, size=10)
        for n in range(1, 9):
            self.lines.due(60 * n)
            self.saw(60 * n + 0.1, ours=False)
        self.saw(500, ours=False, size=90)
        self.assertEqual(self.told, [{"data": 50000, "way": "in", "after_seconds_without": 500}])


class Runs(unittest.TestCase):
    where = ("en9", MAC, CARD)

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = folder.name + "/known.json"

    def test_a_restart_goes_on_with_a_silent_connection_at_once(self):
        before = P.Lines(MAC, CARD, 60)
        before.saw(frame(seq=1000, size=300, ack=5000), 0)
        before.saw(frame(ours=False, ack=1300), 0)
        before.saw(frame(sport=50001), 0)
        before.saw(frame(sport=50001, flags=P.FIN | P.ACK), 0)
        P.save(self.file, self.where, before)
        self.assertEqual(P.os.stat(self.file).st_mode & 0o777, 0o600)
        after = P.Lines(MAC, CARD, 60)
        P.load(self.file, self.where, after)
        now = P.time.monotonic()
        self.assertEqual(after.due(now), before.due(60))
        self.assertEqual(len(after.due(now + 61)), 1)

    def test_what_was_known_on_another_network_or_is_unreadable_is_left(self):
        before = P.Lines(MAC, CARD, 60)
        before.saw(frame(), 0)
        P.save(self.file, ("en8", MAC, CARD), before)
        for broken in (None, "", "{", "[]", '{"where": 1}', '{"where": %s, "lines": [["zz", 1]]}' % P.json.dumps(repr(self.where)), '{"where": %s, "lines": 3}' % P.json.dumps(repr(self.where))):
            if broken is not None:
                with open(self.file, "w") as f:
                    f.write(broken)
            lines = P.Lines(MAC, CARD, 60)
            P.load(self.file, self.where, lines)
            self.assertEqual(lines.lines, {})
        P.load(self.file + "-none", self.where, lines)

    def test_a_full_disk_does_not_stop_it(self):
        with mock.patch("builtins.print", side_effect=OSError(28, "No space left on device")):
            P.say(started=1)

    def test_what_it_asks_the_mac_for(self):
        with mock.patch.object(P.os, "open", side_effect=[OSError(16, "busy"), 77]) as opened, mock.patch.object(P.fcntl, "ioctl") as ioctl:
            self.assertEqual(P.open_sender("en9"), 77)
        self.assertEqual([c[0][0] for c in opened.call_args_list], ["/dev/bpf0", "/dev/bpf1"])
        self.assertEqual([c[0] for c in ioctl.call_args_list], [(77, 0x8020426C, b"en9" + b"\0" * 29), (77, 0x80044275, b"\1\0\0\0")])

    def test_a_changed_network_ends_it_and_a_missing_one_does_not(self):
        times = iter([0, 0, 0] + [40 * n for n in range(1, 60) for _ in range(2)])
        with mock.patch.object(P, "open_sender", return_value=77), mock.patch.object(P.os, "close"), mock.patch.object(P.subprocess, "Popen") as popen, \
             mock.patch.object(P.select, "select", return_value=([], [], [])), mock.patch.object(P.time, "monotonic", side_effect=times), \
             mock.patch.object(P, "network", side_effect=[None, self.where, ("en9", APPLE, CARD)]) as network:
            self.assertEqual(P.watch(self.where, P.Lines(MAC, CARD, 60), "tcp", self.file), "the network changed")
        self.assertEqual(network.call_count, 3)
        self.assertEqual(popen.call_args[0][0], ["/usr/sbin/tcpdump", "-i", "en9", "-n", "-p", "-U", "--immediate-mode", "-s", "66", "-w", "-", "tcp"])

    def test_a_failed_start_gives_the_device_back(self):
        with mock.patch.object(P.os, "open", return_value=77), mock.patch.object(P.os, "close") as close:
            with mock.patch.object(P.fcntl, "ioctl", side_effect=OSError("gone")), self.assertRaises(OSError):
                P.open_sender("en9")
            close.assert_called_once_with(77)
            close.reset_mock()
            with mock.patch.object(P.fcntl, "ioctl"), mock.patch.object(P.subprocess, "Popen", side_effect=OSError("too busy")), self.assertRaises(OSError):
                P.watch(self.where, P.Lines(MAC, CARD, 60), "", self.file)
            close.assert_called_once_with(77)

    def test_one_failed_send_does_not_stop_it_or_forget_the_connection(self):
        lines = P.Lines(MAC, CARD, 0)
        lines.saw(frame(), 0)
        dump = mock.Mock()
        with mock.patch.object(P, "open_sender", return_value=77), mock.patch.object(P.os, "close"), mock.patch.object(P.subprocess, "Popen", return_value=dump), \
             mock.patch.object(P.select, "select", side_effect=[([], [], []), ([], [], []), ([1], [], [])]), mock.patch.object(P.os, "read", return_value=b""), \
             mock.patch.object(P.os, "write", side_effect=OSError("no buffer")) as write, mock.patch("sys.stdout", new=io.StringIO()):
            self.assertEqual(P.watch(self.where, lines, "", self.file), "tcpdump stopped")
        self.assertEqual((write.call_count, len(lines.lines)), (2, 1))
        dump.kill.assert_called_once_with()

    @mac
    def test_the_filter_takes_apples_port_both_ways_and_never_one_of_the_macs_own(self):
        turned = lambda f: f[:26] + f[30:34] + f[26:30] + f[34:]  # the addresses swapped, the ports not
        frames = [frame(), frame(ours=False), turned(frame()), turned(frame(ours=False)), frame()[:30] + b"\x08\x08\x08\x08" + frame()[34:], frame()[:23] + b"\x11" + frame()[24:]]
        for want, one in zip([1, 1, 0, 0, 0, 0], frames):
            self.assertEqual(len(tcpdump(one, P.both_ways("net 17.0.0.0/8 and port 5223")).splitlines()), want)

    @mac
    def test_the_real_network_is_read(self):
        found = P.network()
        if found:
            self.assertEqual((len(found[1]), len(found[2])), (4, 6))


class Reads(unittest.TestCase):
    def capture(self, *frames, magic=b"\xd4\xc3\xb2\xa1", kind=1):
        return magic + b"\0" * 16 + struct.pack("<I", kind) + b"".join(struct.pack("<IIII", 0, 0, len(f), 999) + f for f in frames)

    def test_frames_whatever_way_the_bytes_are_split(self):
        want = [frame(), frame(ours=False, size=500), frame(stamps=None)]
        data = self.capture(*want)
        for step in (1, 7, 23, 1000):
            c = P.Capture()
            self.assertEqual([f for i in range(0, len(data), step) for f in c.frames(data[i:i + step])], want)

    def test_anything_but_ethernet_or_sense_is_an_error(self):
        for data in (self.capture(frame(), kind=0), self.capture(frame(), magic=b"\xa1\xb2\xc3\xd4"), self.capture(b"x" * 200)):
            with self.assertRaises(ValueError):
                list(P.Capture().frames(data))

    def test_ip_options_and_a_cut_off_timestamp(self):
        p = P.parse(frame(ip_options=b"\1" * 4, size=20))
        self.assertEqual((p["seq"], p["size"], p["stamps"]), (1000, 20, None))

    def test_broken_or_foreign_frames_are_skipped(self):
        good = frame(size=5)
        split = good[:20] + b"\x20\0" + good[22:]
        for bad in (b"", good[:53], good[:12] + b"\x86\xdd" + good[14:], good[:23] + b"\x11" + good[24:], split,
                    good[:46] + b"\x10" + good[47:], good[:16] + b"\0\x20" + good[18:]):
            self.assertIsNone(P.parse(bad))
        rnd = random.Random(1)
        for _ in range(20000):
            f = bytearray(good)
            for _ in range(rnd.randrange(1, 6)):
                f[rnd.randrange(len(f))] = rnd.randrange(256)
            P.parse(bytes(f)[:rnd.randrange(67)])


if __name__ == "__main__":
    unittest.main()
