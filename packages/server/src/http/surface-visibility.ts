/**
 * Which fields of the bridge state a surface may see, by its role: the one rule every transport
 * applies before it sends a state, so the WebSocket and polling cannot disagree about what a
 * role may read.
 *
 * `remote-media` (the phone) never sees `remoteLink`: a link's fragment is its key, and the phone
 * is not where a person asks for a new link. Every other role sees the whole state.
 *
 * It decides visibility only; it does not read, store or send state.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import type { BridgeState, SurfaceRole } from "@agtvox/contracts";

/** The state as a surface with `role` may see it. */
export function visibleState(state: BridgeState, role: SurfaceRole): BridgeState {
  if (role !== "remote-media") return state;
  const { remoteLink: _remoteLink, ...rest } = state;
  return rest;
}
