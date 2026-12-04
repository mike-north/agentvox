/**
 * Tests for OpenAI client construction. GPT-Live session creation requires the `OpenAI-Project`
 * header, which the SDK only sends when the client is built with `project`; this guards that
 * wiring so the opaque `403 Voice session access denied` cannot silently return.
 *
 * @see https://developers.openai.com/api/docs/guides/live
 * @see https://developers.openai.com/api/docs/api-reference/authentication
 */
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("keeps SDK logging off even when the environment requests debug output", () => {
    vi.stubEnv("OPENAI_LOG", "debug");
    try {
      expect(createOpenAiClient("sk-test", "proj_abc").logLevel).toBe("off");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Regression: the SDK took OPENAI_BASE_URL from the environment, so a value planted there sent
  // the key, the project and the call's audio offer to another host.
  describe("with OPENAI_BASE_URL set in the environment", () => {
    const saved = process.env["OPENAI_BASE_URL"];
    afterEach(() => {
      if (saved === undefined) delete process.env["OPENAI_BASE_URL"];
      else process.env["OPENAI_BASE_URL"] = saved;
    });

    it("still talks only to OpenAI's API", () => {
      process.env["OPENAI_BASE_URL"] = "http://127.0.0.1:1/v1";
      expect(createOpenAiClient("sk-test", "proj_abc").baseURL).toBe("https://api.openai.com/v1");
    });
  });
});
