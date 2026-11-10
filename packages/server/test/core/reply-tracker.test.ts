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
import { DEFAULT_TURN_GAP_MS } from "../../src/core/turns.js";

interface Timer {
  readonly fn: () => void;
  readonly at: number;
  cancelled: boolean;
}

interface Rig {
  readonly tracker: ReplyTracker;
  readonly verdicts: ReplyVerdict[];
  readonly advance: (ms: number) => void;
  /** The model speaks `sentence`, starting now and lasting `forMs`; the clock moves to its end. */
  readonly say: (sentence: string, forMs?: number) => void;
}

function rig(): Rig {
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
  const say = (sentence: string, forMs = 0): void => {
    const startMs = now;
    advance(forMs);
    // The whole sentence reached the bridge as it began.
    tracker.voiceSaid({ text: sentence, startMs, endMs: now, arrivedSince: (atMs) => (startMs >= atMs ? sentence : "") });
  };
  return { tracker, verdicts, advance, say };
}

const REPLY = "This checkout is on the call-handoff-bugs branch, two commits ahead of main.";
const offer = { requestId: "d_1", text: REPLY, reoffer: false, staleSince: null, askedWith: "what branch is this?", quotedSince: "" } as const;

/** Whether the model saying `sentences`, in order, after `reply` is offered voices it. */
function voices(reply: string, sentences: readonly string[], askedWith = ""): boolean {
  const { tracker, verdicts, say } = rig();
  tracker.offer({ ...offer, text: reply, askedWith });
  for (const sentence of sentences) say(sentence);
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

  // The reply's words were collected a word at a time from unrelated sentences spread over the
  // conversation, so a reply the user never heard was recorded voiced and never re-offered.
  describe("gathers words only within one stretch of the model's speech (bug: unrelated talk voiced a reply)", () => {
    const reply = "The deploy finished and the staging site is live.";

    function unheardAfter(script: (r: Rig) => void): ReplyVerdict["kind"][] {
      const r = rig();
      r.tracker.offer({ ...offer, text: reply, askedWith: "" });
      script(r);
      r.advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      return r.verdicts.map((v) => v.kind);
    }

    it("forgets the words heard before a silence longer than the turn gap", () => {
      const kinds = unheardAfter(({ say, advance }) => {
        say("Sure, the deploy.", 800);
        advance(DEFAULT_TURN_GAP_MS + 1);
        say("By the way, the site looks nice.", 1200);
        advance(5_000);
        say("Staging is fun.", 700);
      });
      expect(kinds).toEqual(["unheard"]);
    });

    it("forgets the words heard before the user speaks", () => {
      const kinds = unheardAfter(({ say, tracker }) => {
        say("Sure, the deploy.", 800);
        tracker.userSpoke("uh huh ");
        say("By the way, the site looks nice.", 1200);
        tracker.userSpoke("yeah ");
        say("Staging is fun.", 700);
      });
      expect(kinds).toEqual(["unheard"]);
    });

    it("still gathers a reply the model splits into short sentences with brief pauses", () => {
      const kinds = unheardAfter(({ say, advance }) => {
        say("Yep, the deploy finished.", 900);
        advance(DEFAULT_TURN_GAP_MS);
        say("And staging is live.", 900);
      });
      expect(kinds).toEqual(["voiced"]);
      expect(voices("Yes, the PR is merged and CI is green.", ["Yep, it's merged.", "And CI is green too."])).toBe(true);
    });
  });

  // Text the model had already said when the reply arrived was taken for the reply: its lead-in
  // shared enough of the reply's words.
  it("never takes text that arrived before the offer for the reply (bug: a lead-in voiced the reply)", () => {
    const { tracker, verdicts, advance } = rig();
    advance(5_000);
    tracker.offer({ ...offer, text: "The parser bug is fixed and the parser tests pass now.", askedWith: "" });
    advance(900);
    // Every fragment of the lead-in arrived before the offer; only its closing whitespace after.
    tracker.voiceSaid({ text: "Let me see about the parser bug and its tests.", startMs: 4_400, endMs: 4_900, arrivedSince: (atMs) => (atMs <= 4_400 ? "Let me see about the parser bug and its tests." : "") });
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts.map((v) => v.kind)).toEqual(["unheard"]);
  });

  // The model began "Okay, so" before the reply arrived and carried on into the reply with no full
  // stop: the whole sentence was dated by its start and the reply re-offered, so heard twice.
  it("counts the words that arrived after the offer in a sentence begun before it (bug: a reply folded into a sentence counted unheard)", () => {
    const { tracker, verdicts, advance } = rig();
    advance(5_000);
    tracker.offer({ ...offer, text: "The parser is fixed, and its tests pass.", askedWith: "fix the parser" });
    advance(2_500);
    const text = "Okay so Claude says the parser is fixed and the tests pass.";
    tracker.voiceSaid({ text, startMs: 4_400, endMs: 7_500, arrivedSince: (atMs) => (atMs <= 4_400 ? text : atMs <= 5_100 ? "Claude says the parser is fixed and the tests pass." : "") });
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  // The call's timeline and the tracker's clock agree only as far as the session's start was
  // timed: a sentence the model began promptly after the offer was dated before it, and the
  // reply counted unheard.
  it("judges a sentence by when it arrived, not where the call's timeline places it (bug: a prompt reply dated before its offer)", () => {
    const { tracker, verdicts, advance } = rig();
    advance(5_000);
    tracker.offer({ ...offer, text: "This checkout is on main, two commits ahead.", askedWith: "which branch is this" });
    advance(1_000);
    const text = "You're on main, two commits ahead.";
    // Timeline 300 ms before the offer, as a late-anchored session would place it; arrived after.
    tracker.voiceSaid({ text, startMs: 4_700, endMs: 5_600, arrivedSince: (atMs) => (atMs <= 5_200 ? text : "") });
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  // The model restating the user's question shared the reply's one word, and the reply was
  // recorded as heard though the user never heard it.
  describe("never counts a word the user supplied towards the reply (bug: restating the question voiced the reply)", () => {
    function judged(reply: string, askedWith: string, sentences: readonly string[]): ReplyVerdict["kind"][] {
      const { tracker, verdicts, advance, say } = rig();
      tracker.offer({ ...offer, text: reply, askedWith });
      for (const sentence of sentences) say(sentence, 800);
      advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      return verdicts.map((v) => v.kind);
    }

    it("is not voiced by the model asking the question back", () => {
      expect(judged("Merged.", "merge the PR", ["So you want me to merge it?"])).toEqual(["unheard"]);
    });

    // The user's words since the offer: the model echoing a follow-up the user asked shared the
    // reply's words, and the reply was taken as heard.
    it("counts the user's words since the offer as theirs (bug: echoing a follow-up voiced the reply)", () => {
      const { tracker, verdicts, advance, say } = rig();
      tracker.offer({ ...offer, text: "The deploy finished and the staging site is live.", askedWith: "" });
      tracker.userSpoke("is the staging site live yet");
      say("You want to know whether the staging site is live.", 800);
      advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(verdicts.map((v) => v.kind)).toEqual(["unheard"]);
    });

    // The stale frame's words: the model echoing the newer request a stale reply was framed with
    // shared the reply's words, and the reply was taken as heard.
    it("counts the words a stale reply was framed with as the user's (bug: echoing the newer request voiced a stale reply)", () => {
      const { tracker, verdicts, advance, say } = rig();
      tracker.offer({ ...offer, text: "The deploy finished and the staging site is live.", askedWith: "", staleSince: "deploy the staging site and check it is live" });
      say("You asked me to deploy the staging site and check it's live.", 800);
      advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(verdicts.map((v) => v.kind)).toEqual(["unheard"]);
    });

    it("is not voiced by a lead-in made of the request's words, spoken after the offer", () => {
      const reply = "The parser bug is fixed and the parser tests pass now.";
      const asked = "fix the parser bug and its tests";
      expect(judged(reply, asked, ["Let me see about the parser bug and its tests."])).toEqual(["unheard"]);
      expect(judged(reply, asked, ["Yes, it is fixed, and the tests pass now."])).toEqual(["voiced"]);
    });

    it("cannot recognise a reply made only of the user's words, so it is judged unheard and offered again", () => {
      expect(judged("Merged.", "merge the PR", ["Yes, it's merged."])).toEqual(["unheard"]);
    });

    it("still gathers a split reply on its own words", () => {
      expect(judged("Yes, the PR is merged and CI is green.", "merge the PR", ["Yep, it's merged.", "And CI is green too."])).toEqual(["voiced"]);
    });

    it("counts the user's words since the offer as theirs too", () => {
      const { tracker, verdicts, say } = rig();
      tracker.offer({ ...offer, text: "Done, it shipped.", askedWith: "" });
      tracker.userSpoke("has it shipped yet");
      say("Has it shipped yet?");
      expect(verdicts).toEqual([]);
      say("It's done, it shipped.");
      expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
    });
  });

  // When few of the reply's content words were its own, it was matched on its function words
  // too, and a restatement of the request voiced it on "is", "and" and "now" without saying any
  // of the result.
  describe("never decides a match on function words when the reply has content words of its own (bug: a restatement voiced the reply on function words)", () => {
    function judged(reply: string, askedWith: string, sentence: string): ReplyVerdict["kind"][] {
      const { tracker, verdicts, advance, say } = rig();
      tracker.offer({ ...offer, text: reply, askedWith });
      say(sentence, 900);
      advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      return verdicts.map((v) => v.kind);
    }
    const PARSER = "The parser bug is fixed and the parser tests pass now.";

    it("is not voiced by the model saying what it will check", () => {
      expect(judged(PARSER, "fix the parser bug", "I'll check on the parser bug and whether it is fixed now.")).toEqual(["unheard"]);
    });

    it("is not voiced by the model asking the request back, even in the reply's words", () => {
      expect(judged(PARSER, "fix the parser bug", "So you want the parser bug fixed and its tests passing, is that right?")).toEqual(["unheard"]);
    });

    it("is not voiced by a restatement of a deploy that shares one of the reply's own content words", () => {
      expect(judged("Deployed to staging; the site is live now.", "deploy to staging", "Deploying to staging is what you want, and the site too?")).toEqual(["unheard"]);
      // Said as a statement, so only the reply's own content words can rule it out.
      expect(judged("Deployed to staging; the site is live now.", "deploy to staging", "Deploying to staging is what you want, and the site too.")).toEqual(["unheard"]);
    });

    it("is not voiced by a restatement of a merge that shares one of the reply's own content words", () => {
      expect(judged("Merged, and CI is green.", "merge the PR", "So you want it merged and CI is checked?")).toEqual(["unheard"]);
      expect(judged("Merged, and CI is green.", "merge the PR", "You want it merged and CI is checked.")).toEqual(["unheard"]);
    });

    it("is voiced by a sentence carrying the reply's own content words", () => {
      expect(judged(PARSER, "fix the parser bug", "Yes, the tests pass now.")).toEqual(["voiced"]);
      expect(judged("Deployed to staging; the site is live now.", "deploy to staging", "It's on staging, and the site is live.")).toEqual(["voiced"]);
      expect(judged("Merged, and CI is green.", "merge the PR", "Done, and CI is green.")).toEqual(["voiced"]);
    });

    it("lets a question carry a reply that asks one", () => {
      expect(judged("The tests pass. Should I push the branch?", "run the tests", "Tests pass; should I push the branch?")).toEqual(["voiced"]);
    });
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
    // "Merged." is made only of the user's words, so nothing the model says can be told from them.
    expect(voices("Merged.", ["Yes, it's merged."], "is the PR merged?")).toBe(false);
    expect(voices("Yes, it's merged and released.", ["Yes, it's merged and released."], "is the PR merged?")).toBe(true);
  });
});

describe("ReplyTracker", () => {
  it("records a reply as voiced when the model says it, with how long it took", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(offer);
    advance(1200);
    say("You're on call-handoff-bugs, two commits ahead of main.");
    expect(verdicts).toEqual([{ kind: "voiced", reply: { ...offer, offeredAt: 0 }, afterMs: 1200 }]);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS * 2);
    expect(verdicts).toHaveLength(1);
  });

  // Bug: the reply reached the model while the user was speaking and was never said.
  it("judges a reply unheard once the conversation has been quiet for the window without it (bug: a reply accepted and never voiced)", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(offer);
    say("Mm-hmm.");
    // The user talks on for 18 s; the window never runs out while they do.
    for (let i = 0; i < 18; i++) {
      advance(1000);
      tracker.userSpoke("and another thing ");
    }
    say("Right, I'll pass that along.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS - 1);
    expect(verdicts).toEqual([]);
    advance(1);
    expect(verdicts).toEqual([{ kind: "unheard", reply: { ...offer, offeredAt: 0 }, why: "quiet" }]);
  });

  // Bug: the model held the reply and spoke it 7.3 s after everyone went quiet.
  it("does not judge a reply the model holds and then speaks within the window", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(offer);
    tracker.userSpoke("okay ");
    advance(7300);
    say("Quick answer: you're on call-handoff-bugs, two commits ahead of main.");
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  // A progress reply the model never spoke was re-offered after the answer that
  // replaced it had been heard, so the user heard an out-of-date "looking into it" last.
  it("supersedes a pending reply when a newer one for the same request is offered (bug: an out-of-date reply was re-offered)", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer({ ...offer, text: "Looking into the parser now, it will take a minute." });
    tracker.offer({ ...offer, text: "The parser is fixed and its tests pass." });
    expect(verdicts.map((v) => [v.kind, v.reply.text])).toEqual([["superseded", "Looking into the parser now, it will take a minute."]]);
    say("The parser's fixed, and its tests pass.");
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
    const { tracker, verdicts, say } = rig();
    tracker.offer(offer);
    tracker.offer({ ...offer, requestId: "d_2", text: "The latest commit adds the call test loop." });
    say("The newest commit adds the call test loop.");
    expect(verdicts.map((v) => v.reply.requestId)).toEqual(["d_2"]);
    expect(tracker.pending().map((r) => r.requestId)).toEqual(["d_1"]);
  });
});
