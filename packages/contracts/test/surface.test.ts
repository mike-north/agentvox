/**
 * The surface contract: the envelopes a surface and the bridge exchange, the bridge state every
 * surface renders from, the commands a surface may send, and the WebSocket framing around them.
 *
 * Expected values follow the architecture design's envelope list, domain state and commands
 * sections and the plan's Task 7 interface, written by hand.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The surface contract")
 * @see ../../../docs/plans/2026-11-02-architecture-plan.md (Task 7)
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-7.4.2 (application close codes 4000 to 4999)
 * @see https://www.rfc-editor.org/rfc/rfc8866 (SDP; the offer is carried byte for byte)
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import {
  SOCKET_CLOSE,
  SURFACE_PROTOCOL,
  ackEnvelopeSchema,
  bridgeEnvelopeSchema,
  bridgeFrameSchema,
  receivedBridgeFrameSchema,
  bridgeStateSchema,
  commandArgsSchemas,
  commandResultSchemas,
  rejectedEnvelopeSchema,
  surfaceEnvelopeSchema,
  surfaceIdentitySchema,
  type AckEnvelope,
  type BridgeEnvelope,
  type BridgeFrame,
  type BridgeState,
  type CommandArgs,
  type CommandName,
  type CommandResult,
  type RejectReason,
  type RejectedEnvelope,
  type SurfaceEnvelope,
  type SurfaceEventBody,
  type SurfaceIdentity,
  type SurfaceRole,
} from "../src/index.js";

/** A bridge bound to a session, with a laptop call live and one spoken request delivered. */
const LIVE_STATE: BridgeState = {
  call: { phase: "live", media: "laptop", placement: null },
  muted: false,
  session: {
    agent: "claude-code",
    label: "demo",
    cwd: "/work/demo",
    id: "s-1",
    bindingGeneration: 1,
    reachable: true,
    activitySeen: true,
  },
  agent: { requests: [{ id: "item_1", delivery: "delivered" }], lastEnded: null },
  permission: null,
  remoteLink: null,
  features: { remoteLinks: true, voice: { missing: [] } },
};

const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "p1" };

describe("SURFACE_PROTOCOL and the surface identity", () => {
  it("is protocol 1 with the four roles", () => {
    expect(SURFACE_PROTOCOL).toBe(1);
    expectTypeOf<SurfaceRole>().toEqualTypeOf<"media" | "control" | "remote-media" | "launcher">();
    expectTypeOf<z.output<typeof surfaceIdentitySchema>>().toExtend<SurfaceIdentity>();
    expectTypeOf<SurfaceIdentity>().toExtend<z.output<typeof surfaceIdentitySchema>>();
  });

  it("bounds host to 1 to 64 characters and id to 1 to 128", () => {
    expect(surfaceIdentitySchema.safeParse({ host: "h".repeat(64), role: "media", id: "i".repeat(128) }).success).toBe(
      true,
    );
    expect(surfaceIdentitySchema.safeParse({ host: "", role: "media", id: "p1" }).success).toBe(false);
    expect(surfaceIdentitySchema.safeParse({ host: "h".repeat(65), role: "media", id: "p1" }).success).toBe(false);
    expect(surfaceIdentitySchema.safeParse({ host: "page", role: "media", id: "" }).success).toBe(false);
    expect(surfaceIdentitySchema.safeParse({ host: "page", role: "media", id: "i".repeat(129) }).success).toBe(false);
  });
});

