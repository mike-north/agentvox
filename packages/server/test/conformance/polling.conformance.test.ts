/**
 * Runs the shared surface transport conformance suite on the polling transport, with the cases
 * exactly as the WebSocket runs them.
 *
 * @see ./surface-transport-suite.ts
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 20)
 */
import { makePollingHarness } from "./polling-harness.js";
import { describeSurfaceTransport } from "./surface-transport-suite.js";

describeSurfaceTransport("polling", makePollingHarness);
