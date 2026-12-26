/**
 * `vox stop`'s follow-up check of the private socket while the bridge is closing. A bridge in
 * the middle of shutdown can reset a connection it has already taken; that says it is still
 * there, not that the check failed, so the stop must keep waiting rather than report failure.
 *
 * @see ../src/stop-command.ts
 */
import { EventEmitter } from "node:events";
import type * as net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const outcomes: string[] = [];
const destroy = vi.fn();

vi.mock("node:net", async (importOriginal) => {
  const real = await importOriginal<typeof net>();
  return {
    ...real,
    connect: () => {
      const socket = Object.assign(new EventEmitter(), { destroy });
      const next = outcomes.shift() ?? "ENOENT";
      queueMicrotask(() => {
        if (next === "pending") return;
        if (next === "connect") socket.emit("connect");
        else socket.emit("error", Object.assign(new Error(next), { code: next }));
      });
      return socket;
    },
  };
});

const { socketAccepts, stopBridge } = await import("../src/stop-command.js");

afterEach(() => {
  outcomes.length = 0;
  destroy.mockClear();
  vi.useRealTimers();
});

describe("socketAccepts while the bridge closes (bug: a reset was reported as an unchecked socket)", () => {
  it("counts a reset as still accepting", async () => {
    outcomes.push("ECONNRESET");
    await expect(socketAccepts(47999)).resolves.toBe(true);
  });

  it("still rejects an error that proves nothing, such as a permission refusal", async () => {
    outcomes.push("EACCES");
    await expect(socketAccepts(47999)).rejects.toMatchObject({ code: "EACCES" });
  });

  it("fails and releases a post-acknowledgment probe still pending at the stop deadline", async () => {
    vi.useFakeTimers();
    outcomes.push("ECONNRESET", "pending");
    const result = stopBridge(47999, false, {
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ ok: true, outcome: "stopping" }), { status: 200 })),
      waitMs: 2_000,
    });
    const settled = vi.fn();
    void result.then(settled);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    const outcome = await result;
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toContain("could not be checked (ETIMEDOUT)");
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it("lets vox stop wait through a reset and report the bridge stopped once the socket is gone", async () => {
    outcomes.push("ECONNRESET", "ENOENT");
    const out = await stopBridge(47999, false, {
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ ok: true, outcome: "stopping" }), { status: 200 })),
      waitMs: 2_000,
    });
    expect(out).toEqual({ code: 0, stdout: "Agent Vox stopped (port 47999).\n", stderr: "" });
  });
});
