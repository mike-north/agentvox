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
  REJECT_REASONS as CANONICAL_REJECT_REASONS,
  SURFACE_ROLES as CANONICAL_SURFACE_ROLES,
  bridgeEnvelopeSchema,
  bridgeStateSchema,
  commandArgsSchemas,
  commandEnvelopeSchema,
  surfaceIdentitySchema,
  type BridgeState as CanonicalBridgeState,
} from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  ACK_SHAPE,
  BAND_COMMAND_NAMES,
  BRIDGE_STATE_SHAPE,
  DELIVERY_STATES,
  REJECTED_SHAPE,
  REJECT_REASONS,
  SURFACE_ROLES,
  bindSessionCommand,
  focusPageCommand,
  hangUpCommand,
  matches,
  parseSnapshot,
  postedCommand,
  setMutedCommand,
  type BridgeState,
  type Shape,
} from "./surface";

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
  call: { phase: "live", media: "phone" },
  muted: true,
  session: {
    agent: "claude-code",
    label: "agentvox",
    cwd: "/repo",
    id: "s-1",
    reachable: true,
    activitySeen: true,
  },
  agent: {
    requests: [{ id: "r-1", delivery: "taken-up" }],
    lastEnded: { id: "r-0", delivery: "answered" },
  },
  permission: { id: "p-1", toolName: "Bash", description: "run the tests" },
  remoteLink: { id: "l-1", expiresAt: "2026-11-03T12:00:00.000Z" },
  features: { remoteLinks: true },
} satisfies CanonicalBridgeState & BridgeState;

describe("the band's surface mirror", () => {
  it("names the canonical surface roles", () => {
    expect(SURFACE_ROLES).toEqual(CANONICAL_SURFACE_ROLES);
  });

  it("names the canonical reject reasons and delivery states", () => {
    expect(REJECT_REASONS).toEqual(CANONICAL_REJECT_REASONS);
    expect(DELIVERY_STATES).toEqual(CANONICAL_DELIVERY_STATES);
  });

  it("describes every bridge state field and enum value the canonical schema has", () => {
    expect(BRIDGE_STATE_SHAPE).toEqual(shapeOf(bridgeStateSchema));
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
      { ...FULL_STATE, call: { phase: "idle", media: null }, muted: false },
      { ...FULL_STATE, extra: true },
      { ...FULL_STATE, call: { phase: "ringing", media: null } },
      { ...FULL_STATE, features: {} },
      {
        ...FULL_STATE,
        agent: { requests: [{ id: "r-1", delivery: "superseded" }], lastEnded: null },
      },
      { ...FULL_STATE, session: { ...FULL_STATE.session, token: "fake-token" } },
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
      setMutedCommand("c-1", true),
      hangUpCommand("c-2"),
      focusPageCommand("c-3"),
      bindSessionCommand("c-4", "s-1"),
    ];
    expect(built.map((command) => command.name)).toEqual([...BAND_COMMAND_NAMES]);
    for (const command of built) {
      expect(commandEnvelopeSchema.safeParse(command).success).toBe(true);
      expect(commandArgsSchemas[command.name].safeParse(command.args).success).toBe(true);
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
});