describe("surfaceEnvelopeSchema", () => {
  it("describes exactly the SurfaceEnvelope type", () => {
    expectTypeOf<z.output<typeof surfaceEnvelopeSchema>>().toExtend<SurfaceEnvelope>();
    expectTypeOf<SurfaceEnvelope>().toExtend<z.output<typeof surfaceEnvelopeSchema>>();
  });

  it("accepts a protocol 1 hello from the page", () => {
    const hello = { type: "hello", protocol: 1, surface: PAGE };
    expect(surfaceEnvelopeSchema.parse(hello)).toEqual(hello);
  });

  it("accepts a hello from the start script as a launcher", () => {
    const hello = { type: "hello", protocol: 1, surface: { host: "cli", role: "launcher", id: "start-1" } };
    expect(surfaceEnvelopeSchema.parse(hello)).toEqual(hello);
  });

  it("accepts a hello from a host it has never heard of, since the role is what counts", () => {
    const hello = { type: "hello", protocol: 1, surface: { host: "herdr", role: "control", id: "panel-1" } };
    expect(surfaceEnvelopeSchema.parse(hello)).toEqual(hello);
  });

  it("rejects a hello for protocol 2", () => {
    expect(surfaceEnvelopeSchema.safeParse({ type: "hello", protocol: 2, surface: PAGE }).success).toBe(false);
  });

  it("rejects a hello whose role is not one of the four", () => {
    const surface = { host: "page", role: "terminal", id: "p1" };
    expect(surfaceEnvelopeSchema.safeParse({ type: "hello", protocol: 1, surface }).success).toBe(false);
  });

  it("rejects a hello that carries the user's name, which belongs to the call", () => {
    expect(surfaceEnvelopeSchema.safeParse({ type: "hello", protocol: 1, surface: PAGE, user: "Ada" }).success).toBe(
      false,
    );
  });

  it("accepts a command with an unknown name, so it can be rejected by id", () => {
    const command = { type: "command", id: "c1", name: "nope", args: {} };
    expect(surfaceEnvelopeSchema.parse(command)).toEqual(command);
  });

  it("rejects a command with no id, since there would be nothing to answer", () => {
    expect(surfaceEnvelopeSchema.safeParse({ type: "command", name: "call.hangUp", args: {} }).success).toBe(false);
  });
});

