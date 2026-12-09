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

/** A fetch that answers every request with `status` and `body`. */
function answering(status: number, body: unknown): typeof fetch {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** A fetch that fails the way Node's does when the socket refuses, with `code` as the cause. */
function failing(code: string): typeof fetch {
  return () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }));
}

function run(fetchImpl: typeof fetch) {
  const opened: string[] = [];
  const start = vi.fn(() => Promise.resolve(null));
  return { opened, start, result: readyCall(4321, "s-1", { fetch: fetchImpl, start, open: (url) => { opened.push(url); } }) };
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

  it("distinguishes an older bridge answering on the private socket", async () => {
    expect((await run(answering(404, { error: "not found" })).result).text).toContain("older than this vox");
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
    const outcome = await readyCall(4321, "s-1", { fetch: fetchImpl, start: vi.fn(), open: (url) => { opened.push(url); } }, controller.signal);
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
