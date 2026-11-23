# Codex support through the agent adapter

## In plain terms

**The problem.** Agent Vox lets you talk to a coding agent that you can also see working in your
terminal, but today that agent can only be Claude Code. If you use OpenAI's Codex coding agent
instead, you cannot call it. Many parts of Agent Vox also assume Claude: what the voice calls
itself, the notes it reads you, the status on the companion page (the browser page that holds your
microphone and speaker) and the setup checks.

**What changes for you.** You will be able to call a Codex session you can see on screen, ask it
something (the first test is "what branch am I on?") and hear its answer. Codex can answer aloud
the same two ways Claude can: through a tool it is given, or through a command it runs in the
terminal. Asking it to stop affects only the Codex task running in your session. Approval prompts
that voice cannot handle stay in the terminal, and you are told so; nothing is approved silently.
If a request's handover is interrupted, Agent Vox tells you it does not know whether Codex got it,
rather than calling it failed or offering a retry as safe. We don't yet know whether Codex can show
a status strip or offer a phone-link command inside the session, so neither is promised at first.
Claude Code keeps working as it does today.

**How it ships.**

1. Test how the current Codex version really behaves and what keeps it safe; nothing changes for you.
2. Separate the Claude-specific parts of Agent Vox from the shared parts; Claude users notice no
   change.
3. Build the connection to Codex and test it against a stand-in for Codex; you cannot use it yet.
4. Add Codex setup, both ways of answering aloud and automated whole-call tests; Codex support is
   still switched off.
5. Switch Codex support on once the decisions below are made and the open gaps are closed; you can
   then call Codex.

**Decisions needed.**

1. **Which agent and session?** Picking the agent and session yourself shows exactly where your
   words go but adds a step; automatic detection or a saved default is quicker but can pick the
   wrong one. When several match you must choose; decide the default and how a call switches
   targets.
2. **Starting or joining Codex.** A dedicated way to start Codex creates a session Agent Vox can
   join, but changes how you start Codex; joining a Codex you already started is less disruptive
   but is not always possible. Decide what you are offered when joining fails, including whether
   you are asked to restart Codex, and who owns the background program that Codex sessions share.
3. **Tool or command setup.** Both ways of answering aloud are offered: giving Codex a tool, or
   letting it run the terminal command. They differ in setup and in what Codex's safety limits
   allow. Decide the setup steps, whether one is suggested, and how to explain when Codex's limits
   stop it reaching Agent Vox, without forcing either way.
4. **How a spoken request looks.** A visible mark and reply instructions show the request was
   spoken and let Codex answer aloud, but add text to the conversation; an unmarked request looks
   cleaner but can look typed, and still needs a safe way to carry the instructions and the call's
   private reply code. Decide the look and how that code reaches the session.
5. **While Codex is busy.** Waiting until the current task ends keeps things in order but delays
   your request; adding it to the running task acts sooner but can derail that work. Decide which,
   and what you hear when a request is waiting, started, uncertain or failed.
6. **Permissions.** Approving by voice where it works is convenient; approving only in the terminal
   is stricter but avoids guessing what a prompt means. Decide how you are told about prompts voice
   cannot handle, timeouts and prompts answered in the terminal first, and the default when voice
   approval is unavailable.
7. **Controls and feedback.** The companion page or a terminal command can start and end calls;
   something inside Codex (a command, status line or status strip) would save switching windows
   but needs Codex to support it. Decide which controls, status, notices and setup messages are
   required, including how you learn that a spoken reply was dropped, and whether starting without
   Claude's status strip and in-session phone-link command is acceptable and how to explain it.
8. **Connection and recovery.** A private shared Codex background program lets several windows use
   one session but adds setup and trust choices; one that Agent Vox runs itself is easier to keep
   separate but changes how Codex starts and stops. Decide what you see when the connection drops,
   when delivery is unclear or when versions don't match, and whether reconnecting is automatic.
   When the outcome is unknown, decide how to explain that the request may still run and what
   retry to offer, knowing a retry can do the work twice.
9. **Who the voice says it is.** The voice can name the agent or stay neutral, and the page can
   name the agent or show neutral status. Decide how the voice explains its link to the terminal
   and how its notes name the agent. Names make the target obvious; neutral wording is uniform but
   makes the target less visible.

## Scope and evidence

The first slice is a visible Codex CLI session answering the call loop's `what-branch` question
through both `say` paths. The existing bridge and call remain the front door. This design builds on
the [app-server spike](2026-11-02-codex-app-server-spike.md) and the
[adapter design](2026-11-01-agent-adapters-design.md); neither is a guarantee about later Codex
versions. The spike observed codex-cli 0.144.5. Installed codex-cli 0.171.0 help describes
`--remote`, app-server listeners and authentication, a daemon, `codex queue`, and MCP configuration;
help alone does not establish their runtime behavior. **[Unverified]** means a behavior still needs
proof on the supported version. No networked Codex session was started for this design.

