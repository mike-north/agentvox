/**
 * `POST /api/surface/commands`: the surface contract's `command` envelope over one HTTP request,
 * for callers that cannot hold a connection open (the start script, a band's `$.http.fetch`).
 *
 * The body names the sending surface and carries the command: `{ surface, command, answer? }`.
 * By default (`answer: "response"`) the command goes to the dispatcher as a `connection`
 * transport, since the answer goes back on this very request, and the answer is the dispatcher's
 * `ack` or `rejected` envelope with `200`: a refused command is a normal answer, not an HTTP
 * error. A call start repost with `command.resume: true` can take over a matching pending SDP answer
 * or retrieve its outcome. A call start, including a repost, requires the companion origin.
 * An unknown resume is refused.
 * That is the mode `vox link` relies on to receive a secret result.
 *
 * A polling caller opts in with `answer: "poll"`: the command runs as a `stored` transport, its
 * answer is queued for the surface's next poll, and this request gets `202 { ok: true }`. A
 * secret-result command is then refused, never answered with its result. The default is never
 * changed to poll, so a caller that omits the field keeps the connection semantics.
 *
 * HTTP errors are only for a request that is not a command at all (`400`) or comes from a
 * cross-site page (`403`).
 *
 * The surface routes share the `/api/surface` prefix: the WebSocket upgrade at `/api/surface`,
 * the commands here and the polling read (`surface-polling.ts`).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 */
import { SURFACE_COMMANDS_PATH, commandEnvelopeSchema, surfaceIdentitySchema } from "@agtvox/contracts";
import { z } from "zod";
import { lostSetupAnswer, type CommandDispatcher } from "../bridge/commands.js";
import { errorMessage } from "../util/error-message.js";
import { PendingCallAnswers } from "./pending-call-answers.js";
import { isPickupOrigin, pickupRequired } from "./page-pickup.js";
import { registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";
import type { SurfacePolling } from "./surface-polling.js";

/** Where a surface posts one command. */
export { SURFACE_COMMANDS_PATH } from "@agtvox/contracts";

/** A posted command: who sends it, the `command` envelope itself, and where its answer goes. */
const postedCommandSchema = z.strictObject({
  surface: surfaceIdentitySchema,
  command: commandEnvelopeSchema,
  answer: z.enum(["response", "poll"]).exactOptional(),
});

export interface CommandRoutesDeps {
  readonly dispatch: CommandDispatcher["dispatch"];
  readonly callAnswers?: PendingCallAnswers;
  /**
   * Queues a command's answer for a poll (`answer: "poll"`). When absent, the route does not
   * offer polling and refuses `answer: "poll"` with `400`.
   */
  readonly polling?: Pick<SurfacePolling, "dispatch">;
}

/** Mounts `POST /api/surface/commands` on `router`. */
export function registerCommandRoutes(router: Router, deps: CommandRoutesDeps): void {
  const callAnswers = deps.callAnswers ?? new PendingCallAnswers(deps.dispatch);
  registerLocalPost(router, SURFACE_COMMANDS_PATH, async (res, ctx, req) => {
    let raw: unknown;
    try {
      raw = await ctx.json();
    } catch {
      sendJson(res, 400, { error: "request body is not valid JSON" });
      return;
    }
    const posted = postedCommandSchema.safeParse(raw);
    if (!posted.success) {
      sendJson(res, 400, { error: `expected { surface, command, answer? }: ${z.prettifyError(posted.error)}` });
      return;
    }
    const { surface, command, answer } = posted.data;
    // A direct Call authorizes automatic media and therefore stays on the terminal listener.
    if (command.name === "call.place" && ctx.listener !== "socket") {
      sendJson(res, 200, { type: "rejected", commandId: command.id, reason: "not-allowed", message: "Use Call in the session to place a call." });
      return;
    }
    if (command.name === "call.start" && answer !== "poll" && !isPickupOrigin(req)) {
      sendJson(res, 200, pickupRequired(command.id));
      return;
    }
    if (answer === "poll") {
      if (deps.polling === undefined) {
        sendJson(res, 400, { error: 'this bridge does not queue answers for polling; omit "answer"' });
        return;
      }
      await deps.polling.dispatch(surface, { id: command.id, name: command.name, args: command.args });
      sendJson(res, 202, { ok: true });
      return;
    }
    if (command.name !== "call.start") {
      sendJson(res, 200, await deps.dispatch(surface, command, "connection"));
      return;
    }
    if (res.destroyed) return;
    const closed = new AbortController();
    await new Promise<void>((resolve, reject) => {
      res.once("close", () => {
        closed.abort();
        resolve();
      });
      callAnswers.hold(surface, command, {
        closed: closed.signal,
        write: (result, complete) => {
          const finish = (): void => { complete(true); };
          res.once("finish", finish);
          try {
            sendJson(res, 200, result);
            resolve();
          } catch (error) {
            // The router's fallback does not carry the SDP answer.
            res.removeListener("finish", finish);
            complete(false);
            reject(error instanceof Error ? error : new Error(errorMessage(error)));
          }
        },
        discard: () => {
          try {
            if (!res.destroyed) {
              if (!res.headersSent) sendJson(res, 200, lostSetupAnswer(command.id));
              else if (!res.writableFinished) res.destroy();
            }
            resolve();
          } catch (error) {
            reject(error instanceof Error ? error : new Error(errorMessage(error)));
          }
        },
      }, command.resume);
    });
  });
}
