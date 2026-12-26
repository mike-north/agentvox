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
import { DEFAULT_REPLY_HEARD_WINDOW_MS, REPLY_SENTENCE_GAP_MS, ReplyTracker, type ReplyVerdict } from "../../src/core/reply-tracker.js";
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
  /** The model speaks `fragment`, part of a sentence not yet complete, ending now. */
  readonly speaking: (fragment: string, forMs?: number) => void;
  /** The user's `fragment`, beginning now. */
  readonly userSays: (fragment: string) => void;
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
    tracker.voiceSaid({ text: sentence, startMs, endMs: now, beganAtOrAfter: (stamp) => startMs >= stamp, arrivedSince: (atMs) => (startMs >= atMs ? sentence : "") });
  };
  const speaking = (fragment: string, forMs = 0): void => {
    tracker.voiceSpeaking({ text: fragment, startMs: now - forMs, endMs: now });
  };
  const userSays = (fragment: string): void => {
    tracker.userSpoke(fragment, now);
  };
  return { tracker, verdicts, advance, say, speaking, userSays };
}

const REPLY = "This checkout is on the call-handoff-bugs branch, two commits ahead of main.";
const offer = { requestId: "d_1", text: REPLY, reoffer: false, staleSince: null, askedWith: "what branch is this?", quotedSince: "" } as const;

describe("reply verdicts through voice standby", () => {
  it("records an active re-offer unheard on time (bug: reply-overtaken lost its unheard verdict in standby)", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.offer({ ...offer, reoffer: true });
    advance(5_000);
    tracker.setVoicePaused(true);
    tracker.offer({ ...offer, requestId: "d_2" });

    advance(DEFAULT_REPLY_HEARD_WINDOW_MS - 5_001);
    expect(verdicts).toEqual([]);
    advance(1);
    expect(verdicts).toMatchObject([
      { kind: "unheard", why: "quiet", reply: { requestId: "d_1", reoffer: true } },
    ]);
    expect(tracker.pending().map((reply) => reply.requestId)).toEqual(["d_2"]);
  });

  it("starts a fresh window on resume for a reply handed over during standby", () => {
    const { tracker, verdicts, advance } = rig();
    tracker.setVoicePaused(true);
    tracker.offer(offer);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS * 2);
    expect(verdicts).toEqual([]);

    tracker.setVoicePaused(false);
    advance(5_000);
    tracker.setVoicePaused(true);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS - 5_001);
    expect(verdicts).toEqual([]);
    advance(1);
    expect(verdicts).toMatchObject([
      { kind: "unheard", why: "quiet", reply: { requestId: "d_1" } },
    ]);
    expect(tracker.pending()).toEqual([]);
  });
});

/** Whether the model saying `sentences`, in order, after `reply` is offered voices it. */
function voices(reply: string, sentences: readonly string[], askedWith = ""): boolean {
  const { tracker, verdicts, say } = rig();
  tracker.offer({ ...offer, text: reply, askedWith });
  for (const sentence of sentences) say(sentence);
  tracker.voiceQuiet();
  return verdicts.some((v) => v.kind === "voiced");
}

