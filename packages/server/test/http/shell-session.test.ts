/**
 * Exercises binding, invitation and reply lifetimes on an assembled bridge. Voice and mailbox
 * storage use the same scripted transports as the conformance tests.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_BUNDLE } from "../support/server-build.js";
import { dirname } from "node:path";
import { DEFAULT_REPLY_HEARD_WINDOW_MS } from "../../src/core/reply-tracker.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { NOTICE_WAIT_CAP_MS } from "../../src/shell/disposition.js";
import { OWED_SPEECH_RETRY_MS } from "../../src/shell/owed-speech.js";
import { MAILBOX_URL_TTL_MS } from "../../src/mailbox/mailbox.js";
import { openMailboxState } from "../../src/mailbox/call-objects.js";
import { STAGED_TRANSCRIPT_LIMIT } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { getEncoding } from "js-tiktoken";
import { commandResultSchemas, listenResultSchema, SAY_TOKEN_LIMIT } from "@agtvox/contracts";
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
  // A test can time out while awaiting an event with its application clock still frozen.
  vi.useRealTimers();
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
  cleanup.push(async () => { await server.endVoice(null); await server.close(); });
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

/** A bound shell session in a laptop call whose spoken request the agent has taken, recording each call's instructions. */
async function briefedShellCall(extras: BridgeExtras = {}) {
  const instructions: string[] = [];
  const h = await fixture({ ...extras, createSession: (params) => {
    instructions.push(params.session.instructions ?? "");
    return Promise.resolve({ session: { id: `live_${String(instructions.length)}` }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } });
  } });
  const start = await h.bind();
  expect(start.status).toBe(200);
  await h.call();
  await takeRequest(h);
  return { h, instructions, link: (start.body as { link?: string }).link };
}

it("carries the work brief from a shell call on the laptop to the phone", async () => {
  const fake = fakeStore();
  const { instructions, link } = await briefedShellCall({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  if (link === undefined) throw new Error("test invitation unavailable");
  const phone = await openOnPhone(fake, link);
  expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
  expect(instructions).toHaveLength(2);
  expect(instructions[1]).toMatch(/# Work at call setup[^]*Latest request made by voice: "/u);
});

it.each([
  { caller: "laptop", carried: true },
  { caller: "other-laptop", carried: false },
])("after a dropped shell call, a call from $caller carries the work brief: $carried", async ({ caller, carried }) => {
  const { h, instructions } = await briefedShellCall();
  h.dropCall("connection lost");
  expect((await h.call(caller)).body).toMatchObject({ type: "ack" });
  expect(instructions).toHaveLength(2);
  expect(instructions[1]?.includes("Latest request made by voice")).toBe(carried);
  expect(instructions[1]?.includes("# Work at call setup")).toBe(carried);
});

it("starts an independent shell call with an empty work brief", async () => {
  const instructions: string[] = [];
  const h = await fixture({ createSession: (params) => {
    instructions.push(params.session.instructions ?? "");
    return Promise.resolve({ session: { id: `live_${String(instructions.length)}` }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } });
  } });
  expect((await h.bind()).status).toBe(200);
  await h.call();
  h.voiceEvent({ type: "session.started", event_id: "started", session: { id: "live_1" } });
  h.voiceEvent({ type: "session.input_transcript.delta", event_id: "input", delta: "Repair the heading parser.", start_ms: 1000, end_ms: 1500 });
  h.voiceEvent({ type: "session.delegation.created", event_id: "delegate", offset_ms: 2000, delegation: { id: "shell-brief", target: "client", type: "delegation" } });
  await expect.poll(() => h.server.shellStatus()?.queued).toBe(1);
  expect((await h.listen()).status).toBe(200);
  await h.server.endVoice("laptop");
  await h.call("other-laptop");
  expect(instructions).toHaveLength(2);
  expect(instructions[1]).not.toContain("# Work at call setup");
  expect(instructions[1]).not.toContain("Repair the heading parser.");
});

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

it("bug: an ended shell session pins a laptop call whose start response disconnected", async () => {
  const voice = gate();
  const entered = gate();
  const cancelled = gate();
  cleanup.push(() => { voice.release(); return Promise.resolve(); });
  const h = await fixture({
    setupReconnectMs: 0,
    createSession: async () => {
      entered.release();
      await voice.promise;
      return { session: { id: "live_abandoned" }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } };
    },
    emit: (event) => { if (event.kind === "call.setup-cancelled") cancelled.release(); },
  });
  expect((await h.bind()).status).toBe(200);
  const client = request({
    hostname: "127.0.0.1", port: h.port, path: "/api/surface/commands", method: "POST",
    headers: { "content-type": "application/json", origin: `http://127.0.0.1:${String(h.port)}` },
  });
  client.on("error", () => undefined);
  client.end(JSON.stringify({
    surface: { host: "page", role: "media", id: "abandoning-page" },
    command: { type: "command", name: "call.start", id: "start", args: { bindingGeneration: h.server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" } },
  }));
  await entered.promise;
  expect((await h.end()).status).toBe(200);
  expect(h.server.stateStore.state.call.phase).toBe("connecting");
  client.destroy();
  await expect.poll(() => h.server.stateStore.state.call.phase).toBe("idle");
  voice.release();
  await cancelled.promise;
  await expect.poll(() => h.server.stateStore.state.call.phase).toBe("idle");
  h.server.bindSession(CLAUDE);
  expect(h.server.boundSession?.sessionId).toBe(CLAUDE.sessionId);
});

it("bug: private-socket recovery requires the original start connection or revives a retired invitation", async () => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  const started = await h.bind();
  expect(started.status).toBe(200);
  const generation = h.server.stateStore.state.session?.bindingGeneration;
  const recover = (sessionId: string) => h.post("/api/shell/start-result", { sessionId });
  const published = h.server.shellStatus()?.id;
  expect(published).toBe(SHELL);
  expect(await recover(published ?? "")).toMatchObject({ status: 200, body: started.body });
  expect(h.server.stateStore.state.session?.bindingGeneration).toBe(generation);
  expect((await recover(randomUUID())).status).toBe(409);
  await h.end();
  expect((await recover(SHELL)).status).toBe(409);
});

it("bug: an unused invitation survives the end of its issuing shell generation", async () => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  await h.bind();
  const minted = await h.post("/api/shell/invitation", { sessionId: SHELL, user: null });
  expect(minted.status).toBe(200);
  const { link } = minted.body as { link: string };
  const phone = await openOnPhone(fake, link);
  expect(new TextDecoder().decode(fake.objects.get(`calls/${phone.link.id}/index.html`))).not.toContain("voice-mailbox-start-on-open");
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

it("bug: ending a shell session before the phone sideband opens moves the laptop call", async () => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS }, connectingSideband: 2 });
  const minted = await h.bind();
  await h.call();
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  const exchange = phone.exchange("v=0 current", "new-phone");
  void exchange.catch(() => undefined);
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
  expect((await h.end()).status).toBe(200);
  await expect(exchange).rejects.toThrow("Couldn't start the call on your phone.");
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
});

