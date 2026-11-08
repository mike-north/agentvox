# Companion page redesign: brief

A brief for whoever designs the next companion page. It states what the page is for and what it
must not become; the visual design is theirs.

## What the page is now

The page is the microphone and speaker for a voice call to a Claude Code session, nothing more.
The terminal mod (a one-line bar above the Claude Code prompt) already carries the controls
(open page, mute, disconnect) and the state (connecting, listening, working, waiting for a
permission answer). After the "spoken requests as styled lines" change, the Claude Code chat
itself is the transcript. The page therefore no longer needs a control row, a chip row, a
whiteboard, a log panel, or a transcript panel by default.

The same page is served two ways: locally by the bridge on the laptop, and as a single
self-contained HTML object a phone opens from a disposable link (the S3 mailbox design). The
phone copy has no link back to the bridge; it knows only what the WebRTC data channel tells it.

## What it must do

1. **Carry audio.** Microphone in, model voice out, with the browser's autoplay rules satisfied
   by one tap when needed. Nothing on the page may get in the way of that.
2. **Show the pipeline.** A row of small nodes, read left to right like a network diagnostic:
   - microphone (permission granted, capturing)
   - voice model (WebRTC peer connected, session started)
   - laptop bridge (only known on the local page: event stream alive; on the phone this node
     reads as "unknown" rather than "down")
   - Claude session (bound and reachable; local page only, same caveat). It warns at once when
     the session is no longer reachable. Hooks fire only when Claude does something, so none
     arriving at the start of a call is normal and reads as on; the missing-hooks warning comes
     only once the session has taken up a spoken request, or a request ended undelivered, and
     still no hook has been heard from it.
     Each node is an icon with a state (off, connecting, on, warning). No text beside it; a hover
     or long-press reveals a one-line explanation. A broken link between two nodes is the
     diagnosis, so the links between nodes should read as clearly as the nodes.
3. **Show that it is listening.** A live audio visualiser is the main surface of the page: it
   makes "the mic is open and the model is hearing me" and "the model is speaking" visible
   without words.
4. **Hang up and mute** in one place, small, since the bar has them too. Mute must be visible at a
   glance when on.
5. **Transcript on request.** Hidden by default; one affordance reveals a running transcript
   (both sides, streamed). It is a convenience for the phone, where the chat is not in view.
6. **Dead state.** When the call ends the page says so plainly and offers nothing else; a tab
   that could close itself does.
7. **Duplicate tab** (local only): "another tab holds this call" with a single button to go
   there.

## What it must not do

- No menu bar, no chip row, no panels that are always there.
- No controls that duplicate the bar unless they are needed on the phone (mute, hang up).
- No whiteboard, no log, no "present" surface.
- Nothing that requires the bridge to be reachable in order to render: the phone copy must look
  complete on its own.
- No external assets: fonts, icons and scripts are inlined, since the phone copy is one file and
  the local copy is served from a loopback port.

## Constraints

- Phone first: portrait, one hand, works at 360 px wide; the laptop copy is the same layout with
  more room.
- Light and dark from `prefers-color-scheme`.
- Hover states have touch equivalents.
- Plain HTML, CSS and TypeScript bundled by esbuild (no framework); the page module is
  `packages/server/src/web/main.ts` and the markup `packages/server/public/index.html`.
- Accessibility: node states are also exposed as text to assistive tech; the visualiser is
  decorative (`aria-hidden`) with the state carried by the nodes.

## Open to the designer

- Whether the pipeline row sits above or below the visualiser.
- How the transcript reveals (sheet, drawer, toggle).
- Visualiser style, as long as it distinguishes "you are speaking" from "the model is speaking".
