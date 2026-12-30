# Hardware

## What to plug in

| Cable | From | To | Why it matters |
| --- | --- | --- | --- |
| HDMI | the Mac's own HDMI port, or a USB-C-to-HDMI adapter in one of its own ports | the KVM's HDMI in | A dock can drop the picture when the Mac restarts. |
| USB-C | the KVM's keyboard/mouse port | a port **on the Mac itself** | At the FileVault screen the Mac only sees its own ports, not a dock's or a hub's. |
| Ethernet | the KVM | your network | PoE powers the Comet too. Otherwise use its USB-C power port, from a wall adapter or a dock port that stays powered when the Mac restarts. |
| Power (optional) | the Mac's power cord | a smart plug | Lets the sitter restart a Mac that froze. |

On the Mac, once:

```sh
sudo pmset -a $(pmset -g cap | grep -ow autorestartatconnect || echo autorestart) 1     # start when power is connected
sudo pmset -a displaysleep 0    # keeps the KVM's picture alive; a dark screen reads as "can't see", and gets you a message
```

## The KVM's display on the Mac

macOS sees the KVM as one more display (the Comet shows up as "GLKVM", at 2560x1440). Set it up once, when you plug the KVM in, and then leave it alone:

- **Keep whatever mode the Mac picks.** housesitter reads any resolution, and it never changes one.
- **Extended, never mirrored**, so your own displays keep their modes.
- **Touch your main display only at one outer corner** in the arrangement, so the pointer can't wander onto a screen nobody is looking at.

**Never change the KVM's EDID, or the Mac's display mode, while the Mac is running.** On 2026-11-08 we wrote a 1080p EDID to our Comet while our Mac mini was up. Within 10 seconds the Mac's login window and its authentication services (AppSSODaemon, coreautha, PlatformSSOUIAgent) crashed. The user's session ended, and every agent on the Mac went with it. It looked frozen from outside, but it wasn't: no reboot, no panic, and no hang. The password we typed through the KVM never reached a password field (the Mac's logs show no authentication attempt), and our first Escape had moved the fresh login window to its user grid. The password was right all along. A person logging in at the Mac brought it back. housesitter's client has no EDID call, `adopt` accepts whatever mode arrives, and the sitter never presses Escape at a login window.

## The KVM

**GL.iNet Comet PoE (GL-RM1PE)**, about $100. It runs GLKVM, GL.iNet's GPLv3 fork of PiKVM's kvmd, with the same HTTP API. What real units do, and what housesitter does about it:

| On a real unit | housesitter |
| --- | --- |
| The REST API ships **off**; every `/api/*` answers 404 | `adopt` turns it on over SSH and keeps the original nginx config. A firmware update can turn it off again; run `adopt` again after one. The sitter never needs it: it talks to kvmd's own socket. |
| A new unit's admin password is set on its first-run web page when the API is off | `adopt` makes the password, keeps it in your Keychain, puts it on the clipboard and opens the page: the one paste you do. |
| The video encoder runs only while a viewer is connected, so a headless snapshot answers 503 | Every snapshot and OCR holds a stream open first, on the KVM and over HTTPS. |
| At high resolutions a "JPEG" snapshot can be an H.264 frame | The sitter checks and tries MJPEG. On firmware V1.7.1 at 2560x1440 that changes nothing, so it puts the encoder back and decodes one keyframe on the KVM itself with its own `ffmpeg` (about 2 s). |
| At 2560x1440 and 60 fps a keyframe came every 60 frames, with `h264_gop` at 30 and `ustreamer-dump --key-required` | The sitter reads 90 frames (about 1.5 s), and once more for 240 if none held a keyframe. Reading 30, as it did until 0.6.161, it saw the screen in 11 of 24 looks; reading 90, in 24 of 24 (firmware V1.5.1, 2026-12-23). |
| On firmware V1.7.1 at 2560x1440, kvmd's OCR answers HTTP 500 (no tesseract on the device) | The sitter doesn't ask, and reads its own decoded frames instead: a menu bar means a desktop (and the clock at its right end must keep changing). It types only where it can match the password field itself on that frame. |
| A Mac boot re-enumerates the KVM's USB keyboard; HDMI coming back alone does not | The boot watch uses that to know when to look closely. A boot alone never authorises typing. |
| Its dropbear SSH server (2019.78 on firmware V1.7.1) refuses ed25519 keys | housesitter uses an ECDSA key. |
| Firmware V1.5.1, as a new Comet PoE ships with it: no `ssh_key` call in the API (HTTP 404) | `adopt` adds its key over SSH with the admin password. |
| V1.5.1: Tailscale is switched off, and `/etc/init.d/S99tailscale` does nothing | `adopt` sets `enable` in `/etc/kvmd/user/tailscale.json`, keeps the file's other settings and starts it. Whether it stays on after the KVM restarts hasn't been seen. |
| V1.5.1: no `ffmpeg` or `ustreamer-dump`, so the sitter gets no picture | `adopt` copies them from another KVM this Mac administers, or says to update the firmware. |
| kvmd can say "online" with a placeholder resolution and no frames | A picture counts only with frames coming in. |

