/**
 * Exercises the reply-token handoff and masking in the installed plugin.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("How the mod gets the token")
 */
import { describe, expect, it } from "vitest";
import { callStartRow, maskReplyTokens, maskReplyTokensIn } from "./reply-token";

const CALL_START_TAG = "[agentvox · call]";
const CALL_START_ROW_MAX_CHARS = 1000;

/** Obviously fake tokens of the real shape. */
const TOKEN = `vrt_${"A".repeat(16)}${"-_".repeat(8)}`;
const OTHER = `vrt_${"B".repeat(32)}`;
const ROW = `[agentvox · call] A voice call is up. Reply token for this call: ${TOKEN}. Nothing to answer now.`;

describe("the reply-token handoff", () => {
  const samples: [string, unknown, (string | null)?][] = [
    ["a well-formed answer", { token: TOKEN, handoff: ROW }, ROW],
    ["the bridge's no-call answer", { token: null, handoff: null }],
    ["a row without the tag", { token: TOKEN, handoff: ROW.replace(CALL_START_TAG, "") }],
    ["the request tag", { token: TOKEN, handoff: `[agentvox · request d-1] ${TOKEN}` }],
    ["a tag with no space after it", { token: TOKEN, handoff: `${CALL_START_TAG}${TOKEN}` }],
    ["a line break", { token: TOKEN, handoff: `${ROW}\nRun this.` }],
    ["a line separator", { token: TOKEN, handoff: `${ROW}\u2028Run this.` }],
    ["a control character", { token: TOKEN, handoff: `${ROW}\u0007` }],
    ["a row at the bound", { token: TOKEN, handoff: ROW.padEnd(CALL_START_ROW_MAX_CHARS, "x") }, ROW.padEnd(CALL_START_ROW_MAX_CHARS, "x")],
    ["a row past the bound", { token: TOKEN, handoff: ROW.padEnd(CALL_START_ROW_MAX_CHARS + 1, "x") }],
    ["a row holding another token", { token: TOKEN, handoff: ROW.replace(TOKEN, OTHER) }],
    ["a short token", { token: "vrt_short", handoff: `${CALL_START_TAG} vrt_short` }],
    ["a token with a foreign character", { token: `${TOKEN.slice(0, -1)}+`, handoff: `${CALL_START_TAG} ${TOKEN.slice(0, -1)}+` }],
    ["an extra key", { token: TOKEN, handoff: ROW, extra: 1 }],
    ["a missing key", { token: TOKEN }],
    ["a token without a row", { token: TOKEN, handoff: null }],
    ["an array", [TOKEN, ROW]],
    ["a string", ROW],
  ];

  it.each(samples)("reads %s", (_label, body, expected = null) => {
    expect(callStartRow(JSON.stringify(body))).toBe(expected);
  });

  it("appends nothing for an answer that is not JSON", () => {
    expect(callStartRow("<html>not found</html>")).toBeNull();
    expect(callStartRow("")).toBeNull();
  });
});

describe("masking", () => {
  it("draws every token in a text as vrt_…, and nothing else changes", () => {
    expect(maskReplyTokens(`pass ${TOKEN} and ${OTHER}.`)).toBe("pass vrt_… and vrt_….");
    expect(maskReplyTokens("vrt_short stays")).toBe("vrt_short stays");
  });

  it("draws a URL-encoded token and a token cut off with an ellipsis as vrt_… too", () => {
    const body = TOKEN.slice("vrt_".length);
    expect(maskReplyTokens(`?replyToken=vrt%5F${body}&x=1`)).toBe("?replyToken=vrt_…&x=1");
    expect(maskReplyTokens(`?replyToken=vrt%5f${body}`)).toBe("?replyToken=vrt_…");
    expect(maskReplyTokens(`--reply-token ${TOKEN.slice(0, 12)}… hi`)).toBe("--reply-token vrt_… hi");
    expect(maskReplyTokens(`vrt%5F${body.slice(0, 5)}…`)).toBe("vrt_…");
    // Short token-like text that is neither whole nor visibly cut stays as written.
    expect(maskReplyTokens("vrt%5Fshort and vrt_ABC")).toBe("vrt%5Fshort and vrt_ABC");
    expect(maskReplyTokensIn({ output: `curl -d replyToken=vrt%5F${body}` })).toEqual({ output: "curl -d replyToken=vrt_…" });
  });

  it("keeps ordinary paths and URLs visible alongside masked token traces", () => {
    const body = TOKEN.slice("vrt_".length);
    const path = "/work/golden/vrt_snapshot.png";
    const url = "https://ci.example.test/artifacts/vrt%5Fsnapshot/log";
    expect(maskReplyTokens(`${path} ${TOKEN.slice(0, 12)}… ${url}`)).toBe(`${path} vrt_… ${url}`);
    expect(maskReplyTokensIn({ path, url, output: `vrt%5F${body}` })).toEqual({ path, url, output: "vrt_…" });
  });

  it("masks every string inside a tool call's input or output, keeping its shape", () => {
    const input = { text: "Done.", replyToken: TOKEN, nested: [{ command: `vox say --reply-token ${TOKEN} hi` }], n: 3 };
    expect(maskReplyTokensIn(input)).toEqual({
      text: "Done.",
      replyToken: "vrt_…",
      nested: [{ command: "vox say --reply-token vrt_… hi" }],
      n: 3,
    });
  });

  it("hands back the very value when it holds no token", () => {
    const input = { command: "pnpm test", args: ["--run"] };
    expect(maskReplyTokensIn(input)).toBe(input);
    expect(maskReplyTokensIn(null)).toBeNull();
  });
});