describe("what counts as the model saying a reply", () => {
  it("matches a paraphrase that shares three content words", () => {
    expect(voices(REPLY, ["You're on call-handoff-bugs, a couple of commits ahead."])).toBe(true);
  });

  describe("faithful rewordings that the stem matcher accepts", () => {
    const regression = "The regression tests ran to completion and didn’t pass on the release branch.";
    const nightly = "The nightly deployment never reached production.";
    const config = "The staging deployment configuration is invalid.";
    const timeouts = "There were no timeouts in the staging deployment.";
    const timing = "The indexing job finished in 2.5 seconds.";
    const dashboard = "The staging dashboard build is ready for production.";
    const multi = "The staging dashboard build finished. The regression tests passed on the release branch.";

    it.each<readonly [string, ...string[]]>([
      [REPLY, "You're on call-handoff-bugs, a couple of commits ahead."],
      [REPLY, "This checkout is on call-handoff-bugs, 2 commits ahead of main."],
      [REPLY, "Two commits ahead of main, this checkout is on the call-handoff-bugs branch."],
      [REPLY, "This checkout is on call-handoff-bugs.", "It's two ahead of main."],
      [REPLY, "On the call-handoff-bugs branch, this checkout is ahead of main by two commits."],
      [REPLY, "The call-handoff-bugs branch is 2 ahead of main in this checkout."],
      [REPLY, "You're on the call-handoff-bugs branch and main is two commits behind."],
      [regression, "The regression tests ran to completion and failed on the release branch."],
      [regression, "On the release branch, the regression tests didn't pass, but they did run to completion."],
      [regression, "The regression tests ran to completion and were unsuccessful on the release branch."],
      [regression, "The regression tests ran to completion and came back red on the release branch."],
      [nightly, "The nightly deployment didn't reach production."],
      [nightly, "The nightly deployment failed to reach production."],
      [config, "The staging deployment configuration isn't valid."],
      [config, "The configuration for the staging deployment is invalid."],
      [timeouts, "The staging deployment finished with zero timeouts."],
      [timeouts, "The staging deployment went through without any timeouts."],
      [timing, "The indexing job finished in two point five seconds."],
      [timing, "The indexing job took two and a half seconds to finish."],
      [dashboard, "The staging dashboard build isn’t just ready for production, it’s already packaged."],
      [multi, "The release branch's regression tests passed.", "The staging dashboard build finished."],
      [multi, "The staging dashboard build is finished, and the release branch's regression tests succeeded."],
      ["The regression tests ran to completion and failed on the release branch.", regression],
      ["The staging deployment configuration isn't valid.", config],
      ["The nightly deployment failed to reach production.", nightly],
      [dashboard, "No, the staging dashboard build is ready for production."],
      [dashboard, "No the staging dashboard build is ready for production."],
      [dashboard, "No, no the staging dashboard build is ready for production."],
      ["PR no 322 is ready for review.", "PR 322 is ready for review."],
      ["PR 322 is ready for review.", "PR no 322 is ready for review."],
      ["Build no 322 passed the staging smoke tests.", "Build 322 passed the staging smoke tests."],
      ["Run no 322 passed the staging smoke tests.", "Run 322 passed the staging smoke tests."],
      ["Wouldn’t you like me to rerun the regression tests on the release branch?", "Would you like me to rerun the regression tests on the release branch?"],
      ["Would you like me to rerun the regression tests on the release branch?", "Wouldn't you like me to rerun the regression tests on the release branch?"],
    ])("voices %s as %s", (reply, ...sentences) => {
      const { tracker, verdicts, say, advance } = rig();
      tracker.offer({ ...offer, text: reply, askedWith: "" });
      for (const sentence of sentences) say(sentence);
      advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(verdicts.map((verdict) => verdict.kind)).toEqual(["voiced"]);
    });
  });

  it.each([
    ["IT tickets are open for the staging outage.", "No IT tickets are open for the staging outage."],
    ["The staging server will issue 503 responses during deployment.", "The staging server will issue no 503 responses during deployment."],
    ["The latest build is ready.", "The latest build is no longer ready."],
    ["Only staging dashboard builds are ready for production.", "Not only staging dashboard builds are ready for production."],
  ])("leaves wording outside the negation check to stem matching: %s / %s", (first, second) => {
    expect(voices(first, [second])).toBe(true);
    expect(voices(second, [first])).toBe(true);
  });

  it.each([
    ["The latest build is ready.", "The latest build is not ready."],
    ["The latest build is ready.", "The latest build isn’t ready."],
    ["The staging build is ready for production.", "The staging build isnʼt ready for production."],
    ["The staging build isn´ t ready for production.", "The staging build is ready for production."],
    ["The staging build is ready for production.", "The staging build isn’ t ready for production."],
    ["The staging build does pass smoke tests.", "The staging build doesn＇t pass smoke tests."],
    ["The staging build doesn＇t pass smoke tests.", "The staging build does pass smoke tests."],
    ["The staging build isn't ready for production.", "The staging build is ready for production."],
    ["The latest build is not ready.", "The latest build is ready."],
    ["The latest build isn't ready.", "The latest build is ready."],
    ["The nightly deployment reached production.", "The nightly deployment never reached production."],
    ["The nightly deployment never reached production.", "The nightly deployment reached production."],
    ["No the latest build is ready.", "No the latest build is not ready."],
    ["The staging build can ship today.", "The staging build cannot ship today."],
    ["The staging build cannot ship today.", "The staging build can ship today."],
    ["I cannot recommend the staging build for production.", "I recommend the staging build for production."],
    ["I recommend the staging build for production.", "I can not recommend the staging build for production."],
    ["The staging dashboard build can, under current policy, go to production.", "The staging dashboard build cannot, under current policy, go to production."],
    ["The staging dashboard build cannot, under current policy, go to production.", "The staging dashboard build can, under current policy, go to production."],
    ["The staging dashboard build can—under current policy—go to production.", "The staging dashboard build cannot—under current policy—go to production."],
    ["The staging dashboard build cannot—under current policy—go to production.", "The staging dashboard build can — under current policy — go to production."],
    ["The staging dashboard build is (ready).", "The staging dashboard build is (not ready)."],
    ["The staging dashboard build is (not ready).", "The staging dashboard build is ready."],
    ["The latest build is never ready.", "The latest build is never not ready."],
    ["The latest build is never not ready.", "The latest build is never ready."],
    ["No errors appeared. The latest build is ready.", "The latest build is not ready."],
  ])("leaves %s unheard when the model says %s", (reply, transcript) => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer({ ...offer, text: reply, askedWith: "" });
    say(transcript);
    expect(verdicts).toEqual([]);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts).toMatchObject([{ kind: "unheard", why: "quiet" }]);
  });

  it("vetoes a reply with a matching opening and a negation-flipped ending", () => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer({ ...offer, text: "The staging dashboard build finished. The regression tests are passing on the release branch.", askedWith: "" });
    say("The staging dashboard build finished.");
    say("The regression tests are not passing on the release branch.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts).toMatchObject([{ kind: "unheard", why: "quiet" }]);
  });

  it.each([
    ["The latest build is ready.", "The latest build is not ready."],
    ["The latest build is not ready.", "The latest build is ready."],
  ])("vetoes a reply when either sentence in one telling contradicts it: %s / %s", (first, second) => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer({ ...offer, text: "The latest build is ready.", askedWith: "" });
    say(first);
    say(second);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts).toMatchObject([{ kind: "unheard", why: "quiet" }]);
  });

  it("does not credit a contradicted reply when a permission takes the floor", () => {
    const { tracker, verdicts, say, userSays } = rig();
    tracker.offer({ ...offer, text: "The staging dashboard build finished. The regression tests are passing on the release branch.", askedWith: "" });
    say("The staging dashboard build finished.");
    say("The regression tests are not passing on the release branch.");
    userSays("please continue");
    tracker.floorTaken();
    expect(verdicts.map((verdict) => verdict.kind)).toEqual(["unheard"]);
  });

  it("voices a shortened reply that preserves negation", () => {
    const reply = "The latest staging build is not ready for the handoff this afternoon.";
    expect(voices(reply, ["The latest staging build isn't ready."])).toBe(true);
  });

  it("does not match a lead-in or a backchannel", () => {
    expect(voices(REPLY, ["Right, I'll pass that along."])).toBe(false);
    expect(voices(REPLY, ["Mm-hmm."])).toBe(false);
  });

  describe("a short reply that gives a count, told without one modifier (bug: \"114 … open issues in the repo\" judged unheard for want of \"agentvox\")", () => {
    const count = "There are 114 open issues in the agentvox repo.";
    const asked = "How many open issues are there?";
    const told = ["There are 114", "open issues in the repo."];

    it("is heard in the two pieces the model spoke it in", () => {
      expect(voices(count, told, asked)).toBe(true);
    });

    it("is heard when the user's words leave the reply only the count and the dropped name", () => {
      expect(voices(count, told, "How many open issues are there in the Agent Vox repo?")).toBe(true);
    });

    it("joins the two pieces when the model's own speech is timed, with a pause shorter than a turn gap between them", () => {
      const { tracker, verdicts, say, advance } = rig();
      tracker.offer({ ...offer, text: count, askedWith: asked });
      say("There are 114", 900);
      tracker.voiceQuiet();
      expect(verdicts).toEqual([]);
      advance(DEFAULT_TURN_GAP_MS);
      say("open issues in the repo.", 1_200);
      tracker.voiceQuiet();
      expect(verdicts).toMatchObject([{ kind: "voiced", reply: { requestId: "d_1" } }]);
    });

    it("does not join two pieces a longer silence separates", () => {
      const { tracker, verdicts, say, advance } = rig();
      tracker.offer({ ...offer, text: count, askedWith: asked });
      say("There are 114", 900);
      advance(DEFAULT_TURN_GAP_MS + 1);
      say("open issues in the repo.", 1_200);
      advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(verdicts).toMatchObject([{ kind: "unheard", why: "quiet" }]);
    });

    it.each<readonly [string, string, string, readonly string[]]>([
      ["the question restated", count, asked, ["So, how many open issues there are."]],
      ["the question restated with the dropped name's neighbours", count, asked, ["I'll count the open issues in the agentvox repo."]],
      ["a lead-in", count, asked, ["Right, let me look at the repo for you."]],
      ["the count left out", count, asked, ["There are open issues in the agentvox repo."]],
      ["another count", count, asked, ["There are 14 open issues in the repo."]],
      ["a longer number that ends in the count", count, asked, ["There are 1,114 open issues in the repo."]],
      ["the count alone", count, asked, ["There are 114"]],
      ["the count without most of the reply", count, asked, ["I found 114 things in the repo."]],
      ["a negation the reply does not have", count, asked, ["There are not 114 open issues in the repo."]],
      ["a negation the reply has, left out", "The 114 agentvox server tests are not flaky.", "Check the server tests.", ["The 114 server tests are flaky."]],
      ["an outcome left out", "All 114 agentvox server tests failed.", "Run the agentvox server tests with 114 in the name, how many ran?", ["All 114 agentvox server tests."]],
      ["an outcome left out, the count new", "The 114 nightly server tests failed.", "Run the nightly server tests.", ["The 114 nightly server tests."]],
      ["the opposite outcome", "The 114 nightly server tests failed.", "Run the nightly server tests.", ["The 114 nightly server tests passed."]],
      ["what happened left out, in a word no list names", "The 114 nightly server jobs stalled.", "How many nightly server jobs are there?", ["There are 114 nightly server jobs."]],
      ["a closing word left out", "The 114 nightly server jobs hung.", "How many nightly server jobs are there?", ["There are 114 nightly server jobs."]],
      ["who did it left out", "Priya merged 114 server fixes.", "Any news on the server fixes?", ["114 server fixes merged."]],
      ["the name the user asked for left out", "The agentvox repo has 114 open issues.", "Which repo has the most open issues?", ["The repo has 114 open issues."]],
      ["a dropped word with no count to vouch for the rest", "The nightly agentvox build on the main branch passed.", "Check the nightly build on the main branch.", ["I'll see whether the nightly build on the main branch passed."]],
      ["a lead-in with a small number and the question restated", "There are 2 open issues in the agentvox repo.", asked, ["Give me 2 seconds while I look at the open issues in the repo."]],
      ["the opposite state", "There are 114 open issues in the agentvox repo.", "How many issues are in the agentvox repo?", ["There are 114 closed issues in the agentvox repo."]],
      ["another subject with the same number", "There are 3 open issues in the agentvox repo.", asked, ["There are 3 open issues in the hearthbot repo."]],
      ["a larger number that starts with it", count, asked, ["There are 114 thousand open issues in the repo."]],
      ["a bound in place of the number", count, asked, ["There are fewer than 114 open issues in the repo."]],
      ["an irregular verb left out mid-sentence", "The 3 server jobs hung overnight.", "How many server jobs ran overnight?", ["There are 3 server jobs overnight."]],
      ["a doer left out", "Priya wrote 3 server fixes.", "Any server fixes?", ["I wrote 3 server fixes."]],
      ["a modifier of what was counted left out", "There are 3 critical issues in the repo.", "How many issues are in the repo?", ["There are 3 issues in the repo."]],
      ["a dropped name in a reply of two sentences", "There are 114 open issues in the agentvox repo. Nothing else changed.", asked, ["There are 114 open issues in the repo."]],
    ])("is still unheard given %s", (_what, reply, askedWith, sentences) => {
      expect(voices(reply, sentences, askedWith)).toBe(false);
    });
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
      const kinds = unheardAfter(({ say, userSays }) => {
        say("Sure, the deploy.", 800);
        userSays("uh huh ");
        say("By the way, the site looks nice.", 1200);
        userSays("yeah ");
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
    tracker.voiceSaid({ text: "Let me see about the parser bug and its tests.", startMs: 4_400, endMs: 4_900, beganAtOrAfter: (stamp) => stamp <= 4_400, arrivedSince: (atMs) => (atMs <= 4_400 ? "Let me see about the parser bug and its tests." : "") });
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
    tracker.voiceSaid({ text, startMs: 4_400, endMs: 7_500, beganAtOrAfter: (stamp) => stamp <= 4_400, arrivedSince: (atMs) => (atMs <= 4_400 ? text : atMs <= 5_100 ? "Claude says the parser is fixed and the tests pass." : "") });
    tracker.voiceQuiet();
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
    tracker.voiceSaid({ text, startMs: 4_700, endMs: 5_600, beganAtOrAfter: (stamp) => stamp <= 5_200, arrivedSince: (atMs) => (atMs <= 5_200 ? text : "") });
    tracker.voiceQuiet();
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
      const { tracker, verdicts, advance, say, userSays } = rig();
      tracker.offer({ ...offer, text: "The deploy finished and the staging site is live.", askedWith: "" });
      userSays("is the staging site live yet");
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
      const { tracker, verdicts, say, userSays } = rig();
      tracker.offer({ ...offer, text: "Done, it shipped to staging.", askedWith: "" });
      userSays("has it shipped yet");
      say("Has it shipped yet?");
      expect(verdicts).toEqual([]);
      say("It's done, it shipped to staging.");
      tracker.voiceQuiet();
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

    // Bug: "CI passed on the branch." has no content word the user did not say ("push the branch",
    // "did CI pass too?"), yet the function word "on" let a restatement voice it.
    it("never voices a reply whose content words are all the user's, on its function words", () => {
      const asked = "push the branch, did CI pass too?";
      expect(judged("CI passed on the branch.", asked, "You want to know if CI passed on the branch.")).toEqual(["unheard"]);
      expect(judged("CI passed on the branch.", asked, "Yes, it is on the branch.")).toEqual(["unheard"]);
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
  it("confirms a complete match when the transcript quiets and records when the model said it", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(offer);
    advance(1200);
    say("You're on call-handoff-bugs, two commits ahead of main.");
    expect(verdicts).toEqual([]);
    advance(700);
    tracker.voiceQuiet();
    expect(verdicts).toEqual([{ kind: "voiced", reply: { ...offer, offeredAt: 0 }, afterMs: 1200 }]);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS * 2);
    expect(verdicts).toHaveLength(1);
  });

  // Bug: the reply reached the model while the user was speaking and was never said.
  it("judges a reply unheard once the conversation has been quiet for the window without it (bug: a reply accepted and never voiced)", () => {
    const { tracker, verdicts, advance, say, userSays } = rig();
    tracker.offer(offer);
    say("Mm-hmm.");
    // The user talks on for 18 s; the window never runs out while they do.
    for (let i = 0; i < 18; i++) {
      advance(1000);
      userSays("and another thing ");
    }
    say("Right, I'll pass that along.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS - 1);
    expect(verdicts).toEqual([]);
    advance(1);
    expect(verdicts).toEqual([{ kind: "unheard", reply: { ...offer, offeredAt: 0 }, why: "quiet" }]);
  });

  // Bug: the model held the reply and spoke it 7.3 s after everyone went quiet.
  it("does not judge a reply the model holds and then speaks within the window", () => {
    const { tracker, verdicts, advance, say, userSays } = rig();
    tracker.offer(offer);
    userSays("okay ");
    advance(7300);
    say("Quick answer: you're on call-handoff-bugs, two commits ahead of main.");
    tracker.voiceQuiet();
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
    tracker.voiceQuiet();
    expect(verdicts.map((v) => v.reply.requestId)).toEqual(["d_2"]);
    expect(tracker.pending().map((r) => r.requestId)).toEqual(["d_1"]);
  });
});

/**
 * A reply from a real call: an explanation, then a count. The voice model spoke
 * "Okay, testing live." and "I'm speaking first, because the permission prompt appears", then a
 * permission question took the floor and the count never came.
 */
const CUT_REPLY =
  "Testing live. I'm speaking first, because the permission prompt appears the moment I run a command. Here's the count: one, two, three, four, five, six, seven, eight, nine, ten, eleven, twelve, thirteen, fourteen, fifteen.";
const CUT_OFFER = { ...offer, text: CUT_REPLY } as const;

describe("a reply spoken only in part", () => {
  // Bug: a permission request landing mid-reply cut it off; its opening sentences carried
  // enough of its words to count as heard, so the rest was never offered again.
  it("is cut when the floor is taken before its end, while the model is still telling it (bug: a reply cut mid-way counted as heard)", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Okay, testing live.");
    say("I'm speaking first, because the permission prompt appears");
    expect(verdicts).toEqual([]);
    tracker.floorTaken();
    expect(verdicts).toEqual([{ kind: "unheard", reply: { ...CUT_OFFER, offeredAt: 0 }, why: "cut" }]);
  });

  it("is voiced once the model reaches its last sentence, in its own words", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live: I'm going first, since the permission prompt shows up when I run a command.");
    expect(verdicts).toEqual([]);
    say("Now the count. One, two, three, four, five, and so on up to fourteen, fifteen.");
    tracker.voiceQuiet();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  // The call loop's run of this: the model was cut three numbers into the count, and those
  // numbers, words of the last sentence, were taken for its end.
  it("is not finished by the start of a long last sentence (bug: the start of a count was taken for the reply's end)", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.");
    say("Here's the count: one, two, three,");
    expect(verdicts).toEqual([]);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  // The live bridge's logged calls: the model condenses most long replies in its own words and
  // drops their last ones. Judging those cut repeated two in five replies on ordinary calls.
  it("is voiced when it goes quiet short of its end with nothing cut into it (bug: a reply the model condensed was offered again)", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.");
    expect(verdicts).toEqual([]);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  // The call loop's run of this: the user asked for a count from one, the model paused after
  // "One,", and that word, the user's own, ended a sentence that was taken for the model moving on.
  it("is cut when the floor is taken in a pause after a sentence of only the user's words (bug: a pause mid-count taken for the reply's end)", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer({ ...CUT_OFFER, askedWith: "explain permission prompts, then count from one to fifteen" });
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    say("One,", 300);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  it("is still followed through a sentence of only function words", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    say("So, is that it?", 500);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  it("is voiced, not cut, when the floor is taken after the user took a turn since it began", () => {
    const { tracker, verdicts, advance, say, userSays } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    advance(3_000);
    userSays("thanks, now check the logs ");
    tracker.floorTaken();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  it("is voiced, not cut, when the floor is taken after the model began a newer reply", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    tracker.offer({ ...offer, requestId: "d_2", text: "The logs are clean and nothing failed overnight." });
    say("The logs are clean, nothing failed overnight.", 2_000);
    tracker.voiceQuiet();
    tracker.floorTaken();
    expect(verdicts.map((v) => [v.kind, v.reply.requestId])).toEqual([
      ["voiced", "d_2"],
      ["voiced", CUT_OFFER.requestId],
    ]);
  });

  // A reply told in fewer words stays followed while anyone keeps talking; a later reply that
  // shares its words was cut, and the older one was judged cut with it.
  it("judges only the reply begun last when the floor is taken, and voices earlier ones (bug: an earlier reply heard in fewer words offered again as cut)", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer({ ...offer, text: "The tests pass and the build is green. I also tidied the fixtures and updated the changelog." });
    say("The tests pass and the build is green.", 2_000);
    tracker.offer({ ...offer, requestId: "d_2", text: "The docs are updated. The docs build is green and the docs tests pass, so next I publish the site and tag the release." });
    say("The docs are updated.", 1_000);
    say("The docs build is green and the docs tests pass,", 1_000);
    tracker.floorTaken();
    expect(verdicts.map((v) => [v.kind === "unheard" ? v.why : v.kind, v.reply.requestId])).toEqual([
      ["voiced", "d_1"],
      ["cut", "d_2"],
    ]);
  });

  it("keeps judging the reply begun last when the model goes back to an earlier reply's words before the floor is taken", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer({ ...offer, text: "The tests pass and the build is green. I also tidied the fixtures and updated the changelog." });
    say("The tests pass and the build is green.", 2_000);
    tracker.offer({ ...offer, requestId: "d_2", text: "The docs are updated. The docs build is green and the docs tests pass, so next I publish the site and tag the release." });
    say("The docs are updated.", 1_000);
    say("The docs build is green and the docs tests pass,", 1_000);
    // Words of the earlier reply again: the model moved on from it when it began the newer one, and
    // going back to it does not move on from the newer one.
    say("I also tidied the fixtures,", 1_000);
    tracker.floorTaken();
    expect(verdicts.map((v) => [v.kind === "unheard" ? v.why : v.kind, v.reply.requestId])).toEqual([
      ["voiced", "d_1"],
      ["cut", "d_2"],
    ]);
  });

  it("records a cut reply's re-offer that a second question cuts into as unheard when the floor is taken", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer({ ...CUT_OFFER, reoffer: true }, { cut: true });
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
    expect(tracker.pending()).toEqual([]);
  });

  // The model said a connective of its own ("Let me count it out") before the pause; its words
  // are not the reply's, and that one sentence was taken for the model having moved on.
  it("is cut when the floor is taken in a pause after a connective sentence of the model's own (bug: a cut reply judged heard)", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    say("Let me count it out for you.", 1_000);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  // The bound is the window after a reply's last words in which the model can still be telling it
  // (REPLY_SENTENCE_GAP_MS): a question that comes within it can be cutting into the reply; one
  // after it cannot.
  it("is cut when the floor is taken as long after its last words as the model can still be telling it", () => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    advance(REPLY_SENTENCE_GAP_MS);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  it("is heard, not cut, when the floor is taken longer after its last words than the model can still be telling it (bug: a reply the model had stopped telling re-offered as cut off)", () => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    advance(REPLY_SENTENCE_GAP_MS + 1);
    tracker.floorTaken();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  it("dates its last words by the arrival of its latest sentence, not only by the fragments before it", () => {
    const { tracker, verdicts, say, speaking, advance } = rig();
    tracker.offer(CUT_OFFER);
    advance(1_000);
    speaking("Testing live.", 1_000);
    advance(4_000);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.");
    advance(REPLY_SENTENCE_GAP_MS);
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  it("stays followed when the floor is taken before it was begun", () => {
    const { tracker, verdicts } = rig();
    tracker.offer(CUT_OFFER);
    tracker.floorTaken();
    expect(verdicts).toEqual([]);
    expect(tracker.pending()).toHaveLength(1);
  });

  it("is still never begun, not cut, when nothing of it was said", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Mm-hmm.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["quiet"]);
  });

  it("is the user's own choice when they spoke over it after it began, before the floor was taken: cut by the user, not unheard", () => {
    const { tracker, verdicts, say, userSays } = rig();
    tracker.offer(CUT_OFFER);
    say("Okay, testing live.");
    say("I'm speaking first, because the permission prompt appears");
    userSays("got it, you can skip the count ");
    tracker.floorTaken();
    expect(verdicts).toEqual([{ kind: "cut-by-user", reply: { ...CUT_OFFER, offeredAt: 0 } }]);
  });

  it("does not take a backchannel from the user for cutting it off", () => {
    const { tracker, verdicts, say, userSays } = rig();
    tracker.offer(CUT_OFFER);
    say("I'm speaking first, because the permission prompt appears");
    userSays("mm-hmm");
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  it("does not count the user speaking before it began as cutting it off", () => {
    const { tracker, verdicts, say, userSays } = rig();
    tracker.offer(CUT_OFFER);
    userSays("and one more thing ");
    say("I'm speaking first, because the permission prompt appears");
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  // The question that takes the floor often shares the reply's words (both name the action), and
  // the user answers it within a turn gap of its fragments.
  it("never takes the user's answer to what took the floor for cutting it off (bug: answering the question counted as cutting the reply short)", () => {
    const { tracker, verdicts, advance, say, speaking, userSays } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    tracker.floorTaken();
    advance(1_000);
    speaking("May I run that command ", 1_000);
    advance(300);
    userSays("yes, go ahead ");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["cut"]);
  });

  it("does not take the user's speech long after the model fell silent for cutting it off: the conversation moved on", () => {
    const { tracker, verdicts, advance, say, userSays } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    advance(4_000);
    userSays("hello? are you there ");
    tracker.floorTaken();
    expect(verdicts.map((v) => (v.kind === "unheard" ? v.why : v.kind))).toEqual(["voiced"]);
  });

  it("takes the user speaking in the middle of a long sentence of it, before that sentence ends, for cutting it off", () => {
    const { tracker, verdicts, advance, say, speaking, userSays } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    advance(3_000);
    speaking("Here's the count: one, two, three, four, ", 3_000);
    userSays("okay, skip the count ");
    tracker.floorTaken();
    expect(verdicts.map((v) => v.kind)).toEqual(["cut-by-user"]);
  });

  it("is voiced, told as far as the model chose, when a newer reply for its request comes after the model stopped saying it", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    advance(3_000);
    tracker.offer({ ...offer, text: "All done, the file is created." });
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
    expect(tracker.pending().map((r) => r.text)).toEqual(["All done, the file is created."]);
  });

  it("is not finished by the user's own words said back at its end", () => {
    const { tracker, verdicts, say } = rig();
    // The last sentence ends in the user's words; only the words before them can show its end.
    tracker.offer({ ...offer, text: "The pipeline checked out and the build is green. Next step, I could deploy the staging branch.", askedWith: "deploy the staging branch" });
    say("The pipeline checked out, and the build is green.", 2_000);
    say("Then deploy the staging branch.", 1_000);
    expect(verdicts).toEqual([]);
    say("Next step is up to you.", 1_000);
    tracker.voiceQuiet();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  it("is replaced by a newer reply that comes while the model is still saying it", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    tracker.offer({ ...offer, text: "All done, the file is created." });
    expect(verdicts.map((v) => v.kind)).toEqual(["superseded"]);
  });

  it("is not replaced while held back: a newer reply that is not sent yet supersedes only one never begun", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer(CUT_OFFER);
    say("Testing live. I'm speaking first, because the permission prompt appears the moment I run a command.", 3_000);
    tracker.supersedeUnbegun(offer.requestId);
    expect(verdicts).toEqual([]);
    tracker.offer({ ...offer, requestId: "d_2", text: REPLY });
    tracker.supersedeUnbegun("d_2");
    expect(verdicts.map((v) => [v.kind, v.reply.requestId])).toEqual([["superseded", "d_2"]]);
  });

  it("keeps a cut reply's re-offer followed when a newer reply for its request arrives", () => {
    const { tracker, verdicts } = rig();
    tracker.offer({ ...CUT_OFFER, reoffer: true }, { cut: true });
    tracker.offer({ ...offer, text: "All done, the file is created." });
    expect(verdicts).toEqual([]);
    expect(tracker.pending()).toHaveLength(2);
  });

  // Bug: a whole reply was judged cut off and offered again when its last sentence came after a
  // backchannel or a pause, which start a new stretch of the model's speech.
  it("is voiced when its end comes after the user backchannels (bug: a whole reply was offered again as cut)", () => {
    const { tracker, verdicts, say, userSays } = rig();
    tracker.offer({ ...offer, text: "The parser is fixed and its tests pass on main. Want me to commit it?", askedWith: "fix the parser" });
    say("The parser is fixed and its tests pass on main.", 2_000);
    userSays("mm-hmm ");
    say("Want me to commit it?", 1_000);
    tracker.voiceQuiet();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  it("is voiced when its end comes after a pause longer than the turn gap (bug: a whole reply was offered again as cut)", () => {
    const { tracker, verdicts, advance, say } = rig();
    tracker.offer({ ...offer, text: "The parser is fixed and its tests pass on main. Want me to commit it?", askedWith: "fix the parser" });
    say("The parser is fixed and its tests pass on main.", 2_000);
    advance(DEFAULT_TURN_GAP_MS + 300);
    say("Want me to commit it?", 1_000);
    tracker.voiceQuiet();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  it("is not voiced by its end alone, without its opening ever having been said", () => {
    const { tracker, verdicts, say } = rig();
    tracker.offer({ ...offer, text: "The parser is fixed and its tests pass on main. Want me to commit it?", askedWith: "fix the parser" });
    say("Want me to commit it?", 1_000);
    expect(verdicts).toEqual([]);
  });

  it("keeps a reply pending when its indistinct ending has not been heard and a permission question cuts it (bug: a cut reply was lost)", () => {
    const { tracker, verdicts, say } = rig();
    const reply = { ...offer, text: "The tests pass on main. Main passes.", askedWith: "" };
    tracker.offer(reply);
    say("The tests pass on main.");
    expect(verdicts).toEqual([]);
    tracker.floorTaken();
    expect(verdicts).toEqual([{ kind: "unheard", reply: { ...reply, offeredAt: 0 }, why: "cut" }]);
  });

  it("voices a reply with an indistinct ending when its full telling ends quietly", () => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer({ ...offer, text: "The tests pass on main. Main passes.", askedWith: "" });
    say("The tests pass on main.");
    say("Main passes.");
    expect(verdicts).toEqual([]);
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });

  it("is judged whole when it is one sentence", () => {
    expect(voices(REPLY, ["It's on a branch."])).toBe(false);
    expect(voices(REPLY, ["You're on call-handoff-bugs, a couple of commits ahead."])).toBe(true);
  });
});

describe("the model's speech in progress", () => {
  // The call loop's real-model run of a permission mid-reply: the model spoke the reply as one long
  // sentence for 11 s; the window ran out before the sentence ended, so the reply was judged
  // unheard while it was being said, and offered again after it had been heard.
  it("keeps the window open while the model is speaking, before its sentence ends (bug: a reply judged unheard while it was being spoken)", () => {
    const { tracker, verdicts, advance, say, speaking } = rig();
    tracker.offer(offer);
    for (let i = 0; i < 12; i++) {
      advance(1000);
      speaking("one, two, ");
    }
    expect(verdicts).toEqual([]);
    say("You're on call-handoff-bugs, two commits ahead of main.");
    tracker.voiceQuiet();
    expect(verdicts.map((v) => v.kind)).toEqual(["voiced"]);
  });
});

// A frame quotes the user's words with each trigger phrase named ("[the hang-up phrase]"), so the
// model reading the quote back says the name's words. They are the user's, not the reply's (bug: a
// reply about the phrase was judged voiced by the model reading the quote).
describe("the words of a phrase's name in a quote", () => {
  it("never count as saying the reply when the model reads the named quote back", () => {
    const { tracker, verdicts, say, advance } = rig();
    tracker.offer({ ...offer, text: "Yes, that phrase.", reoffer: true, askedWith: "", quotedSince: "Is it just this? Hanging up. Or is it longer?" });
    say("You asked whether it is the hang-up phrase.");
    advance(DEFAULT_REPLY_HEARD_WINDOW_MS + 1);
    expect(verdicts.map((v) => v.kind)).not.toContain("voiced");
  });
});
