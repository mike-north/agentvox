/**
 * Page-side transport selection: a page opened from a remote link (fragment `#m=…`) talks only to
 * the mailbox, every other load talks same-origin to the local bridge. The HTTP commands route
 * comes from the shared contracts and the mirrored WebSocket path agrees with the bridge.
 * The local page's offer names the call's user from its `?user=` (see `core/user-name.ts`).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import { describe, expect, it, vi } from "vitest";
import type { CommandName } from "@agtvox/contracts";
import { registerCommandRoutes, type CommandRoutesDeps } from "../../src/http/commands-api.js";
import { Router } from "../../src/http/router.js";
import { listen } from "../http/helpers.js";
import * as surfaceSocket from "../../src/http/surface-socket.js";
import { encodeLink } from "../../src/mailbox/link.js";
import {
  SURFACE_SOCKET_PATH,
  localTransport,
  pageSurface,
  postPageHangUp,
  resolveTransport,
  surfaceSocketUrl,
  type BridgeLink,
  type LocalBridgeLink,
} from "../../src/web/transport.js";

const VALID_HASH = `#${
  encodeLink("https://bucket.example/calls/abc/index.html", {
    v: 4,
    id: "mailbox-1",
    key: new Uint8Array(32).fill(7),
  }).split("#")[1] ?? ""
}`;

/** A page without any sealed `<meta>` tags: every page the local bridge serves. */
const NO_SEALS = { routes: null, caller: null } as const;

describe("mirrored route constants", () => {
  it("posts the page-exit hang-up to POST /api/surface/commands through the router", async () => {
    const router = new Router();
    const dispatch = vi.fn<CommandRoutesDeps["dispatch"]>((_surface, command) =>
      Promise.resolve({ type: "ack", commandId: command.id, rev: 1 }),
    );
    registerCommandRoutes(router, { dispatch });
    const server = await listen(router);
    const request = vi.fn((path: string, init: RequestInit) => fetch(new URL(path, server.baseUrl), init));
    try {
      const response = await postPageHangUp("tab-1", request);
      expect(request).toHaveBeenCalledWith("/api/surface/commands", expect.objectContaining({ method: "POST", keepalive: true }));
      expect(response.status).toBe(200);
      const commandId = dispatch.mock.calls[0]?.[1].id;
      expect(commandId).toMatch(/^[0-9a-f-]{36}$/);
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        { host: "page", role: "media", id: "tab-1" },
        { type: "command", id: commandId, name: "call.hangUp", args: {} },
        "connection",
      );
    } finally {
      await server.close();
    }
  });

  it("matches the bridge's surface socket route", () => {
    expect(SURFACE_SOCKET_PATH).toBe(surfaceSocket.SURFACE_SOCKET_PATH);
  });
});

/** A bridge connection that records each command and answers it with `answer`. */
function fakeBridge(answer: (name: CommandName, args: unknown) => Promise<unknown>): {
  bridge: LocalBridgeLink;
  sent: { name: CommandName; args: unknown }[];
} {
  const sent: { name: CommandName; args: unknown }[] = [];
  const send = (name: CommandName, args: unknown): Promise<unknown> => {
    sent.push({ name, args });
    return answer(name, args);
  };
  // The fake answers every command name alike, which the generic signature cannot express.
  const bridge = { canSend: true, start: () => undefined, stop: () => undefined, send: send as BridgeLink["send"] };
  return { bridge, sent };
}