it("bug: ending the session during a committed hand-over strands the laptop and phone", async () => {
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  await h.bind();
  await h.call();
  const minted = await h.post("/api/shell/invitation", { sessionId: SHELL, user: null });
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  const release = h.holdClose();
  const exchange = phone.exchange("v=0 current", "new-phone");
  void exchange.catch(() => undefined);
  try {
    expect(await exchange).toBe(FAKE_SDP_ANSWER);
    h.voiceEvent({ event_id: "ev_phone_ready", type: "session.started", session: { id: "live_2" } });
    await moving.promise;
    expect((await h.end()).status).toBe(200);
    expect((await h.listen()).status).toBe(409);
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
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
  expect((await h.post("/api/shell/start-result", { sessionId: SHELL })).body).toMatchObject({ sessionId: SHELL, link: expect.any(String) as unknown });
  expect(h.server.stateStore.state.session?.bindingGeneration).toBe(generation);
});

it("bug: replaying a completed reply or temporarily refusing a reply advances the shell FIFO", async () => {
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
  expect((await say("d_second")).body).toMatchObject({ outcome: "reply-unavailable" });
  expect(spoken()).toHaveLength(1);
  expect((await h.listen()).body).toEqual({ outcome: "already-listening" });
  h.setVoiceWritable(true);
  expect((await say("d_second")).body).toMatchObject({ outcome: "sent" });
  expect(spoken()).toHaveLength(2);
  await claim("d_third");
});

async function queueRequest(h: Awaited<ReturnType<typeof fixture>>, id = "d_origin", text = "Check the release", queued = 1): Promise<void> {
  h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
  const start = id === "d_origin" ? 1000 : 3000;
  h.voiceEvent({ event_id: `ev_input_${id}`, type: "session.input_transcript.delta", delta: text, start_ms: start, end_ms: start + 500 });
  h.voiceEvent({ event_id: `ev_delegate_${id}`, type: "session.delegation.created", offset_ms: start + 600, delegation: { id, target: "client", type: "delegation" } });
  await expect.poll(() => h.server.shellStatus()?.queued).toBe(queued);
}

it("bug #247: a shell reply rejected outside standby leaves the agent believing it was sent", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  await queueRequest(h);
  const claimed = listenResultSchema.parse((await h.listen()).body);
  if (claimed.outcome !== "request") throw new Error("expected shell delivery");
  expect((await h.post("/api/tools/listen/validate", { sessionId: SHELL, deliveryId: claimed.deliveryId })).status).toBe(200);
  const say = () => h.post("/api/tools/say", { session: SHELL, requestId: "d_origin", text: "The release is ready." });
  expect((await say()).body).toMatchObject({ outcome: "sent" });
  const offers = () => h.voiceSends().filter((event) => event.type === "session.commentary.append" && event.content.includes("The release is ready."));
  const rejectLatest = () => {
    h.voiceEvent({ event_id: "ev_reject", type: "error",
      error: { client_event_id: offers().at(-1)?.event_id ?? "", type: "invalid_request_error", code: "invalid_event", message: "refused" } });
  };
  expect(offers()).toHaveLength(1);
  rejectLatest();
  expect(offers()).toHaveLength(2);
  expect((await h.listen()).body).toEqual({ outcome: "timeout" });
  rejectLatest();
  expect(offers()).toHaveLength(2);
  const notice = await postSocketJson(h.socket, "/api/tools/listen", { sessionId: SHELL, timeout: 0, claimId: randomUUID() },
    { "agentvox-listen-receipts": "reply-not-heard" });
  expect(notice.body).toMatchObject({ outcome: "reply-not-heard", requestId: "d_origin" });
  expect((await say()).body).toMatchObject({ outcome: "not-heard" });
  expect(offers()).toHaveLength(2);
});

it("bug: a duplicate shell delegation drops the request while final speech is arriving", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
  const delegation = { id: "d_duplicate", target: "client", type: "delegation" };
  h.voiceEvent({ event_id: "ev_original", type: "session.delegation.created", offset_ms: 1600, delegation });
  h.voiceEvent({ event_id: "ev_duplicate", type: "session.delegation.created", offset_ms: 1600, delegation });
  h.voiceEvent({ event_id: "ev_final", type: "session.input_transcript.delta",
    delta: "Check the release", start_ms: 1000, end_ms: 1500 });

  await expect.poll(() => h.server.shellStatus()?.queued, { timeout: 3000 }).toBe(1);
  const result = listenResultSchema.parse((await h.listen()).body);
  if (result.outcome !== "request") throw new Error("expected shell delivery");
  expect(result.request.id).toBe("d_duplicate");
  expect(result.request.exchange.filter((line) => line.speaker === "user").map((line) => line.text))
    .toEqual(["Check the release"]);
  const attempt = { sessionId: SHELL, deliveryId: result.deliveryId };
  expect((await h.post("/api/tools/listen/validate", attempt)).status).toBe(200);
  expect((await h.post("/api/tools/say", { session: SHELL, requestId: result.request.id, text: "The release is ready." })).body)
    .toMatchObject({ outcome: "sent" });
  expect((await h.listen()).body).toEqual({ outcome: "timeout" });
});

it("bug: an in-flight duplicate leaves its second utterance available to a new request", async () => {
  const emit = vi.fn<NonNullable<BridgeExtras["emit"]>>();
  const h = await fixture({ emit });
  await h.bind();
  await h.call();
  h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
  const delegation = { id: "d_origin", target: "client", type: "delegation" };
  h.voiceEvent({ event_id: "ev_first", type: "session.delegation.created", offset_ms: 1600, delegation });
  h.voiceEvent({ event_id: "ev_final", type: "session.input_transcript.delta",
    delta: "Check the release", start_ms: 1000, end_ms: 1500 });
  h.voiceEvent({ event_id: "ev_build", type: "session.input_transcript.delta",
    delta: "Inspect the build", start_ms: 3000, end_ms: 3500 });
  h.voiceEvent({ event_id: "ev_duplicate", type: "session.delegation.created", offset_ms: 3600, delegation });
  h.voiceEvent({ event_id: "ev_new_id", type: "session.delegation.created", offset_ms: 3600,
    delegation: { ...delegation, id: "d_new" } });

  await expect.poll(() => emit.mock.calls.some(([event]) =>
    (event.kind === "request.repeated" || event.kind === "request.handed-over") && event.ids?.request === "d_new",
  ), { timeout: 3000 }).toBe(true);
  expect(h.server.shellStatus()?.queued).toBe(1);
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({
    type: "session.thinking.append",
    delegation_id: "d_new",
    content: "The request is queued until the shell agent listens. Tell the user it is still waiting.",
  }));
  expect(emit.mock.calls.flatMap(([event]) =>
    event.kind === "request.delegation-timing" && event.ids?.request === "d_origin" ? [event.data] : [],
  )).toMatchObject([{ offsetMs: 1600 }, { offsetMs: 3600 }]);
});

it("bug: a replay by the replacement caller loses that caller's capture-drop notice", async () => {
  const h = await fixture();
  await h.bind();
  await h.call("earlier-caller");
  const delegation = { id: "d_capture_replay", target: "client", type: "delegation" };
  h.voiceEvent({ event_id: "ev_earlier_capture", type: "session.delegation.created", offset_ms: 1000, delegation });
  h.dropCall("connection lost");
  await h.call("replacement-caller");
  h.voiceEvent({ event_id: "ev_replayed_capture", type: "session.delegation.created", offset_ms: 1000, delegation });
  await h.end();

  expect(h.voiceSends()).toContainEqual(expect.objectContaining({
    type: "session.commentary.append",
    content: expect.stringContaining("A spoken request that was still being captured was dropped.") as unknown,
  }));
});

it("bug: shutdown during the timing callback treats the delegation as already capturing", async () => {
  let close: () => Promise<void> = () => Promise.resolve();
  let shutdown: Promise<void> | undefined;
  const emit = vi.fn<NonNullable<BridgeExtras["emit"]>>((event) => {
    if (event.kind === "request.delegation-timing") shutdown = close();
  });
  const h = await fixture({ emit });
  await h.bind();
  await h.call();
  close = () => {
    h.dropCall("connection lost");
    return h.server.close();
  };

  h.voiceEvent({ event_id: "ev_close_at_timing", type: "session.delegation.created", offset_ms: 1000,
    delegation: { id: "d_timing", target: "client", type: "delegation" } });
  expect(shutdown).toBeDefined();
  await shutdown;
  expect(emit.mock.calls.some(([event]) =>
    event.kind === "request.undelivered" && event.ids?.request === "d_timing",
  )).toBe(false);
});

it("bug: a capture-drop callback that validates an offer leaves the earlier request reported dropped", async () => {
  let validate: () => boolean = () => false;
  let validated = false;
  const emit = vi.fn<NonNullable<BridgeExtras["emit"]>>((event) => {
    if (event.kind === "request.undelivered" && event.ids?.request === "d_capture") validated = validate();
  });
  const h = await fixture({ emit });
  await h.bind();
  await h.call();
  await queueRequest(h);
  const spy = vi.spyOn(ShellAgentAdapter.prototype, "listen").mockImplementationOnce(async function (this: ShellAgentAdapter, ...args) {
    spy.mockRestore();
    const result = await this.listen(...args);
    if (result.outcome === "request") validate = () => this.validateDelivery(result.deliveryId);
    return result;
  });
  try {
    expect((await h.listen()).body).toMatchObject({ outcome: "request", request: { id: "d_origin" } });
  } finally {
    spy.mockRestore();
  }
  h.voiceEvent({ event_id: "ev_capture", type: "session.delegation.created", offset_ms: 4000,
    delegation: { id: "d_capture", target: "client", type: "delegation" } });

  await h.end();
  expect(validated).toBe(true);
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({
    type: "session.commentary.append",
    content: expect.stringContaining("The request about “Check the release” may have reached the shell agent, but receipt was unconfirmed and no further reply will be spoken.") as unknown,
  }));
  expect(emit.mock.calls).toContainEqual([expect.objectContaining({
    kind: "request.stopped-following",
    ids: expect.objectContaining({ request: "d_origin" }) as unknown,
    data: expect.objectContaining({ reason: "shell-session-ended" }) as unknown,
  })]);
});