## Boundary and delivery

`packages/server/src/bridge/agent-adapter.ts` already separates `post`, `postMessage`, `withdraw`,
`stopFollowing`, `interrupt`, `events`, `answerPermission`, `describe` and `close`. The data-only
`DelegatedRequest`, `AgentDescription` and `AgentEvent` in `packages/contracts/src/agent.ts` model
exchange, activity, permission holds and delivery independently of a transport. The router can keep
one adapter for one bound session. `turn.finished` text is bookkeeping, not speech.

There are still host assumptions: `SpokenRequest` and `PermissionDecision.passthrough` describe
Claude's envelope and hook; `postContext` assumes receipt of hidden rows; and delivery's claim,
reoffer and withdrawal semantics reflect the plugin's handoff. `AgentDescription.activitySeen`
mentions hooks and plugins. The composition root, binding and `say` identity still rely on Claude
session reports and environment (`packages/server/src/claude/adapter.ts`, `session-report.ts`,
`packages/server/src/http/session-report-api.ts`, `packages/server/src/mcp/voice-tools.ts`).
`doctor-command.ts` also diagnoses Claude-specific settings. The voice identity and instructions
(`openai/prompt.ts`), handover, permission and failure notes (`core/handover-notes.ts`,
`core/delegation-router.ts`), page status (`web/call-view.ts`) and shared tool outcomes
(`packages/contracts/src/tools.ts`) also name Claude or prescribe Claude-specific recovery. Carry
the bound host identity through these surfaces; their wording and presentation remain product
decisions below. Keep public events semantic and host-specific formatting and diagnostics behind
their host boundaries. Do not claim an app-server acceptance is a plugin claim or a completed turn.

For a Codex adapter, keep each request and its id in a local ledger. With a subscribed, explicitly
identified loaded thread, submit the full `DelegatedRequest` exchange as a user input, preserving
speaker attribution and including voice-reply instructions and the current call's reply token.
The token is never spoken or given to subagents. Since no hidden-row receipt is established, omit
`postContext` and use the full fallback context. This refines the spike's plain-text proposal:
plain input alone loses the reply instructions, token and distinction between voice and user lines.
A visible mark and the resulting text are product decisions below.

Map an accepted `turn/start` to delivery, and a correlated user-message/turn observation to take-up;
for a typed terminal turn use a null request id. **[Unverified]** The current protocol's correlation
and event ordering, including `clientUserMessageId` for both start and steer, need proof. Maintain a
single in-flight submission, serialize state changes, and do not infer take-up from an RPC response.
Queue while a turn runs until ordering and correlation are proven; `turn/steer` is an alternative that
changes the running turn. A request held locally can be withdrawn; after server acceptance it cannot
be recalled merely because the delivery deadline elapsed. A submission whose acceptance is unknown
must not be retried automatically. The current
`post(): Promise<void>`, router rejection, confirmation timeout and unreachable-session paths
(`bridge/agent-adapter.ts`, `core/delegation-router.ts`) cannot represent that: change the adapter
contract and router ledger to distinguish definitely not submitted, accepted and possibly submitted,
and publish uncertainty in shared delivery and ended-state schemas, page state and voice notes. A
connection loss is not proof of session death; neither it nor a deadline establishes non-receipt.
Reconcile against reliable history and observations of the same server, thread and request: promote
to taken-up when proven, or to undelivered only when non-submission is proven. If proof remains
unavailable, end observation after a bounded interval as an unknown outcome, including on confirmed
session death; do not offer a retry as safe or claim non-receipt. Keep late evidence correlated to
the original request without answering a different one. User-facing uncertainty and recovery choices
are open below. Do not fabricate `request.reoffered` or `request.dropped`.

## Capabilities and gaps

