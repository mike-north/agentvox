/**
 * Exercises binding, invitation and reply lifetimes on an assembled bridge. Voice and mailbox
 * storage use the same scripted transports as the conformance tests.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { commandResultSchemas, listenResultSchema } from "@agtvox/contracts";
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
  const command = (name: string, args: object = {}, role = "control") => postJson(`${base}/api/surface/commands`, {
    surface: { host: "cli", role, id: "shell-test-control" },
    command: { type: "command", name, id: String(++seq), args },
  });
  const post = (path: string, body: object) => postSocketJson(socket, path, body);
  const bind = () => post("/api/shell/start", { sessionId: SHELL });
  const end = () => post("/api/shell/end", { sessionId: SHELL });
  const listen = (claimId = randomUUID()) => post("/api/tools/listen", { sessionId: SHELL, timeout: 0, claimId });
  const call = (clientId = "laptop") => startCall(base, { clientId });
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
  if (phase === "connecting") {
    h.voiceEvent({ event_id: "ev_ready_after_end", type: "session.started", session: { id: "live_shell" } });
    expect(h.voiceSends()).toContainEqual(expect.objectContaining({ type: "session.commentary.append",
      content: expect.stringContaining("The shell session ended.") as unknown }));
  }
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
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  signing.release();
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
  const invoked = vi.spyOn(h.server, "startShellWithInvitation");
  const client = request({ socketPath: h.socket, path: "/api/shell/start", method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" } });
  client.on("error", () => undefined);
  client.end(JSON.stringify({ sessionId: SHELL }));
  await expect.poll(() => invoked.mock.calls.length).toBe(1);
  client.destroy();
  await expect.poll(() => invoked.mock.calls[0]?.[2].aborted).toBe(true);
  signing.release();
  expect((await mint).body).toMatchObject({ type: "ack" });
  expect(await invoked.mock.results[0]?.value).toBeNull();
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
    expect((await h.post("/api/tools/listen/validate", { sessionId: SHELL, deliveryId: result.deliveryId })).status).toBe(200);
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

async function queueRequest(h: Awaited<ReturnType<typeof fixture>>, id = "d_origin"): Promise<void> {
  h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
  h.voiceEvent({ event_id: "ev_input", type: "session.input_transcript.delta", delta: "Check the release", start_ms: 1000, end_ms: 1500 });
  h.voiceEvent({ event_id: "ev_delegate", type: "session.delegation.created", offset_ms: 1600, delegation: { id, target: "client", type: "delegation" } });
  await expect.poll(() => h.server.shellStatus()?.queued).toBe(1);
}

async function takeRequest(h: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  await queueRequest(h);
  const result = listenResultSchema.parse((await h.listen()).body);
  if (result.outcome !== "request") throw new Error("expected shell delivery");
  expect((await h.post("/api/tools/listen/validate", { sessionId: SHELL, deliveryId: result.deliveryId })).status).toBe(200);
  return result.request.id;
}

it.each(["hang-up", "drop"])("bug: a %s lets a different caller hear a shell reply", async (ending) => {
  const h = await fixture();
  await h.bind();
  await h.call("caller-a");
  const requestId = await takeRequest(h);
  if (ending === "hang-up") await h.server.endVoice(null);
  else h.dropCall("connection lost");
  expect((await h.call("caller-b")).body).toMatchObject({ type: "ack" });
  const reply = { session: SHELL, requestId, text: "Caller A's release is ready." };
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "no-live-call" });
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "no-live-call" });
  expect(h.voiceSends()).not.toContainEqual(expect.objectContaining({ content: reply.text }));
  expect(h.server.shellStatus()?.queued).toBe(0);
});

it("allows the originating media surface to recover a dropped call and hear its shell reply", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  h.dropCall("connection lost");
  expect((await h.call()).body).toMatchObject({ type: "ack" });
  const reply = { session: SHELL, requestId, text: "Your release is ready." };
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "sent" });
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({ type: "session.commentary.append", content: reply.text }));
});

it("allows a committed phone handover to receive the laptop call's shell reply", async () => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  const start = await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  const phone = await openOnPhone(fake, (start.body as { link: string }).link);
  expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
  const reply = { session: SHELL, requestId, text: "Your release is ready." };
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "sent" });
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({ type: "session.commentary.append", content: reply.text }));
});

it.each(["shell to Claude", "Claude to shell"])("bug: an ordinary phone link survives a switch from %s", async (direction) => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  if (direction === "shell to Claude") await h.bind();
  else h.server.bindSession(CLAUDE);
  const minted = await h.command("remoteLink.mint", {}, direction === "shell to Claude" ? "media" : "launcher");
  expect(minted.body).toMatchObject({ type: "ack" });
  const { link } = commandResultSchemas["remoteLink.mint"].parse((minted.body as { result: unknown }).result);
  const phone = await openOnPhone(fake, link);
  if (direction === "shell to Claude") {
    await h.end();
    h.server.bindSession(CLAUDE);
  } else {
    await h.bind();
  }
  await h.call();
  const offer = phone.exchange("v=0 old", "uninvited-phone");
  void offer.catch(() => undefined);
  await phone.elapseAnswerWait();
  await expect(offer).rejects.toThrow();
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
});

it("bug: a retired phone offer holds the idle bridge while its signer is still blocked", async () => {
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
  const minted = await h.bind();
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  void phone.exchange("v=0 obsolete", "old-phone").catch(() => undefined);
  await entered.promise;
  expect(h.server.stateStore.state.call.phase).toBe("connecting");
  await h.end();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  h.server.bindSession(CLAUDE);
  expect((await h.call()).body).toMatchObject({ type: "ack" });
});

it("bug: a second laptop call inherits an ended shell binding and replaces its call", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  const sends = h.voiceSends();
  await h.end();
  expect((await h.call("other-laptop")).body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
  expect(h.voiceSends()).toBe(sends);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  await h.server.endVoice(null);
  h.server.bindSession(CLAUDE);
  expect((await h.call("other-laptop")).body).toMatchObject({ type: "ack" });
});

it("bug: a failed reused shell start destroys the previous binding or its queue", async () => {
  const fake = fakeStore();
  let failing = false;
  const h = await fixture({ mailbox: { store: { ...fake.store, presign: (...args) => {
    if (failing) return Promise.reject(new Error("expired test signer"));
    return fake.store.presign(...args);
  } } } });
  const next = "10000000-0000-4000-8000-000000000002";
  h.server.bindSession(CLAUDE);
  failing = true;
  expect((await h.bind()).status).toBe(502);
  expect(h.server.boundSession?.sessionId).toBe(CLAUDE.sessionId);
  failing = false;
  expect((await h.bind()).status).toBe(200);
  await h.call();
  await queueRequest(h);
  await h.server.endVoice(null);
  failing = true;
  expect((await h.post("/api/shell/start", { sessionId: next })).status).toBe(502);
  expect(h.server.shellStatus()).toMatchObject({ id: SHELL, queued: 1 });
  expect((await h.listen()).body).toMatchObject({ outcome: "request", request: { id: "d_origin" } });
});

it("bug: ending a shell session tells the model it reattached to Claude", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  await queueRequest(h);
  const before = h.voiceSends().length;
  await h.end();
  expect(h.voiceSends().slice(before)).toContainEqual(expect.objectContaining({ type: "session.commentary.append",
    content: expect.stringContaining("The shell session ended. Queued work was withdrawn, and this call remains open.") as unknown }));
  expect(h.voiceSends().slice(before)).not.toContainEqual(expect.objectContaining({ content: expect.stringMatching(/Claude|reattached/) as unknown }));
});

it("bug: a reused shell start can replace the binding of a call that opened during minting", async () => {
  const fake = fakeStore();
  const signing = gate();
  const entered = gate();
  cleanup.push(() => { signing.release(); return Promise.resolve(); });
  const h = await fixture({ mailbox: { store: { ...fake.store, async presign(...args) {
    entered.release();
    await signing.promise;
    return fake.store.presign(...args);
  } } } });
  h.server.bindSession(CLAUDE);
  const starting = h.bind();
  await entered.promise;
  expect((await h.call()).body).toMatchObject({ type: "ack" });
  signing.release();
  expect((await starting).status).toBe(409);
  expect(h.server.boundSession?.sessionId).toBe(CLAUDE.sessionId);
  expect(h.server.stateStore.state.call.phase).toBe("live");
});
