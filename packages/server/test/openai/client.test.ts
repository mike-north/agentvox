/**
 * Tests for OpenAI client construction. GPT-Live session creation requires the `OpenAI-Project`
 * header, which the SDK only sends when the client is built with `project`; this guards that
 * wiring so the opaque `403 Voice session access denied` cannot silently return.
 *
 * @see https://developers.openai.com/api/docs/guides/live
 * @see https://developers.openai.com/api/docs/api-reference/authentication
 */
import { describe, expect, it } from "vitest";
import { createOpenAiClient } from "../../src/openai/live-session.js";

describe("createOpenAiClient", () => {
  it("sends the project header when a project id is given", () => {
    const client = createOpenAiClient("sk-test", "proj_abc");
    expect(client.project).toBe("proj_abc");
  });

  it("leaves the project unset when none is given", () => {
    const client = createOpenAiClient("sk-test", null);
    expect(client.project).toBeNull();
  });
});
