# Tailscale

The KVM joins your tailnet as a tagged device that can reach nothing, so you and your agents reach it from anywhere and it can't reach you.

1. Add the policy from `housesitter tailnet-policy` to your tailnet (admin console > Access controls). It keeps your devices reaching everything, lets nothing tagged `tag:kvm` reach anything, and has tests that fail the save if a later edit breaks that.
2. Make an auth key: tagged `tag:kvm`, pre-approved, reusable, so one key does for every KVM you add. Store it on the Mac you run `adopt` from: `security add-generic-password -s housesitter -a tailnet-kvm -w` (it prompts).
3. Run `housesitter adopt studio`. The KVM joins as `kvm-studio`. The key passes through a root-only file that is emptied right after `tailscale up`; `adopt` checks the tag and records the tailnet address as the first endpoint, with the same pinned certificate. A KVM that has already joined with the tag is left as it is, name included: rename that one in the admin console.

Nothing goes in the config. To use another name, tag or key for one KVM, add `"tailscale": { "hostname": "…", "tag": "tag:…", "authkey": "keychain:…" }`, any of the three, to that Mac's entry in `~/.config/housesitter/config.json`. Only KVMs tagged `tag:kvm` are found by the app.

Once it has joined, the sitter serves the [app for your phone](../README.md#every-mac-at-a-glance) at `https://<its name>.<your tailnet>.ts.net:8443`, and `adopt` prints the address. That needs HTTPS certificates turned on for the tailnet (admin console > DNS).

**A new KVM shows up by itself.** Every Mac that checks in sees the tailnet's KVMs through its own Tailscale and tells each of them about the others, within a minute. A KVM that has joined with its tag is on every page before any Mac is set up on it, and leaves about five minutes after you remove it from the tailnet. The KVMs still reach nothing.

GL.iNet's Comet also has Tailscale in its Apps Center; either way works. An agent host that can't join your tailnet (a managed laptop, a CI runner) can use the [GitHub outbox](../README.md#reach-it-from-anywhere) instead.

For two pairs, adopt each KVM at its own LAN address and certificate. Both can keep the same `tag:kvm`; the tag is network policy, not device identity. Keep endpoints and outbox/inbox gists separate. See [A second Mac gets a second Housesitter](agent-setup.md#a-second-mac-gets-a-second-housesitter).
