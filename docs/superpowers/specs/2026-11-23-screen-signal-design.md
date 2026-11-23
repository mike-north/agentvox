# Screen availability on a call

## In plain terms

**The problem.** Today every spoken reply assumes you can see the Claude Code session on your
screen. Detail stays in the terminal, and the voice tells you to look there. If you are away from
the screen, an answer or a choice can end up somewhere you cannot see. Nothing tells the product
whether you can see the screen, and whether you are on the laptop or the phone is a poor guess: a
phone may be a headset at your desk, and a laptop headset can go across the room.

**What changes for you.** Each call keeps one setting: you can see the session, you cannot, or it
is not known. When you cannot see it, Claude still writes the detail in the terminal, but speaks
the outcome, the key facts, and any options and what they mean, in words that make sense aloud.
The call stops telling you to look at the terminal. When you can see it, replies stay short and
leave detail on screen. A phone call starts as "cannot see" and a laptop call as "can see". You
can correct the setting by saying so, or with switches on the companion page and in the Claude
Code status bar. The product never guesses from whether you are typing or which window is in
front. The setting only shapes replies; it never counts as approving anything, stopping Claude or
hanging up.

**How it ships.**

1. Groundwork and tests only: nothing you hear or see changes.
2. Phone calls describe things aloud and laptop calls keep today's screen-oriented replies.
   The unknown-call and moving-to-the-phone decisions below must be made first.
3. You can switch by voice and with the page and status-bar switches. If chosen in the walking-away
   decision below, a change you make while Claude is working also reaches that work.

**Decisions needed.**

1. **Unknown call.** When the product cannot tell where the call is coming from, should it
   describe aloud (more speech at a desk), ask whether you can see the screen (one more step), or
   assume you can (the answer may be out of reach)?
2. **Walking away during work.** If you say you cannot see the terminal while Claude is still
   working, should Claude learn that during the current task, or only with your next spoken
   request? Right away can make the current answer reachable but adds something that can fail;
   waiting is simpler, but the current answer may still point to the terminal.
3. **An update that may not have arrived.** If you changed the setting but we cannot be sure
   Claude got it, should the call ask whether you want a fresh spoken summary, ask Claude for one
   itself (more work, and it may wait behind the current task), or just warn that the answer may
   still assume a screen (you then ask yourself)? The call never makes up the answer. A second
   question: count the change as delivered only once Claude's session confirms it (slower), or as
   soon as it is sent (a failed delivery can go unnoticed)?
4. **Moving to the phone.** You said you can see the terminal, then move the call to your phone.
   Should the phone call start describing aloud again, as phone calls normally do (safer if you
   walked away, but wordier), or keep your earlier choice for this move (less speech if the phone
   is a headset at your desk, but an answer may be out of reach)?
5. **More detail.** After a short spoken result without a screen, should Claude offer more detail
   (one more sentence), give it straight away (takes longer), or wait for you to ask (the next
   step goes unsaid)?
6. **An answer left only in the terminal.** When work finishes without a spoken summary, should
   the call offer to ask Claude for one (one more question and request), or just say the result is
   in the terminal (you have to ask)?
7. **Approving feedback.** Filing feedback needs your yes to the exact draft. Without a screen,
   should feedback wait until you can see the draft (filing is delayed), or should you be able to
   hear the exact title, label and text before you say yes (takes time and says details aloud)?
   Any edit still needs the whole revised draft and a new yes.

This proposal changes no behavior. It builds on [Calls without a screen](2026-11-04-no-screen-mode-design.md). Screen availability means whether the person can see the Claude Code session, not whether the audio device has a display.

The earlier design starts phone calls without a screen and laptop calls with one. It provides spoken correction and visible controls together. This proposal keeps that direction, but proposes a behavior-neutral preparation step before the earlier design's phone-first release. It also considers a mid-work update beyond that design's per-request envelope value. Live compliance and the accuracy of path guesses are **[Unverified]**.

## What assumes a screen today

