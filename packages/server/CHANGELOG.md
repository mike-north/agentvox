# agentvox

## 0.8.0

### Minor Changes

- [#294](https://github.com/mike-north/agentvox/pull/294) [`8634df4`](https://github.com/mike-north/agentvox/commit/8634df4ffd3ec1e55001eaa57e1823f6e88674c9) Thanks [@mike-north](https://github.com/mike-north)! - The companion page now shows what the call is doing. With standby on (`VOX_STANDBY=on`), the visual
  dims while the call is paused and the status line reads "Standby · speak to resume", on the laptop
  and on a phone carrying the call. While Claude holds a permission question, the core ring turns red
  and the status line reads "Claude is asking permission". While a phone is taking the call over, the
  laptop page reads "Moving to your phone…" until the phone has it, or goes back to listening if the
  phone cannot start. A small "details" toggle under the controls lists the call's phase, media,
  whether the voice model is paused and for how long, requests in flight, whether a permission is
  pending, mute, the bound session and missing bridge features. The page remembers whether the toggle
  was open.

- [#300](https://github.com/mike-north/agentvox/pull/300) [`2eb63c3`](https://github.com/mike-north/agentvox/commit/2eb63c36e60a51949f3c2236b23a7ee79051e20a) Thanks [@mike-north](https://github.com/mike-north)! - `vox ring` and the `ring` tool ask you to pick up on the companion page. An unanswered ring expires after five minutes and preserves any session you already had bound. You can ring again or press **Start call** to start a new call. Pressing Call on the band or typing `/agentvox:vox` in a host that can verify the command starts the call directly.

- [#334](https://github.com/mike-north/agentvox/pull/334) [`d282e08`](https://github.com/mike-north/agentvox/commit/d282e0877d591d08bf579552fcd0a3d60774f44c) Thanks [@mike-north](https://github.com/mike-north)! - On macOS and Linux, the bridge's page port now accepts connections only from your own account, so another account on the same computer can't start a call, make a phone link or read call state. A connection it can't identify is refused too, which can affect container port forwarding that connects as a different user.

- [#320](https://github.com/mike-north/agentvox/pull/320) [`0d4ecce`](https://github.com/mike-north/agentvox/commit/0d4eccee759994d6dfc8d5c6c44f4bcae76b7a62) Thanks [@mike-north](https://github.com/mike-north)! - Phone calls can reconnect after a drop or a reload of the call tab. The laptop shows when the phone can rejoin, and you can end that window from the companion page or with `vox hang-up`.

- [#307](https://github.com/mike-north/agentvox/pull/307) [`52c02fb`](https://github.com/mike-north/agentvox/commit/52c02fb7ee9042eeb6e5d71ff90901e3f52ed02a) Thanks [@mike-north](https://github.com/mike-north)! - Phone links can use Cloudflare R2 or another S3-compatible service with a dedicated credential profile. Use HTTPS for endpoint overrides and keep R2 buckets private with a single writer, since R2 links cannot pin the phone page.

- [#303](https://github.com/mike-north/agentvox/pull/303) [`9141b70`](https://github.com/mike-north/agentvox/commit/9141b700bbd7c77a624bf87f36b46e7510384c7e) Thanks [@mike-north](https://github.com/mike-north)! - Each new call, including a move to the phone, now starts with a short brief of your work, which the bridge sends to OpenAI. It holds an excerpt of your latest spoken request, up to three recent spoken reports with a possible question from them, and whether a permission is waiting. Ask what you asked for or what was just reported and get an answer from that context. Questions that need a fresh check still go to the terminal.

  Text you type, tool steps and terminal replies stay out of the brief by default. Set `VOX_BRIEF_TERMINAL_WORK=on` to send OpenAI excerpts of your latest typed prompt, the last tool step (which can name a command, file or search) and a question from the terminal's last reply, plus whether the session was busy or idle. Recognized credentials are redacted, but other sensitive words in those excerpts can reach OpenAI.

- [#242](https://github.com/mike-north/agentvox/pull/242) [`8a6b730`](https://github.com/mike-north/agentvox/commit/8a6b73066a596e1a40538483a9a48bad5701bf2f) Thanks [@mike-north](https://github.com/mike-north)! - Set `VOX_STANDBY=on` to lower call cost after 60 seconds of quiet. A short ding signals a
  waiting note during standby, including a reply that finishes while the call is paused. Speak
  to resume. The page keeps the reply waiting until the bridge finds matching words in the call
  transcript or reports that speech couldn't be confirmed. The updated Claude Code plugin also shows
  that notice in the terminal. Shell agents receive the notice through `listen` or on a
  retry of `say` for the completed request. The page and call summary show what you saved or could have saved with
  standby on.

  The current page shows a visible alert and plays a short disconnect tone when the microphone
  disconnects. Compatible older pages use the spoken warning.

  A permission still pending when standby begins goes back to the terminal.
  Speech that wakes a call cannot decide a permission from before the pause.

- [#316](https://github.com/mike-north/agentvox/pull/316) [`a59b3c5`](https://github.com/mike-north/agentvox/commit/a59b3c5fcb0780e70f4a235b7b114d6be9fa1af0) Thanks [@mike-north](https://github.com/mike-north)! - `vox ready` and the MCP `ready` tool restart a running bridge that is older than `vox` when no call is up, instead of asking the user to run `vox stop` and `vox start`. A bridge with a call up is left alone. `vox` and `vox doctor` now say when `vox`'s build is older than its package. The plugin's `ready-call` skill names Agent Vox and plain requests such as "call me" and "talk to me", so it is chosen over other voice skills.

- [#316](https://github.com/mike-north/agentvox/pull/316) [`a59b3c5`](https://github.com/mike-north/agentvox/commit/a59b3c5fcb0780e70f4a235b7b114d6be9fa1af0) Thanks [@mike-north](https://github.com/mike-north)! - `vox ready` and the MCP `ready` tool can start the bridge and bring up the companion page for the current Claude Code session. The call begins when the user presses Call.

- [#339](https://github.com/mike-north/agentvox/pull/339) [`5db6487`](https://github.com/mike-north/agentvox/commit/5db6487cc1ec946e5035c0525288e591a66d980a) Thanks [@mike-north](https://github.com/mike-north)! - The MCP `listen` tool is offered only when `vox mcp` starts with a nonempty `VOX_SESSION`, so Claude Code sessions no longer see a tool they cannot use. Set `VOX_SESSION` for shell-session MCP hosts, or use `vox listen --session <id>` on the command line.

### Patch Changes

- [#322](https://github.com/mike-north/agentvox/pull/322) [`35156e7`](https://github.com/mike-north/agentvox/commit/35156e7f5c21b224e1ba4c0b2da986ca2ff3b3c8) Thanks [@mike-north](https://github.com/mike-north)! - Keep replies eligible for another offer when the voice model adds or drops `not`, `n't`, `never`, or `cannot` in a statement with otherwise identical words, even if the same spoken passage also contains a match.

- [#308](https://github.com/mike-north/agentvox/pull/308) [`640bcb7`](https://github.com/mike-north/agentvox/commit/640bcb7fd03409814d3bda86a9cd9c77159d2f1a) Thanks [@mike-north](https://github.com/mike-north)! - `vox session start` now says why its bridge did not start instead of only that it did not. When a sandbox, such as a coding agent's, refuses the bridge its `~/.agentvox` folder or its loopback port, the bridge (and `vox session start`) names what was refused and what to allow. The `voice-shell-session` skill and the shell-agent guide show the Codex sandbox settings that let a voice session start.

- [#334](https://github.com/mike-north/agentvox/pull/334) [`d282e08`](https://github.com/mike-north/agentvox/commit/d282e0877d591d08bf579552fcd0a3d60774f44c) Thanks [@mike-north](https://github.com/mike-north)! - `vox`, the MCP tools, the Claude Code hooks and the status band now check that `~/.agentvox` and `~/.agentvox/run` are yours and private before they connect to the bridge, as the bridge does when it starts. If another account could have put a socket there, they send nothing and act as if Agent Vox is not running, and `vox doctor` names the folder and the `chmod 700` that fixes it.

- [#325](https://github.com/mike-north/agentvox/pull/325) [`5d950b8`](https://github.com/mike-north/agentvox/commit/5d950b84ee8b7288e5ac139ebc2551e1b5e5bb07) Thanks [@mike-north](https://github.com/mike-north)! - Asking an agent for a call right after a phone call ended no longer fails while that phone call's first status upload is still settling. The old phone only ever receives its own call's final state, never the session the bridge is bound to next, and a stalled status upload now gives up after 5 seconds.

- [#326](https://github.com/mike-north/agentvox/pull/326) [`00a4b15`](https://github.com/mike-north/agentvox/commit/00a4b15beb7ad7966d0bc8e99ab2484318798ce8) Thanks [@mike-north](https://github.com/mike-north)! - `vox ready` and the MCP `ready` tool no longer fail when the browser opener cannot be started. The call is still readied, and the answer says the page could not be opened and gives its address. `vox start` and rings also carry on when it cannot be started.

- [#336](https://github.com/mike-north/agentvox/pull/336) [`e11a03c`](https://github.com/mike-north/agentvox/commit/e11a03ce1b4fe60e258ff246bfd2be9ef2fe0d7d) Thanks [@mike-north](https://github.com/mike-north)! - A reply the voice service refuses during a call is now offered again straight away instead of about
  ten seconds later. If you still don't hear it, the Claude Code session shows a "Not spoken" or
  "Speech not confirmed" line, and a shell agent is told through `listen`. Before, a refused reply
  could go missing with nothing shown.

- [#335](https://github.com/mike-north/agentvox/pull/335) [`35d30bd`](https://github.com/mike-north/agentvox/commit/35d30bd40a33e7256d9ba99fbcd1abf15cf882f3) Thanks [@mike-north](https://github.com/mike-north)! - Spoken requests go where they were meant to. When the end of a request is transcribed only after the request was sent, those words are passed on marked as part of it instead of as a second request, and the voice model is told they are missing. When a call drops while a request is still being captured, the request is sent with only that call's words, never the next call's. A trigger phrase the voice model quotes or says as a question ("Hanging up?") no longer hangs up, stops the work or settles a permission.

- [#334](https://github.com/mike-north/agentvox/pull/334) [`d282e08`](https://github.com/mike-north/agentvox/commit/d282e0877d591d08bf579552fcd0a3d60774f44c) Thanks [@mike-north](https://github.com/mike-north)! - A phone that opens a link whose session is no longer the selected one is now told at once to get a fresh link, instead of waiting for an answer that never comes. A bridge that runs for a long time also stops rechecking sessions that have ended.

- [#316](https://github.com/mike-north/agentvox/pull/316) [`a59b3c5`](https://github.com/mike-north/agentvox/commit/a59b3c5fcb0780e70f4a235b7b114d6be9fa1af0) Thanks [@mike-north](https://github.com/mike-north)! - The companion page shows the selected session beside **Start call**. Cancelling `vox ready` or MCP `ready` stops the browser search and preserves any committed session selection. The CLI sandbox setup now includes `vox ready` and its permission rule.

- [#287](https://github.com/mike-north/agentvox/pull/287) [`25ddaed`](https://github.com/mike-north/agentvox/commit/25ddaed503ed5e84d988b3fc36d020aab5e6f8da) Thanks [@mike-north](https://github.com/mike-north)! - A graceful stop no longer offers a shell reply a second time while the closing notice plays. The stop reads none of the call's speech after the notice is appended, so it stops following replies instead of judging them unheard and repeating them.

- [#336](https://github.com/mike-north/agentvox/pull/336) [`e11a03c`](https://github.com/mike-north/agentvox/commit/e11a03ce1b4fe60e258ff246bfd2be9ef2fe0d7d) Thanks [@mike-north](https://github.com/mike-north)! - `vox stop` no longer repeats a shell agent's reply when the call's connection drops out and returns while the bridge waits to say its closing notice.

- [#336](https://github.com/mike-north/agentvox/pull/336) [`e11a03c`](https://github.com/mike-north/agentvox/commit/e11a03ce1b4fe60e258ff246bfd2be9ef2fe0d7d) Thanks [@mike-north](https://github.com/mike-north)! - `vox stop` now tells you when a shell agent's caller may have missed a reply. If a reply was still waiting for the call when you stopped, the bridge waits, within the same thirty seconds, for the voice model to say it, and prints "the caller may not have heard 1 reply" on stderr if it could not confirm that.

- [#311](https://github.com/mike-north/agentvox/pull/311) [`25e180c`](https://github.com/mike-north/agentvox/commit/25e180ce6d26e5d21ccec7fa305fe21fe5a73270) Thanks [@mike-north](https://github.com/mike-north)! - `vox stop` now waits at most thirty seconds in all for a shell agent's caller to hear the closing notice. Time spent waiting for a call whose connection is briefly refusing speech comes out of those thirty seconds instead of being added to them, so the longest stop goes from about 57 seconds back to about 45.

## 0.7.0

### Minor Changes

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - `vox stop` now exits 1 when it cannot confirm that the bridge stopped, including when the private socket is missing or refuses the connection. Scripts that relied on a successful no-op should handle that exit status as an unconfirmed stop.

- [#271](https://github.com/mike-north/agentvox/pull/271) [`2dab025`](https://github.com/mike-north/agentvox/commit/2dab025dc6d1b2c062d351beca2c65f2ecb78c21) Thanks [@mike-north](https://github.com/mike-north)! - Hold a shell reply the call keeps refusing and speak it to that same call once it can, so the queue no longer stalls behind it. A refusal that lasts a delivery lease now settles with the new `held-for-call` say outcome. Session end and graceful stop speak held replies and a held end notice when the call can take them, and `vox session end` says when the caller has not been told yet.

- [#237](https://github.com/mike-north/agentvox/pull/237) [`dd7b688`](https://github.com/mike-north/agentvox/commit/dd7b6885dac663bdefc3ae5d8ecfd12166824b14) Thanks [@mike-north](https://github.com/mike-north)! - Run `vox listen --follow` to read shell-session requests continuously, with one flushed line per request or one JSON object per line with `--json`.

- [#305](https://github.com/mike-north/agentvox/pull/305) [`b9ab1d6`](https://github.com/mike-north/agentvox/commit/b9ab1d62109251fb742a286f5caf9decb1a3f6ea) Thanks [@mike-north](https://github.com/mike-north)! - Ask for a voice call from a session without a Call button. `vox ready` and the MCP `ready` tool bind an idle Agent Vox bridge to the asking session and open the companion page. If a call is already up or starting elsewhere, Ready names that session and leaves the call alone. Press Call on the page to start. If the binding changes while the browser is preparing the call, press Call again to confirm the session now shown. If the private socket is unreachable, Ready directs you to `vox doctor`.

  Ready opens a fresh page if the existing tabs are from before the upgrade or show a call has ended or moved to a phone. If you press Call in a pre-upgrade tab, it asks you to reload the page.

  Call becomes available once the page knows which session it will reach. Ready returns independently of the browser opener. If the tab search times out, Ready cancels it and opens a fresh page. If an earlier session choice holds the queue past the deadline or the requested inbox has disappeared, Ready reports the refusal promptly.

- [#237](https://github.com/mike-north/agentvox/pull/237) [`dd7b688`](https://github.com/mike-north/agentvox/commit/dd7b6885dac663bdefc3ae5d8ecfd12166824b14) Thanks [@mike-north](https://github.com/mike-north)! - Add shell agent voice sessions with a private-socket listen loop and a headless bridge launcher. The installable `voice-shell-session` skill walks Bash-capable agents through the loop.

- [#130](https://github.com/mike-north/agentvox/pull/130) [`0d52db7`](https://github.com/mike-north/agentvox/commit/0d52db7ca6f6862fe587f261898144a1cd4f1865) Thanks [@mike-north](https://github.com/mike-north)! - Rename the plugin to `agentvox` and register `/vox` as a global command, with `/agentvox:vox`
  available when the shortcut is already taken. The former `/vox:voice` command becomes `/vox`
  or `/agentvox:vox`; the phone-link command becomes `/agentvox:link`, with no global link shortcut.
  Only a directly typed phone-link command can mint, including through Remote Control.

  Replace an existing `vox@agentvox` installation:

  ```bash
  claude plugin uninstall vox@agentvox -s user
  claude plugin marketplace update agentvox
  claude plugin install agentvox@agentvox -s user
  ```

  Use `-s project` or `-s local` in both plugin commands if that was the installation scope, then
  restart your Claude Code sessions. Updating the marketplace leaves the old identity enabled but
  unavailable, with the error `Plugin vox not found in marketplace agentvox`. Uninstalling it
  removes that stale registration; installing the new identity restores the commands.

  The marketplace also supports native Codex installation; voice sessions still require Claude Code.

- [#238](https://github.com/mike-north/agentvox/pull/238) [`8a03ae2`](https://github.com/mike-north/agentvox/commit/8a03ae230c0f3ca099a9b15640ef3376d236e3dc) Thanks [@mike-north](https://github.com/mike-north)! - Calls now use GPT-Live-1.1 because OpenAI deprecated `gpt-live-1` and will shut it down on
  June 1, 2027 ([OpenAI deprecations](https://developers.openai.com/api/docs/deprecations)).

### Patch Changes

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Acknowledge hook payloads with excessively nested tool input instead of reporting a hook failure.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep the browser microphone muted when another surface confirms mute while a call is still connecting.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep a pending stop tied to the session where it began, so binding another session cannot close its turn, withdraw its waiting requests, or queue the stop there.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Reject surface command names longer than 128 characters before dispatch so invalid local requests cannot exhaust retained-command memory.

- [#286](https://github.com/mike-north/agentvox/pull/286) [`ce1f460`](https://github.com/mike-north/agentvox/commit/ce1f460927f6007e5e408f2be0dc36dbbef66052) Thanks [@mike-north](https://github.com/mike-north)! - The bridge health check used by `vox doctor` and the MCP `doctor` tool now times out after five seconds, even if the socket keeps sending data. It also rejects health responses larger than 64 KiB.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Bound memory used by hook diagnostics in long-running bridges by retaining only the 256 most recently active unbound reporting windows.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Finish shutting down the bridge after `vox stop` even when a local client leaves an HTTP request unfinished.

- [#133](https://github.com/mike-north/agentvox/pull/133) [`5357024`](https://github.com/mike-north/agentvox/commit/535702453370b153a7b5dc13c735a9761efa301d) Thanks [@mike-north](https://github.com/mike-north)! - A spoken request claimed by a busy session is followed for up to ten minutes per delivery attempt. If it has not started by then, the call can offer a retry; a prompt still held by the session may start later. Session loss and reported refusals are handled immediately, and a request proven never submitted can still be offered to its successor.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep resumed-call background within the voice service's append budget, including when retained conversation context contains multilingual text.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Prevent a FIFO, device or oversized settings file from blocking bridge startup or live settings refreshes.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Stop inbox posts from hanging when a connected session stops reading their payload.

- [#262](https://github.com/mike-north/agentvox/pull/262) [`7703be0`](https://github.com/mike-north/agentvox/commit/7703be0319372c930b9fc7581f4d1eec822c29b9) Thanks [@mike-north](https://github.com/mike-north)! - If a laptop page loses its connection while a call is connecting, it has about five seconds to reconnect and keep its call. After that, Agent Vox cancels setup, closes any voice session it knows about, and asks the page to start the call again.

  A voice service request can wait up to 20 seconds before the page reports that it took too long. A stalled start then releases the next start to contact the service. The bridge closes sessions it learns about, but the service can create a session without returning its ID in time.

  After accepting a stop, `vox stop` waits for the accepting bridge to exit. If it cannot connect to the private socket, it reports that no bridge answered there.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Clearing a session now discards buffered voice trigger phrases and their prior speech evidence, so a phrase from the old session cannot interrupt the replacement session.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - When asked about delivery, the voice model explains that settled conversation can reach the terminal as context before a handover requests work.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Block embedding of the local companion page so another site cannot disguise the phone-link control and replace a pending invitation.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Focusing the companion page now skips tabs for other bridges whose port numbers start with the same digits.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Forget a voice permission when its hook hold expires, so a later identical tool call remains independently answerable.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Redact OpenAI project IDs from provider errors, companion-page messages, terminal output and event logs.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Ignore whitespace-only phone call offers so the invitation stays usable and the laptop call stays live.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Ensure a phone receives the call's final status when the preceding mailbox status update fails.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep the companion page transcript empty after **End and forget this conversation**, even if more speech text arrives while the call closes.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - A wordless delegation no longer claims speech from a separate future turn that arrives while the delegation settles.

- [#263](https://github.com/mike-north/agentvox/pull/263) [`06c6013`](https://github.com/mike-north/agentvox/commit/06c60137379acb9a8dff2da07fab7c0bce4c2969) Thanks [@mike-north](https://github.com/mike-north)! - Keep the laptop call running until the phone applies its answer and confirms over its sealed call channel that WebRTC is connected, its data channel is open and remote audio is available. If setup fails before the move starts, or the phone hangs up during setup, the laptop keeps the call. A completed move leaves “Call moved to your phone” visible on the laptop tab that carried the call. Hang up stops laptop capture even while the bridge socket reconnects.

  While a call moves, each spoken request reaches the agent once: the phone shows “connecting” with its microphone silent from the moment its audio is up until the laptop hands it the call, typically under a second. In that gap only the laptop hears the user, and for a fraction of a second as the call is handed over neither device does.

  Both provider sessions can be open and billed during the 30-second setup budget and up to 15 seconds of local waiting for close. Provider billing can outlast that window if the close does not reach the provider.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep replies to requests that survive a session clear eligible for reoffer when the voice model only repeats the original question.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep a replacement call open if it starts while a confirmed session switch is looking up its destination. Switching sessions then requires a fresh confirmation for the new call.

- [#239](https://github.com/mike-north/agentvox/pull/239) [`e301008`](https://github.com/mike-north/agentvox/commit/e3010088ae0a9620ab2079a43cf2600ef1709557) Thanks [@mike-north](https://github.com/mike-north)! - Show OpenAI call-start HTTP status and validated error identifiers in the bridge terminal and event log, with hints for known codes.
  Authentication and access failures show status only. Cancelled starts are omitted.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep objections spoken after a permission verdict from being mistaken for approval when voice transcript fragments arrive out of order.

- [#139](https://github.com/mike-north/agentvox/pull/139) [`a1b10f0`](https://github.com/mike-north/agentvox/commit/a1b10f0d1a80eb76c3ce526c11fb6c0d87e4a174) Thanks [@mike-north](https://github.com/mike-north)! - Phone link failures explain credential, permission, and connection problems. `vox doctor` reports whether the running bridge can resolve its signing credentials and the last phone link failure.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Screen readers now get each call pipeline button's own state without extra text from another button's tooltip.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Retrying a call command while it is still running reuses the original result, even when other
  commands fill the bridge's cache. If every slot is busy, the bridge asks callers to try again.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep a reloaded companion page open and return it to Start call when the old tab's delayed hang-up arrives during the reload handover.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep OpenAI error diagnostics on the bridge so credential-shaped details cannot reach browser pages.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Prevent event log writes from following symlinks or appending to files that are not private regular files.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Require the bridge's private socket for request lifecycle reports and spoken-reply notice collection, preventing loopback clients from changing or draining session handoffs.

- [#137](https://github.com/mike-north/agentvox/pull/137) [`e5a4b7d`](https://github.com/mike-north/agentvox/commit/e5a4b7d395bfa11dbcd3875647910628fc2a99fa) Thanks [@mike-north](https://github.com/mike-north)! - Call summaries are written without following links in their folder.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Polling retries no longer receive cached answers from connection-only commands, preventing phone invitation links and other secret results from entering polling snapshots.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep both doctor surfaces from changing the settings file's permissions while checking the phone link bucket.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Phone links now report a lost bridge when a status response stalls and resume polling when the bridge becomes reachable again.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Redact secret-shaped values from diagnostic events before sending them to companion surfaces.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Bridge diagnostics now remember recently reporting companion pages even when their connection status hasn't changed, avoiding duplicate log entries and preserving room for new reports.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Prevent new calls and delayed call placements from being accepted after the bridge begins shutting down.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Reject invalid HTTP and WebSocket request targets with a client error so they cannot interrupt a running bridge.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Prevent repeated request delivery failures from accumulating utterance metadata in long-running bridge sessions.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep replies held behind a permission question tied to the request they originally answered, even when another request enters the same turn before the hold clears.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Retire a replaced call's reply token and held replies when its close wait expires, so late socket closure cannot let an old reply reach the new call.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Ignore malformed Live delegation events without disrupting later voice requests. Calls still end when the service returns an unrecognized close reason, and diagnostics report the reason as unknown.

- [#140](https://github.com/mike-north/agentvox/pull/140) [`97571b3`](https://github.com/mike-north/agentvox/commit/97571b3eb486f4de192a0de9d3958a11ea399646) Thanks [@mike-north](https://github.com/mike-north)! - Phone link failure details in the event log no longer include storage service messages.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Prevent bridge shutdown and command deadlines from hanging when a completed command leaves stdout open in a descendant process.

- [#270](https://github.com/mike-north/agentvox/pull/270) [`24d369f`](https://github.com/mike-north/agentvox/commit/24d369f1962815ce53aad698950c17ae74a1948e) Thanks [@mike-north](https://github.com/mike-north)! - `vox stop` no longer cuts off the notice telling a shell agent's caller what happened to their requests. The bridge now waits while the notice is being spoken, up to thirty seconds, keeps long notices short enough to say in that time (counting only the dispositions that occurred), gives a request made during the notice time to be refused aloud, and, if the caller may have missed any of it, says so on stderr while still stopping.

- [#134](https://github.com/mike-north/agentvox/pull/134) [`fbaf9db`](https://github.com/mike-north/agentvox/commit/fbaf9dbc85ac2ce9c460a8c0202ba93f7bedd5a4) Thanks [@mike-north](https://github.com/mike-north)! - Stopping the bridge cancels unfinished inbox posts and their timers, preventing delivery events after shutdown. Messages already accepted by the session remain with it.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Ending a call now stops a newly selected microphone immediately, even while the browser is still switching audio tracks.

- [#261](https://github.com/mike-north/agentvox/pull/261) [`bbe3362`](https://github.com/mike-north/agentvox/commit/bbe33629737cb6bf01bef5cb14fbaa76088b2701) Thanks [@mike-north](https://github.com/mike-north)! - `vox start --port` rejects invalid port values before startup. Use decimal digits for a port from 1 to 65535.

- [#291](https://github.com/mike-north/agentvox/pull/291) [`986c534`](https://github.com/mike-north/agentvox/commit/986c534b39aa89f55510ce7227b824697a31d569) Thanks [@mike-north](https://github.com/mike-north)! - Show the phone link as a QR code when `vox link` (or `vox session start` without `--json`) prints to a terminal: inline in Kitty, Ghostty, iTerm2 and WezTerm, otherwise saved as a private PNG whose path is printed. `--no-qr` on either command prints the link alone.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep a claimed spoken request under observation when discovery cannot yet determine the retired session's successor.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - `vox say` trims the same whitespace as MCP in every locale and rejects reply tokens longer than 64 Unicode code points before contacting the bridge.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - `vox start` warns when the settings file still grants access to other users, including when a dotfiles symlink points to a file with loose permissions or a read-only volume prevents narrowing. The warning leaves out settings values.

## 0.6.0

### Minor Changes

- [#111](https://github.com/mike-north/agentvox/pull/111) [`3c408ed`](https://github.com/mike-north/agentvox/commit/3c408ed10124ca3cd2ad601320860da73e5cd7e9) Thanks [@mike-north](https://github.com/mike-north)! - Terminal commands now connect through a private socket. Before updating, run the installed version's `vox stop`, then update the server and plugin together. Agent Vox requires Claude Code 2.1.286 or later; Windows is unsupported.

  Startup refuses an existing `~/.agentvox` that is writable by other users. Fix its permissions with `chmod 700 ~/.agentvox` before starting again.

  For the CLI path with Claude Code's sandbox enabled, add `"excludedCommands": ["vox say *", "vox doctor"]` under `sandbox` and `"allow": ["Bash(vox say:*)"]` under `permissions` in user settings.

- [#124](https://github.com/mike-north/agentvox/pull/124) [`1e37512`](https://github.com/mike-north/agentvox/commit/1e37512a9dfd3581a7e084f115ce27a72207e887) Thanks [@mike-north](https://github.com/mike-north)! - Calls can connect to their own session without listing sessions, including when session listing is unavailable. The `--token` option has been removed; for a direct `--socket` binding, supply the inbox token in `CLAUDE_CODE_MESSAGING_TOKEN`.

- [#114](https://github.com/mike-north/agentvox/pull/114) [`1100f69`](https://github.com/mike-north/agentvox/commit/1100f691f8b63ae4eecb9250a48bca11afd35fce) Thanks [@mike-north](https://github.com/mike-north)! - During a call, settled conversation reaches the bound session as context. Requests use the full
  quotation when that context cannot be delivered or verified. Desktop sessions keep the full-request
  path.

- [#126](https://github.com/mike-north/agentvox/pull/126) [`ff7564b`](https://github.com/mike-north/agentvox/commit/ff7564b1b2cba0356a18e84dffdfb6a730b9fa88) Thanks [@mike-north](https://github.com/mike-north)! - Type `/agentvox:link` in a session, including through Remote Control, to start the bridge if needed and get a single-use phone link without opening a laptop page. The command accepts only direct user input, leaves another session's active call alone, and explains that its link stays in conversation history, syncs to remote viewers and is visible to the model.

  Claude is refused when it runs `vox link` or makes an explicit Bash mint request; type `/agentvox:link` yourself instead. Deliberately disguised same-user code can evade these checks, which do not authenticate local processes.

### Patch Changes

- [#123](https://github.com/mike-north/agentvox/pull/123) [`961531f`](https://github.com/mike-north/agentvox/commit/961531f03d97e0075f68d97b73ffecd43984adc0) Thanks [@mike-north](https://github.com/mike-north)! - A phone from an earlier call can no longer read or control a later call when a delayed status or connection update finishes. Its own ending remains available for 20 seconds, and a late connection failure cannot end the newer call.

- [#121](https://github.com/mike-north/agentvox/pull/121) [`15ada65`](https://github.com/mike-north/agentvox/commit/15ada65b4663573d3cef33ecaa4062c326570f39) Thanks [@mike-north](https://github.com/mike-north)! - The phone-link setup guide narrows the version-read permission to the call page; update your bucket policy as described.

- [#125](https://github.com/mike-north/agentvox/pull/125) [`3fde950`](https://github.com/mike-north/agentvox/commit/3fde95066c8572cc036d49f369c2b8128d962d71) Thanks [@mike-north](https://github.com/mike-north)! - Keep an accepted phone call attached to its session while its storage channel is prepared. Other sessions see the starting call instead of moving it; failed or cancelled preparation releases the session for a later call.

- [#120](https://github.com/mike-north/agentvox/pull/120) [`f335b74`](https://github.com/mike-north/agentvox/commit/f335b743c0859a4f86f07558247fe80593bafa79) Thanks [@mike-north](https://github.com/mike-north)! - Show a clear message when Claude Code session listing returns unusable output.

- [#119](https://github.com/mike-north/agentvox/pull/119) [`d64605c`](https://github.com/mike-north/agentvox/commit/d64605cac58614af3bc9ae2a0732184419ff86af) Thanks [@mike-north](https://github.com/mike-north)! - Reject invalid process IDs when checking a session's inbox socket.

## 0.5.0

### Minor Changes

- [#39](https://github.com/mike-north/agentvox/pull/39) [`aaef1c5`](https://github.com/mike-north/agentvox/commit/aaef1c582cab534200342bc8ee5ec50f42f0405f) Thanks [@mike-north](https://github.com/mike-north)! - The bridge now accepts a browser request or WebSocket connection only from its own page (`http://127.0.0.1:<port>`), and only under the host name `127.0.0.1`. Pages served from other localhost ports, such as a development server, and requests addressed to `localhost` or `[::1]` are refused. Hooks, `vox` and the MCP server send no `Origin` and are unaffected.

  Anything scripted against `localhost:7331` or a port forward to a different local port must now use `127.0.0.1` and the bridge's own port.

- [#62](https://github.com/mike-north/agentvox/pull/62) [`04d2cbf`](https://github.com/mike-north/agentvox/commit/04d2cbf94e43d0f19ca9d7c91597d297a8ff7afd) Thanks [@mike-north](https://github.com/mike-north)! - A phone link now loads the exact copy of the phone page that was uploaded for it, when the bucket keeps object versions. Before, anyone who could write to the bucket could replace the page after the link was minted and take the call when you opened it. To get this, turn on versioning for the bucket once (`aws s3api put-bucket-versioning --bucket <bucket> --versioning-configuration Status=Enabled`), add `s3:GetObjectVersion` on `calls/*` and `s3:GetBucketVersioning` on the bucket to the bridge's policy, and apply the setup page's `lifecycle.json`, which expires older versions after a day.

  Nothing changes for a bucket that does not keep versions: phone links work as before, unpinned, and nothing is added to the link or the call. `vox doctor` (and the MCP `doctor` tool) now say in one line when the bucket does not keep versions, and where the fix is. If the policy lacks `s3:GetBucketVersioning`, `doctor` says it could not read the setting.

  A phone link on a versioned bucket needs `s3:GetObjectVersion` in the bridge's policy, or the page fails to load with an access-denied error; `doctor` needs `s3:GetBucketVersioning` to read the setting.

- [#61](https://github.com/mike-north/agentvox/pull/61) [`2905c72`](https://github.com/mike-north/agentvox/commit/2905c72d1330c85ac212028e89fe311415169b87) Thanks [@mike-north](https://github.com/mike-north)! - The bridge now also listens on a private socket, `~/.agentvox/run/<port>.sock`, in a directory only you can enter, alongside its usual port. Nothing you do changes: every command and the page still use the port. `vox doctor` and the `doctor` tool name both listeners. The bridge now refuses to start, saying why, when `~/.agentvox/run` is not yours and private (`chmod 700 ~/.agentvox/run` fixes it), when the socket path in your home folder is too long for the system, when another Agent Vox already holds that port's socket, or when it can't tell whether one does (it then leaves the socket file alone). On Windows there is no socket, and `vox doctor` says Windows is not supported.

- [#69](https://github.com/mike-north/agentvox/pull/69) [`47d7bd2`](https://github.com/mike-north/agentvox/commit/47d7bd29d88159120674fdc4d906f46facdec54f) Thanks [@mike-north](https://github.com/mike-north)! - Moving a call to another session no longer opens the new call with a false warning, and a request whose session died mid-turn is no longer reported as not received.

  - **Claude was working on a request when you moved the call.** You hang up in one session while Claude works on a spoken request there, then press Call in another session. Before, the new session's band read "Claude didn't receive your last request" before you had said anything, and the companion page said Claude did not receive it and that the new session had never been heard from. Claude had the request and kept working on it. Now the new call shows nothing about it; Claude finishes it in the first session's terminal.
  - **A request had not yet started when you moved the call.** What the new call says depends on where the request was.
    - **Not yet picked up by the first session.** The bridge withdraws it from that session. The band and page say "Claude didn't receive your last request in <first session>", naming the session as the band does elsewhere.
    - **Already handed to the first session.** For example, Claude there was busy, so the request was waiting behind its current work. It stays there and runs after that work. Before, the new call warned that Claude didn't receive it. Now the band and page say plainly, with no warning: "Your last request is still with <first session>: Claude picks it up there after its current work". Its result appears only in that session's terminal.

    Either way, the new call's voice model is told quietly, so it can answer if you ask, and it never offers to report the result on this call. The sign shows on the first call that connects, and clears when that call ends or you make a request in the new session.

  - **The session's process went away while Claude was working on your request.** The band and the page now say your last request "may not have finished", as the voice already did, instead of "didn't receive". That stays after you resume the session.

  **Breaking: update the vox plugin and the bridge together.** The bridge state gains `agent.movedFrom` (with a `status` of `withdrawn` or `handed-over`) and the ending `unfinished`, which `agent.lastEnded` reports and a request in flight is never in. A band older than this bridge refuses any state with a field it doesn't know, so with an older plugin the band shows the bridge as unreachable.

- [#51](https://github.com/mike-north/agentvox/pull/51) [`901297c`](https://github.com/mike-north/agentvox/commit/901297c2627d5cbf1dc57cb43dac9bb38f286118) Thanks [@mike-north](https://github.com/mike-north)! - A `VOX_PORT` that is set to something other than a port is now refused instead of silently replaced by the default port 7331. Falling back could send a spoken reply (or start or reuse a bridge) on the default port, which may be carrying a live call, when you meant another port and mistyped it. `vox say`, the `say` and `doctor` MCP tools, `vox link`, `vox doctor` and the plugin's bridge start now print the same message, saying whether the value is empty, has characters other than digits or is outside 1 to 65535, exit non-zero (the tools return an error) and do nothing else. **Migration:** if `VOX_PORT` is set in your shell, in Claude Code's environment or in your MCP registration, make sure it is a whole number from 1 to 65535, or unset it to use 7331. Only a variable that is unset means 7331: an empty `VOX_PORT=` (for example `VOX_PORT=` left in a shell profile or an MCP registration) is set but names no port, so it is refused with "VOX_PORT is empty".

- [#55](https://github.com/mike-north/agentvox/pull/55) [`d67f260`](https://github.com/mike-north/agentvox/commit/d67f2605001225d4c70f79de549177062d3f1e89) Thanks [@mike-north](https://github.com/mike-north)! - Only the bound session's main agent can speak on a call. Each call now has a reply token, minted
  when the call starts and retired when it ends, is replaced (the phone taking over included) or the
  bridge is bound to another session; binding the same session again keeps it. Every spoken request
  ends with it, and `POST /api/reply-token` gives it to the bound session's plugin. The state a
  client asks for with `x-agentvox-token-generation: 1` carries `call.tokenGeneration`, a count of
  the tokens minted that changes whenever the token does, so the plugin knows a new one is owed. A `say`
  must carry it (`replyToken` on the MCP tool, `--reply-token` on `vox say`); a reply without it, or
  with an old one, is refused with the new `reply-token-refused` outcome (HTTP 403) and is not
  spoken. `say` text that holds a token is refused, so the token is never spoken. It never reaches
  the page or the event log, and every text the bridge sends the voice model (a permission question
  about a `vox say` command, a progress step, the opening of a reply that ended without a `say`)
  shows a token written out literally as `vrt_…`, masked before the text is cut to length, so no
  part of it gets through.

  `say` can no longer carry a phrase the voice agent acts on: text holding "Stopping Claude now",
  "Hanging up" or the pending permission's codeword is refused (`contains-trigger-phrase`), also
  when written with lookalike letters. A reply written in another script, such as Russian, is
  matched letter for letter, and Japanese, Chinese or Korean around a Latin word never stands in
  for its letters, so ordinary text in those languages is not refused. When Claude's turn ends
  without a `say` and the opening of its answer holds such a phrase, the voice agent is told only
  that the answer is in the terminal. A reply that arrives while a permission waits for the user's
  spoken answer is held (`held-for-permission`), up to four, and plays once the question is
  settled; a fifth is refused (`hold-full`). Held replies are dropped, unspoken, when the call ends
  or the bridge is re-bound.

  The voice agent now acts on a spoken request as heard, and asks one short question first only
  when the words seem garbled or cut off, do not fit the conversation, or make no sense for the
  project.

  **Breaking:** an MCP server or `vox` older than this bridge sends no token, so every reply is
  refused while a call is live. An older `vox say` prints the bridge's answer, with the text telling
  the user to update Agent Vox and restart the Claude Code session, and exits 1. Update `vox`, the
  plugin and any registered `vox mcp` together, then restart the session.

- [#47](https://github.com/mike-north/agentvox/pull/47) [`0763428`](https://github.com/mike-north/agentvox/commit/0763428ad29deeaa13015f04c2fb91f28a241ffc) Thanks [@mike-north](https://github.com/mike-north)! - Spoken consent now needs the user's own voice. A permission is approved or denied by voice only
  after the user has spoken since the question was asked, and only by speech that began around or
  after the question and before the voice agent's phrase. Stop and hang-up act only once the user
  has spoken in the call. If the voice agent says an approval phrase on its own, the permission stays
  pending, and the terminal prompt takes over when the hold runs out. Permission codewords are now
  two words ("copper falcon") from a much larger set, never repeated within a call. Tool names and
  commands reach the voice agent bounded, on one line and never beside the codeword; quotation marks
  and the characters of the voice model's control tokens are neutralized, and the user's name is
  quoted wherever it appears in the voice agent's instructions. Where the name goes into text the
  voice agent or Claude reads, its invisible format characters (such as tag characters) are left out,
  except the zero-width joiner and non-joiner; the page shows the name as given.

  **Breaking:** a call's user name (`?user=`, `--user`, `VOX_USER_NAME`) may no longer contain the
  bidirectional controls, the zero-width space, the byte-order mark, brackets, double quotes,
  backticks, backslashes or a vertical bar; the zero-width joiner and non-joiner and the soft hyphen
  stay allowed. Such a name never stops anything: Call, `/agentvox:vox`, `vox start` and a page address
  all go ahead without it, and the call says "the user". `vox start` and `vox link` warn
  "VOX_USER_NAME not used:" (or "--user not used:", or "VOX_USER_NAME in ~/.agentvox/.env not
  used:" for a name from the settings file) with what they found, and `vox doctor` and the
  `doctor` tool report it. Only a `vox link --user` typed with such a name is refused (exit 2). To be
  called by name again, remove those characters from the name in your shell profile or `.env` (for
  example `Robert "Bob" Smith` becomes `Robert Bob Smith`).

- [#38](https://github.com/mike-north/agentvox/pull/38) [`97b5efe`](https://github.com/mike-north/agentvox/commit/97b5efe14a32ef2908e7961e4e7c372f380b126f) Thanks [@mike-north](https://github.com/mike-north)! - Hand each spoken-reply outcome to the bound session's updated vox plugin on its next poll, so the reply can appear in chat. The bridge keeps an uncollected outcome in memory for at most six seconds, hands it over once and then drops it; nothing is written to disk or sent to another session.

- [#44](https://github.com/mike-north/agentvox/pull/44) [`3bc834b`](https://github.com/mike-north/agentvox/commit/3bc834b71009b2f96bf9a3ded3378bffbc865bad) Thanks [@mike-north](https://github.com/mike-north)! - Agent Vox now reads its settings only from `~/.agentvox/.env` and the shell, and no longer from a `.env` in the project you are working in. **Migration:** if your OpenAI key and project live in a project's `.env` (or any parent directory's), move `OPENAI_API_KEY` and `OPENAI_PROJECT_ID` (and `VOX_MAILBOX_BUCKET`, `AWS_REGION`, `VOX_USER_NAME`, `VOX_LOG_TRANSCRIPT`, `VOX_EVENTS_DIR` if you set them) into `~/.agentvox/.env`; `vox doctor` names any project `.env` that holds these settings and is now ignored, even when no bridge is running. Only those settings are read from the file; any other variable you relied on a project `.env` to supply (`AWS_PROFILE`, `AWS_ENDPOINT_URL`, `OPENAI_ORG_ID`, proxy variables) now does nothing from any file and must be exported in the shell. This includes AWS access keys (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`) kept in a project `.env`: they are no longer read, so the phone link fails to authenticate until you put them in the AWS SDK default chain (`~/.aws/credentials`) or export them in the shell. The OpenAI client always talks to OpenAI's own API and ignores `OPENAI_BASE_URL`, even from your shell; routing through a gateway is no longer possible until a gateway setting is added. The programs the bridge runs (`claude`, `tmux`, `ps`, `agtermctl`, `osascript`) get a trimmed environment. `~/.agentvox`, its event log and your settings file are now readable by your account only; ones already on disk are narrowed when the bridge starts (a custom `VOX_EVENTS_DIR` that already exists is left as it is, and only the event files in it are narrowed), and a settings file that other users could read is narrowed with a warning (treat its keys as seen). `VOX_PORT`, when set, must be entirely digits from 1 to 65535, otherwise it is refused (never replaced by the default port). The "can't call" message now says to put missing settings in `~/.agentvox/.env` or the shell.

- [#57](https://github.com/mike-north/agentvox/pull/57) [`585f528`](https://github.com/mike-north/agentvox/commit/585f5286e778619cb4d7bd61824586320c712e90) Thanks [@mike-north](https://github.com/mike-north)! - New command `vox stop` stops the running bridge: it asks the bridge to exit and waits until its port is closed. It refuses while a call is up, starting, placed or ending; `vox stop --hang-up` ends the call first and then stops. If no bridge is running it says so and succeeds. Inside Claude Code's sandbox a refused connection is not taken to mean "not running": `vox stop` exits 1 and says the sandbox is the likely cause, so run it from your own terminal. Once a stop is agreed the bridge refuses new calls ("The bridge is stopping."), so pressing Call in that short window is refused instead of bringing up a call the exit would cut; a phone that opens its link then is told "Agent Vox on the laptop is stopping" and the laptop's call is not moved to it. Use `vox stop` instead of killing whatever listens on the bridge's port, which also ends every Claude Code session connected to it.

### Patch Changes

- [#52](https://github.com/mike-north/agentvox/pull/52) [`373a433`](https://github.com/mike-north/agentvox/commit/373a43355dc4208a3d434b055b5376ff4bb1eaeb) Thanks [@mike-north](https://github.com/mike-north)! - A phone link no longer lets anyone but the phone that joined follow or steer the call. Before, anyone who opened the same link while its page was still served (15 minutes) could read the call's state, including the session's name, folder, id and a held permission question, and could mute or hang up the call until it ended. The call's status and controls now go only to the phone that joined, sealed under a key only its offer carried, and the bridge ignores control writes that do not open under that call's key. About 20 seconds after a phone call ends, or when the bridge is stopped during one, the bridge overwrites the call's status in the bucket with nothing, so the last state can no longer be read through its address, which stays valid for 12 hours. The phone's offer is overwritten as soon as the bridge has read it, so on a bucket without versioning, someone who can read the bucket and holds the link has only the moment before the call is answered. On a versioned bucket, as the setup page recommends, the overwritten objects stay readable as older versions to anyone with `s3:GetObjectVersion` until the lifecycle rule removes them; the setup page's `lifecycle.json` now expires those older versions after a day, so re-apply it if you set up the bucket before. Your own phone's call works as before.

- [#87](https://github.com/mike-north/agentvox/pull/87) [`e14a3c3`](https://github.com/mike-north/agentvox/commit/e14a3c3ce683939259ba9e79e04f233a915806b2) Thanks [@mike-north](https://github.com/mike-north)! - The laptop page now says who ended a call. After you press End it says "You ended the call", after a hang-up from your phone it says "The call was ended from your phone", and when the page holding the call was lost or a phone call could not be set up it says only "Call ended". Before, every hang-up except the voice agent's and a phone taking over read "Disconnected from the terminal", and the event log named the wrong origin for a lost page.

- [#71](https://github.com/mike-north/agentvox/pull/71) [`cbe2f73`](https://github.com/mike-north/agentvox/commit/cbe2f73f4ebee98d217f765012023de67198675d) Thanks [@mike-north](https://github.com/mike-north)! - A call now follows the system's default microphone: putting headphones in mid-call moves the call to their microphone, taking them out moves it back, and the call carries on, muted or not. If the new microphone can't be opened, the call stays on the one it had and the page says so.

- [#117](https://github.com/mike-north/agentvox/pull/117) [`c94bede`](https://github.com/mike-north/agentvox/commit/c94bede9685e31c928c51cfc754b8fbd98b45622) Thanks [@mike-north](https://github.com/mike-north)! - Offer a reply again when a permission question cuts it before its ending can be recognized.

- [#63](https://github.com/mike-north/agentvox/pull/63) [`acc1cf0`](https://github.com/mike-north/agentvox/commit/acc1cf0cee3044dbe98baaf608442946ca70d930) Thanks [@mike-north](https://github.com/mike-north)! - `vox doctor` (and the MCP `doctor` tool) now always report the phone link's bucket when remote links are on: whether it keeps object versions (enabled, suspended or never enabled) and whether the lifecycle rules from the setup page are applied, naming any that are missing. It only reads. If the bridge's AWS policy cannot read a setting, `doctor` says so and names the permission (`s3:GetBucketVersioning`, `s3:GetLifecycleConfiguration`); add the second to the policy on the setup page. Nothing changes in a call.

- [#81](https://github.com/mike-north/agentvox/pull/81) [`83409fb`](https://github.com/mike-north/agentvox/commit/83409fbff2c5368cc8970c39fb3dfdd562c8c08c) Thanks [@mike-north](https://github.com/mike-north)! - The event log now says more about a call that dropped. When the bridge's connection to GPT-Live closes without GPT-Live ending the session, the call-ended entry records the close code, the close reason (at most 123 bytes), how many messages were still unsent and how long the call had been quiet. The companion page on the laptop also reports each change of its voice connection's state (at most 100 are logged per call), so a dropped call's log shows both ends. Nothing about how a call behaves or what the page shows changes.

- [#83](https://github.com/mike-north/agentvox/pull/83) [`675c729`](https://github.com/mike-north/agentvox/commit/675c7297390a9c41d3edca57d8f8674e53ab1ee9) Thanks [@mike-north](https://github.com/mike-north)! - When a call drops, the laptop companion page now offers Start call right there instead of a "Press Call to start again" notice that sent you back to the terminal. The notice screens' icon is now plain decoration rather than a ringed circle that looked like a button.

- [#98](https://github.com/mike-north/agentvox/pull/98) [`fec4d01`](https://github.com/mike-north/agentvox/commit/fec4d01a520f977acf3ef104cfb87ac784393367) Thanks [@mike-north](https://github.com/mike-north)! - A reply Claude gave while a permission question was waiting for your spoken answer is no longer lost when the call drops before it could be spoken. The next call on the same session offers it once, in the same way as a reply the drop cut off: the voice says the call dropped and you may not have heard it, and that it may be out of date. A hang-up, a newer reply from Claude, a switch to another session or ending the conversation still lets it go. What Claude is told when it holds such a reply now says a drop may lead to this offer. The cost: the voice may later say something the terminal already shows.

- [#68](https://github.com/mike-north/agentvox/pull/68) [`fa38b49`](https://github.com/mike-north/agentvox/commit/fa38b4968fb7722837aef29d92cf6ec24673a8df) Thanks [@mike-north](https://github.com/mike-north)! - The voice agent no longer describes how requests reach Claude beyond what the bridge tells it. When a request has to wait behind work in progress, it acknowledges it with one short line in the first person, such as "I'll get to that once I've finished what I'm on", in place of its usual acknowledgement. Asked whether it passes things on right away, it says it is still on earlier work and will start the request once that is done, instead of claiming that every turn goes through as it comes in. A request spoken while Claude runs a turn typed in the terminal is now treated as queued, a request spoken while only a subagent is still at work after the turn ended is no longer treated as queued, and once a queued request starts the voice agent knows it is no longer waiting.

- [#102](https://github.com/mike-north/agentvox/pull/102) [`492e4a9`](https://github.com/mike-north/agentvox/commit/492e4a9094df33a5a89581776316e442ad421f13) Thanks [@mike-north](https://github.com/mike-north)! - When a call drops and the bridge keeps a reply of Claude's to offer on your next call, the bridge now tells the session so. Before, a reply that was held behind a permission question showed "Not spoken (no-live-call)" even though the next call would offer it, and a reply that was sent but left unheard showed nothing after its "sent" line. Now the session gets one further notice for the kept reply. A hang-up, a replacement call or a re-bind still shows "Not spoken (no-live-call)" for a held reply, because those keep nothing.

- [#99](https://github.com/mike-north/agentvox/pull/99) [`ab751ac`](https://github.com/mike-north/agentvox/commit/ab751ac3d7af399e0fea1328d37b554ba9c40f4f) Thanks [@mike-north](https://github.com/mike-north)! - A mute the bridge refuses no longer leaves the mute button syncing forever. The page stops asking, clears the syncing cue and shows the mute state the bridge holds; pressing again tries again. Nothing changes on an ordinary call, and a mute that fails to arrive is still retried.

- [#59](https://github.com/mike-north/agentvox/pull/59) [`868981f`](https://github.com/mike-north/agentvox/commit/868981fb817ebd96f4022994a159b50f78a1867b) Thanks [@mike-north](https://github.com/mike-north)! - By voice, several questions or decisions now come one at a time: the voice agent and Claude say how many there are and name them in one sentence, put the first in that same reply, then one per reply, waiting for your answer each time. The full list stays in the terminal. If you ask for them all at once, you get them all (still no code or long output aloud).

- [#41](https://github.com/mike-north/agentvox/pull/41) [`7fbef56`](https://github.com/mike-north/agentvox/commit/7fbef56fa4288fe8a50435ebaed8104baa6b4730) Thanks [@mike-north](https://github.com/mike-north)! - The companion page no longer starts a call just because it was opened with `?autostart=1`. A local page starts a call only for a placement the bridge is waiting on (pressing Call or running `/agentvox:vox`), so a stale bookmark or a link from another site cannot open the microphone. Phone links are unchanged.

- [#70](https://github.com/mike-north/agentvox/pull/70) [`e68d6b8`](https://github.com/mike-north/agentvox/commit/e68d6b82bbfda2437e0aa6009fd56ca1699e9449) Thanks [@mike-north](https://github.com/mike-north)! - A permission request that arrives while the voice agent is speaking one of Claude's replies now waits for the reply. The voice agent finishes the reply, then asks the permission question; the wait is at most about 20 seconds, and the terminal dialog still shows at once, so you can answer there first. If the question has to cut in anyway (at the 20 second limit, or because the voice agent paused for 1.5 seconds or more mid-reply), the reply is offered again, whole, once, when the permission is settled and before Claude's next reply, so you hear its start twice. That happens only if the voice agent was still telling the reply, having spoken words of it within the last 7.5 seconds. A reply you talked over yourself is not offered again. By a rough estimate from logged calls the voice agent pauses that long in about 1 reply in 3, so a question that arrives mid-reply can often take this path, though not every such pause is a cut. Only the permission question counts as cutting a reply: a reply the voice agent tells in fewer words than Claude wrote is heard, as before. When the question comes within 7.5 seconds of the voice agent's last words of such a shortened reply, before you speak or a newer reply begins, the bridge cannot tell it from a pause and may offer it again; a reply it stopped telling longer ago than that is heard, including when it has spoken only words of its own since. In the logged calls a permission request came during about 1 reply in 70; of those 5, one would be offered again, and it looks like a real cut.

- [#93](https://github.com/mike-north/agentvox/pull/93) [`b96518d`](https://github.com/mike-north/agentvox/commit/b96518d9de088adb5592d38d269728e388b859ea) Thanks [@mike-north](https://github.com/mike-north)! - A phone that no longer holds the call, such as one from an earlier link that is still connected, can no longer end or mute the call the current phone holds. The phone in the call is unaffected, and the page and the terminal can hang up or mute as before.

- [#101](https://github.com/mike-north/agentvox/pull/101) [`93fda65`](https://github.com/mike-north/agentvox/commit/93fda65191acd750154eee3297dd867284e9af2d) Thanks [@mike-north](https://github.com/mike-north)! - A phone whose call has ended on the laptop no longer leaves its mute button syncing forever. The mute press the laptop will never read now ends as refused as soon as the phone sees the call is over, the syncing cue clears and the button shows the laptop's mute state. Nothing changes on an ordinary call.

- [#100](https://github.com/mike-north/agentvox/pull/100) [`cf70bcf`](https://github.com/mike-north/agentvox/commit/cf70bcf1866e9102c42a8fa48c8ff96b4fc93bb8) Thanks [@mike-north](https://github.com/mike-north)! - The voice agent can no longer stop Claude or hang up just because it repeated something you said. When a reply arrives late, is cut off, or is offered again after a dropped call, the voice agent is sent your recent words along with it, and the call after a drop opens with a silent recap of what you said. If those words contained "Stopping Claude now" or "Hanging up" as a sentence of their own, the voice agent could read them back and the bridge would act on them. Now every time either phrase appears in those words, even mid-sentence, it reaches the voice agent as "[the stop phrase]" or "[the hang-up phrase]", and the voice agent is told never to say the phrase in its place. So if it repeats your words, you may hear that name: "I'm hanging up the laundry" comes back as "I'm [the hang-up phrase] the laundry". Your words are passed on unchanged when they hold neither phrase. The recap also leaves out its line of Claude's earlier reply when cutting that line to fit leaves a phrase at its end ("Hanging upstairs" cut to "Hanging up…"); the reply itself is still offered whole. Claude's spoken replies are also now refused when a symbol such as ™ sits between the words of either phrase, as they already were for other spellings.

- [#60](https://github.com/mike-north/agentvox/pull/60) [`2bb2f73`](https://github.com/mike-north/agentvox/commit/2bb2f73f9420d5a2c34a5d612ad71d7d4807fb65) Thanks [@mike-north](https://github.com/mike-north)! - When you move a call to another Claude Code session, that session's next request no longer starts
  with what you and the voice model said while the call served the previous session, and a later
  call's catch-up no longer includes it either. A request you made just before the move is not
  handed to the new session; the voice model tells you it may not have run and offers to send it
  again.

- [#92](https://github.com/mike-north/agentvox/pull/92) [`9abbf84`](https://github.com/mike-north/agentvox/commit/9abbf841ef5ccbf07af19409a50307ef5927960b) Thanks [@mike-north](https://github.com/mike-north)! - When a call drops before the voice agent has said all of Claude's reply, the next call on the same session now offers it. Once the new call is up, the voice agent says that Claude answered your request before the call dropped, gives the whole answer, and skips anything you have changed since. A call counts as dropped when it ended without you or the bridge asking for it: the connection was lost or the voice service ended it, the page holding the call vanished and did not come back within a few seconds, or a phone call could not be set up because the phone never received its answer. A call you hung up, replaced with a new call, or handed off to the phone is not a drop: its unheard reply is not offered again. The reply may be out of date by then, and a long one takes a while to hear at the start of the call. Only the latest unheard reply is offered, and no reply is offered more than twice across calls. Nothing is offered if Claude has sent a newer reply in the meantime, even one sent while no call was up, the bridge was bound to another session, or you ended the conversation.

  A hang-up the voice service never confirmed is no longer shown as a dropped call when its connection closes after the bridge has stopped waiting for it.

- [#60](https://github.com/mike-north/agentvox/pull/60) [`2bb2f73`](https://github.com/mike-north/agentvox/commit/2bb2f73f9420d5a2c34a5d612ad71d7d4807fb65) Thanks [@mike-north](https://github.com/mike-north)! - A spoken request no longer loses its last word to the next one, and no word you say is dropped
  from both or handed over twice: when the voice model hands a request over mid-word, the bridge waits for you to finish
  (at most 1.5 s), and when it hands the same words over twice in one breath, Claude gets them once.
  A request handed over before its words reach the bridge waits for them the same way, so it reaches
  Claude with your words rather than being taken for the request already running; if no words
  arrive, the voice model asks you to say it again.
  A reply Claude wrote before it heard your newer request reaches the voice model marked as possibly
  out of date, so it says only what still applies. A reply the voice model accepted while you were
  talking but never said is offered to it once more after you stop, unless Claude has sent a newer
  reply for that request since.

- [#88](https://github.com/mike-north/agentvox/pull/88) [`aadffb7`](https://github.com/mike-north/agentvox/commit/aadffb74b1c4d912dc1145ffaf1733dffffbf227) Thanks [@mike-north](https://github.com/mike-north)! - A spoken reply made only of words the user had just said, such as "CI passed on the branch." after "push the branch" and "did CI pass too?", is now offered to the voice model a second time when nothing it says afterwards can be told apart from the user's own words. Before, a restatement of the question could count as the reply being heard, so the reply was never offered again. In this rare case the reply may now be heard twice instead of never.

- [#104](https://github.com/mike-north/agentvox/pull/104) [`44c13de`](https://github.com/mike-north/agentvox/commit/44c13de94dc174c91ca1f0f76771a6e54e8c71d4) Thanks [@mike-north](https://github.com/mike-north)! - The voice agent can no longer stop Claude, hang up or answer a permission question just because it read out a note about the terminal side. When Claude Code refuses a spoken request, the voice agent tells you why in the session's own words; when a request or a stop cannot reach the session, it tells you the error; and a permission question names the action Claude wants to take. If that text contained "Stopping Claude now" or "Hanging up" as a sentence of its own (a refusal reason quoting your request, say), the voice agent read it out and the bridge acted on it. Now every time either phrase appears in such text, even mid-sentence, it reaches the voice agent as "[the stop phrase]" or "[the hang-up phrase]", as your own words already do; the same holds for the silent notes about Claude's latest step and about another session's request, for the session name and folder the voice agent is told at the start of a call, and for your name, should it spell either phrase. While a permission question waits, the same goes for its approval and denial phrases, which reach the voice agent as "[the approval phrase]" and "[the denial phrase]" in any such note, and the question's one-time phrases are chosen so that the action it names never contains them. Text with neither phrase reads as before, except that a refusal reason, an error, and the session name and folder now have their quotation marks and line breaks flattened, as the other notes already did, and the session name and folder are kept to a bounded length.

- [#67](https://github.com/mike-north/agentvox/pull/67) [`9d57356`](https://github.com/mike-north/agentvox/commit/9d573567556e998b0bec57cf15eb7ec89e0ec025) Thanks [@mike-north](https://github.com/mike-north)! - Tell Claude to run `vox say` as the only command in its Bash call, with any value it needs fetched in an earlier call and written into the text. A command composed with other parts waits at a permission prompt, and the reply is never spoken, when any other part of it is not allowed (an `echo $b`, a `VOX_PORT=` prefix); with Claude Code's sandbox on, a composed command also stays sandboxed and cannot reach the bridge.

- [#106](https://github.com/mike-north/agentvox/pull/106) [`93e8644`](https://github.com/mike-north/agentvox/commit/93e8644a085f4b8c1e2ff5e4954384170bb47e98) Thanks [@mike-north](https://github.com/mike-north)! - A permission question's one-time approval and denial phrases are never ones the voice agent has already been shown earlier in the same call, in a note about the terminal side, one of Claude's replies, or the session name and folder it was told at the start. Before, a note sent earlier in the call could happen to hold the phrase a later question used, and if the voice agent read that note back while you were talking during the question, it could approve or deny the permission. Nothing you hear changes.

- [#42](https://github.com/mike-north/agentvox/pull/42) [`f91517a`](https://github.com/mike-north/agentvox/commit/f91517ae22bd2f5b55785253cc556e0bf04dd3fb) Thanks [@mike-north](https://github.com/mike-north)! - `vox say` and the plugin's bridge starter now accept `VOX_PORT` only as a whole number from 1 to 65535; any other value (a host, a path, a sign or spaces) means the default port 7331, so a hostile environment can no longer send spoken text to another host. The starter also keeps `~/.agentvox` private to you (mode 0700) and `server.log` readable only by you (mode 0600), tightening copies an earlier version left open.

- [#77](https://github.com/mike-north/agentvox/pull/77) [`1307dce`](https://github.com/mike-north/agentvox/commit/1307dce779bc36700b06c6da54575c3608382eea) Thanks [@mike-north](https://github.com/mike-north)! - When a call's microphone is lost (the device in use goes away and no other can be opened), the voice now finishes the sentence it is saying, then says so once, aloud: "I've lost your microphone." You hear it even if you are not looking at the page, on the laptop or on the phone, muted or not. A microphone that only could not be switched, while the old one still works, stays a note on the page.

- [#64](https://github.com/mike-north/agentvox/pull/64) [`b468e69`](https://github.com/mike-north/agentvox/commit/b468e69b3b341c53fba0f6e9d91e9f2c5ea13c50) Thanks [@mike-north](https://github.com/mike-north)! - When the bridge stops, it now stops any command it still has running, such as a `claude agents` session lookup, and waits for it to exit. Nothing the bridge started keeps running, or writes your Claude Code state, after the bridge has gone.

- [#50](https://github.com/mike-north/agentvox/pull/50) [`d371368`](https://github.com/mike-north/agentvox/commit/d3713681d0ccefbdb5545b67524bdab36186e76d) Thanks [@mike-north](https://github.com/mike-north)! - `vox say` run from Claude Code's sandbox no longer tells Claude that Agent Vox is not running when the sandbox is what refused the connection. It says the sandbox is the likely cause and gives the fix (`"sandbox": {"excludedCommands": ["vox say *", "vox doctor"]}` with the `Bash(vox say:*)` and `Bash(vox doctor:*)` allow rules in Claude Code user settings, which covers only a bare `vox say "<text>"` command, or the MCP tool). Outside the sandbox the message is unchanged.

  `vox doctor` and the MCP `doctor` tool now say when Claude Code's sandbox is on for the command (it can refuse the connection to a running bridge; when it could not connect, its first line says the sandbox is the likely cause rather than that the bridge is not running) and when `curl` is missing from the command's `PATH`.

## 0.4.0

### Minor Changes

- [#37](https://github.com/mike-north/agentvox/pull/37) [`65dd1be`](https://github.com/mike-north/agentvox/commit/65dd1be8231c5b20e8f2fab96e259814e5ddf187) Thanks [@mike-north](https://github.com/mike-north)! - Cancel an unused phone link from its own band row: **Cancel link** on desktop and ❌ in the terminal. The phone sees a sealed cancellation notice and asks for a fresh link. If storage fails, the link remains disabled locally and the band reports that the phone could not be told.

### Patch Changes

- [#33](https://github.com/mike-north/agentvox/pull/33) [`ebbc045`](https://github.com/mike-north/agentvox/commit/ebbc045179a3526610aba8577aad9c108aa9cbcc) Thanks [@mike-north](https://github.com/mike-north)! - The call page shows the active microphone and the browser-reported output device, updating as devices change. Output routes the browser cannot identify read “System default”; device names stay on the page.

- [#35](https://github.com/mike-north/agentvox/pull/35) [`37c59c4`](https://github.com/mike-north/agentvox/commit/37c59c433e9ea0ff92b5523c709ab8fe1e185500) Thanks [@mike-north](https://github.com/mike-north)! - The companion page no longer flags the Claude session as a problem at the start of a call. Hooks
  fire only when Claude does something, so none arriving before you have asked anything is normal:
  the session now reads as connected. The page still warns at once when the session can no longer be
  reached, and warns that it has never been heard from once it has taken up a spoken request, or a
  request failed to reach it, with no hook ever arriving.

- [#31](https://github.com/mike-north/agentvox/pull/31) [`18a9914`](https://github.com/mike-north/agentvox/commit/18a9914f129ad7211cb653d6c6f775317d2ef0eb) Thanks [@mike-north](https://github.com/mike-north)! - Keep CLI help and usage errors responsive when macOS reduces pipe capacity under Bash. Help uses Bash's built-in output without changing its text or requiring a shell configuration change.

- [#32](https://github.com/mike-north/agentvox/pull/32) [`73ef06a`](https://github.com/mike-north/agentvox/commit/73ef06ab4748928dc1d4a710b4f3421cc38cf5a8) Thanks [@mike-north](https://github.com/mike-north)! - Keep the compiled package version in CLI, MCP and bridge health reports when a checkout's manifest changes without rebuilding. Health and both doctor surfaces report when the bridge build and its adjacent source package have different versions.

## 0.3.1

### Patch Changes

- [#30](https://github.com/mike-north/agentvox/pull/30) [`b961b66`](https://github.com/mike-north/agentvox/commit/b961b661967efeef3940565e909eae140a1ec68f) Thanks [@mike-north](https://github.com/mike-north)! - Rejoining a call quietly restores known turn and request facts for catch-up when asked, without promising a later spoken result or treating an ended turn as task success. Agent-result quotations use only earlier accepted `say` text; replies rejected while the call was down are not stored or replayed.

## 0.3.0

### Minor Changes

- [`f493ccd`](https://github.com/mike-north/agentvox/commit/f493ccd6b95e6785f3046c3bfef5dba31d926d99) Thanks [@mike-north](https://github.com/mike-north)! - Added matching `vox doctor` and MCP `doctor` diagnostics, which report the running bridge from the shared surface snapshot without printing secrets.

- [`2312e94`](https://github.com/mike-north/agentvox/commit/2312e94476e3e30fc74ecdcfaae6e9185905ef48) Thanks [@mike-north](https://github.com/mike-north)! - The bridge records a structured event log, one JSON event per line, in `~/.agentvox/events/`, kept for 14 days. Each event carries the ids of the session, call and spoken request it concerns, and the terminal's log lines now name each event's kind.

- [#16](https://github.com/mike-north/agentvox/pull/16) [`7606aca`](https://github.com/mike-north/agentvox/commit/7606aca857d9e576d33e016c2ac3667666ee1677) Thanks [@mike-north](https://github.com/mike-north)! - A call is placed from a session with the new `call.place` command, which the bridge decides in one step: it binds that session and waits for the companion page to start the call, says the call is already there, or, when a call is up or starting in another session, changes nothing and names that session and whether the call is on the laptop or the phone, so the band can ask first. Only the band's own yes hangs that call up; nothing on the voice side can. A `session.bind` no longer moves a call that is up or starting in another session; it is refused with a message saying to hang up first. The bridge state now says when a placed call is waiting for its page (and when no page started it within 30 seconds), and which `.env` settings a call needs are missing, by name only. When a setting is missing, or OpenAI refused the last start over the key or project (401 or 403), the next Call with no call up (from a session or on the page) reads `.env` again, so adding or correcting it and pressing Call again is enough: no restart. `.env` is not read on any other press, nor under a call in progress. The refusals for a wrong key (401) and project (403) now end "then press Call again". A refused call says what is still missing and ends "then press Call again"; the event log records each re-read, why it happened and the names still missing, never a value. An open companion page starts a call placed from a session without another click on the page (the browser may still ask once for the microphone). The page no longer says "bridge": it speaks of your laptop and of Agent Vox.

- [`8c0ed9c`](https://github.com/mike-north/agentvox/commit/8c0ed9c53b5bb2c47fabe32fd5156e82a0ff43ac) Thanks [@mike-north](https://github.com/mike-north)! - The companion page talks to the bridge over one WebSocket. Mute acts on the microphone at once, in both directions, and never reverts; the button shows a syncing cue until the bridge has recorded it. A mute set elsewhere (the band) reaches the page through the bridge. A remote link is shown only on the page that made it; after a reload the page offers a new one.

- [`89b0ed8`](https://github.com/mike-north/agentvox/commit/89b0ed88f57be1bba7a4eed675b89db77b752a65) Thanks [@mike-north](https://github.com/mike-north)! - Phone links use a new format. Only the phone that opened a link can read the laptop's answer to it, and a second phone opening a link that is already in use is told so ("This link is already in use on another phone. Ask for a new link on the laptop."). During a phone call, the phone's mute button works like the laptop page's: it mutes at once and shows a syncing cue until the laptop has recorded it, and the phone's End button now ends the call on the laptop too. A phone link minted by an earlier version stops working after the upgrade; mint a fresh one.

- [`51b3637`](https://github.com/mike-north/agentvox/commit/51b36379b57c523e08daa06a2eba76f89e4cba52) Thanks [@mike-north](https://github.com/mike-north)! - A second spoken request now queues behind the first instead of replacing it. Each request is confirmed, answered or reported lost on its own.

- [`efed0cb`](https://github.com/mike-north/agentvox/commit/efed0cbd4c8a2e19ebe82313d93d3550e735f614) Thanks [@mike-north](https://github.com/mike-north)! - The companion page now shows whether a spoken request is being sent, waiting for Claude, in progress or not received.

- [`31ffcbb`](https://github.com/mike-north/agentvox/commit/31ffcbbb88f0d884f3b8b9a9cc3a493086959a96) Thanks [@mike-north](https://github.com/mike-north)! - Removed the old state, mute, hang-up, focus and bind routes. Surface callers use `/api/surface/snapshot` and surface commands.

- [`c3477d0`](https://github.com/mike-north/agentvox/commit/c3477d0929c3e575cb07fa65251828a51c0fbdf2) Thanks [@mike-north](https://github.com/mike-north)! - Removed the page's old routes `/api/events`, `/api/session`, `/api/conversation/end` and `/api/mailbox/link`; the page uses the bridge's WebSocket. `/api/state` no longer carries the remote link.

- [`4e87b6d`](https://github.com/mike-north/agentvox/commit/4e87b6ddf9bd20299babea60772353f0a19aef02) Thanks [@mike-north](https://github.com/mike-north)! - Added `vox link`, which mints a link for one phone call through the running bridge and prints it with its expiry, as the page's "New remote link" button does. `vox link --user <name>` (or `VOX_USER_NAME`) names you on the phone.

### Patch Changes

- [`371025a`](https://github.com/mike-north/agentvox/commit/371025aa1b1e7fb981e9c1cbc8ef7b2d94b8f2da) Thanks [@mike-north](https://github.com/mike-north)! - The bridge now speaks only for the session it is bound to. A `say` from any other Claude Code session on the machine is no longer read into your call; the MCP tool and `vox say` both answer that session with a "Not spoken" result instead (exit status 0, not an error). When the bridge could not learn the bound session's id, it adopts one only from a hook in that session's working directory, so an unrelated session elsewhere can no longer take over the call's narration and permission prompts. Starting a second call while the first is still connecting (a reloaded page, two tabs, a phone link) no longer leaves the first GPT-Live session running in the background: the later start replaces it.

- [#22](https://github.com/mike-north/agentvox/pull/22) [`562b04f`](https://github.com/mike-north/agentvox/commit/562b04fa7bb5dc262c643470f87ffeea2fc86ab6) Thanks [@mike-north](https://github.com/mike-north)! - A voiced Claude Code session resumed with `claude --resume` can reconnect through its new message socket without restarting the bridge. Only the bound session is followed; a session that has ended still shows as disconnected after a lookup, including when its replacement socket disappears during reconnection.

- [#20](https://github.com/mike-north/agentvox/pull/20) [`e46c16b`](https://github.com/mike-north/agentvox/commit/e46c16ba482a5cd98339bb125bba1ff2a721eec1) Thanks [@mike-north](https://github.com/mike-north)! - Show a warning when a call drops, with the reason and how to call again, instead of silently returning to ready. Keep the warning in every session's band until the next call action, and leave the companion page open to explain the drop.

- [`8ead0e1`](https://github.com/mike-north/agentvox/commit/8ead0e17d8265f3c5882276767f2c59108e52d5a) Thanks [@mike-north](https://github.com/mike-north)! - The bridge now refuses every request a browser page on another site sends, hook endpoints included (they previously accepted a cross-site `text/plain` post), and caps request bodies at 8 MiB so no caller can make it buffer an unbounded upload. A body over the cap is discarded as it arrives and answered with 413, except on the hook endpoints, which acknowledge it with `{}` as they do any payload they cannot use, so an oversized hook payload is logged and lost rather than surfaced to the session as an error.

- [`d3df42f`](https://github.com/mike-north/agentvox/commit/d3df42f9ef7886834e034842670fda1a8a9d1ec2) Thanks [@mike-north](https://github.com/mike-north)! - `vox doctor` and the MCP `doctor` tool now work against a bridge newer than the installed `vox`: they accept snapshot fields they do not know and name them (never their values), report the bridge's version, and say when it is newer and `vox` should be updated, instead of failing with "not a state snapshot".

- [#25](https://github.com/mike-north/agentvox/pull/25) [`1e2073c`](https://github.com/mike-north/agentvox/commit/1e2073c268359d81b52bdb3a3540e0bd897167b8) Thanks [@mike-north](https://github.com/mike-north)! - Record diagnostic warning events for six lexical outcome terms in generated voice output while a request is in flight before its first attributed `say`. These text-free candidates can include negations, quotations, unrelated speech and relayed words; they measure vocabulary and observed timing, not semantic success claims or audible playback, and do not change voice behavior.

- [#13](https://github.com/mike-north/agentvox/pull/13) [`cbd355c`](https://github.com/mike-north/agentvox/commit/cbd355c31ecd93a98c4666867a749a3248c0c0f9) Thanks [@mike-north](https://github.com/mike-north)! - A spoken request no longer leaves out a voice-agent line that restates the agent's spoken reply but changes it, such as a negated proposal, a different number or a different name, so the user's answer to that line reaches the agent with the line it answers. Only a line that adds nothing to what the agent said is left out, so requests may carry a little more of the voice agent's wording than before.

- [#15](https://github.com/mike-north/agentvox/pull/15) [`0a48f10`](https://github.com/mike-north/agentvox/commit/0a48f100a6800926ec4892c7a4eeadcdf260a107) Thanks [@mike-north](https://github.com/mike-north)! - The voice model no longer says work is finished before Claude reports it. Its acknowledgement is now about starting on the request ("On it", "Let me write that down"), not an outcome such as "done", "noted" or "locked in", including for decisions it hands to the terminal. Progress notes are marked as steps, Claude's own reply is relayed in the tense and certainty Claude used, and the voice model is now told when Claude's turn on a request has ended, so it can say truthfully whether the work is finished.

- [`b8cd8eb`](https://github.com/mike-north/agentvox/commit/b8cd8ebce0acb2a8440b16c5500051cb0320e6a2) Thanks [@mike-north](https://github.com/mike-north)! - `vox --help` and `vox --version` no longer load the bridge and the SDKs behind it, so they answer in half the time.

- [#19](https://github.com/mike-north/agentvox/pull/19) [`1e18d03`](https://github.com/mike-north/agentvox/commit/1e18d03a0a46c1d140fb4b9ef57cc0248b933691) Thanks [@mike-north](https://github.com/mike-north)! - `say` and `vox say` report when no live call accepts a reply and direct the agent to answer in the terminal without retrying. Dropped replies no longer count as spoken summaries in the request log.

- [`968d3a8`](https://github.com/mike-north/agentvox/commit/968d3a8a8c47dca6816b3a10acabe1d9029f4987) Thanks [@mike-north](https://github.com/mike-north)! - The bridge log now dates every line with the full UTC instant and records each hop of a spoken request: how long the handover took, whether the request was offered to the session's plugin or posted to its inbox socket (with the bytes the socket accepted), when the plugin attached and claimed it, which report confirmed it entered the session and how long after the handover, each confirmation window renewed while the session was mid-turn, a busy session going silent for too long, refusals, withdrawals (including on a re-bind or when the session goes away), a request left unfollowed when the call ends, and confirmations that arrived after the bridge gave up. It also records every note and spoken reply sent to the voice model, a `say` that belongs to an earlier turn, the tools Claude used, whether its turn ended with or without a spoken summary, permission requests with their expiry, withdrawal and release to the terminal (by id only; the approval codeword is never logged), a delegation superseded or left open when the call ended, voice session start-up timing, the first hook from the bound session, pages connecting to and leaving the event stream, and each request refused for a non-loopback Host, a cross-site Origin or an oversized body (without any of the body).

- [`5102b62`](https://github.com/mike-north/agentvox/commit/5102b62a71eefa0d978ca23badf5d4888ca6e567) Thanks [@mike-north](https://github.com/mike-north)! - The package README now offers an explicit choice between the MCP `say` tool and `vox say`, with the exact permission rule for each, says how to check the install without an OpenAI key, and states that the bridge needs a running Claude Code session.

- [#17](https://github.com/mike-north/agentvox/pull/17) [`d132940`](https://github.com/mike-north/agentvox/commit/d1329400b4b5eba7ca46b34132fa3200ad53358a) Thanks [@mike-north](https://github.com/mike-north)! - A call that OpenAI refuses to start now says why in Agent Vox's own words, from the HTTP status alone (for example "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again."), instead of relaying OpenAI's error text, which echoed a masked form of the API key onto the page. The event log records the status, not OpenAI's text, and its redaction now also removes masked keys; voice errors during a call reach the page with the same redaction.

- [`6ef0632`](https://github.com/mike-north/agentvox/commit/6ef06328293805b6111b57afd606516cb9a651ec) Thanks [@mike-north](https://github.com/mike-north)! - A permission prompt is only held for a voice answer while one can be given. With no call up, after the call ends or after a re-bind, the prompt goes straight to Claude's terminal. If you answer it in the terminal first, the voice agent stops offering the spoken approval. Hook requests whose body is not valid JSON are now acknowledged instead of failing with a 400 that Claude Code would report as a hook error.

- [`a2d5058`](https://github.com/mike-north/agentvox/commit/a2d50584a318801b0048ed4cfe23559f874c0828) Thanks [@mike-north](https://github.com/mike-north)! - The README gives paste-ready settings JSON for both permission rules, with how to merge it into an existing file, and explains how `VOX_PORT` reaches Claude Code (the launching shell or settings `env`) and why `VOX_PORT=… vox say` does not match `Bash(vox say:*)`.

- [#24](https://github.com/mike-north/agentvox/pull/24) [`c2b72a2`](https://github.com/mike-north/agentvox/commit/c2b72a20a4b18b1716df34ad94b3c5997346c3fe) Thanks [@mike-north](https://github.com/mike-north)! - Use Agent Vox's name instead of "voice bridge" in `vox say`, `vox doctor`, and `vox link` failure messages and their MCP equivalents. Recovery advice and command outcomes are unchanged.

- [`c08453c`](https://github.com/mike-north/agentvox/commit/c08453c10f18e273789f73ddf0ebf20a8c55d0eb) Thanks [@mike-north](https://github.com/mike-north)! - Opening the phone card on the companion page now makes a remote link straight away, so its QR code shows without pressing New link.

- [#23](https://github.com/mike-north/agentvox/pull/23) [`fed14d2`](https://github.com/mike-north/agentvox/commit/fed14d2e2f44c45c26c677275252493a72241b89) Thanks [@mike-north](https://github.com/mike-north)! - Instruct the voice model to treat tool progress as silent background and describe the latest reported step only when asked, without presenting it as a finished result. This relies on the model following the instructions; progress notes still enter its context at the same rate.

- [`6ef0632`](https://github.com/mike-north/agentvox/commit/6ef06328293805b6111b57afd606516cb9a651ec) Thanks [@mike-north](https://github.com/mike-north)! - The bridge no longer loses or misreports spoken requests in several edge cases. A spoken reply from Claude's previous turn no longer counts as proof that a new request arrived, a request the session takes up within a second of being handed over is no longer reported as lost, and after an interrupt, a re-bind or a session that exits, an unconfirmed request is reported lost instead of waiting forever. Stopping Claude by voice withdraws a request it has not picked up yet, and an empty delegation no longer leaves Claude shown as working.

- [`d1cbe48`](https://github.com/mike-north/agentvox/commit/d1cbe4827343d15c8e4ae15c7ba3b4a6df70d020) Thanks [@mike-north](https://github.com/mike-north)! - `vox say` now checks its text against the `say` tool's schema before sending it, so over-long text is refused (exit status 2, "say text is N characters; the limit is 400") even when no bridge is running, exactly as the MCP tool refuses it. Both count the limit in Unicode code points and give the same wording, and the bridge no longer answers with raw validation text. `vox say --unknown` shows the say usage, `vox say --help` says the no-argument form reads stdin until end of file, and `vox probe --help` has its own page saying what probe posts, that it needs a running session, and what it prints.

- [#10](https://github.com/mike-north/agentvox/pull/10) [`ccf15df`](https://github.com/mike-north/agentvox/commit/ccf15dfc58612361befb390ed2f7ff7202a612a1) Thanks [@mike-north](https://github.com/mike-north)! - A reply the voice model cannot take in one piece is now refused when Claude sends it, with a message telling Claude to shorten it or keep the detail in the terminal. Before, text that is long in tokens but short in characters (a run of digits or punctuation, or long non-English or emoji text) was reported as sent and then silently dropped, so you heard nothing. Ordinary English up to 900 characters is unaffected.

- [#9](https://github.com/mike-north/agentvox/pull/9) [`a919844`](https://github.com/mike-north/agentvox/commit/a919844218130ef63f27f64d2b51f719ca211765) Thanks [@mike-north](https://github.com/mike-north)! - Claude can now speak up to six sentences (900 characters) in one reply instead of two (400). The guidance is to keep replies short, go longer only when it earns its place, and explain a choice or question aloud rather than pointing at the terminal. Code, paths, lists and long output are still never spoken.

- [`23bf675`](https://github.com/mike-north/agentvox/commit/23bf67599d5fa0964c23110668a8c83a3133df64) Thanks [@mike-north](https://github.com/mike-north)! - The event log also records hook arrivals from sessions the bridge is not bound to, `say` receipts, what the voice model said, and which command a voice model error answered.

- [`ed60529`](https://github.com/mike-north/agentvox/commit/ed60529b15224ad8bf24c94a531fd4e239ff0ed2) Thanks [@mike-north](https://github.com/mike-north)! - When a permission is answered in Claude Code's terminal before anyone answers it by voice, the voice now stops offering the approval phrase as soon as the approved call runs. Before, it kept offering the phrase until the 60-second hold ran out, because Claude Code keeps the permission hook open after a terminal answer.

- [`1803186`](https://github.com/mike-north/agentvox/commit/1803186145c53ed74ac436c1f62f7c8ddd301b40) Thanks [@mike-north](https://github.com/mike-north)! - The voice model now hands decisions to the terminal. When a conversation settles a decision, preference, requirement or design direction, including when the voice model agrees with the user, it delegates so the coding agent hears it; it no longer says "agreed" or "noted" without delegating. The `voice-etiquette` skill covers requests that record a decision rather than ask for work.

- [#7](https://github.com/mike-north/agentvox/pull/7) [`37efbf4`](https://github.com/mike-north/agentvox/commit/37efbf4d3d1e2f7083defc6b2fb26b49159a9844) Thanks [@mike-north](https://github.com/mike-north)! - A spoken request now reaches the agent with the voice agent's follow-up questions, each placed just before the user's answer and labelled by speaker, so answers no longer arrive without the question they answer. Backchannel filler and the voice agent repeating the agent's own spoken replies are left out, and the added text is kept short. A request with no follow-ups reads exactly as before.

- [`12fa402`](https://github.com/mike-north/agentvox/commit/12fa402a0de663f0af68d39124345f7865a79367) Thanks [@mike-north](https://github.com/mike-north)! - `vox say --help` and `vox mcp --help` now print help instead of speaking "--help" or starting the server, and `vox say` rejects unknown options (use `--` before text that starts with a dash). When no bridge is running, `vox say` and the `say` tool name the port they tried and the `/agentvox:vox` command. `vox start` explains that it needs a running Claude Code session and how to start one, instead of only suggesting `--session`. `vox mcp --help` shows how to register the server for another port, and `vox start --help` notes that the plugin's hooks report only to port 7331.

## 0.2.0

### Minor Changes

- [`1a298cc`](https://github.com/mike-north/agentvox/commit/1a298cc8ba96932a8c310c452fd1ee7ae20f4893) Thanks [@mike-north](https://github.com/mike-north)! - Spoken requests now reach a session that is sitting idle, including in the Claude Code desktop app, and are never lost without anyone hearing about it. When the vox plugin is polling, the bridge hands each request to the plugin through the new `/api/requests/claim`, `/api/requests/delivered` and `/api/requests/dropped` routes, instead of posting it to the inbox socket. Each request travels by exactly one path. The bridge also listens on `/hooks/user-prompt-submit` to confirm that a request entered the session. If no confirmation comes within ten seconds of idle time, the voice agent tells you the request was not received and offers to try again.

- [`1914114`](https://github.com/mike-north/agentvox/commit/1914114d39faf7e6dd6692111236e1222168f74b) Thanks [@mike-north](https://github.com/mike-north)! - The voice agent now calls you by the name in the companion page's address (`?user=<name>`), per call, and says "the user" when there is none; the built-in default name is gone. `vox start --user <name>` and `VOX_USER_NAME` now only add `?user=<name>` to the page `vox start` opens, and a phone link minted from a named page addresses the same person. If you relied on the old default, pass `--user` or set `VOX_USER_NAME`.

- [`bd718ba`](https://github.com/mike-north/agentvox/commit/bd718ba7be89dc48296d4d66c5479a471a652206) Thanks [@mike-north](https://github.com/mike-north)! - The companion page's session icon now turns to a warning that reads "disconnected" when the bound Claude Code session exits, instead of staying "connected" until the bridge restarts, and the thinking wheel stops turning for a session that is gone. The bridge rechecks the bound session every few seconds and reports it as `sessionReachable` in `/api/state` and the page's status events.

### Patch Changes

- [`8c81eef`](https://github.com/mike-north/agentvox/commit/8c81eef78b7c4dcaeeb2d693c141c9beb9a214b0) Thanks [@mike-north](https://github.com/mike-north)! - Add a README to the npm package page.
