# Usage: every command and flag

`housesitter --help` lists each command with its summary, and `housesitter help <command>` shows its examples. This page keeps the full usage, with every flag, for each command.

`<mac>` is the Mac's name in the config, its hostname or its tailnet name: `studio`, `adas-mac-studio` and `adas-mac-studio.<tailnet>.ts.net` are one Mac. The hostname is the entry's `watch.by` in the config: always the Mac's own hostname, never another Mac's.

**A large `fseventsd` is reported even without a memory box.** The existing memory watcher takes one per-program reading each minute, with a ten-second budget. At 1 GB or more it names `fseventsd`, its PID, total memory and how much of that is compressed in the agent's memory message and the Mac's page. The reporting floor is provisional, not a measured usual size. The latest sample, first sample and sample count are saved as `processMemory` in `memory.json`; this is a span of readings, not proof of continuous use or process age. A failed reading, absence, size below the floor, changed PID or gap over three minutes starts a new span. Earlier size and onset remain unknown, and no swap growth is attributed to it. This reporting path takes no action. Restart safety remains unverified until an explicitly approved practice-machine trial proves folder-watcher continuity and actual memory recovery.

**A Mac's KVM can close macOS's box "Your system has run out of application memory".** Set `"memory_dialog_close_via_kvm": true` on that Mac's entry in its own config. It is off by default, and only `true` turns it on. The Mac's memory job uses it only where nothing may use Accessibility, only on the Mac it runs on, and presses only that box's round close button.

It checks the box twice before the KVM gets any input, and again after each move of the pointer. The pointer first goes to a place in the box's title bar and then to the button, and macOS has to see it at both: that shows that this try's input reaches the Mac, also when an earlier try left the pointer on the button. It presses only when:

- the login window has exactly one box open, in the same place each time, and nothing covers its close button;
- the KVM's live picture is exactly as large as the Mac's screen, and shows the box's English words and a round button there;
- macOS says that the pointer is on the button and that a press there reaches this box, within the last 3 seconds;
- macOS says that the left mouse button is up, and no earlier press is still on its way;
- the KVM doesn't say that its mouse is offline or busy;
- the setting is still on.

The press goes out once, on a connection to the KVM that is already open, and only while those 3 seconds last. It isn't sent while an earlier press is on file, or once the memory job that asked for it has ended. Another press needs a full new check.

After a press, Housesitter tells the KVM to let go of the button until macOS has counted the press and says that the button is up. It does so for two minutes, and then once at every look, about every minute, also when the box is gone, the setting is off or the job was started again. Until then it neither moves the pointer nor presses, and the Mac's agent and the fleet page are told that the button may be down. A memory job listed in `launchd_disabled` still does this, and `housesitter hold` leaves it loaded, if it is, until the press is over or an attempt has ended without one. If the KVM is taken out of the config, Housesitter can't let go, and the warning ends once macOS says that the button is up and the press has landed or is more than 10 minutes old.

Otherwise the box stays, and it tries again after five minutes. The latest reason is in `boxes[].why` in `memory.json`, and the one message to the Mac's agent has the first. It counts as closed once the box is gone from the list of windows and those of Orca, BlueBubbles, Messages and GitHub Copilot that ran before it still run. When one of them ended after the press, the message and the fleet page name it, whether the box is gone or not, and Housesitter doesn't press that box through the KVM again. While a press can still land, each look checks this again for about 10 minutes, so what a late press closed or ended is told too. What was seen to end well before a late press arrived is not put down to it. The apps are read before an attempt and after it, so an app that is named may also have ended by itself just before the press, and the message says so. When what a press did wasn't read within those 10 minutes, as on a Mac that slept, the message says so, and that box isn't pressed through the KVM again. A press that lands after the last look of those 10 minutes is the exception: when that look was in their last 3 minutes, nobody is told, and an open box can be pressed again. For a day after a press through the KVM, nothing says that no app was quit. It needs the KVM's own API (an `endpoints` entry that answers): the GitHub outbox can't move and press apart. When the KVM's own picture fails with an HTTP 5xx error, as on a GL-RM1PE at 2560x1440, the picture comes from the sitter on the KVM, which has to be current. Every move and press is in the action log, written before it is sent.