- Both the full request and the context act signal include guidance that code, paths, lists and long output stay in the terminal. A reply token follows when present. Adapt that guidance in both forms. The adapter offers a request to the plugin or posts it to the inbox; it can reoffer a full request. The call-start row carries a token, not screen availability. (`packages/server/src/claude/envelope.ts`, `adapter.ts`, `inbox.ts`.)
- The call instructions say the person can see and type in the terminal, the screen carries detail, and long or visual material stays there. They direct speech to summarize and point to the terminal. Adapt those assumptions; keep the existing lost-microphone guidance, which already allows that the person may not be looking. (`packages/server/src/openai/prompt.ts`.)
- The etiquette description, rules and examples put detail and diagrams in the terminal and sometimes point there. Adapt them to the selected availability. Keep the requirement to explain choices aloud. (`agent-plugins/agentvox/skills/voice-etiquette/SKILL.md`.)
- The development guidance keeps code, paths, lists and long output in the terminal. Adapt that guidance to match the call's availability while keeping replies concise and choices understandable aloud. (`.claude/rules/spoken-replies.md`.)
- The CLI help puts code, paths, lists and excess detail in the terminal; the MCP description calls `say` a spoken summary and excludes code, JSON, lists and long text. Adapt both descriptions together for spoken explanations. Keep the shared length and token limits, reply-token requirement and refusal behavior. (`packages/server/bin/vox`, `packages/server/src/mcp/voice-tools.ts`, `packages/contracts/src/tools.ts`.)
- Feedback requires the exact title, label and body to be shown in the terminal, with a fresh explicit yes after every edit; a voiced session is told not to read the draft aloud. Whether exact approval can work without a screen is an open product question below. Keep explicit approval of the exact draft. (`agent-plugins/agentvox/skills/vox-feedback/SKILL.md`.)
- A completion without `say` points to the terminal, sometimes with an excerpt; a released permission is there too. A refused `say` reports the terminal fallback. Adapt wording that implies visibility, but keep these truthful limits: a signal cannot make a failed reply audible or recover a permission. (`packages/server/src/core/delegation-router.ts`, `packages/contracts/src/tools.ts`.)

## What the bridge knows

The state reports whether the call's microphone is held by the laptop or a phone. The bridge derives that from the owner, using a mailbox prefix for the phone. A phone hand-over ends the laptop call and starts a new voice session. The live mailbox identity is checked for microphone ownership. A minted link is only an invitation, not proof that a phone joined. (`packages/contracts/src/surface-state.ts`, `packages/server/src/server.ts`, `packages/server/src/mailbox/mailbox.ts`.)

The audio path is not proof of what the person can see. A phone may be a headset at a desk; a laptop headset can be used away from the desk. An unidentified local owner is currently classified as laptop, which is especially poor evidence of visibility.

A connected page or its focus does not prove the terminal is visible. Recent typing suggests interaction; silence does not prove absence. No current field reports screen availability. How often path guesses are wrong in use is **[Unverified]**.

Assuming a screen when none is available can strand an answer or choice in the terminal. Assuming no screen when there is one makes replies longer and slower. A wrong guess can persist until corrected.

## Ways to carry the signal

| Approach                                                             | Benefit                                                        | Cost                                                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Call-scoped availability, included in requests and call instructions | Both sides get the same meaning without an ordinary tool call. | A request contains a snapshot that can become stale.                                    |
| Instructions selected only by audio path                             | Little plumbing.                                               | Mistakes the device for the person's situation and cannot carry a correction.           |
| A query for current availability                                     | Claude can check nearer to answering.                          | Adds a call and failure path, can still race a change, and requires MCP and CLI parity. |
| Always describe aloud                                                | No guess or synchronization.                                   | Longer speech even at the desk.                                                         |

## Recommendation

Keep one bridge-owned value for the current call: can see the session, cannot see it, or unknown. Record whether it came from the call path or the person's selection. Do not reuse `CallMedia`: that describes the audio path.

Initialize the value when a call starts and clear it on end. Treat the phone hand-over as a new call. The earlier design's starting defaults and correction controls apply; how to handle an unknown owner and a hand-over is listed below. Do not infer changes from page focus or typing.

Give the call neutral base instructions and its initial availability. Append a bounded instruction when it changes. Give Claude a labelled snapshot in both request forms, including fallback and reoffer. Preserve the request tag, transcript boundaries and reply token. Sample as late as delivery permits, but do not describe a snapshot as proof of current visibility.

A newer explicit statement from the person takes precedence over an older snapshot. Once a request is claimed or inbox bytes are delivered, the bridge cannot recall them. A queued request may therefore carry old information.

### A change while work is running

The earlier design supplies a value with each request. Sending a separate update during a turn goes beyond that design and depends on the product choice below. If selected, recommend a call-scoped, versioned update to the bound session, ordered with requests and discarded when stale after a call end or rebind. It must not block work if delivery fails.

The inbox delivers a user message between tool calls; the adapter also has a plugin delivery path. Neither establishes that Claude will treat an update silently. **[Unverified]** An implementation experiment must establish ordering, delivery and whether Claude can consume the update without answering it. A delayed or failed update cannot guarantee that a reply uses current availability. (`packages/server/src/claude/inbox.ts`, `adapter.ts`.)

### How replies change

With a screen, Claude can write full detail in the terminal and speak a concise outcome and any decision. Without one, Claude still writes the detail, but uses `say` for the outcome, essential facts, options and consequences. A pointer alone is not an answer. Explain material in speakable words rather than reading raw code, paths or tables.

The call avoids directing the person to look at the terminal when it is unavailable. It reports only what it knows and does not invent an outcome. Further explanation from Claude comes through `say`; the signal does not authorize speaking unsubmitted terminal content.

