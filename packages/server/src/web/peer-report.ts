/**
 * How the companion page tells the bridge about its WebRTC connection: one `call.reportPeer`
 * command per state change, sent for the bridge's event log and nothing else.
 *
 * Responsible for: sending each transition, and making sure a report that cannot be sent (no
 * bridge link, a refused or failed command, a link that throws) never reaches the call. Not
 * responsible for deciding what is worth logging; the bridge bounds that.
 */
import type { CommandArgs } from "@agtvox/contracts";
import type { BridgeLink } from "./transport-types.js";

/**
 * The callback for the voice client's `onPeerTransition`. `bridge` is the laptop page's link; the
 * phone page has none (its commands are limited to its desired state), so there it reports
 * nothing. A report is fire-and-forget: its failure is not an error of the call.
 */
export function peerTransitionReporter(
  bridge: Pick<BridgeLink, "send"> | null,
): (states: CommandArgs<"call.reportPeer">) => void {
  return (states) => {
    if (bridge === null) return;
    try {
      void Promise.resolve(bridge.send("call.reportPeer", states)).catch(() => null);
    } catch {
      // A link that throws instead of rejecting is no more a reason to disturb the call.
    }
  };
}
