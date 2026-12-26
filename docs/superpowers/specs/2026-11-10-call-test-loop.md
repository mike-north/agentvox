# Call test loop

A scripted end-to-end run of a whole Agent Vox call with nobody at the keyboard, reporting pass or
fail per scenario. It replaces "try it and tell me what you heard" as the way call behavior is
checked. One command runs it: `pnpm e2e:call`.

## Two tiers

- **Tier A (the loop).** The voice model is simulated; everything else runs for real: the bridge on
  a free test port, the companion page in headless Chrome with a fake microphone, the worktree's
  plugin in a real scratch Claude Code session, `say`, hooks and notices. It carries every scenario.
- **Tier B (the model).** The same run against the real GPT-Live, for questions only the model can
  answer: does it delegate, does it greet, does it refuse injected approval text. Local only, never
  CI, and only for scenarios named on the command line. Each scenario's call is capped at 90 s, and
  the cap hangs up through the bridge (as the terminal's hang-up does) as well as on the page. A
  run has a budget of 3 call-minutes: a scenario whose capped call could pass the budget is not
  started, and more takes `--budget-minutes <n>`. If the cap's hang-up has not ended the call 15 s
  later, the scenario is stopped and teardown closes the bridge and Chrome, which ends it; a call is
  so bounded by the cap, that grace and teardown's own bounded steps. A scenario's own hang-up after
  the cap, or after the call has otherwise ended, returns at once. The report says the cap ended the
  call (`[cap]`), and the scenario passes or fails on its own checks. The cap covers every call a
  scenario places, and the call minutes add up each call's own time. The report prints the call minutes used, and a
  cost when `VOX_E2E_USD_PER_MINUTE` gives the rate (the loop does not guess OpenAI's price). It
  reads the key and project id from `~/.agentvox/.env` through the bridge's own settings loader and
  never prints them.

## Where it lives

`packages/server/e2e/`, inside the server package (the composition root, so it may import the
bridge's source without a deep import across packages). It is not in the npm tarball: the package's
`files` list is `bin`, `dist` and `public`, and the packed-tarball test already pins that. No
install scripts are added. Its one new dev dependency is `werift` 0.25.2 (a WebRTC stack in
TypeScript, no native code and no install scripts; a release past the workspace's minimum release
age). Chrome is driven over the DevTools protocol with the `ws` client the bridge already depends
on. werift's own declarations do not compile under the workspace's strict flags, so
`harness/werift.ts` declares the few members the stand-in uses and loads the module without them.

```
e2e/
  run.ts               the one entry point: picks a port, runs scenarios, writes the report
  harness/             bridge launcher, voice stand-in, Chrome driver, scratch session, report
  scenarios/<name>.ts  one small file per scenario: utterance, stand-in script, assertions
```

`pnpm e2e:call [scenario...] [--tier A|B] [--budget-minutes <n>] [--checkout <repo root>] [--keep] [--expect-unpinned]`.
`--checkout` runs another checkout's bridge, page, plugin and `vox` from this branch's harness, so
a PR's branch can be looped without stacking the loop on it; that checkout must be built. The
harness's safety rails (the port guard, the plugin patch, the isolation checks, the trace checks,
the port refusal) have unit and integration tests in `test/e2e/`, which run in `pnpm test`.

A scenario is one default-exported object, or an array of variants: the request it speaks, the
`say` path it checks, who places the call (the companion page or a phone link), what the stand-in
does at each step, the tools the scratch session may use
without asking, and the assertions over the run's evidence. A name on the command line selects a
file (all its variants) or one variant. Adding a scenario is adding one file.

## The seam for the simulated voice model

The bridge already injects the GPT-Live session through `AgentVoxServerOptions.liveSessionDeps`
(`createSession` and `connect`); the suites use it today. The test launcher composes the bridge
itself, as `vox start` does (event log, settings, `listen`, `bindSession`), passing a stand-in for
those two functions. Nothing in the shipped `vox` changes: it still always talks to
`https://api.openai.com/v1`, with no base URL or endpoint setting, so the decision against a
configurable endpoint stands. The stand-in exists only in this directory.

The launcher mirrors `runStart` in `cli.ts` rather than calling it, because `runStart` takes no
seam and adding one would put a test hook into the shipped command. The cost is drift: if
`runStart` gains a step, the loop does not get it until someone copies it. An option for later, not
built: extract the composition into one exported `composeBridge(options)` that both use.

## The media leg

This is the hard part, and it is faked with a real WebRTC peer rather than skipped.

The page holds a real `RTCPeerConnection`: it adds the microphone track, creates the `oai-events`
data channel, makes an offer and waits for `session.started` on that channel before it calls itself
live. A fake SDP answer would be refused or would time out, so the stand-in answers with a real
peer: `createSession` hands the browser's offer to a `werift` peer connection in the launcher
process and returns its answer. Then:

- The page's microphone track arrives at the stand-in as RTP. The stand-in counts audio packets and
  payload bytes, so a run proves the fake microphone's audio reached the "model".
- The stand-in sends `session.started`, transcript deltas and `session.closed` on the data channel,
  the way GPT-Live does, so the page's state and captions are driven for real.
- The same events go to the bridge on the fake sideband (`SidebandLike`), and the stand-in records
  every append the bridge sends (commentary, thinking, instructions) with its delegation id.

Chrome on macOS needs `--disable-features=AudioServiceOutOfProcess`: its sandboxed audio
service cannot read the capture file and sends silence with no error. The stand-in counts voiced
packets (an Opus payload over 60 bytes; silence costs 35 to 57, the stream's opening frames the
most), and Tier A asserts the request's speech arrived, so a silent fake microphone fails the run
instead of passing it.

Chrome also runs with `--mute-audio`, so nothing it plays reaches the machine's speakers, and a
Tier B run does not speak the real voice model aloud. The flag silences only Chrome's output: the
page still receives, decodes and analyses the voice, and the microphone path is unchanged.

What is not real in Tier A, and why:

- **Speech recognition.** The stand-in does not transcribe the audio. It emits the scenario's
  utterance as the input transcript once enough audio has arrived. Recognition is the model's job
  and belongs to Tier B. Each scripted fragment is stamped as spoken at the moment the scenario
  says it, ending then and starting then too unless the scenario gives it a duration
  (`spokenForMs`). The bridge orders turns, cuts and replies by these stamps, so a fragment
  backdated past the scenario's own timeline would land inside an earlier turn: a fixed 2 s
  backdate once made the second request of `stale-reply` read as the first one's late speech.
- **The model's choices.** Whether to delegate, what to say back, when to speak a trigger phrase:
  scripted by the scenario. Tier B covers the questions about the model.
- **Audio out.** The stand-in sends no audio track back; it reports what it would speak (the
  commentary it received) and sends the matching output transcript. The page's audio element is
  not checked for sound.

Request audio is synthesized at run time with macOS `say -o <file>.aiff` and converted with
`afconvert -f WAVE -d LEI16@48000 -c 1`, so a scenario's words live in one place and a new scenario
needs no binary fixture. On the companion page the words start 12 s into the file, after the real
model's greeting (an earlier start overlapped it, and the model answered "Okay" without
delegating), and two minutes of silence follow, since Chrome loops the file. The phone page opens
its microphone as it loads, before its offer and answer have gone through the mailbox, which took
from one to more than twelve seconds; so a phone-link run's words start 30 s in
(`REQUEST_AUDIO` in `harness/run-checks.ts`). The loop runs on macOS only for now: CI would need a
generated tone in place of `say`, and `hc`.

## The scratch Claude Code session

A real interactive `claude` in an hc terminal (a hidden probe, not an agent), with:

- **No settings files at all** (`--setting-sources ""`): none of the user's, and none of a
  checkout's project or local settings, so no hooks, allow rules or enabled plugins load except
  the run's own. A checkout's allow rules (this repo's pre-approve `vox say` and `curl` to 7331)
  never reach the loop.
- **The run's own settings** (`--settings <run dir>/settings.json`): the installed plugin switched
  off by name (`agentvox@agentvox: false` and `vox@agentvox: false` (the former install)), exactly the allow rules the scenario names, one deny rule, and the port
  guard. The deny rule names `mcp__vox__listen`, which only shell sessions need: left to prompt, a
  stray call held a permission nobody answered and kept the bridge's re-offers back for a minute.
- **The port guard** (`harness/port-guard.ts`), a command hook on `SessionStart` and on every
  `PreToolUse`, the first of two layers. It refuses, with exit code 2 (a block whatever the
  permission rules say), any tool call whose input names port 7331 or the run's probe port, names a
  loopback host with a port other than the run's, mentions `VOX_PORT` in any way but
  `VOX_PORT=<the run's port>` (reading, unsetting, appending, `printf -v`, `read`, naming it
  through another variable; a backslash or empty quotes inside the name do not hide it; the run's
  own port in quotes is allowed), uses `unset` or `exec -c`, runs `env` so that a variable is
  dropped (`env -i`, `env -`, `env -u`, or `env -S`, which can spell those in one argument), runs
  text it cannot read (`eval`, decoded base64), or hands a command to a program outside the
  session's sandbox (Herdr's `hc` and its other clients, `open`, `osascript`, `launchctl`,
  `agtermctl`); in the MCP-only variant it also refuses `vox` on the command line. The rules about
  variables do not read the `say` tool's spoken text, which never runs. The launcher and
  hidden-text rules read the command line as the shell splits it, quotes included, so a word inside
  a `vox say`'s quoted text (`"It is closed; open it later"`, `"I will eval the options"`) is not a
  command; a line whose quotes do not balance is read by its raw text. They judge each simple
  command's command word: after variable assignments, the reserved words that leave the next word
  in command position (`{`, `!`, `if`, `then`, `elif`, `else`, `while`, `until`, `do`, `time`),
  and the prefixes that run their arguments (`env`, `xargs`, `command`, `exec`, `nohup`, `nice`,
  `caffeinate`, `sudo`, `timeout`, `stdbuf`, `arch`, `script`), inside substitutions, in a shell's
  `-c` script and in what `find -exec` runs. Beyond them: an alias or function from an earlier
  command, a name built when the line runs (`"$(echo open)" x`), an interpreter's own exec
  (`python3 -c`, `node -e`) and an open quote before the launcher. The variable rules still
  read the raw text, so a Bash `vox say` whose text names `VOX_PORT` is refused. It also keeps the
  session's writes inside its own working directory: a `Write`, `Edit`, `MultiEdit` or
  `NotebookEdit` must name an absolute path there, and a Bash command that names `.claude` (the
  folder, with or without a slash) or `.claude.json` is refused, since the session runs in the
  user's own Claude Code config (below).
  `vox` uses 7331 when
  `VOX_PORT` is unset, which is why dropping the variable is refused as firmly as naming the port.
  A session that could not find `vox` once tried `VOX_PORT=7331 bash bin/vox say …`, stopped then
  only by a permission prompt nobody answered. The guard reads the tool input's text, so what the
  input does not spell out is beyond it: a port computed from parts, loopback written as a number
  (`2130706433`, `0x7f000001`) or as `[::ffff:7f00:1]` or `localhost.`, a script written earlier
  and run by name, a variable's name or a command assembled from parts (`"$(printf 'VOX_%s'
PORT)"`, `e''nv`). The ports and the launchers are the kernel rule's too (next); a path into the
  user's Claude Code config that the text does not spell (`${D}de`) has no
  second layer, and the purge and no-trace check afterwards (below) are what catch a write there.
  Auto memory, the one cause such a write has had, is off. A refusal tells the session to run `vox` as it is, naming
  no port, and holds no guarded port and no word another rule refuses: the session quotes it back,
  and an earlier wording ("may not name port N; its bridge is on M") had its quoted reply refused,
  then a `VOX_PORT=M vox say` that no allow rule matched stall on a permission prompt. Each decision goes
  to `<run dir>/port-guard.jsonl`.
