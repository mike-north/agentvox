/**
 * Which fields of the bridge state a surface may see, by its role: the one rule every transport
 * applies before it sends a state, so the WebSocket and polling cannot disagree about what a
 * role may read.
 *
 * `remote-media` (the phone) never sees `remoteLink`: a link's fragment is its key, and the phone
 * is not where a person asks for a new link. The state extensions (`call.dropped`, the call's
 * `tokenGeneration`, `standby` and `phoneHandover`) are sent only to clients that opt in to
 * each, since older clients validate strict state schemas and reject unfamiliar fields.
 *
 * It decides role visibility and compatible state projection only; it does not read, store or send state.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import type { BridgeState, SurfaceRole } from "@agtvox/contracts";

/** Which state extensions a client asked for; each is left out for a client that did not. */
export interface StateExtensions {
  /** The call's last unexpected end (`call.dropped`). */
  readonly callDrop?: boolean;
  /** The public number of the call's reply token (`call.tokenGeneration`). */
  readonly tokenGeneration?: boolean;
  /** Standby status shown by an audio page that understands the field. */
  readonly standby?: boolean;
  /** The laptop audio page understands the pending phone handover state. */
  readonly phoneHandover?: boolean;
}

/** The state a role may see, with only the extensions the client opted in to, so strict older clients keep their shape. */
export function visibleState(state: BridgeState, role: SurfaceRole, extensions: StateExtensions = {}): BridgeState {
  const { dropped, tokenGeneration, standby, phoneHandover, ...base } = state.call;
  const call = {
    ...base,
    // The deadline is used by the local companion page. Older terminal clients validate
    // placement strictly, so keep their existing waiting/lapsed projection.
    placement: role === "media" || base.placement === null
      ? base.placement
      : { id: base.placement.id, status: base.placement.status,
        ...(role === "control" && base.placement.sessionId !== undefined ? { sessionId: base.placement.sessionId } : {}) },
    ...(extensions.callDrop === true && dropped !== undefined ? { dropped } : {}),
    ...(extensions.tokenGeneration === true && tokenGeneration !== undefined ? { tokenGeneration } : {}),
    ...(extensions.standby === true && standby !== undefined ? { standby } : {}),
    ...(role === "media" && extensions.phoneHandover === true && phoneHandover !== undefined ? { phoneHandover } : {}),
  };
  state = { ...state, call };
  if (role === "control" || role === "launcher") return state;
  const { tcp: _tcp, ...mediaState } = state;
  if (role !== "remote-media") return mediaState;
  const { remoteLink: _remoteLink, ...rest } = mediaState;
  return rest;
}
