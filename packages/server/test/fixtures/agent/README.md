# Agent adapter recordings

Inputs recorded from real agent sessions, replayed by the agent conformance suite
(`test/conformance/agent-adapter-suite.ts`). Each file is one scenario: what the session sent the
bridge, and when. Nothing here says what the bridge should do about it. Expected states, event ids
and voice commands are written by hand in the tests.

## Line format

One JSON object per line, in arrival order. `at` is milliseconds from the start of the excerpt,
which begins about 4.5 s before the scenario so that the plugin's claim polls before it (which
decide whether its plugin counts as attached) are included.

| `input`    | Meaning                                                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bind`     | The bridge is bound to the session. `session` is `known` when binding knew its id, `unknown` when the id was adopted from the first hook.                                          |
| `handover` | The voice model delegated spoken request `A` or `B`. The harness supplies the words and the request id.                                                                            |
| `hook`     | A Claude Code hook posted `body` to `/hooks/<hook>`.                                                                                                                               |
| `plugin`   | The session's `vox` plugin called `/api/requests/<call>` (`claim`, `delivered`, `dropped`) with `body`.                                                                            |
| `say`      | Claude's `say` tool posted `body` to `/api/tools/say`.                                                                                                                             |
| `voice`    | The voice model spoke a trigger phrase: `approve` (the approval phrase with the permission's codeword) or `stop`.                                                                  |
| `note`     | Something the recording operator did that the bridge does not see (an answer typed in the terminal, the recording proxy holding claim polls). Documentation only; replays skip it. |

`{A}` and `{B}` stand for the request ids. The harness replaces them with the ids it gives the
requests.

## Recording setup (`claude-code/`)

- **Claude Code:** 2.1.317.
- **Host:** terminal: an interactive `claude` session in tmux on macOS, Remote Control enabled and
  verified active. No recording was made in the desktop app (see Coverage).
- **Recorded:** 2026-11-03.
- **Session flags:** `--setting-sources project` (so no user-scope plugin or setting loaded),
  `--strict-mcp-config` with only the `vox` MCP server, and `--plugin-dir` pointing at a copy of
  this repository's `vox` plugin. Permission mode was `auto`, except in the two permission
  scenarios, which ran in `default` mode.
- **Plugin:** a port-rewritten copy of the repository's plugin directory at commit `00c8227`, with
  the bridge port changed from 7331 to 7444 and nothing else changed. The copy lived outside the
  repository and was deleted after recording. Only the copy's hooks reached the bridge.
- **Bridge:** a bridge from this repository on port 7444, behind a logging proxy on the same port
  that recorded each request when it was forwarded. No voice model was connected; spoken requests
  and trigger phrases were injected at the bridge.
- **Proxy claim holds:** two scenarios needed the plugin's claim polls to arrive late. The proxy
  held them (a `note` line says when and for how long), and each held poll appears at the time it
  was forwarded, which is when the bridge saw it. Claude Code and the plugin ran unmodified.

## Sanitization

Applied to every file, by a script run outside the repository:

- `session_id` and the plugin's `sessionId` become `sess-fixture`; `cwd` becomes `/fixture/project`.
- A prompt carrying a spoken request becomes `[agentvox · request {A}] <spoken request A>`; any
  other prompt becomes `<typed prompt>`.
- Every string in `tool_input` becomes `<key n>`, numbered per distinct value within the file, so a
  permission request and the PostToolUse for the same call still carry equal inputs. Numbers and
  booleans are kept.
- `last_assistant_message` becomes `<assistant text>`, and `say` text becomes `<spoken reply>`.
- Notification `message` is kept only for Claude Code's own fixed text ("Claude needs your
  permission"); any other text would become `<notification text>`.
- Dropped entirely: `transcript_path`, `prompt_id`, `scratchpad_dir`, `permission_suggestions`,
  `tool_response`, `tool_use_id`, `mcp_server`, `effort`, `duration_ms`, `background_tasks`,
  `session_crons`, and every response the bridge sent.
- The plugin's `dropped` reason is kept verbatim: it is the plugin's own fixed text.

## Scenarios

| File                                      | Scenario                                                                                                                                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request-taken-up-plugin.jsonl`           | One request, offered to the polling plugin, claimed, submitted (UserPromptSubmit before the plugin's `delivered`), then a tool call, a `say` and the Stop.                                                           |
| `request-taken-up-inbox.jsonl`            | One request posted to the inbox before the session's id was known. Its UserPromptSubmit arrived about 20 ms after the hand-over began, while the post was still waiting out its reply window.                        |
| `two-requests-plugin-in-order.jsonl`      | A, then B spoken before A was taken up. The plugin claimed B while A ran but submitted it only after A's Stop: two turns, answered in order.                                                                         |
| `two-requests-inbox-folded.jsonl`         | A, then B, both through the inbox. B's UserPromptSubmit arrived at A's first tool boundary with no Stop between: one turn took up both, and one Stop ended it.                                                       |
| `two-requests-b-never-starts.jsonl`       | A taken up through the plugin; B offered while A ran, with the plugin's claims held for 60 s, so B was never claimed. A ended with its Stop.                                                                         |
| `offer-withdrawn-before-late-claim.jsonl` | One request offered to an idle session's plugin, with its claims held for 14 s. Nothing took the offer up; the plugin's next claim arrived only after the bridge's confirmation window.                              |
| `interrupt.jsonl`                         | One request taken up; while Claude was working on a long-running command, the stop phrase. Claude Code sent nothing afterwards: no Stop, no PostToolUse, no notification.                                            |
| `refused-after-stop.jsonl`                | After that interrupt, the next request was claimed and immediately dropped by the plugin, because the session had been stopped and nobody had typed since.                                                           |
| `permission-answered-by-voice.jsonl`      | A Bash permission approved with the voice phrase, then a second permission (for the `say` tool itself) answered in the terminal.                                                                                     |
| `permission-answered-in-terminal.jsonl`   | A Bash permission answered in the terminal first. Claude Code did not close the held hook: it stayed open until the bridge's own hold ran out. The call's PostToolUse, with identical input, came about 40 ms later. |

## Coverage

- **Desktop host: absent.** Nothing was recorded in the Claude Code desktop app, so neither its
  plugin submit path nor its silent drop of an inbox post to an idle session is covered.
- **A request never taken up while idle, on the inbox path: absent** (that is the desktop drop
  above). The plugin path covers it: `offer-withdrawn-before-late-claim.jsonl` serves both the
  "never taken up while idle" and "offer withdrawn before a late claim" scenarios.
- **Late claims and a request that never starts** come from proxy claim holds, not from a stalled
  session (stopping the Claude Code process with SIGSTOP had no visible effect).
