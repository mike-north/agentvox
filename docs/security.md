<!-- The detailed safety properties of Agent Vox. The README summarises them. -->

# Privacy and safety in detail

The [README](../README.md#security-model) gives the overview. This page lists each property and its limits.
The phone link has its own threat model in [phone-link.md](phone-link.md).

- **Local only.** The bridge listens on `127.0.0.1` and rejects any request whose `Host` is not a
  loopback name, which blocks DNS-rebinding attacks from web pages you happen to visit.
- **Your keys stay on your machine.** The bridge makes the OpenAI call that starts a session and
  keeps the API key and project ID off the browser page. The storage secret access key stays with
  the bridge too. See [what the phone link carries](phone-link.md#security-model).
- **`~/.agentvox/.env` is a trust root.** Whoever can write it already decides where phone calls
  go through `VOX_MAILBOX_BUCKET`. A bucket they control can accept your writes and serve the
  phone page. Restricting `VOX_MAILBOX_ENDPOINT` separately would leave that authority in place.
  Mode bits cannot show who has write access through an ACL or who wrote the file earlier.
  Keep the file and any symlink target under your control.
- **Permissions need a spoken, explicit answer.** Each permission request gets a one-time
  codeword. The bridge acts only when the voice model's own speech contains exactly
  "Approving" or "Denying" followed by that codeword, as a sentence on its own. Your raw words are
  never parsed to approve anything, a stale or mismatched codeword does nothing, and the model is
  instructed never to approve on its own. If nobody answers within a minute, the request falls
  through to the normal prompt in the terminal. The same rule governs "stop" and "hang up",
  which are triggered only by the model saying "Stopping Claude now" and "Hanging up".
- **What OpenAI sees.** OpenAI receives WebRTC audio, session setup details such as the session
  label and working directory, short progress and permission notes, `say` replies, and any short
  excerpt of a terminal reply used to answer a spoken request. A resumed call can also receive
  recent spoken user turns and call history as background.
- **Work context at call setup.** While the bridge is bound to a session, it collects limited
  work context in memory, including after a hang-up, and sends it to OpenAI in the initial
  instructions of the next call. **End conversation** discards that context, and the bridge collects
  none until the next call starts. By default this holds only an excerpt of the latest substantive
  request made by voice, up to three recent accepted `say` reports, a possible question from the
  latest report, and whether a permission is waiting, without saying what it is for. Prompts typed
  in the terminal, tool steps and terminal replies are not collected for it.
- **Terminal work is opt-in.** With `VOX_BRIEF_TERMINAL_WORK=on`, the brief can also hold an
  excerpt of the latest typed prompt, a short tool-step description (including steps in typed
  turns) and its age, a possible question from the terminal's final reply, and whether the session
  was last seen busy or idle. Tool-step descriptions can include a command, file name, or search.
  Any value other than `on` leaves this off.
- **What the setting does not change.** Permission questions work the same either way: during a
  call, a permission request is described to the voice model so you can answer it aloud, including
  one raised by a turn you typed.
- **Limits of redaction.** The bridge redacts recognized credential formats before taking excerpts.
  Other sensitive words in those excerpts can still reach OpenAI. A permission question is not
  redacted, apart from reply tokens: it carries the start of the command as Claude wrote it, any
  credential included. For a shell command that is at most the first 60 characters, while your
  approval covers the whole command, so check the terminal before you approve a long one.
  A still-bound shell session carries its brief into a phone handover or same-caller recovery
  after a drop. After an ordinary hang-up the next shell call starts without a brief.
- **The browser can only do a little.** Over its connection the page can end the call and mute its
  own microphone. Everything that steers the voice model goes through the bridge.
- **Hooks run wherever the plugin is enabled, and are harmless.** The plugin's hooks fire in every
  Claude Code session where it is enabled (with a user-scope install, every session of yours); the
  bridge ignores every session except the one it is bound to.
- **Hooks reach the bridge with Claude Code's sandbox on.** The plugin's hooks run outside the
  sandbox that confines Claude's Bash tool, so enabling `sandbox` in your Claude Code settings,
  including with no allowed network domains and local port binding off, does not stop permission
  relay, stop reports or progress from reaching the bridge. Checked on macOS (Seatbelt) with Claude
  Code 2.1.322; Linux's bubblewrap sandbox was not tested.
