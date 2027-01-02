# Housesitter, the Ouro plugin

Housesitter is an [Ouro](https://github.com/ourostack/ouroboros) agent that lives on the IP-KVM beside a Mac. This plugin gives it:

- **The sitter's eyes and hands** as MCP tools: `sitter_status`, `sitter_look`, `sitter_screenshot`, `sitter_unlock`, `sitter_want_desktop`, `sitter_power_cycle`, `sitter_power_on`, `sitter_click`, `sitter_type`, `sitter_type_secret` (the sitter types its own sealed copy of a named secret at a password prompt the agent names; never through the outbox), `sitter_notify` (a one-line message to the owner's phone through the sitter's own notify, optionally with a small screenshot; never a secret, never through the outbox), `sitter_key`, `sitter_scroll`. Each runs `sitter.py do <op>` on the KVM and returns the sitter's reply as it is. Every acting tool records a secret-safe entry (with an optional short `note`, omitting raw `sitter_type` text) to `action-journal.jsonl`, and `sitter_status` and `sitter_look` return `recent_actions` alongside host HID `presence` (`idle`, `agent-only`, `person-active` or `unknown`).
- **The owner's other Macs**: `macs` lists them, and `mac_run` runs one shell command on a Mac whose owner allowed it (`housesitter fleet check-in --install --hands on` there). The command waits in `mac-jobs/` beside the sitter's files; only that Mac's tailnet address can take it, once, and after 40 seconds an untaken one is taken back.
- **A peer link with Ouroboros**, the agent on the Mac: `peer_send` and `peer_inbox`, free text through two secret gists (`peer.py`).
- **`kvm_health`**: the KVM's memory, load, uptime, free space and the sitter's heartbeat.
- **An unknown tool name** gets JSON-RPC error -32602 with `data.code` `unknown-door` and `data.tools`, the names the server serves.
- **A tool that raises** answers `isError` with `{ok: false, code, error}`: `code` is `input-invalid` for a bad argument (like `peer_send` with no text) and `action-failed` for anything else (GitHub, the disk).
- **A watcher** (`watch.py`) that wakes the agent with `ouro msg --to <agent>` (an ordinary turn with all its tools) when Ouroboros writes, the sitter's state or the screen changes, the sitter goes quiet, or the Mac's fleet heartbeat goes stale or comes back. If `ouro` refuses a wake, it tries once and tells Ouroboros once. With an ouro-v2 that takes reports from apps, it also tells the agent's daemon every 30 s whether the app works on this KVM, so `ouro-v2 doctor` says when people can't reach Housesitter here.
- **The skills:** `skills/housesitter/SKILL.md` for using all of it, and `skills/set-up-a-mac/SKILL.md` for taking a wiped Mac from any screen to its owner's setup, then on to keep-alive (its config: `setup-a-mac.example.json` beside it).

Everything is Python 3 standard library only (3.9 and up); nothing to install on the KVM.

## Install

On the KVM (no git there), copy this directory to `~/.ouro-cli/plugins/housesitter/` in the agent's home, so that `~/.ouro-cli/plugins/housesitter/.mcp.json` exists. On a host with git:

```sh
ouro plugin install github:ourostack/housesitter:plugins/housesitter --agent housesitter
```

Then enable it in the agent's `agent.json` (the install command does this when given `--agent`):

```json
"plugins": [{ "id": "housesitter", "enabled": true, "source": "github:ourostack/housesitter:plugins/housesitter" }]
```

The harness starts the MCP server with the plugin directory as its working directory, so `.mcp.json` runs `python3 mcp/server.py`.

Start the watcher as its own long-running process (from the KVM's init script), with the same environment:

```sh
python3 ~/.ouro-cli/plugins/housesitter/watch.py >> /userdata/ouro/housesitter/watch.log 2>&1
```

## Environment

| Variable | Default | What |
| --- | --- | --- |
| `HOUSESITTER_SITTER_CMD` | `python3 /etc/kvmd/user/housesitter/sitter.py` | how to run the sitter |
| `HOUSESITTER_HOME` | `/etc/kvmd/user/housesitter` | the sitter's files (its `status.json` is its heartbeat) |
| `HOUSESITTER_STATE_DIR` | `/userdata/ouro/housesitter` | the plugin's own state: the action journal (`action-journal.jsonl`), cached heartbeat (`mini-heartbeat.json`), peer outbox (`peer-outbox/`, `peer-flush.json`), seen-set, ETags, `peer-log.jsonl`, `screens/`, `events/`, the watcher's memory |
| `HOUSESITTER_TOKEN_FILE` | `/userdata/ouro/secrets/github-token` | a GitHub token with gist scope; else `GH_TOKEN` or `GITHUB_TOKEN` |
| `HOUSESITTER_PEER_IN` | legacy deployment-specific gist | the gist Ouroboros writes and Housesitter reads |
| `HOUSESITTER_PEER_OUT` | legacy deployment-specific gist | the gist Housesitter writes and Ouroboros reads |
| `HOUSESITTER_FLEET_GIST` | unset | the fleet gist with the Mac's heartbeat |
| `HOUSESITTER_MAC` | unset | the Mac's heartbeat file there, `<mac>.json` |
| `HOUSESITTER_IDLE_CMD` | *(unset)* | optional command returning macOS `HIDIdleTime` (`ioreg -c IOHIDSystem -d 4`) or JSON `{"idle_sec", "locked"}` for live host presence |
| `HOUSESITTER_DISK` | `/userdata` | the disk `kvm_health` reports on |
| `HOUSESITTER_WATCH_SEC` | `30` | the watcher's interval |
| `HOUSESITTER_OURO_BIN` | `ouro` | the `ouro` command the watcher runs |
| `HOUSESITTER_AGENT` | `housesitter` | the agent the watcher wakes |

The MCP fleet lookup requires both `HOUSESITTER_FLEET_GIST` and `HOUSESITTER_MAC`; unset or empty values do not query a fleet. Existing watcher and peer defaults still point to a legacy deployment and have not been migrated. Set the fleet, Mac and peer variables explicitly for your installation before changing those defaults; migrating resident routing is separate work.

## The peer link

**Signed messages.** Each controller Mac has a signing key (`peer-key.json` beside its config, made by `housesitter adopt`, `housesitter peer authorize`, or `housesitter controller add` for the Mac it adds). They seal it on the KVM over root SSH (`peer-<kid>.cred`) and writes `peer-trust.json` there: which keys are trusted, and the owner's standing authorization (`by`, `on`, `ops`, `quote`, set by `housesitter peer authorize <mac> --by <you> [--ops root-key,seal-secret,signin] --quote "<your words>"`, defaulting to all three ops). `housesitter peer send` then adds `sig: {kid, mac}` (HMAC-SHA256 over the message's fields, see `spec/peer-sign-cases.json`) and, with `--op root-key|seal-secret|signin`, an `op` the signature covers. `peer_inbox` adds `trust` to each fresh message: `{verified, authorized, kid, mac, op, by, reason}`. A tampered, stale (over a day old), unsigned or unknown-key message is never verified; an op the owner has not authorized is never authorized. `sitter.py peer-trust show` lists the keys and the standing authorization, never a key.

**Unattended sign-in asks (`--op signin`).** A signed `signin` message asks Housesitter to complete an unattended sign-in on the Mac through the KVM and clear the waiting job's pause, notifying the owner only for a tap, passkey, MFA approval or missing secret. Put `what`, `why` and `resume` (plus any sign-in item `id` or pause marker) in the message text as labeled lines (`what: ...`, `why: ...`, `resume: ...`) or JSON; Housesitter replies via `peer_send` with `re` set to the ask's `id`.

One immutable gist file per message, `<UTC yyyymmddTHHMMSSZ>-<8 hex>.json`, holding `{"v":1,"id","at","from","to","text","re"?}`. A message goes into a durable queue and out at once: a flush writes everything queued, and deletes the sender's own files older than 24 hours, in one PATCH. There is no cap or batching of our own (`HOUSESITTER_PEER_FLUSH_SEC` and `HOUSESITTER_PEER_MAX_PER_HOUR` are no longer read). The only limit is GitHub's: when it answers a write with its rate limit (429, or 403 with Retry-After, x-ratelimit-reset or "rate limit"), the messages stay queued until the time it gave, `peer-log.jsonl` gets a `peer-wait` line, and the watcher and `peer_inbox` send them then. A read uses ETags, so an unchanged gist costs nothing. From the shell: `python3 peer.py send <text> [--re <id>] [--now]`, `python3 peer.py inbox`, `python3 peer.py flush [--now]`. On the Mac, use `housesitter peer send <text> --why <reason> [--re <id>] [--now]` to send manually. `housesitter peer watch` wakes the agent and, on ouro-v2, returns the woken turn's final answer to Housesitter unless the turn finishes with `NO_REPLY`. `housesitter peer inbox` reads messages and flushes the queue; `housesitter peer flush` only flushes it.
