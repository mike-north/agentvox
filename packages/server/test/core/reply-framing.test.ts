/**
 * Pins the exact words `frameReply` gives the voice model for each way a reply can be offered
 * (first, stale, cut, offered again, left by a dropped call, refused) and the precedence between
 * them. Expected strings are written by hand from the wording functions' doc comments in
 * `openai/prompt.ts` and the spoken-reply design
 * (`docs/superpowers/specs/2026-11-09-spoken-reply-notices.md`): they must stay byte for byte
 * what the voice model has always been sent, never regenerated from the function's own output.
 */
import { describe, expect, it } from "vitest";
import { frameReply } from "../../src/core/reply-framing.js";

const user = { name: "the user", nameAtStart: "The user", possessive: "the user's" };
const base = { text: "Done.", saidSince: "Try again", askedWith: "Fix it", user, agent: "Claude" };

describe("reply wording", () => {
  it("sends a first offer plain unless a newer request makes it stale", () => {
    expect(frameReply({ ...base, offer: "first", stale: false })).toBe("Done.");
    expect(frameReply({ ...base, offer: "first", stale: true })).toBe('The user has spoken since Claude wrote this result, saying: "Try again". Say only what still applies, in your own words, and skip anything the user already answered or changed. Claude\'s result: Done.');
  });

  it("names a dropped call even when the reply is stale", () => {
    expect(frameReply({ ...base, offer: "dropped", stale: true })).toBe('Before the call dropped, Claude answered the user\'s request "Fix it", and the user may not have heard all of it. It may be out of date. Since then, the user said: "Try again". Say it now, whole, in your own words, if it still applies, and skip anything the user already answered or changed. Claude\'s result: Done.');
  });

  it("says a cut reply was cut even when stale", () => {
    expect(frameReply({ ...base, offer: "cut", stale: true })).toBe('The user heard only the start of this result: you were cut off before its end. Since then, the user said: "Try again". Say it again now, whole, in your own words, if it still applies, and skip anything the user already answered or changed. Claude\'s result: Done.');
  });

  it("sends a refused reply plain only when neither stale nor followed by speech", () => {
    expect(frameReply({ ...base, saidSince: "", offer: "refused", stale: false })).toBe("Done.");
    expect(frameReply({ ...base, offer: "refused", stale: false })).toBe('The user has spoken since Claude wrote this result, saying: "Try again". Say only what still applies, in your own words, and skip anything the user already answered or changed. Claude\'s result: Done.');
    expect(frameReply({ ...base, saidSince: "", offer: "refused", stale: true })).toBe("The user has spoken since Claude wrote this result. Say only what still applies, in your own words, and skip anything the user already answered or changed. Claude's result: Done.");
  });

  it("frames an unheard offer as stale or as not yet heard", () => {
    expect(frameReply({ ...base, offer: "unheard", stale: true })).toBe('The user has spoken since Claude wrote this result, saying: "Try again". Say only what still applies, in your own words, and skip anything the user already answered or changed. Claude\'s result: Done.');
    expect(frameReply({ ...base, offer: "unheard", stale: false })).toBe('The user has not heard this result yet: it reached you while they were speaking. Since then, the user said: "Try again". Say it now, in your own words, if it still applies, and skip anything the user already answered or changed. Claude\'s result: Done.');
  });
});
