# Notifications for the iPhone app

A Cloudflare Worker that passes a KVM's "wake the phone" to Apple.

**Why not from the KVM.** Apple takes notifications only from whoever holds the app's key. A key on every KVM is a key to lose with any of them, and a KVM that is down couldn't say so. The Worker is up when they aren't.

**How it goes.**

1. The app gets its device token from Apple and posts it to `/phones`. The answer is an address with the token sealed inside, so the Worker stores nothing.
2. The app gives that address to each KVM (`POST /api/talk {"phone": …}`, which only the owner's phone may do).
3. The KVM posts to the address as it does to a web page's push service, with the kind of notice in `Topic`: `answer`, `leave` or `mac`. `mac` goes with the sitter's own message that a Mac needs you. When a KVM is silent, another KVM sends it, from what the Macs that check in say, so it still goes when that KVM and its Mac are both down.
4. The Worker adds the words for that kind and hands it to Apple. A phone that took the app off answers 410, and the KVM forgets it.

**What leaves the tailnet.** Which phone, and which of three fixed notices. With an answer goes the random number of the message it answers. Never what anyone wrote, or which Mac: when the notice arrives, the phone fetches the words from the KVM over Tailscale. If the KVM doesn't answer in time, the notice says only "Answered you."

**If something leaks.** An address can only show one of those three notices on one phone. The Apple key works only for this app, and lives in the vault and the Worker's secrets, never on a KVM. A new `SEAL` ends every address at once; the app has to register again after that.

**Secrets**, set once with `wrangler secret put`: `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `SEAL` (any long random text). The key is for production, which is what TestFlight and the App Store use, so a build run from Xcode gets no notifications.
