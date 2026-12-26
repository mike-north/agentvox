/**
 * Pins the band's dependency-free mirror of the surface contract (`surface.ts`) to the canonical
 * `@agtvox/contracts` package, so the two cannot drift apart unnoticed: the roles, the reject
 * reasons and delivery states, the band's command names and the envelopes it builds, and every
 * field and enum value of the bridge state and the answer envelopes it parses.
 *
 * It runs under vitest (`pnpm test:contract`), not `claude plugin test`: the engine's test runner
 * lets a test import only the plugin's own files and `claude-code`, never a package.
 *
 * @see ../../../packages/contracts/src/surface-state.ts
 * @see ../../../packages/contracts/src/surface-envelopes.ts
 * @see ../../../packages/contracts/src/surface-commands.ts
 */
import {
  COMMAND_NAMES,
  DELIVERY_STATES as CANONICAL_DELIVERY_STATES,
  ENDED_DELIVERIES as CANONICAL_ENDED_DELIVERIES,
  MOVED_REQUEST_STATUSES as CANONICAL_MOVED_REQUEST_STATUSES,
  REJECT_REASONS as CANONICAL_REJECT_REASONS,
  SURFACE_ROLES as CANONICAL_SURFACE_ROLES,
  bridgeEnvelopeSchema,
  bridgeStateSchema,
  commandArgsSchemas,
  commandResultSchemas,
  commandEnvelopeSchema,
  surfaceIdentitySchema,
  type BridgeState as CanonicalBridgeState,
} from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

// Vitest loads this spec from .stage/agentvox/hooks.
import { isRecord } from "../../../../server/src/util/record.js";

import {
  ACK_SHAPE,
  BAND_COMMAND_NAMES,
  BRIDGE_STATE_SHAPE,
  DELIVERY_STATES,
  ENDED_DELIVERIES,
  MOVED_REQUEST_STATUSES,
  REJECTED_SHAPE,
  REJECT_REASONS,
  SURFACE_ROLES,
  answeredCommand,
  focusPageCommand,
  hangUpCommand,
  cancelLinkCommand,
  matches,
  parseAnswer,
  parsePlaceCallResult,
  parseSnapshot,
  placeCallCommand,
  postedCommand,
  setMutedCommand,
  type BridgeState,
  type Shape,
} from "./surface";

import { PHONE_LINK_RESULT_SHAPE, parsePhoneLinkResult, phoneLinkCommand } from "./phone-link-command";

it("agrees with the server on which values are records", () => {
  const nullProto = { field: "value" };
  Object.setPrototypeOf(nullProto, null);
  const values = [null, undefined, true, 1, "", Symbol("field"), () => ({}), [], [1], {}, { field: 1 }, nullProto, new Date(0)];
  const expected = [false, false, false, false, false, false, false, false, false, true, true, true, true];
  // Every named field in the corpus is allowed, so only the object guard decides the verdict.
  const shape: Shape = { object: {}, optional: { field: "unknown" } };
  expect(values.map((value) => matches(shape, value))).toEqual(expected);
  expect(values.map(isRecord)).toEqual(expected);
});

/** A zod schema's definition, as zod 4 exposes it on `.def`. */
interface Def {
  readonly type: string;
  readonly shape?: Record<string, z.ZodType>;
  readonly catchall?: z.ZodType;
  readonly innerType?: z.ZodType;
  readonly element?: z.ZodType;
  readonly entries?: Record<string, string>;
  readonly values?: readonly unknown[];
  readonly options?: readonly z.ZodType[];
}

function defOf(schema: z.ZodType): Def {
  return (schema as unknown as { def: Def }).def;
}

/**
 * The canonical schema described as a {@link Shape}, so it can be compared with the mirror's.
 * Throws on a construct the mirror has no word for, which is drift too.
 */
