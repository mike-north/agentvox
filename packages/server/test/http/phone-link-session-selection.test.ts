/**
 * The human phone-link command shares Call's host-dependent session selection:
 * unsupported ownership validation may use the listing, while supported hosts
 * require a current report. Page/session binding must never inherit that fallback.
 * Every listener, report, listing and mailbox belongs to this synthetic fixture.
 *
 * @see ../../../../docs/phone-link.md
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { open } from "../../src/mailbox/crypto.js";
import { answerAad, decodeLink } from "../../src/mailbox/link.js";
import { AgentVoxServer } from "../../src/server.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { privateHome } from "../support/private-home.js";
import { postSocketJson, requireSocket } from "./helpers.js";

/** These control commands represent an engine-attested human action at the plugin boundary. */
const CONTROL = { host: "claude-code", role: "control", id: "selection-command" } as const;
const servers: AgentVoxServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });

/** A private bridge whose report validation and listing can never inspect a real session. */
async function fixture(supported: boolean, validate: () => Promise<number> = () => Promise.resolve(123)) {
  const fake = fakeStore();
  const listed: string[] = [];
  const publicDir = mkdtempSync(join(tmpdir(), "vox-phone-selection-"));
  writeFileSync(join(publicDir, "remote.html"), "<!doctype html><html><head></head><body></body></html>");
  const server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake",
      mailbox: { bucket: "fake-bucket-not-real", region: "us-test-1" } },
    publicDir, home: privateHome(), mailboxStore: fake.store,
    socketValidationSupported: () => Promise.resolve(supported),
    validateSessionSocket: validate,
    resolveListedSession: (sessionId) => {
      listed.push(sessionId);
      return Promise.resolve({ sessionId, socketPath: "/synthetic/123.sock", token: null,
        label: "synthetic-project", cwd: "/synthetic", interrupt: { kind: "none" } });
    },
    commands: { run: () => Promise.resolve(""), close: () => Promise.resolve() },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  servers.push(server);
  const port = await server.listen();
  const socket = requireSocket(server.socketPath);
  let id = 0;
  const send = (name: string, sessionId: string, role: "control" | "media" = "control") => postSocketJson(socket, "/api/surface/commands", {
    surface: { ...CONTROL, role }, command: { type: "command", id: `selection-${String(++id)}`, name, args: { sessionId } },
  });
  const report = (sessionId: string, sequence: number) => postSocketJson(socket, "/api/session-report", {
    sessionId, sequence, socketPath: "/synthetic/123.sock", token: "fixture-only", cwd: "/synthetic",
  });
  return { server, port, fake, listed, send, report };
}

it("an unsupported host binds and mints through Call's listing fallback", async () => {
  const h = await fixture(false);
  const result = await h.send("remoteLink.mintForSession", "listed-session");
  expect(result.body).toMatchObject({ type: "ack" });
  expect(h.listed).toEqual(["listed-session"]);
  expect(h.server.boundSession?.sessionId).toBe("listed-session");
  expect(h.fake.objects.size).toBeGreaterThan(0);
  for (const role of ["control", "media"] as const) {
    const bind = await h.send("session.bind", "another-listed-session", role);
    expect(bind.body).toMatchObject({ type: "rejected" });
  }
  expect(h.listed).toEqual(["listed-session"]);
});

it("a supported host mints only from its current validated report", async () => {
  const h = await fixture(true);
  expect((await h.report("reported-session", 1)).status).toBe(200);
  expect((await h.send("remoteLink.mintForSession", "reported-session")).body).toMatchObject({ type: "ack" });
  expect(h.server.boundSession?.sessionId).toBe("reported-session");
  expect(h.listed).toEqual([]);
});

it("a supported host without a report refuses rather than using the listing", async () => {
  const h = await fixture(true);
  expect((await h.send("remoteLink.mintForSession", "unreported-session")).body).toMatchObject({ type: "rejected" });
  expect(h.server.boundSession).toBeNull();
  expect(h.listed).toEqual([]);
  expect(h.fake.objects.size).toBe(0);
});

it("a retired report cannot be revived by requesting a phone link", async () => {
  const h = await fixture(true);
  expect((await h.report("old-session", 1)).status).toBe(200);
  expect((await h.report("new-session", 2)).status).toBe(200);
  expect((await h.send("remoteLink.mintForSession", "old-session")).body).toMatchObject({ type: "rejected" });
  expect(h.server.boundSession).toBeNull();
  expect(h.listed).toEqual([]);
  expect(h.fake.objects.size).toBe(0);
});

for (const action of ["remoteLink.mintForSession", "call.place"] as const) {
  it(`retirement while validating a report refuses ${action} with its own retry instruction`, async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const held = new Promise<number>(resolve => { release = () => { resolve(123); }; });
    const h = await fixture(true, () => { calls++; return calls === 2 ? held : Promise.resolve(123); });
    let pending: ReturnType<typeof h.send> | undefined;
    try {
      expect((await h.report("old-session", 1)).status).toBe(200);
      pending = h.send(action, "old-session");
      await vi.waitFor(() => { expect(calls).toBe(2); });
      expect((await h.report("new-session", 2)).status).toBe(200);
      release();
      expect((await pending).body).toMatchObject({ type: "rejected", reason: "not-allowed-now",
        message: action === "remoteLink.mintForSession"
          ? "This session changed. Type /agentvox:link in the session you want."
          : "This session changed. Press Call in the session you want." });
      expect(h.server.boundSession).toBeNull();
      expect(h.listed).toEqual([]);
      expect(h.fake.objects.size).toBe(0);
    } finally { release(); await pending; }
  });
}

it("a link made for one session dies when the bridge moves to another, and its phone is told", async () => {
  const h = await fixture(false);
  const { body } = await h.send("remoteLink.mintForSession", "first-session");
  const { id, link } = (body as { result: { id: string; link: string } }).result;
  const ticket = decodeLink(new URL(link).hash);
  if (ticket === null) throw new Error("the link did not decode");
  h.server.bindSession({ sessionId: "second-session", socketPath: "/synthetic/123.sock", token: null,
    label: "second", cwd: "/synthetic", interrupt: { kind: "none" } });
  // The bridge offers no link any more, so nothing reads an offer sent to it.
  const state = await fetch(`http://127.0.0.1:${String(h.port)}/api/surface/snapshot?host=page&role=media&surfaceId=page`);
  expect(((await state.json()) as { state: { remoteLink: unknown } }).state.remoteLink).toBeNull();
  await expect.poll(() => h.fake.objects.has(`calls/${id}/answer`)).toBe(true);
  const answer = h.fake.objects.get(`calls/${id}/answer`) ?? new Uint8Array();
  expect(JSON.parse(await open(ticket.key, answerAad(id), answer))).toEqual({ cancelled: true });
});
