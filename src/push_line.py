"""Finds out within a minute or so when this Mac's connection to Apple's push service has died (ourostack/ouroboros#3791).

After some quiet minutes the connection is sometimes dead and nothing tells the Mac, so texts wait at Apple until
macOS next sends something, up to 10 minutes later. When this Mac has sent nothing on the connection for a minute,
this sends an ordinary TCP keepalive for it (RFC 9293, 3.8.4: no data, one before the next sequence number). A live
far end answers it. If the connection is dead, the answer is a reset, and macOS connects again at once. If it dies
because something on the way forgets quiet connections, which isn't proven, never being quiet keeps it alive too.

It reads packet headers through tcpdump, not contents, and changes no setting. It needs root. It learns a
connection from the next packet the Mac sends on it, and keeps what it knows in a file until the Mac restarts, so
only a connection that's already silent the very first time it runs has to wait for that.
"""
import argparse, errno, fcntl, json, os, select, signal, socket, struct, subprocess, sys, time

FIN, SYN, RST, ACK = 1, 2, 4, 16
GIVE_UP = 10  # unanswered keepalives in a row
MOST = 256  # connections; Apple's is one or two
HEADERS = 66  # Ethernet, IP and TCP with a timestamp


def say(**fields):
    try:
        print(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **fields}), flush=True)
    except OSError:  # a full disk is no reason to stop
        pass


def checksum(data):
    data += b"\0" * (len(data) % 2)
    total = sum(struct.unpack(f"!{len(data) // 2}H", data))
    while total >> 16:
        total = (total & 0xFFFF) + (total >> 16)
    return ~total & 0xFFFF


def parse(frame):
    """What one Ethernet frame's TCP header says, or None if it isn't whole IPv4 TCP."""
    if len(frame) < 54 or frame[12:14] != b"\x08\x00" or frame[14] >> 4 != 4 or frame[23] != 6:
        return None
    if struct.unpack("!H", frame[20:22])[0] & 0x3FFF:  # a piece of a split packet
        return None
    tcp = 14 + (frame[14] & 15) * 4
    if tcp < 34 or len(frame) < tcp + 20:
        return None
    sport, dport, seq, ack, offset, flags, window = struct.unpack("!HHIIBBH", frame[tcp:tcp + 16])
    head = (offset >> 4) * 4
    size = struct.unpack("!H", frame[16:18])[0] - (tcp - 14) - head
    if head < 20 or size < 0:
        return None
    options, stamps = frame[tcp + 20:tcp + head], None
    while options and options[0]:
        if options[0] == 1:
            options = options[1:]
        elif len(options) < 2 or options[1] < 2:
            break
        else:
            if options[0] == 8 and options[1] == 10 and len(options) >= 10:
                stamps = options[2:10]
            options = options[options[1]:]
    return dict(ether=frame[:12], src=frame[26:30], dst=frame[30:34], sport=sport, dport=dport, seq=seq, ack=ack,
                flags=flags, window=window, stamps=stamps, size=size)


