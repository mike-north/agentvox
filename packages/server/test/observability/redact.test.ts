/**
 * Tests for the event log's redaction pass: every secret shape the observability design names is
 * stripped before an event reaches any sink, and ordinary values (the user's name, ids, counts)
 * pass through untouched. Every fixture is obviously fake.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, "Redaction")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 4; review focus 2)
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 * @see https://www.rfc-editor.org/rfc/rfc8866 (SDP: a session description starts with `v=0`)
 */
import { describe, expect, it } from "vitest";
import { redact } from "../../src/observability/redact.js";

describe("redact", () => {
  it.each([
    'Authorization: Digest username="fixture", nonce="fixture-nonce", response="fixture-response"',
    'Authorization: Basic Zml4dHVyZQ==',
    'authorization: Bearer fixture-token',
    'Proxy-Authorization: Custom first="quoted", second="quoted; secret"',
    'Cookie: session=fixture-session; other="fixture-cookie"',
    'Set-Cookie: session=fixture-session; Path=/; HttpOnly',
    '"Authorization": "Digest first=\\"quoted\\", second=\\"fixture\\""',
    'Authorization: Digest username="fixture",\r\n response="fixture-response"',
  ])("redacts the entire credential header %s", (header) => {
    expect(redact(`Headers:\n${header}\nOther: safe`)).toMatch(/^Headers:\n"?\[redacted:[a-z-]+\]\nOther: safe$/u);
  });

  it("replaces a call's reply token wherever it appears in text, and under a token field", () => {
    const token = `vrt_${"T".repeat(32)}`;
    expect(redact(`say carried ${token}.`)).toBe("say carried [redacted:reply-token].");
    expect(redact({ replyToken: token, msg: `a ${token} b ${token}` })).toEqual({
      replyToken: "[redacted]",
      msg: "a [redacted:reply-token] b [redacted:reply-token]",
    });
    expect(redact("vrt_short stays")).toBe("vrt_short stays");
  });

  it("replaces an OpenAI key in a string", () => {
    expect(redact("key sk-test-not-real-0123456789abcdef")).toBe("key [redacted:openai-key]");
    expect(redact("sk-proj-test_not_real_0123456789abcdef in the middle")).toBe("[redacted:openai-key] in the middle");
  });

  it("replaces OpenAI project IDs in text, assignments and named fields", () => {
    const projectId = "proj_test_not_real_0123456789abcdef";
    expect(redact(`project ${projectId} was refused`)).toBe("project [redacted:openai-project] was refused");
    expect(redact("OPENAI_PROJECT_ID=test-project-not-real command")).toBe("OPENAI_PROJECT_ID=[redacted] command");
    expect(
      redact({
        details: {
          openaiProjectId: "test-project-not-real",
          openai_project_id: projectId,
          message: `project ${projectId}`,
        },
      }),
    ).toEqual({
      details: {
        openaiProjectId: "[redacted]",
        openai_project_id: "[redacted]",
        message: "project [redacted:openai-project]",
      },
    });
  });

  // Regression: OpenAI's 401 text echoes a masked key, whose visible head and tail are still part
  // of the key, and the plain key rule did not match it.
  it("replaces a masked OpenAI key as OpenAI's error text echoes one", () => {
    expect(redact("Incorrect API key provided: sk-...abcd. You can find")).toBe("Incorrect API key provided: [redacted:openai-key] You can find");
    expect(redact("key sk-proj-********************abcd here")).toBe("key [redacted:openai-key] here");
    expect(redact("key sk-fake-**********-key.")).toBe("key [redacted:openai-key]");
    expect(redact("sk-…abcd")).toBe("[redacted:openai-key]");
  });

  it("replaces GitHub tokens", () => {
    for (const prefix of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"]) {
      expect(redact(`push with ${prefix}${"F4k3".repeat(9)} now`)).toBe("push with [redacted:github-token] now");
    }
    expect(redact("ghp_short stays")).toBe("ghp_short stays");
  });

  it("replaces the user and password in a URL and keeps its host", () => {
    expect(redact("clone https://ada:fake-pass@git.example/r.git")).toBe("clone https://[redacted]@git.example/r.git");
    expect(redact("postgres://ada:fake@pass@db.example/app")).toBe("postgres://[redacted]@db.example/app");
    expect(redact("http://localhost:8080/@scope")).toBe("http://localhost:8080/@scope");
  });

  it("replaces values assigned to secret-bearing names", () => {
    expect(redact("STRIPE_SECRET=fake;pass next")).toBe("STRIPE_SECRET=[redacted] next");
    expect(redact('DB_PASSWORD: "fake pass phrase" next')).toBe("DB_PASSWORD: [redacted] next");
    expect(redact('{"NPM_TOKEN":"fake"}')).toBe('{"NPM_TOKEN":[redacted]}');
    // The whole shell word is the value: an escaped or adjoining quote does not end it.
    expect(redact('DB_PASSWORD="ab\\"fake" psql')).toBe("DB_PASSWORD=[redacted] psql");
    expect(redact(`DB_PASSWORD='ab'\\''fake' psql`)).toBe("DB_PASSWORD=[redacted] psql");
    expect(redact('DB_PASSWORD="ab"fake psql')).toBe("DB_PASSWORD=[redacted] psql");
    expect(redact('{\\"API_TOKEN\\": \\"a b;c fake\\"}')).toBe('{\\"API_TOKEN\\": [redacted]}');
    expect(redact('{\\"API_TOKEN\\": \\"a\\\\\\"fake\\", \\"b\\": 1}')).toBe('{\\"API_TOKEN\\": [redacted], \\"b\\": 1}');
    expect(redact("OPENAI_API_KEY=sk-test-not-real-0123456789abcdef x")).toBe("OPENAI_API_KEY=[redacted] x");
    expect(redact("MONKEY=1 KEYBOARD=us")).toBe("MONKEY=1 KEYBOARD=us");
  });

  // Regression: an unbounded head was rescanned from every `sk-`, which took minutes at this size.
  it("bug: repeated key prefixes made the masked-key rule quadratic", { timeout: 5_000 }, () => {
    expect(redact("sk-".repeat(300_000))).toBe("[redacted:openai-key]");
  });

  it("leaves prose that merely starts with sk- alone", () => {
    expect(redact("ask-me later")).toBe("ask-me later");
    expect(redact("sk-learn")).toBe("sk-learn");
  });

  it("replaces the signing parameters of a presigned URL", () => {
    expect(redact("https://b.example/x?X-Amz-Signature=abc123&X-Amz-Credential=AKIATESTNOTREAL0000")).toBe(
      "https://b.example/x?X-Amz-Signature=[redacted]&X-Amz-Credential=[redacted]",
    );
    expect(redact("https://b.example/x?X-Amz-Security-Token=fake-session-token&X-Amz-Expires=60")).toBe(
      "https://b.example/x?X-Amz-Security-Token=[redacted]&X-Amz-Expires=60",
    );
  });

  it("replaces a bare AWS access key id", () => {
    expect(redact("id AKIAFAKEFAKEFAKEFAKE here")).toBe("id [redacted:aws-key] here");
  });

  it("replaces a mailbox link fragment, which carries the link's key", () => {
    expect(redact("https://b.example/p#m=c2VjcmV0")).toBe("https://b.example/p#m=[redacted]");
    expect(redact("open https://b.example/p#m=1.aWQ.a2V5 now")).toBe("open https://b.example/p#m=[redacted] now");
  });

  it("replaces the messaging token in an environment assignment", () => {
    expect(redact("CLAUDE_CODE_MESSAGING_TOKEN=fake-token-123 claude")).toBe("CLAUDE_CODE_MESSAGING_TOKEN=[redacted] claude");
  });

  it("replaces an SDP body with its byte length", () => {
    expect(redact({ sdpOffer: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n" })).toEqual({ sdpOffer: "[sdp 29 bytes]" });
    // A session description is recognised by its shape, whatever field carries it.
    expect(redact({ body: "v=0\r\ns=-\r\n" })).toEqual({ body: "[sdp 10 bytes]" });
  });

  it("replaces whole values under secret-bearing field names, keeping the user's name", () => {
    expect(redact({ token: "anything", link: "https://x#m=k", user: "Ada" })).toEqual({
      token: "[redacted]",
      link: "[redacted]",
      user: "Ada",
    });
    expect(redact({ messagingToken: "t", apiKey: "k", key: new Uint8Array([1, 2]), secret: { nested: 1 } })).toEqual({
      messagingToken: "[redacted]",
      apiKey: "[redacted]",
      key: "[redacted]",
      secret: "[redacted]",
    });
  });

  it("matches a secret field name by its last word only", () => {
    expect(redact({ monkey: "m", tokens: "t", api_key: "k", remoteLink: "l" })).toEqual({
      monkey: "m",
      tokens: "t",
      api_key: "[redacted]",
      remoteLink: "[redacted]",
    });
  });

  it("keeps numbers and booleans under a secret field name, which carry no secret", () => {
    expect(redact({ hasLink: true, tokenCount: 3, link: false })).toEqual({ hasLink: true, tokenCount: 3, link: false });
  });

  it("redacts inside nested objects and arrays", () => {
    expect(redact({ a: [{ b: "sk-test-not-real-0123456789abcdef" }], c: { link: "x" } })).toEqual({
      a: [{ b: "[redacted:openai-key]" }],
      c: { link: "[redacted]" },
    });
  });

  it("passes ordinary values through unchanged", () => {
    expect(redact({ chars: 212, ok: true, none: null, id: "item_1", call: "live_1" })).toEqual({
      chars: 212,
      ok: true,
      none: null,
      id: "item_1",
      call: "live_1",
    });
    expect(redact("posted 212 chars to db7b5d8f")).toBe("posted 212 chars to db7b5d8f");
  });

  it("does not modify its input", () => {
    const input = { token: "t", nested: { text: "sk-test-not-real-0123456789abcdef" } };
    redact(input);
    expect(input).toEqual({ token: "t", nested: { text: "sk-test-not-real-0123456789abcdef" } });
  });

  it("survives a value that refers to itself", () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop["self"] = loop;
    expect(redact(loop)).toEqual({ name: "loop", self: "[circular]" });
  });
});
