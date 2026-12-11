# Reply token: only the main agent of the bound session speaks

**Status:** design for the build. The semantics below are the maintainer's decision, and the rule
they enforce is that only the bound session's main agent speaks. The handoff mechanism is chosen here, with its evidence. Three points under
[Escalate](#escalate) still need the maintainer's answer, and the build waits for them.

## What this is for

The rule: only the bound session's main agent may speak to the user. It is enforced by possession
of a token that the bridge gives only to the main agent's context, on both surfaces the same way
(the MCP `say` tool and `vox say`), so MCP/CLI parity holds with no exception. The semantics below
set the token's lifetime and how Claude gets it.

What it guards against: stray speech (a subagent reporting aloud) and injected speech (text that
reaches `say` without having come through the main agent's context). What it does not guard
against: hostile code already running as the user. It proves possession, not identity (see
[What the PR states](#what-the-pr-must-state)). Since the planned signed taps remove speech's authority to approve
anything, a token that leaks lets someone put words in the call. It does not let them grant
permissions.

## Semantics (as decided)

- **One token per call.** The bridge mints it when the call starts: when the voice session is
  created and the call becomes the bridge's live call, the point where `server.ts` sets `#live`. It
  retires it at hang-up, when the call ends from either side, when the call is replaced by
  another (a second page, or the phone taking over from the laptop), and when the bridge is bound
  to another session. A rejoin after a drop is a new call with a new token.
- **Binding the same session again keeps the token.** A repeated bind or a resume in a new
  process, during a call, leaves the token as it was: that conversation already holds it, and a
  fresh one would refuse its next reply while the plugin had nothing to notice.
- **Any number of says may use it while the call is live.** No per-request consumption.
- **A say with no token, a wrong token or a retired token is refused** with one outcome,
  `reply-token-refused`, on both surfaces, from one schema. It is never spoken and never relayed to the
  voice model.
- **Silent handoff at call start.** Claude holds the token from the moment the call is up, with
  nothing spoken and nothing the user has to do ([Handoff](#the-handoff-at-call-start)).
- **Every request envelope carries the same token**, so a session that lost it (compaction,
  `/clear`) gets it back with the next spoken request ([Envelope](#envelope-format)).
- **The start of a call does not change for the user (MUST).** The voice model greets on its own
  as soon as the call connects, and never waits for Claude, the token or a first request. Claude
  does not greet. There is no chime: the voice model's greeting is the start-of-call signal. See [The greeting](#the-greeting-stays-the-voice-models-and-a-test-guards-it).
- **Never exposed:** the token never appears in surface state, the event log (redacted at the
  sink), the spoken-reply notices or the page; it is separate from the request id; it is never read aloud.

### Order of the checks on a say

1. Session filter, as today: a call naming another session is `not-bound-session`.
2. No live call: `no-live-call`, as today. With no call there is nothing to speak into, and that
   is what Claude needs to know. It also means a retired token after a hang-up is reported as
   `no-live-call`, not `reply-token-refused`.
3. Token: missing, malformed, unknown or retired while a call is live gives `reply-token-refused`.
   Compared in constant time (`crypto.timingSafeEqual` over equal-length buffers).
4. Then the existing handoff to the voice model (`sent`), or a hold while a permission is pending
   (a held say has already passed this check).

The token is checked, never consumed, so a held say and the says after it all play in order once
the permission resolves.

## The handoff at call start

Four mechanisms were tried against the Claude Code 2.1.322 engine, using its API declarations
(`claude-code.d.ts`, the file the `plugin-authoring` skill writes for this build) and its reference
(`plugin-authoring/reference.md`). Where the offline engine test kit could exercise a claim, it
did. The probe plugin is described in [Evidence](#evidence-the-offline-probe).

| Criterion                        | System-prompt section (`prompt.compose`) | Message that starts a turn (`$.prompt.submit` or inbox) | Hidden row the mod appends (`$.session.append`) |
| -------------------------------- | ---------------------------------------- | ------------------------------------------------------- | ----------------------------------------------- |
| Reaches a running session        | **No** (see 1)                           | Yes                                                     | Yes                                             |
| No visible turn at call start    | Yes                                      | **No** (see 2)                                          | Yes (see 3)                                     |
| Token not drawn in the chat      | Yes                                      | Row drawn; can be masked                                | Not drawn as typed; can be masked in ctrl+o     |
| Token not in the transcript file | Probably (unverified)                    | **No**                                                  | **No**                                          |
| Survives compaction              | Yes, after it                            | Lost; next envelope restores                            | Mod re-appends (proven offline); envelope too   |
| Subagents do not receive it      | Forks and teammates may (see 1)          | Forks inherit it                                        | Main only (proven); forks inherit it            |
| Extra model cost per call        | Full re-cache if forced (see 1)          | One model turn                                          | None                                            |

**Chosen: the hidden row the mod appends.** It is the quiet call-start message the decision called for,
delivered as a conversation row the model reads, with no prompt and no turn. It is the only
mechanism that reaches a session already running (every call starts in one) with no visible turn
and no model cost. Its remaining costs are under [Escalate](#escalate).

### 1. A system-prompt section does not reach a running session

- `reference.md`, "What a thread has sent is fixed": "A `prompt.compose` answer that changes is not
  sent while the thread's recorded prompt stands." A lasting change to a section "waits for a new
  thread, or for a compaction".
- Call is pressed in a session that is already running, so a section that appears at call start
  would reach Claude only after the next compaction, `/clear` or new session. That is too late for
  every call.
- The only way to force it is `breakPromptCache: true`, which the types offer on `prompt.section`
  (an engine section's text) and `tool.describe` answers, not on a section a plugin adds through
  `prompt.compose` (`PromptSectionResult.breakPromptCache`: "rewriting the cache from the system
  prompt on and dropping the model's earlier thinking"). The reference adds that the forced change
  shows "a dim line [that] names the mod". Every call start would then show a visible line,
  re-cache the whole conversation at full input price, and lose Claude's earlier thinking.
- Subagents: a custom agent's prompt "replaces the session's" (`AgentSpec.prompt`), so plain
  subagents would not see it. A fork "inherits the parent's context" (`AgentSpawnInput.fork`), and
  the `teammate` trait is "an in-process teammate's render of its lead's prompt", so both could see
  it. Unverified for forks.
- The transcript file stores conversation rows, and the system prompt is not a row. But "a resumed
  thread keeps its recorded sections", so the sections are recorded somewhere. Where that is was
  not verified.
- **Disproven** for the handoff.

### 2. A message that starts a turn has a visible cost

- `$.prompt.submit`: "Submits a prompt … a turn of its own, once the session is idle". The bridge's
  inbox post is a message into the session too. While idle, it starts a model turn, and Claude's
  reply (even "OK") is a visible answer in the chat. While busy, it is queued into the running
  turn.
- Cost: one model request per call over the whole conversation (mostly cache reads) and a visible
  row and answer at every call start.
- **Disproven** against "no visible turn at call start".

### 3. A hidden row the mod appends: no turn, main conversation only

- `$.session.append({ message: { type: "user", content } })` is "a user-role row the person does
  not see as typed (the model reads it)" (`SessionAppendArgs`), "stored `isMeta`" with origin the
  plugin and door `note` (`reference.md`, "The rows a conversation keeps"). "The row is in the list
  at once and in a running turn's requests from the loop's next top". It is not a prompt, so it
  raises no `prompt.submit` and starts no turn. While idle, Claude reads it in the next turn,
  which is the first moment it could call `say`.
- **Main conversation only:** with no `agentId` the row joins the main conversation; with one, "a
  running subagent's". The probe shows the row stored with no `agentId`.
- **Compaction:** the mod hooks `session.compact`, and after a main-conversation compaction (no
  `e.agentId`, not skipped) it appends the row again. The probe shows one row re-appended after a
  main compaction and none after a subagent's. The envelope restores the token too, at the next
  spoken request.
- **`/clear`:** context is wiped and the session id changes under the running band. The mod reads
  the id on every claim (`register.tsx`, "The id is read on every claim"). When the id changes
  while a call is live, it appends the row again. The next envelope is the backstop.
- **Resume** (`claude --resume`, same session id): the transcript is loaded back with the row in
  it ("loads are not appends"), and the token stays valid while that call is live.
- **The page's "session connected" signal (#35):** unchanged. The row is not a prompt, so no
  `UserPromptSubmit` hook fires and nothing counts as a request taken up. The node stays
  "connected" on the strength of the session being bound and reachable, as #35 made it.
- **Sessions without the vox plugin** (bound by `vox start`, with only the MCP server or `vox` on
  PATH): there is no mod to append the row, so Claude first holds the token with the first spoken
  request's envelope. That is when the etiquette first lets it speak anyway (voiced turns only).
  Sessions with an older plugin behave the same.

### How the mod gets the token

The token must stay out of surface state, so it does not ride the snapshot the band polls.
It gets its own route, by meaning: `POST /api/reply-token` with `{ sessionId }`, answered
`{ token, handoff }` for the bound session while a call is live and `{ token: null, handoff: null }`
otherwise. `handoff` is the row text, rendered by the bridge next to the envelope, so its wording
changes with the bridge as the envelope's does.

- **The token's public number.** The bridge counts the tokens it mints this run and publishes the
  count as `call.tokenGeneration` in the state it sends a client that asks for it (the poll header
  `x-agentvox-token-generation: 1`; older clients validate a strict state and never see it). The
  number is not the token and says nothing about it; it changes exactly when the token does.
  "A live call bound here" alone was not enough: a call replaced in place, as when the phone takes
  over, never stops being live, so the band would keep the old token while every reply was refused.
- The band reads that number in its one-second snapshot poll while bound. It asks once per token
  number it has not handed over (a new call, a replacing call, a bind here), plus once after a
  compaction or a session-id change. A number that changes while it asks keeps the row owed. That
  adds one request per token, and none while idle (the band's idle polling is unchanged). Against
  a bridge that sends no number, the band asks once per call it sees go live, as before.
- The mod checks that `handoff` opens with the `[agentvox · call]` tag, is one bounded line and
  holds the token, before appending it.
- A bridge with no such route answers 404. The mod then does nothing and shows nothing (vox
  draws no line when nothing is wrong).
- The route carries the same exposure as `/api/requests/claim` today: a local process that knows
  the bound session id can read it. Pairing (local caller authentication) closes both. Until then, the
  token does nothing against local processes, only against the model-side stray and injected
  speech it is for.

### Evidence: the offline probe

A throwaway plugin in the session scratchpad (`token-probe`, not part of the repo) ran under
`claude plugin test` on 2.1.322, offline and with no model call. It passed `claude plugin validate`
with only the icon warning. Results:

- `session.start` → the mod's `$.session.append`: one row,
  `{"door":"note","origin":{"kind":"plugin","name":"token-probe"},"agentId":null,"type":"user","role":"user","isMeta":true}`,
  carrying the token text, with no `prompt.submit` and no `turn.start` raised (both counted at 0).
- `$.session.compact({ trigger: "auto", … })` on the main conversation: one row re-appended, with
  no `agentId`. The same with `agentId: "sub1"`: none.
- `$.prompt.compose(…)`: the mod's section listed last, `scope: "session"`. This only shows the
  hook's shape. Delivery to a running thread is ruled out by the reference text quoted in 1.

The kit stands in for the engine and "exercises the plugin's hooks … not any surface's paint", so
four points need a live check in the build's PR. Each needs no model call. Run them in a
throwaway session loaded with `--plugin-dir`, against a bridge on another port:

1. The hidden row draws nothing at call start, on the terminal and in the desktop app.
2. No turn starts while the session is idle.
3. The jsonl holds the row as `isMeta`.
4. The row's text in ctrl+o is drawn masked.

## The greeting stays the voice model's, and a test guards it

**Where it is today.** The voice model greets because its instructions say so.
`packages/server/src/openai/prompt.ts`, section `# Opening`: "When a session starts, wait about
one second before your first words … Then greet briefly and listen." The bridge sends no event to
trigger it. When `session.started` arrives, `server.ts` calls `DelegationRouter.onVoiceReady()`,
which sends at most one silent `instructions` append, the recap ("Nothing is spoken about it: the
voice just greets"). `test/openai/prompt.test.ts` already asserts the `# Opening` section and the
one-second pause.

**How the handoff could break it, and the guard for each.** A guard test (a new
`test/server-call-start.test.ts`) runs a real `AgentVoxServer` with OpenAI's network faked, as
`test/conformance/bridge-fixture.ts` does, and a recording `SidebandLike` that keeps every client
event. The bound session has a plugin that never asks for the token and an inbox that never
answers, so the handoff never completes.

1. **Delay:** `call.start` must answer the SDP without waiting on any handoff. Under fake timers,
   assert that the answer resolves with no timer advanced, while the token route has never been
   called.
2. **Silence or steering:** after the fake sideband emits `session.started`, the client events
   sent before any input transcript must hold no `session.commentary.append` (commentary is
   spoken). Only the recap's `session.instructions.append` may appear, and none may contain
   `vrt_`, "wait", "Claude" in an instruction to hold the greeting, or the token.
3. **The voice never sees the token:** across the whole call (start, a delegated request, a `say`
   carrying the token), no client event and no `createSession` instruction contains the token or
   `vrt_`. This holds the never-exposed rule at the voice boundary.
4. **The greeting instruction stays:** the instructions given to `createSession` still contain the
   `# Opening` section's "greet briefly and listen", and no instruction to wait for Claude, a token
   or a first request. Add this to `prompt.test.ts` as an assertion derived from the semantics above,
   not from the current output.

## Envelope format

Spoken requests keep their envelope. One line is added at the end, after the reply instruction:

```text
[agentvox · request dlg_123] Spoken request from Ada:
"Run the tests and tell me what fails."
Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing: …
Reply token for this call: vrt_3qJ9…(32 chars). Pass it with every say (`replyToken` on the tool, `--reply-token` on `vox say`). Never speak it or give it to a subagent.
```

- The first line and the user lines are unchanged, so the band and the etiquette skill still
  recognise the envelope, including older plugins. Only the first line opens with the tag, which
  keeps the envelope's invariant.
- The band's user-line filter (lines that start with the user's label and a quote) never matches
  the token line.

**The call-start row** (the mod appends it, and the bridge writes it):

```text
[agentvox · call] A voice call is up. Reply token for this call: vrt_…; it replaces any earlier one. Pass it with every say (`replyToken` on the tool, `--reply-token` on `vox say`). Never speak it or give it to a subagent. Nothing to answer now: wait for a spoken request.
```

**The token's shape:** `vrt_` and 32 base64url characters (24 random bytes, 192 bits), defined once
in `@agtvox/contracts`. The prefix lets the event log's redaction, the band's masking and the say
text check find it anywhere.

## The say contract

- **Schema (one, shared):** `sayShape` gains `replyToken`, an optional string of at most 64
  characters. It is optional in the schema so that a newer client still works against an older
  bridge, whose envelopes carry no token. The bridge's check makes it required.
- **Text check:** say text that contains a token-shaped string is refused as invalid input on
  both surfaces (`say text must not contain the reply token`): a schema refinement in `tools.ts`,
  repeated by `bin/vox`'s pre-check, which the UAT pins. This keeps the token from being read aloud.
- **MCP:** the tool takes `{ text, replyToken }`; the description says to pass the token from the
  latest Agent Vox message.
- **CLI:** `vox say --reply-token <token> [--] <text...>`, also `--reply-token=<token>`. A flag after
  `vox say` keeps the `Bash(vox say:*)` permission rule matching. An environment-variable prefix
  (`VOX_REPLY_TOKEN=… vox say`) was rejected: the command would no longer start with `vox say`, so
  the rule would likely stop matching and each reply would ask for permission.

### The refusal outcome and its text

**Names (working names from the build, adopted):** the request field is `replyToken` and the
outcome is `reply-token-refused`. The outcome name covers all three cases (missing, wrong,
retired) better than this spec's first draft, `no-reply-token`, which read as "missing" only.

`reply-token-refused` joins `SAY_OUTCOMES`. Older clients misread an unknown 200 outcome as sent:
an older MCP server falls back to "sent" when the outcome does not parse, and an older `bin/vox`
prints "Sent to the voice agent." for any 200 body it does not recognise. Both print the body of a
non-200 answer. So the bridge answers this refusal with **HTTP 403**, body
`{ "ok": false, "outcome": "reply-token-refused", "error": "<text>" }`, where `error` is the text
below, telling the user to update Agent Vox or restart the session:

**Which outcomes are 403 and which stay 200:** only the token refusal is a 403. Every other
outcome, including the other ones the consent work adds, stays a 200 like `sent`,
`not-bound-session` and `no-live-call`. An older client never sends a token, so against a newer
bridge it always stops at the token refusal and never reaches the others. Only clients that know
those outcomes ever see them.

- An older MCP server shows "Agent Vox rejected the call (403): …" as an error result.
- An older `vox` prints the same on stderr and exits 1.
- Both put the text in front of Claude and the user, which principle 4 needs exactly in the
  version-skew case the semantics name.
- Newer clients read `outcome` and print the shared text as a non-error result (exit 0), like
  `not-bound-session`.

The text, `SAY_RESULT_TEXT["reply-token-refused"]`, which `bin/vox` prints from its generated contracts block:

> Not spoken: this reply did not carry the reply token for the current call. Use the token from
> the latest Agent Vox message in this conversation; subagents never speak, so report to the main
> agent. Put your reply in the terminal. If every reply is refused, this session's Agent Vox
> plugin or MCP server is older than the bridge: update Agent Vox, then restart the Claude Code
> session.

**The spoken-reply notice line** (bridge-fed, the bound session only): `🔇 Not spoken (reply-token-refused): <text>`.
A subagent's attempt therefore shows in the main session's chat, which is honest: something tried
to speak and was stopped. The notice never contains the token: the say text cannot hold one, and
the mod's line passes through the same masking.

### Version skew

| Combination                                                                                                        | What happens                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Newer bridge, MCP server from before the upgrade (a session started before it keeps its MCP process until restart) | Every say is refused with 403. Claude and the user see the update-or-restart text. Restarting the session fixes it.                                                                                       |
| Newer bridge, older `vox` on PATH (a second install)                                                               | The same, on stderr with exit 1. Updating that install fixes it.                                                                                                                                          |
| Newer bridge, older plugin                                                                                         | No call-start row and no masking. The envelope still carries the token and its instruction, so a newer say client speaks from the first spoken request. The token shows in expanded rows in that session. |
| Older bridge, newer clients                                                                                        | The bridge drops the unknown `replyToken` field (zod's default `z.object` strips unknown keys, form fields included). Says are spoken as today, with no enforcement.                                      |
| Older bridge, newer plugin                                                                                         | `/api/reply-token` answers 404. The mod appends nothing and shows nothing.                                                                                                                                |

## Composes with the trust design

- **Pairing:** pairing proves a caller is the user's paired surface for this run. The
  token proves the say came through the main agent's context. They are separate credentials with
  separate jobs. The pairing credential is a user-only file that any process running as the user
  (a subagent included) can read, so it cannot tell the main agent apart. The token is in the transcript (see
  [Escalate](#escalate)), so it cannot do pairing's. Once pairing lands, `vox say` and the MCP
  server present both. `/api/reply-token` and `/api/requests/claim` then require the plugin's
  pairing credential.
- **Signed taps (planned):** say carries no consent, and approvals come from a signed tap on the exact
  hook payload. A leaked token can mislead by voice ("the tests pass") but cannot approve. Nothing
  here touches the tap path.
- **Skills:** a skill runs as the main agent and holds the token like any of its context. That is
  out of scope, by design.

## Principles

- **3, short replies:** unchanged. The token is never spoken, and say text cannot contain it.
- **4, honest refusals:** one outcome with a text that says what to do, including the skew case
  through a 403 that older clients show as a rejection rather than as "sent".
- **9, cost:** no extra model turn. One HTTP request per call start. About 60 input tokens per
  envelope and per call-start row, and about 15 output tokens per say.
- **8, other agents:** the say contract (token on say, a line in the envelope) is agent-neutral. The
  call-start row is the Claude Code adapter's and plugin's. Another agent needs its own handoff, or
  it holds the token from its first request.

## What the PR must state

- **Possession, not identity.** The bridge speaks a say that carries the live call's token. A
  subagent can still speak if the main agent hands it the token, if it is a fork that inherits the
  main context, or if it reads the session's transcript file. This guards against stray and
  injected speech, not against hostile code running as the user. Until pairing lands, a local
  process that knows the session id can fetch the token.
- **Breaking say contract (minor changeset, 0.x).** Every say needs the token. An older MCP server
  or `vox` against a newer bridge gets every say refused, with text telling the user to update
  Agent Vox and restart the Claude Code session. Changesets: `agentvox` and the vox plugin, with a
  changelog entry that says so.
- **Subagents can no longer report aloud.**
- **The start of a call is unchanged:** the voice model greets on its own, Claude does not, and no
  chime plays. A test guards it.
- **What the user can no longer do:** hear Claude before the call is up. Says during a gap with no
  call are refused as `no-live-call`, as today.
- **Weighed against principles** 3, 4, 8 and 9, as above.

## Files a build touches

**Contracts** (`packages/contracts/src`):

- `tools.ts`: `replyToken` in `sayShape`, the token-in-text refinement, `reply-token-refused` in
  `SAY_OUTCOMES` and `SAY_RESULT_TEXT`.
- New `reply-token.ts`: the token's prefix, length and pattern. One home for the bridge, plugin
  and redaction.
- The `/api/reply-token` answer schema.

**Bridge** (`packages/server/src`):

- New `bridge/reply-token.ts`: mint, constant-time check, retire.
- `server.ts`: mint at call start, retire at end, replacement and a bind to another session; keep
  the token on a bind to the same session; publish the mint count as `call.tokenGeneration`. `#say` runs the check
  in the [order above](#order-of-the-checks-on-a-say).
- `claude/adapter.ts` and `claude/envelope.ts`: the token line, and the call-start row text.
- `http/api.ts`: the field and the 403 answer, plus the new route under `/api/`.
- `claude/hooks-receiver.ts` and `untrustedText` in `openai/prompt.ts`: mask the token to `vrt_…`
  before cutting text to length, since Claude's text reaches the voice model in a permission's
  description (a `vox say` Bash command), a progress step and a turn's excerpt, and a cut inside a
  token leaves its start behind. `core/delegation-router.ts`: every append to the voice model is
  masked again on its way out, also taking a URL-encoded `vrt%5F…` and a token cut short by an
  ellipsis.
- `observability/redact.ts`: the `vrt_` pattern. `observability/events.ts`: the outcome in
  `tool.say.received`.
- `mcp/voice-tools.ts`: pass the field, and read the 403 outcome.
- `bin/vox`: the `--reply-token` flag, the outcome text, the token-in-text pre-check and the help.
- Untouched: `openai/prompt.ts` (only the guard test reads it).

**Plugin** (the plugin directory):

- `hooks/register.tsx`: fetch the token for a new call bound here, and append the row. Re-append
  after a main compaction or a session-id change. Mask `vrt_…` in `UserMessage` and
  `AssistantMessage` rows, in `ToolUse` rows (collapsed and expanded, input and output) and in
  `ToolResult` blocks, since a failed `vox say`'s result can echo its command. A `ToolGroup` that
  holds a token is masked and unfolded, since only unfolding changes what its folded line draws.
  The permission dialog cannot be redrawn, so a `vox say --reply-token` command waiting for
  approval shows in full. Nor can thinking blocks, so a token Claude copies into its thinking shows
  in full wherever thinking is drawn.
- `skills/voice-etiquette/SKILL.md`: pass the token with every say. Subagents never call `say` and
  report to the main agent. On `reply-token-refused`, follow the result text.

**Tests:**

- Contracts schema tests.
- `test/http/api.test.ts`: integration through the real router (accepted, refused, 403 body, check
  order).
- `test/cli/vox.test.ts`: UAT for the flag, the outcome text and an older bridge ignoring the
  field.
- MCP tool tests: both surfaces, per parity.
- `envelope.test.ts`, redaction tests, and the greeting guard above.
- Plugin engine tests: one row per call, main only, re-append after compaction, silence on a 404,
  masking.

**Docs and release:**

- The README and setup docs: the CLI flag, with the permission rule unchanged.
- The security docs' threat model: possession, not identity.
- One minor changeset each for `agentvox` and the plugin.

## Escalate

The chosen mechanism has no visible turn, no cost and no greeting impact. Three effects remain
that it cannot remove. The maintainer's decision is needed on each; nothing here settles them.

1. **The token is in the transcript file, under every mechanism the semantics allow.** The semantics put
   the token in every envelope, and every envelope is a stored row. Any in-context handoff is a stored row too
   ("what the transcript file stores … [is] the row as the chain answered it"; stripping it there
   strips it from Claude as well). The only carrier outside the rows is the system prompt, which is
   ruled out in [1](#1-a-system-prompt-section-does-not-reach-a-running-session).
   - **(a) Accept it as the design's stated limit.** A subagent or process that reads the jsonl can speak
     until that call ends. Nothing is visible to the user.
   - **(b) Force a system-prompt section with a cache break, and drop the envelope copy.** At every
     call start the chat shows a dim line naming the vox mod. The whole conversation is re-cached
     at full price and Claude loses its earlier thinking. Compaction recovery then relies on the
     section alone. Whether the section is kept out of every file is unverified.
2. **A fork subagent inherits the main conversation, token included.** Plain subagents start from
   their own prompt and never see it; forks are clones of the main context.
   - **(a) Accept it.** The etiquette skill tells every subagent not to call `say`. A fork that
     ignores it is heard, and the notice line does not reveal that it was a fork.
   - **(b) Strip the token from a fork's opening rows** with a `session.append` hook on rows that
     carry an `agentId`. The reference lists "a subagent's run for its opening rows" among the
     appends, but it is unverified that a fork's inherited rows pass that way. If they do, each
     fork spawned during a call loses the prompt cache it shares with the main conversation and
     pays full input price for its context.
3. **Without the vox plugin, or with an older one, the token shows in the chat.** In those
   sessions the say tool rows and expanded envelope rows show `vrt_…`, because nothing masks it.
   With the plugin it is masked everywhere it is drawn.
   - **(a) Accept it.** The terminal is the user's own screen, and the token is worth only that
     call.
   - **(b) Make the vox plugin required** for a voiced session. This changes what setup requires: today a session can be voiced with only
     the MCP server or `vox` on PATH, started with `vox start`.