def keepalive(last, acked):
    """The frame that asks the far end whether it's still there, made from the Mac's own last packet. Its place is one
    before what the far end has said it got, so it's always old news there: it's answered, and nothing else in it counts."""
    options = b"\1\1\x08\x0a" + last["stamps"] if last["stamps"] else b""
    length = 20 + len(options)
    tcp = struct.pack("!HHIIBBHHH", last["sport"], last["dport"], (acked - 1) & 0xFFFFFFFF, last["ack"],
                      length // 4 << 4, ACK, last["window"], 0, 0) + options
    pseudo = last["src"] + last["dst"] + struct.pack("!BBH", 0, 6, length)
    tcp = tcp[:16] + struct.pack("!H", checksum(pseudo + tcp)) + tcp[18:]
    ip = struct.pack("!BBHHHBBH", 0x45, 0, 20 + length, 0, 0x4000, 64, 6, 0) + last["src"] + last["dst"]
    ip = ip[:10] + struct.pack("!H", checksum(ip)) + ip[12:]
    return last["ether"] + b"\x08\x00" + ip + tcp


class Lines:
    """What the wire has shown of each connection. One is here from the Mac's own next packet on it until it closes."""

    def __init__(self, address, card, quiet, tell=say, each=False):
        self.address, self.card, self.quiet, self.tell, self.each = address, card, quiet, tell, each
        self.lines, self.asks, self.answers = {}, 0, 0

    def saw(self, frame, now):
        p = parse(frame)
        if not p:
            return
        if p["src"] == self.address and p["ether"][6:] == self.card:
            key = (p["sport"], p["dst"], p["dport"])
            line = self.lines.get(key)
            if p["flags"] & (SYN | RST) or not p["flags"] & ACK:
                self.lines.pop(key, None)
                return
            if line and (line["over"] or frame == line["mine"]):
                return
            if p["ether"][0] & 1 or not line and len(self.lines) >= MOST:  # sent to everyone: not the Mac's doing
                return
            line = line or self.lines.setdefault(key, dict(acked=p["seq"], asked=0, data=now, mine=None))
            line.update(last=p, frame=frame, sent=now, over=bool(p["flags"] & FIN))
        elif p["dst"] == self.address:
            key = (p["dport"], p["src"], p["sport"])
            line = self.lines.get(key)
            if not line or line["over"]:
                return
            asked, line["asked"] = line["asked"], 0
            if asked:
                self.answers += 1
                if self.each or asked > 1:
                    self.tell(answered=key[0], unanswered_before=asked - 1)
            if p["flags"] & (RST | FIN):
                line["over"] = True
                self.tell(closed=key[0], how="reset" if p["flags"] & RST else "finished", answering_a_keepalive=asked > 0)
                return
            if p["flags"] & ACK and 0 < (p["ack"] - line["acked"]) & 0xFFFFFFFF < 0x80000000:  # sequence numbers wrap
                line["acked"] = p["ack"]
        else:
            return
        if p["size"]:
            if now - line["data"] >= 240:
                self.tell(data=key[0], way="out" if p["src"] == self.address else "in", after_seconds_without=round(now - line["data"]))
            line["data"] = now

    def due(self, now):
        """The keepalives to send now."""
        frames = []
        for key, line in list(self.lines.items()):
            if line["over"] and now - line["sent"] >= 120:  # until then, so its last packets don't bring it back
                del self.lines[key]
            if line["over"] or now - line["sent"] < self.quiet:
                continue
            if line["asked"] == GIVE_UP:
                del self.lines[key]
                self.tell(gave_up_on=key[0], unanswered=GIVE_UP)
                continue
            if self.each or line["asked"] == 1:
                self.tell(asked=key[0], unanswered_before=line["asked"])
            line.update(asked=line["asked"] + 1, sent=now, mine=keepalive(line["last"], line["acked"]))
            self.asks += 1
            frames.append(line["mine"])
        return frames

    def known(self):
        return [[l["frame"].hex(), l["acked"]] for l in self.lines.values() if not l["over"]]

    def remember(self, known, now):
        """Takes up connections an earlier run knew, and asks about each at once."""
        for frame, acked in known:
            self.saw(bytes.fromhex(frame), now)
        for line, (_, acked) in zip(self.lines.values(), known):
            line.update(acked=acked, sent=now - self.quiet)

    def hour(self):
        self.tell(open=sum(not l["over"] for l in self.lines.values()), keepalives=self.asks, answered=self.answers)
        self.asks = self.answers = 0


class Capture:
    """Takes tcpdump's output apart into frames."""

    def __init__(self):
        self.buffer, self.begun = b"", False

    def frames(self, got):
        self.buffer += got
        if not self.begun:
            if len(self.buffer) < 24:
                return
            if self.buffer[:4] != b"\xd4\xc3\xb2\xa1" or self.buffer[20:24] != b"\1\0\0\0":
                raise ValueError("this network doesn't give Ethernet frames")
            self.buffer, self.begun = self.buffer[24:], True
        while len(self.buffer) >= 16:
            size = struct.unpack("<I", self.buffer[8:12])[0]
            if size > HEADERS:
                raise ValueError("tcpdump's output makes no sense")
            if len(self.buffer) < 16 + size:
                return
            frame, self.buffer = self.buffer[16:16 + size], self.buffer[16 + size:]
            yield frame


def network():
    """The interface that leads out, this Mac's address on it and its card's own number, or None while there is none."""
    def ask(*command):
        try:
            return subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=60).stdout
        except (OSError, subprocess.TimeoutExpired):
            return ""
    name = next((l.split()[1] for l in ask("/sbin/route", "-n", "get", "default").splitlines() if "interface:" in l), None)
    address = ask("/usr/sbin/ipconfig", "getifaddr", name).strip() if name else None
    card = next((l.split()[1] for l in ask("/sbin/ifconfig", name).splitlines() if l.startswith("\tether ")), None) if address else None
    return (name, socket.inet_aton(address), bytes.fromhex(card.replace(":", ""))) if card else None


