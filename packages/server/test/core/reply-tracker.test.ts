/**
 * Tests for following a reply until the voice model visibly speaks it. GPT-Live's contract, which
 * the tracker works around: `session.commentary.appended` "acknowledges the added commentary
 * without guaranteeing exact wording or completed audio playback", and the model paraphrases
 * commentary, so only the sentences it speaks show whether a reply was said.
 *
 * The timings come from the 2026-11-10 call: a reply held through the
 * user's speech and spoken 7.3 s after both went quiet, and a reply never spoken at all.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_REPLY_HEARD_WINDOW_MS, ReplyTracker, type ReplyVerdict } from "../../src/core/reply-tracker.js";

interface Timer {
  readonly fn: () => void;
  readonly at: number;
  cancelled: boolean;
}

function rig(): { tracker: ReplyTracker; verdicts: ReplyVerdict[]; advance: (ms: number) => void } {
  let now = 0;
  const timers: Timer[] = [];
  const verdicts: ReplyVerdict[] = [];
  const tracker = new ReplyTracker({
    now: () => now,
    setTimer: (fn, ms) => {
      const timer: Timer = { fn, at: now + ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onVerdict: (v) => verdicts.push(v),
  });
  const advance = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((t) => !t.cancelled && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      now = next.at;
      next.cancelled = true;
      next.fn();
    }
    now = until;
  };
  return { tracker, verdicts, advance };
}

const REPLY = "This checkout is on the call-handoff-bugs branch, two commits ahead of main.";
const offer = { requestId: "d_1", text: REPLY, reoffer: false, staleSince: null, askedWith: "what branch is this?" } as const;

/** Whether the model saying `sentences`, in order, after `reply` is offered voices it. */
function voices(reply: string, sentences: readonly string[], askedWith = ""): boolean {
  const { tracker, verdicts } = rig();
  tracker.offer({ ...offer, text: reply, askedWith });
  for (const sentence of sentences) tracker.voiceSaid(sentence);
  return verdicts.some((v) => v.kind === "voiced");
}

describe("what counts as the model saying a reply", () => {
  it("matches a paraphrase that shares three content words", () => {
    expect(voices(REPLY, ["You're on call-handoff-bugs, a couple of commits ahead."])).toBe(true);
  });

  it("does not match a lead-in or a backchannel", () => {
    expect(voices(REPLY, ["Right, I'll pass that along."])).toBe(false);
    expect(voices(REPLY, ["Mm-hmm."])).toBe(false);
  });

  it("needs only the reply's own words when it has fewer than three content words", () => {
    expect(voices("Tests passed.", ["All the tests passed."])).toBe(true);
    expect(voices("Tests passed.", ["I'm checking now."])).toBe(false);
  });

  // The model split one reply over two short sentences, each sharing fewer than three
  // content words, so it was judged unheard and re-offered: the user heard it twice.
  it("gathers the reply's words across the model's sentences since the offer (bug: a reply split in two counted unheard)", () => {
    const reply = "Yes, the PR is merged and CI is green.";
    expect(voices(reply, ["Yep, it's merged."])).toBe(false);
    expect(voices(reply, ["Yep, it's merged.", "And CI is green too."])).toBe(true);
  });

  // "Done." has no content words, so any sentence at all voiced it, including the
  // backchannel the model spoke over the user (the 17:44:27 case in the 2026-11-10 call).
  it("never takes a backchannel for a reply (bug: any sentence voiced a reply with no content words)", () => {
    expect(voices("Done.", ["Mm-hmm."])).toBe(false);
    expect(voices("OK.", ["Mm-hmm."])).toBe(false);
    expect(voices("Yes, all done.", ["Mm-hmm.", "Uh-huh."])).toBe(false);
    // A backchannel that happens to share the reply's words is still only a backchannel.
    expect(voices("Got it: the new plan sounds good.", ["Got it, sounds good."])).toBe(false);
    expect(voices("Done.", ["It's done."])).toBe(true);
    expect(voices("Yes, all done.", ["Yes, it's all done."])).toBe(true);
  });

  it("matches a short reply on all its words, not on any word it shares", () => {
    expect(voices("Yes, all done.", ["Yes, I'm on it."])).toBe(false);
  });

  // A one-word reply was voiced by the model restating the user's question.
  it("never takes the user's own words back for the reply (bug: restating the question voiced a short reply)", () => {
    expect(voices("Merged.", ["Is the PR merged?"], "is the PR merged?")).toBe(false);
    expect(voices("Merged.", ["The PR merged?"], "is the PR merged?")).toBe(false);
    expect(voices("Merged.", ["Yes, it's merged."], "is the PR merged?")).toBe(true);
  });

  it("counts the user's words since the offer as theirs too", () => {
    const { tracker, verdicts } = rig();
    tracker.offer({ ...offer, text: "Merged.", askedWith: "" });
    tracker.userSpoke("is it merged yet");
    tracker.voiceSaid("Is it merged yet?");
    expect(verdicts).toEqual([]);
    tracker.voiceSaid("It's merged.");
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });
});

