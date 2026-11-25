/**
 * Tests for the bridge's structured event log: one JSON event per line in a dated file under the
 * events directory, with the run id, a rising sequence number and the correlation ids as top-level
 * keys; size rotation; pruning of old days at start-up; redaction before any sink; and the
 * never-blocks rule (a write that fails is counted, never thrown). Every test runs against a
 * fresh temp directory and a fixed clock.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, the event log)
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 4)
 * @see https://jsonlines.org/
 */
import {
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as files from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EVENTS_DIR, EventLog, eventsDirFromEnv, humanLine, newRunId, terminalStream, transcriptLoggingFromEnv } from "../../src/observability/event-log.js";
import type { EmitInput, LoggedEvent } from "../../src/observability/events.js";

vi.mock("node:fs/promises", { spy: true });

/** The fixed instant every test's clock reports. */
const NOW = new Date("2026-11-02T19:06:13.412Z");
const TODAY_FILE = "bridge-2026-11-02.jsonl";
const RUN = "r_abc123";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vox-events-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openLog(opts: Partial<ConstructorParameters<typeof EventLog>[0]> = {}): EventLog {
  return new EventLog({ dir, run: RUN, now: () => NOW, ...opts });
}

function started(overrides: Partial<EmitInput<"bridge.started">> = {}): EmitInput<"bridge.started"> {
  return {
    level: "info",
    src: "bridge",
    kind: "bridge.started",
    msg: "listening",
    data: { version: "0.0.0", port: 7444, socket: null, pid: 4242 },
    ...overrides,
  };
}

