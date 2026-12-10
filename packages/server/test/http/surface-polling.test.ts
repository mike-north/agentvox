/**
 * The polling surface transport on an assembled bridge: `GET /api/surface/snapshot` for state and
 * answers, and `POST /api/surface/commands` with `answer: "poll"` for commands. A real
 * {@link AgentVoxServer} listens on loopback with only OpenAI (and, where a case needs links, the
 * mailbox's S3 store) replaced. Cached-answer restrictions and the answer queue's global bound
 * are exercised on a standalone route with a fake dispatcher, since the assembled bridge uses
 * the default bound.
 *
 * Expected values follow the plan's Task 20 and its "cannot follow" items 10 and 11 (state and
 * answers have independent cursors; a secret-result command is never answered through a store;
 * the default POST mode still answers on the connection), written by hand.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 20)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandDispatcher, type CommandHandlers } from "../../src/bridge/commands.js";
import { BridgeStateStore } from "../../src/bridge/state-store.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { registerCommandRoutes, SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { Router } from "../../src/http/router.js";
import { SURFACE_SNAPSHOT_PATH, SurfacePolling, type PollingSnapshot } from "../../src/http/surface-polling.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { getWithHost, listen, postJson, type RunningServer } from "./helpers.js";
import { privateHome } from "../support/private-home.js";

const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };
const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "page-1" };
const PHONE: SurfaceIdentity = { host: "phone", role: "remote-media", id: "phone-1" };
const LINK_CLI: SurfaceIdentity = { host: "cli", role: "launcher", id: "link-run-1" };

/** A sideband that accepts everything and drops once the session asks to close. */
class QuietSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly #onClose: (() => void)[] = [];

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close channel matters here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as () => void);
  }

  send(event: { readonly type: string }): void {
    if (event.type === "session.close") this.close();
  }

  close(): void {
    for (const l of this.#onClose.splice(0)) l();
  }
}

const SDP_OFFER = "v=0 offer-not-real\r\n";
const SDP_ANSWER = "v=0 answer-not-real";

const liveDeps: LiveSessionDeps = {
  createSession: () => Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: SDP_ANSWER } }),
  connect: () => new QuietSideband(),
};

function snapshotUrl(base: string, surface: SurfaceIdentity, cursors: Record<string, string> = {}): string {
  const query = new URLSearchParams({ host: surface.host, role: surface.role, surfaceId: surface.id, ...cursors });
  return `${base}${SURFACE_SNAPSHOT_PATH}?${query.toString()}`;
}

async function poll(
  base: string,
  surface: SurfaceIdentity,
  cursors: Record<string, string> = {},
): Promise<{ status: number; body: PollingSnapshot & { error?: string } }> {
  const res = await fetch(snapshotUrl(base, surface, cursors));
  return { status: res.status, body: (await res.json()) as PollingSnapshot & { error?: string } };
}

let commandCounter = 0;
function post(base: string, surface: SurfaceIdentity, name: string, args: unknown, extra: Record<string, unknown> = {}, id?: string) {
  commandCounter += 1;
  return postJson(`${base}${SURFACE_COMMANDS_PATH}`, {
    surface,
    command: { type: "command", id: id ?? `c${String(commandCounter)}`, name, args },
    ...extra,
  });
}