it.each(["queued", "completed"])("bug: re-delegating captured words gives a %s shell request another actionable ID", async (state) => {
  const h = await fixture();
  await h.bind();
  await h.call();
  if (state === "queued") await queueRequest(h);
  else {
    const requestId = await takeRequest(h);
    expect((await h.post("/api/tools/say", { session: SHELL, requestId, text: "The release is ready." })).body).toMatchObject({ outcome: "sent" });
    expect(h.voiceSends()).toContainEqual(expect.objectContaining({ type: "session.thinking.append",
      content: expect.stringContaining("The shell agent replied and its turn ended") as unknown }));
  }

  h.voiceEvent({ event_id: "ev_repeat", type: "session.delegation.created", offset_ms: 1620,
    delegation: { id: "d_repeat", target: "client", type: "delegation" } });
  await expect.poll(() => h.voiceSends().find((event) => event.type === "session.thinking.append" && event.delegation_id === "d_repeat"))
    .toMatchObject({ content: expect.stringContaining(state === "queued" ? "queued" : "Nothing new was handed over") as unknown });
  expect(h.server.shellStatus()?.queued).toBe(state === "queued" ? 1 : 0);
  expect((await h.listen()).body).toMatchObject(state === "queued"
    ? { outcome: "request", request: { id: "d_origin" } } : { outcome: "timeout" });
});

async function takeRequest(h: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  await queueRequest(h);
  const result = listenResultSchema.parse((await h.listen()).body);
  if (result.outcome !== "request") throw new Error("expected shell delivery");
  const attempt = { sessionId: SHELL, deliveryId: result.deliveryId };
  expect((await h.post("/api/tools/listen/validate", attempt)).status).toBe(200);
  expect((await h.post("/api/tools/listen/output", attempt)).status).toBe(200);
  expect((await h.post("/api/tools/listen/receipt", { deliveryId: result.deliveryId })).status).toBe(200);
  return result.request.id;
}

it("bug: a temporary sideband refusal consumes a saved shell reply on a live call", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  const reply = { session: SHELL, requestId, text: "The release is ready." };
  const appends = () => h.voiceSends().filter((event) =>
    event.type === "session.commentary.append" && event.content.includes(reply.text));
  h.setVoiceWritable(false);
  const refused = await h.post("/api/tools/say", reply);
  expect(h.server.stateStore.state.call.phase).toBe("live");
  expect(appends()).toHaveLength(0);
  h.setVoiceWritable(true);
  expect(await h.post("/api/tools/say", reply)).toMatchObject({ status: 200, body: { outcome: "sent" } });
  expect(await h.post("/api/tools/say", reply)).toMatchObject({ status: 200, body: { outcome: "sent" } });
  expect(appends()).toHaveLength(1);
  expect(refused).toMatchObject({ status: 503, body: { ok: false, outcome: "reply-unavailable" } });
});

it.each(["session end", "bridge stop"])("speaks a temporarily refused shell reply once, not as lost work, on %s", async (path) => {
  const h = await fixture({ exit: () => undefined });
  await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  h.setVoiceWritable(false);
  const reply = { session: SHELL, requestId, text: "The release is ready." };
  await h.post("/api/tools/say", reply);
  h.setVoiceWritable(true);

  const settled = path === "session end" ? h.end() : h.post("/api/bridge/stop", { hangUp: true });
  const opening = path === "session end" ? "The shell session ended. This call remains open, but I can’t take any more requests." : "I can’t take any more requests.";
  const closing = () => h.voiceSends().find((event) => event.type === "session.commentary.append" && event.content.includes(opening));
  await expect.poll(closing).toBeDefined();
  const notice = closing();
  if (notice?.type !== "session.commentary.append" || typeof notice.event_id !== "string") throw new Error("expected disposition notice");
  // The bridge held the reply and spoke it, so the notice does not call it unanswered.
  expect(notice.content).not.toContain("Check the release");
  expect(h.voiceSends().filter((event) => event.type === "session.commentary.append" && event.content === reply.text)).toHaveLength(1);
  // A stop waits for the held reply to be heard too.
  speakAppend(h, reply.text, reply.text);
  const closingLine = path === "bridge stop" ? " The bridge is stopping." : "";
  h.voiceEvent({ event_id: "ev_retired", type: "session.output_transcript.delta", client_event_id: notice.event_id,
    delta: `${opening}${closingLine}`, start_ms: 2000, end_ms: 2001 });
  expect((await settled).status).toBe(200);
});

/**
 * Shortens the delivery lease while the transport refuses speech. Restore before making the
 * transport writable, since the reply's heard window uses the same duration.
 */
function shortLease(): () => void {
  const schedule = globalThis.setTimeout;
  const clock = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
    schedule(callback, ms === 10_000 ? 20 : ms, ...args));
  return () => { clock.mockRestore(); };
}

const replyText = (h: Awaited<ReturnType<typeof fixture>>, text: string) => h.voiceSends().filter((event) =>
  event.type === "session.commentary.append" && event.content.includes(text));

/** The model says `delta`, attributed to the one append holding `text`. */
function speakAppend(h: Awaited<ReturnType<typeof fixture>>, text: string, delta: string, startMs = 1000): void {
  const [append, ...rest] = replyText(h, text);
  if (append?.type !== "session.commentary.append" || typeof append.event_id !== "string" || rest.length > 0) throw new Error(`expected one append holding ${text}`);
  h.voiceEvent({ event_id: `ev_said_${String(startMs)}`, type: "session.output_transcript.delta", client_event_id: append.event_id,
    delta, start_ms: startMs, end_ms: startMs + 1 });
}

// Issue #268: a sideband that keeps refusing the first reply stalled the queue and the caller heard nothing.
it("bug: a reply refused past the delivery lease stalls the shell queue and is never spoken", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  const first = await takeRequest(h);
  await queueRequest(h, "d_second", "Inspect the build", 1);
  const reply = { session: SHELL, requestId: first, text: "The release is ready." };
  h.setVoiceWritable(false);
  const restore = shortLease();
  try {
    expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
    // The refusal settles after the lease: the next request can be taken, and a retry is told it is held.
    await expect.poll(async () => (await h.listen()).body).toMatchObject({ outcome: "request", request: { id: "d_second" } });
  } finally {
    restore();
  }
  expect(await h.post("/api/tools/say", reply)).toMatchObject({ status: 200, body: { outcome: "held-for-call" } });
  expect(replyText(h, reply.text)).toHaveLength(0);
  h.setVoiceWritable(true);
  await expect.poll(() => replyText(h, reply.text)).toHaveLength(1);
  expect(replyText(h, reply.text)[0]).toMatchObject({ delegation_id: first });
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "sent" });
  await new Promise<void>((resolve) => { setTimeout(resolve, 600); });
  expect(replyText(h, reply.text)).toHaveLength(1);
});

it("never speaks a held shell reply to a caller other than its own", async () => {
  const h = await fixture();
  await h.bind();
  await h.call("caller-a");
  const requestId = await takeRequest(h);
  const reply = { session: SHELL, requestId, text: "Caller A's build is green." };
  h.setVoiceWritable(false);
  const restore = shortLease();
  try {
    expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
    await expect.poll(() => h.server.shellStatus()?.queued).toBe(0);
    await expect.poll(async () => (await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "held-for-call" });
  } finally {
    restore();
  }
  await h.server.endVoice(null);
  expect((await h.call("caller-b")).body).toMatchObject({ type: "ack" });
  await new Promise<void>((resolve) => { setTimeout(resolve, 600); });
  expect(replyText(h, reply.text)).toHaveLength(0);
});

// Issue #268: ending the session over an unwritable sideband retired the reply and the notice unheard.
it("bug: session end over an unwritable sideband never tells the caller", async () => {
  const emit = vi.fn();
  const h = await fixture({ emit });
  await h.bind();
  await h.call();
  const first = await takeRequest(h);
  await queueRequest(h, "d_queued", "Inspect the build", 1);
  const reply = { session: SHELL, requestId: first, text: "The release is ready." };
  h.setVoiceWritable(false);
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
  expect(await h.end()).toMatchObject({ status: 200, body: { ok: true, callerNotice: "held-for-call" } });
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "held-for-call" });
  expect(h.voiceSends().some((event) => event.type === "session.commentary.append")).toBe(false);
  expect(emit.mock.calls.filter(([event]) => (event as { kind: string }).kind === "voice.shell-end-notice-unconfirmed")).toHaveLength(1);

  h.setVoiceWritable(true);
  const ended = "The shell session ended.";
  await expect.poll(() => replyText(h, ended)).toHaveLength(1);
  const spoken = h.voiceSends().filter((event) => event.type === "session.commentary.append");
  expect(spoken.map((event) => event.content)).toEqual([
    reply.text,
    expect.stringContaining("The request about “Inspect the build” was dropped from the queue.") as unknown,
  ]);
  expect(replyText(h, "Check the release")).toHaveLength(0);
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "sent" });
  expect(await h.end()).toMatchObject({ status: 200, body: { ok: true, callerNotice: "handed-to-call" } });
  await new Promise<void>((resolve) => { setTimeout(resolve, 600); });
  expect(h.voiceSends().filter((event) => event.type === "session.commentary.append")).toHaveLength(2);
});

