/**
 * A session's user command asks for its phone invitation through a named control
 * capability, on the requesting connection. Idle bridges bind that session, while
 * another session's live or starting call cannot be moved. It cannot
 * inherit the terminal launcher's authority, or leave the secret in polling state.
 * The real router and mailbox use a fake store and explicitly synthetic sessions.
 * Both host paths are selected explicitly; external commands never reach the machine.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeEnvelopeSchema, commandResultSchemas } from "@agtvox/contracts";
import type { SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoundSession } from "../../src/claude/bound-session.js";
import type { AgentVoxServer } from "../../src/server.js";
import { startBridge, type BridgeExtras } from "../conformance/bridge-fixture.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { FAST_MAILBOX_TIMINGS } from "../mailbox/fake-phone.js";
import { postJson, postSocketJson, requireSocket } from "./helpers.js";

/** The module remains a control surface; it never claims the launcher's role. */
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "user-link-command" };
const HERE = "synthetic-command-session";
let server: AgentVoxServer | undefined;
/** Address of this fixture's kernel-assigned listener. */
let baseUrl: string;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** Synthetic adapter identity: resolving it cannot discover or contact a real session. */
function sessionFor(sessionId: string): BoundSession {
  return { sessionId, socketPath: "/tmp/vox-synthetic-command.sock", token: null,
    label: sessionId === HERE ? "current-project" : "other-project", cwd: "/synthetic-command", interrupt: { kind: "none" } };
}

/** Install only a synthetic adapter with the fixture's fake presence probe. */
function bind(sessionId: string): void {
  server?.bindSession(sessionFor(sessionId));
}

/** Drives the competing call through the entry point a person uses for each phase. */
async function startOtherCall(phase: "live" | "starting"): Promise<void> {
  const path = "/api/surface/commands";
  const body = { surface: phase === "live" ? { host: "page", role: "media", id: "other-page" } : BAND,
    command: { type: "command", id: "other-call", name: phase === "live" ? "call.start" : "call.place",
      args: phase === "live" ? { sdpOffer: "v=0 synthetic offer", bindingGeneration: server?.stateStore.state.session?.bindingGeneration ?? null }
        : { sessionId: "other-session" } } };
  const response = phase === "live" ? await postJson(`${baseUrl}${path}`, body)
    : await postSocketJson(requireSocket(server?.socketPath ?? null), path, body);
  expect(response.body).toMatchObject({ type: "ack" });
}

/** One request with explicit transport choice; responses stay in test memory. */
async function send(surface: SurfaceIdentity, args: unknown, poll = false): Promise<unknown> {
  const response = await fetch(`${baseUrl}/api/surface/commands`, {
    method: "POST", headers: { "content-type": "application/json", origin: baseUrl, connection: "close" },
    body: JSON.stringify({ surface,
      command: { type: "command", id: "mint-for-session", name: "remoteLink.mintForSession", args },
      ...(poll ? { answer: "poll" } : {}) }),
  });
  return response.json();
}

/** A private-home fixture on its own ephemeral port, with no real storage credentials. */
async function fixture(
  mailbox = true,
  resolve: (sessionId: string) => Promise<BoundSession> = sessionId => Promise.resolve(sessionFor(sessionId)),
  extras: BridgeExtras = {},
): Promise<ReturnType<typeof fakeStore>> {
  const fake = fakeStore();
  const started = await startBridge(0, {
    socketValidationSupported: () => Promise.resolve(true),
    commands: { run: () => Promise.reject(new Error("Supported-host selection must not run external commands")),
      close: () => Promise.resolve() },
    resolveBoundSession: resolve,
    ...(mailbox ? { mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } } : {}),
    ...extras,
  });
  server = started.server;
  baseUrl = `http://127.0.0.1:${String(started.port)}`;
  return fake;
}

/**
 * Exercises the real listing parser and inbox existence check without a real process or inbox.
 * Placeholder files satisfy discovery's stat check; no code sends a message through them.
 */
async function listingFixture() {
  const socketDir = mkdtempSync(join(tmpdir(), "vox-command-listing-"));
  writeFileSync(join(socketDir, "123.sock"), "");
  const resolve = vi.fn((_sessionId: string): Promise<BoundSession> => Promise.reject(new Error("Reports must not resolve an unsupported-host action")));
  const validate = vi.fn((_path: string): Promise<number> => Promise.reject(new Error("Unsupported hosts must not validate socket ownership")));
  const run = vi.fn((file: string, args: readonly string[]): Promise<string> => {
    if (file === "claude" && args.join(" ") === "agents --json") {
      return Promise.resolve(JSON.stringify([{ kind: "interactive", pid: 123, sessionId: HERE,
        cwd: "/synthetic-command", name: "current-project" }]));
    }
    // Interrupt discovery sees no terminal capability and cannot inspect the real process table.
    if (file === "tmux" || file === "ps") return Promise.resolve("");
    return Promise.reject(new Error("Unexpected synthetic command"));
  });
  const fake = await fixture(true, resolve, {
    socketValidationSupported: () => Promise.resolve(false),
    commands: { run, close: () => Promise.resolve() },
    validateSessionSocket: validate,
    listingSocketDir: socketDir,
  });
  return { fake, run, resolve, validate, socketDir };
}

