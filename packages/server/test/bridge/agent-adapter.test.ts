/**
 * Compile-time and runtime checks that the live agent port has the shape the bridge relies on:
 * `postMessage` and `withdraw` alongside `post`, and an event source whose subscription can be
 * undone. The port is types only, so the fixture below is the test: it fails to compile if a
 * method is renamed, removed or retyped.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Task 24")
 */
import { adapterDelivery } from "../support/adapter-delivery.js";
import type { AgentDescription, AgentEvent, DelegatedRequest, PermissionDecision } from "@agtvox/contracts";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { AgentAdapter, AgentEventSource } from "../../src/bridge/agent-adapter.js";

const DESCRIPTION: AgentDescription = {
  platform: "test-agent",
  session: { id: null, label: "test", cwd: null, reachable: false, activitySeen: false },
  capabilities: { interrupt: false, permissionsByVoice: false },
};

/** A minimal in-memory adapter: the smallest value the port's types admit. */
function fakeAdapter(): AgentAdapter & { readonly emit: (event: AgentEvent) => void; readonly posted: string[] } {
  const listeners = new Set<(event: AgentEvent) => void>();
  const held = new Set<string>();
  const posted: string[] = [];
  const events: AgentEventSource = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    ...adapterDelivery(),
    posted,
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    post: (request: DelegatedRequest) => {
      held.add(request.id);
      return Promise.resolve();
    },
    postMessage: (text: string) => {
      posted.push(text);
      return Promise.resolve();
    },
    withdraw: (requestId: string) => held.delete(requestId),
    interrupt: () => Promise.resolve(false),
    events,
    answerPermission: (_id: string, _decision: PermissionDecision) => false,
    describe: () => DESCRIPTION,
    close: () => {
      listeners.clear();
    },
  };
}

describe("the AgentAdapter port", () => {
  it("has the operations the bridge relies on, with these signatures", () => {
    expectTypeOf<AgentAdapter["post"]>().toEqualTypeOf<(request: DelegatedRequest, call?: symbol) => Promise<void>>();
    expectTypeOf<AgentAdapter["postMessage"]>().toEqualTypeOf<(text: string) => Promise<void>>();
    expectTypeOf<AgentAdapter["withdraw"]>().toEqualTypeOf<(requestId: string) => boolean>();
    expectTypeOf<AgentAdapter["interrupt"]>().toEqualTypeOf<() => Promise<boolean>>();
    expectTypeOf<AgentAdapter["answerPermission"]>().toEqualTypeOf<(id: string, decision: PermissionDecision) => boolean>();
    expectTypeOf<AgentAdapter["describe"]>().toEqualTypeOf<() => AgentDescription>();
    expectTypeOf<AgentAdapter["close"]>().toEqualTypeOf<() => void>();
  });

  it("delivers events to a subscriber until it unsubscribes", () => {
    const adapter = fakeAdapter();
    const heard: AgentEvent[] = [];
    const stop = adapter.events.subscribe((e) => heard.push(e));
    adapter.emit({ kind: "turn.finished", finalText: "one" });
    stop();
    adapter.emit({ kind: "turn.finished", finalText: "two" });
    expect(heard).toEqual([{ kind: "turn.finished", finalText: "one" }]);
  });

  it("withdraws only a request it still holds, and only once", async () => {
    const adapter = fakeAdapter();
    await adapter.post({ id: "r-1", exchange: [{ speaker: "user", text: "hi" }] });
    expect(adapter.withdraw("r-1")).toBe(true);
    expect(adapter.withdraw("r-1")).toBe(false);
    expect(adapter.withdraw("never-posted")).toBe(false);
  });
});
