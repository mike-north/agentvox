/**
 * The `ready` client both agent surfaces share (`ready-command.ts`): how it words each bridge
 * answer and each way the bridge could not be asked, and when it opens the page. Expected text is
 * written by hand from the module's wording; outcomes from `readyResultSchema`.
 *
 * @see ../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { describe, expect, it } from "vitest";
import { parseReadyArgs, readyCall, ReadyUsageError } from "../src/ready-command.js";

/** A fetch that answers every request with `status` and `body`. */
function answering(status: number, body: unknown): typeof fetch {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** A fetch that fails the way Node's does when the socket refuses, with `code` as the cause. */
function failing(code: string): typeof fetch {
  return () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }));
}

function run(fetchImpl: typeof fetch): { opened: string[]; result: ReturnType<typeof readyCall> } {
  const opened: string[] = [];
  return { opened, result: readyCall(4321, "s-1", { fetch: fetchImpl, open: (url) => { opened.push(url); } }) };
}

describe("readyCall", () => {
  it("does not open a page that the bridge already brought to the front", async () => {
    const { opened, result } = run(answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: true }));
    expect(await result).toEqual({ ok: true, text: "Ready: Agent Vox is set to talk to this session (proj). The Agent Vox page is in front. No call has started; tell the user to press Call there when they want to talk." });
    expect(opened).toEqual([]);
  });

  it("asks the browser to open the page otherwise, and gives its address in case it did not", async () => {
    const { opened, result } = run(answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: false }));
    expect((await result).text).toContain("if it did not appear, the user can open http://127.0.0.1:4321/");
    expect(opened).toEqual(["http://127.0.0.1:4321/"]);
  });

  it("never opens a page for a call already here, which a fresh tab could start", async () => {
    const { opened, result } = run(answering(200, { outcome: "here", session: { label: "proj" }, pageRaised: false }));
    expect(await result).toEqual({ ok: true, text: "A call is already up or starting in this session; nothing changed." });
    expect(opened).toEqual([]);
  });

  it("tells an older bridge without ready apart from one that is not running", async () => {
    expect((await run(answering(404, { error: "not found" })).result).text).toContain("older than this vox");
    expect((await run(failing("ECONNREFUSED")).result).text).toBe("Not readied: Agent Vox is not running on port 4321. Ask the user to start it (vox start), then try again.");
    expect((await run(failing("ENOENT")).result).text).toContain("is not running on port 4321");
  });

  it("does not call a socket it may not open a bridge that is not running", async () => {
    const { result } = run(failing("EACCES"));
    expect((await result).text).toContain("may not open Agent Vox's private socket");
  });

  it("says a timed-out request changed nothing rather than that nothing is running", async () => {
    const { result } = run(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
    expect((await result).text).toContain("did not answer in time");
  });
});

describe("parseReadyArgs", () => {
  it("takes nothing but help", () => {
    expect(parseReadyArgs([])).toEqual({ help: false });
    expect(parseReadyArgs(["--help"])).toEqual({ help: true });
    expect(() => parseReadyArgs(["s-other"])).toThrow(ReadyUsageError);
  });
});