describe("ReplyTracker", () => {
  it("records a reply as voiced when the model says it, with how long it took", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer(offer);
    advance(1200);
    tracker.voiceSaid("You're on call-handoff-bugs, two commits ahead of main.");
    expect(verdicts).toEqual([{ kind: "voiced", reply: { ...offer, offeredAt: 0 }, afterMs: 1200 }]);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS * 2);
    expect(verdicts).toHaveLength(1);
  });

  // Bug: the reply reached the model while the user was speaking and was never said.
  it("judges a reply unheard once the conversation has been quiet for the window without it (bug: a reply accepted and never voiced)", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer(offer);
    tracker.voiceSaid("Mm-hmm.");
    // The user talks on for 18 s; the window never runs out while they do.
    for (let i = 0; i < 18; i++) {
      advance(1000);
      tracker.userSpoke("and another thing ");
    }
    tracker.voiceSaid("Right, I'll pass that along.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS - 1);
    expect(verdicts).toEqual([]);
    advance(1);
    expect(verdicts).toEqual([{ kind: "unheard", reply: { ...offer, offeredAt: 0 }, why: "quiet" }]);
  });

  // Bug: the model held the reply and spoke it 7.3 s after everyone went quiet.
  it("does not judge a reply the model holds and then speaks within the window", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer(offer);
    tracker.userSpoke("okay ");
    advance(7300);
    tracker.voiceSaid("Quick answer: you're on call-handoff-bugs, two commits ahead of main.");
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  // A progress reply the model never spoke was re-offered after the answer that
  // replaced it had been heard, so the user heard an out-of-date "looking into it" last.
  it("supersedes a pending reply when a newer one for the same request is offered (bug: an out-of-date reply was re-offered)", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer({ ...offer, text: "Looking into the parser now, it will take a minute." });
    tracker.offer({ ...offer, text: "The parser is fixed and its tests pass." });
    expect(verdicts.map((v) => [v.kind, v.reply.text])).toEqual([["superseded", "Looking into the parser now, it will take a minute."]]);
    tracker.voiceSaid("The parser's fixed, and its tests pass.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS * 2);
    expect(verdicts.map((v) => v.kind)).toEqual(["superseded", "voiced"]);
    expect(tracker.pending()).toEqual([]);
  });

  it("does not supersede a reply for another request, or between unattributed replies", () => {
    const { tracker, verdicts } = rig();
    tracker.offer(offer);
    tracker.offer({ ...offer, requestId: "d_2", text: "The latest commit adds the call loop." });
    tracker.offer({ ...offer, requestId: null, text: "One thing first." });
    tracker.offer({ ...offer, requestId: null, text: "And another." });
    expect(verdicts).toEqual([]);
    expect(tracker.pending()).toHaveLength(4);
  });

  it("judges every pending reply unheard when the call ends", () => {
    const { tracker, verdicts } = rig();
    tracker.offer(offer);
    tracker.offer({ ...offer, requestId: "d_2", text: "The latest commit adds the call loop." });
    tracker.callEnded();
    expect(verdicts.map((v) => [v.reply.requestId, v.kind, v.kind === "unheard" ? v.why : null])).toEqual([
      ["d_1", "unheard", "call-ended"],
      ["d_2", "unheard", "call-ended"],
    ]);
    expect(tracker.pending()).toEqual([]);
  });

  it("forgets pending replies without a verdict on clear", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer(offer);
    tracker.clear();
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS * 2);
    expect(verdicts).toEqual([]);
  });

  it("settles only the replies a sentence carries", () => {
    const { tracker, verdicts } = rig();
    tracker.offer(offer);
    tracker.offer({ ...offer, requestId: "d_2", text: "The latest commit adds the call test loop." });
    tracker.voiceSaid("The newest commit adds the call test loop.");
    expect(verdicts.map((v) => v.reply.requestId)).toEqual(["d_2"]);
    expect(tracker.pending().map((r) => r.requestId)).toEqual(["d_1"]);
  });
});
