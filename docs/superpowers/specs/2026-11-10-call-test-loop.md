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
  started, and more takes `--budget-minutes <n>`. The report prints the call minutes used, and a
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

`pnpm e2e:call [scenario...] [--tier A|B] [--budget-minutes <n>] [--checkout <repo root>] [--keep]`.
`--checkout` runs another checkout's bridge, page, plugin and `vox` from this branch's harness, so
a PR's branch can be looped without stacking the loop on it; that checkout must be built. The
harness's safety rails (the port guard, the plugin patch, the isolation checks, the trace checks,
the port refusal) have unit and integration tests in `test/e2e/`, which run in `pnpm test`.

A scenario is one default-exported object, or an array of variants: the request it speaks, the
`say` path it checks, what the stand-in does at each step, the tools the scratch session may use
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

What is not real in Tier A, and why:

- **Speech recognition.** The stand-in does not transcribe the audio. It emits the scenario's
  utterance as the input transcript once enough audio has arrived. Recognition is the model's job
  and belongs to Tier B.
- **The model's choices.** Whether to delegate, what to say back, when to speak a trigger phrase:
  scripted by the scenario. Tier B covers the questions about the model.
- **Audio out.** The stand-in sends no audio track back; it reports what it would speak (the
  commentary it received) and sends the matching output transcript. The page's audio element is
  not checked for sound.

Request audio is synthesized at run time with macOS `say -o <file>.aiff` and converted with
`afconvert -f WAVE -d LEI16@48000 -c 1`, so a scenario's words live in one place and a new scenario
needs no binary fixture. The words start 12 s into the file, after the real model's greeting (an
earlier start overlapped it, and the model answered "Okay" without delegating), and two minutes of
silence follow, since Chrome loops the file. The loop runs on macOS only for now: CI would need a
generated tone in place of `say`, and `hc`.

## The scratch Claude Code session

A real interactive `claude` in an hc terminal (a hidden probe, not an agent), with:

- **No settings files at all** (`--setting-sources ""`): none of the user's, and none of a
  checkout's project or local settings, so no hooks, allow rules or enabled plugins load except
  the run's own. A checkout's allow rules (this repo's pre-approve `vox say` and `curl` to 7331)
  never reach the loop.
- **The run's own settings** (`--settings <run dir>/settings.json`): the installed plugin switched
  off by name (`vox@agentvox: false`), exactly the allow rules the scenario names, and the port
  guard.
- **The port guard** (`harness/port-guard.ts`), a command hook on `SessionStart` and on every
  `PreToolUse`. It refuses, with exit code 2 (a block whatever the permission rules say), any tool
  call whose input names port 7331 or the run's probe port, names a loopback host with a port other
  than the run's, or sets `VOX_PORT` to anything but the run's port; in the MCP-only variant it
  also refuses `vox` on the command line. This is what keeps the session off the live bridge: a
  session that could not find `vox` once tried `VOX_PORT=7331 bash bin/vox say …`, stopped then
  only by a permission prompt nobody answered. The guard reads the tool input's text, so a port
  computed in the shell from parts that never name it is beyond it; every form that names the port,
  a loopback port or `VOX_PORT` is refused. Each decision goes to `<run dir>/port-guard.jsonl`.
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
  `start-bridge.sh`'s two `VOX_PORT` defaults, listed by line, since the session's `VOX_PORT` is
  set). A moved constant or a new hard-coded port breaks the run loudly.
- **One MCP server or none** (`--strict-mcp-config --mcp-config`): in the MCP variant, `vox mcp`
  from the checkout with `VOX_PORT` set to the test port and the harness's `node` on its `PATH`
  (hc's daemon has none, and `vox` runs its Node programs with the `node` it finds); in the CLI
  variant, none, so only `vox say` through Bash can answer. The user's own `vox` MCP server never
  loads.
- `--session-id <uuid>` so the launcher binds exactly that session, `--model sonnet`, and
  `--permission-mode default`.
- **A working directory of the run's own**: `<run dir>/session`, a git repository made for the run
  on the checkout's branch, with one empty commit. It lies outside every project of the user's, so
  the session's project entry and transcripts belong to the run alone (see below). Claude Code asks
  whether to trust it; the loop answers yes, which writes only that folder's own project entry.
- none of the `CLAUDE*` variables of the session that ran the loop or of hc's daemon: the command
  line unsets them inside the terminal. A session started with another's markers (its messaging
  socket, session id, "child session") was not listed as interactive and could not be bound.