describe("commandArgsSchemas and commandResultSchemas", () => {
  it("cover the complete surface command catalog", () => {
    const names: CommandName[] = [
      "call.start",
      "call.setMuted",
      "call.reportMicrophone",
      "call.hangUp",
      "conversation.end",
      "remoteLink.mint",
      "remoteLink.mintForSession",
      "remoteLink.cancel",
      "page.focus",
      "call.reportPeer",
      "session.bind",
      "call.place",
    ];
    expect(Object.keys(commandArgsSchemas).sort()).toEqual([...names].sort());
    expect(Object.keys(commandResultSchemas).sort()).toEqual([...names].sort());
  });

  it("type each command's arguments and result as the design's table gives them", () => {
    expectTypeOf<CommandArgs<"call.start">>().toEqualTypeOf<{ sdpOffer: string; user?: string }>();
    expectTypeOf<CommandArgs<"call.setMuted">>().toEqualTypeOf<{ muted: boolean }>();
    expectTypeOf<CommandResult<"call.start">>().toEqualTypeOf<{ sdpAnswer: string }>();
    expectTypeOf<CommandResult<"call.setMuted">>().toEqualTypeOf<undefined>();
    expectTypeOf<CommandArgs<"call.reportMicrophone">>().toEqualTypeOf<{ lost: boolean }>();
    expectTypeOf<CommandResult<"call.reportMicrophone">>().toEqualTypeOf<undefined>();
    expectTypeOf<CommandArgs<"remoteLink.cancel">>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<CommandResult<"remoteLink.cancel">>().toEqualTypeOf<undefined>();
    expectTypeOf<CommandResult<"remoteLink.mint">>().toEqualTypeOf<{ id: string; link: string; expiresAt: string }>();
    expectTypeOf<CommandResult<"page.focus">>().toEqualTypeOf<{ focused: boolean }>();
  });

  it("cancellation accepts only a public pending ID and has no secret-bearing result", () => {
    expect(commandArgsSchemas["remoteLink.cancel"].parse({ id: "mailbox-a" })).toEqual({ id: "mailbox-a" });
    for (const args of [{}, { id: "" }, { id: 1 }, { id: "a", key: "secret" }, { id: "a", link: "url" }]) {
      expect(commandArgsSchemas["remoteLink.cancel"].safeParse(args).success).toBe(false);
    }
    expect(commandResultSchemas["remoteLink.cancel"].safeParse(undefined).success).toBe(true);
    expect(commandResultSchemas["remoteLink.cancel"].safeParse({ link: "secret" }).success).toBe(false);
  });

  it("rejects call.setMuted with a muted that is not a boolean", () => {
    expect(commandArgsSchemas["call.setMuted"].safeParse({ muted: "yes" }).success).toBe(false);
    expect(commandArgsSchemas["call.setMuted"].parse({ muted: true })).toEqual({ muted: true });
  });

  it("call.reportMicrophone states only whether the microphone is lost, and carries nothing else", () => {
    expect(commandArgsSchemas["call.reportMicrophone"].parse({ lost: true })).toEqual({ lost: true });
    expect(commandArgsSchemas["call.reportMicrophone"].parse({ lost: false })).toEqual({ lost: false });
    for (const args of [{}, { lost: "yes" }, { lost: true, transcript: "approve it" }, { lost: true, device: "AirPods" }]) {
      expect(commandArgsSchemas["call.reportMicrophone"].safeParse(args).success).toBe(false);
    }
    expect(commandResultSchemas["call.reportMicrophone"].safeParse(undefined).success).toBe(true);
    expect(commandResultSchemas["call.reportMicrophone"].safeParse({}).success).toBe(false);
  });

  it("keeps call.start's SDP offer byte for byte, final CRLF included", () => {
    expect(commandArgsSchemas["call.start"].parse({ sdpOffer: "v=0\r\n" })).toEqual({ sdpOffer: "v=0\r\n" });
  });

  it("rejects a blank SDP offer", () => {
    expect(commandArgsSchemas["call.start"].safeParse({ sdpOffer: " \r\n" }).success).toBe(false);
  });

  it("trims call.start's user name and rejects an unusable one", () => {
    expect(commandArgsSchemas["call.start"].parse({ sdpOffer: "v=0\r\n", user: " Ada " })).toEqual({
      sdpOffer: "v=0\r\n",
      user: "Ada",
    });
    expect(commandArgsSchemas["call.start"].safeParse({ sdpOffer: "v=0\r\n", user: "A\nB" }).success).toBe(false);
  });

  it("rejects extra arguments, so a command cannot smuggle fields", () => {
    expect(commandArgsSchemas["call.hangUp"].safeParse({ force: true }).success).toBe(false);
    expect(commandArgsSchemas["call.hangUp"].parse({})).toEqual({});
  });

  it("accepts remoteLink.mint with or without a user", () => {
    expect(commandArgsSchemas["remoteLink.mint"].parse({})).toEqual({});
    expect(commandArgsSchemas["remoteLink.mint"].parse({ user: "Ada" })).toEqual({ user: "Ada" });
  });

  it("accepts session.bind with a trimmed session id of 1 to 128 characters", () => {
    expect(commandArgsSchemas["session.bind"].parse({ sessionId: "s-1" })).toEqual({ sessionId: "s-1" });
    expect(commandArgsSchemas["session.bind"].parse({ sessionId: "  s-1\n" })).toEqual({ sessionId: "s-1" });
    expect(commandArgsSchemas["session.bind"].parse({ sessionId: "x".repeat(128) })).toEqual({ sessionId: "x".repeat(128) });
  });

  it("rejects session.bind with an empty, blank or over-long id, a missing id or an extra field", () => {
    expect(commandArgsSchemas["session.bind"].safeParse({ sessionId: "" }).success).toBe(false);
    expect(commandArgsSchemas["session.bind"].safeParse({ sessionId: "   " }).success).toBe(false);
    expect(commandArgsSchemas["session.bind"].safeParse({ sessionId: "x".repeat(129) }).success).toBe(false);
    expect(commandArgsSchemas["session.bind"].safeParse({}).success).toBe(false);
    expect(commandArgsSchemas["session.bind"].safeParse({ sessionId: "s-1", socketPath: "/tmp/x.sock" }).success).toBe(false);
  });

  it("gives session.bind no result", () => {
    expectTypeOf<CommandArgs<"session.bind">>().toEqualTypeOf<{ sessionId: string }>();
    expectTypeOf<CommandResult<"session.bind">>().toEqualTypeOf<undefined>();
    expect(commandResultSchemas["session.bind"].safeParse(undefined).success).toBe(true);
    expect(commandResultSchemas["session.bind"].safeParse({}).success).toBe(false);
  });

  it("types call.place as a session id and an optional call to replace, answered with what the bridge decided", () => {
    expectTypeOf<CommandArgs<"call.place">>().toEqualTypeOf<{ sessionId: string; replacing?: string }>();
    expectTypeOf<CommandResult<"call.place">>().toEqualTypeOf<
      | { outcome: "placing"; call: string }
      | { outcome: "here" }
      | { outcome: "busy"; call: string; starting: boolean; media: "laptop" | "phone" | null; session: { label: string } }
    >();
  });

  it("accepts call.place with a trimmed session id, with or without the call it replaces", () => {
    expect(commandArgsSchemas["call.place"].parse({ sessionId: " s-1 " })).toEqual({ sessionId: "s-1" });
    expect(commandArgsSchemas["call.place"].parse({ sessionId: "s-1", replacing: "call-3" })).toEqual({
      sessionId: "s-1",
      replacing: "call-3",
    });
  });

  it("rejects call.place without a session, with an empty call to replace, or with an extra field", () => {
    expect(commandArgsSchemas["call.place"].safeParse({}).success).toBe(false);
    expect(commandArgsSchemas["call.place"].safeParse({ sessionId: "s-1", replacing: "" }).success).toBe(false);
    expect(commandArgsSchemas["call.place"].safeParse({ sessionId: "s-1", force: true }).success).toBe(false);
  });

  it("accepts call.place's three answers and refuses a busy answer that does not name the call and session", () => {
    const schema = commandResultSchemas["call.place"];
    expect(schema.parse({ outcome: "placing", call: "call-1" })).toEqual({ outcome: "placing", call: "call-1" });
    expect(schema.safeParse({ outcome: "placing" }).success).toBe(false);
    expect(schema.parse({ outcome: "here" })).toEqual({ outcome: "here" });
    const busy = { outcome: "busy", call: "call-3", starting: true, media: null, session: { label: "agentvox" } };
    expect(schema.parse(busy)).toEqual(busy);
    expect(schema.parse({ ...busy, starting: false, media: "phone" })).toEqual({ ...busy, starting: false, media: "phone" });
    expect(schema.safeParse({ outcome: "busy", starting: false, media: null, session: { label: "agentvox" } }).success).toBe(false);
    expect(schema.safeParse({ outcome: "busy", call: "call-3", starting: false, media: null }).success).toBe(false);
    // The question must know whether it would hang up a phone call, so media is never left out.
    expect(schema.safeParse({ outcome: "busy", call: "call-3", starting: false, session: { label: "agentvox" } }).success).toBe(false);
    expect(schema.safeParse({ ...busy, media: "tablet" }).success).toBe(false);
    expect(schema.safeParse({ outcome: "moved" }).success).toBe(false);
  });

  it("accepts each result shape", () => {
    expect(commandResultSchemas["call.start"].parse({ sdpAnswer: "v=0 answer" })).toEqual({ sdpAnswer: "v=0 answer" });
    expect(commandResultSchemas["call.setMuted"].safeParse(undefined).success).toBe(true);
    expect(commandResultSchemas["call.setMuted"].safeParse({}).success).toBe(false);
    expect(commandResultSchemas["page.focus"].parse({ focused: false })).toEqual({ focused: false });
    for (const outcome of ["logged", "repeat", "limit"]) {
      expect(commandResultSchemas["call.reportPeer"].parse({ outcome })).toEqual({ outcome });
    }
    expect(commandResultSchemas["call.reportPeer"].safeParse({ outcome: "dropped" }).success).toBe(false);
  });
});