describe("localTransport", () => {
  it("talks to the bridge over its connection, with no event stream, fetch or call connection of its own", () => {
    const { bridge } = fakeBridge(() => Promise.resolve({ ok: true, rev: 0, result: undefined }));
    const t = localTransport("tab-1", null, bridge);
    expect(t.mode).toBe("local");
    expect(t.clientId).toBe("tab-1");
    expect(t.bridge).toBe(bridge);
    expect(t.callBridge).toBeNull();
    expect(Object.hasOwn(t, "fetch")).toBe(false);
    expect(Object.hasOwn(t, "eventsUrl")).toBe(false);
  });

  it("exchanges the SDP by sending call.start and resolves with the answer from its ack", async () => {
    const { bridge, sent } = fakeBridge(() => Promise.resolve({ ok: true, rev: 1, result: { sdpAnswer: "v=0 a" } }));
    const answer = await localTransport("tab-1", null, bridge).exchange("v=0\r\n", "tab-1", new AbortController().signal);
    expect(answer).toEqual({ sdp: "v=0 a" });
    expect(sent).toEqual([{ name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0\r\n" } }]);
  });

  it("names the call's user in call.start when the page has one", async () => {
    const { bridge, sent } = fakeBridge(() => Promise.resolve({ ok: true, rev: 1, result: { sdpAnswer: "v=0 a" } }));
    const t = localTransport("tab-1", "Ada", bridge);
    expect(t.userName).toBe("Ada");
    await t.exchange("v=0 offer", "tab-1", new AbortController().signal);
    expect(sent).toEqual([{ name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer", user: "Ada" } }]);
  });

  it("rejects with the bridge's message when call.start is refused", async () => {
    const { bridge } = fakeBridge(() => Promise.resolve({ ok: false, reason: "unavailable", message: "voice is off" }));
    await expect(localTransport("tab-1", null, bridge).exchange("v=0", "tab-1", new AbortController().signal)).rejects.toThrow(
      "voice is off",
    );
  });

  it("retires a superseded exchange without hanging up the replacement on local cleanup", async () => {
    const { bridge, sent } = fakeBridge(() => Promise.resolve({
      ok: false, reason: "superseded", message: "Another connection took over this call setup.",
    }));
    const controller = new AbortController();
    const exchange = localTransport("tab-1", null, bridge).exchange("v=0", "tab-1", controller.signal);
    await expect(exchange).rejects.toThrow("Another connection took over this call setup.");
    controller.abort();
    expect(sent.map((command) => command.name)).toEqual(["call.start"]);
  });

  it("abandons an aborted exchange: rejects with the abort, ignores the late answer, and hangs up the set-up", async () => {
    let answer: (outcome: unknown) => void = () => undefined;
    const { bridge, sent } = fakeBridge((name) =>
      name === "call.start"
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve({ ok: true, rev: 2, result: undefined }),
    );
    const controller = new AbortController();
    const exchange = localTransport("tab-1", null, bridge).exchange("v=0", "tab-1", controller.signal);
    controller.abort(new Error("ended"));
    await expect(exchange).rejects.toThrow("ended");
    answer({ ok: true, rev: 1, result: { sdpAnswer: "v=0 late" } });
    expect(sent.map((c) => c.name)).toEqual(["call.start", "call.hangUp"]);
  });

  it("does not send call.start at all when already aborted", async () => {
    const { bridge, sent } = fakeBridge(() => Promise.resolve({ ok: true, rev: 1, result: { sdpAnswer: "v=0 a" } }));
    const controller = new AbortController();
    controller.abort(new Error("ended"));
    await expect(localTransport("tab-1", null, bridge).exchange("v=0", "tab-1", controller.signal)).rejects.toThrow("ended");
    expect(sent).toEqual([]);
  });
});

describe("the page's surface", () => {
  it("is the media role on the page host, identified by the page's client id", () => {
    expect(pageSurface("tab-1")).toEqual({ host: "page", role: "media", id: "tab-1" });
  });

  it("reaches the bridge's socket on the page's own host, ws for http and wss for https", () => {
    expect(surfaceSocketUrl({ protocol: "http:", host: "127.0.0.1:7331" })).toBe("ws://127.0.0.1:7331/api/surface");
    expect(surfaceSocketUrl({ protocol: "https:", host: "example.test" })).toBe("wss://example.test/api/surface");
  });
});

/** A bridge factory for loads that must never reach for a bridge, or whose bridge is not under test. */
function connectNothing(): LocalBridgeLink {
  return fakeBridge(() => Promise.resolve({ ok: true, rev: 0, result: undefined })).bridge;
}

describe("resolveTransport", () => {
  it("connects the local page to the bridge as itself, and a remote link's page not at all", () => {
    const surfaces: unknown[] = [];
    const connect = (surface: unknown): LocalBridgeLink => {
      surfaces.push(surface);
      return connectNothing();
    };
    const local = resolveTransport("", NO_SEALS, null, connect);
    expect(surfaces).toEqual([{ host: "page", role: "media", id: local.clientId }]);
    expect(local.bridge).not.toBeNull();
    resolveTransport(VALID_HASH, { routes: "sealed-routes", caller: null }, null, connect);
    expect(surfaces).toHaveLength(1);
  });

  it("is local without a remote-link fragment", () => {
    expect(resolveTransport("", NO_SEALS, null, connectNothing).mode).toBe("local");
    expect(resolveTransport("#other", NO_SEALS, null, connectNothing).mode).toBe("local");
  });

  it("gives the local page the user its URL names", () => {
    expect(resolveTransport("", NO_SEALS, "Ada", connectNothing).userName).toBe("Ada");
    expect(resolveTransport("", NO_SEALS, null, connectNothing).userName).toBeNull();
  });

  it("ignores the URL's user on a remote link's page, whose name travels sealed in its offer", () => {
    expect(resolveTransport(VALID_HASH, { routes: "sealed-routes", caller: null }, "Ada", connectNothing).userName).toBeNull();
  });

  it("is mailbox for a valid remote-link fragment, with no bridge connection", () => {
    const t = resolveTransport(VALID_HASH, { routes: "sealed-routes", caller: null }, null, connectNothing);
    expect(t.mode).toBe("mailbox");
    expect(t.bridge).toBeNull();
    expect(t.clientId.length).toBeGreaterThan(0);
  });

  it("falls back to local for a malformed remote-link fragment", () => {
    expect(resolveTransport("#m=not-a-link", { routes: "sealed-routes", caller: null }, null, connectNothing).mode).toBe("local");
  });
});