| Capability            | Evidence and design                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request and activity  | Claude's `inbox.ts`, `envelope.ts`, `hooks-receiver.ts` and plugin `hooks/register.tsx` provide an inbox fallback, claim/submit receipts, hooks and context rows. The spike observed Codex `turn/start`, `turn/steer`, `turn/started`, items and `turn/completed` after `thread/resume`; it observed typed turns too. Translate only events for the bound thread. Capture the final `agentMessage` with phase `final_answer`; don't read it aloud. **[Unverified]** current event completeness, correlation, idle/failed/interrupted semantics, concurrent requests and subagent attribution. If the adapter cannot establish take-up, surface uncertainty rather than success.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Interrupt             | Claude sends Escape when its terminal supports it (`claude/interrupt.ts`). The spike observed `turn/interrupt` with thread and turn ids. Use the currently observed turn id, handle already-finished races and report failure; never interrupt another thread. **[Unverified]** current latency and race behavior.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Permission            | Claude's `PermissionRequest` hook holds a response, with withdrawal and terminal fallback; its hooks also report tool activity. The spike observed command approval requests on both Codex clients, first answer wins and `serverRequest/resolved` withdraws the other. Map only an understood, pending approval to an opaque local id and a bounded description; route allow/deny only after the existing voice-model trigger-phrase flow. Resolve once, discard late responses, and clear holds on disconnect, thread change or resolution. Do not translate `passthrough` to allow or deny: release local ownership and leave the terminal to answer if the protocol permits; otherwise mark voice approval unavailable. **[Unverified]** file changes, other approval kinds, timeout, disconnect and terminal fallback. Unsupported prompts remain terminal-only and are announced as such, never silently approved.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `say` and `doctor`    | Codex help exposes MCP configuration and shell execution; their effective permissions and socket access depend on its configuration. Register the existing `vox mcp` or offer `vox say` and `vox doctor` as the alternative, with the same `packages/contracts/src/tools.ts` schemas, validation, limits, outcomes and the one `inspectBridge` implementation. The private socket remains the transport. Both paths need a reliable bound-thread identity and current reply token; `CLAUDE_CODE_SESSION_ID` cannot supply Codex identity. **[Unverified]** whether Codex supplies a trustworthy per-thread identity to MCP and shell children. Do not substitute a global configured thread id or accept an arbitrary supplied id as authentication. Until identity and token delivery work for both paths, do not claim parity or speak on behalf of a session. Adapt `doctor` to report the selected host's actual configuration without presenting Claude remedies as Codex remedies.                                                                                                                                                                                                                                                                                                                                  |
| Discovery and binding | Claude resolves interactive sessions and inboxes (`claude/sessions.ts`, `bound-session.ts`), and the plugin reports and retires session identity. The spike attached only a TUI started against a shared app-server; a separately resumed disk thread was not the live TUI. Help now mentions a shared daemon and `--no-daemon`, so the spike's plain-TUI limitation must not be asserted for 0.171.0 without a new test. List loaded thread ids, distinguish them from disk-only results, and bind an explicitly selected live thread on the same server; cwd is a filter, never proof of unique identity or a visible TUI. Refuse ambiguity and stale/replaced bindings. The spike found a fresh thread could not be resumed until a rollout existed: **[Unverified]** whether this still applies and how to subscribe before the first turn. Do not send the first request without an observable and safe handoff. Never override the thread's model, cwd, approval or sandbox settings.                                                                                                                                                                                                                                                                                                                               |
| In-session pieces     | Claude's plugin provides `/agentvox:vox`, direct-user-only `/agentvox:link`, hooks, band, context and token delivery, notices, and `voice-etiquette`; commands have guarded fallbacks (`agent-plugins/agentvox/`). Codex app-server notifications may replace activity hooks, but do not provide these UI and delivery features by themselves. A launcher and companion page can provide call control; instructions supplied with each request can provide etiquette and token context. **[Unverified]** Codex equivalents for an in-session command, status display, direct-user attestation, hidden context and dropped-reply notices. Until proven, no equivalent band or in-session link minting is promised. Human `vox link` remains subject to its restrictions: the existing `CLAUDECODE` check in `cli.ts` and Claude Bash mint guard do not cover Codex. Before enabling Codex support, establish and verify Codex tool-origin detection and refusal for ordinary shell calls and protect explicit mint routes against tool-origin use; if that cannot be established, enforcement is an unresolved prerequisite, not a reason to expose minting. This protects supported entry points, not against deliberately disguised same-user code. A status line is an option, not an assumed replacement for the band. |

The app-server is experimental. Generate and pin protocol types for a tested Codex version, validate
untrusted messages at the boundary and define a supported-version policy. Prefer a private Unix
listener with access controlled by its directory, if the client transport and shared-server setup
are proven; loopback WebSocket is an alternative only with explicit authentication and exposure
analysis. Do not assume loopback alone authenticates a client. Reconnect must re-establish the same
server and thread, invalidate outstanding approvals and token handoffs, and reconcile state before
accepting new work. Never start or stop a user's shared server as a side effect without a defined
ownership and lifecycle policy.

## Verification and delivery

Write behavior-derived tests first. Unit tests cover exchange attribution, token handling, event
translation, request correlation, queue/withdraw races, timeout and uncertain delivery, terminal
versus voice approval races, stale events, reconnect and close. Include typed turns, unsupported
approvals and negative cases for wrong thread and stale reply token. Protocol fixtures must describe
individual expected behavior, not merely reproduce captured output. Integration tests use the real
router and private socket with a controlled app-server peer: bind, deliver, observe take-up and
finish, answer or withdraw permissions, exercise both `say` surfaces and `doctor`, and prove another
thread cannot speak or affect the bound one. Exercise lost submission responses, subscription loss,
deadlines, confirmed session death, reconciliation and late events through the real router; assert
that ambiguous requests never become undelivered or get a safe-retry claim without proof. Test
Claude and Codex identity, voice instructions, handover and permission/failure notes, page status,
tool outcomes, diagnostics and schema parity. Negative tests must show ordinary Codex shell mint
calls and explicit mint routes are refused while the authorized human path still works.

