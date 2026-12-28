# Notifications for the iPhone app

A Cloudflare Worker that passes a KVM's "wake the phone" to Apple, and tells the phone itself when the whole house goes quiet or none of an agent's Macs can answer.

**Why not from the KVM.** Apple takes notifications only from whoever holds the app's key. A key on every KVM is a key to lose with any of them, and a KVM that is down couldn't say so. The Worker is up when they aren't.

**How it goes.**

1. The app gets its device token from Apple and posts it to `/phones`. The answer is an address with the token sealed inside, so the Worker needs no list of phones.
2. The app gives that address to each KVM (`POST /api/talk {"phone": …}`, which only the owner's phone may do).
3. The KVM posts to the address as it does to a web page's push service, with the kind of notice in `Topic`: `answer`, `leave` or `mac`. `mac` goes with the sitter's own message that a Mac needs you. When a KVM is silent, another KVM sends it, from what the Macs that check in say, so it still goes when that KVM and its Mac are both down.
4. The Worker adds the words for that kind and hands it to Apple. A phone that took the app off answers 410, and the KVM forgets it.

**When the whole house goes quiet.** No KVM can say so, so the Worker does.

1. Every minute each KVM posts to `/here/<address>`. A Mac with `housesitter fleet check-in --house on` posts to `/here/<the address's SHA-256>`, which it gets from a KVM and keeps, so it still checks in when every KVM is down.
2. The Worker has one Durable Object for each address, with one alarm for the next change. After 15 minutes without a check-in, the phone gets `quiet`; at the next check-in, `back`. A Mac alone can't start this: the Worker answers 404 until a KVM has named the phone.
3. The alarm compares when the house was last heard with what the phone was last told, and only it sends. So check-ins can be repeated or arrive together, and a notice Apple refused is tried again each minute.
4. A house alarm more than five minutes late suggests Cloudflare was down, so nothing could check in; the house gets another 15 minutes.

**When no copy can answer.** Give each participating Mac `--install --house on --agent <name>` with the same agent name across copies. The Mac asks `~/.local/bin/ouro-v2 status --agent <name> --json` for a matching, running, ready daemon. A paused agent still counts: a person paused it, and it still replies. This checks local readiness, not message delivery or a model turn. No such agent on the Mac means no new enrollment; an already watched copy still counts as missing. A Mac that couldn't find out says exactly that: `ouro-v2` took over 10 seconds or failed, or its daemon is starting or too slow to answer it. That is never taken as "can't answer", or as "can again", its minutes don't count towards the 15, and while one Mac says it no notice is due. So an agent that hangs without stopping is not reported. Only the job that runs each minute reports, and `--install` once as it loads that job, so a check-in by hand never enrolls a copy. When the agent it reports changes, the house is turned off or the Mac may now sleep, the job tells the Worker that the old copy is gone; `--uninstall` does it too. One the Worker didn't confirm is tried again.

The 15 minutes count from the last ready check-in for a missing Mac, or the first failure for a copy that keeps checking in. The latest of those deadlines wins. One ready copy keeps advancing it. The phone gets `unavailable` once and `available` once when any copy reports ready again. If nothing in the house has checked in for two and a half minutes, so more than one check-in was lost, the Worker waits for the house alarm instead. When check-ins resume it gives the Macs a fresh 15 minutes, so a KVM returning first doesn't send a false alarm. These are Worker deadlines; polling, network and Apple delivery time aren't measured by them.

All four notices show as they are, without asking a KVM for words, and a tap opens the list of Macs. As with every notification, the app shows none while its conversation is on screen. If Apple's answer to a notice about an agent is lost, the phone is told again a minute later, whichever is true by then; the same notice replaces the first. To move or retire every KVM on purpose, expect one `quiet`.

**The trial.** On a busy Mac this notice once went out for an agent that was only slow, so notices about an agent are written down and not sent until `AGENT_NOTICES` in `wrangler.jsonc` is `on`. The Worker logs each one, keeps the last 50 and gives them to the Macs that report, which save them as `agent-notices-not-sent.json` beside `house.json`. Compare a week of them with what really happened before turning it on. Turned on during an outage, it sends that one. Update every participating Mac first: an older one says nothing when it couldn't find out, which counts as missing. The house notices are sent either way.

**Rollout.** Update all KVM sitters and pages and all participating Macs before the owner deploys the Worker. The exception is the release that adds "couldn't find out": deploy its Worker before a Mac reports for the house, because the one before refuses that answer. A five-minute KVM beat cannot prove the house is still online at an arbitrary deadline. An older page gives only the house hash; the previous Worker ignores readiness. Verify with synthetic phones and a stand-in for Apple on the released code, then confirm the expected ready copies in the owner's Worker log.

**What leaves the tailnet.** Which phone, whether its house is online, and which of seven fixed notices. A Mac can include readiness or retirement, a per-phone hash of the normalized agent name, a per-phone copy tag and the KVM's proof for it. No names, chat or status text. Tags let the Worker group reports, not hide a name from someone who can guess it. With an answer goes the random number of the message it answers. The phone fetches the words over Tailscale.

**What it stores.** Per phone: the sealed address, last check-in (twice, so that rolling the Worker back and forward is seen as a gap), return from a gap, alarm time and last house notice. Per agent: copy tags with readiness and timing, the last 50 notices not sent, whether the phone was warned, whether that is certain and when to retry. The Worker logs short tags and readiness on first report, changes and returns, not phone addresses or proofs. A 410 from Apple or an address that no longer opens clears the record. Another KVM with the address can bring it back.

**If something leaks.** The address can wake one phone. Its SHA-256 can only check in for the house. Only the owner's Tailscale login gets the extra proof for a copy, issued by the KVM from the sealed address and kept with the hash in the Mac's `house.json`. That proof can report or retire agents for that copy, not send a notification directly. The Apple key works only for this app, and lives in the vault and the Worker's secrets, never on a KVM. A new `SEAL` ends every address at once; the app has to register again after that.

**Secrets**, set once with `wrangler secret put`: `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `SEAL` (any long random text). The key is for production, which is what TestFlight and the App Store use, so a build run from Xcode gets no notifications.
