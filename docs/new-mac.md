# A new Mac: what runs by itself and what doesn't

From three cables to a desktop, two commands do it: `housesitter adopt`, then `housesitter set-up` ([how](../README.md#three-cables-then-one-restart)). `adopt` can run before the Mac is there: it makes the KVM ready, says which cables wait, and the KVM sends no alerts until it first sees the Mac. Neither has yet done this from the start on a real new Mac: the first one was set up by hand. `adopt` has since redone the three V1.5.1 fixes on that Mac's KVM ([what was seen](hardware.md)); running it before the Mac is plugged in is tested on a pretend KVM only, and `set-up` only against recorded screens and a pretend KVM. A KVM on GL.iNet's firmware V1.5.1 also needs a second KVM to copy its picture programs from, or a firmware update. This page is what comes next. Housesitter stops at the desktop: apps, accounts and settings are the job of your own setup script, run in Terminal there.

| After the desktop | By itself? | Why not, or what does it |
| --- | --- | --- |
| Network | No | `set-up` takes Ethernet. With no internet it stops and says so. Joining Wi-Fi by hand worked once and left the pane greyed out, so it isn't in the list yet |
| Keyboard Setup Assistant, which opens on the first desktop because macOS doesn't know the KVM's keyboard | No, and nothing needs it | Its Quit button is grey. The keyboard works with the window open |
| Homebrew, developer tools, git, dotfiles, Dock and preferences | Yes, by a setup script | They are commands, and can be run again |
| Spotlight kept out of agents' folders | Yes, by `housesitter adopt --this-mac` or `housesitter fleet check-in --install` on the Mac | [What it skips](../README.md#every-mac-at-a-glance). It needs the Mac's password once. Where `adopt` ran on another computer, run the second one on the Mac: `sudo` asks for it in Terminal. Not yet tried with System Integrity Protection on; if macOS refuses, the command says so |
| Idle build output cleaned off the disk | Yes, by `housesitter adopt --this-mac` or `housesitter fleet check-in --install` on the Mac | [What adds it, and how to go without](../README.md#every-mac-at-a-glance) |
| The setup script's first `sudo` | By the sitter | `type_secret` types the sealed password at a prompt an agent names. It isn't part of `set-up`: which prompts to answer depends on your script |
| Signing in to an Apple Account | No | Apple sends a code to another device, and a person reads it. App Store apps, Xcode among them, wait for it |
| GitHub and other device-code sign-ins | No | A person approves the code. An agent can open the page and enter it |
| Tailscale and other apps with a network or background extension | Partly | Installing is a command. macOS asks a person to allow the extension, and the sign-in is a link |
| Privacy switches: Accessibility, Screen Recording, Full Disk Access | No | macOS lets no command turn them on. Only device management can, and only some of them. An agent can click them through the KVM, with the password |
| Automatic login | Not yet | It is one switch in System Settings that asks for the password. No command here does it |
| FileVault | No, on purpose | Turning it on shows a recovery key, which must not reach a picture an agent reads. `set-up` chooses Not Now. Turn it on yourself, then [teach the sitter its screen](../README.md#three-cables-then-one-restart) |
| System Integrity Protection, or anything else in recovery | No | Someone has to hold the Mac's power button, and a KVM can't |
| Work enrollment (Company Portal) | By an agent | The sign-ins need a person or a passkey. The [`set-up-a-mac` skill](../plugins/housesitter/skills/set-up-a-mac/SKILL.md) has the steps |