Extend the Tier A loop with an isolated scratch Codex TUI and its own app-server, configuration,
workspace, port and socket. Launch the scratch app-server and every process executing tools or
hosting MCP under the kernel rule, with no attachment to an existing daemon; guarding only the TUI
does not guard a separate execution server. Preserve owned-process cleanup
(`packages/server/e2e/harness/scratch-session.ts`). Before accepting the loop as isolated, require
a real Codex tool to attempt the run's probe port and socket and prove kernel denial. Run
`what-branch` once with only MCP `say` and once with only CLI `say`, proving the correct path, request take-up, actual branch and
spoken reply. A missing identity, subscription or reply is NOT EXERCISED or FAIL as appropriate,
not a pass. No real voice model is needed for Tier A. Prove approval and interrupt separately; the
branch scenario alone cannot establish them.

Ship in small, independently checked steps: (1) verify the current protocol, identity, launch and
security constraints without changing call behavior; (2) isolate host-specific binding, identity,
diagnostics, messages and delivery state while keeping Claude behavior and tests intact; (3) add a
Codex adapter with controlled-peer tests and safe delivery; (4) add the agreed setup, token and user surfaces, both tool
paths and Tier A variants; (5) enable support only after the product decisions and gaps below are
resolved. Each behavioral step carries the normal checks and the applicable call-loop report.

## Invariants

MCP/CLI parity and the setup choice apply equally to Codex; neither path may bypass the shared
schema or identity checks. Only the voice model's trigger phrases authorize a permission answer;
raw speech is never parsed as consent. Only accepted `say` text becomes speech. An unreachable
bridge, failed notification or permission timeout must not block the agent indefinitely. Claude
hooks and band continue to run in every session where enabled; Codex notifications do not replace
or weaken that invariant. Loopback/private-socket and secret boundaries remain in force.

## Product decisions

These choices are open; the technical direction above is conditional on them.

1. **Which agent and session?** Explicit agent and session selection makes the target visible but
   adds a step; automatic detection or a saved default is quicker but risks choosing the wrong
   session. Multiple matches require a choice. Decide the default and how a call changes targets.
2. **Starting or attaching Codex.** A dedicated launcher can create a shareable session but changes
   how a user starts Codex; attaching to an already shared server is less disruptive but may be
   unavailable. Decide what to offer when an existing session cannot be attached, including whether
   a restart is requested and who owns the server.
3. **MCP or CLI setup.** Offer both: MCP registration and CLI permissions have different setup and
   sandbox costs. Decide the setup flow, any suggested default, and how to explain unavailable
   socket access without requiring either path.
4. **Spoken request presentation.** A visible marker and reply instructions distinguish a voice
   request and enable a spoken answer, but add text to the conversation; an unmarked prompt is
   cleaner but can look like something typed and still needs a safe instruction/token channel.
   Decide the presentation and how the token reaches the main session.
5. **While a turn is running.** Queueing preserves ordering but delays the request; steering can
   change current work sooner and may interrupt its train of thought. Decide which behavior and
   what the caller hears about queued, started, uncertain or failed delivery.
6. **Permissions.** Voice approvals are convenient where supported; terminal-only approval is more
   restrictive but avoids unsupported or ambiguous mappings. Decide how unsupported prompts,
   timeouts and competing terminal answers are announced, and any default when voice is unavailable.
7. **Controls and feedback.** A companion-page or terminal launcher can place and end calls; an
   in-session command, status line or band equivalent could reduce switching but needs host support.
   Decide which controls, status, notices and setup messages are required, including how dropped
   spoken replies are reported. Codex may initially lack Claude's band and direct in-session link
   command; decide whether that reduced capability is acceptable and how to explain it.
8. **Connection and recovery.** A private shared server can allow multiple clients but adds setup
   and trust choices; a bridge-owned server simplifies isolation but changes launch and lifecycle.
   Decide what the user sees on disconnection, ambiguous delivery or a version mismatch, and whether
   reconnection is automatic once identity is established. For an unknown outcome, choose how to
   explain that the request may still run and what recovery or deliberate retry to offer; a retry
   can duplicate work.
9. **Agent identity and wording.** The voice can identify as the selected agent or use a neutral
   identity; the page can name the host or use neutral status text. Decide how the voice explains
   its relationship to the terminal, and how handover, permission, failure and tool recovery
   messages identify the host. Host names make the target explicit; neutral wording is more uniform
   but may make it less visible.
