/**
 * Tests for following a reply until the voice model visibly speaks it. GPT-Live's contract, which
 * the tracker works around: `session.commentary.appended` "acknowledges the added commentary
 * without guaranteeing exact wording or completed audio playback", and the model paraphrases
 * commentary, so only the sentences it speaks show whether a reply was said.
 *
 * The timings come from the 2026-11-10 call (D66 item 1, D68 item 4): a reply held through the
 * user's speech and spoken 7.3 s after both went quiet, and a reply never spoken at all.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { describe, expect, it } from "vitest";
import { contentStems } from "../../src/core/content-words.js";
import { DEFAULT_REPLY_HEARD_WINDOW_MS, ReplyTracker, speaksReply, type ReplyVerdict } from "../../src/core/reply-tracker.js";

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
const offer = { requestId: "d_1", text: REPLY, reoffer: false, mayBeSkipped: false } as const;

describe("speaksReply", () => {
  it("matches a paraphrase that shares three content words", () => {
    expect(speaksReply("You're on call-handoff-bugs, a couple of commits ahead.", contentStems(REPLY))).toBe(true);
  });

  it("does not match a lead-in or a backchannel", () => {
    expect(speaksReply("Right, I'll pass that along.", contentStems(REPLY))).toBe(false);
    expect(speaksReply("Mm-hmm.", contentStems(REPLY))).toBe(false);
  });

  it("needs only the reply's own content words when it has fewer than three", () => {
    expect(speaksReply("All the tests passed.", contentStems("Tests passed."))).toBe(true);
    expect(speaksReply("I'm checking now.", contentStems("Tests passed."))).toBe(false);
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

  // Bug D68 item 4: the reply reached the model while the user was speaking and was never said.
  it("judges a reply unheard once the conversation has been quiet for the window without it (bug: a reply accepted and never voiced)", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer(offer);
    tracker.voiceSaid("Mm-hmm.");
    // The user talks on for 18 s; the window never runs out while they do.
    for (let i = 0; i < 18; i++) {
      advance(1000);
      tracker.speechHeard();
    }
    tracker.voiceSaid("Right, I'll pass that along.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS - 1);
    expect(verdicts).toEqual([]);
    advance(1);
    expect(verdicts).toEqual([{ kind: "unheard", reply: { ...offer, offeredAt: 0 }, why: "quiet" }]);
  });

  // Bug D66 item 1: the model held the reply and spoke it 7.3 s after everyone went quiet.
  it("does not judge a reply the model holds and then speaks within the window", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer(offer);
    tracker.speechHeard();
    advance(7300);
    tracker.voiceSaid("Quick answer: you're on call-handoff-bugs, two commits ahead of main.");
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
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
