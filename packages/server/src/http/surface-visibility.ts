/**
 * Which fields of the bridge state a surface may see, by its role: the one rule every transport
 * applies before it sends a state, so the WebSocket and polling cannot disagree about what a
 * role may read.
 *
 * `remote-media` (the phone) never sees `remoteLink`: a link's fragment is its key, and the phone
 * is not where a person asks for a new link. Call-drop state is sent only to clients that opt
 * in: older clients validate strict state schemas and would reject an unfamiliar field.
 *
 * It decides role visibility and compatible state projection only; it does not read, store or send state.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import type { BridgeState, SurfaceRole } from "@agtvox/contracts";

/** The state a role may see; drop-aware clients opt in so strict older clients keep their shape. */
export function visibleState(state: BridgeState, role: SurfaceRole, dropSignal = false): BridgeState {
  if (!dropSignal && state.call.dropped !== undefined) {
    const { dropped: _dropped, ...call } = state.call;
    state = { ...state, call };
  }
  if (role !== "remote-media") return state;
  const { remoteLink: _remoteLink, ...rest } = state;
  return rest;
}