If no `say` arrived, report truthfully that the answer is in the terminal without implying the person can see it. A spoken summary requires a new request. A permission released to the terminal stays there. A refused `say` remains an honest fallback, not a promise of later speech. Broader permission explanations and dropped-call recovery are separate work.

## Validation and shipping

Write behavioral tests first against the chosen outcomes. Unit tests cover initialization, reset, source, unknown ownership, correction, both request forms and consistent instructions. If mid-work updates are chosen, also test version ordering and failed delivery.

Exercise the real router and delivery paths with a fake call and session. Cover laptop and mailbox ownership, phone hand-over, plugin claim, inbox fallback, queued requests, reoffer, call end and rebind. If updates are chosen, cover a change during work and delayed or failed updates; prove stale state cannot cross calls or sessions. Check strict shared state and older clients if a field is exposed. A query would also need shared-schema and MCP/CLI tests.

Tier A scenarios should cover a laptop call, phone hand-over, correction, queued request and no-`say` completion. If updates are chosen, include a change during work and a lost update. Check instructions, delivered `say` text and outcomes. Scripted calls do not prove natural speech or real-world guess accuracy; both remain **[Unverified]**.

Ship in small steps:

1. Prepare the contracts and tests without changing what anyone hears or sees. In this step, existing replies remain as they are.
2. Deliver the earlier design's phone-first release: phone calls describe aloud and laptop calls retain screen-oriented guidance. Include the signal, matching instructions, etiquette and terminal-only completion handling together. This preserves the earlier phone-first behavior; the added preparation step changes its sequencing, not that release's experience. The unknown and hand-over choices below must be resolved first.
3. Add spoken switching and the page and band controls together, as the earlier design specifies. Include mid-work delivery only if chosen below. Each user-visible step needs tests and a release record; do not present partial delivery as full no-screen support.

## Invariants

A new query would require the same MCP and CLI capability, shared validation and results; the recommended signal adds no query. Availability is not consent: approval, stop and hang-up still depend on the existing spoken trigger phrases, never raw-speech parsing. Only `say` text is spoken as Claude's reply. Delivery and updates must never block Claude Code or its hooks.

## Product decisions

The existing baseline is a phone starting without a screen, a laptop starting with one, and spoken correction confirmed aloud alongside page and band toggles. The hand-over choice below proposes one exception to the per-call phone default; the other choices retain that baseline.

1. **Unknown call:** A call starts but its owner cannot be classified. Should it describe aloud, ask whether you can see, or use screen-oriented replies? Describing adds speech at a desk; asking adds a step; screen-oriented replies can leave the answer out of reach.
2. **Walking away during work:** You start a task at the desk, then say you cannot see the terminal while it is still running. Should the change reach Claude during that turn, or only with your next spoken request? An immediate update can make the current answer accessible but adds a delivery path that can fail; waiting is simpler but the current answer may still point to the terminal.
3. **An update may be stale:** You changed availability, but delivery to Claude is unconfirmed. Claude may still answer using the last availability it received. While that is uncertain, should the call ask you whether to request a fresh spoken summary, ask Claude for one itself, or say the current answer may still assume a screen? Asking adds a question; requesting a summary adds work and may queue behind the current turn; a warning leaves you to ask for an accessible answer. The summary is a new request using the current availability, not a description of unseen terminal content. The mid-work update depends on the walking-away choice above; offering a summary for a terminal-only answer also relates to the terminal-only answer choice below. The call must never invent the substance of that answer. For later requests, no-screen instructions can ask Claude to describe aloud. Treat delivery as confirmed only when the receiving session acknowledges it, or treat sending it as sufficient: acknowledgement costs a round trip, while sending alone can miss a failed delivery.
4. **Moving to the phone:** You say you can see the terminal, then move the call to your phone. Should the new call start describing aloud again, as the earlier per-call phone default specifies, or remember your explicit choice as an exception for this hand-over? Resetting is safer if you walked away, but can be verbose; remembering saves speech when the phone is a headset at your desk, but can leave an answer out of reach.
5. **Getting more detail:** You hear a concise result without a screen. Should the reply offer more detail, give more immediately, or wait for you to ask? An offer adds a sentence; immediate detail takes more time; waiting leaves the next step unstated.
6. **A terminal-only answer:** Work finishes without a spoken summary. Should the call offer to request one, or simply say the result is in the terminal? The offer adds a question and another request; reporting only the location leaves the person to ask for the summary.
7. **Approving feedback:** You cannot see the terminal and want to file feedback. Should this workflow remain screen-only until you can inspect the exact draft, or should it provide a way to hear the exact title, label and body before your explicit yes? Waiting delays filing; hearing the complete draft takes time and may expose details aloud. Any edit still requires the full revised draft and a new explicit yes.
