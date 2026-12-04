/** The installed plugin reads bridge poll answers and creates control commands. */
import { commandArgsSchemas, commandEnvelopeSchema, surfaceIdentitySchema } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import {
  answeredCommand, focusPageCommand, hangUpCommand, cancelLinkCommand, parseAnswer,
  parsePlaceCallResult, parseSnapshot, placeCallCommand, postedCommand, setMutedCommand, type BridgeState,
} from "./surface";
import { parsePhoneLinkResult, phoneLinkCommand } from "./phone-link-command";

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
} satisfies BridgeState;

describe("the band's surface transport", () => {
  it("names only canonical commands, each allowed shape of which the canonical schemas accept", () => {
    const built = [
      placeCallCommand("c-0", "s-1"),
      setMutedCommand("c-1", true),
      hangUpCommand("c-2"),
      focusPageCommand("c-3"),
      cancelLinkCommand("c-5", "mailbox-a"),
      phoneLinkCommand("c-6", "s-1"),
    ];
    expect(built.map((command) => command.name)).toEqual([
      "call.place", "call.setMuted", "call.hangUp", "page.focus", "remoteLink.cancel", "remoteLink.mintForSession",
    ]);
    for (const command of [...built, placeCallCommand("c-4", "s-1", "call-3")]) {
      expect(commandEnvelopeSchema.safeParse(command).success).toBe(true);
      expect(commandArgsSchemas[command.name].safeParse(command.args).success).toBe(true);
    }
  });

  it("requires a complete call-placement and phone invitation result", () => {
    expect(parsePlaceCallResult({ outcome: "here" })).toEqual({ outcome: "here" });
    expect(parsePlaceCallResult({ outcome: "placing", call: "" })).toBeNull();
    const invitation = { id: "synthetic", link: "https://example.invalid/#synthetic", expiresAt: "2026-11-14T11:15:00.000Z" };
    expect(parsePhoneLinkResult(invitation)).toEqual(invitation);
    expect(parsePhoneLinkResult({ ...invitation, extra: true })).toBeNull();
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

  it("rejects a direct answer without a command ID or with an unknown rejection reason", () => {
    expect(parseAnswer(JSON.stringify({ type: "ack", rev: 3 }))).toBeNull();
    expect(parseAnswer(JSON.stringify({ type: "rejected", commandId: "c-1", reason: "made-up", message: "x" }))).toBeNull();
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
