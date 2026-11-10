/**
 * Client failures name Agent Vox while preserving diagnostic detail and outcome semantics.
 * Transport rejections are injected so timeouts and unusual network failures are deterministic;
 * the vox UAT and MCP host tests exercise the corresponding real HTTP and command surfaces.
 */
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { inspectBridge } from "../../src/doctor-command.js";
import { mintLink } from "../../src/link-command.js";
import { callBridge } from "../../src/mcp/voice-tools.js";

/** A working directory and home with no `.env`, so the outcome does not depend on the developer's own. */
const NO_PROJECT = { cwd: tmpdir(), home: tmpdir() };

/** An unused target: injected fetch implementations never open a socket. */
const PORT = 45678;

describe("Agent Vox client transport failures", () => {
  it.each([
    [new DOMException("timed out", "TimeoutError"), "Agent Vox did not answer in time", "Agent Vox did not respond in time"],
    [new Error("network unavailable"), "Agent Vox request failed: network unavailable", "Agent Vox request failed: network unavailable"],
  ])("preserves failure outcomes for %s", async (error, diagnostic, sayDiagnostic) => {
    const fetchFailure: typeof fetch = () => Promise.reject(error);

    expect(await inspectBridge(PORT, fetchFailure, NO_PROJECT)).toEqual({ ok: false, message: diagnostic });
    expect(await mintLink(PORT, null, fetchFailure)).toEqual({ code: 1, stdout: "", stderr: `vox: ${diagnostic}\n` });
    expect(await callBridge("say", { text: "Hi." }, { port: PORT, sessionId: null }, fetchFailure)).toEqual({
      isError: true,
      content: [{ type: "text", text: sayDiagnostic }],
    });
  });
});
