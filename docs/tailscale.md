# Tailscale

The KVM joins your tailnet as a tagged device that can reach nothing, so you and your agents reach it from anywhere and it can't reach you.

1. Add the policy from `housesitter tailnet-policy` to your tailnet (admin console > Access controls). It keeps your devices reaching everything, lets nothing tagged `tag:kvm` reach anything, and has tests that fail the save if a later edit breaks that.
2. Make an auth key: tagged `tag:kvm`, pre-approved, reusable, so one key does for every KVM you add. Store it on the Mac you run `adopt` from: `security add-generic-password -s housesitter -a tailnet-kvm -w` (it prompts).
3. Run `housesitter adopt studio`. The KVM joins as `housesitter`; Tailscale numbers the ones after it, `housesitter-1` and on. The iPhone app finds them by that name with nothing typed, up to ten. The key passes through a root-only file that is emptied right after `tailscale up`. After checking the tag, `adopt` connects to the tailnet name and checks that the KVM presents its pinned SSH host key. Only then does it pin that key for the name and put the tailnet address first, keeping the same TLS certificate pin. A KVM that has already joined with the tag keeps its name. If it has another name, run `tailscale set --hostname=housesitter` on it, then end `page.py` there: the sitter starts it again under the new name. Give any saved address the new name too.

If an earlier `adopt` saved the name but `housesitter status studio` says “Host key verification failed”, run `housesitter adopt studio` again. It can use the saved LAN pin even when away. If the key differs or the Mac cannot verify it, `adopt` stops without replacing any pins. Check the KVM’s name, host key and tailnet connection before retrying.

Nothing goes in the config. To use another name (the iPhone app then finds this KVM only through another one, or a `housesitter://add?kvm=<its name>.<your tailnet>.ts.net` link), tag or key for one KVM, add `"tailscale": { "hostname": "…", "tag": "tag:…", "authkey": "keychain:…" }`, any of the three, to that Mac's entry in `~/.config/housesitter/config.json`. Only KVMs tagged `tag:kvm` are found by the app.

Once it has joined, the sitter serves the [app for your phone](../README.md#every-mac-at-a-glance) at `https://<its name>.<your tailnet>.ts.net:8443`, and `adopt` prints the address. That needs HTTPS certificates turned on for the tailnet (admin console > DNS).

**A new KVM shows up by itself.** Every Mac that checks in sees the tailnet's KVMs through its own Tailscale and tells each of them about the others, within a minute. A KVM that has joined with its tag is on every page before any Mac is set up on it, and leaves about five minutes after you remove it from the tailnet. The KVMs still reach nothing.

GL.iNet's Comet also has Tailscale in its Apps Center; either way works. An agent host that can't join your tailnet (a managed laptop, a CI runner) can use the [GitHub outbox](../README.md#reach-it-from-anywhere) instead.

**If the KVM runs short of memory.** The sitter gives its Linux picture workers the highest out-of-memory score (`oom_score_adj` 1000) before they start. That makes them preferable to `tailscaled` as targets for the kernel. It cannot guarantee which process survives.

On each regular look, the resident sitter checks the Comet's `/etc/kvmd/user/tailscale.json`. Only a boolean `enable: true`, an executable `/etc/init.d/S99tailscale` and a clear answer that `tailscaled` is absent allow it to call that script's `start`. It checks the process again, never changes the setting or signs in, and waits at least a minute between attempts. `housesitter status studio` reports when the sitter checked the process (`sitter.tailscaled.checked_at` in `--json`) separately from the last start attempt (`last_start`), even without an outbox. Reading a cached status never refreshes the check time. An older record can say `check time unknown`. A running process alone doesn't prove the tailnet is reachable.

**If the tailnet connection times out at home.** The SSH status read and `housesitter secret studio <name> --kvm` can use the private IPv4 endpoint marked `"fallback": true` after a connection timeout to the `.ts.net` name. Both routes must match the same pinned SSH host key and the sitter must confirm the Mac's name. Status keeps its watch key and reports the route separately (`sitter_via`). Sealing checks the route with an empty-handed status read, then sends the value once on SSH stdin. A refused key, an ambiguous error or a timeout after the write starts never causes a retry. `location: away` excludes the LAN.

For two pairs, adopt each KVM at its own LAN address and certificate. Both can keep the same `tag:kvm`; the tag is network policy, not device identity. Keep endpoints and outbox/inbox gists separate. See [A second Mac](agent-setup.md#a-second-mac-one-housesitter-with-a-strand-on-each-kvm).