def both_ways(far):
    """tcpdump's filter for packets to and from the far end, so a port of the Mac's own never matches."""
    return "tcp and (" + " or ".join("(" + " and ".join(f"{way} {part}" for part in far.split(" and ")) + ")" for way in ("src", "dst")) + ")"


def open_sender(interface):
    for n in range(256):
        try:
            fd = os.open(f"/dev/bpf{n}", os.O_WRONLY)
        except OSError as error:
            if error.errno != errno.EBUSY:
                raise
            continue
        try:
            fcntl.ioctl(fd, 0x8020426C, struct.pack("16s16x", interface.encode()))  # BIOCSETIF
            fcntl.ioctl(fd, 0x80044275, struct.pack("I", 1))  # BIOCSHDRCMPLT: send the frame as it is
        except OSError:
            os.close(fd)
            raise
        return fd
    raise OSError("every /dev/bpf is in use")


def load(file, where, lines):
    try:
        with open(file) as f:
            saved = json.load(f)
        if saved["where"] == repr(where):
            lines.remember(saved["lines"], time.monotonic())
    except (OSError, ValueError, KeyError, TypeError):  # none yet, or cut short: it learns them again
        pass


def save(file, where, lines):
    """For root alone: sequence numbers would help somebody break into a connection."""
    try:
        with open(os.open(file + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump(dict(where=repr(where), lines=lines.known()), f)
        os.rename(file + ".new", file)
    except OSError as error:
        say(not_saved=str(error))


def watch(where, lines, wanted, file):
    """Keeps the connections on one network open. Returns why it stopped."""
    capture, dump, sender = Capture(), None, open_sender(where[0])
    try:
        dump = subprocess.Popen(["/usr/sbin/tcpdump", "-i", where[0], "-n", "-p", "-U", "--immediate-mode", "-s", str(HEADERS), "-w", "-", wanted],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        save(file, where, lines)
        looked = told = time.monotonic()
        while True:
            if select.select([dump.stdout], [], [], 5)[0]:
                got = os.read(dump.stdout.fileno(), 65536)
                if not got:
                    return "tcpdump stopped"
                for frame in capture.frames(got):
                    lines.saw(frame, time.monotonic())
            for frame in lines.due(time.monotonic()):
                try:
                    os.write(sender, frame)
                except OSError as error:  # it counts as unanswered, and the next one is a minute away
                    say(not_sent=str(error))
            now = time.monotonic()
            if now - told >= 3600:
                told = now
                lines.hour()
            if now - looked >= 30:
                looked = now
                save(file, where, lines)
                if network() not in (where, None):  # None: briefly offline, or the Mac was too busy to say
                    return "the network changed"
    finally:
        save(file, where, lines)
        os.close(sender)
        if dump:
            dump.kill()
            dump.wait()


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--quiet", type=float, default=60)
    args.add_argument("--from", dest="far", default="net 17.0.0.0/8 and port 5223", help="the far end, in tcpdump's words")
    args.add_argument("--file", default="/var/run/bot.ouro.housesitter.push-line.json", help="where it keeps what it knows")
    args.add_argument("--each", action="store_true", help="say every keepalive and answer")
    args = args.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    last = lines = why = None
    say(started=args.far, quiet=args.quiet)
    while True:
        where = network()
        if where and where != last:
            last, lines = where, Lines(*where[1:], args.quiet, each=args.each)
            load(args.file, where, lines)
            say(on=where[0], known_already=len(lines.lines))
        said = why
        try:
            why = watch(where, lines, both_ways(args.far), args.file) if where else "no network"
        except (OSError, ValueError) as error:
            why = str(error)
        if why != said:
            say(waiting=why)
        time.sleep(10)


if __name__ == "__main__":
    main()