// Issue #268: a stop over an unwritable sideband hung up without the held reply or the closing notice.
// Found by the call loop's shell-held-reply-stop: the stop reads no transcript, so the held reply
// it had just spoken was judged unheard after the heard window and appended a second time while
// the closing notice was waited for.
it("bug: a graceful stop offers a held shell reply it spoke a second time during the closing notice", async () => {
  const settling = gate();
  const h = await fixture({
    exit: () => undefined,
    emit: (event) => {
      if (event.kind === "request.undelivered" && event.ids?.request === "d_queued"
        && "reason" in event.data && event.data.reason === "bridge-stopping") {
        settling.release();
      }
    },
  });
  await h.bind();
  await h.call();
  const first = await takeRequest(h);
  await queueRequest(h, "d_queued", "Inspect the build", 1);
  const reply = { session: SHELL, requestId: first, text: "The release is ready." };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    h.setVoiceWritable(false);
    expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
    // Offset the two polls so the owed-reply retry runs before the stop observes writability.
    vi.advanceTimersByTime(OWED_SPEECH_RETRY_MS / 2);
    const stopping = h.post("/api/bridge/stop", { hangUp: true });
    await settling.promise;
    h.setVoiceWritable(true);
    await vi.advanceTimersByTimeAsync(OWED_SPEECH_RETRY_MS);

    const stopped = "The bridge is stopping.";
    expect(replyText(h, stopped)).toHaveLength(1);
    // The reply's whole heard window elapses while the closing notice is still unspoken.
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS);
    expect(replyText(h, reply.text)).toHaveLength(1);
    speakAppend(h, reply.text, reply.text);
    const notice = replyText(h, stopped)[0];
    if (notice?.type !== "session.commentary.append" || typeof notice.event_id !== "string") throw new Error("expected closing notice");
    h.voiceEvent({ event_id: "ev_stop", type: "session.output_transcript.delta", client_event_id: notice.event_id,
      delta: "I can't take any more requests. The request about Inspect the build was dropped from the queue. The bridge is stopping.",
      start_ms: 2000, end_ms: 2001 });
    // Let the attributed audio play out, with the pause that marks the end of a paraphrased reply.
    await vi.advanceTimersByTimeAsync(2_100);
    expect((await stopping).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
  expect(replyText(h, reply.text)).toHaveLength(1);
});

/** What each ordering below varies: when the call takes appends, against the bridge's own timers. */
interface StopOrdering {
  readonly h: Awaited<ReturnType<typeof fixture>>;
  /** The agent replies to its request; resolves with the outcome it was told. */
  readonly say: () => Promise<unknown>;
  /** Asks the bridge to stop; resolves once its wait for the call to take speech has begun. */
  readonly stop: () => Promise<void>;
  readonly pass: (ms: number) => Promise<unknown>;
}

const HALF_POLL_MS = OWED_SPEECH_RETRY_MS / 2;
const STOP_ORDERINGS: readonly (readonly [string, (o: StopOrdering) => Promise<void>])[] = [
  ["the call takes appends before either runs", async ({ h, say, stop }) => {
    h.setVoiceWritable(false);
    await say();
    h.setVoiceWritable(true);
    await stop();
  }],
  ["the retry runs before the writability check", async ({ h, say, stop, pass }) => {
    h.setVoiceWritable(false);
    await say();
    await pass(HALF_POLL_MS);
    await stop();
    h.setVoiceWritable(true);
  }],
  ["the retry and the writability check fall due together", async ({ h, say, stop }) => {
    h.setVoiceWritable(false);
    await say();
    await stop();
    h.setVoiceWritable(true);
  }],
  ["the writability check runs before the retry", async ({ h, say, stop, pass }) => {
    h.setVoiceWritable(false);
    await say();
    await pass(HALF_POLL_MS);
    await stop();
    // The retry due now is refused; the check comes round next.
    await pass(HALF_POLL_MS + 1);
    h.setVoiceWritable(true);
  }],
  ["bug #329: the retry speaks it, the call refuses again before the check, and the heard window ends as it takes appends", async ({ h, say, stop, pass }) => {
    h.setVoiceWritable(false);
    await say();
    await pass(HALF_POLL_MS);
    await stop();
    h.setVoiceWritable(true);
    await pass(HALF_POLL_MS);
    expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
    h.setVoiceWritable(false);
    // Between the last check that finds the call refusing and the end of the heard window.
    await pass(DEFAULT_REPLY_HEARD_WINDOW_MS - HALF_POLL_MS / 2);
    h.setVoiceWritable(true);
  }],
  ["bug #329: the reply was sent before the stop, and its heard window ends as a refusing call takes appends", async ({ h, say, stop, pass }) => {
    await say();
    expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
    h.setVoiceWritable(false);
    await pass(HALF_POLL_MS);
    await stop();
    await pass(DEFAULT_REPLY_HEARD_WINDOW_MS - HALF_POLL_MS - HALF_POLL_MS / 2);
    h.setVoiceWritable(true);
  }],
];
const RELEASE_REPLY = "The release is ready.";

// Once a stop begins it reads no transcript, so any reply still followed is judged unheard when its
// window ends, and would be offered again if the call takes appends at that moment.
it.each(STOP_ORDERINGS)("a graceful stop appends a shell reply exactly once when %s", async (_name, play) => {
  const settling = gate();
  const h = await fixture({
    exit: () => undefined,
    emit: (event) => {
      if (event.kind === "request.undelivered" && event.ids?.request === "d_queued"
        && "reason" in event.data && event.data.reason === "bridge-stopping") {
        settling.release();
      }
    },
  });
  await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  await queueRequest(h, "d_queued", "Inspect the build", 1);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let stopping: ReturnType<typeof h.post> | undefined;
    await play({
      h,
      say: () => h.post("/api/tools/say", { session: SHELL, requestId, text: RELEASE_REPLY }),
      stop: async () => {
        stopping = h.post("/api/bridge/stop", { hangUp: true });
        await settling.promise;
      },
      pass: (ms) => vi.advanceTimersByTimeAsync(ms),
    });
    await vi.advanceTimersByTimeAsync(OWED_SPEECH_RETRY_MS);
    expect(replyText(h, "The bridge is stopping.")).toHaveLength(1);
    expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
    // Every heard window and the stop's whole wait elapse with nothing spoken.
    await vi.advanceTimersByTimeAsync(NOTICE_WAIT_CAP_MS);
    expect((await stopping)?.status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
  expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
});

const STOP_NOTICE_SAID = "I can't take any more requests. The request about Inspect the build was dropped from the queue. The bridge is stopping.";

/**
 * Stops a bridge that holds {@link RELEASE_REPLY} for its refusing call, on a frozen clock, and
 * lets `play` script the model. Resolves with the stop's answer after the whole wait could end.
 */
async function stopHoldingReply(
  play: (h: Awaited<ReturnType<typeof fixture>>, pass: StopOrdering["pass"]) => Promise<void>,
  emit: (event: EmitInput<EventKind>) => void = () => undefined,
) {
  const settling = gate();
  const h = await fixture({
    exit: () => undefined,
    emit: (event) => {
      emit(event);
      if (event.kind === "request.undelivered" && event.ids?.request === "d_queued") settling.release();
    },
  });
  await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  await queueRequest(h, "d_queued", "Inspect the build", 1);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    h.setVoiceWritable(false);
    await h.post("/api/tools/say", { session: SHELL, requestId, text: RELEASE_REPLY });
    await vi.advanceTimersByTimeAsync(HALF_POLL_MS);
    const stopping = h.post("/api/bridge/stop", { hangUp: true });
    await settling.promise;
    await play(h, (ms) => vi.advanceTimersByTimeAsync(ms));
    await vi.advanceTimersByTimeAsync(NOTICE_WAIT_CAP_MS);
    return { h, stopped: await stopping };
  } finally {
    vi.useRealTimers();
  }
}

it("bug #321: a held reply the model skips during a stop goes unreported", async () => {
  const emit = vi.fn();
  const { h, stopped } = await stopHoldingReply(async (h, pass) => {
    h.setVoiceWritable(true);
    await pass(OWED_SPEECH_RETRY_MS);
    // The reply's words, attributed to nothing, are not evidence that this append was said.
    h.voiceEvent({ event_id: "ev_unattributed", type: "session.output_transcript.delta", delta: RELEASE_REPLY, start_ms: 900, end_ms: 901 });
    speakAppend(h, "The bridge is stopping.", STOP_NOTICE_SAID, 2000);
  }, emit);
  expect(stopped.body).toEqual({ ok: true, outcome: "stopping", pid: process.pid, unconfirmed: { notice: false, refusals: 0, replies: 1 } });
  expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "voice.shutdown-notice-unconfirmed",
    data: { notice: false, refusals: 0, replies: 1 } }));
});