function readLines(file: string): Record<string, unknown>[] {
  return readFileSync(join(dir, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("EventLog", () => {
  it("writes an emitted event as one JSON line in the day's file", async () => {
    const log = openLog();
    log.emit(started({ ids: { request: "item_1", call: "live_1" }, durMs: 12 }));
    await log.close();

    expect(readFileSync(join(dir, TODAY_FILE), "utf8").endsWith("\n")).toBe(true);
    expect(readLines(TODAY_FILE)).toEqual([
      {
        v: 1,
        ts: "2026-11-02T19:06:13.412Z",
        seq: 1,
        run: RUN,
        level: "info",
        src: "bridge",
        kind: "bridge.started",
        msg: "listening",
        // The ids are top-level keys (observability §3.2), not nested under `ids`.
        request: "item_1",
        call: "live_1",
        data: { version: "0.0.0", port: 7444, socket: null, pid: 4242 },
        durMs: 12,
      },
    ]);
  });

  it("raises seq by one per event", async () => {
    const log = openLog();
    log.emit(started());
    log.emit(started());
    log.emit({ level: "info", src: "bridge", kind: "bridge.stopped", msg: "stopped", data: {} });
    await log.close();
    expect(readLines(TODAY_FILE).map((e) => e["seq"])).toEqual([1, 2, 3]);
  });

  it("keeps the log's own run id even when an event names another", async () => {
    const log = openLog();
    log.emit(started({ ids: { run: "r_ffffff", session: "s-1" } }));
    await log.close();
    const [event] = readLines(TODAY_FILE);
    expect(event?.["run"]).toBe(RUN);
    expect(event?.["session"]).toBe("s-1");
  });

  it("rotates to the next numbered file once a file has reached maxFileBytes", async () => {
    // Each line here is between 150 and 300 bytes, so two lines reach the 300-byte cap and the
    // third starts the next file. A line is never split across files.
    const log = openLog({ maxFileBytes: 300 });
    log.emit(started());
    log.emit(started());
    log.emit(started());
    await log.close();
    expect(readLines(TODAY_FILE).map((e) => e["seq"])).toEqual([1, 2]);
    expect(readLines("bridge-2026-11-02-1.jsonl").map((e) => e["seq"])).toEqual([3]);
  });

  it("appends to the newest of today's files when a bridge restarts the same day", async () => {
    writeFileSync(join(dir, TODAY_FILE), '{"seq":1}\n');
    writeFileSync(join(dir, "bridge-2026-11-02-1.jsonl"), '{"seq":2}\n');
    const log = openLog();
    log.emit(started());
    await log.close();
    expect(readLines(TODAY_FILE)).toHaveLength(1);
    expect(readLines("bridge-2026-11-02-1.jsonl").map((e) => e["seq"])).toEqual([2, 1]);
  });

  it("deletes files dated more than keepDays before the clock at construction, and keeps the rest", () => {
    for (const name of [
      "bridge-2026-10-18.jsonl",
      "bridge-2026-10-18-1.jsonl",
      "bridge-2026-10-19.jsonl",
      "bridge-2026-11-01.jsonl",
      "notes.txt",
    ]) {
      writeFileSync(join(dir, name), "");
    }
    openLog({ keepDays: 14 });
    expect(readdirSync(dir).sort()).toEqual(["bridge-2026-10-19.jsonl", "bridge-2026-11-01.jsonl", "notes.txt"]);
  });

  it("redacts a secret in msg or data in the file and in what sinks receive", async () => {
    const received: LoggedEvent[] = [];
    const log = openLog({ sinks: [(e) => received.push(e)] });
    log.emit(
      started({
        msg: "key sk-test-not-real-0123456789abcdef",
        data: { version: "https://b.example/p#m=c2VjcmV0", port: 7444, socket: null, pid: 4242 },
      }),
    );
    await log.close();

    const text = readFileSync(join(dir, TODAY_FILE), "utf8");
    expect(text).not.toContain("sk-test-not-real");
    expect(text).not.toContain("c2VjcmV0");
    expect(readLines(TODAY_FILE)[0]).toMatchObject({
      msg: "key [redacted:openai-key]",
      data: { version: "https://b.example/p#m=[redacted]" },
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.msg).toBe("key [redacted:openai-key]");
    expect(received[0]?.data).toEqual({ version: "https://b.example/p#m=[redacted]", port: 7444, socket: null, pid: 4242 });
  });

  it("keeps an OpenAI project ID out of the event file and terminal line", async () => {
    const projectId = "proj_test_not_real_0123456789abcdef";
    const received: LoggedEvent[] = [];
    const log = openLog({ sinks: [(event) => received.push(event)] });
    log.emit({
      level: "error",
      src: "voice",
      kind: "voice.error",
      msg: `voice: project ${projectId} was refused`,
      data: {
        source: "server",
        code: "invalid_request_error",
        message: `OpenAI project ${projectId} was refused`,
        clientEventId: null,
      },
    });
    await log.close();

    const fileText = readFileSync(join(dir, TODAY_FILE), "utf8");
    expect(fileText).not.toContain(projectId);
    expect(readLines(TODAY_FILE)[0]).toMatchObject({
      msg: "voice: project [redacted:openai-project] was refused",
      data: { message: "OpenAI project [redacted:openai-project] was refused" },
    });
    expect(received).toHaveLength(1);
    const [event] = received;
    if (event === undefined) throw new Error("event sink did not receive the emitted event");
    expect(humanLine(event)).toBe(
      "2026-11-02T19:06:13.412Z error voice voice.error voice: project [redacted:openai-project] was refused",
    );
    expect(humanLine(event)).not.toContain(projectId);
  });

  it("never throws when the directory cannot be written, and counts the lost write", async () => {
    const notADir = join(dir, "plain-file");
    writeFileSync(notADir, "");
    const log = new EventLog({ dir: notADir, run: RUN, now: () => NOW });
    expect(() => {
      log.emit(started());
    }).not.toThrow();
    await log.flush();
    expect(log.writeErrors).toBe(1);
    await log.close();
  });

  it("keeps delivering to the other sinks and the file when one sink throws", async () => {
    const received: string[] = [];
    const log = openLog({
      sinks: [
        () => {
          throw new Error("sink broke");
        },
        (e) => received.push(e.kind),
      ],
    });
    expect(() => {
      log.emit(started());
    }).not.toThrow();
    await log.close();
    expect(received).toEqual(["bridge.started"]);
    expect(readLines(TODAY_FILE)).toHaveLength(1);
  });

  it("ignores events emitted after close", async () => {
    const received: string[] = [];
    const log = openLog({ sinks: [(e) => received.push(e.kind)] });
    log.emit(started());
    await log.close();
    log.emit(started());
    await log.flush();
    expect(received).toEqual(["bridge.started"]);
    expect(readLines(TODAY_FILE)).toHaveLength(1);
  });
});

describe("humanLine", () => {
  it("renders the instant, the padded level, src, kind, the ids and the message", () => {
    const event: LoggedEvent = {
      v: 1,
      ts: "2026-11-02T19:06:13.412Z",
      seq: 7,
      run: RUN,
      level: "info",
      src: "router",
      kind: "request.handed-over",
      msg: "handed to Claude",
      request: "item_1",
      call: "live_1",
      data: { chars: 14 },
    };
    expect(humanLine(event)).toBe("2026-11-02T19:06:13.412Z info  router request.handed-over request=item_1 call=live_1 handed to Claude");
  });

  it("names the narrowest ids first, whatever order they were given in", () => {
    const event: LoggedEvent = {
      v: 1,
      ts: "2026-11-02T19:06:13.412Z",
      seq: 1,
      run: RUN,
      level: "error",
      src: "bridge",
      kind: "bridge.stopped",
      msg: "m",
      session: "s-1",
      call: "live_1",
      permission: "dqkrh",
      data: {},
    };
    expect(humanLine(event)).toBe("2026-11-02T19:06:13.412Z error bridge bridge.stopped permission=dqkrh call=live_1 session=s-1 m");
  });
});

describe("newRunId", () => {
  it("is r_ and six hex characters, fresh each time", () => {
    const a = newRunId();
    const b = newRunId();
    expect(a).toMatch(/^r_[0-9a-f]{6}$/);
    expect(b).toMatch(/^r_[0-9a-f]{6}$/);
    expect(a).not.toBe(b);
  });
});

describe("eventsDirFromEnv", () => {
  it("defaults to ~/.agentvox/events", () => {
    expect(DEFAULT_EVENTS_DIR).toBe(join(homedir(), ".agentvox", "events"));
    expect(eventsDirFromEnv({})).toBe(DEFAULT_EVENTS_DIR);
    expect(eventsDirFromEnv({ VOX_EVENTS_DIR: "" })).toBe(DEFAULT_EVENTS_DIR);
  });

  it("uses VOX_EVENTS_DIR when it is set", () => {
    expect(eventsDirFromEnv({ VOX_EVENTS_DIR: "/tmp/somewhere" })).toBe("/tmp/somewhere");
  });
});

describe("terminalStream", () => {
  it("prints errors on stderr, warnings and information on stdout, and debug events nowhere", () => {
    expect(terminalStream("error")).toBe("stderr");
    expect(terminalStream("warn")).toBe("stdout");
    expect(terminalStream("info")).toBe("stdout");
    expect(terminalStream("debug")).toBeNull();
  });
});

describe("transcriptLoggingFromEnv", () => {
  it("logs spoken text in full unless VOX_LOG_TRANSCRIPT is off", () => {
    expect(transcriptLoggingFromEnv({})).toBe(true);
    expect(transcriptLoggingFromEnv({ VOX_LOG_TRANSCRIPT: "" })).toBe(true);
    expect(transcriptLoggingFromEnv({ VOX_LOG_TRANSCRIPT: "on" })).toBe(true);
    expect(transcriptLoggingFromEnv({ VOX_LOG_TRANSCRIPT: "off" })).toBe(false);
    expect(transcriptLoggingFromEnv({ VOX_LOG_TRANSCRIPT: " OFF " })).toBe(false);
  });
});

describe("EventLog permissions", () => {
  const mode = (path: string): number => statSync(path).mode & 0o777;

  // Regression: the directory and files were created with the umask's defaults (0755 / 0644), so
  // any account on the machine could read the spoken text and working directories in the log.
  it("creates the events directory, and its new parents, owner-only, and the files owner-only", async () => {
    const events = join(dir, "state", "events");
    const log = openLog({ dir: events });
    log.emit(started());
    await log.close();
    expect(mode(join(dir, "state"))).toBe(0o700);
    expect(mode(events)).toBe(0o700);
    expect(mode(join(events, TODAY_FILE))).toBe(0o600);
  });

  it("narrows an existing events directory and its event files at start-up when told it is the bridge's own", () => {
    const events = join(dir, "events");
    mkdirSync(events, { mode: 0o755 });
    chmodSync(events, 0o755);
    const file = join(events, TODAY_FILE);
    writeFileSync(file, "", { mode: 0o644 });
    chmodSync(file, 0o644);
    const other = join(events, "notes.txt");
    writeFileSync(other, "", { mode: 0o644 });
    chmodSync(other, 0o644);
    openLog({ dir: events, narrowDir: true });
    expect(mode(events)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    // Only the log's own files are touched.
    expect(mode(other)).toBe(0o644);
  });

  it("opens an event destination in nonblocking mode so a special file cannot stall log shutdown", async () => {
    const openFile = vi.mocked(files.open);
    openFile.mockClear();
    const log = openLog();
    log.emit(started());
    await log.close();
    const flags = openFile.mock.calls.find(([path]) => path === join(dir, TODAY_FILE))?.[1];
    expect(typeof flags === "number" && (flags & constants.O_NONBLOCK) !== 0).toBe(true);
    expect(log.writeErrors).toBe(0);
  });

  it("leaves a symlinked events directory and its existing log files unchanged", async () => {
    const target = join(dir, "target");
    mkdirSync(target, { mode: 0o755 });
    chmodSync(target, 0o755);
    const file = join(target, TODAY_FILE);
    writeFileSync(file, "", { mode: 0o644 });
    chmodSync(file, 0o644);
    const events = join(dir, "events");
    symlinkSync(target, events);
    const log = openLog({ dir: events, narrowDir: true });
    log.emit(started());
    await log.close();
    expect(mode(target)).toBe(0o755);
    expect(mode(file)).toBe(0o644);
  });

  // Regression: appending by pathname followed a dated symlink and exposed event contents through
  // a target that another account could read.
  it("does not append events through a symlink to a readable file", async () => {
    const target = join(dir, "target");
    writeFileSync(target, "sentinel\n", { mode: 0o644 });
    chmodSync(target, 0o644);
    symlinkSync(target, join(dir, TODAY_FILE));
    const log = openLog({ dir, narrowDir: true });
    log.emit(started());
    await log.close();
    expect(readFileSync(target, "utf8")).toBe("sentinel\n");
    expect(mode(target)).toBe(0o644);
    expect(log.writeErrors).toBe(1);
  });

  // Regression: a VOX_EVENTS_DIR naming an existing directory (a home or a shared folder) had the
  // directory itself narrowed. Only the event files the bridge wrote there are narrowed.
  it("leaves an existing directory it did not create as it is, and narrows only the event files in it", async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);
    const file = join(shared, TODAY_FILE);
    writeFileSync(file, "", { mode: 0o644 });
    chmodSync(file, 0o644);
    const log = openLog({ dir: shared });
    log.emit(started());
    await log.close();
    expect(mode(shared)).toBe(0o755);
    expect(mode(file)).toBe(0o600);
  });
});
