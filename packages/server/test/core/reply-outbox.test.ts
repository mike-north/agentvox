/** Reply ownership at permission and call boundaries. @see https://github.com/mike-north/agentvox/issues/249 */
import { describe, expect, it, vi } from "vitest";
import { ReplyOutbox, type OutboxReply } from "../../src/core/reply-outbox.js";

function setup() {
  let blocked = true;
  const send = vi.fn((_record: OutboxReply) => true);
  const dropped = vi.fn();
  const reoffer = vi.fn();
  const released = vi.fn();
  const outbox = new ReplyOutbox({
    now: () => 0,
    setTimer: () => () => undefined,
    blocked: () => blocked,
    send,
    reoffer,
    dropped,
    released,
    unheard: () => undefined,
    observed: () => undefined,
    superseded: () => undefined,
    cued: () => false,
  });
  return { outbox, send, dropped, reoffer, released, unblock: () => { blocked = false; outbox.unblock(); } };
}

describe("ReplyOutbox", () => {
  it("holds first offers in order and releases them once", () => {
    const { outbox, send, unblock } = setup();
    const settled = vi.fn();
    expect(outbox.submit("first", "r", () => "question", settled)).toBe("held-for-permission");
    expect(outbox.submit("second", "r", () => "question", settled)).toBe("held-for-permission");
    expect(send).not.toHaveBeenCalled();
    unblock();
    unblock();
    expect(send.mock.calls.map(([record]) => record.reply.text)).toEqual(["first", "second"]);
    expect(settled.mock.calls).toEqual([[{ kind: "sent" }], [{ kind: "sent" }]]);
  });

  it("keeps only the latest first offer on a drop and reports the other as lost", () => {
    const { outbox, reoffer } = setup();
    const older = vi.fn();
    const latest = vi.fn();
    outbox.submit("older", "r", () => "question", older);
    outbox.submit("latest", "r", () => "question", latest);
    const result = outbox.callEnded({ dropped: true }, () => undefined);
    expect(result.kept?.reply.text).toBe("latest");
    expect(result.lost.map(({ reply }) => reply.text)).toEqual(["older"]);
    result.settleHeld();
    expect(older).toHaveBeenCalledWith({ kind: "dropped", reason: "call-ended" });
    expect(latest).toHaveBeenCalledWith({ kind: "kept" });
    outbox.ready();
    expect(reoffer).not.toHaveBeenCalled();
  });

  it("drops the selected held reply if an earlier settlement registers a newer reply", () => {
    const { outbox, released } = setup();
    const earlier = vi.fn(() => { outbox.newerReply(); });
    const selected = vi.fn();
    outbox.submit("earlier", "r", () => "question", earlier);
    outbox.submit("selected", "r", () => "question", selected);

    const result = outbox.callEnded({ dropped: true }, () => undefined);
    expect(result.kept?.reply.text).toBe("selected");
    result.settleHeld();

    expect(earlier).toHaveBeenCalledExactlyOnceWith({ kind: "dropped", reason: "call-ended" });
    expect(released).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "selected" }), "newer-reply");
    expect(selected).toHaveBeenCalledExactlyOnceWith({ kind: "dropped", reason: "call-ended" });
  });

  it("releases a recovered reply when a newer say arrives before its permission clears", () => {
    const { outbox, reoffer, released, unblock } = setup();
    outbox.submit("older", "r", () => "question");
    outbox.callEnded({ dropped: true }, () => undefined).settleHeld();
    outbox.ready();
    outbox.newerReply();
    outbox.submit("newer", "other", () => "other question");
    unblock();
    expect(released).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "older" }), "newer-reply");
    expect(reoffer).not.toHaveBeenCalled();
  });
});