describe("the session-command invitation capability through the real router", () => {
  it("preserves an unused person-minted link through an unanswered ring on an unbound bridge", async () => {
    await fixture(true, undefined, { placementWaitMs: () => 40 });
    const launched = server;
    if (launched === undefined) throw new Error("fixture did not start");
    const socket = requireSocket(launched.socketPath);
    const mint = await postSocketJson(socket, "/api/surface/commands", {
      surface: { host: "cli", role: "launcher", id: "person" },
      command: { type: "command", id: "person-link", name: "remoteLink.mint", args: {} },
    });
    expect(mint.body).toMatchObject({ type: "ack" });
    const link = launched.stateStore.state.remoteLink;
    expect(link).not.toBeNull();
    expect((await postSocketJson(socket, "/api/tools/ring", { sessionId: HERE })).status).toBe(200);
    expect(launched.stateStore.state.remoteLink).toEqual(link);
    await vi.waitFor(() => { expect(launched.stateStore.state.call.placement?.status).toBe("lapsed"); });
    expect(launched.stateStore.state.session).toBeNull();
    expect(launched.stateStore.state.remoteLink).toEqual(link);
  });
  it("each invitation fixture owns an independent listener", async () => {
    await fixture();
    const first = server;
    try {
      await fixture();
      expect(server?.socketPath).not.toBe(first?.socketPath);
    } finally {
      await first?.close();
    }
  });

  it("returns the current session's invitation to the control caller, never in shared state", async () => {
    const fake = await fixture();
    bind(HERE);
    const result = bridgeEnvelopeSchema.parse(await send(BAND, { sessionId: HERE }));
    expect(result.type).toBe("ack");
    if (result.type !== "ack") throw new Error("The matching session's command must be accepted");
    const minted = commandResultSchemas["remoteLink.mintForSession"].parse(result.result);
    expect(new URL(minted.link).hash.startsWith("#m=")).toBe(true);
    const page = fake.objects.get(`calls/${minted.id}/index.html`);
    expect(new TextDecoder().decode(page)).toContain('<meta name="voice-mailbox-start-on-open" content="yes" />');
    expect(server?.stateStore.state.remoteLink).toEqual({ id: minted.id, expiresAt: minted.expiresAt });
    expect(JSON.stringify(server?.stateStore.state).includes(minted.link)).toBe(false);
  });

  it("mints through the private socket used by the plugin", async () => {
    await fixture();
    const socketPath = server?.socketPath;
    if (socketPath === null || socketPath === undefined) throw new Error("The fixture must own a private socket");
    const body = await new Promise<unknown>((resolve, reject) => {
      const req = request({ socketPath, path: "/api/surface/commands", method: "POST",
        headers: { host: "127.0.0.1", "content-type": "application/json", connection: "close" } }, res => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", (chunk: string) => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          try { const value: unknown = JSON.parse(text); resolve(value); }
          catch (error) { reject(error instanceof Error ? error : new Error("Invalid fixture response")); }
        });
      });
      req.on("error", reject);
      req.end(JSON.stringify({ surface: BAND,
        command: { type: "command", id: "private-user-link", name: "remoteLink.mintForSession", args: { sessionId: HERE } } }));
    });
    const answer = bridgeEnvelopeSchema.parse(body);
    expect(answer.type).toBe("ack");
    expect(server?.boundSession?.sessionId).toBe(HERE);
  });

  for (const role of ["media", "remote-media", "launcher"] as const) {
    it(`refuses a ${role} caller without minting`, async () => {
      const fake = await fixture();
      bind(HERE);
      expect(await send({ host: "test", role, id: "wrong-role" }, { sessionId: HERE }))
        .toMatchObject({ type: "rejected", reason: "not-allowed" });
      expect(fake.objects.size).toBe(0);
    });
  }

  for (const binding of [null, "another-synthetic-session"] as const) {
    it(`binds an idle bridge to this session before minting (${String(binding)})`, async () => {
      const fake = await fixture();
      if (binding !== null) bind(binding);
      expect(await send(BAND, { sessionId: HERE })).toMatchObject({ type: "ack" });
      expect(server?.boundSession?.sessionId).toBe(HERE);
      expect(fake.objects.size).toBeGreaterThan(0);
      expect(server?.stateStore.state.call.phase).toBe("idle");
      expect(server?.stateStore.state.call.placement).toBeNull();
    });
  }

  for (const phase of ["live", "starting"] as const) {
    it(`refuses another session's ${phase} call by name without changing it`, async () => {
      const fake = await fixture();
      bind("other-session");
      await startOtherCall(phase);
      const before = structuredClone(server?.stateStore.state);
      expect(await send(BAND, { sessionId: HERE })).toMatchObject({ type: "rejected", reason: "not-allowed-now",
        message: `A call is ${phase === "live" ? "up" : "starting"} in other-project; hang it up before binding another session.` });
      expect(server?.boundSession?.sessionId).toBe("other-session");
      expect(server?.stateStore.state).toEqual(before);
      expect(fake.objects.size).toBe(0);
    });
  }

  it("a call starting during session resolution cannot be moved by the delayed mint", async () => {
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const fake = await fixture(true, async sessionId => {
      enter();
      await held;
      return sessionFor(sessionId);
    });
    bind("other-session");
    const pending = send(BAND, { sessionId: HERE });
    try {
      expect(await Promise.race([entered.then(() => true), pending.then(() => false)])).toBe(true);
      const response = await fetch(`${baseUrl}/api/surface/commands`, {
        method: "POST", headers: { "content-type": "application/json", origin: baseUrl, connection: "close" },
        body: JSON.stringify({ surface: { host: "page", role: "media", id: "other-page" },
          command: { type: "command", id: "racing-call", name: "call.start", args: { bindingGeneration: server?.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 synthetic offer" } } }),
      });
      expect(await response.json()).toMatchObject({ type: "ack" });
      const before = structuredClone(server?.stateStore.state);
      release();
      const result = bridgeEnvelopeSchema.parse(await pending);
      expect(result.type).toBe("rejected");
      if (result.type !== "rejected") throw new Error("The late mint must preserve the call that started meanwhile");
      expect(result.message).toContain("other-project");
      expect(server?.boundSession?.sessionId).toBe("other-session");
      expect(server?.stateStore.state).toEqual(before);
      expect(fake.objects.size).toBe(0);
    } finally {
      release();
      await pending.catch(() => undefined);
    }
  });

  it("reports absent mailbox configuration plainly for the matching session", async () => {
    await fixture(false);
    bind(HERE);
    expect(await send(BAND, { sessionId: HERE })).toMatchObject({ type: "rejected", reason: "unavailable",
      message: "Remote links are not configured." });
  });

  it("never mints a link for a stored response", async () => {
    const fake = await fixture();
    bind(HERE);
    expect(await send(BAND, { sessionId: HERE }, true)).toEqual({ ok: true });
    expect(fake.objects.size).toBe(0);
    expect(server?.stateStore.state.remoteLink).toBeNull();
  });
});

describe("the session-command invitation when socket ownership validation is unsupported", () => {
  for (const binding of [null, "other-session"] as const) {
    it(`binds and mints using only a synthetic listing (${String(binding)})`, async () => {
      const { fake, run, resolve, validate, socketDir } = await listingFixture();
      if (binding !== null) bind(binding);
      const answer = bridgeEnvelopeSchema.parse(await send(BAND, { sessionId: HERE }));
      expect(answer.type).toBe("ack");
      if (answer.type !== "ack") throw new Error("The listed session's command must be accepted");
      const minted = commandResultSchemas["remoteLink.mintForSession"].parse(answer.result);
      expect(new URL(minted.link).hash.startsWith("#m=")).toBe(true);
      expect(server?.boundSession).toMatchObject({ sessionId: HERE, label: "current-project",
        socketPath: join(socketDir, "123.sock") });
      expect(run).toHaveBeenCalledWith("claude", ["agents", "--json"]);
      expect(resolve).not.toHaveBeenCalled();
      expect(validate).not.toHaveBeenCalled();
      expect(fake.objects.size).toBeGreaterThan(0);
      expect(server?.stateStore.state.call.phase).toBe("idle");
      expect(server?.stateStore.state.call.placement).toBeNull();
      expect(server?.stateStore.state.remoteLink).toEqual({ id: minted.id, expiresAt: minted.expiresAt });
      expect(JSON.stringify(server?.stateStore.state).includes(minted.link)).toBe(false);
    });
  }

  for (const phase of ["live", "starting"] as const) {
    it(`preserves another session's ${phase} call on an unsupported host`, async () => {
      const { fake, run, resolve, validate } = await listingFixture();
      bind("other-session");
      await startOtherCall(phase);
      const before = structuredClone(server?.stateStore.state);
      expect(await send(BAND, { sessionId: HERE })).toMatchObject({ type: "rejected", reason: "not-allowed-now",
        message: `A call is ${phase === "live" ? "up" : "starting"} in other-project; hang it up before binding another session.` });
      expect(server?.boundSession?.sessionId).toBe("other-session");
      expect(server?.stateStore.state).toEqual(before);
      expect(fake.objects.size).toBe(0);
      expect(run).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(validate).not.toHaveBeenCalled();
    });
  }
});
