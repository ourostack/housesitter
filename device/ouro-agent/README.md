# Housesitter's Ouro agent on the KVM: the deploy scripts

These are the files [docs/agent-setup.md](../../docs/agent-setup.md) puts on the KVM, exactly as they run on the Comet. Paths assume `/userdata/ouro`.

| File | Goes to | What it does |
| --- | --- | --- |
| `env.sh` | `/userdata/ouro/env.sh` | `HOME`, `PATH` (node, ouro, git, gh), the npm cache on `/userdata/media`, `OURO_VAULT_UNLOCK_STORE=plaintext-file` |
| `apkfetch.py` | `/userdata/ouro/bin/` | Fetches Alpine `aarch64` packages (git and its libraries) without apk |
| `git-wrapper.sh` | `/userdata/ouro/git/bin/git` | Runs Alpine's git through musl's loader, with `GIT_EXEC_PATH` and the CA bundle |
| `hotfix-unlock-store.py` | `/userdata/ouro/bin/` | Makes `vault-unlock.js` honor `OURO_VAULT_UNLOCK_STORE`, until the harness release has it |
| `upgrade-ouro.sh` | `/userdata/ouro/bin/` | Switches `@ouro.bot/cli` to a version by hand: installs it into its own folder unless it is there already, stops, points `previous` at the old one and `CurrentVersion` at the new one, starts |
| `S99housesitter-watch` | `/etc/init.d/` | Runs `plugins/housesitter/watch.py`, niced, `oom_score_adj` 900 |
| `memsample.sh`, `S99housesitter-samples` | `/userdata/ouro/bin/`, `/etc/init.d/` | Every 30 s: MemAvailable, the sitter's heartbeat age and the agent's RSS, to `samples/mem.csv`. Every minute: the kernel's share and the 8 largest processes, to `samples/top.log`. Each file is kept to 4 MB, plus one older copy. Restarts the KVM when under 150 MB stays available for 10 minutes |
| `set-up.sh` | `/userdata/ouro/kit/` | Puts him on this KVM on ouro-v2, or moves him there. `housesitter strand` sends the kit and runs it |
| `S99ouro-v2` | `/etc/init.d/` | Starts, stops and looks after the agent on ouro-v2: `keep`, every minute, starts it again when it has ended and updates it once a day |
| `way-back.sh` | `/userdata/ouro/kit/` | Back to the old engine, or off a KVM he was new on |
| `get-ouro-v2.py` | `/userdata/ouro/kit/` | The newest ouro-v2 for this KVM, checked against GitHub's own digest |
| `agent-json-v2.py` | `/userdata/ouro/kit/` | What ouro-v2 needs in his agent.json, and the engine's own heartbeat and review left off |
| `keep-talk.py` | `/userdata/ouro/kit/` | Brings along what was said in the app |
| `drill.py` | `/userdata/ouro/kit/` | Marks the move or the way back as planned work while it runs, so the sitter holds "has not replied", and says what already waits for his answer |
| `boot-start.sh` | `/userdata/ouro/bin/`, root crontab `* * * * *` | When `/userdata` has under 64 MB free, clears logs over 1 MB, largest first, until 128 MB is free (never the sitter's or the watcher's logs, or an agent's session history); keeps `watch.log` to 4 MB plus one older copy; once a day, deletes compile cache nothing has read for 20 days; starts the sitter if it's down; once per boot, starts the agent's daemon, watcher and sampler |
| `publish-agent-status.py` | `/userdata/ouro/bin/`, root crontab `7 * * * *` | Reports process presence, Telegram state and the sitter's reply check in `housesitter.agent.json` once an hour. The sitter reads process presence from `agent-processes.json` for up to 75 minutes. |
| `show-pool.sh` | `/userdata/ouro/bin/` | Shows the discovered Copilot account pool and the latest account switches |

The watcher records when it first saw each incoming message without `re`, except those labelled with a drill that isn't marked on this KVM. Only a delivered reply with that ID in `re` clears it. A wake, a read, a queued reply and a successful turn are separate events. The sitter publishes `agent` in its normal status at each change of reply state. `sitter.agent` in `status --json` includes the number pending, the oldest arrival and the last observed wake, settled turn and delivered reply. Times are Unix milliseconds. A missing `engine.turn_summary` in the recent agent logs leaves the last successful turn unknown until the watcher sees one.

`sitter.oom.kills` retains the last three out-of-memory kills the sitter found in `dmesg` this boot, oldest first. `uptime_ms` is the kernel time since boot. `at` estimates UTC from the KVM's clock and uptime, or is null until both are available. If the read fails, `error` appears beside the last successful `checked_at` and any known kills. The outbox gets changes without waiting for the next heartbeat.

After a kill, `sitter.oom.agent_response` is `stalled` if a fresh inbox check after the kill shows an overdue reply. `replied` requires a reply written after the latest kill (`agent.last_reply_created_at`), delivered (`agent.last_reply_at`) and observed in a fresh check, all within three minutes. Otherwise it's `unknown`, including with older watchers that record only delivery.

`/etc/init.d/S99ouro` isn't here: `ouro service install --init sysv …` writes it. No secret is in any of these files. Tokens live in `/userdata/ouro/secrets/` (root-only, 0600) and in the agent's vault.
