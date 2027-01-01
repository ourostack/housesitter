# Privacy at Housesitter

Effective January 1, 2027. Housesitter is run by Ari Mendelow.

Your Macs' screens, messages and controls go between your phone and your own KVMs over Tailscale. The iPhone app does not give us access to your KVMs or collect their screens and conversations for us. Anyone you separately give access to your machines may be able to read or control them.

When you allow notifications, Cloudflare's relay receives Apple's phone token, whether your house is online, fixed notice kinds and random message IDs. Participating Macs also send agent readiness and timing, per-phone hashes of agent names, copy tags and authorization proofs. These tags group reports; they do not hide a name from somebody who can guess it. The relay does not receive Mac names, chat or status text. Apple delivers the notice. Your phone fetches conversation words from your KVM; house and agent availability notices use fixed words without asking a KVM. The relay keeps check-in, readiness and delivery records until Apple returns 410 or the phone address no longer opens. Another KVM with that address can create the records again. [The notification documentation](../push/README.md) describes the records and their limits.

## What you send us

"Got an idea?" is optional. Your draft stays on your phone until you press Send. We can read an idea and a picture you choose to send. Cloudflare hosts the board and its AI reads your words and optional picture first. GitHub temporarily handles the idea and picture while our agents answer it. If an idea is accepted, anyone can read its published words, without your name; the picture is not public. Leave out personal details, passwords and anything private about your Macs.

Cloudflare's board keeps ideas and which ones you want, report or have seen under a hash of a random code made by your phone. This code is not a Housesitter account, but it links those records together. The code stays with the app's data and may be included in your phone's backup. Neither your code nor its hash is shown to other board readers, and the board does not name who sent, wanted, reported or saw an idea. Opening the board reads its news; looking at answers records what you have seen. We do not use these records for advertising or tracking.

## Taking things back

Use "Take back my ideas" on the board to remove what that phone sent, wanted, reported or saw. Each phone has its own code unless its app data was restored from the same backup: take things back on each one. We keep these records until you take them back. Removing the app alone does not delete the board's records and can lose the code needed to access them. Cloudflare can restore deleted board data from its history for up to 30 days.

Work written on GitHub in our own words stays there. A shared description or drawing can stay on the board if somebody else still wants it. The service also keeps a hashed record when somebody was stopped from sending cruel ideas or threats.

A private contact address for data requests is not yet published. Do not post private details or your phone's board code on the public issue tracker. This feature must not be released until a private contact route and the handling of requests from a lost phone are published here.

## Changes

We update this page when the facts change. Before collecting a new kind of personal information or breaking a promise here, we must explain it where you decide whether to send it.
