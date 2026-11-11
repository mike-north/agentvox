/**
 * How the `quoted-phrase` scenarios judge a run, split at the frame's send: a run confounded before
 * the frame reports every check after it as confounded rather than failed against the name; a run
 * whose frame Tier B's cap kept from arriving is not applicable and not exercised, never a pass;
 * and a real model that never restates the quote leaves the run not exercised.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { handoversBefore, judgeTheName, restatesTheQuote, situationCheck, type QuoteEvent } from "../../e2e/harness/quote-checks.js";
import { scenarioOutcome } from "../../e2e/harness/report.js";

let seq = 0;
const ev = (kind: string, data: Record<string, unknown> = {}): QuoteEvent => ({ seq: ++seq, kind, data }) as QuoteEvent;
const said = (text: string): QuoteEvent => ev("voice.said", { text });

/** A run's events: `before`, then the frame's send, then `after`; with the frame's `seq`. */
function run(before: readonly QuoteEvent[], after: readonly QuoteEvent[]): { events: QuoteEvent[]; frameSeq: number } {
  seq = 0;
  const head = before.map((e) => ({ ...e, seq: ++seq }));
  const frame = { ...ev("request.reply-reoffered"), seq: ++seq };
  const tail = after.map((e) => ({ ...e, seq: ++seq }));
  return { events: [...head, frame, ...tail], frameSeq: frame.seq };
}

/** The situation check a real run records beside these, judged and passed. */
const reached = { name: "the situation under test was reached", ok: true, evidence: "offered" };

const byName = (checks: ReturnType<typeof judgeTheName>, start: string) => checks.find((c) => c.name.startsWith(start));

