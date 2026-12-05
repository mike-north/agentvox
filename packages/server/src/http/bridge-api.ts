/**
 * `POST /api/bridge/stop`: the one route by which a person asks the running bridge to exit, used
 * by `vox stop`. It is not a hook and not a tool call; it controls the bridge process itself, so
 * it has its own namespace, `/api/bridge/*`.
 *
 * This module is transport glue: it validates the request and writes the answer. Whether a stop
 * is allowed (a call that is not idle blocks it unless the caller agrees to hang up) and the
 * hang-up itself are the injected {@link BridgeApiDeps.stop}'s; the exit itself is
 * {@link BridgeApiDeps.exit}, which runs only after the answer has been written to the client, so
 * `vox stop` always hears what happened.
 *
 * Access: the router's loopback `Host` guard applies as to every request. Beyond the router's
 * cross-site guard, this route refuses any request that carries an `Origin` header at all, the
 * bridge's own page included: the page never stops the bridge, and the only callers are
 * non-browser clients (the `vox` CLI, curl), which send none.
 *
 * @see ../../../contracts/src/bridge-stop.ts
 */
import { stopBridgeRequestSchema, BRIDGE_STOP_PATH, type StopBridgeResponse } from "@agtvox/contracts";
import { BRIDGE_PROCESS_START_HEADER, readProcess } from "../util/process-liveness.js";
import { parseBody } from "./api.js";
import { sendJson, sendText, type Router } from "./router.js";

export interface BridgeApiDeps {
  /**
   * Decides a stop: refuses it while a call blocks it, or (ending the call first when `hangUp`
   * says so) agrees to it. Agreeing does not stop anything yet.
   */
  readonly stop: (options: { readonly hangUp: boolean }) => Promise<StopBridgeResponse>;
  /** Exits the bridge. Called at most once, after the agreeing answer has been written. */
  readonly exit: () => void;
}

/** Mounts `POST /api/bridge/stop` on `router`. Any other method on that path is not found. */
export function registerBridgeRoutes(router: Router, deps: BridgeApiDeps): void {
  let exiting = false;
  router.on("POST", BRIDGE_STOP_PATH, async (req, res, ctx) => {
    if (ctx.listener !== "socket") {
      sendText(res, 404, "not found");
      return;
    }
    if (req.headers.origin !== undefined) {
      sendJson(res, 403, { error: "a browser page cannot stop the bridge" });
      return;
    }
    const parsed = await parseBody(stopBridgeRequestSchema, res, ctx);
    if (!parsed.ok) return;
    // Registered before anything is awaited: a client that gives up while a hang-up is still
    // closing the call has already fired `close`, and the agreed exit must still happen.
    let closed = res.destroyed;
    let onClosed: (() => void) | null = null;
    res.once("close", () => {
      closed = true;
      onClosed?.();
    });
    const answer = await deps.stop({ hangUp: parsed.value.hangUp === true });
    if (!answer.ok) {
      sendJson(res, 409, answer);
      return;
    }
    // A second request that arrives while the first is exiting is answered, but exits nothing again.
    const first = !exiting;
    exiting = true;
    if (first) {
      if (closed) deps.exit();
      else {
        onClosed = () => {
          deps.exit();
        };
      }
    }
    const identity = answer.pid === undefined ? undefined : readProcess(answer.pid)?.identity;
    if (identity !== undefined) res.setHeader(BRIDGE_PROCESS_START_HEADER, identity);
    sendJson(res, 200, answer);
  });
}
