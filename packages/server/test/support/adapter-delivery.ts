/** Delivery and wording for router fixtures that simulate a Claude Code session. */
import { claudeDeliveryPolicy, unboundDelivery } from "../../src/claude/delivery-policy.js";
import { claudePhrasebook } from "../../src/claude/phrasebook.js";
import type { AgentAdapter } from "../../src/bridge/agent-adapter.js";

export const unboundAgent = { unboundPhrases: claudePhrasebook, unboundDelivery };

export function adapterDelivery(withdraw: AgentAdapter["withdraw"] = () => false, claimRequired = false) {
  return {
    phrases: claudePhrasebook,
    context: null,
    stopFollowing: () => undefined,
    deliveryPolicy: claudeDeliveryPolicy({ claimRequired: () => claimRequired, withdraw, pending: () => [], retire: () => false }),
  };
}