**Proof before every call** (the run aborts, before any call, if one fails):

1. The patched copy names the test port, and no runtime file of the copy names 7331.
2. The debug log (`--debug-file`) shows exactly one enabled `vox` plugin, the scratch copy, however
   often it was read; the installed copy appears only as "enabled=false; will NOT register".
3. The guard ran at session start for this session id (its own log), the debug log shows the
   `SessionStart` hook running the guard program, and the session's `VOX_PORT` is the test port.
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
  folder, and `~/.claude.json` does not mention either.
- **No other project's entry changed by the run**: every project entry is compared before and
  after. A change counts against the run when the changed or added entry names the run's session id
  or folder, or when an entry was removed (only the run's purge removes entries). Claude Code writes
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
request audio correctly.) So before its first scenario a run
takes the run lock, a file created exclusively in the user's temporary directory
(`agentvox-e2e-call.lock`) naming the holder's pid, a token of its own, its checkout and its
scenarios, and holds it until the process exits. A second run, from any checkout, says which run it
is waiting for and waits up to 15 minutes, then refuses with that run named. A lock whose pid no
longer runs (a run killed outright) is stale and the next run takes it over; release removes the
lock only while it still holds the run's own token. `VOX_E2E_SKIP_RUN_LOCK=1` runs without the
lock, only to reproduce what overlapping runs do to each other.

The launcher owns these and records each as it starts: a probe listener (a loopback port of the
run's own that the guard refuses and that counts connections), the in-process bridge, the hc
terminal of the scratch session (by the name it gave it, then the id `hc run` returned), the
session's pid (from its bound inbox socket), the Chrome process (spawned as its own process group,
with a scratch `--user-data-dir`) and the voice stand-in. Teardown runs once on every path (success,
failure, timeout, an uncaught error or rejection, SIGINT, SIGTERM), each step bounded so a stuck one
cannot hold up the rest:

1. hang the call up through the bridge, then close the bridge (`server.close()`);
2. end the scratch session's terminal with `hc kill <its id>`, remove it, and wait for the
   session's process to exit;
3. signal Chrome's process group by the pid the launcher spawned, then SIGKILL whatever is left of
   the group (a leader already gone, even by a signal, still gets its helpers killed);
4. close the stand-in (which ends every wait still pending) and the probe listener;
5. purge the run's project and remove its leftovers, then run the trace checks (above);
6. delete the run directory unless `--keep` was given.

A scenario that runs out of time is aborted: its waits give up at once rather than running on
after teardown. SIGINT exits 130, SIGTERM 143, an uncaught error 1.

Nothing is ever killed by port or by name pattern. The free port is found by binding port 0 on
`127.0.0.1` and checked again with a connect that must be refused; the bridge then listens on it.
A run that dies before teardown leaves its run directory under the OS temp dir, named
`agentvox-e2e-<scenario>-<random>`, and its traces in the user's config until a purge of its folder.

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
changed by the run. A scenario that speaks also checks that sound (10 voiced packets in a row,
not one loud packet: an opening frame of silence can cross the threshold by a few bytes) began
after the file's leading silence: Chrome's fallback fake microphone, used when it cannot read the
file, sounds at once and stays voiced. A run that fails while the session waits on a permission
prompt, which nobody in the loop answers, says so and quotes the call it was asking about (from
the guard's log, which keeps each call's input with reply tokens masked).

Where a check would otherwise need eyes, the scenario that needs it adds an event (counts and
booleans only) to the product in its own PR.

## The report

`scratch/call-loop-reports/<stamp>-tier-<A|B>/report.md` (and `report.json`) in this checkout,
also printed at the end:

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

## Scenarios after the slice

In this order, each one file: call start with no turn and a hidden token row; the permission ask
with consent only after user speech; `say` held during a pending permission; a trigger phrase in
`say` refused; stop and hang up; `no-live-call` after hang-up; the notice lines; a phone link
through LocalStack (that one patches the mailbox store with a path-style S3 client, as the reviews
did, and runs only when an endpoint is exported).
