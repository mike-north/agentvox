/**
 * Exercises binding, invitation and reply lifetimes on an assembled bridge. Voice and mailbox
 * storage use the same scripted transports as the conformance tests.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { listenResultSchema } from "@agtvox/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { FAKE_SDP_ANSWER, startBridge, type BridgeExtras } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "../mailbox/fake-phone.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { postJson, postSocketJson, requireSocket, startCall } from "./helpers.js";

const SHELL = "10000000-0000-4000-8000-000000000001";
const CLAUDE = { sessionId: "synthetic-claude", socketPath: "/tmp/synthetic-shell-review.sock",
  token: null, label: "Claude project", cwd: "/project", interrupt: { kind: "none" } } as const;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function gate() {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, release: resolve };
}

async function fixture(extras: BridgeExtras = {}) {
  const bridge = await startBridge(0, extras);
  const { server, port } = bridge;
  cleanup.push(() => server.close());
  const socket = requireSocket(server.socketPath);
  const base = `http://127.0.0.1:${String(port)}`;
  let seq = 0;
  const command = (name: string, args: object = {}) => postJson(`${base}/api/surface/commands`, {
    surface: { host: "cli", role: "control", id: "shell-test-control" },
    command: { type: "command", name, id: String(++seq), args },
  });
  const post = (path: string, body: object) => postSocketJson(socket, path, body);
  const bind = () => post("/api/shell/start", { sessionId: SHELL });
  const end = () => post("/api/shell/end", { sessionId: SHELL });
  const listen = (claimId = randomUUID()) => post("/api/tools/listen", { sessionId: SHELL, timeout: 0, claimId });
  const call = () => startCall(base, { clientId: "laptop" });
  return { ...bridge, socket, command, post, bind, end, listen, call };
}

it.each(["connecting", "live"])("bug: ending a %s shell call permits a Claude rebind into it", async (phase) => {
  const voice = gate();
  cleanup.push(() => { voice.release(); return Promise.resolve(); });
  const h = await fixture({ createSession: async () => {
    await voice.promise;
    return { session: { id: "live_shell" }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } };
  } });
  expect((await h.bind()).status).toBe(200);
  const call = h.call();
  if (phase === "live") {
    voice.release();
    await call;
  }
  await expect.poll(() => h.server.stateStore.state.call.phase).toBe(phase);
  expect((await h.end()).status).toBe(200);
  expect((await h.end()).status).toBe(200);
  expect((await h.listen()).status).toBe(409);
  expect((await h.command("session.bind", { sessionId: CLAUDE.sessionId })).body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
  expect(() => { h.server.bindSession(CLAUDE); }).toThrow("A shell session is in a call");
  expect(h.server.stateStore.state.call.phase).toBe(phase);
  expect(h.server.abandonStartup(SHELL)).toBe(false);
  voice.release();
  await call;
  await h.server.endVoice(null, "phone-link-failed");
  h.server.bindSession(CLAUDE);
  expect(h.server.boundSession?.sessionId).toBe(CLAUDE.sessionId);
});

it("bug: an unused invitation survives the end of its issuing shell generation", async () => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  await h.bind();
  const minted = await h.post("/api/shell/invitation", { sessionId: SHELL, user: null });
  expect(minted.status).toBe(200);
  const { link } = minted.body as { link: string };
  const phone = await openOnPhone(fake, link);
  expect(h.server.stateStore.state.remoteLink).toBeTruthy();
  await h.end();
  h.server.bindSession(CLAUDE);
  expect(h.server.stateStore.state.remoteLink).toBeNull();
  const exchange = phone.exchange("v=0 stale", "old-phone");
  void exchange.catch(() => undefined);
  await phone.elapseAnswerWait();
  await expect(exchange).rejects.toThrow();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
});

it("bug: a shell invitation already preparing its answer can take the laptop call after session end", async () => {
  const fake = fakeStore();
  const signing = gate();
  const entered = gate();
  cleanup.push(() => { signing.release(); return Promise.resolve(); });
  const h = await fixture({ mailbox: { timings: FAST_MAILBOX_TIMINGS, store: {
    ...fake.store,
    async presign(...args) {
      if (args[1].endsWith("/status")) {
        entered.release();
        await signing.promise;
      }
      return fake.store.presign(...args);
    },
  } } });
  await h.bind();
  await h.call();
  const minted = await h.post("/api/shell/invitation", { sessionId: SHELL, user: null });
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  const exchange = phone.exchange("v=0 stale", "old-phone");
  void exchange.catch(() => undefined);
  await entered.promise;
  expect((await h.end()).status).toBe(200);
  signing.release();
  await expect.poll(() => h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  await phone.elapseAnswerWait();
  await expect(exchange).rejects.toThrow();
});

it("bug: ending the session during a committed hand-over strands the laptop and phone", async () => {
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "call.moved-to-phone") moving.release(); },
  });
  await h.bind();
  await h.call();
  const minted = await h.post("/api/shell/invitation", { sessionId: SHELL, user: null });
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  const release = h.holdClose();
  const exchange = phone.exchange("v=0 current", "new-phone");
  void exchange.catch(() => undefined);
  try {
    await moving.promise;
    expect((await h.end()).status).toBe(200);
    expect((await h.listen()).status).toBe(409);
  } finally {
    release();
  }
  expect(await exchange).toBe(FAKE_SDP_ANSWER);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
  expect(h.server.stateStore.state.session?.id).toBe(SHELL);
});

it("bug: a disconnected shell start still changes the binding after a queued mint", async () => {
  const fake = fakeStore();
  const signing = gate();
  const entered = gate();
  cleanup.push(() => { signing.release(); return Promise.resolve(); });
  const h = await fixture({ mailbox: { store: {
    ...fake.store,
    async presign(...args) {
      entered.release();
      await signing.promise;
      return fake.store.presign(...args);
    },
  } } });
  h.server.bindSession(CLAUDE);
  const mint = h.command("remoteLink.mintForSession", { sessionId: CLAUDE.sessionId });
  await entered.promise;
  const invoked = vi.spyOn(h.server, "startShellSession");
  const client = request({ socketPath: h.socket, path: "/api/shell/start", method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" } });
  client.on("error", () => undefined);
  client.end(JSON.stringify({ sessionId: SHELL }));
  await expect.poll(() => invoked.mock.calls.length).toBe(1);
  client.destroy();
  await expect.poll(() => invoked.mock.calls[0]?.[1]?.aborted).toBe(true);
  signing.release();
  expect((await mint).body).toMatchObject({ type: "ack" });
  expect(await invoked.mock.results[0]?.value).toBe(false);
  expect(h.server.boundSession?.sessionId).toBe(CLAUDE.sessionId);
  expect((await h.bind()).status).toBe(200);
  const generation = h.server.stateStore.state.session?.bindingGeneration;
  expect((await h.bind()).status).toBe(200);
  expect(h.server.stateStore.state.session?.bindingGeneration).toBe(generation);
});

it("bug: retrying say for an old request finishes a newer turn, and failed transport leaves it stuck", async () => {
  const h = await fixture();
  await h.bind();
  expect((await h.call()).body).toMatchObject({ type: "ack" });
  h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
  for (const [index, id] of ["d_first", "d_second", "d_third"].entries()) {
    const ms = 1000 + index * 1500;
    h.voiceEvent({ event_id: `ev_input_${id}`, type: "session.input_transcript.delta", delta: `Work ${id}`, start_ms: ms, end_ms: ms + 500 });
    h.voiceEvent({ event_id: `ev_delegate_${id}`, type: "session.delegation.created", offset_ms: ms + 600, delegation: { id, target: "client", type: "delegation" } });
    await expect.poll(() => h.server.shellStatus()?.queued).toBe(index + 1);
  }
  const claim = async (id: string): Promise<void> => {
    const result = listenResultSchema.parse((await h.listen()).body);
    expect(result).toMatchObject({ outcome: "request", request: { id } });
    if (result.outcome !== "request") throw new Error("expected shell reservation");
    expect((await h.post("/api/tools/listen/receipt", { sessionId: SHELL, claimId: result.claimId, requestId: id })).status).toBe(200);
  };
  const say = (requestId: string) => h.post("/api/tools/say", { session: SHELL, requestId, text: "Done with this request." });
  const spoken = () => h.voiceSends().filter((event) => event.type === "session.commentary.append" && event.content.includes("Done with this request."));
  await claim("d_first");
  expect((await say("d_first")).body).toMatchObject({ outcome: "sent" });
  expect(spoken()).toHaveLength(1);
  await claim("d_second");
  expect((await say("d_first")).body).toMatchObject({ outcome: "sent" });
  expect(spoken()).toHaveLength(1);
  expect((await h.listen()).body).toEqual({ outcome: "already-listening" });
  h.setVoiceWritable(false);
  expect((await say("d_second")).body).toMatchObject({ outcome: "no-live-call" });
  h.setVoiceWritable(true);
  await claim("d_third");
});
