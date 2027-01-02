# The iPhone app

Every Mac with its real screen, what Housesitter is doing there and why, what you asked your agents for and who has it, your hands on a Mac when you ask for control, and one conversation with Housesitter.

**Why a native app.** We looked at three routes:

- **The page every KVM serves, on the Home Screen.** It works, and stays the way in from any other device. But it is served by one KVM, so it opens only while that one is up, and it can't have the phone's own feel.
- **GL.iNet's app, or an open-source KVM client.** They show and drive one KVM. They know nothing of Housesitter: not what it is doing, not how to ask it, not that a Mac needs you. ([What we borrowed](../docs/prior-art.md))
- **A native app on the page's own API.** The KVM side was already there: the list, the live picture, the pointer and keys, the conversation. The app opens with everything down, and Apple can wake it when something needs you. This one.

**The parts.**

| | |
| --- | --- |
| `Housesitter/` | The screens, on [Ouro HX](https://github.com/ourostack/ouro-ui-apple) |
| `HousesitterKit/` | Everything else, with no screens in it: the list from every KVM, the live picture, the pointer and keys, the conversation, notifications |
| `UITests/` | The app in a simulator against `scripts/page-sample.py`'s made-up Macs, and folded on an iPhone Duo |
| [`../push/`](../push/README.md) | The Worker that passes a KVM's "wake the phone" to Apple |

**How it finds your Macs.** You type nothing. Every KVM asks Tailscale to be called `housesitter`, and Tailscale numbers the ones after the first: `housesitter-1`, `housesitter-2`. The app learns your tailnet's name from the phone's own Tailscale address and asks all ten names at once (`HousesitterKit/…/Tailnet.swift`). The first to answer names the others, the app asks each of them directly, and it remembers them all. So a new KVM turns up by itself, and any one can be down. With Tailscale off it says so, and carries on once it is on. Tailscale carries everything but notifications.

**Who may do what.** The KVM decides, not the app: only the owner's own iPhone or iPad, by its Tailscale identity, sees a screen, sends a key or reads the conversation (`may_control` in `device/page.py`). There is no password or key in the app.

**What the window calls a Mac.** A name you chose stays. An existing Mac with an agent but no saved fleet name suggests its name in Settings at check-in. If that is only a hostname or two Macs share it, the app tries the agent and model, like “Birch’s Mac mini”. It keeps the original name for matching warnings and asking about the Mac.

**What you asked for.** Every Mac tells every KVM what its agent was asked for, so the app asks them all and puts the answers together (`HousesitterKit/…/Wanted.swift`): the newest word on each part from a Mac that still reports, and whoever has it. When an agent's session has the whole of a thing, the app says an agent is working on it and names no part. What a Mac said before it went quiet stands apart with the time, and only when every Mac reports does the app say that nothing is waiting for you. A tap on a part opens the chat with Housesitter, with that part in the draft and its Mac as what the message is about.

**Private off-network reports, synthetic proof only.** `src/sealed-asked.mjs` and `SealedAsked.swift` carry approved reports with AES-256-GCM into that same list. The intermediary sees an opaque machine slot, message size and timing, not the asks or parts. The sender and owner's phone must already have an authorized, distinct key for that machine; this change does not enroll machines, distribute keys or deploy a relay. No production source is enabled, and work machines send nothing by default. The operator's supplied permission names individual asks and separately allows approval notices, and is checked again before sending. A caller must durably increase its sequence before each send; the phone remembers only ciphertext and rejects older sequences across launches.

After five minutes without a newer authenticated report, its parts remain as old news with the last report's timestamp. That is not a measured physical outage time: a delayed or withheld report cannot prove when a machine went down. `.github/workflows/off-network.yml` exercises fictional records through the real producer, encrypted store and native screens on a standard hosted simulator. Release builds ignore the synthetic loopback source. Real owner enrollment, a permitted outbound route and platform secret-store integration remain necessary before this works for real off-network machines.

The configured source supplements machines absent from the KVMs' answers. When a KVM also reports that machine, its complete report wins: a permission-filtered copy must not erase asks or approval notices that were never approved for export. A missing machine key excludes only that machine, not other authorized machines.

**Looking never touches the Mac.** The live picture is its own connection. The one that carries the pointer and keys opens when you ask for control, and closes when you stop.

**A message is sent once.** It has an ID, saved with its words before the first try, and the KVM ignores a repeat. When the phone loses touch midway, the app says it may not have been sent and asks the KVM, which either has the message or makes sure it can never arrive. Only then can you send it again. With several KVMs the app does that itself, once, if you sent it less than two minutes ago. If Housesitter lives on several KVMs and the one you wrote to goes silent for 15 seconds, the app takes the message back, or remembers to, and sends it to another (`Talk.swift`). A message the first KVM's agent may have begun stays there, and you can go on within a minute. If that KVM turns out to have no record of it, the chat says Housesitter may have done it, and "Send again" is up to you. Each KVM is told what was said on the others, and the chat shows it all as one. If you leave the chat first, the app goes on for as long as iOS lets it, about half a minute, and notifies you unless a KVM has shown that it has the message, provided you allow its notifications.

## Run it

```sh
python3 scripts/page-sample.py 4173   # made-up Macs, including ordinary check-ins from Node
cd app && xcodegen && open Housesitter.xcodeproj   # then run it with the arguments -tailnet '("http://127.0.0.1:4173")'
```

Nobody puts a build on TestFlight by hand. When a change to the app passes its CI run on main, [`testflight.yml`](../.github/workflows/testflight.yml) signs that commit, sends it, and puts it in Ari's group in place of the build before. [Apple Distribution Kit](https://github.com/ourostack/apple-distribution-kit) refuses to upload unless [Ouro Feel](https://github.com/ourostack/ouro-ui-apple/blob/main/docs/ouro-feel/README.md) passed on that exact commit on a folded iPhone Duo. A send that fails is tried once more, then opens an issue. Run by hand, the workflow only signs, to show that signing works.