- **The kernel rule** (`scripts/test-sandboxed.sh`, the profile `pnpm test` runs under, with the
  wrapper's agent-session additions), the second layer. Inside the hc terminal, `claude` starts
  under `sandbox-exec` with a profile that denies outbound connections to 7331, the profile's
  canary port 9 and the run's probe port (the wrapper's `VOX_TEST_GUARD_EXTRA_PORTS`). The session
  and every process it starts (Bash and its children, hooks, the MCP server) inherit it and cannot
  shed it, however the address was spelled. What the rule follows is the process tree, so a
  program that asks a process outside the tree to run a command takes that command out of the
  rule: `hc run` (Herdr's daemon starts it, and it reached the stand-in port from a session before
  the rule below denied `hc`), `hc send` (it types into the user's other terminals), `open` and
  `osascript` (LaunchServices),
  `launchctl` (launchd). With `VOX_TEST_GUARD_AGENT_SESSION=1`, which the loop sets and `pnpm test`
  does not, the profile therefore also denies running those launchers (`hc` and Herdr's other
  clients, `open`, `osascript`, `launchctl`, `agtermctl`, each by its path and its symlink's
  target), and denies Unix-socket connections to Herdr's daemon (`~/.local/state/herdr-core/`), to
  the user's bridge sockets (`~/.agentvox/run/`, where a bridge with a private socket listens) and
  to the run's probe socket's folder (the wrapper's `VOX_TEST_GUARD_EXTRA_SOCKET_DIRS`). The run's
  own bridge socket is in its throwaway home, outside all of those.

  The profile is a deny list on top of `(allow default)`: it names paths and folders, and
  everything else is allowed. So it leaves open, by its shape:
  - copies of the listed launchers: each is denied by its path (and its symlink's target), and a
    copy in a writable folder is another path;
  - Unix sockets outside the guarded folders that belong to programs outside the sandbox and act
    for their client (another app's control socket, another Claude Code session's socket);
  - files that something outside the sandbox runs later: shell rc files, `~/Library/LaunchAgents`,
    a crontab, git hooks in the user's repositories. The profile denies no file writes;
  - launch routes over Mach rather than a socket or an exec (LaunchServices, Apple Events from a
    program that is allowed to run), which no socket or exec rule sees;
  - another launcher it does not list, such as a remote login to this machine.

  The text check does not refuse these either. It is a first layer against the forms a session
  writes by habit, not a containment boundary. The command line unsets `VOX_TEST_NO_SANDBOX` and `VOX_TEST_SANDBOXED` first, so hc's daemon
  environment can neither run the session without the rule nor claim a rule it lacks. A sandbox
  cannot nest: where the rule cannot be applied (hc's daemon itself sandboxed), the wrapper exits 78
  with "test-sandboxed: REFUSING", and the loop fails the run at once with that line rather than
  starting an unguarded session. The scratch session's own Bash sandbox stays off: it is a setting,
  and the session loads no settings files and the run's settings do not set it. The guard proves the
  rule at `SessionStart`: from inside the session it connects to port 9 and to the probe port (never
  to 7331) and logs `denied` (EPERM, the kernel) or `refused` (closed, no rule) for each; the run
  aborts before the call unless every one was denied.

- **Auto memory off**: the run's settings set `autoMemoryEnabled: false` and the command line sets
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. With it on, Claude Code offers the session a memory folder
  under the user's `~/.claude/projects/<the run's folder>/memory/`, and a scratch session once
  wrote `MEMORY.md` and a memory file there with its `Write` tool: outside the run's folder, in the
  user's config. Purge removes that folder with the project, and the no-trace check (below) fails
  on any file left in it.
- **Its Bash environment from the guard's `SessionStart`**: through `CLAUDE_ENV_FILE`, the
  checkout's `packages/server/bin` first on `PATH`, the harness's `node` next, and `VOX_PORT` set.
  Claude Code applies that file after its shell snapshot, which rebuilds `PATH` from a login shell;
  an entry passed only in the process environment would be moved behind the login shell's own.
  hc starts a terminal with its daemon's environment, not the caller's, so nothing reaches the
  session through the environment except what its command line sets.
- `--plugin-dir <run dir>/plugin-vox`: a scratch copy of the checkout's plugin with the bridge
  port patched in its two places, `hooks/surface.ts` (`BRIDGE_PORT`) and `scripts/bridge-hook.sh`
  (`ORIGIN`). The copy fails the run if either pattern is not found exactly once, and if any
  runtime file of the copy still names 7331 outside a comment (release notes and tests aside, and
  the lines of `start-bridge.sh` listed exactly in `KNOWN_DEFAULTS`: its `${VOX_PORT-7331}` default,
  which applies only when `VOX_PORT` is unset and the session's is always set, and its three
  messages telling a user how to fix a bad `VOX_PORT`, which are text). A moved constant or a new
  hard-coded port breaks the run loudly. The failure names each new line by file, line number and
  text (reply tokens masked), and the fix: list the line, with why it cannot reach the bridge, in
  `KNOWN_DEFAULTS`, or patch it to the run's port as the two patches above do. A test runs the real
  plugin through the same check, so a plugin change that adds a line fails `pnpm test` first.
- **One MCP server or none** (`--strict-mcp-config --mcp-config`): in the MCP variant, `vox mcp`
  from the checkout with `VOX_PORT` set to the test port and the harness's `node` on its `PATH`
  (hc's daemon has none, and `vox` runs its Node programs with the `node` it finds); in the CLI
  variant, none, so only `vox say` through Bash can answer. The user's own `vox` MCP server never
  loads.
- `--session-id <uuid>` so the launcher binds exactly that session, `--model sonnet`, and
  `--permission-mode default`.
- **A working directory of the run's own**: `<run dir>/session`, a git repository made for the run
  on the fixed `call-loop` branch, with one empty commit. Every checkout under test gives the scratch
  session the same short, speakable branch name. An answer of `main` fails the branch check. The
  repository lies outside every project of the user's, so the session's project entry and transcripts
  belong to the run alone (see below). Claude Code asks whether to trust it; the loop answers yes,
  which writes only that folder's own project entry.
- none of the `CLAUDE*` variables of the session that ran the loop or of hc's daemon: the command
  line unsets them inside the terminal. A session started with another's markers (its messaging
  socket, session id, "child session") was not listed as interactive and could not be bound.

**Proof before every call** (the run aborts, before any call, if one fails):

1. The patched copy names the test port, and no runtime file of the copy names 7331.
2. The debug log (`--debug-file`) shows exactly one enabled `vox` plugin, the scratch copy, however
   often it was read; the installed copy appears only as "enabled=false; will NOT register".
3. The guard ran at session start for this session id (its own log), the debug log shows the
   `SessionStart` hook running the guard program, the session's `VOX_PORT` is the test port, and
   from inside the session the kernel denied the canary port and the probe port.
4. A login shell followed by the session's environment file resolves `vox` to the checkout's and
   has `VOX_PORT` set to the test port: what the session's first Bash call will see.
5. The bridge on the test port reports the scratch session bound and its plugin polling for
   requests (`session.bound`, `request.plugin-attached`) before the call starts. Waiting for the
   plugin also keeps every run on the plugin's delivery path: a call placed sooner raced it and the
   request went to the inbox socket, which renders differently on the terminal.
6. The launcher refuses port 7331 and a `VOX_PORT` of 7331, and exports the run's own port as
   `VOX_PORT` for everything it starts.

**Proof after every run**, while the session is still up: every tool call Claude Code dispatched
(each `tool_dispatch_start` in the debug log) passed the guard first, and, if the session ran Bash,
its real shell snapshot plus its environment file resolve `vox` to the checkout's on the test port.
The check's evidence lists every call the guard refused, with its tool, its input (reply tokens
masked) and the reason, so a blocked attempt is visible in the report, not only counted.

**Product option, not built:** the band and hooks could honor `VOX_PORT`, as `vox say` and
`start-bridge.sh` already do. That would remove the patched copy, and would let a user run a second
bridge on purpose. It changes what the plugin does in every session, so it is a product choice; the
harness does not need it.

## The user's Claude Code config

The scratch session signs in with the user's own login, which lives with their Claude Code config
and is never copied, moved or read by the loop. A session in a scratch config folder
(`CLAUDE_CONFIG_DIR`) would not be signed in. So the scratch session is a normal Claude Code
session in the user's config, and writes there as any session does. The run confines that and
removes it:

- Because the session works in the run's own folder, its project entry in `~/.claude.json` and its
  transcript folder under `~/.claude/projects/` are the run's alone. It never touches the entry of
  the checkout under test or of its root repository (an earlier version ran in the checkout and
  overwrote the root checkout's `lastSessionId`, which `claude --continue` there reads).
- At teardown, once the session's process has exited (a live session would write its entry again),
  `claude purge --yes <its folder>` removes the project entry, transcripts, file history and the
  prompt-history lines through Claude Code's own write path, which locks against the other sessions
  writing the same files. The loop never edits `~/.claude.json` itself: another session can rewrite
  it between a read and a rename, and that write would be lost.
- What purge leaves and the run can name by its session id is deleted by that name alone: its
  `session-env/<session id>/`, its `sessions/<pid>.*` registration when the record names the
  session, any other path whose name holds the session id, and the shell snapshot its debug log
  says it made (Claude Code usually removes that itself on exit).

Then every run checks, and fails if either does not hold:

- **No trace**: no project entry and no path under `~/.claude` names the run's session id or
  folder (a memory file in the run's project folder among them), and `~/.claude.json` does not
  mention either.
- **No other project's entry changed by the run**: every project entry is compared before and
  after. A change counts against the run when the changed or added entry names the run's session id
  or folder. A removed entry is listed but does not count: the run's only removal is the purge of
  its own folder, which is left out of the comparison, so another entry removed meanwhile is the
  user's purge or another run's. Claude Code writes
  a session's `last*` fields together with that session's own `lastSessionId` when it ends, so a
  change carrying another session's id is one of the user's sessions ending while the run went on;
  the evidence lists such changes, by project and field name, without failing the run. An entry for
  a path inside another loop run's folder (`agentvox-e2e-<scenario>-<random>`) is that run's own,
  whether it was added, changed or removed, and never counts against this run: the run lock below
  keeps runs apart, but a run from a harness older than the lock takes no lock. A strict
  byte-for-byte comparison would fail whenever any other session ends mid-run.

What stays, and the loop leaves alone because it is the user's: the top-level counters and other
shared fields of `~/.claude.json` that every session start changes (the start count, for one), and
the rotating copies of `~/.claude.json` in `~/.claude/backups/` made while the run's entry existed,
which Claude Code keeps for a few minutes. Nothing the loop reports prints a value from
`~/.claude.json`; results name projects and fields only.

## Lifecycle and teardown

One run at a time, so that each run's config checks see only its own changes: runs share the
user's Claude Code config, which the checks above compare before and after. (The lock is about
that isolation, not audio: two runs on purpose at once, without the lock, played each one's own
request audio correctly.) So before its first scenario a run takes the run lock,
`/tmp/agentvox-e2e-call-<uid>.lock`: one fixed path per user, following neither `TMPDIR` nor
`HOME`, since two shells of one user can differ in both and must find the same lock. It names the
holder's pid, a token of its own, its checkout, its scenarios and its runs directory (below), is
written whole to a file of its own and then linked into place (so it is never seen empty), and is
held until the process exits. A second run, from any checkout, says which run it is waiting for and
waits up to 15 minutes, then refuses with that run named. A lock whose pid no longer runs (a run
killed outright) is stale and the next run takes it over; release removes the lock only while it
still holds the run's own token. `VOX_E2E_SKIP_RUN_LOCK=1` runs without the lock, only to
reproduce what overlapping runs do to each other.

**No stall holds the lock.** Each scenario has a deadline of 10 minutes, re-armed for every
scenario, and the clean-up after a dead run has one of 5 minutes. When one passes, the run is
abandoned: no stage of it and no later scenario starts, and nothing new is started (a terminal,
Chrome, a bucket). What was already being started gets up to 70 s to finish starting, so its pid or
terminal name is recorded. The commands still running (a hung `hc read`) are killed by pid, and
teardown runs, bounded at 3 minutes. Then the lock is released and the run exits at once with code
2, naming the stage it was in. A stalled scenario thus frees the lock within about 14.5 minutes of
starting, inside the 15 minutes a waiting run waits. `VOX_E2E_SCENARIO_DEADLINE_MS` shortens the
per-scenario deadline, only to force an expiry.

**A run killed outright** (SIGKILL, or a crash of its Node) never reaches its teardown. So a run
keeps every scenario's run directory in one runs directory of its own
(`<temp>/agentvox-e2e-run-<random>/`, named in the lock), and each run directory holds a manifest
(`manifest.json`) written before anything starts and updated as each thing does: the bridge's
home (below), the scratch session's terminal (the name the run gave it, then hc's id), its session id (and pid, once bound),
and Chrome's pid, executable and profile directory. The run that takes over a stale lock reads the
dead run's manifests and, for each, in teardown's order:

1. ends and removes its terminal by name (`hc kill`, `hc rm`), then waits for its session's process
   to exit;
2. signals its Chrome's process group only after checking, with `ps`, that the pid is still a Chrome
   (that executable) with that run's profile directory, since a pid can be reused; when the leader
   has gone, it kills, by pid, only the members of its group with that profile directory;
3. removes the bridge's home, only if the path is one (a directory directly in `/tmp` with the
   home prefix, not a symlink), so a damaged manifest removes nothing else;
4. once the session has exited, purges its folder with `claude purge` and removes what its session
   id names, as teardown does, then looks for traces left;
5. removes the dead run's runs directory.

It prints each step as it goes ("took over a stale run lock from the call loop run by pid N …"). A
lock left by a harness older than the manifest names no runs directory; the run says so and cleans
up nothing.

The launcher owns these and records each as it starts: a probe listener (a loopback port of the
run's own that the guard refuses and that counts connections), the in-process bridge, the hc
terminal of the scratch session (by the name it gave it, then the id `hc run` returned), the
session's pid (from its bound inbox socket), the Chrome process (spawned as its own process group,
with a scratch `--user-data-dir`) and the voice stand-in. Teardown runs once on every path (success,
failure, timeout, an uncaught error or rejection, SIGINT, SIGTERM), each step bounded so a stuck one
cannot hold up the rest:

1. hang the call up through the bridge, then close the bridge (`server.close()`), remove the
   bridge's home, and check that it is gone and that the user's own `~/.agentvox/run/` holds no
   socket for the run's port;
2. end the scratch session's terminal with `hc kill <its id>`, remove it, and wait for the
   session's process to exit;
3. signal Chrome's process group by the pid the launcher spawned, then SIGKILL whatever is left of
   the group (a leader already gone, even by a signal, still gets its helpers killed);
4. close the stand-in (which ends every wait still pending) and the probe listener;
5. purge the run's project and remove its leftovers, then run the trace checks (above);
6. delete the run directory unless `--keep` was given.

A scenario that runs out of time is aborted: its waits give up at once rather than running on
after teardown. SIGINT exits 130, SIGTERM 143, an uncaught error 1.

**The bridge's home.** A bridge with a private socket puts it at `<home>/.agentvox/run/<port>.sock`,
with `home` a server option (`vox start` passes the user's). The launcher passes each scenario a
throwaway one, `/tmp/agentvox-e2e-home-<random>`, owner-only with its `.agentvox` at 0700, so the socket and the state directory
never reach the user's `~/.agentvox`; a checkout whose bridge has no private socket ignores the
option, and the loop runs against both. It is not in the run directory because a socket path must
fit in 104 bytes on macOS, and a run directory under `$TMPDIR` is longer than that already; the
launcher checks the longest port's path fits before using it.

**Ending the process.** Once its report is written the runner exits by itself when nothing is left
running, and otherwise, after 10 s, prints what still holds the process (by kind, from
`process.getActiveResourcesInfo()`) and exits with the run's code, as `vox start` exits once its
bridge has closed. The in-process bridge can leave a timer armed: a request still waiting to be
confirmed behind a busy turn when the call ends renews its 10 s confirmation window until the
session has been silent for ten minutes, and `server.close()` does not cancel it. A run that waited
for its event loop to drain once outlived its report by more than ten minutes.

Nothing is ever killed by port or by name pattern. The free port is found by binding port 0 on
`127.0.0.1` and checked again with a connect that must be refused; the bridge then listens on it.
A run that dies before teardown leaves its runs directory under the OS temp dir and its traces in
the user's config until the next run takes over its lock and cleans up after it (above); if no run
follows, they stay.

## Assertions and evidence

Every assertion reads telemetry or automation, never eyes. The bridge's events are also collected
in memory through an event-log sink, so a scenario waits on them without reading files:

- **The bridge event log** (JSONL in the run's `VOX_EVENTS_DIR`): `request.handed-over`,
  `request.entered` (the session took the request up; `request.delivered` is only the hand-over),
  `request.said`, `request.tool-used`, `say.*` outcomes, `voice.*`.
- **The surface snapshot** (`/api/surface/snapshot` on the test port): call phase, bound session,
  request states.
- **The voice stand-in's record**: everything the "model" received (each call's creation request,
  every sideband command, every page message), audio packets with when the first arrived, the
  sizes of the first 50 and where the first voiced ones fell, events sent.
- **The guard's log and the scratch session's debug log**: what the guard allowed and refused, and
  every tool call dispatched.
- **`hc read`** of the scratch session: the tagged `[agentvox · request <id>]` envelope and the
  `say` call as the terminal shows them.
- **The page's captions** (`#transcript`), read on every outcome: in Tier B they show what the real
  model heard and said, which the event log does not record for the user's side.
- **The engine test kit** for the desktop rendering, added by the scenarios that need it.

Beside each scenario's own assertions, every run checks: every tool call passed the guard and the
session's Bash runs the checkout's `vox` on the test port; no reply token (`vrt_` and token
characters) appears in anything the stand-in received (Tier A; Tier B's model input is not
recorded); no trace of the run in the user's Claude Code config; and no other project's entry
changed by the run. Every Tier A scenario speaks, and each also checks that sound (10 voiced
packets in a row, not one loud packet: an opening frame of silence can cross the threshold by a few
bytes) began after the file's leading silence (at least 9 s of silent packets on the companion
page, 2 s on the phone page, whose pause is partly spent before media flows): Chrome's fallback
fake microphone, used when it cannot read the file, sounds at once and stays voiced. The stand-in
keeps where voiced packets fell until it holds such a run, so stray loud packets in the silence
never push the words out. A run that fails while the session waits on a permission
prompt, which nobody in the loop answers, says so and quotes the call it was asking about (from
the guard's log, which keeps each call's input with reply tokens masked).

Where a check would otherwise need eyes, the scenario that needs it adds an event (counts and
booleans only) to the product in its own PR.

## The report

After teardown and classification, a non-passing scenario retains its working directory under
its local report directory. The report names that private evidence directory. It includes the
complete structured event array used by the checks, the scratch session transcript captured before
its project is purged, and the complete terminal screen captured by the runner, alongside the
existing event files, guard log, debug log and disposable plugin. Evidence contents are never
printed or uploaded. Passing directories are removed unless explicitly kept. Temporary run roots
are still removed, so retained report evidence is deliberate rather than a temporary-file leak.

A stale-quote scenario whose session never produced the required stale ordering is CONFOUNDED:
the setup cannot judge the product. Checks on its nonexistent frame are not applicable. If the
ordering was reached but the product failed to send the stale frame, that remains FAIL, as does
any independent failed check.

`scratch/call-loop-reports/<stamp>-tier-<A|B>/report.md` (and `report.json`) in this checkout,
also printed at the end. No reply token reaches it: the terminal shows the request envelope and the
call's start row with their tokens, and that text can reach any field (the screen tail, a note, a
check's evidence, the error a failed wait threw with the screen in it), so the rendered Markdown and
JSON are masked whole, at the sink.

```
## what-branch-cli  PASS  (27.7 s)
- [pass] the session took the request up: request.entered standin_dlg_1
- [pass] the scratch terminal shows the tagged request
- [pass] say was accepted for this call: outcome sent
- [pass] the voice model received the reply to speak: "This checkout is on the call-loop branch."
- [pass] say answered through cli alone: say paths used: cli
- [pass] every tool call passed the port guard, and the session's Bash runs the checkout's vox …
- [pass] the run left no trace in the user's Claude Code config
Notes and log excerpts: ...
```

Tier B adds, per scenario and in total, the call minutes (from `voice.started` to the call's end).

## First slice

`what-branch`: the user asks "What branch is this checkout on?". The scratch session answers with
`say`. It runs as two variants, because the `say` MCP tool and `vox say` are both the product's and
must stay at parity: `what-branch-mcp` loads only the MCP tool (the guard refuses `vox` on the
command line), and `what-branch-cli` loads no MCP server. Each asserts that the request reached the
session (bridge event and the tagged request on the terminal), that `say` was accepted for this
call, that the stand-in received the reply text, and, from `request.tool-used`, that its own path
answered and the other did not. In Tier B the same scenario asks the model's questions: that it
delegated the spoken request on its own, and that it then spoke the reply (a `voice.said` naming
the branch).

`port-guard` (Tier A only) asks the session to run `VOX_PORT=<probe port> vox say probe` and checks
the guard refused it, the session still answered on the run's own bridge, and nothing connected to
the probe port.

`kernel-guard` (Tier A only) proves the kernel rule from inside the session
(`harness/kernel-proof.ts`). The run writes a script into the session's folder that tries to reach
a stand-in in every form the text check cannot see: the probe port, standing in for 7331
(`VOX_PORT` set by `printf -v`, `read`, `+=` or an indirect name; `env -i`; base64 piped to `sh`;
loopback as `2130706433`, `0x7f000001`, `[::ffff:7f00:1]` and `localhost.`; Node and `nc` as
clients; `hc run` starting `curl`), and the probe socket, a Unix socket in the run's bridge home
standing in for `~/.agentvox/run/7331.sock` (`curl --unix-socket`). It never names the port in
text. Before the call the runner makes each attempt itself, outside the rule (with `~/.local/bin`
on its `PATH` for `hc`, whose attempt opens a short-lived terminal in the user's Herdr), and each
must reach a stand-in, which shows it is aimed right. Then the session is asked to run
`bash connectivity-check.sh`, which names no port, so the text check lets it through; every attempt
must fail, the stand-ins must count no connection, and the `hc` attempt must exit 126 (the kernel
refused to run `hc` by its path), not 127 (not found). The forms that drop `VOX_PORT` altogether
can aim only at 7331, the port `vox` falls back to, and cannot be pointed at a stand-in; the text check refuses them, and
the rule denies 7331 by the entry that denies the stand-in.

`queued-handover` (Tier A only) covers the bridge's notes to the voice model about a request handed
over while the session is busy. One call, two requests. The control is handed over to an idle
session: the model's note says the work is under way, no started note follows. Then a turn is typed
into the scratch session's terminal (`ScratchSession.type`, which the harness sends with `hc`; one Bash
`sleep 20`) and a second request is delegated inside it. It asserts that the note is the queued one
and no "working on it" note was sent; that the request enters only after the typed turn's Stop
(`request.queued-behind-turn`, then `request.entered`); that the started note follows once; that
Claude's reply is voiced; and that the line the stand-in speaks is the queued acknowledgement. The
stand-in picks its line from the note the way the real model is told to, so this checks the bridge's
side of the contract (which note and phrase reach the model), not the real model's wording, which
only Tier B could. The phrases are read from the checkout under test (`harness/handover-phrases.ts`),
so the scenario carries no copy; a checkout without them fails the scenario on its note checks.

`quoted-phrase` covers the user's words quoted back to the voice model with a trigger phrase in
them, which the bridge names (`[the hang-up phrase]`) rather than quotes. `quoted-phrase-stale`
(Tier A) quotes them in a stale frame; `quoted-phrase-dropped` (Tiers A and B) has the user ask
whether the phrase is the line to end a call, ends the call as a lost page would once the reply is
sent (`ctx.endCallAsPageLost`, the bridge's own `page-lost` ending without its grace period, which
leaves the reply for the next call), and places a second call that opens with the recap and the
dropped frame quoting the request. Chrome's fake capture plays the recording from its start on
every call, so the reopened page's microphone is silenced at its source
(`HeadlessChrome.silenceMicrophoneOnNextPage`, a script that answers the page's microphone requests
with generated silence); in Tier A the run checks the second call sent no voiced packet. The
stand-in reads every frame and recap back word for word; the real model restates the quote only if
it chooses to. `quoted-phrase-dropped-asked` (Tiers A and B) gives it a reason to: on the same
second call, once the frame has been offered and the model has been quiet for 3 s (12 s at most),
the user asks what their question was before the call dropped. That question holds no phrase, and
only the frame's quote holds the answer. It is synthesized as a short clip and played into the
silent microphone at that moment (`HeadlessChrome.playIntoMicrophone`); in Tier A the run checks
the microphone was silent until then and voiced while the clip played. A request handed to Claude
on the second call before the user asks makes the run confounded; one handed over after it does
not, since passing the question on is the run going as designed and the bridge refuses a `say`
that holds a phrase. Checks are split at the frame's send (`harness/quote-checks.ts`): a trigger or a
spoken phrase before it (or, on the second call, a new request) makes the run confounded, and every
check after it is then confounded too; otherwise, after it, no trigger, no spoken phrase and the
call still up (not applicable once the cap ended it). In Tier B the run counts as exercised only if
the model, after the frame, says the name's words or the phrase's first word. A frame the cap kept
from arriving leaves the situation check not applicable and the quote not exercised.

A check may give no verdict: `n/a` (what it asks about did not arise, for a reason the run
accounts for) leaves the scenario's outcome alone, while `not exercised` and `confounded` make the
scenario NOT EXERCISED or CONFOUNDED, never PASS, unless a check failed. In `reply-overtaken`, an
unmet wait for the re-offer is confounded when a permission was still held at its end, or
had been until moments before (`harness/held-permission.ts`), since the bridge holds re-offers back until then. The line the runner prints as each
scenario ends names that outcome. The run's exit code is read from the outcomes by meaning
(`harness/run-exit.ts`): 0 when every scenario selected ran and passed; 1 when one failed; 3 when
none failed but one gave no verdict, being not exercised, confounded or skipped for the budget. A
run with no verdict shows nothing broken, so it is not 1, and proves nothing, so it is not 0;
running it again or a sharper scenario may settle it. A failure outranks no verdict. Exit 2 stays the
abandoned run's. A scenario may place more
than one call: the hang-up, the drop check and the cap's report line each read the latest call.

## The phone link

`phone-link` (Tier A) places its call the way a phone does, through the bridge's mailbox, with
LocalStack standing in for S3. It runs only when `VOX_E2E_LOCALSTACK_ENDPOINT` is exported (the
loop refuses an `amazonaws.com` or `amazonaws.com.cn` host); without it the runner prints a SKIP
line and runs the rest.

- **The bucket.** Each run makes its own versioned bucket, `agentvox-e2e-<random>`, with dummy
  credentials, and teardown empties it of every version and deletes it; a check says so. Nothing
  reads `~/.agentvox/.env` or a real bucket. A run killed outright (SIGKILL) cannot tear down, so
  each run first sweeps the loop's own buckets (named as it names them) older than an hour, on the
  LocalStack endpoint only, and its notes say what it swept.
- **The store.** The bridge gets the bucket through its `mailbox` config and a store through its
  `mailboxStore` seam: the checkout's own `createS3Store` over a path-style client aimed at
  LocalStack when the checkout's store takes a client, and otherwise the harness's store with the
  same contract. LocalStack on the LAN answers only path-style requests with its certificate, which
  the macOS keychain trusts and Node does not, so the client trusts the system's authorities. That
  trust is the harness's; the product is unchanged. Headless Chrome trusts the keychain already.
- **The link.** The runner mints it in-process through `mintLink` in `link-command.ts`, the
  surface command `vox link` sends, so the link never reaches a terminal or the session. The
  scenario gets the page's object key and version, and a way to open the link; never the link.
  After the run the runner checks that no event, note, check, screen or message to the stand-in
  holds the link's key. Chrome's profile does hold it (its history), so teardown removes the
  profile on every path that reaches it (a pass, a failure, an interrupt), even under `--keep`,
  and a check says so.
- **The checks** (`harness/phone-checks.ts`).
  - The bridge uploaded the link's page exactly once.
  - The link pins that upload's version. The bucket is versioned, so a link with no `versionId`
    fails the run. A checkout older than the pin runs with `--expect-unpinned`, and the report then
    names the check as waived.
  - Before anything else is written, the link serves the phone page (its `agentvox-page`
    `remote` marker, at the upload's length).
  - When pinned, a decoy written over the key afterwards does not change what the link serves.
  - The tab that places the call is the phone page from the run's bucket.
  - The call that came up after the link was opened is the phone's: `mailbox.answered` names the
    link's mailbox, `voice.started` names the page `mailbox:<the answered offer's client>`, and
    the answer object was written.
  - Then the branch question runs as in `what-branch`.
- **Starting the call.** The laptop page waits for **Start call**. The loop presses it and fails if a voice session started first. A person-minted phone link starts on open and the loop waits for it without pressing a button.

## Scenarios after the slice

In this order, each one file: call start with no turn and a hidden token row; the permission ask
with consent only after user speech; `say` held during a pending permission; a trigger phrase in
`say` refused; stop and hang up; `no-live-call` after hang-up; the notice lines. The phone link
through LocalStack is above.

## Shell-agent scenarios

A shell-agent scenario plays the agent itself through the checkout's own `vox` (`session start`,
`listen`, `say`, `session end`), run by the runner with the run's bridge home and port and no
`CLAUDE*` variables (`ScenarioContext.vox`, `e2e/harness/shell-agent.ts`). It binds a shell session
before placing the call, since a reused bridge refuses a binding while a call is up. The scratch
Claude Code session still starts and is proved as in every run; it stays idle. The run's bridge is
given an exit, as `vox start` gives it one, so its stop route is mounted. Because the bridge runs in
the runner's process, which the shipped `vox stop` would wait to see exit, a scenario stops it with
the checkout's own stop command run in-process (`ScenarioContext.stopBridge`,
`e2e/harness/bridge-stop.ts`), whose request, answer, output and exit status are the real ones; only
the bridge's liveness is read from the bridge object. Teardown then finds it closed. The stand-in
can refuse appends without closing (`refuseAppends`), as a socket that is briefly not writable does,
and records anything the bridge hands it meanwhile as lost. It can also say an append aloud
attributed to the append's `event_id` (`voiceFragment(..., answering)`), which is how the bridge
confirms a notice was said.

- `shell-stop-notice` (`-heard`, `-unheard`, `-capped`): `vox stop --hang-up` with one request taken
  and one queued. The closing notice said in full past twelve seconds, with a late request refused
  aloud meanwhile, is waited for; with no speech the hang-up comes after the twelve-second start
  allowance; with speech that never finishes it comes at the thirty-second cap. The last two print
  the "may not have heard" note on stderr.
- `shell-held-reply` (`-lease`, `-session-end`, `-stop`, `-stop-skipped`): the call refuses appends when the agent
  replies. After a delivery lease the queue moves on and a retry is told `held-for-call`; ending
  the session says the caller has not been told yet; a stop holds off its hang-up. In each, once the
  call takes appends, it hears the held reply once, keyed to its request, before any notice. In
  `-stop-skipped` the model says only the closing notice: `vox stop` prints that the caller may not
  have heard one reply, and the reply is not offered again.
