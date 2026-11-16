/** Synthetic assertions for the delivery probe's framing and scratch-plugin boundary. */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { renderContextRow } from "../../src/claude/envelope.js";
import { describe, expect, it } from "vitest";
import scenarios from "../../e2e/scenarios/settled-delivery.js";
import { contextRow, elapsedDelivery, patchScratchPlugin, tokensPerMinute } from "../../e2e/harness/settled-delivery.js";
import { startSettledProbe } from "../../e2e/harness/settled-probe.js";
import type { ProbeHost } from "../../e2e/harness/settled-probe.js";

describe("settled exchange delivery", () => {
  it("does not log transcript text in either comparison arm", () => {
    expect(scenarios.every((scenario) => scenario.logTranscript === false)).toBe(true);
  });
  it("measures delivery from a speech-end event and rejects reversed clocks", () => {
    expect(elapsedDelivery({ kind: "speech-end", at: 100 }, { kind: "delivered", at: 275 })).toBe(175);
    expect(() => elapsedDelivery({ kind: "speech-end", at: 100 }, { kind: "delivered", at: 99 })).toThrow();
  });
  it("converts counted input tokens using only observed speech duration", () => {
    expect(tokensPerMinute(30, 20_000)).toBe(90);
    expect(() => tokensPerMinute(30, 0)).toThrow();
  });
  it("frames transcript lines as context and withholds any request to act", () => {
    const row = contextRow(2, ['The user: "Check the branch."', 'Voice agent: "I can help."']);
    expect(row).toContain("[agentvox · context 2]");
    expect(row).toContain('The user: "Check the branch."');
    expect(row).toContain('Voice agent: "I can help."');
    expect(row).toMatch(/do not act/i);
  });
  it("patches the disposable plugin while preserving the production source", () => {
    const source = readFileSync(new URL("../../../../agent-plugins/agentvox/hooks/register.tsx", import.meta.url), "utf8");
    const patched = patchScratchPlugin(source, "/tmp/synthetic");
    expect(patched).toContain('import { startSettledProbe } from "./settled-probe";');
    expect(patched).toContain('startSettledProbe($, "/tmp/synthetic")');
    expect(patched).toContain('text: settledProbe.actSignal(text)');
    expect(patched).not.toContain('$.process.run(["cat"');
  });
  it.each(["manual first", "production first"])("keeps the manual probe as the sole context producer, %s", (order) => {
    const source = readFileSync(new URL("../../../../agent-plugins/agentvox/hooks/register.tsx", import.meta.url), "utf8");
    const rows: string[] = [];
    const manual = contextRow(1, ["synthetic manual context"]);
    const production = renderContextRow(1, [{ speaker: "user", text: "synthetic production context" }], null);
    expect(manual.split("]")[0]).toBe(production.split("]")[0]);
    // Execute the actual clock body from the disposable copy, without starting a host or call.
    const tick = (text: string): void => {
      const body = /\$\.clock\.every\(TICK_MS, \(\) => \{([\s\S]*?)\n {4}\}\);/.exec(text)?.[1];
      if (body === undefined) throw new Error("unknown plugin clock");
      // Polling resolves before the clock reads host identity. No held bridge snapshot means
      // there is no run to report; every host interaction stays synthetic.
      runInNewContext(body, {
        tick: () => Promise.resolve(),
        claim: () => undefined,
        handOverToken: () => undefined,
        claimContext: () => { rows.push(production); },
        $: { session: { id: () => Promise.resolve("synthetic-session") } },
        link: { held: null },
      });
    };
    const deliver = (text: string): void => {
      if (order === "manual first") rows.push(manual);
      tick(text);
      if (order === "production first") rows.push(manual);
    };
    deliver(source);
    expect(rows).toHaveLength(2);
    rows.length = 0;
    deliver(patchScratchPlugin(source, "/tmp/synthetic"));
    expect(rows).toEqual([manual]);
  });

  it("stores each row before acknowledging it and addresses its sequence", async () => {
    const files = new Map<string, string>([["/probe/row-0", '"A synthetic request."']]);
    const host: ProbeHost = {
      fs: { exists: (path) => Promise.resolve(files.has(path)), read: (path) => Promise.resolve(files.get(path) ?? ""), write: (path, text) => { files.set(path, text); return Promise.resolve(); } },
      clock: { every: () => ({ cancel: () => undefined }) },
      session: { model: () => Promise.resolve("fixture"), append: ({ message }) => Promise.resolve({ message, deny: undefined }) },
      model: { complete: () => Promise.resolve({ usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) },
    };
    const probe = startSettledProbe(host, "/probe");
    await probe.poll();
    expect(files.has("/probe/ack-0")).toBe(true);
    const signal = probe.actSignal('[agentvox · request r1] Spoken request from the user:\n"A synthetic request."\nReply for voice with say.');
    expect(signal).toContain("context sequence 0");
    expect(signal).not.toContain("A synthetic request.");
  });
  it("does not acknowledge a refused or rewritten row", async () => {
    const files = new Map<string, string>([["/probe/row-0", "context"]]);
    const host: ProbeHost = {
      fs: { exists: (path) => Promise.resolve(files.has(path)), read: (path) => Promise.resolve(files.get(path) ?? ""), write: (path, text) => { files.set(path, text); return Promise.resolve(); } },
      clock: { every: () => ({ cancel: () => undefined }) },
      session: { model: () => Promise.resolve("fixture"), append: () => Promise.resolve({ deny: "refused", message: undefined }) },
      model: { complete: () => Promise.resolve({ usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) },
    };
    const probe = startSettledProbe(host, "/probe");
    await probe.poll();
    expect(files.has("/probe/ack-0")).toBe(false);
    const rewritten: ProbeHost = { ...host, session: { ...host.session, append: () => Promise.resolve({ message: { content: [{ type: "text", text: "different" }] } }) } };
    await startSettledProbe(rewritten, "/probe").poll();
    expect(files.has("/probe/ack-0")).toBe(false);
  });
  it("writes the counted input totals after the rows are acknowledged", async () => {
    const files = new Map<string, string>([["/probe/row-0", '"One."'], ["/probe/row-1", '"Two."'], ["/probe/token-rows", "sample"]]);
    let calls = 0;
    const host: ProbeHost = {
      fs: { exists: (path) => Promise.resolve(files.has(path)), read: (path) => Promise.resolve(files.get(path) ?? ""), write: (path, text) => { files.set(path, text); return Promise.resolve(); } },
      clock: { every: () => ({ cancel: () => undefined }) },
      session: { model: () => Promise.resolve("fixture"), append: ({ message }) => Promise.resolve({ message }) },
      model: { complete: () => { calls += 1; return Promise.resolve({ usage: { input_tokens: calls === 1 ? 10 : 30, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } }); } },
    };
    const probe = startSettledProbe(host, "/probe");
    await probe.poll();
    await probe.poll();
    expect(files.has("/probe/token-result")).toBe(false);
    await probe.poll();
    expect(JSON.parse(files.get("/probe/token-result") ?? "null")).toEqual({ before: 15, after: 35 });
    await probe.poll();
    expect(calls).toBe(2);
  });
  it("refuses a plugin whose production context clock cannot be isolated", () => {
    const source = readFileSync(new URL("../../../../agent-plugins/agentvox/hooks/register.tsx", import.meta.url), "utf8");
    expect(() => patchScratchPlugin(source.replace("void claimContext();", "void renamedContextClaim();"), "/tmp/synthetic")).toThrow("unexpected scratch plugin shape");
  });
  it("refuses to patch an unknown plugin shape", () => {
    expect(() => patchScratchPlugin('unexpected', '/tmp/synthetic')).toThrow();
  });
});
