/**
 * Integration of a resumed session through the assembled bridge: a real {@link AgentVoxServer} on
 * loopback with its real presence watch, and real Unix sockets standing in for Claude Code inbox
 * sockets. `claude --resume` keeps a session's id but runs it in a new process with a new inbox
 * socket, so the socket the bridge was bound by disappears while the session goes on.
 *
 * Expected behavior: when the bound socket disappears and the session's id is found running behind
 * a new socket, the bridge reaches it there and keeps reporting it reachable (`session.relocated`,
 * no `session.reachability` drop); when the id is found nowhere, it reports the session
 * unreachable, as before. An injected process probe makes a replacement process's exit race
 * deterministic while retaining the real watcher and published bridge state.
 *
 * @see https://code.claude.com/docs/en/cli-reference (`claude --resume`)
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoundSession } from "../src/claude/bound-session.js";
import type { PresenceProbe } from "../src/claude/session-presence.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { AgentVoxServer } from "../src/server.js";
import { privateHome } from "./support/private-home.js";

const SESSION_ID = "sess-resumed";

/** A listening Unix socket at `path`; closing it removes the socket file, as an exiting process does. */
function listenAt(path: string): Promise<Server> {
  return new Promise((resolve) => {
    const inbox = createServer((socket) => socket.end());
    inbox.listen(path, () => {
      resolve(inbox);
    });
  });
}

function closeServer(inbox: Server): Promise<void> {
  return new Promise((resolve) => {
    inbox.close(() => {
      resolve();
    });
  });
}

function sessionAt(socketPath: string): BoundSession {
  return { sessionId: SESSION_ID, socketPath, token: null, label: "resumed-test", cwd: null, interrupt: { kind: "none" } };
}

let dir: string;
let server: AgentVoxServer;
let baseUrl: string;
let events: { kind: string; data: unknown }[];
let open: Server[];

/** Starts a bridge bound to the session at `oldSocket`, whose id `lookUp` resolves afresh. */
async function start(oldSocket: string, lookUp: (sessionId: string) => Promise<BoundSession>, probe?: PresenceProbe): Promise<void> {
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: null, openaiProjectId: null },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    emit: (event) => {
      events.push({ kind: event.kind, data: event.data });
    },
    socketValidationSupported: () => Promise.resolve(true),
    resolveBoundSession: lookUp,
    presence: { intervalMs: 20, ...(probe === undefined ? {} : { probe }) },
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
  server.bindSession(sessionAt(oldSocket));
}

/** The bound session as the bridge's published state describes it to a diagnostic launcher. */
async function sessionState(): Promise<{ reachable: boolean } | null> {
  const res = await fetch(`${baseUrl}/api/surface/snapshot?host=cli&role=launcher&surfaceId=resume-test`);
  const body = (await res.json()) as { state: { session: { reachable: boolean } | null } };
  return body.state.session;
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not met in time");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vox-resume-"));
  events = [];
  open = [];
});

afterEach(async () => {
  await server.close();
  await Promise.all(open.map((inbox) => closeServer(inbox)));
});

describe("a bound session resumed in a new process", () => {
  it("is followed to its new inbox socket and stays reachable", async () => {
    const oldSocket = join(dir, "old.sock");
    const newSocket = join(dir, "new.sock");
    const oldInbox = await listenAt(oldSocket);
    open.push(await listenAt(newSocket));
    await start(oldSocket, (sessionId) => Promise.resolve({ ...sessionAt(newSocket), sessionId }));
    expect((await sessionState())?.reachable).toBe(true);

    // The old process exits: its socket file goes away. The session runs on behind the new one.
    await closeServer(oldInbox);
    await eventually(() => Promise.resolve(events.some((e) => e.kind === "session.relocated")));

    expect((await sessionState())?.reachable).toBe(true);
    expect(events.filter((e) => e.kind === "session.relocated").map((e) => e.data)).toEqual([{ label: "resumed-test" }]);
    expect(events.filter((e) => e.kind === "session.reachability")).toEqual([]);
  });

  it("reads unreachable when its id runs nowhere", async () => {
    const oldSocket = join(dir, "old.sock");
    const oldInbox = await listenAt(oldSocket);
    await start(oldSocket, () => Promise.reject(new Error("No interactive Claude Code session matches")));

    await closeServer(oldInbox);
    await eventually(async () => (await sessionState())?.reachable === false);

    expect(events.filter((e) => e.kind === "session.relocated")).toEqual([]);
    expect(events.filter((e) => e.kind === "session.reachability").map((e) => e.data)).toEqual([
      { label: "resumed-test", reachable: false },
    ]);
  });

  it("reads unreachable when the replacement socket disappears before its first presence check", async () => {
    const oldSocket = join(dir, "old.sock");
    const oldInbox = await listenAt(oldSocket);
    let oldAlive = true;
    // Discovery may finish just as the resumed process exits; its socket is already gone.
    await start(oldSocket, () => Promise.resolve(sessionAt(join(dir, "5151.sock"))), {
      processAlive: () => false,
      socketExists: (path) => Promise.resolve(path === oldSocket && oldAlive),
    });

    await closeServer(oldInbox);
    oldAlive = false;
    await eventually(async () => (await sessionState())?.reachable === false);

    expect(events.filter((e) => e.kind === "session.reachability").map((e) => e.data)).toEqual([
      { label: "resumed-test", reachable: false },
    ]);
  });
});