**A small gap remains.** A press that the KVM has accepted has no expiry. If the KVM's USB stalls at that moment, the press can reach the Mac late, at the place where the box was, whatever is there by then.

The button can also stay down for a while, and then a move of the pointer drags:

- A press that arrives after the first two minutes holds the button until the next look, about a minute.
- A press that arrives more than 10 minutes after it was sent is no longer watched for, so nothing lets it go.
- While the KVM can't be reached or its USB stalls, nothing can let go. Housesitter keeps trying.
- When the memory job is removed or unloaded, nothing lets go any more. `--uninstall` and `--uninstall-recovery` try once and say so if the button may stay down. Unloading it by hand with `launchctl` does neither. One click through the KVM lets go of the button.
- A late press can also hit an app that Housesitter doesn't read. Only Orca, BlueBubbles, Messages and GitHub Copilot are read, so what happens to another app, or after those 10 minutes, isn't reported.
- Someone else's click on the Mac while a press is on its way is counted as that press, which ends the letting go early.

```text
housesitter demo                         the real evening it was built for, replayed (no hardware)
housesitter demo night                   one bad night, rehearsed: a panic, a freeze, a changed password
housesitter adopt <mac> --address <ip>   set up a new KVM next to <mac>: three cables in, then this
    [--notify ntfy|<url>] [--email <you@example.com>] [--watched-by <url>] [--location home|away] [--fingerprint <sha256>]
    [--this-mac] [--outbox] [--dry-run] [--fake]
                                         also update an existing older Housesitter plugin; leave its agent running.
                                         A plugin failure returns nonzero but does not block sitter startup or hardening.
housesitter secret <mac> <mac-password|kvm-admin|outbox-token|ntfy-token|apple-account|second-login|<name>> [--kvm] [--fake]
                                         store a secret (read from stdin, no echo) in this Mac's Keychain; any <name> of
                                         lower-case letters, digits and dashes (like setup-password) is housesitter/<mac>-<name>.
                                         --kvm also seals it on the KVM over SSH stdin (with nothing on stdin, the Keychain's
                                         copy), where the sitter types it when an agent asks (type_secret). apple-account
                                         without --kvm stays on this Mac and lets hackamore type it into Setup Assistant's
                                         iCloud password pane and nowhere else
housesitter controller add <mac> <host> [--dry-run] [--json]
                                         run on a Mac that administers <mac>'s KVM: over `ssh <host>`, <host> gets the
                                         admin password (on stdin, into its Keychain), the pinned KVM host key, the config
                                         entry's missing parts and its own root key (only its public half reaches the KVM);
                                         then it checks root SSH from <host> and lists both Macs under "controllers".
                                         --dry-run reaches <host> and says what would change, sending no password
housesitter controller backup <mac> [--agent <agent>] [--dry-run] [--json]
                                         run on a Mac that administers <mac>'s KVM: keeps its root key, watch key, pinned
                                         host key, admin password and how to reach the KVM in this Mac's agent's vault, as
                                         ops/housesitter/<mac>-kvm, and reads it back. doctor and revive restore from it
housesitter apple-account <mac> [--now | --watch | --expect-reboot --why "<the 12:00 update reboot>" | --install-agent | --uninstall-agent [--dry-run] | --status]
                                         the Apple Account password prompt after an update reboot: within 30 min of a boot
                                         Housesitter coordinated (--expect-reboot marks one before it), or with --now, it is
                                         typed from the Keychain into that prompt only; a verification code is never typed;
                                         every use is logged (no value) and the agent is told once
housesitter proof <mac> [--record <dir>] record what the KVM sees while you restart the Mac
                                         (desktops are never recorded unless --all-frames)
housesitter plug <mac> find|adopt [ip]|status   the smart plug on the Mac's cord: set it up safely, read it
housesitter plug <mac> prove --attended  one real 10 s power cut, watched until the Mac is back
housesitter plug <mac> adopt <ip>|status|prove|watch --kvm   a plug on the KVM's own cord instead, switched by this Mac:
                                         prove --attended cuts it once; watch --install looks every minute and cuts it only
                                         on lasting evidence that the KVM is dead or blind (--uninstall stops it;
                                         --agent <agent> says who is told)

housesitter status <mac> [--plain|--private|--json] [--local]
                                         ALERTS says who watches this KVM and who can hear if it goes silent.
                                         --local skips other controllers and KVMs. --json includes kvm_alerts, kvm_plugin
                                         and signing (covered, unchecked, incomplete or unknown; null for the local probe
                                         or an outbox-only entry without controllers).
                                         sitter.oom lists the KVM kernel's memory kills and Housesitter's reply status.
                                         The plugin version is the installed copy, compared with this CLI's release.
                                         Without KVM admin access its version is unknown, not necessarily absent.
housesitter doctor <mac> [--plain|--private|--json]    what the KVM sees, the Mac, the budgets
                                         (--private hides the picture, for a screenshot or a screen share)
                                         KVM ACCESS says whose root key and password get into the KVM right now, each one
                                         tried, and whose signing key the sitter reports as readable. Doctor exits 3 if
                                         fewer than two controllers are listed or a signing key is missing, unreadable
                                         or unconfirmed. A Mac that doesn't answer is a warning if the KVM reads a key under its name.
housesitter look <mac>                   one read-only look at the screen   (--picture <file>: a saved one). A sitter older than 0.6.140
                                         gives only its picture, and may nudge the pointer to take it
housesitter screenshot <mac> [--out f.jpg] [--max-width 1280]
housesitter screen-clear <mac> [--json]              before reading the screen: any sheet, dialog or notification
                                                     on it, and who clicked or typed on it in the last 5 minutes
housesitter click <mac> <x> <y> [--right|--double]    in the pixels of the last picture this session took of the Mac
                                         with screenshot, computer or do, whatever its --max-width. The pictures from
                                         look, screen-clear and set-up don't count. With none taken, it refuses.
                                         Helpers sharing a session, and SSH logins from one computer, share
                                         the last picture: give each its own HOUSESITTER_ACTOR
housesitter type <mac> <text>            housesitter key <mac> <combo>     housesitter scroll <mac> <up|down> [n]
housesitter computer <mac> '<json>'      an Anthropic computer-use action, as-is
housesitter unlock|power-cycle|power-on <mac>     ask the sitter (it keeps its own limits and checks)
housesitter unlock <mac> --trial|--hold --why "<who asked>"  arm one supervised try of the stored password, or disarm it
housesitter unlock <mac> --attended-test you are locking and unlocking on purpose: its own budget (30 an hour)
housesitter want-desktop <mac> [--minutes 10]   an agent needs the UI: unlock now, or as soon as it can within that time
                                         through the outbox, the request ends no later than five minutes after sending
                                         (only with "unlock_lock_screen": "on_request" or true in its config)
housesitter update-kvm [<mac>]           bring the KVM's sitter, page and plugin to this release; every KVM this Mac has the
                                         root key of, without a name. The hourly deploy job runs it. [--dry-run]
housesitter watch-kvm <mac> --install   on the Mac: a LaunchAgent that checks the KVM every minute, and tells you
                                         once if it goes silent (and once when it's back): the Mac watches its KVM
                                         The KVM also tells you after 30 min without an SSH check-in and when they resume.
                                         [--silent-min 5] [--test]; also --once, --status, --uninstall
housesitter alert-test <mac> [--again]  one real "I'm stuck" message through the rules, marked TEST (over SSH; once a day)
housesitter learn-prompt <mac> --i-see-the-field --filevault  teach FileVault during a restart
housesitter learn-prompt <mac> --i-see-the-field  teach the lock screen (see Password lessons below)
housesitter learn-prompt <mac> --i-see-the-field --grid <x> <y>  the login window's list of users: x y is your
                                         account's tile, as fractions of the screen (0.48 0.87)
housesitter learn-prompt <mac> --i-see-the-field --switch-to <second|agent> [<menu x> <menu y> <person x> <person y>]
                                         a screen on the way to a second login and back (see Keep a second login open below)
housesitter power-cycle <mac> --attended  you have looked: skip the frozen-desktop check (never the budgets)

housesitter ls <mac>                     the Mac as state + the actions available now (Ouro Reins)
housesitter do <mac> <action> ['<json>'] run one; refusals: action-unavailable, input-invalid, action-failed
housesitter forget <mac> --yes           wipe the secrets from the KVM and stop the sitter
housesitter peer send <text> --why <reason> [--re <id>] [--as <sender>] [--op root-key|seal-secret|signin] [--now]
                                         Ouroboros to Housesitter, the agent on the KVM: free text through a secret gist,
                                         sent at once (only GitHub's rate limit can make it wait)
housesitter peer authorize <mac> [--by <you>] [--ops root-key,seal-secret,signin] [--quote "<your words>"]
                                         record standing authorization for signed peer requests and put this Mac's key on the KVM
housesitter peer inbox [--peek]          Housesitter's new messages, oldest first, each shown once (--peek: don't mark them read);
                                         also sends queued messages that are due
housesitter peer flush <mac> [--now]   send the queued messages if due (--now: at once, within the hourly cap)
housesitter peer watch <mac> [--agent ouroboros] [--every 30] [--once] [--ouro <path>]
                                         wake the agent when Housesitter writes (marks nothing read),
                                         and send its queued messages when due; logs to peer-watch.log beside the config
housesitter peer drill <label> [--minutes 60] | --end   mark a planned drill: the link labels everything sent meanwhile
housesitter restart-copilot [--resume] [--dry-run|--detach]   restart the GitHub Copilot app on this Mac and lose no session's work:
                                         ask working sessions to reach a safe point, quit through the app's Quit menu
                                         (hackamore), relaunch, then send each session that was working a resume message
                                         and check it took a turn. --dry-run lists what it would do now; --detach runs it
                                         as a launchd job that survives the app quitting; --status shows the run now or the last
                                         (state, step, start time, result)
housesitter restart-copilot --resume-only [--watch [--open-at-login]] [--dry-run]   resume what an app stop left unfinished
                                         (a crash, an update, a login), restarting nothing; --watch does it for every new app
                                         process; --open-at-login also opens a closed app once per login
housesitter restart-copilot --heartbeat [--dry-run]   one probe of the app with no model turns: its socket and its window (the main
                                         thread, through an accessibility read). Failing for 2 minutes is a freeze: it takes a sample,
                                         quits the app (SIGTERM, then SIGKILL to exact pids), relaunches it, resumes the working
                                         sessions and tells the agent once. A crash report and no app is relaunched the same way;
                                         a gap of 5+ minutes between its own runs is the Mac stopping, recorded with its cause
                                         it also counts waiting sign-ins and tells the agent once what keeps opening them, and tells it once about each prompt up for 5 minutes
                                         turns: for each resumed session, did it take a turn, is it erroring, is it stuck busy; asks
                                         again once, and tells the agent by name only about what stays broken; --status shows it
housesitter restart-copilot --os-updates [--now] [--window 2-5] [--dry-run]   one pass for a pending macOS update and for what Company Portal says is wrong with this Mac (no admin rights here):
                                         asks the Mac's agent at once, and again each day, to install the update and fix each failing item; it never waits
                                         for the enforced deadline. --now, which the agent runs: gets every working session to a safe point, arms the Apple
                                         Account prompt fill (apple-account --expect-reboot), tells the agent to restart the Mac and waits 20 min, then launchd
                                         and the resume watcher bring everything back (where the app reopens its own sessions, the agent is told which did nothing); if the Mac did not restart it stands down. If macOS is about to act by
                                         itself (the deadline less 90 min, the quiet hours once it is queued for tonight or past the deadline, or the install
                                         starting) the same safe point runs by itself
    [--listing <file>]                   with --os-updates: read a saved softwareupdate -l (rehearse with --dry-run)
housesitter restart-copilot --install-recovery [--mac <mac>] [--dry-run]   write and load the launchd agents for the above (the heartbeat every 30 s, the OS-update check every 5 min, and the rest) and a
                                         caffeinate that keeps the Mac awake; --mac also installs that Mac's apple-account agent; --uninstall-recovery removes them;
                                         name jobs to install or remove only those: --install-recovery --calendar-jobs
housesitter restart-copilot --calendar-jobs [--dry-run]   once per login, start what login should have started and did not, and tell this Mac's agent
                                         what still is not right; on a Mac without the heartbeat, look for piled-up sign-ins and prompts up for 5 minutes;
                                         then check for missed calendar runs and overdue interval jobs;
                                         installed by --install-recovery at login and every 5 min. Output mtime is a proxy, not proof of a run.
housesitter restart-copilot --cancel --why "<who asked and why>"   call off a foreground or detached restart. Before Quit, tell the sessions to carry on only if the original app is still running
housesitter restart-copilot --install-keeper [--dry-run]   write and load the launchd agent (bot.ouro.housesitter.copilot-resume)
                                         that runs --resume-only --watch --open-at-login at login and keeps it running
housesitter restart-copilot --plugin-updates [--defer-until <ISO time>] [--dry-run]   one pass: when a plugin the app loaded is older than the
                                         newest release in the app's plugin cache and that release changes a skill, hook, agent or Desk's MCP tool list,
                                         tell the agent once while it waits, not once per patch; restarts nothing; logs the decision
    [--defer-until 2027-01-15T18:00:00Z]  ask for one reminder at or after this time (Z or UTC offset) if still waiting; a hook change or security fix
                                         can notify the agent sooner. Repeats name what changed since the last notice.
housesitter restart-copilot --install-plugin-updates [--dry-run]   write and load the launchd agent (bot.ouro.housesitter.plugin-update-restart)
                                         that runs --plugin-updates every 5 minutes; --uninstall-plugin-updates removes it
    [--why "a Desk runtime upgrade"] [--also <session id>]... [--skip <session id>]... [--sigterm] [--hackamore "<command>"] [--app "<name>"]
    [--settle 600] [--settle-max 10800] [--grace 25] [--person-wait 600] [--copilot-home <dir>]
housesitter deploy housesitter|shepherd [--ref <tag|branch|sha>] [--clone <dir>] [--allow-downgrade] [--install | --uninstall] [--dry-run] [--json] --why "<who asked, and what they said>"
                                         build and check the newest v* tag (or --ref) as a release folder, then point current at it
                                         in one rename; jobs that ran the clone are rewritten to current and reloaded. Keeps three
                                         releases per tool unless this Mac sets "deploy": { "keep_releases": "all" } (README: Updating).
                                         No lock: safe to run twice. Never git pull in a live clone
                                         --install looks for a newer release every hour; for shepherd it also adds Shepherd's
                                         own job, which a Mac that updates housesitter this way gets by itself
housesitter close-prompt <id> <read> --why "<who asked>" [--dry-run]   press the only button of a macOS box on this Mac, without a KVM. restart-copilot --status --json
                                         gives the command as `close`, for a box with one button and nothing to fill in or choose. Refused once
                                         the box says anything else, or while somebody is using this Mac
housesitter steer [--repair] [--list] [--no-sessions] [--peer <device name>] [--install|--uninstall]   can another computer see and drive this Mac's
                                         agent sessions through Agency Hub? The daemon connected, tracking every session and under launchd; this Mac's
                                         device and live sessions readable in Hub's service; whether new sessions start with Remote control on.
                                         --repair puts the daemon back under launchd with track-all; --list shows the sessions as Hub reads them;
                                         --peer says whether this Mac can read another Mac's device (the laptop's view of the mini);
                                         --install loads bot.ouro.housesitter.steer (every 2 min, no model turns); exit 1 when something is wrong
housesitter hold [--dry-run] [--json] [--quiet] [--why "<reason>"]   disable and unload the jobs listed under launchd_disabled in config, even idle timers; --dry-run checks and previews without changes; --quiet prints only changes and errors; bot.ouro.housesitter.hold runs it hourly (installed by --install-recovery); exit 1 if an action fails or a job cannot be verified disabled and unloaded; an Apple job that macOS won't unload passes once it is disabled and seen stopped, or while it takes its time to stop; it fails if the same process is still there on the next hourly run; the memory job passes while it stays on to let go of the KVM's mouse button, and a later run turns it off
housesitter laptop-arrival <mac> [--config <file>] [--dry-run] [--status] [--install|--uninstall]   when a Mac that was away is back online, bring it up to
                                         date and tell the agent once: update and restart its Copilot app (sessions saved and resumed), unload the jobs
                                         this Mac took over, verify its Hub daemon; every step checks first, so a second run changes nothing
housesitter fleet [--stale-min 15] [--disk-floor-gb 20] [--always-on <mac>,<mac>] [--from <gist.json>]   every Mac side by side from the fleet
housesitter fleet check-in [--install | --uninstall] [--as <name>] [--kind personal|work] [--agent <name>] [--tell <agent>] [--house on|off] [--hands on|off]   put this Mac on the fleet page every KVM serves to your phone; --install checks in every minute and, with an administrator's password, keeps Spotlight out of agents' folders, and adds build-sweep, which deletes idle build output, if this Mac never had a disk cleaner, and bot.ouro.housesitter.memory, which tells apps that macOS paused for want of memory to carry on; --uninstall removes that job too, unless the restart-copilot heartbeat still needs it; --tell messages that agent on this Mac once about each prompt that waits on its screen for five minutes, and when a KVM goes silent and when it is back; the scheduled check-in also tells that agent (otherwise the Mac's configured agent) when disk space falls fast or goes below the cleaning floor, without deleting anything; --install --house on also says, outside the house, that this Mac is there, so your iPhone hears when the whole house goes quiet (a personal Mac that never leaves it); with --agent set to the same Ouro v2 name on each copy, it also reports readiness so you hear when none can answer for five minutes and when one can again; --install --hands on lets Housesitter run commands on this Mac as you, also while this Mac's own agent is stuck, and --hands off ends that
housesitter fleet run <host> <step> [--wait <s>] --why "<reason>"   ask another Mac, through the fleet gist, to run one step on its allowlist (`caretakers.fleet_run` in its config); it runs once, expires after a day, and posts its exit code and last lines back
housesitter fleet run --status [--id <id>]   the requests and what became of each; exit 1 when one failed, timed out, was refused or expired
housesitter fleet run --serve [--quiet]   one serving pass on this Mac: run what is asked of it and allowed (bot.ouro.housesitter.fleet-run runs it every minute; installed by --install-recovery)
                                         gist's health records: how old each is and what is wrong (exit 1 when anything is);
                                         HOUSESITTER_FLEET_GIST and HOUSESITTER_FLEET_USER choose the gist and the gh account
housesitter tailnet-policy               a Tailscale policy where the KVM reaches nothing
housesitter doctor                       check this computer's setup, report broken release links and, on a Mac that checks in, say whether anything cleans its disk
                                         If the command won't start, run node bin/housesitter.mjs doctor from the Housesitter clone
```

