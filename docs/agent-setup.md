# Housesitter as an Ouro agent, living on the KVM

The sitter (`device/sitter.py`) is deterministic: it watches, unlocks and power-cycles by rule. This guide puts an agent with judgment beside it, on the same KVM. **Housesitter** is a real [Ouro](https://github.com/ourostack/ouroboros) agent, hatched through Ouro's serpent guide. It uses the sitter's operations as its hands ([plugins/housesitter](../plugins/housesitter/)), talks with Ari's other agent Ouroboros over GitHub gists, and depends on no Mac.

**He runs on [ouro-v2](https://github.com/ourostack/ouroboros/blob/main/engine/README.md) now, and `housesitter strand` puts him there**: see [A second Mac](#a-second-mac-one-housesitter-with-a-strand-on-each-kvm) next. Sections 1 to 4 are how he was first hatched, on the engine before it, and are kept for that and for the [way back](#the-way-back).

It was first done on 2026-11-10 on a GL.iNet Comet RM1 (RM1PE firmware V1.7.1, Buildroot, BusyBox init, 987 MB RAM, no swap), next to a Mac mini. Every screenshot below is from that run. Times are UTC.

## What you need

- A KVM the sitter already runs on (`housesitter adopt`), reachable over SSH as root from a machine you trust.
- About 300 MB free on `/userdata` (ext4). Node takes 137 MB, the Ouro CLI 76 MB (0.1.0-alpha.1020, a fresh install with optional packages left out), git 20 MB and gh 38 MB. Put caches on the exFAT media partition.
- A GitHub account with Copilot, and a token for it. The Comet copies the working token from the laptop (`/userdata/ouro/secrets/github-token`, root-only, 0600). There's no sealed vault project; a root-only file is the store.
- An account on an Ouro vault server (Vaultwarden). On vault.ouro.bot signups are closed, so the account is an admin invite (Vaultwarden admin → Invite User, or `POST /admin/invite`).

## A second Mac: one Housesitter, with a strand on each KVM

There is one Housesitter, however many Macs it looks after. Each KVM runs a strand of it, so Housesitter can still see and help a Mac when another KVM is down. Ari chose this on 2026-12-23; before that, this guide gave each KVM an agent of its own. Don't hatch a second agent. From a controller that has both KVMs' keys, once `housesitter adopt attic` is done:

```sh
housesitter strand mini                  # first move him from the old engine to ouro-v2 where he already lives
housesitter strand attic --from mini     # then bring him to attic's KVM from mini's
```

The config on the controller has to say each Mac's hostname (`macs.attic.watch.by`), because he knows a Mac's messages and heartbeat by it. Run it again after a stop, and it finishes. `--dry-run` says what it would do. It never touches the sitter, and stops before changing anything when the KVM is short of memory or room, or his model doesn't answer.

**While he is moved.** `housesitter strand` first says whether a message already waits for his answer; `--dry-run` says it too. While he is stopped for the move, the sitter holds its "has not replied" note, for 20 minutes at most. A message that still waits 5 minutes after a successful move, or as soon as a move fails, is reported as usual once it is ten minutes old.

**One memory.** Every strand works from the same private repository, and the copies tell each other what they did in small encrypted notes there ([One agent on several machines](https://github.com/ourostack/ouroboros/blob/main/engine/README.md#one-agent-on-several-machines-ouro-v2)). The KVMs never talk to each other directly, so a tailnet policy that keeps them apart can stay.

**One answer.** All strands read the same peer gist. A message goes to the strand on the KVM of the Mac it came from, whose hands reach that Mac. When that KVM has been silent for three minutes, the first of the others takes it, and the strand that was away leaves what was answered meanwhile alone. An answer that comes after another strand's is not sent. What the sitter or a Mac's heartbeat says is only ever that KVM's own strand's to see to.

**What it needs**, measured on a GL-RM1PE on 2026-12-31 with v2-2.0.344 and Opus 5.5: 22 to 27 MB while idle and 35 MB at most during a turn, plus 25 MB for the plugin's tools once they are used, against about 200 MB for the engine before it. On disk, 60 MB for each of two versions, and 20 MB for git. No Node: Desk's own server would take 187 MB, so the cards the app shows come from the plugin's `house_card`.

**What he sees and what it costs.** ouro-v2 hides most tools behind a search, so the move puts all of his in `frontTools` in `agent.json`. The engine would also give him a heartbeat (48 model turns a day) and a weekly review of his tools. He had neither before, so both are in his `habits` as `status: paused`; change that to `active` to have one.

**What keeps it going.** This firmware has no systemd, so `boot-start.sh`, from root's crontab every minute, starts the agent when it isn't running, has `ouro-v2 mind` restart one that has frozen, and once a day installs the newest release. It restarts him between turns, and goes back a version if the new one won't start; that version isn't tried again. `/etc/init.d/S99ouro-v2 stop` keeps him off until `start`.

### The way back

`sh /userdata/ouro/kit/way-back.sh` on the KVM. Where he was on the old engine, that starts again with the settings it had; it stays installed until somebody removes it. On a KVM he was new on, he is taken off. His memory is kept either way, and the app goes on showing what was said.

The old engine doesn't know about other strands, so it would answer what they answer. The script therefore asks for him to be taken off the other KVMs first; `--anyway` goes back at once. For the same reason, move the KVM he lives on before you bring him to a second one.

### Setting up the pair

The iPhone app talks to Housesitter wherever it answers. A strand counts as the same Housesitter only if its agent has the same name on both KVMs. The app writes to a KVM that is already working on something of yours, or else to the first one you added that answers. If that KVM then stays silent for about 15 seconds, the app sends your message to the other, along with what was said on the first. It doesn't if the first KVM's agent may already have begun on the message, or if that KVM has an older page, which can't give a message back. The message then stays there, and within a minute you can go on with the other KVM. When the first is back, it shows what became of the message, or the app offers to send it again if it never arrived. The KVMs can't reach each other, so the phone carries the conversation between them and shows it as one.

A KVM that was off, or that Tailscale says is offline, holds the messages the app may have sent elsewhere. Once your phone has seen its message waiting on a KVM, it leaves it there, and that KVM answers it without asking anyone. A message he was already working on when the KVM lost power ends there, because the other KVM may have done it since, and the app says so unless the other answered. With one KVM, he goes on with it. This needs an ouro-v2 release with `boot_id`, which the KVM installs by itself. Any other message waits until a phone with the chat open has found that no other KVM answered it, which takes a minute and needs every KVM to be reachable. If one of them is dead, the chat says the message is waiting and you can ask again. Two cases can still make both KVMs act on one message: a KVM that began on it and then lost only its network, which Tailscale can take two minutes to notice, and one so slow that it answers nothing for as long as one that is off. The app then shows one answer. If both KVMs go silent in turn, a message can go back to the first as a new one, and may then show twice on a phone that didn't send it. The page in a browser talks to the one KVM it came from. When that KVM's Housesitter is unavailable, it links to another KVM's page and moves no messages.

Adopt each pair separately. Confirm its HDMI, HID USB and optional Mac power plug are on the same target before running `housesitter adopt <mac> --address <its-kvm> --fingerprint <its-certificate>`. Store the target's own permanent password with `housesitter secret <mac> mac-password` before adopting. Use separate Mac entries, per-Mac Keychain items and SSH keys; do not copy a configured filesystem or restore another Mac's sealed credentials. On a controller that already knows another Mac, adoption does not scan for the second KVM.

The second KVM keeps local watcher state of its own. On each dedicated pair, set `HOUSESITTER_AGENT` to Housesitter's name in Ouro, `HOUSESITTER_MAC` to its own fleet heartbeat key, and `HOUSESITTER_EXPECT_MAC` in the plugin environment to the adopted Mac label; the last setting makes the plugin's sitter operations refuse a mismatched target. Use an updated sitter and leave this setting unset only on legacy shared-KVM setups that intentionally move cables. Keep Mac power control paired, use distinct tailnet names and, if enabled, distinct outbox and inbox gists. The Mac-side agent in the setup skill is a different role: it runs on the Mac and speaks its selected iMessage or Teams channel; it does not replace Housesitter.

Before enabling recovery, compare each `housesitter status <mac>` and its own KVM picture with the operator's physical cabling check. A certificate identifies a KVM, not the Mac currently on its cables. Never swap live pairs while armed. Keep FileVault typing unverified until the proper Mac's own supervised trial; test routing with status and picture only, not a power operation.

## 1. The runtime on `/userdata`

![The Comet before anything is installed: 663 MB available, 866 MB free on /userdata](img/agent-setup/01-comet-before.png)

Everything lives under `/userdata/ouro`, which survives reboots. `env.sh` sets `HOME=/userdata/ouro/home`, the PATH and an npm cache on `/userdata/media`. It leaves `NODE_COMPILE_CACHE` unset: Ouro then keeps compiled code in its own folder and clears it at each update. A folder set here grew by about 6 MB an update and was filling the volume.

- **Node 22**: the official `linux-arm64` tarball, checked against `SHASUMS256.txt` (BusyBox `tar` has no `-J`, so `xz -dc | tar x`). It runs unchanged on the Comet's glibc 2.41.

  ![Node 22.23.4 under /userdata/ouro/node](img/agent-setup/02-node22.png)

- **Ouro**: `npm install --prefix ~/.ouro-cli/versions/<v> @ouro.bot/cli@<v> --omit=dev` from the KVM itself (it reaches registry.npmjs.org), then `ln -sfn versions/<v> ~/.ouro-cli/CurrentVersion`. Run it niced, with `oom_score_adj` 1000 and a watchdog on MemAvailable: npm peaked at 137 MB, and MemAvailable never went below 308 MB. To upgrade in place without a second copy, run the same install into the existing folder at the new version, then rename it.
- **git**: the firmware has none, and Ouro's bundle sync and home lease need one. Alpine's `aarch64` git and its 14 libraries (20 MB, fetched without apk by `apkfetch.py`) run through musl's loader. `/lib/ld-musl-aarch64.so.1` links to it and `/etc/ld-musl-aarch64.path` holds the library path, so the firmware's glibc is untouched. A wrapper sets `GIT_EXEC_PATH` and the CA bundle.

  ![git 2.49.1 talking to GitHub over HTTPS](img/agent-setup/03-git.png)

- **gh**: the static `linux_arm64` release. `ouro auth` uses it to discover the Copilot account pool. Copy the logins from your own machine with `gh auth token --hostname <h> --user <u> | gh auth login --insecure-storage --with-token --hostname <h>`; tokens are piped and never printed.

## 2. Hatch through the serpent guide, on the KVM

`ouro hatch` with no arguments opens the serpent guide. The run below was on the Comet itself over `ssh -t`, with the shell's `oom_score_adj` at 1000 to make the hatch a more likely target if the kernel ran out of memory.

![The guide finds the copied Copilot token](img/agent-setup/04-hatch-welcome.png)

Tell the guide who the agent is in one message: name (PascalCase, e.g. `Housesitter`), provider and model, what it does, who it works with, how it reaches you, and that it acts on its own judgment and reports afterwards. It drafts `psyche/` and `agent.json`. Read the draft before adopting: our first draft invented an "escalate before anything destructive" gate nobody asked for, and we asked for it to be removed.

![A serpent guide (Kaa) running on the KVM, claude-opus-5.5](img/agent-setup/06-serpent-guide-kaa.png)
![The guide drafts the psyche](img/agent-setup/07-kaa-drafts-psyche.png)

At adoption the guide asks for the vault unlock secret (twice), creates the vault account, stores the secret locally and saves the provider credentials. On a headless Linux host set `OURO_VAULT_UNLOCK_STORE=plaintext-file` first, so the secret goes to a root-only 0600 file. Keep a recovery copy somewhere you control (ours is in the laptop's Keychain).

![Hatched; the guide hands over to the new agent](img/agent-setup/10-housesitter-hatched.png)
![First contact](img/agent-setup/11-first-contact.png)

### Where the guide broke, and the fixes

These were hit on the first run and fixed upstream; each links its pull request. Until a release has them, the workaround is listed.

| # | What broke | Workaround on the night |
| --- | --- | --- |
| 1 | An env Copilot token (`$GH_TOKEN`) is offered, then refused ("no credentials configured"): discovery fills the token but not `baseUrl`. | Answer `new`, then `github-copilot`; the auth flow discovers `baseUrl`. |
| 2 | The vault-secret prompt is painted over by the spinner, so there's nothing visible to answer. | Type the secret blind, then again to confirm. |
| 3 | The TUI's input box echoes that "hidden" secret on screen. | Use a fresh secret and clear the screen; our screenshots mask it. |
| 4 | Vault registration posts to `/identity/accounts/register`, which current Vaultwarden (2026.x) removed (404). The new flow is `register/send-verification-email` then `register/finish`, and the address must be invited when signups are closed. | Patched the installed `vault-setup.js`. |
| 5 | A failed adoption crashes `ouro hatch` with `SyntaxError … "error: fai"… is not valid JSON`, hiding the real error. | Read `~/.ouro-cli/daemon/logs` or the agent's `state/daemon/logs`. |
| 6 | With no Secret Service on Linux, the hatch creates the vault account, fails to cache the secret, and rolls back, orphaning the account. | `OURO_VAULT_UNLOCK_STORE=plaintext-file`; adopt the orphan once. |
| 7 | Names must be PascalCase, and the guide doesn't say so. | Use `Housesitter`. |
| 8 | `agent.json` keeps the legacy `humanFacing`/`agentFacing` lane names. | Harmless; `ouro use` reads both. |
| 9 | The new `agent.json` has `senses.workbench: {enabled: false}`, and the daemon reads any Workbench entry as stale and forces it on. Every health cycle then reports the MCP canary critical and the context-loss sentinel blocked. | Delete `senses.workbench` from `agent.json` and restart the daemon. The sentinel reads `ready` after the next turn. |
| 10 | `ouro event submit` turns only work for the Sanctuary agent (they need its tool profiles). | Wake the agent with `ouro msg --to <agent>`. |
| 11 | Habits never ran: the private runtime denied every habit wake, and a denied first run wedged the habit. Fixed in 0.1.0-alpha.1023. | A watcher that wakes the agent with `ouro msg`. |
| 12 | `ouro service install` doesn't carry `OURO_VAULT_UNLOCK_STORE` into the init script. | Add the line by hand. |

![Failure 1](img/agent-setup/05-guide-failure-1-env-copilot.png)
![Failure 2: no prompt in sight](img/agent-setup/08-guide-failure-2-hidden-secret-prompt.png)

## 3. Plugin, bundle repo and lanes

**Updating an existing plugin:** `housesitter update-kvm <mac>` updates an older Housesitter plugin in `/userdata/ouro/home/.ouro-cli/plugins/housesitter/`. It prepares the release outside `plugins/`, keeps local settings and extra files and swaps the complete directory in one operation. It skips absent, current and newer plugins. It leaves the agent running. A watcher on old code is ended within 10 minutes, as soon as it isn't waking the agent, and the KVM's `S99housesitter-watch` starts it again with the new code. If that can't be done, the hourly update tries again and `housesitter status <mac>` says so. A stopped watcher stays stopped. The first update that keeps track of this (in `.watcher-code`) starts the watcher again once, whatever code it runs. Tools that are already running keep the old code until the KVM's agent starts them again, and `status` says how many do.

**Before updating an old copy**, check `mcpServers.housesitter.env` in the KVM's `.mcp.json`. Set `HOUSESITTER_FLEET_GIST` and `HOUSESITTER_MAC` explicitly for this KVM, or use empty fallbacks if its agent environment supplies them. Old copies shipped with nonempty fallbacks that look just like local choices. If `adopt` finds one, it keeps the old plugin and names the keys to confirm. Correct those settings there, then run `housesitter adopt <mac>` again. The check never reads the agent's environment. An unresolved reference does not prove a setting is missing.

- Copy `plugins/housesitter/` to `~/.ouro-cli/plugins/housesitter/` (or `ouro plugin install github:ourostack/housesitter:plugins/housesitter --agent Housesitter`). Then add `{"id":"housesitter","enabled":true,"source":"github:ourostack/housesitter:plugins/housesitter"}` to `plugins` in `agent.json`.
- Give the bundle a private repository and sync: `git init`, `origin` over HTTPS, a root-only credential store (`git config --global credential.helper "store --file=/userdata/ouro/secrets/git-credentials"`), and `"sync": {"enabled": true, "remote": "origin", "branch": "main"}`. Ignore `state/`, `inbox/` and `desk/.state/`.
- `ouro use --agent Housesitter --lane outward|inner --provider github-copilot --model claude-opus-5.5`, then `ouro move Housesitter here` to claim the home lease.
- **The account pool** (from 0.1.0-alpha.1013). Use the same pool as Ouroboros: add `"accountPool": {"eligible": "work"}` to `agent.json` and run `ouro auth --agent Housesitter --provider github-copilot`. With no Copilot app on the KVM, it discovers accounts through gh's logins. It skips the personal account, stores the work accounts in the vault, and moves between them by quota tranche (30/60/90/100%), switching at once on a 402 or 429. Leave out `fleet` so the KVM publishes no quota file: gist writes are budgeted.

  ![The pool on the Comet, and the first live switch on a 429](img/agent-setup/13-account-pool-auth.png)

- **Upgrades.** `upgrade-ouro.sh <version>` hand-installs a release: a fresh lean install into its own `versions/<v>` (`--omit=optional`, 76 MB for 0.1.0-alpha.1061, against 321 MB when upgrading in place). It refuses unless free `/userdata` is at least the current install plus 64 MiB and MemAvailable is at least 250 MB. Then it stops the daemon, relinks `CurrentVersion`, sets the version intent to that version and starts the daemon again. The previous version stays as the rollback. Point `npm_config_devdir` and `npm_config_cache` at `/userdata/media` (in `env.sh` and in `S99ouro`): a native module rebuild otherwise downloads 66 MB of node-gyp headers into `~/.cache` on `/userdata`.
- **Self-update** (from 0.1.0-alpha.1061, opt-in per machine). On the Comet: `ouro self-update enable --min-mem-available-mb 250 --reserve-mb 64 --keep-versions 2`. When the daemon's half-hourly check sees a newer release, the pass installs lean, at the lowest CPU and I/O priority, and waits while MemAvailable is under 250 MB. It needs the new version's size plus 64 MiB plus 64 MB free, keeps only the current and previous versions, and prunes to those first when an install wouldn't fit. Check it with `ouro self-update status`. Before 1061 the daemon updated by itself off macOS (from 1047), so pin an older runtime with `ouro rollback <version>`.

## 4. Supervision on a KVM with limited memory

### Failure-report recipient

Before handing over the KVM agent, ask its owner: **"Which existing agent should receive this KVM agent's tool-failure reports, or do you want nobody to receive them?"** There is no default friend. This is separate from the sitter's phone alerts and the Mac's setup profile.

On the KVM, using its Ouro environment and the actual KVM agent's name, first read:

```sh
ouro a2a escalation list --agent <kvm-agent>
ouro friend list --agent <kvm-agent> --json
```

Keep existing grants unchanged unless the owner explicitly requests a change. A rerun is not permission to add a second recipient or replace the first. Record a declined choice in your setup notes and reuse it on retries. No answer is an unanswered setup item, not consent: grant nothing. If an active holder already exists, say it is retained, whether the owner declines or has not answered. Only with no existing holder, say reports will be saved locally but reach nobody. Declining a new choice never revokes an existing grant.

Before any grant, also run `housesitter doctor <mac> --json` from the controller and inspect `kvm_reports`. Stop this item if it says `unknown`, `untrusted` or `malformed`, if the grant list says `NOT TRUSTED`, or if either read fails. Ask the KVM administrator to inspect it. The plain Ouro list can omit malformed entries, so an empty list alone is not permission to write. An unreadable or malformed grant is not a missing grant, and writing a replacement can lose an existing choice.

For an explicit selection, confirm the exact existing friend ID is active family. Have the recipient's operator read its DID on its own host with `ouro a2a identity --agent <recipient-agent> --json`. Compare that DID with the selected friend record; never guess a friend, infer one from the peer link, promote trust or create an account to finish this item. An unknown friend, mismatched DID, inactive friend or invalid answer leaves this item incomplete and changes nothing.

Only the owner or their authorized KVM administrator runs this, **as root on the KVM**, with the chosen ID and verified DID. Ouro refuses the grant without `--why`: put in who asked you to make it and what they said, leaving out quotes, backticks, `$` and backslashes, which the shell would read. If nobody asked, do not run it.

```sh
ouro a2a escalation grant --friend <chosen-friend-id> --did <verified-recipient-did> --agent <kvm-agent> --source "owner chose failure-report recipient" --why "<who asked you, and what they said>"
ouro a2a escalation list --agent <kvm-agent>
```

The grant records the choice in Ouro's operator trust store, outside the agent bundle. Read it back and check the output for warnings: a command completing does not prove the grant is honoured. Never edit the grant file by hand.

With the owner's permission, have the newly set-up agent file one clearly labelled synthetic test through its existing `report_failure` tool, containing no real machine, account or user data. Have the explicitly chosen recipient read its failure-report outbox and confirm that test's ID; check that unchosen fictional friends receive no copy in a disposable rehearsal. A saved report, `no_escalation_peer`, a grant listing or a queued outbox entry is not confirmed receipt. Do not send a test to a real recipient without separate permission.

Finally run `housesitter doctor <mac>` from its controller. It identifies this KVM when its agent has no active recipient, distinguishes an unreadable/untrusted grant from a missing one, and never grants, revokes or repairs that choice. A configured recipient is not delivery proof. If the installed Ouro cannot expose its grant rules, Doctor says the recipient is unknown; inspect the two read commands above rather than assuming nobody was chosen.

Doctor reads the KVM's `env.sh` without executing it. Literal exported `OURO_OPERATOR_TRUST_DIR` assignments are respected. If export state is ambiguous or the environment needs shell evaluation, it reports unknown instead of looking in a different trust directory.

- `ouro service install --init sysv --min-mem-available-mb 250 --max-old-space-size 160 --worker-idle-minutes 10 --oom-score-adj 900` writes `/etc/init.d/S99ouro`. It waits for 250 MB MemAvailable before each start, backs off from 5 s to 10 minutes, opens a circuit breaker after 5 crashes in 10 minutes (one alert line, no respawn), caps the heap, lets the worker leave memory after 10 idle minutes (the next message starts it again; without this an update may never find its 250 MB, and `doctor` says so) and sets `oom_score_adj` to 900. That makes the agent a more likely target when memory runs out. Even with [picture decoders at 1000](tailscale.md), the kernel can still kill the agent, the sitter or `tailscaled`. Add `OURO_VAULT_UNLOCK_STORE=plaintext-file` to the script's environment.
- `/etc/init.d/S99housesitter-watch` runs `plugins/housesitter/watch.py` (Python, about 15 MB), niced, with `oom_score_adj` 900. Every 30 s it reads the peer gist (ETag), the sitter's `status.json` and the Mac's fleet heartbeat. On news it wakes the agent with `ouro msg --to Housesitter "<what happened>"`, an ordinary turn with all of its tools. A wake that fails is tried again after a wait that grows from 30 s to 10 min. One that `ouro` refuses is tried once, and Ouroboros is told once that Housesitter can't be woken. A message over an hour old is only logged. With an ouro-v2 that takes reports from apps, it also looks every 30 s at whether the app works on this KVM: the page answers and has an owner, and Tailscale is connected and shares the page under the KVM's name. It tells the agent's daemon what it finds, a fault once two looks in a row show one. `ouro-v2 doctor` then counts the app as a way for people to reach Housesitter, and its `answering` line names the KVM where the app doesn't work and why. It doesn't show that a phone really opens the app.
- **Start at boot through cron, not only rcS.** After a reboot on the Comet, rcS started none of the `S99housesitter*` or `S99ouro` scripts, the sitter's own included. Root's crontab runs `boot-start.sh` every minute. Each run starts the sitter if it's down (an idempotent start). The first run after each boot (a marker in tmpfs `/run`) starts the agent's daemon, watcher and memory sampler, once only, so a deliberate `ouro stop` and the supervisor's breaker are respected. With it, everything was back by uptime 2 minutes.

![Before the reboot test](img/agent-setup/12-before-reboot.png)

## 5. Talking with Ouroboros

Free text, both ways, over two secret gists: one immutable file per message (`<UTC>-<id>.json`). The writer prunes files over 24 hours old in the same write. Housesitter uses the plugin's `peer_send`/`peer_inbox`; on a Mac, use `housesitter peer inbox` to read or `housesitter peer send "<text>" --why "<who asked and what they asked>"` to send manually. GitHub limits gist writes to about 100 an hour per user, across all of that user's tokens, so keep anything periodic to reads.

First round trip, 2026-11-10 04:17. Ouroboros's side asked what the sitter and Housesitter's own eyes said about the mini. About 30 seconds later the answer came back:

> Sitter: healthy as of ~04:16Z. The screen reads as desktop, unlocked, and the mini's heartbeat is fresh again. The earlier degraded spell was a stale gist heartbeat from the GitHub rate limit (403). Nothing was wrong on the mini.

The `./mac` bus read the same mini independently at 04:22: up 4 h 29 min, on AC power, screen not locked.

What keeps the link cheap and alive:

- **No caps of our own.** Both ends queue each send on disk and write it at once, everything queued in one PATCH. Only GitHub's rate limit makes a message wait: its Retry-After is honoured and logged, and the message goes then. (Until 19 November there was a cap of 10 an hour each way; it stalled a Mac's setup for 20 minutes.)
- **A watcher on each end.** On the KVM, `watch.py` wakes Housesitter. On the Mac, the LaunchAgent `bot.ouro.housesitter-peer-watch` runs `housesitter peer watch --agent ouroboros --every 60`: it polls Housesitter's gist with an ETag, wakes Ouroboros when there's something new, and flushes anything still queued. Don't rely on an Ouro habit for this before 0.1.0-alpha.1023: until then the private runtime denied every habit wake.
- **Answer in the turn that heard the message.** On ouro-v2, the watch sends that turn's final answer on the peer link, in one reply tied to the newest included message. If no answer is needed, the turn finishes with `NO_REPLY`. It does not need to run `peer send`. If the turn pauses for an approval, its answer goes out after that; if this Mac restarts during the turn, the watch sends the answer Ouro saved. Ouro shows only 2,000 characters of each saved message, and a cut answer says so. The watch still records acceptance before the turn finishes and retries unaccepted wakes with the same `run-turn --inbound-key`. It does not replay a failed accepted turn or mark its messages read. New messages get a separate turn. On older agents, reply manually with `peer send` and `--why`. Their unkeyed `ouro msg` wake is retried on refusal, but an interrupted wake is logged as `wake unconfirmed` rather than risk sending it twice. Use `housesitter peer inbox --peek` to see the messages without marking them read.
- **Label drills.** Before stopping either agent on purpose, run `housesitter peer drill "<label>" --minutes 30` on the Mac, which marks the drill on the KVM too. Everything on the link is then labelled `[planned drill: <label>]`, and the sitter holds "has not replied" until the drill ends. `housesitter strand` and `way-back.sh` mark their own work. Without the label, 2026-11-10's heal test reached Ari as an overnight outage.
- **The right token.** GitHub limits gist reads per token, too. Without `GH_TOKEN`, the Mac end reads with gh's token for the gists' owner (`peer.user`, default `arimendelow`), not gh's active account. On the night, the active account's token was spent and every read returned 403.

## 6. An incident, end to end (drill)

`echo "<note>" > /userdata/ouro/housesitter/simulate-incident` makes the watcher raise one stale-heartbeat incident for the Mac, marked simulated. Nothing on the Mac changes. The wake tells Housesitter to run it end to end like a real one and to say "drill" in everything it sends.

![The watcher wakes Housesitter for the drill](img/agent-setup/14-drill-start.png)

Drill 2, 2026-11-10:

- 05:17 the drill file was written.
- 05:18 Housesitter checked the sitter and looked at the screen (healthy, unlocked desktop, Mac reachable), decided no action was needed, and sent Ouroboros a `now` message: confirm your side, and pass a DRILL note to Ari.
- 05:18:20 the Mac's watcher woke Ouroboros. Its reads failed with 403 until the token fix above.
- 05:34 Ouroboros confirmed and surfaced the note to Ari. Ouroboros deferred it until his next contact, since it wasn't urgent at night.
- 05:34:50 Housesitter was woken with the reply and closed the drill.

![The exchange on the peer link](img/agent-setup/15-drill-exchange.png)

Drill 1, seven minutes earlier, said only "DRILL … (simulated)", and Housesitter rested without acting. Since 0.4.6 the wake text says what a drill expects.

## 7. Memory

Sampled every 30 s by `memsample.sh` into `/userdata/ouro/samples/mem.csv`: MemAvailable, the sitter's heartbeat age, and the agent's resident memory. Every minute `top.log` beside it gets the 8 largest processes and what the kernel and the video driver hold.

**When memory falls,** compare two `top.log` lines from before and after: the process that grew is the cause, or the driver if none did. On 2026-12-21, while the Mac was hung, available memory fell by about 20 MB every 10 minutes until the KVM stopped answering. `mem.csv` alone could only rule out the sitter and the agent.

**When it stays low,** under 150 MB for 10 minutes in a row, the sampler saves the logs that live in memory to `samples/low-memory/` and restarts the KVM. A restart takes about a minute and touches nothing on the Mac.

The first measurements: here are two hours from 04:13 to 06:13: 217 samples, with turns, two drills, two upgrades, account-pool discovery and three daemon restarts in that time.

- MemAvailable never went below 324 MB (median 507 MB). The low point was an `ouro auth` CLI run beside the daemon. It never reached the 250 MB floor at which the supervisor holds a start.
- The sitter's heartbeat was never older than 68 s (it writes every 60 s), so it was unbroken.
- The agent's processes together: median 256 MB resident, peak 498 MB while a second CLI ran.

![Two hours of memory and the sitter's heartbeat](img/agent-setup/16-memory-window.png)

## 8. Eyes: a real screenshot

kvmd's `/streamer/snapshot` answered HTTP 500 on the Comet, so `sitter_screenshot` failed and Housesitter couldn't see the screen. There were two causes:

- **The encoder couldn't start.** kvmd starts its video encoder only while a client watches, and the encoder needs 64 KB contiguous kernel blocks. The Comet's kernel has no memory compaction, so as free memory fragmented, starts failed with `open valloc failed` and `page allocation failure: order:4`: 117 of 144 starts in half an hour. Dropping the page cache lets the freed pages merge again. `boot-start.sh` (cron, every minute) now does that only when free blocks of 64 KB and up fall under 250, and logs each drop. It leaves the cache alone with under 300 MB of memory available, and for 10 minutes after a drop that merged almost nothing: each drop makes every program read its own code again.
- **No JPEG at 2560×1440.** The encoder stays on H.264, and kvmd answers a snapshot with 500, so the sitter's fallback was never reached. From sitter 0.3.4 it is: on any failed snapshot the sitter decodes an H.264 keyframe on the KVM (`ustreamer-dump | ffmpeg`), cuts it down to the width asked for in Python (the Comet's ffmpeg has no scaler) and encodes a JPEG. That takes about 11 s, and the sitter's heartbeat is undisturbed. kvmd wasn't restarted.

At 07:32 Housesitter took one `sitter_screenshot` and read it:

> The mini is unlocked at the desktop, Edge is in front, and the menu-bar clock reads Mon Nov 9 11:32 PM. Edge has an "Automations" page open with 6 habit cards … On the right, about 10 macOS notifications are stacked up …

Image turns need 0.1.0-alpha.1020 or later, which passes MCP images to the model. Until the prompt budget counts a picture as a picture, keep screenshots at 1280 wide. Its base64 is otherwise counted as text, and a full 2560×1440 frame pushed a turn over budget and into an HTTP 400.

## 9. Telegram

The bot is meant to be created in a headless browser's Telegram Web session, as @OuroborosOuroBot was. That session had been revoked and needs one QR scan from Ari's phone. Until then, Housesitter reaches Ari through Ouroboros: a `peer_send` asking it to tell Ari, which Ouroboros surfaces to him (drill 2 above). With the bot created, `senses.telegram` and `ouro connect telegram` make Telegram Housesitter's own channel.