it("a held reply the model paraphrases during a stop is not reported", async () => {
  const { h, stopped } = await stopHoldingReply(async (h, pass) => {
    h.setVoiceWritable(true);
    await pass(OWED_SPEECH_RETRY_MS);
    speakAppend(h, RELEASE_REPLY, "Good news, that release is all ready to go.");
    speakAppend(h, "The bridge is stopping.", STOP_NOTICE_SAID, 2000);
  });
  expect(stopped.body).toEqual({ ok: true, outcome: "stopping", pid: process.pid });
  expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
});

it("a held reply the owed retry speaks, and the model says, before the stop's own flush is not reported", async () => {
  const { h, stopped } = await stopHoldingReply(async (h, pass) => {
    h.setVoiceWritable(true);
    await pass(HALF_POLL_MS);
    expect(replyText(h, "The bridge is stopping.")).toHaveLength(0);
    speakAppend(h, RELEASE_REPLY, RELEASE_REPLY);
    await pass(HALF_POLL_MS);
    speakAppend(h, "The bridge is stopping.", STOP_NOTICE_SAID, 2000);
  });
  expect(stopped.body).toEqual({ ok: true, outcome: "stopping", pid: process.pid });
  expect(replyText(h, RELEASE_REPLY)).toHaveLength(1);
});

it("a held reply the call never takes before the stop hangs up is reported", async () => {
  const { h, stopped } = await stopHoldingReply(() => Promise.resolve());
  expect(stopped.body).toEqual({ ok: true, outcome: "stopping", pid: process.pid, unconfirmed: { notice: true, refusals: 0, replies: 1 } });
  expect(replyText(h, RELEASE_REPLY)).toHaveLength(0);
});

it("bug: bridge stop over an unwritable sideband hangs up on a caller it never told", async () => {
  const h = await fixture({ exit: () => undefined });
  await h.bind();
  await h.call();
  const first = await takeRequest(h);
  await queueRequest(h, "d_queued", "Inspect the build", 1);
  const reply = { session: SHELL, requestId: first, text: "The release is ready." };
  h.setVoiceWritable(false);
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
  const stopping = h.post("/api/bridge/stop", { hangUp: true });
  await new Promise<void>((resolve) => { setTimeout(resolve, 400); });
  expect(h.voiceSends().some((event) => event.type === "session.commentary.append" || event.type === "session.close")).toBe(false);
  h.setVoiceWritable(true);
  const stopped = "The bridge is stopping.";
  await expect.poll(() => replyText(h, stopped)).toHaveLength(1);
  const spoken = h.voiceSends().filter((event) => event.type === "session.commentary.append");
  expect(spoken.map((event) => event.content)).toEqual([
    reply.text,
    expect.stringContaining("The request about “Inspect the build” was dropped from the queue.") as unknown,
  ]);
  const notice = spoken[1];
  if (notice?.type !== "session.commentary.append" || typeof notice.event_id !== "string") throw new Error("expected closing notice");
  expect(notice.content).not.toContain("Check the release");
  speakAppend(h, reply.text, reply.text);
  h.voiceEvent({ event_id: "ev_stop", type: "session.output_transcript.delta", client_event_id: notice.event_id,
    delta: "I can't take any more requests. The request about Inspect the build was dropped from the queue. The bridge is stopping.",
    start_ms: 2000, end_ms: 2001 });
  expect((await stopping).status).toBe(200);
  expect(replyText(h, reply.text)).toHaveLength(1);
});

it.each(["hang-up", "drop"])("bug: a %s lets a different caller hear a shell reply", async (ending) => {
  const h = await fixture();
  await h.bind();
  await h.call("caller-a");
  const requestId = await takeRequest(h);
  const reply = { session: SHELL, requestId, text: "Caller A's release is ready." };
  h.setVoiceWritable(false);
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
  if (ending === "hang-up") await h.server.endVoice(null);
  else h.dropCall("connection lost");
  expect((await h.call("caller-b")).body).toMatchObject({ type: "ack" });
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
  const reply = { session: SHELL, requestId, text: "Your release is ready." };
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
  expect((await h.call()).body).toMatchObject({ type: "ack" });
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "sent" });
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({ type: "session.commentary.append", content: reply.text }));
});

it("keeps shell replies on the laptop while the phone sideband is connecting", async () => {
  const fake = fakeStore();
  const h = await fixture({ mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS }, connectingSideband: 2 });
  const start = await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  const phone = await openOnPhone(fake, (start.body as { link: string }).link);
  const exchange = phone.exchange("v=0 handover", "phone");
  void exchange.catch(() => undefined);
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  const reply = { session: SHELL, requestId, text: "Your release is ready." };
  expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "sent" });
  const append: unknown = expect.objectContaining({ type: "session.commentary.append", content: reply.text });
  expect(h.voiceSends(0)).toContainEqual(append);
  h.openSideband();
  expect(await exchange).toBe(FAKE_SDP_ANSWER);
  h.voiceEvent({ event_id: "ev_phone_ready", type: "session.started", session: { id: "live_2" } });
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.media).toBe("phone"); });
  expect(h.voiceSends(1)).not.toContainEqual(append);
});

it("routes a request spoken on the staged phone exactly once after the laptop close", async () => {
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  const start = await h.bind();
  await h.call();
  const phone = await openOnPhone(fake, (start.body as { link: string }).link);
  const release = h.holdClose();
  try {
    expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
    await moving.promise;
    h.voiceEvent({ event_id: "phone-started", type: "session.started", session: { id: "live_2" } });
    h.voiceEvent({ event_id: "phone-speech", type: "session.input_transcript.delta",
      delta: "Check the phone deployment", start_ms: 1000, end_ms: 1500 });
    h.voiceEvent({ event_id: "phone-delegation", type: "session.delegation.created",
      offset_ms: 1600, delegation: { id: "phone-request", target: "client", type: "delegation" } });
    expect(h.server.shellStatus()?.queued).toBe(0);
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.shellStatus()?.queued).toBe(1); });
  const result = listenResultSchema.parse((await h.listen()).body);
  expect(result).toMatchObject({
    outcome: "request", request: { id: "phone-request", exchange: [{ speaker: "user", text: "Check the phone deployment" }] },
  });
  if (result.outcome !== "request") throw new Error("expected shell reservation");
  expect((await h.post("/api/tools/listen/validate", { sessionId: SHELL, deliveryId: result.deliveryId })).status).toBe(200);
  expect(h.server.shellStatus()?.queued).toBe(0);
});

it("bug: a phone request staged behind a full transcript bound reaches the agent, and the dropped delta is logged", async () => {
  const fake = fakeStore();
  const moving = gate();
  const events: EmitInput<EventKind>[] = [];
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => {
      events.push(event);
      if (event.kind === "mailbox.handing-over") moving.release();
    },
  });
  const start = await h.bind();
  await h.call();
  const phone = await openOnPhone(fake, (start.body as { link: string }).link);
  const release = h.holdClose();
  try {
    expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
    await moving.promise;
    h.voiceEvent({ event_id: "phone-speech", type: "session.input_transcript.delta",
      delta: "Check the phone deployment", start_ms: 1000, end_ms: 1500 });
    for (let n = 0; n < STAGED_TRANSCRIPT_LIMIT; n += 1) {
      h.voiceEvent({ event_id: `phone-out-${String(n)}`, type: "session.output_transcript.delta", delta: "", start_ms: 1500, end_ms: 1500 });
    }
    h.voiceEvent({ event_id: "phone-delegation", type: "session.delegation.created",
      offset_ms: 1600, delegation: { id: "phone-request", target: "client", type: "delegation" } });
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.shellStatus()?.queued).toBe(1); });
  expect(listenResultSchema.parse((await h.listen()).body)).toMatchObject({ outcome: "request", request: { id: "phone-request" } });
  expect(events.filter((event) => event.kind === "voice.staged-dropped").map((event) => event.data)).toEqual([{ transcriptDeltas: 1, delegations: 0 }]);
});

