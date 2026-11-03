/**
 * Runs the shared surface transport conformance suite on the WebSocket transport.
 *
 * @see ./surface-transport-suite.ts
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 13)
 */
import { describeSurfaceTransport } from "./surface-transport-suite.js";
import { makeWebSocketHarness } from "./websocket-harness.js";

describeSurfaceTransport("WebSocket", makeWebSocketHarness);