describe("bridgeStateSchema", () => {
  it("describes exactly the BridgeState type", () => {
    expectTypeOf<z.output<typeof bridgeStateSchema>>().toExtend<BridgeState>();
    expectTypeOf<BridgeState>().toExtend<z.output<typeof bridgeStateSchema>>();
  });

  it("accepts a live state", () => {
    expect(bridgeStateSchema.parse(LIVE_STATE)).toEqual(LIVE_STATE);
  });

  it("refuses a remote link that carries the link itself, so no key can slip into state", () => {
    const state = {
      ...LIVE_STATE,
      remoteLink: { id: "m1", expiresAt: "2026-11-02T19:16:13.412Z", link: "https://b.example/p#m=key-not-real" },
    };
    expect(bridgeStateSchema.safeParse(state).success).toBe(false);
  });

  it("accepts a state with remoteLink absent, as the phone sees it", () => {
    const { remoteLink: _remoteLink, ...phoneView } = LIVE_STATE;
    expect(bridgeStateSchema.parse(phoneView)).toEqual(phoneView);
  });

  it("says which features the bridge has configured, for every role, since the polling band gets no hello", () => {
    const off = { remoteLinks: false, voice: { missing: ["OPENAI_PROJECT_ID"] } };
    expect(bridgeStateSchema.parse({ ...LIVE_STATE, features: off }).features).toEqual(off);
    const { remoteLink: _remoteLink, ...phoneView } = LIVE_STATE;
    expect(bridgeStateSchema.parse(phoneView).features).toEqual({ remoteLinks: true, voice: { missing: [] } });
  });

  it("refuses a state without features, or with a feature it does not define", () => {
    const { features: _features, ...withoutFeatures } = LIVE_STATE;
    expect(bridgeStateSchema.safeParse(withoutFeatures).success).toBe(false);
    expect(
      bridgeStateSchema.safeParse({ ...LIVE_STATE, features: { ...LIVE_STATE.features, phone: true } }).success,
    ).toBe(false);
    expect(bridgeStateSchema.safeParse({ ...LIVE_STATE, features: { ...LIVE_STATE.features, remoteLinks: "yes" } }).success).toBe(false);
  });

  it("names a missing voice setting by its .env name only, and refuses anything shaped like a value", () => {
    const voice = (missing: unknown) => ({ ...LIVE_STATE, features: { remoteLinks: true, voice: { missing } } });
    expect(bridgeStateSchema.safeParse(voice(["OPENAI_API_KEY", "OPENAI_PROJECT_ID"])).success).toBe(true);
    expect(bridgeStateSchema.safeParse(voice(["sk-not-a-real-key"])).success).toBe(false);
    expect(
      bridgeStateSchema.safeParse({ ...LIVE_STATE, features: { remoteLinks: true, voice: { missing: [], apiKey: "x" } } }).success,
    ).toBe(false);
  });

  it("carries a placed call by its id and whether it still waits for a page or lapsed", () => {
    const at = (placement: unknown) => ({ ...LIVE_STATE, call: { phase: "idle", media: null, placement } });
    expect(bridgeStateSchema.parse(at({ id: "call-1", status: "waiting" })).call.placement).toEqual({ id: "call-1", status: "waiting" });
    expect(bridgeStateSchema.parse(at({ id: "call-1", status: "lapsed" })).call.placement).toEqual({ id: "call-1", status: "lapsed" });
    expect(bridgeStateSchema.safeParse(at({ id: "call-1", status: "started" })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(at({ id: "call-1", status: "waiting", sessionId: "s-2" })).success).toBe(false);
    const { placement: _placement, ...withoutPlacement } = LIVE_STATE.call;
    expect(bridgeStateSchema.safeParse({ ...LIVE_STATE, call: withoutPlacement }).success).toBe(false);
  });

  it("carries the live call's inference state as active or standby, and accepts its absence from older bridges", () => {
    const at = (call: Record<string, unknown>) => ({ ...LIVE_STATE, call: { ...LIVE_STATE.call, ...call } });
    expect(bridgeStateSchema.parse(at({ inference: "standby" })).call.inference).toBe("standby");
    expect(bridgeStateSchema.parse(at({ inference: "active" })).call.inference).toBe("active");
    expect(bridgeStateSchema.parse(LIVE_STATE).call.inference).toBeUndefined();
    // GPT-Live's own words for the transition are not states the page knows.
    expect(bridgeStateSchema.safeParse(at({ inference: "paused" })).success).toBe(false);
    // Optional means absent, never an explicit undefined or null.
    expect(bridgeStateSchema.safeParse(at({ inference: undefined })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(at({ inference: null })).success).toBe(false);
  });

  it("carries a pending phone handover only as `pending`", () => {
    const at = (call: Record<string, unknown>) => ({ ...LIVE_STATE, call: { ...LIVE_STATE.call, ...call } });
    expect(bridgeStateSchema.parse(at({ phoneHandover: "pending" })).call.phoneHandover).toBe("pending");
    expect(bridgeStateSchema.parse(LIVE_STATE).call.phoneHandover).toBeUndefined();
    expect(bridgeStateSchema.safeParse(at({ phoneHandover: "done" })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(at({ phoneHandover: true })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(at({ phoneHandover: null })).success).toBe(false);
  });

  it("refuses a session that says hooksSeen instead of activitySeen", () => {
    const { activitySeen: _activitySeen, ...rest } = LIVE_STATE.session ?? { activitySeen: false };
    const state = { ...LIVE_STATE, session: { ...rest, hooksSeen: true } };
    expect(bridgeStateSchema.safeParse(state).success).toBe(false);
  });

  it("accepts two requests in flight, since spoken requests queue", () => {
    const state: BridgeState = {
      ...LIVE_STATE,
      agent: {
        requests: [
          { id: "item_1", delivery: "taken-up" },
          { id: "item_2", delivery: "delivered" },
        ],
        lastEnded: { id: "item_0", delivery: "answered" },
      },
    };
    expect(bridgeStateSchema.parse(state)).toEqual(state);
  });

  it("refuses the old single activeRequestId", () => {
    const state = { ...LIVE_STATE, agent: { activeRequestId: "item_1", lastEnded: null } };
    expect(bridgeStateSchema.safeParse(state).success).toBe(false);
  });

  it("refuses a request in a superseded state, which no longer exists", () => {
    const state = { ...LIVE_STATE, agent: { requests: [{ id: "item_1", delivery: "superseded" }], lastEnded: null } };
    expect(bridgeStateSchema.safeParse(state).success).toBe(false);
  });

  it("accepts a last request that may not have finished, its session having gone away mid-turn", () => {
    const state: BridgeState = { ...LIVE_STATE, agent: { requests: [], lastEnded: { id: "item_1", delivery: "unfinished" } } };
    expect(bridgeStateSchema.parse(state)).toEqual(state);
  });

  it("refuses a request in flight that is unfinished, which is only how a request ends", () => {
    const state = { ...LIVE_STATE, agent: { requests: [{ id: "item_1", delivery: "unfinished" }], lastEnded: null } };
    expect(bridgeStateSchema.safeParse(state).success).toBe(false);
  });

  it.each(["withdrawn", "handed-over"] as const)("accepts the session a call moved from, with its request %s there", (status) => {
    const state: BridgeState = {
      ...LIVE_STATE,
      agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "item_9", status } },
    };
    expect(bridgeStateSchema.parse(state)).toEqual(state);
    expect(bridgeStateSchema.parse({ ...state, agent: { ...state.agent, movedFrom: null } }).agent.movedFrom).toBeNull();
  });

  it("accepts a state with no movedFrom at all, as older bridges send", () => {
    const state: BridgeState = { ...LIVE_STATE, agent: { requests: [], lastEnded: null } };
    expect(bridgeStateSchema.parse(state)).toEqual(state);
  });

  it("refuses a movedFrom without the session's label or what the move did, or with fields the contract lacks", () => {
    const movedFrom = (value: unknown) => ({ ...LIVE_STATE, agent: { requests: [], lastEnded: null, movedFrom: value } });
    expect(bridgeStateSchema.safeParse(movedFrom({ request: "item_9", status: "withdrawn" })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(movedFrom({ label: "a", request: "item_9" })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(movedFrom({ label: "a", request: "item_9", status: "lost" })).success).toBe(false);
    expect(bridgeStateSchema.safeParse(movedFrom({ label: "a", request: "item_9", status: "withdrawn", cwd: "/x" })).success).toBe(false);
  });

  it("refuses a last-ended request that has not ended", () => {
    const state = { ...LIVE_STATE, agent: { requests: [], lastEnded: { id: "item_1", delivery: "delivered" } } };
    expect(bridgeStateSchema.safeParse(state).success).toBe(false);
  });
});

describe("ackEnvelopeSchema and rejectedEnvelopeSchema", () => {
  it("describe exactly the ack and rejected envelope types", () => {
    expectTypeOf<z.output<typeof ackEnvelopeSchema>>().toExtend<AckEnvelope>();
    expectTypeOf<AckEnvelope>().toExtend<z.output<typeof ackEnvelopeSchema>>();
    expectTypeOf<z.output<typeof rejectedEnvelopeSchema>>().toExtend<RejectedEnvelope>();
    expectTypeOf<RejectedEnvelope>().toExtend<z.output<typeof rejectedEnvelopeSchema>>();
  });

  it("accept an ack and a rejection, each refusing the other's shape", () => {
    const ack = { type: "ack", commandId: "c1", rev: 4 };
    const rejected = { type: "rejected", commandId: "c1", reason: "not-allowed", message: "No." };
    expect(ackEnvelopeSchema.parse(ack)).toEqual(ack);
    expect(rejectedEnvelopeSchema.parse(rejected)).toEqual(rejected);
    expect(ackEnvelopeSchema.safeParse(rejected).success).toBe(false);
    expect(rejectedEnvelopeSchema.safeParse(ack).success).toBe(false);
  });
});

describe("bridgeEnvelopeSchema", () => {
  it("describes exactly the BridgeEnvelope type", () => {
    expectTypeOf<z.output<typeof bridgeEnvelopeSchema>>().toExtend<BridgeEnvelope>();
    expectTypeOf<BridgeEnvelope>().toExtend<z.output<typeof bridgeEnvelopeSchema>>();
    expectTypeOf<RejectReason>().toEqualTypeOf<
      "unknown-command" | "invalid-args" | "not-allowed" | "not-allowed-now" | "unavailable" | "failed"
    >();
  });

  it("accepts a state envelope", () => {
    const envelope = { type: "state", run: "r_0a1b2c", rev: 3, state: LIVE_STATE };
    expect(bridgeEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it("refuses a state envelope whose state carries a link", () => {
    const state = { ...LIVE_STATE, remoteLink: { id: "m1", expiresAt: "x", link: "https://b.example/p#m=k" } };
    expect(bridgeEnvelopeSchema.safeParse({ type: "state", run: "r_0a1b2c", rev: 3, state }).success).toBe(false);
  });

  it("accepts an ack with and without a result", () => {
    expect(bridgeEnvelopeSchema.parse({ type: "ack", commandId: "c1", rev: 4 })).toEqual({
      type: "ack",
      commandId: "c1",
      rev: 4,
    });
    const withResult = { type: "ack", commandId: "c2", rev: 5, result: { sdpAnswer: "v=0 answer" } };
    expect(bridgeEnvelopeSchema.parse(withResult)).toEqual(withResult);
  });

  it("accepts a rejection with each reason and refuses an unknown one", () => {
    const reasons: RejectReason[] = [
      "unknown-command",
      "invalid-args",
      "not-allowed",
      "not-allowed-now",
      "unavailable",
      "failed",
    ];
    for (const reason of reasons) {
      const rejected = { type: "rejected", commandId: "c1", reason, message: "no" };
      expect(bridgeEnvelopeSchema.parse(rejected)).toEqual(rejected);
    }
    expect(
      bridgeEnvelopeSchema.safeParse({ type: "rejected", commandId: "c1", reason: "nope", message: "no" }).success,
    ).toBe(false);
  });

  it("accepts each event body", () => {
    const bodies: SurfaceEventBody[] = [
      { kind: "caption", role: "user", text: "hello", final: true },
      { kind: "call.ended", by: "moved-to-phone" },
      { kind: "log", level: "warn", message: "inbox slow" },
    ];
    for (const event of bodies) {
      expect(bridgeEnvelopeSchema.parse({ type: "event", event })).toEqual({ type: "event", event });
    }
    for (const by of ["terminal", "page", "phone", "agent", "moved-to-phone", "page-lost", "phone-link-failed"]) {
      expect(bridgeEnvelopeSchema.safeParse({ type: "event", event: { kind: "call.ended", by } }).success).toBe(true);
    }
    expect(bridgeEnvelopeSchema.safeParse({ type: "event", event: { kind: "call.ended", by: "nobody" } }).success).toBe(
      false,
    );
  });

  it("reads an origin it does not know as unrecognised on the receiving side only", () => {
    const frame = { type: "event", event: { kind: "call.ended", by: "an-origin-from-a-newer-bridge" } };
    expect(bridgeFrameSchema.safeParse(frame).success).toBe(false);
    expect(receivedBridgeFrameSchema.parse(frame)).toEqual({ type: "event", event: { kind: "call.ended", by: "unrecognised" } });
    expect(receivedBridgeFrameSchema.safeParse({ type: "event", event: { kind: "call.ended" } }).success).toBe(false);
    expect(receivedBridgeFrameSchema.safeParse({ type: "nope" }).success).toBe(false);
  });

  it("does not accept a heartbeat, which is WebSocket framing, not an envelope", () => {
    expect(bridgeEnvelopeSchema.safeParse({ type: "heartbeat", everyMs: 15000 }).success).toBe(false);
  });
});

describe("bridgeFrameSchema and SOCKET_CLOSE", () => {
  it("accepts a bridge envelope or a heartbeat", () => {
    expectTypeOf<z.output<typeof bridgeFrameSchema>>().toExtend<BridgeFrame>();
    expectTypeOf<BridgeFrame>().toExtend<z.output<typeof bridgeFrameSchema>>();
    expect(bridgeFrameSchema.parse({ type: "heartbeat", everyMs: 15000 })).toEqual({
      type: "heartbeat",
      everyMs: 15000,
    });
    expect(bridgeFrameSchema.parse({ type: "ack", commandId: "c1", rev: 1 })).toEqual({
      type: "ack",
      commandId: "c1",
      rev: 1,
    });
  });

  it("names the application close codes in the private range", () => {
    expect(SOCKET_CLOSE).toEqual({ protocol: 4001, noHello: 4002, invalidFrame: 4003 });
  });
});