## Password lessons

Get the password form on the KVM's own picture: the account's name, the **empty password field** and the **hint** below it (for example, “Touch ID or Enter Password”). Then run `housesitter learn-prompt studio --i-see-the-field`, with `--filevault` at the screen a restart shows. There is nothing to measure: the sitter finds the name and the hint, which macOS centres on the screen, and the field between them.

From three frames it keeps only drawn text: pixels brighter than what is on both sides of them. So a photo behind the form isn't part of the lesson, and the lesson still matches after the wallpaper changes. The field's text and the whole hint must each match at least 90%, at one common offset of up to 1.2% of the screen's width and 4.56% of its height. A missing widget, another layout or an unknown screen refuses typing; a changed form needs a new lesson.

macOS can hide the password field until a key is pressed, and Shift is not enough: where the taught hint is in its place and the field is not, the sitter presses Backspace, which shows the field and types nothing, and looks again. It presses that key on no other screen, and types the password only once the field shows.

Lessons from before 0.3.32 are still read. One learned from marked rectangles can hold bits of the wallpaper, and one learned from bright pixels can hold the avatar: teach those screens again. A new lesson replaces the bright-pixel ones for its screen. The watch-only SSH key can't teach.

## Keep a second login open

Two people can use one Mac: the agent works in its login while yours stays open behind it. A restart closes yours. With this on, the sitter opens it again after a restart, then brings the agent's desktop back to the front. It's off until you name the second login, and it's tested only against a pretend Mac so far ([what's verified](../README.md#whats-verified)).

**It acts once per restart, and only on screens you taught it.** It waits until the agent's desktop is in front and nobody has touched the Mac for a minute. It picks the second person in the user menu, types their password once, and comes back the same way with the agent's password. A login you close yourself stays closed until the next restart. A password that didn't open the login is never typed again; store it again, and it's used after the next restart. If both logins aren't open in the end, or it's still waiting after half an hour, you get a message with the step that failed and what to run.

**It opens nothing in the second login and reads nothing there.** From the moment it leaves the agent's desktop until it sees it again, it takes no screenshot for anybody and refuses clicks and keys. If it can't come back, that stays so until somebody switches back to the agent's login at the Mac, or the Mac restarts.

Set it up with the second person there, because it needs their password and shows their desktop. You click and type at the Mac itself, or through the KVM's own web page.

1. In both logins, show Fast User Switching in the menu bar as each person's name (System Settings > Menu Bar). The sitter tells the logins apart by those names. Give both logins the same display resolution, because it learns pictures of one size.
2. On the computer you run Housesitter from, add `"second_login": "<their short name>"` to the Mac's entry in `~/.config/housesitter/config.json`, and run `housesitter adopt <mac>`. `whoami` in their login prints the short name.
3. Store their password: `housesitter secret <mac> second-login --kvm`. They type it; it isn't shown, and only the KVM keeps it.
4. Teach the four screens in this order. Run `housesitter screenshot <mac>` before each command, and give each position as a fraction of the picture from its top left: in a picture 1280 wide, 1165 across is `0.91`.
   - On the agent's desktop, click its name in the menu bar so the menu is open: `housesitter learn-prompt <mac> --i-see-the-field --switch-to second <menu x> <menu y> <person x> <person y>`, with the middle of the name in the menu bar, then the middle of the second person's name in the open menu. The sitter closes the menu.
   - Open the menu again and pick the second person. At their empty password field: `housesitter learn-prompt <mac> --i-see-the-field --switch-to second`
   - They log in and open the menu on their desktop: the same command with `--switch-to agent` and the four positions, now with the agent's name in the open menu.
   - They open the menu again and pick the agent. At the agent's empty password field: `housesitter learn-prompt <mac> --i-see-the-field --switch-to agent`
5. If you haven't taught the list of users yet, press Escape there and teach it with the agent's tile: `housesitter learn-prompt <mac> --i-see-the-field --grid <x> <y>`. A refused password can end on that list.
6. Log the agent in. On that Mac, in the agent's login, run `housesitter watch-kvm <mac> --install` with an up-to-date Housesitter ([what that needs](../README.md#who-watches-the-kvm)). Its check-in says which logins are open. If another computer runs this Mac's watch too, `housesitter doctor <mac>` says which one the sitter goes by.

Give the check-in three minutes, then run `housesitter doctor <mac>`. It names whatever is still missing, and says "both logins are open" when nothing is. Then restart the Mac once and watch its own screen without touching the mouse or keyboard: the second login should open and the agent's desktop come back within a few minutes.

To turn it off, set `"second_login": null` and run `housesitter adopt <mac>`. The KVM then deletes their password and the four lessons. If their desktop is in front at that moment, pictures and input stay refused until it no longer is.

Add `--json` to any command for machine output. `version --json` returns `{"version":"..."}` and `tailnet-policy --json` returns `{"policy":"..."}`, with the full policy text. The config file is `~/.config/housesitter/config.json`, or `$HOUSESITTER_CONFIG`.