describe("the polling surface transport", () => {
  let server: AgentVoxServer;
  let base: string;

  beforeEach(async () => {
    server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home: privateHome(),
      liveSessionDeps: liveDeps,
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    base = `http://127.0.0.1:${String(await server.listen())}`;
  });

  afterEach(async () => {
    await server.close();
  });

  describe("GET /api/surface/snapshot", () => {
    it("answers a first poll with the run, the current revision, the full state and no answers", async () => {
      const { status, body } = await poll(base, BAND);
      expect(status).toBe(200);
      expect(body).toEqual({
        run: server.stateStore.run,
        rev: 1,
        // A client that did not ask for the state extensions gets the call without them.
        state: { ...server.stateStore.state, call: { phase: "idle", media: null, placement: null } },
        answers: [],
      });
    });

    it("leaves the state out when the caller names this run and the current rev", async () => {
      const first = await poll(base, BAND);
      const second = await poll(base, BAND, { run: first.body.run, since: String(first.body.rev), seen: "0" });
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ run: first.body.run, rev: first.body.rev, answers: [] });
      expect("state" in second.body).toBe(false);
    });

    it("sends the full new state to a caller holding an older rev", async () => {
      const first = await poll(base, BAND);
      await post(base, PAGE, "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: SDP_OFFER });
      const next = await poll(base, BAND, { run: first.body.run, since: "0" });
      expect(next.body.rev).toBe(server.stateStore.rev);
      expect(next.body.rev).toBeGreaterThan(0);
      expect(next.body.state?.call.phase).toBe("live");
    });

    it("sends the full state when the caller's run is not this bridge's, or its since is ahead of the bridge", async () => {
      const wrongRun = await poll(base, BAND, { run: "some-other-run", since: "0" });
      expect(wrongRun.body.state).toBeDefined();
      const ahead = await poll(base, BAND, { run: server.stateStore.run, since: "99" });
      expect(ahead.body.state).toBeDefined();
    });

    it("hides remoteLink from the phone but keeps features.remoteLinks, and shows the link to the band", async () => {
      const phone = await poll(base, PHONE);
      expect(phone.body.state).toBeDefined();
      expect("remoteLink" in (phone.body.state ?? {})).toBe(false);
      expect(phone.body.state?.features).toEqual({ remoteLinks: false, voice: { missing: [] } });
      const band = await poll(base, BAND);
      expect("remoteLink" in (band.body.state ?? {})).toBe(true);
    });

    it.each([
      ["a missing surfaceId", { host: "claude-code", role: "control" }],
      ["a missing host", { role: "control", surfaceId: "b" }],
      ["an invalid role", { host: "claude-code", role: "admin", surfaceId: "b" }],
      ["a negative since", { host: "claude-code", role: "control", surfaceId: "b", since: "-1" }],
      ["a negative seen", { host: "claude-code", role: "control", surfaceId: "b", seen: "-1" }],
      ["a fractional since", { host: "claude-code", role: "control", surfaceId: "b", since: "1.5" }],
      ["an unknown parameter", { host: "claude-code", role: "control", surfaceId: "b", extra: "1" }],
    ])("answers 400 with an error for %s", async (_what, params) => {
      const res = await fetch(`${base}${SURFACE_SNAPSHOT_PATH}?${new URLSearchParams(params).toString()}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toEqual(expect.any(String));
    });

    it("refuses a request from a cross-site page, like every other route", async () => {
      const res = await fetch(snapshotUrl(base, BAND), { headers: { origin: "https://evil.example" } });
      expect(res.status).toBe(403);
    });

    it("refuses a foreign Host (DNS rebinding) with 403, and answers nothing from the state", async () => {
      const url = new URL(snapshotUrl(base, BAND));
      const path = `${url.pathname}${url.search}`;
      const res = await getWithHost(base, path, "evil.example");
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: "host not allowed" });
    });
  });

  describe("POST /api/surface/commands with answer: poll", () => {
    it("answers 202, then the next poll carries one sequenced ack and the new state; seen removes it", async () => {
      await post(base, PAGE, "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: SDP_OFFER });
      const first = await poll(base, BAND);
      const res = await post(base, BAND, "call.setMuted", { muted: true }, { answer: "poll" }, "mute-1");
      expect(res).toEqual({ status: 202, body: { ok: true } });

      const afterMute = await poll(base, BAND, { run: first.body.run, since: String(first.body.rev) });
      expect(afterMute.body.state?.muted).toBe(true);
      expect(afterMute.body.answers).toEqual([
        { seq: 1, envelope: { type: "ack", commandId: "mute-1", rev: server.stateStore.rev } },
      ]);

      const again = await poll(base, BAND, { run: first.body.run, since: String(afterMute.body.rev), seen: "0" });
      expect(again.body.answers).toEqual(afterMute.body.answers);

      const gone = await poll(base, BAND, { run: first.body.run, since: String(afterMute.body.rev), seen: "1" });
      expect(gone.body.answers).toEqual([]);
    });

    it("keeps a no-op ack at the caller's current rev until seen advances", async () => {
      // No call is up, so the mute changes nothing and acks at the rev the caller already holds.
      const first = await poll(base, BAND);
      await post(base, BAND, "call.setMuted", { muted: true }, { answer: "poll" }, "noop-1");
      const cursors = { run: first.body.run, since: String(first.body.rev) };
      const a = await poll(base, BAND, cursors);
      expect("state" in a.body).toBe(false);
      expect(a.body.answers).toEqual([{ seq: 1, envelope: { type: "ack", commandId: "noop-1", rev: first.body.rev } }]);
      const b = await poll(base, BAND, { ...cursors, seen: "0" });
      expect(b.body.answers).toEqual(a.body.answers);
      expect((await poll(base, BAND, { ...cursors, seen: "1" })).body.answers).toEqual([]);
    });

    it("keeps a rejection, which has no revision, until seen advances", async () => {
      const first = await poll(base, BAND);
      await post(base, BAND, "remoteLink.mint", {}, { answer: "poll" }, "rej-1");
      const cursors = { run: first.body.run, since: String(first.body.rev) };
      const a = await poll(base, BAND, cursors);
      expect(a.body.answers).toHaveLength(1);
      expect(a.body.answers[0]).toMatchObject({ seq: 1, envelope: { type: "rejected", commandId: "rej-1", reason: "not-allowed" } });
      expect((await poll(base, BAND, { ...cursors, seen: "0" })).body.answers).toEqual(a.body.answers);
      expect((await poll(base, BAND, { ...cursors, seen: "1" })).body.answers).toEqual([]);
    });

    it("numbers answers per surface: another surface's answers do not move this one's sequence", async () => {
      await post(base, BAND, "call.setMuted", { muted: true }, { answer: "poll" }, "b1");
      await post(base, PAGE, "call.setMuted", { muted: true }, { answer: "poll" }, "p1");
      await post(base, BAND, "call.setMuted", { muted: false }, { answer: "poll" }, "b2");
      const band = await poll(base, BAND);
      expect(band.body.answers.map((a) => [a.seq, a.envelope.commandId])).toEqual([[1, "b1"], [2, "b2"]]);
      const page = await poll(base, PAGE);
      expect(page.body.answers.map((a) => [a.seq, a.envelope.commandId])).toEqual([[1, "p1"]]);
    });

    it("ignores seen from a caller naming another run, so a restarted bridge's answers are not dropped", async () => {
      await post(base, BAND, "call.setMuted", { muted: true }, { answer: "poll" }, "m1");
      const res = await poll(base, BAND, { run: "an-earlier-run", seen: "5" });
      expect(res.body.answers).toHaveLength(1);
    });

    it("does not queue a second answer when an unacknowledged command is posted again", async () => {
      await post(base, BAND, "call.setMuted", { muted: true }, { answer: "poll" }, "same");
      await post(base, BAND, "call.setMuted", { muted: true }, { answer: "poll" }, "same");
      expect((await poll(base, BAND)).body.answers).toHaveLength(1);
    });

    it("queues call.start as not-allowed and no response ever carries the SDP", async () => {
      const res = await post(base, PAGE, "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: SDP_OFFER }, { answer: "poll" }, "start-1");
      expect(res).toEqual({ status: 202, body: { ok: true } });
      const polled = await poll(base, PAGE);
      expect(polled.body.answers).toHaveLength(1);
      expect(polled.body.answers[0]?.envelope).toMatchObject({ type: "rejected", reason: "not-allowed" });
      expect(JSON.stringify([res, polled])).not.toContain(SDP_ANSWER);
      expect(polled.body.state?.call.phase).toBe("idle");
    });

    it("answers 400 for an answer mode it does not know", async () => {
      const res = await post(base, BAND, "call.setMuted", { muted: true }, { answer: "later" });
      expect(res.status).toBe(400);
    });
  });
});

/** `vox link` and the polling opt-in on a bridge with remote links configured. */
describe("remoteLink.mint over the two answer modes", () => {
  let server: AgentVoxServer;
  let base: string;

  beforeEach(async () => {
    const publicDir = mkdtempSync(join(tmpdir(), "agentvox-public-"));
    writeFileSync(join(publicDir, "remote.html"), "<!doctype html><html><head></head><body></body></html>");
    server = new AgentVoxServer({
      config: {
        ...DEFAULT_CONFIG,
        port: 0,
        openBrowser: false,
        openaiApiKey: "test-key-not-real",
        openaiProjectId: "test-project",
        mailbox: { bucket: "fake-bucket-not-real", region: "us-test-1" },
      },
      publicDir,
      home: privateHome(),
      mailboxStore: fakeStore().store,
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    base = `http://127.0.0.1:${String(await server.listen())}`;
  });

  afterEach(async () => {
    await server.close();
  });

  it("without `answer`, still returns the ack and the link directly (vox link is unchanged)", async () => {
    const res = await post(base, LINK_CLI, "remoteLink.mint", {}, {}, "mint-1");
    expect(res.status).toBe(200);
    const body = res.body as { type: string; result: { link: string } };
    expect(body.type).toBe("ack");
    expect(new URL(body.result.link).hash.startsWith("#m=")).toBe(true);
  });

  it("with answer: poll, queues not-allowed and never the link", async () => {
    const res = await post(base, LINK_CLI, "remoteLink.mint", {}, { answer: "poll" }, "mint-2");
    expect(res).toEqual({ status: 202, body: { ok: true } });
    const polled = await poll(base, LINK_CLI);
    expect(polled.body.answers[0]?.envelope).toMatchObject({ type: "rejected", commandId: "mint-2", reason: "not-allowed" });
    expect(JSON.stringify(polled)).not.toContain("#m=");
    expect(server.stateStore.state.remoteLink).toBeNull();
  });
});

/** Cached-answer restrictions and the queue's global bound, on a route with a fake dispatcher. */
describe("the standalone polling route", () => {
  let running: RunningServer;
  let mintCalls: number;

  beforeEach(async () => {
    mintCalls = 0;
    const store = new BridgeStateStore(
      {
        call: { phase: "idle", media: null, placement: null },
        muted: false,
        session: null,
        permission: null,
        requests: [],
        remoteLink: null,
        features: { remoteLinks: false, voice: { missing: [] } },
      } as unknown as ConstructorParameters<typeof BridgeStateStore>[0],
      "run-test",
    );
    const none = () => Promise.resolve(undefined);
    const handlers: CommandHandlers = {
      "remoteLink.mintForSession": () => Promise.resolve({ id: "m", link: "https://example.invalid/#synthetic", expiresAt: "2026-11-14T11:15:00.000Z" }),
      "call.start": () => Promise.resolve({ sdpAnswer: "x" }),
      "call.setMuted": none,
      "call.reportMicrophone": none,
      "call.hangUp": none,
      "conversation.end": none,
      "remoteLink.cancel": () => Promise.resolve(undefined),
      "remoteLink.mint": () => {
        mintCalls += 1;
        return Promise.resolve({ id: "m", link: "https://b.example/p#m=key-not-real", expiresAt: "2026-11-02T19:16:13.412Z" });
      },
      "page.focus": () => Promise.resolve({ focused: true }),
      "call.reportPeer": () => Promise.resolve({ outcome: "logged" as const }),
      "session.bind": none,
      "call.place": () => Promise.resolve({ outcome: "here" }),
    };
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => store.rev });
    const polling = new SurfacePolling({
      store,
      dispatch: (surface, command, transport) => dispatcher.dispatch(surface, command, transport),
      maxPendingAnswers: 2,
    });
    const router = new Router();
    polling.registerSnapshot(router);
    registerCommandRoutes(router, { dispatch: (s, c, t) => dispatcher.dispatch(s, c, t), polling });
    running = await listen(router);
  });

  afterEach(async () => {
    await running.close();
  });

  it.each([
    ["the original name", "remoteLink.mint"],
    ["a different name", "call.hangUp"],
  ])("bug: a cached invitation cannot enter a polling snapshot when replayed with %s", async (_case, replayName) => {
    const commandId = "mint-replay";
    const minted = await post(running.baseUrl, LINK_CLI, "remoteLink.mint", {}, {}, commandId);
    expect(minted).toEqual({
      status: 200,
      body: {
        type: "ack",
        commandId,
        rev: 0,
        result: { id: "m", link: "https://b.example/p#m=key-not-real", expiresAt: "2026-11-02T19:16:13.412Z" },
      },
    });

    expect(await post(running.baseUrl, LINK_CLI, replayName, {}, { answer: "poll" }, commandId)).toEqual({
      status: 202,
      body: { ok: true },
    });
    const snapshot = await poll(running.baseUrl, LINK_CLI);
    expect(snapshot.body.answers).toEqual([
      {
        seq: 1,
        envelope: {
          type: "rejected",
          commandId,
          reason: "not-allowed",
          message: "remoteLink.mint answers with a secret, so it needs a connection transport.",
        },
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("#m=key-not-real");
    expect(mintCalls).toBe(1);
  });

  it("evicts the oldest answer across all surfaces, and a repeated id gets the identical outcome under a fresh sequence", async () => {
    const mute = { muted: true };
    await post(running.baseUrl, BAND, "call.setMuted", mute, { answer: "poll" }, "x1");
    await post(running.baseUrl, PAGE, "call.setMuted", mute, { answer: "poll" }, "y1");
    await post(running.baseUrl, BAND, "call.setMuted", mute, { answer: "poll" }, "x2");

    // The third answer pushed the oldest (the band's x1) out; the page's y1 survives.
    const band = await poll(running.baseUrl, BAND);
    expect(band.body.answers.map((a) => [a.seq, a.envelope.commandId])).toEqual([[2, "x2"]]);
    const page = await poll(running.baseUrl, PAGE);
    expect(page.body.answers.map((a) => [a.seq, a.envelope.commandId])).toEqual([[1, "y1"]]);

    // The band retries the evicted id: the dispatcher's remembered outcome, fresh sequence 3.
    await post(running.baseUrl, BAND, "call.setMuted", mute, { answer: "poll" }, "x1");
    const retried = await poll(running.baseUrl, BAND);
    expect(retried.body.answers).toEqual([
      { seq: 2, envelope: { type: "ack", commandId: "x2", rev: 0 } },
      { seq: 3, envelope: { type: "ack", commandId: "x1", rev: 0 } },
    ]);
  });
});
