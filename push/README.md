# Notifications for the iPhone app

A Cloudflare Worker that passes a KVM's "wake the phone" to Apple, and tells the phone itself when the whole house goes quiet.

**Why not from the KVM.** Apple takes notifications only from whoever holds the app's key. A key on every KVM is a key to lose with any of them, and a KVM that is down couldn't say so. The Worker is up when they aren't.

**How it goes.**

1. The app gets its device token from Apple and posts it to `/phones`. The answer is an address with the token sealed inside, so the Worker needs no list of phones.
2. The app gives that address to each KVM (`POST /api/talk {"phone": …}`, which only the owner's phone may do).
3. The KVM posts to the address as it does to a web page's push service, with the kind of notice in `Topic`: `answer`, `leave` or `mac`. `mac` goes with the sitter's own message that a Mac needs you. When a KVM is silent, another KVM sends it, from what the Macs that check in say, so it still goes when that KVM and its Mac are both down.
4. The Worker adds the words for that kind and hands it to Apple. A phone that took the app off answers 410, and the KVM forgets it.

**When the whole house goes quiet.** No KVM can say so, so the Worker does.

1. Every five minutes each KVM posts to `/here/<address>`. A Mac with `housesitter fleet check-in --house on` posts to `/here/<the address's SHA-256>`, which it gets from a KVM and keeps, so it still checks in when every KVM is down.
2. The Worker has one Durable Object for each address, with one alarm, 15 minutes after the last check-in. When it goes off, the phone gets `quiet`; at the next check-in, `back`. A Mac alone can't start this: the Worker answers 404 until a KVM has named the phone.
3. The alarm compares when the house was last heard with what the phone was last told, and only it sends. So check-ins can be repeated or arrive together, and a notice Apple refused is tried again each minute.
4. An alarm more than five minutes late means Cloudflare was down, so nothing could check in; the house gets another 15 minutes.

These two show as they are, without asking a KVM for words, and a tap opens the list of Macs. As with every notification, the app shows none while its conversation is on screen. If Apple's answer to one is lost, it is sent again and takes the first one's place. To move or retire every KVM on purpose, expect one `quiet`.

**What it stores,** for each phone: the sealed address, when it last heard from the house, when its alarm is due and which of the two it last told the phone. When Apple says the phone took the app off (410), or the address no longer opens, all of it is deleted. Another KVM that still has the address brings it back at its next check-in, until that KVM's own next notification gets the 410.

**Changing how check-ins work.** Update every sitter before the Worker. An older Worker answers 404 to `/here/` and wakes nobody. The other way round, the first KVM updated would be the only one checking in, and that one going down would look like the whole house.

**What leaves the tailnet.** Which phone, that something in its house is there, and which of five fixed notices. With an answer goes the random number of the message it answers. Never what anyone wrote, or which Mac: when the notice arrives, the phone fetches the words from the KVM over Tailscale. If the KVM doesn't answer in time, the notice says only "Answered you."

**If something leaks.** An address can only show one of those five notices on one phone, and check in for its house. Its SHA-256 can only check in. The Apple key works only for this app, and lives in the vault and the Worker's secrets, never on a KVM. A new `SEAL` ends every address at once; the app has to register again after that.

**Secrets**, set once with `wrangler secret put`: `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `SEAL` (any long random text). The key is for production, which is what TestFlight and the App Store use, so a build run from Xcode gets no notifications.