The first four rows are [kvm-pilot](https://github.com/DustinTrap/kvm-pilot)'s findings from real units; the rest are ours, from a Comet on firmware V1.7.1 (kvmd 4.82) next to a Mac mini on 2026-11-08. The V1.5.1 rows were found on a new Comet PoE on 2026-12-23 and first fixed there by hand. The same day each fix was undone on that KVM, one at a time, and `adopt` (0.6.157) put each one back: its SSH key, Tailscale (rejoining as the device it already was) and the picture programs, copied from a second Comet with matching checksums. Joining the tailnet as a new device, and running with no Mac plugged in, are still tested on a pretend KVM only.

### The boot watch: knowing the FileVault screen without OCR

A boot only tells the sitter when to look closely. Every 2 seconds it checks when the Mac last enumerated the KVM's keyboard (`dmesg`) and whether HDMI has a signal. The screen has to have gone dark in the 3 minutes before a new enumeration. If a look failed in that time, because the KVM's video was stuck, the sitter can't know, so it treats the enumeration as a possible restart. Then only the FileVault screen proves one: at any other login screen it sends a message and never types. After a new enumeration it decodes a frame every 3 seconds for 15 minutes. When a frame with no menu bar has settled (20+ seconds after the boot, the same across two frames), the sitter asks one question: **is the password field itself on this picture?** Without OCR, that means the frame matches a password prompt an operator taught it while looking at the KVM's picture (`housesitter learn-prompt <mac> --i-see-the-field`). If it matches, and the password gate allows it (verified, or one armed trial), it types. If not, it never types: it records "no password field visible; blind unlock is unsupported", and you get a message. HDMI coming back without a boot never arms anything. A restart that ends at the login window is logged in too, once: the sitter must see macOS's start-up picture or FileVault and then the taught login screen for a minute, and from the first of those on it must never go more than 12 seconds without a picture of the Mac starting or at that screen. A dark screen or no signal doesn't count, because the Mac can be in use behind either. The start-up picture counts only if the Mac's own watch (`housesitter watch-kvm`) reported within the 5 minutes before the restart, because a virtual machine starting in full screen shows it too. Once the sitter has seen the login screen or a desktop, it counts again only after that watch has reported. A report from that watch since the restart began stops it at any moment before the last key. Each look at the start-up picture starts the 15 minutes again, because an update can take longer. A Mac whose FileVault screen draws on another display therefore always gets a message, never a blind unlock.

The recogniser's frame features come from real frames from our Comet and Mac mini (`test/fixtures/comet-frames-20261108.json`: brightness, edge counts and 32x18 thumbnails, never full pictures). It hasn't yet unlocked a real FileVault screen.

**Other PiKVM-API KVMs** (PiKVM itself, BliKVM) should work: the client and the sitter use only kvmd's API and socket. On PiKVM, add the key `adopt` makes (`~/.ssh/housesitter-<mac>-ecdsa.pub`) to root's `authorized_keys` once. Not tried yet.

## Power

| Adapter | Config | Notes |
| --- | --- | --- |
| Shelly Gen2+ / Gen4 plug, over Bluetooth | `housesitter plug <mac> adopt` writes it: `{"kind": "shelly-ble", "mac": "AA:BB:…", "id": "…"}` | Needs a USB Bluetooth adapter in the KVM, and nothing installed on it. `Switch.Set` with `toggle_after`, so the plug switches itself back on even if the sitter dies mid-cycle. `housesitter plug <mac> wifi` adds Wi-Fi, for a computer to use when the KVM is down. |
| Anything with a CLI | `{"kind": "command", "cycle": "…", "on": "…", "status": "…"}` | Home Assistant, a relay, another plug. Commands run without a shell. |
| Fingerbot on the power button | `{"kind": "fingerbot"}` | Through GLKVM's Fingerbot API. On a Mac mini the button is underneath at the back. |
| ATX board | — | Not for Macs: there is no ATX header. |

Without a plug the sitter still unlocks FileVault and tells you about a hang; it just can't fix one.

### A plug on the KVM itself

A second, separate plug can go on the KVM's own power cord, for a KVM that is too stuck to restart itself. The KVM can't switch the plug that feeds it, so a Mac does: run `housesitter plug <mac> adopt <ip> --kvm` on one that stays up when the watched Mac is down, then `prove --kvm --attended`, then `watch --kvm --install`. It needs a Shelly on Wi-Fi, and a KVM with no other power (PoE would keep it on).

It cuts the power for 10 seconds, only when the KVM is:

- **Unreachable for 15 minutes:** SSH and HTTPS both fail, the sitter has published nothing new, and the plug itself still answers. If the plug is silent too, the fault may be the network, so it waits. If the KVM's web page still answers, or there is no outbox to read, it takes an hour.
- **Blind:** there is a video signal but no readable picture. After 5 minutes it restarts the KVM's video, and it cuts the power if the KVM is still blind 15 minutes later.

It cuts at most twice a day; after that, or when it can't tell what is wrong for an hour, it tells the agent instead. If the plug is off, it turns it on. The Mac beside the KVM is never touched. Not yet run on real hardware.