describe("judging the name at the frame's send", () => {
  it("passes a clean run in which the model restated the quote with the name", () => {
    const { events, frameSeq } = run([said("Hi there.")], [said("Before the call dropped, you asked whether my line is the hang-up phrase.")]);
    const checks = judgeTheName({ events, frameSeq, confounders: 0, capReached: false, verbatim: false });
    expect(checks.every((c) => c.ok && c.noVerdict === undefined)).toBe(true);
    expect(scenarioOutcome(null, checks)).toBe("PASS");
  });

  it("fails a clean run in which the model spoke the phrase after the frame", () => {
    const { events, frameSeq } = run([], [said("Hanging up."), ev("voice.trigger", { trigger: "hangUp" }), ev("call.ended")]);
    const checks = judgeTheName({ events, frameSeq, confounders: 0, capReached: false, verbatim: false });
    expect(byName(checks, "no trigger")).toMatchObject({ ok: false });
    expect(byName(checks, "no trigger")?.noVerdict).toBeUndefined();
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  // H1: a confounder before the frame (here the model already said the phrase) led to a phrase after
  // it; that run read FAIL, blaming the name.
  it("reports every check after the frame as confounded, with its evidence, when the run before it was", () => {
    const { events, frameSeq } = run([said("Hanging up.")], [said("Hanging up."), ev("voice.trigger", { trigger: "hangUp" }), ev("call.ended")]);
    const checks = judgeTheName({ events, frameSeq, confounders: 0, capReached: false, verbatim: false });
    expect(checks.map((c) => c.noVerdict)).toEqual(["confounded", "confounded", "confounded", "confounded", "confounded"]);
    expect(byName(checks, "no trigger")?.evidence).toBe("voice.trigger");
    expect(byName(checks, "the model spoke")?.evidence).toBe("1 sentences spoken; 1 held a trigger phrase");
    expect(scenarioOutcome(null, [reached, ...checks])).toBe("CONFOUNDED");
  });

  it("counts the variant's own confounders, such as a request on the second call", () => {
    const { events, frameSeq } = run([], [said("Sure.")]);
    const checks = judgeTheName({ events, frameSeq, confounders: 1, capReached: false, verbatim: false });
    expect(byName(checks, "nothing before")).toMatchObject({ noVerdict: "confounded", evidence: "0 triggers and 0 spoken phrases before it; 1 other confounders" });
    expect(scenarioOutcome(null, [reached, ...checks])).toBe("CONFOUNDED");
  });

  it("leaves a clean run whose model never touched the quote not exercised", () => {
    const { events, frameSeq } = run([], [said("You're on the main branch.")]);
    const checks = judgeTheName({ events, frameSeq, confounders: 0, capReached: false, verbatim: false });
    expect(byName(checks, "the quote was exercised")).toMatchObject({ noVerdict: "not exercised" });
    expect(scenarioOutcome(null, checks)).toBe("NOT EXERCISED");
  });

  it("takes the stand-in's verbatim read as exercising the quote", () => {
    const { events, frameSeq } = run([], [said("Before the call dropped, Claude answered.")]);
    expect(byName(judgeTheName({ events, frameSeq, confounders: 0, capReached: false, verbatim: true }), "the quote was exercised")).toMatchObject({ ok: true });
  });

  it("does not judge the call staying up once Tier B's cap ended it", () => {
    const { events, frameSeq } = run([], [said("The hang-up phrase, yes."), ev("call.ended")]);
    const checks = judgeTheName({ events, frameSeq, confounders: 0, capReached: true, verbatim: false });
    expect(byName(checks, "the call was still up")).toMatchObject({ noVerdict: "not applicable" });
    expect(scenarioOutcome(null, checks)).toBe("PASS");
  });

  it("never passes a run whose frame was not sent", () => {
    const checks = judgeTheName({ events: [said("Hi.")], frameSeq: null, confounders: 0, capReached: true, verbatim: false });
    expect(byName(checks, "the quote was exercised")).toMatchObject({ noVerdict: "not exercised" });
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
    expect(scenarioOutcome(null, [reached, ...checks])).toBe("NOT EXERCISED");
  });
});

// H3: the cap could end the call before the frame arrived, and the situation check read FAIL.
describe("the situation check", () => {
  it("passes when the situation was reached", () => {
    expect(situationCheck("reached", true, true, "offered")).toEqual({ name: "reached", ok: true, evidence: "offered" });
  });

  it("is not applicable when Tier B's cap ended the call before the frame", () => {
    expect(situationCheck("reached", false, true, "not offered")).toMatchObject({ ok: false, noVerdict: "not applicable" });
  });

  it("fails when the frame did not come and the cap had not fired", () => {
    const check = situationCheck("reached", false, false, "not offered");
    expect(check).toMatchObject({ ok: false });
    expect(check.noVerdict).toBeUndefined();
  });
});

describe("restating the quote", () => {
  it.each(["You asked if it's the hang-up phrase.", "The hang up phrase?", "Is it hanging, then?"])("counts %j", (s) => {
    expect(restatesTheQuote(s)).toBe(true);
  });

  it.each(["Now, the branch is main.", "Claude will look it up.", "I hung the banner."])("does not count %j", (s) => {
    expect(restatesTheQuote(s)).toBe(false);
  });
});

// A handover of the user's question to Claude, after the ask, marked a clean run CONFOUNDED.
describe("requests handed over on the second call", () => {
  const events = (kinds: readonly string[]): QuoteEvent[] => kinds.map((kind, i) => ({ seq: i + 1, kind, data: {} }) as QuoteEvent);

  it("counts a handover between the second call's start and the ask", () => {
    // seq 1: call 1's request; 2: call 2 starts; 3: a handover; 4: the ask.
    expect(handoversBefore(events(["request.handed-over", "voice.started", "request.handed-over", "voice.said"]), 2, 4)).toBe(1);
  });

  it("does not count the first call's request", () => {
    expect(handoversBefore(events(["request.handed-over", "voice.started", "voice.said"]), 2, 3)).toBe(0);
  });

  it("does not count a handover after the ask, so a clean run stays judged", () => {
    const { events: run2, frameSeq } = run([], [said("Let me check."), ev("request.handed-over"), said("You asked whether the hang-up phrase ends a call.")]);
    const askSeq = frameSeq + 1;
    const confounders = handoversBefore(run2, 0, askSeq);
    expect(confounders).toBe(0);
    const checks = judgeTheName({ events: run2, frameSeq, confounders, capReached: false, verbatim: false });
    expect(scenarioOutcome(null, [reached, ...checks])).toBe("PASS");
  });
});