it("a request spoken between the phone's media acknowledgement and the commit reaches the agent once, through the laptop", async () => {
  const fake = fakeStore();
  const reads = gate();
  const h = await fixture({
    mailbox: {
      store: { ...fake.store, getObject: async (key, limit) => {
        if (key.endsWith("/media")) await reads.promise;
        return fake.store.getObject(key, limit);
      } },
      timings: FAST_MAILBOX_TIMINGS,
    },
  });
  cleanup.push(() => { reads.release(); return Promise.resolve(); });
  const start = await h.bind();
  await h.call();
  h.voiceEvent({ event_id: "laptop-ready", type: "session.started", session: { id: "live_1" } }, 0);
  const phone = await openOnPhone(fake, (start.body as { link: string }).link, false, false);
  expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
  const channel = phone.call();
  if (channel === null) throw new Error("the accepted phone must hold its own channel");
  await phone.acknowledgeMedia();
  // The bridge has not read the acknowledgement: the laptop still has the call and hears the user.
  h.voiceEvent({ event_id: "laptop-speech", type: "session.input_transcript.delta",
    delta: "Check the deployment", start_ms: 1000, end_ms: 1500 }, 0);
  h.voiceEvent({ event_id: "laptop-delegation", type: "session.delegation.created",
    offset_ms: 1600, delegation: { id: "laptop-request", target: "client", type: "delegation" } }, 0);
  await vi.waitFor(() => { expect(h.server.shellStatus()?.queued).toBe(1); });
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  // No status yet, so the phone page keeps its microphone silent: its voice model cannot hear the
  // same request.
  expect(fake.objects.has(`calls/${channel.id}/status`)).toBe(false);
  reads.release();
  await vi.waitFor(async () => {
    const status = fake.objects.get(`calls/${channel.id}/status`);
    if (status === undefined) throw new Error("not committed yet");
    await openMailboxState(channel.callKey, channel.id, status);
  });
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
  expect(h.server.shellStatus()?.queued).toBe(1);
  expect(listenResultSchema.parse((await h.listen()).body)).toMatchObject({ outcome: "request", request: { id: "laptop-request" } });
});