function shapeOf(schema: z.ZodType): Shape {
  const def = defOf(schema);
  switch (def.type) {
    case "string":
      return "string";
    case "boolean":
      return "boolean";
    case "number":
      return "count";
    case "unknown":
      return "unknown";
    case "enum":
      return { enum: Object.values(def.entries ?? {}) };
    case "literal":
      return { enum: (def.values ?? []).map(String) };
    case "nullable":
      return { nullable: shapeOf(def.innerType as z.ZodType) };
    case "readonly":
      return shapeOf(def.innerType as z.ZodType);
    case "array":
      return { array: shapeOf(def.element as z.ZodType) };
    case "object": {
      if (def.catchall === undefined || defOf(def.catchall).type !== "never") {
        throw new Error("the canonical object is not strict");
      }
      const object: Record<string, Shape> = {};
      const optional: Record<string, Shape> = {};
      for (const [key, field] of Object.entries(def.shape ?? {})) {
        const fieldDef = defOf(field);
        if (fieldDef.type === "optional") optional[key] = shapeOf(fieldDef.innerType as z.ZodType);
        else object[key] = shapeOf(field);
      }
      return Object.keys(optional).length === 0 ? { object } : { object, optional };
    }
    default:
      throw new Error(`no mirror for a zod ${def.type}`);
  }
}

/** The canonical bridge envelope variant whose `type` literal is `type`. */
function envelopeVariant(type: string): z.ZodType {
  const variant = defOf(bridgeEnvelopeSchema).options?.find((option) => {
    const typeField = defOf(option).shape?.["type"];
    return typeField !== undefined && defOf(typeField).values?.[0] === type;
  });
  if (variant === undefined) throw new Error(`no ${type} envelope`);
  return variant;
}

/** A full bridge state that the canonical schema accepts, written by hand. */
const FULL_STATE = {
  call: { phase: "live", media: "phone", placement: null },
  muted: true,
  session: {
    agent: "claude-code",
    label: "agentvox",
    cwd: "/repo",
    id: "s-1",
    bindingGeneration: 1,
    reachable: true,
    activitySeen: true,
  },
  agent: {
    requests: [{ id: "r-1", delivery: "taken-up" }],
    lastEnded: { id: "r-0", delivery: "answered" },
  },
  permission: { id: "p-1", toolName: "Bash", description: "run the tests" },
  remoteLink: { id: "l-1", expiresAt: "2026-11-03T12:00:00.000Z" },
  features: { remoteLinks: true, voice: { missing: [] } },
} satisfies CanonicalBridgeState & BridgeState;

