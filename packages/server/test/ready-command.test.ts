/**
 * The `ready` client both agent surfaces share (`ready-command.ts`): how it words each bridge
 * answer and each way the bridge could not be asked, and when it opens the page. Expected text is
 * written by hand from the module's wording; outcomes from `readyResultSchema`.
 *
 * @see ../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseReadyArgs, readyCall, ReadyUsageError } from "../src/ready-command.js";
import type { StopOutcome } from "../src/stop-command.js";

/** A fetch that answers every request with `status` and `body`. */
function answering(status: number, body: unknown): typeof fetch {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** A fetch that fails the way Node's does when the socket refuses, with `code` as the cause. */
function failing(code: string): typeof fetch {
  return () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }));
}

/** What `vox stop` reports once the bridge agreed and exited. */
const STOPPED: StopOutcome = { code: 0, stdout: "Agent Vox stopped (port 4321).\n", stderr: "" };

function run(fetchImpl: typeof fetch, stopOutcome: StopOutcome = STOPPED) {
  const opened: string[] = [];
  const start = vi.fn(() => Promise.resolve(null));
  const stop = vi.fn(() => Promise.resolve(stopOutcome));
  return { opened, start, stop, result: readyCall(4321, "s-1", { fetch: fetchImpl, start, stop, open: (url) => { opened.push(url); } }) };
}

/** A fetch that answers each request in turn with the next of `answers`, repeating the last. */
function answeringInTurn(...answers: readonly (readonly [number, unknown])[]): typeof fetch {
  let next = 0;
  return () => {
    const [status, body] = answers[Math.min(next++, answers.length - 1)] ?? [500, null];
    return answering(status, body)("http://127.0.0.1:4321/api/tools/ready");
  };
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

  // Regression: an idle bridge older than vox made ready tell the agent to ask the person to
  // run vox stop and vox start. Ready now does the replacement itself.
  it("replaces an older idle bridge itself instead of asking the person to restart it", async () => {
    const { opened, start, stop, result } = run(answeringInTurn(
      [404, { error: "not found" }],
      [200, { outcome: "ready", session: { label: "proj" }, pageRaised: true }],
    ));
    expect(await result).toEqual({ ok: true, text: "Ready: Agent Vox is set to talk to this session (proj). The Agent Vox page is in front. No call has started; tell the user to press Call there when they want to talk." });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0] ?? 0);
    expect(opened).toEqual([]);
  });

  it("leaves an older bridge carrying a call alone and passes on why", async () => {
    const refused: StopOutcome = { code: 1, stdout: "", stderr: "vox: a call is up in proj, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.\n" };
    const { start, result } = run(answering(404, { error: "not found" }), refused);
    expect(await result).toEqual({
      ok: false,
      text: "Not readied: the running Agent Vox bridge is older than this vox and has no ready, and it was not replaced: a call is up in proj, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.",
    });
    expect(start).not.toHaveBeenCalled();
  });

  it("says so when the bridge answering after the replacement still has no ready", async () => {
    const { result } = run(answering(404, { error: "not found" }));
    expect((await result).text).toContain("even after replacing the old one");
  });

  it("never stops a bridge that answers the Ready route", async () => {
    const { stop, result } = run(answering(200, { outcome: "busy", starting: false, session: { label: "other" } }));
    expect((await result).ok).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "EPERM"])("points %s socket refusals to the optional exact-command sandbox setup", async (code) => {
    const { result, start } = run(failing(code));
    const link = "https://github.com/mike-north/agentvox/blob/main/docs/configuration.md#ready-with-the-sandbox-on";
    expect((await result).text).toContain(link);
    expect(start).not.toHaveBeenCalled();
    const config = readFileSync(new URL("../../../docs/configuration.md", import.meta.url), "utf8");
    expect(config).toMatch(/### Ready with the sandbox on[\s\S]*?"excludedCommands": \["vox ready"\][\s\S]*?"allow": \["Bash\(vox ready:\*\)"\]/);
    const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
    expect(readme).toContain("docs/configuration.md#ready-with-the-sandbox-on");
  });

  it("discards a successful reply that arrives after cancellation without opening the page", async () => {
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async () => {
      const response = await answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: false })("http://localhost:4321");
      const json = response.json.bind(response);
      vi.spyOn(response, "json").mockImplementation(() => {
        controller.abort();
        return json();
      });
      return response;
    };
    const opened: string[] = [];
    const outcome = await readyCall(4321, "s-1", { fetch: fetchImpl, start: vi.fn(), stop: vi.fn(), open: (url) => { opened.push(url); } }, controller.signal);
    expect(outcome).toEqual({ ok: false, text: "Not readied: the request was cancelled." });
    expect(opened).toEqual([]);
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