it("bug: a laptop request handed off just after the commit, for speech before it, reaches the agent once (it was dropped)", async () => {
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  const start = await h.bind();
  await h.call();
  h.voiceEvent({ event_id: "laptop-ready", type: "session.started", session: { id: "live_1" } }, 0);
  const phone = await openOnPhone(fake, (start.body as { link: string }).link);
  const release = h.holdClose();
  try {
    // Heard on the laptop while the phone's microphone was still silent.
    h.voiceEvent({ event_id: "laptop-speech", type: "session.input_transcript.delta",
      delta: "Check the deployment", start_ms: 1000, end_ms: 1500 }, 0);
    expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
    await moving.promise;
    // From the commit only the phone's voice model hears the user.
    const sent = h.voiceSends(0).map((event) => event.type);
    expect(sent).toContain("session.input_audio.mute");
    expect(sent.indexOf("session.input_audio.mute")).toBeLessThan(sent.indexOf("session.close"));
    h.voiceEvent({ event_id: "laptop-delegation", type: "session.delegation.created",
      offset_ms: 1900, delegation: { id: "laptop-request", target: "client", type: "delegation" } }, 0);
    await vi.waitFor(() => { expect(h.server.shellStatus()?.queued).toBe(1); });
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
  expect(h.server.shellStatus()?.queued).toBe(1);
  expect(listenResultSchema.parse((await h.listen()).body)).toMatchObject({
    outcome: "request", request: { id: "laptop-request", exchange: [{ speaker: "user", text: "Check the deployment" }] },
  });
});

it("publishes the phone's committed status before the laptop's session has finished closing", async () => {
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  const start = await h.bind();
  await h.call();
  const phone = await openOnPhone(fake, (start.body as { link: string }).link, false, false);
  const release = h.holdClose();
  try {
    expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
    const channel = phone.call();
    if (channel === null) throw new Error("the accepted phone must hold its own channel");
    await phone.acknowledgeMedia();
    await moving.promise;
    await vi.waitFor(async () => {
      const status = fake.objects.get(`calls/${channel.id}/status`);
      if (status === undefined) throw new Error("not committed yet");
      await openMailboxState(channel.callKey, channel.id, status);
    });
    expect(h.server.stateStore.state.call.media).toBe("laptop");
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
});

it("bug: a failed committed status is retried while the laptop closes, so the phone is not left silent (it waited for the close)", async () => {
  const fake = fakeStore();
  const moving = gate();
  let statusPuts = 0;
  const store = { ...fake.store, putObject: (key: string, body: Uint8Array, type: string, signal?: AbortSignal) => {
    if (key.endsWith("/status") && statusPuts++ === 0) return Promise.reject(new Error("S3 refused the write"));
    return fake.store.putObject(key, body, type, signal);
  } };
  const h = await fixture({
    mailbox: { store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  const start = await h.bind();
  await h.call();
  const phone = await openOnPhone(fake, (start.body as { link: string }).link, false, false);
  const release = h.holdClose();
  try {
    expect(await phone.exchange("v=0 handover", "phone")).toBe(FAKE_SDP_ANSWER);
    const channel = phone.call();
    if (channel === null) throw new Error("the accepted phone must hold its own channel");
    await phone.acknowledgeMedia();
    await moving.promise;
    await vi.waitFor(async () => {
      const status = fake.objects.get(`calls/${channel.id}/status`);
      if (status === undefined) throw new Error("not committed yet");
      await openMailboxState(channel.callKey, channel.id, status);
    });
    expect(statusPuts).toBeGreaterThanOrEqual(2);
    expect(h.server.stateStore.state.call.media).toBe("laptop");
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
});

it("bug: the setup deadline can drop a committed phone and its inherited shell reply", async () => {
  const deadline = new AbortController();
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    connectingSideband: 2,
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  const start = await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  const phone = await openOnPhone(fake, (start.body as { link: string }).link);
  const release = h.holdClose();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const exchange = phone.exchange("v=0 handover", "phone");
  void exchange.catch(() => undefined);
  const reply = { session: SHELL, requestId, text: "Your release is ready." };
  try {
    await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
    h.openSideband();
    expect(await exchange).toBe(FAKE_SDP_ANSWER);
    h.voiceEvent({ event_id: "ev_phone_ready", type: "session.started", session: { id: "live_2" } });
    await moving.promise;
    expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
    deadline.abort();
    expect((await h.post("/api/tools/say", reply)).body).toMatchObject({ outcome: "reply-unavailable" });
  } finally {
    timeout.mockRestore();
    release();
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.media).toBe("phone"); });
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

it.each(["session end", "hang-up"])("bug: a phone offer leaves its expiry timer running after %s while its signer is blocked", async (retire) => {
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
  const schedule = vi.spyOn(globalThis, "setTimeout");
  const cancel = vi.spyOn(globalThis, "clearTimeout");
  try {
    void phone.exchange("v=0 obsolete", "old-phone").catch(() => undefined);
    await entered.promise;
    const index = schedule.mock.calls.findIndex(([, ms]) => ms !== undefined && ms > MAILBOX_URL_TTL_MS / 2);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(h.server.stateStore.state.call.phase).toBe("connecting");
    if (retire === "session end") await h.end();
    else await h.command("call.hangUp");
    expect(cancel).toHaveBeenCalledWith(schedule.mock.results[index]?.value);
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
  }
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
    content: expect.stringContaining("The request about “Check the release” was dropped from the queue.") as unknown }));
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

it("bug: a disconnected shell mint holds up session end while its S3 upload stalls", async () => {
  const fake = fakeStore();
  const upload = gate();
  const entered = gate();
  let uploadSignal: AbortSignal | undefined;
  const h = await fixture({ mailbox: { store: { ...fake.store, async putObject(...args) {
    uploadSignal = args[3];
    entered.release();
    await upload.promise;
    return fake.store.putObject(...args);
  } } } });
  cleanup.push(() => { upload.release(); return Promise.resolve(); });
  expect(await h.server.startShellSession(SHELL)).toBe(true);
  const next = randomUUID();
  const client = request({ socketPath: h.socket, path: "/api/shell/start", method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" } });
  client.on("error", () => undefined);
  client.end(JSON.stringify({ sessionId: next }));
  try {
    await entered.promise;
    client.destroy();
    expect((await h.end()).status).toBe(200);
    await expect.poll(() => uploadSignal?.aborted).toBe(true);
    expect(h.server.shellStatus()).toBeNull();
    expect(h.server.stateStore.state.remoteLink).toBeNull();
  } finally {
    client.destroy();
  }
});

it("bug: stalled legacy phone mint blocks shell start and end", async () => {
  const fake = fakeStore();
  const signer = gate();
  const entered = gate();
  cleanup.push(() => { signer.release(); return Promise.resolve(); });
  let stall = true;
  const h = await fixture({ mailbox: { store: { ...fake.store, async presign(...args) {
    if (stall) {
      entered.release();
      await signer.promise;
    }
    return fake.store.presign(...args);
  } } } });
  h.server.bindSession(CLAUDE);
  const legacy = h.command("remoteLink.mintForSession", { sessionId: CLAUDE.sessionId });
  await entered.promise;
  stall = false;
  try {
    expect((await h.bind()).status).toBe(200);
    expect((await h.end()).status).toBe(200);
  } finally {
    signer.release();
  }
  expect((await legacy).body).toMatchObject({ type: "rejected" });
  expect(h.server.stateStore.state.remoteLink).toBeNull();
});

it("bug: a closing phrase or a missing late refusal lets graceful stop cut off dispositions", async () => {
  const emit = vi.fn();
  const signing = gate();
  const signStarted = gate();
  cleanup.push(() => { signing.release(); return Promise.resolve(); });
  const fake = fakeStore();
  const h = await fixture({ emit, exit: () => undefined, mailbox: { store: { ...fake.store, async presign(...args) {
    if (args[1].endsWith("/status")) {
      signStarted.release();
      await signing.promise;
    }
    return fake.store.presign(...args);
  } } } });
  const minted = await h.bind();
  await h.call();
  await takeRequest(h);
  await queueRequest(h, "d_queued", "Inspect the build");
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  void phone.exchange("v=0 blocked", "pending-phone").catch(() => undefined);
  await signStarted.promise;
  const replacement = h.server.createVoiceSession({ sdpOffer: "v=0 another call", clientId: "later-laptop", userName: null });
  void replacement.catch(() => undefined);
  const stopping = h.post("/api/bridge/stop", { hangUp: true });
  const closingNotice = () => h.voiceSends().find((event) => event.type === "session.commentary.append" &&
    event.content.includes("The bridge is stopping."));
  await expect.poll(closingNotice).toMatchObject({ content: expect.stringContaining(
    "The request about “Check the release” was handed to the host transport, but no further reply will be spoken.\nThe request about “Inspect the build” was dropped from the queue.",
  ) as unknown });
  expect(h.server.stateStore.state.call.phase).toBe("live");
  expect(h.server.stateStore.state.agent.requests).toEqual([]);
  await expect(replacement).rejects.toThrow("hung up");
  const matching = closingNotice();
  const noticeId = matching?.type === "session.commentary.append" ? matching.event_id : undefined;
  if (noticeId === undefined || noticeId === null) throw new Error("expected closing notice ID");
  h.voiceEvent({ event_id: "ev_unrelated", type: "session.output_transcript.delta",
    delta: "The bridge is stopping.", start_ms: 4000, end_ms: 4001 });
  h.voiceEvent({ event_id: "ev_echo", type: "session.output_transcript.delta", client_event_id: noticeId,
    delta: "The bridge is stopping.", start_ms: 4002, end_ms: 4002 });
  const openThroughPlayout = async () => {
    await new Promise<void>((resolve) => { setTimeout(resolve, 350); });
    expect(h.voiceSends().some((event) => event.type === "session.close")).toBe(false);
  };
  await openThroughPlayout();
  h.voiceEvent({ event_id: "ev_closing_only", type: "session.output_transcript.delta", client_event_id: noticeId,
    delta: "I can’t take any more requests. The bridge is stopping.", start_ms: 4003, end_ms: 4004 });
  await openThroughPlayout();
  h.voiceEvent({ event_id: "ev_final_a", type: "session.output_transcript.delta", client_event_id: noticeId,
    delta: "I can't take any more requests. The request about Check the release was handed to the host transport, ",
    start_ms: 4500, end_ms: 4501 });
  h.voiceEvent({ event_id: "ev_final_b", type: "session.output_transcript.delta", client_event_id: noticeId,
    delta: "but no further reply will be spoken. The request about Inspect the build was dropped from the queue. The bridge is stopping.",
    start_ms: 4501, end_ms: 4502 });
  // A delegation arriving during the closing notice's estimated playout also needs a refusal.
  h.voiceEvent({ event_id: "ev_late", type: "session.delegation.created", offset_ms: 4510,
    delegation: { id: "d_late", target: "client", type: "delegation" } });
  const refusal = h.voiceSends().find((event) => event.type === "session.commentary.append" && event.delegation_id === "d_late");
  if (typeof refusal?.event_id !== "string") throw new Error("expected late refusal ID");
  await openThroughPlayout();
  h.voiceEvent({ event_id: "ev_refusal_spoken", type: "session.output_transcript.delta", client_event_id: refusal.event_id,
    delta: "I can't take that request because the bridge is stopping.", start_ms: 5000, end_ms: 5001 });
  const stopped = await stopping;
  expect(stopped.status).toBe(200);
  expect(stopped.body).toEqual({ ok: true, outcome: "stopping", pid: process.pid });
  expect(h.voiceSends().some((event) => event.type === "session.close")).toBe(true);
  expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "voice.shutdown-notice-unconfirmed" }));
});

it("bug: graceful stop hangs indefinitely when no output can confirm the closing notice", async () => {
  const emit = vi.fn();
  const appended = gate();
  const h = await fixture({
    emit,
    exit: () => undefined,
    onVoiceSend: (event) => {
      if (event.type === "session.commentary.append" && event.content.includes("The bridge is stopping.")) appended.release();
    },
  });
  await h.bind();
  await h.call();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const stopping = h.post("/api/bridge/stop", { hangUp: true });
    await appended.promise;
    // Give speech twelve seconds to start, measured from the actual append.
    await vi.advanceTimersByTimeAsync(11_999);
    expect(h.voiceSends().some((event) => event.type === "session.close")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const stopped = await stopping;
    expect(stopped.status).toBe(200);
    // bug #269: the stop result says the caller may not have heard the closing notice.
    expect(stopped.body).toEqual({ ok: true, outcome: "stopping", pid: process.pid, unconfirmed: { notice: true, refusals: 0 } });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "voice.shutdown-notice-unconfirmed",
      data: { notice: true, refusals: 0 } }));
    expect(h.voiceSends().filter((event) => event.type === "session.commentary.append")).toHaveLength(1);
    expect(h.voiceSends().some((event) => event.type === "session.close")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["bridge stop", "session end"])("bug: %s appends an over-limit list of dropped work", async (path) => {
  const h = await fixture({ exit: () => undefined });
  await h.bind();
  await h.call();
  for (let index = 0; index < 32; index += 1) {
    const id = `d_many_${String(index)}`;
    const ms = 1000 + 2000 * index;
    h.voiceEvent({ event_id: `input_${id}`, type: "session.input_transcript.delta",
      delta: "Review the integration report and check it against the notes from yesterday's call.",
      start_ms: ms, end_ms: ms + 500 });
    h.voiceEvent({ event_id: `delegate_${id}`, type: "session.delegation.created", offset_ms: ms + 1500,
      delegation: { id, target: "client", type: "delegation" } });
    await expect.poll(() => h.server.shellStatus()?.queued).toBe(index + 1);
  }
  const settled = path === "session end" ? h.end() : h.post("/api/bridge/stop", { hangUp: true });
  const closing = () => h.voiceSends().filter((event) => event.type === "session.commentary.append");
  await expect.poll(closing).toHaveLength(1);
  const notice = closing()[0];
  if (notice?.type !== "session.commentary.append" || typeof notice.event_id !== "string") throw new Error("expected disposition notice");
  expect(getEncoding("o200k_base").encode(notice.content).length).toBeLessThan(SAY_TOKEN_LIMIT);
  expect(notice.content).toContain("Requests dropped: 32.");
  // bug #269: a disposition that did not occur is not spoken, so the summary stays short to say.
  expect(notice.content).not.toContain("Requests with unconfirmed receipt");
  expect(notice.content).not.toContain("Requests handed to the host transport");
  const opening = path === "session end" ? "The shell session ended. This call remains open, but I can't take any more requests." : "I can't take any more requests.";
  const closingLine = path === "bridge stop" ? " The bridge is stopping." : "";
  h.voiceEvent({ event_id: "ev_final", type: "session.output_transcript.delta", client_event_id: notice.event_id,
    delta: `${opening} Requests dropped: 32. No further replies will be spoken for those requests.${closingLine}`,
    start_ms: 70_000, end_ms: 70_001 });
  expect((await settled).status).toBe(200);
  expect(h.server.stateStore.state.call.phase).toBe(path === "session end" ? "live" : "idle");
}, 10_000);

it("bug: an unavailable transport at session end suppresses its notice when voice becomes ready", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  await queueRequest(h);
  h.setVoiceWritable(false);
  expect((await h.end()).status).toBe(200);
  expect(h.voiceSends().some((event) => event.type === "session.commentary.append")).toBe(false);
  h.setVoiceWritable(true);
  h.voiceEvent({ event_id: "ev_ready_after_refusal", type: "session.started", session: { id: "live_1" } });
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({ type: "session.commentary.append",
    content: expect.stringContaining("The request about “Check the release” was dropped from the queue.") as unknown }));
});

it("bug: session end treats a local append or a closing-only transcript as disposition delivery", async () => {
  const emit = vi.fn();
  const h = await fixture({ emit });
  await h.bind();
  await h.call();
  await queueRequest(h);
  const schedule = globalThis.setTimeout;
  // Shortens the notice's waits: its start allowance, and the time a partial transcript earns.
  const clock = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
    schedule(callback, ms !== undefined && ms >= 2_000 ? 30 : ms, ...args));
  try {
    expect((await h.end()).status).toBe(200);
    const notice = h.voiceSends().find((event) => event.type === "session.commentary.append");
    if (typeof notice?.event_id !== "string") throw new Error("expected session end notice");
    h.voiceEvent({ event_id: "ev_end_only", type: "session.output_transcript.delta", client_event_id: notice.event_id,
      delta: "The shell session ended.", start_ms: 2000, end_ms: 2001 });
    await expect.poll(() => emit.mock.calls).toContainEqual([expect.objectContaining({ kind: "voice.shell-end-notice-unconfirmed" })]);
    expect(h.server.stateStore.state.call.phase).toBe("live");
  } finally {
    clock.mockRestore();
  }
});

it.each(["queued", "unheard"] as const)("bug: a %s shell reply is framed as Claude's result", async (kind) => {
  const h = await fixture();
  await h.bind();
  await h.call();
  const requestId = await takeRequest(h);
  if (kind === "queued") await queueRequest(h, "d_queued_elsewhere", "Inspect the build separately");
  const text = "The release passed its readiness checks.";
  const replies = () => h.voiceSends().filter((event) => event.type === "session.commentary.append" && event.content.includes(text));
  const schedule = globalThis.setTimeout;
  const clock = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
    schedule(callback, ms === 10_000 ? 50 : ms, ...args));
  try {
    expect((await h.post("/api/tools/say", { session: SHELL, requestId, text })).body).toMatchObject({ outcome: "sent" });
    await expect.poll(replies).toHaveLength(2);
    const [initial, reoffer] = replies();
    const attributed = expect.stringContaining("the shell agent's result:") as unknown;
    if (kind === "queued") {
      expect(initial).toMatchObject({ content: attributed });
      expect(initial).toMatchObject({ content: expect.stringContaining("since the shell agent wrote this result") as unknown });
    } else {
      expect(initial).toMatchObject({ content: text });
      expect(reoffer).toMatchObject({ content: expect.stringContaining("has not heard this result yet") as unknown });
    }
    expect(reoffer).toMatchObject({ content: attributed });
  } finally {
    clock.mockRestore();
  }
});

