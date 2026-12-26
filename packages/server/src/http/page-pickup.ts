/**
 * The laptop pickup boundary. Terminal clients can ring through the surface API. A media
 * offer requires a same-origin browser connection, and the companion sends it after Call.
 * Origin separates browser and terminal entry points. It is not process authentication; other
 * accounts are kept off the port by `peer-owner.ts`.
 */
import type { IncomingMessage } from "node:http";
import type { RejectedEnvelope } from "@agtvox/contracts";
import { isBridgeOrigin } from "./router.js";

/** The browser must supply the origin of the companion page served by this TCP listener. */
export function isPickupOrigin(req: IncomingMessage): boolean {
  const port = req.socket.localPort;
  return port !== undefined && req.headers.origin !== undefined && isBridgeOrigin(req.headers.origin, port);
}

/** This refusal precedes answer reservation or any provider request. */
export function pickupRequired(id: string): RejectedEnvelope {
  return { type: "rejected", commandId: id, reason: "not-allowed-now", message: "Press Start call on the companion page to start." };
}