describe("the band's surface mirror", () => {
  it("names the canonical surface roles", () => {
    expect(SURFACE_ROLES).toEqual(CANONICAL_SURFACE_ROLES);
  });

  it("names the canonical reject reasons and delivery states", () => {
    expect(REJECT_REASONS).toEqual(CANONICAL_REJECT_REASONS);
    expect(DELIVERY_STATES).toEqual(CANONICAL_DELIVERY_STATES);
    expect(ENDED_DELIVERIES).toEqual(CANONICAL_ENDED_DELIVERIES);
    expect(MOVED_REQUEST_STATUSES).toEqual(CANONICAL_MOVED_REQUEST_STATUSES);
  });

  it("describes every canonical bridge field available to the terminal band", () => {
    // Standby status and a pending phone handover are explicit capabilities of the audio page.
    const terminalState = bridgeStateSchema.extend({ call: bridgeStateSchema.shape.call.omit({ standby: true, phoneHandover: true }) });
    expect(BRIDGE_STATE_SHAPE).toEqual(shapeOf(terminalState));
  });

  it("describes the canonical ack and rejected envelopes", () => {
    expect(ACK_SHAPE).toEqual(shapeOf(envelopeVariant("ack")));
    expect(REJECTED_SHAPE).toEqual(shapeOf(envelopeVariant("rejected")));
  });

  it("accepts and refuses bridge states as the canonical schema does", () => {
    const { remoteLink: _remoteLink, ...withoutLink } = FULL_STATE;
    const samples: unknown[] = [
      FULL_STATE,
      withoutLink,
      { ...FULL_STATE, session: null, permission: null, remoteLink: null },
      { ...FULL_STATE, call: { phase: "idle", media: null, placement: null }, muted: false },
      { ...FULL_STATE, extra: true },
      { ...FULL_STATE, call: { phase: "ringing", media: null, placement: null } },
      { ...FULL_STATE, features: {} },
      {
        ...FULL_STATE,
        agent: { requests: [{ id: "r-1", delivery: "superseded" }], lastEnded: null },
      },
      // `unfinished` ends a request; a request in flight is never in it.
      { ...FULL_STATE, agent: { requests: [{ id: "r-1", delivery: "unfinished" }], lastEnded: null } },
      { ...FULL_STATE, agent: { requests: [], lastEnded: { id: "r-1", delivery: "unfinished" } } },
      ...["withdrawn", "handed-over", "lost"].map((status) => ({
        ...FULL_STATE,
        agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "r-1", status } },
      })),
      { ...FULL_STATE, agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "r-1" } } },
      { ...FULL_STATE, agent: { requests: [], lastEnded: null, movedFrom: null } },
      { ...FULL_STATE, session: { ...FULL_STATE.session, token: "fake-token" } },
      { ...FULL_STATE, call: { phase: "idle", media: null, placement: { id: "call-1", status: "lapsed" } } },
      { ...FULL_STATE, call: { phase: "idle", media: null, placement: { id: "call-1", status: "started" } } },
      { ...FULL_STATE, features: { remoteLinks: true, voice: { missing: ["OPENAI_API_KEY"] } } },
      { ...FULL_STATE, features: { remoteLinks: true, voice: { missing: ["sk-not-a-real-key"] } } },
    ];
    for (const sample of samples) {
      expect(matches(BRIDGE_STATE_SHAPE, sample), JSON.stringify(sample)).toBe(
        bridgeStateSchema.safeParse(sample).success,
      );
    }
  });

  it("names only canonical commands, each allowed shape of which the canonical schemas accept", () => {
    for (const name of BAND_COMMAND_NAMES) expect(COMMAND_NAMES).toContain(name);
    const built = [
      placeCallCommand("c-0", "s-1"),
      setMutedCommand("c-1", true),
      hangUpCommand("c-2"),
      focusPageCommand("c-3"),
      cancelLinkCommand("c-5", "mailbox-a"),
      phoneLinkCommand("c-6", "s-1"),
    ];
    expect(built.map((command) => command.name)).toEqual([...BAND_COMMAND_NAMES]);
    for (const command of [...built, placeCallCommand("c-4", "s-1", "call-3")]) {
      expect(commandEnvelopeSchema.safeParse(command).success).toBe(true);
      expect(commandArgsSchemas[command.name].safeParse(command.args).success).toBe(true);
    }
  });

  it("pins the invitation result to its canonical strict schema", () => {
    const canonical = commandResultSchemas["remoteLink.mintForSession"];
    expect(PHONE_LINK_RESULT_SHAPE).toEqual(shapeOf(canonical));
    const invitation = { id: "synthetic", link: "https://example.invalid/#synthetic", expiresAt: "2026-11-14T11:15:00.000Z" };
    for (const value of [invitation, { ...invitation, extra: true }, { id: "missing" }, null]) {
      expect(parsePhoneLinkResult(value) !== null).toBe(canonical.safeParse(value).success);
    }
  });

  it("never names session.bind: placing a call is how the band's session is bound", () => {
    expect(BAND_COMMAND_NAMES).not.toContain("session.bind");
  });

  it("reads call.place's answers exactly as the canonical result schema accepts them", () => {
    const samples: unknown[] = [
      { outcome: "placing", call: "call-1" },
      { outcome: "here" },
      { outcome: "busy", call: "call-1", starting: false, media: "laptop", session: { label: "agentvox" } },
      { outcome: "busy", call: "call-1", starting: false, media: "phone", session: { label: "agentvox" } },
      { outcome: "busy", call: "call-1", starting: true, media: null, session: { label: "agentvox" } },
      { outcome: "busy", call: "call-1", starting: false, session: { label: "agentvox" } },
      { outcome: "busy", call: "call-1", starting: false, media: "tablet", session: { label: "agentvox" } },
      { outcome: "placing" },
      { outcome: "busy", call: "call-1", session: { label: "agentvox" } },
      { outcome: "here", call: "call-1" },
      { outcome: "moved" },
      undefined,
    ];
    for (const sample of samples) {
      const canonical = commandResultSchemas["call.place"].safeParse(sample);
      expect(parsePlaceCallResult(sample), JSON.stringify(sample)).toEqual(canonical.success ? sample : null);
    }
  });

  it("posts as a valid control surface identity with the poll answer mode", () => {
    const body = postedCommand(
      { host: "claude-code", role: "control", id: "band-1" },
      hangUpCommand("c-1"),
    );
    expect(surfaceIdentitySchema.safeParse(body.surface).success).toBe(true);
    expect(body.answer).toBe("poll");
  });

  it("asks for an answer on the request by leaving the answer mode out", () => {
    const body = answeredCommand({ host: "claude-code", role: "control", id: "band-1" }, placeCallCommand("c-1", "s-1"));
    expect(surfaceIdentitySchema.safeParse(body.surface).success).toBe(true);
    expect(commandEnvelopeSchema.safeParse(body.command).success).toBe(true);
    expect("answer" in body).toBe(false);
  });

  it("reads a direct answer exactly as the canonical envelope schema accepts an ack or a rejection", () => {
    const samples: unknown[] = [
      { type: "ack", commandId: "c-1", rev: 3, result: { outcome: "here" } },
      { type: "ack", commandId: "c-1", rev: 3 },
      { type: "rejected", commandId: "c-1", reason: "unavailable", message: "Can't call." },
      { type: "rejected", commandId: "c-1", reason: "made-up", message: "x" },
      { type: "ack", commandId: "c-1" },
      { type: "event", commandId: "c-1" },
    ];
    for (const sample of samples) {
      const parsed = bridgeEnvelopeSchema.safeParse(sample);
      const canonical = parsed.success && (parsed.data.type === "ack" || parsed.data.type === "rejected");
      expect(parseAnswer(JSON.stringify(sample)), JSON.stringify(sample)).toEqual(canonical ? sample : null);
    }
    expect(parseAnswer("{not json")).toBeNull();
  });

  it("reads a snapshot carrying canonical state and answers", () => {
    const ack = { type: "ack", commandId: "c-1", rev: 4 };
    const rejected = {
      type: "rejected",
      commandId: "c-2",
      reason: "not-allowed-now",
      message: "no call",
    };
    expect(bridgeEnvelopeSchema.safeParse(ack).success).toBe(true);
    expect(bridgeEnvelopeSchema.safeParse(rejected).success).toBe(true);
    const snapshot = {
      run: "run-1",
      rev: 4,
      state: FULL_STATE,
      answers: [
        { seq: 1, envelope: ack },
        { seq: 2, envelope: rejected },
      ],
    };
    expect(parseSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  // Revisions must distinguish consecutive state changes, starting at zero.
  describe.each([
    { rev: 0, accepted: true },
    { rev: -1, accepted: false },
    { rev: 0.5, accepted: false },
    { rev: Number.MAX_SAFE_INTEGER + 1, accepted: false },
  ])("revision $rev", ({ rev, accepted }) => {
    const ack = { type: "ack", commandId: "c-1", rev };
    const snapshot = { run: "run-1", rev: 4, answers: [] };

    it("requires a non-negative safe integer in a direct acknowledgement", () => {
      expect(parseAnswer(JSON.stringify(ack))).toEqual(accepted ? ack : null);
    });

    it("requires a non-negative safe integer at the snapshot root", () => {
      const sample = { ...snapshot, rev };
      expect(parseSnapshot(JSON.stringify(sample))).toEqual(accepted ? sample : null);
    });

    it("requires a non-negative safe integer in an acknowledgement inside a snapshot", () => {
      const sample = { ...snapshot, answers: [{ seq: 1, envelope: ack }] };
      expect(parseSnapshot(JSON.stringify(sample))).toEqual(accepted ? sample : null);
    });
  });
});