it("bug: MCP cancellation after validation hides unconfirmed shell work on session end", async () => {
  const offered = gate();
  const h = await fixture();
  await h.bind();
  await h.call();
  await queueRequest(h);
  const transport = new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE],
    env: { HOME: dirname(dirname(dirname(h.socket))), VOX_PORT: String(h.port), VOX_SESSION: SHELL },
    cwd: dirname(h.socket), stderr: "pipe" });
  const client = new Client({ name: "shell-session-test", version: "1.0.0" });
  await client.connect(transport);
  cleanup.push(() => client.close());
  const pid = transport.pid;
  if (pid === null) throw new Error("expected MCP subprocess");
  // Keep the real MCP process from getting the validation response until the host cancels.
  const events = h.voiceSends;
  const abort = new AbortController();
  const kill = vi.spyOn(ShellAgentAdapter.prototype, "validateDelivery");
  kill.mockImplementationOnce(function (this: ShellAgentAdapter, deliveryId) {
    kill.mockRestore();
    process.kill(pid, "SIGSTOP");
    const valid = this.validateDelivery(deliveryId);
    offered.release();
    return valid;
  });
  try {
    const pending = client.callTool({ name: "listen", arguments: { timeout: 0 } }, undefined, { signal: abort.signal });
    void pending.catch(() => undefined);
    await offered.promise;
    abort.abort();
    await expect(pending).rejects.toThrow();
    await h.end();
    expect(events()).toContainEqual(expect.objectContaining({ type: "session.commentary.append",
      content: expect.stringContaining("The request about “Check the release” may have reached the shell agent, but receipt was unconfirmed") as unknown }));
    expect(events()).not.toContainEqual(expect.objectContaining({
      content: expect.stringContaining("The request was handed to the host transport") as unknown }));
  } finally {
    kill.mockRestore();
    process.kill(pid, "SIGCONT");
  }
}, 15_000);

it("bug: a repeated queued shell request is acknowledged as handed over", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  await queueRequest(h);
  const before = h.voiceSends().length;
  h.voiceEvent({ event_id: "ev_repeat", type: "session.delegation.created", offset_ms: 2000,
    delegation: { id: "d_repeat", target: "client", type: "delegation" } });
  await expect.poll(() => h.voiceSends().slice(before)).toContainEqual(expect.objectContaining({
    type: "session.thinking.append",
    content: "The request is queued until the shell agent listens. Tell the user it is still waiting.",
  }));
  expect(h.server.shellStatus()?.queued).toBe(1);
});

it("bug: an empty shell delegation asks what the caller wanted Claude to do", async () => {
  const h = await fixture();
  await h.bind();
  await h.call();
  await queueRequest(h);
  h.voiceEvent({ event_id: "ev_empty", type: "session.delegation.created", offset_ms: 8000,
    delegation: { id: "d_empty", target: "client", type: "delegation" } });
  await expect.poll(() => h.voiceSends(), { timeout: 3000 }).toContainEqual(expect.objectContaining({
    type: "session.thinking.append",
    content: expect.stringMatching(/repeat what they want the shell agent to do/) as unknown,
  }));
});

it("bug: graceful stop drops a delegation still capturing its final speech without notice", async () => {
  const h = await fixture({ exit: () => undefined });
  await h.bind();
  await h.call();
  h.voiceEvent({ event_id: "ev_capture", type: "session.delegation.created", offset_ms: 1000,
    delegation: { id: "d_capture", target: "client", type: "delegation" } });
  const stopping = h.post("/api/bridge/stop", { hangUp: true });
  await expect.poll(() => h.voiceSends()).toContainEqual(expect.objectContaining({
    content: expect.stringContaining("A spoken request that was still being captured was dropped.") as unknown,
  }));
  const notice = h.voiceSends().find((event) => event.type === "session.commentary.append" &&
    event.content.includes("A spoken request that was still being captured was dropped."));
  if (typeof notice?.event_id !== "string") throw new Error("expected closing notice ID");
  h.voiceEvent({ event_id: "ev_stop", type: "session.output_transcript.delta", client_event_id: notice.event_id,
    delta: "I can't take any more requests. A spoken request that was still being captured was dropped. The bridge is stopping.", start_ms: 2000, end_ms: 2001 });
  expect((await stopping).status).toBe(200);
});

it("bug: session end tells a new caller the dropped disposition of an earlier caller's request", async () => {
  const h = await fixture();
  await h.bind();
  await h.call("earlier-caller");
  await queueRequest(h, "d_origin", "Check the private release");
  h.dropCall("connection lost");
  await h.call("current-caller");
  await queueRequest(h, "d_current", "Inspect the build", 2);
  await h.end();
  const sent = h.voiceSends();
  expect(sent).toContainEqual(expect.objectContaining({
    content: expect.stringContaining("The request about “Inspect the build” was dropped from the queue.") as unknown,
  }));
  expect(sent).not.toContainEqual(expect.objectContaining({
    content: expect.stringContaining("Check the private release") as unknown,
  }));
});

it("bug: ending a shell session during a committed handover loses the caller's queue notice", async () => {
  const fake = fakeStore();
  const moving = gate();
  const h = await fixture({
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => { if (event.kind === "mailbox.handing-over") moving.release(); },
  });
  const minted = await h.bind();
  await h.call();
  await queueRequest(h);
  const phone = await openOnPhone(fake, (minted.body as { link: string }).link);
  const release = h.holdClose();
  const exchange = phone.exchange("v=0 handover", "continuing-phone");
  void exchange.catch(() => undefined);
  try {
    expect(await exchange).toBe(FAKE_SDP_ANSWER);
    h.voiceEvent({ event_id: "ev_phone_ready", type: "session.started", session: { id: "live_2" } });
    await moving.promise;
    expect((await h.end()).status).toBe(200);
  } finally {
    release();
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.media).toBe("phone"); });
  expect(h.voiceSends()).toContainEqual(expect.objectContaining({
    content: expect.stringContaining("The request about “Check the release” was dropped from the queue.") as unknown,
  }));
});
