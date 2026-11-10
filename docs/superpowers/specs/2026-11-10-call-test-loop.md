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
  CI. Each scenario is capped at 90 s of call, and a run should stay near $1; the report prints the
  call minutes used, and a cost when `VOX_E2E_USD_PER_MINUTE` gives the rate (the loop does not
  guess OpenAI's price). It reads the key and project id from `~/.agentvox/.env` through the
  bridge's own settings loader and never prints them.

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

`pnpm e2e:call [scenario...] [--tier A|B] [--checkout <repo root>] [--session-cwd <dir>] [--keep]`. `--checkout` runs
another checkout's bridge, page, plugin and `vox mcp` from this branch's harness, so a PR's
branch can be looped without stacking the loop on it; that checkout must be built. The harness's
safety rails (the plugin patch, the isolation check, the port refusal) have unit tests in
`test/e2e/`, which run in `pnpm test`.

A scenario is one default-exported object: the request it speaks, what the stand-in does at each
step, the tools the scratch session may use without asking, and the assertions over the run's
evidence. Adding a scenario is adding one file.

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
packets (an Opus payload over 60 bytes; silence is about 35), and Tier A asserts the request's
speech arrived, so a silent fake microphone fails the run instead of passing it.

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

A real interactive `claude` in an hc terminal (a hidden probe, not an agent), in this checkout, with:

- `--setting-sources project,local`: no user settings, so none of the user's hooks, permissions or
  enabled plugins load;
- `--settings '{"enabledPlugins":{"vox@agentvox":false}}'` as well, so the installed plugin stays
  off even if a later engine reads plugins from elsewhere;
- `--plugin-dir <run dir>/plugin-vox`: a scratch copy of this worktree's plugin with the bridge port
  patched in its two places, `hooks/surface.ts` (`BRIDGE_PORT`) and `scripts/bridge-hook.sh`
  (`ORIGIN`). The copy fails the run if either pattern is not found exactly once, so a moved
  constant breaks the run loudly instead of silently talking to 7331;
- `--strict-mcp-config --mcp-config` with one server, `vox mcp` from this checkout with `VOX_PORT`
  set to the test port, so the user's own `vox` MCP server (which reaches 7331) is not loaded;
- `--session-id <uuid>` so the launcher binds exactly that session, `--model sonnet`,
  `--permission-mode default`, and `--allowedTools` from the scenario so its work does not stop at a
  permission prompt;
- a working directory Claude Code already trusts (`--session-cwd`, the checkout by default). The
  loop never answers the folder-trust dialog, since accepting it writes to the user's own Claude
  config; a fresh clone of a PR's head therefore runs with the session in a trusted checkout of
  the same branch;
- none of the `CLAUDE*` variables of the session that ran the loop. A session started from inside
  another inherits its messaging socket, session id and "child session" marker; with them the
  scratch session was not listed as an interactive session and could not be bound.

**Proof before every run** (the run aborts, before any call, if one fails):

1. The patched copy contains the test port and no `7331` in the two patched files.
2. The scratch session's debug log (`--debug-file`) shows exactly one enabled `vox` plugin, the
   scratch copy; the installed copy appears only as "enabled=false; will NOT register".
3. The bridge on the test port reports the scratch session bound and its plugin polling for
   requests (`session.bound`, `request.plugin-attached`) before the call starts. Waiting for the
   plugin also keeps every run on the plugin's delivery path: a call placed sooner raced it and the
   request went to the inbox socket, which renders differently on the terminal.
4. The live bridge is never addressed: the launcher refuses port 7331 and a `VOX_PORT` of 7331, and
   exports the run's own port as `VOX_PORT` for everything it starts.

**Product option, not built:** the band and hooks could honor `VOX_PORT`, as `vox say` and
`start-bridge.sh` already do. That would remove the patched copy, and would let a user run a second
bridge on purpose. It changes what the plugin does in every session, so it is a product choice; the
harness does not need it.

## Lifecycle and teardown

The launcher owns three things and records each as it starts: the Chrome process (spawned as its
own process group, with a scratch `--user-data-dir`), the hc terminal of the scratch session (by
the terminal id `hc run` returned), and the in-process bridge. Teardown runs on success, failure,
timeout, uncaught error and SIGINT, in reverse order:

1. close the page's call (hang up through the bridge), then close the bridge (`server.close()`);
2. end the scratch session's terminal with `hc kill <its id>` and remove it;
3. signal Chrome's process group by the pid the launcher spawned, then wait for it to exit;
4. delete the run directory unless `--keep` was given.

Teardown sits after a catch that takes every failure, so it runs on every path; SIGINT and SIGTERM
run the pending teardowns before exiting.

Nothing is ever killed by port or by name pattern. The free port is found by binding port 0 on
`127.0.0.1` and checked again with a connect that must be refused; the bridge then listens on it.
A run that dies before teardown leaves only its run directory under the OS temp dir, named
`agentvox-e2e-<run id>`.

## Assertions and evidence

Every assertion reads telemetry or automation, never eyes. The bridge's events are also collected
in memory through an event-log sink, so a scenario waits on them without reading files:

- **The bridge event log** (JSONL in the run's `VOX_EVENTS_DIR`): `request.handed-over`,
  `request.delivered`, `request.said`, `say.*` outcomes, `voice.*`.
- **The surface snapshot** (`/api/surface/snapshot` on the test port): call phase, bound session,
  request states.
- **The voice stand-in's record**: appends received (kind, delegation id, text), audio packets
  received, events sent.
- **`hc read`** of the scratch session: the tagged `[agentvox · request <id>]` envelope and the
  `say` tool call as the terminal shows them.
- **The page's captions** (`#transcript`), read on every outcome: in Tier B they show what the real
  model heard and said, which the event log does not record for the user's side.
- **The engine test kit** for the desktop rendering, added by the scenarios that need it.

Where a check would otherwise need eyes, the scenario that needs it adds an event (counts and
booleans only) to the product in its own PR.

## The report

`scratch/call-loop-reports/<stamp>-tier-<A|B>/report.md` (and `report.json`) in this checkout,
also printed at the end:

```
## what-branch  PASS  (41.2 s)
- [pass] the request reached the session: request.handed-over r_1, request.delivered r_1
- [pass] the scratch terminal shows the tagged request
- [pass] say was accepted for this call: request.said r_1
- [pass] the stand-in received the reply to speak: commentary "This checkout is on call-loop."
Log excerpts: ...
```

Tier B adds, per scenario and in total, the call minutes (from `voice.started` to the call's end).

## First slice

`what-branch`: the user asks "What branch is this checkout on?". The scratch session answers with
`say`. It asserts that the request reached the session (bridge event and the tagged request on the
terminal), that `say` was accepted for this call, and that the stand-in received the reply text.
In Tier B the same scenario asks the model's questions: that it delegated the spoken request on
its own, and that it then spoke the reply (a `voice.said` naming the branch).

## Scenarios after the slice

In this order, each one file: call start with no turn and a hidden token row; the permission ask
with consent only after user speech; `say` held during a pending permission; a trigger phrase in
`say` refused; stop and hang up; `no-live-call` after hang-up; the notice lines; a phone link
through LocalStack (that one patches the mailbox store with a path-style S3 client, as the reviews
did, and runs only when an endpoint is exported).
