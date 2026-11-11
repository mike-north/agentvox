/**
 * Regression: a child that exits without reading its stdin (curl refusing a connection) made the
 * parent's write fail with EPIPE, and the unhandled `error` on `child.stdin` aborted the whole
 * test run. `feedStdin` must tolerate exactly that and nothing else.
 *
 * @see https://nodejs.org/api/child_process.html#subprocessstdin
 */
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

import { feedStdin } from "./testing/child-stdin";

/**
 * Spawns a child that closes its end of the pipe and lingers, as curl does between failing and
 * exiting, then feeds it after a pause: the pipe is certainly closed, so the write gets EPIPE.
 */
async function feedClosedPipe(input: string): Promise<() => void> {
  const child = spawn("/bin/sh", ["-c", "exec 0<&-; sleep 1"], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  await new Promise<void>((resolve) => setTimeout(resolve, 200));
  const check = feedStdin(child, input);
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  child.kill();
  await closed;
  return check;
}

describe("feedStdin", () => {
  it("tolerates EPIPE from a child that exited without reading (bug: unhandled EPIPE aborted the run)", async () => {
    const check = await feedClosedPipe("x".repeat(1 << 20));
    expect(check).not.toThrow();
  });

  it("delivers the input to a child that reads it", async () => {
    const child = spawn("/bin/sh", ["-c", "cat"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const check = feedStdin(child, "body");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(() => check()).not.toThrow();
    expect(out).toBe("body");
  });

  it("surfaces a stdin error that is not a closed pipe", () => {
    const child = spawn("/bin/sh", ["-c", "cat >/dev/null"], { stdio: ["pipe", "pipe", "pipe"] });
    const check = feedStdin(child, "");
    child.stdin.emit("error", Object.assign(new Error("disk on fire"), { code: "EIO" }));
    child.kill();
    expect(check).toThrow("disk on fire");
  });
});
