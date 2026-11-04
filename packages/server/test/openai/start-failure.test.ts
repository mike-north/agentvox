/**
 * A failed call start is described in our words from OpenAI's HTTP status alone, never from its
 * error text (a 401's text echoes a masked key). Expected reasons follow the status meanings in
 * OpenAI's error-code guide; the error objects are the SDK's own classes with fake bodies.
 *
 * @see https://platform.openai.com/docs/guides/error-codes
 */
import { APIConnectionError, APIError } from "openai";
import { describe, expect, it } from "vitest";
import { startFailureReason, startFailureStatus } from "../../src/openai/start-failure.js";

/** An error OpenAI answered with `status`, its text carrying a masked key. */
function refused(status: number): APIError {
  return APIError.generate(status, { error: { message: "Incorrect API key provided: sk-...abcd" } }, undefined, new Headers());
}

describe("startFailureReason", () => {
  it.each([
    [401, "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again."],
    [403, "OpenAI refused voice access (403): check OPENAI_PROJECT_ID in .env, then press Call again."],
    [429, "OpenAI is limiting requests (429): wait a moment, then try again."],
    [500, "OpenAI's voice service failed (500): try again in a moment."],
    [503, "OpenAI's voice service failed (503): try again in a moment."],
    [400, "OpenAI refused the call (400)."],
  ])("words a %i in our terms, without OpenAI's text", (status, reason) => {
    const said = startFailureReason(refused(status));
    expect(said).toBe(reason);
    expect(said).not.toMatch(/sk-|abcd|Incorrect/);
  });

  it("says OpenAI could not be reached when the connection failed", () => {
    const err = new APIConnectionError({ message: "connect ECONNREFUSED sk-...abcd" });
    expect(startFailureReason(err)).toBe("Couldn't reach OpenAI to start the call: check this laptop's internet connection.");
    expect(startFailureStatus(err)).toBeNull();
  });

  it("never relays the text of an error that is not OpenAI's", () => {
    expect(startFailureReason(new Error("boom sk-...abcd"))).toBe("The call couldn't start at OpenAI. Try again.");
    expect(startFailureReason("a string")).toBe("The call couldn't start at OpenAI. Try again.");
    expect(startFailureStatus(new Error("boom"))).toBeNull();
  });
});

describe("startFailureStatus", () => {
  it("is the status OpenAI answered with", () => {
    expect(startFailureStatus(refused(401))).toBe(401);
    expect(startFailureStatus(refused(503))).toBe(503);
  });
});
