/**
 * `POST /api/surface/commands`: the surface contract's `command` envelope over one HTTP request,
 * for callers that cannot hold a connection open (the start script, a band's `$.http.fetch`).
 *
 * The body names the sending surface and carries the command: `{ surface, command, answer? }`.
 * By default (`answer: "response"`) the command goes to the dispatcher as a `connection`
 * transport, since the answer goes back on this very request, and the answer is the dispatcher's
 * `ack` or `rejected` envelope with `200`: a refused command is a normal answer, not an HTTP
 * error. A call setup depends on that response staying open to deliver its SDP answer.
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
import { commandEnvelopeSchema, surfaceIdentitySchema } from "@agtvox/contracts";
import { z } from "zod";
import { CommandResponse, type CommandDispatcher } from "../bridge/commands.js";
import { registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";
import type { SurfacePolling } from "./surface-polling.js";

/** Where a surface posts one command. */
export const SURFACE_COMMANDS_PATH = "/api/surface/commands";

/** A posted command: who sends it, the `command` envelope itself, and where its answer goes. */
const postedCommandSchema = z.strictObject({
  surface: surfaceIdentitySchema,
  command: commandEnvelopeSchema,
  answer: z.enum(["response", "poll"]).exactOptional(),
});

export interface CommandRoutesDeps {
  readonly dispatch: CommandDispatcher["dispatch"];
  /**
   * Queues a command's answer for a poll (`answer: "poll"`). When absent, the route does not
   * offer polling and refuses `answer: "poll"` with `400`.
   */
  readonly polling?: Pick<SurfacePolling, "dispatch">;
}

/** Mounts `POST /api/surface/commands` on `router`. */
export function registerCommandRoutes(router: Router, deps: CommandRoutesDeps): void {
  registerLocalPost(router, SURFACE_COMMANDS_PATH, async (res, ctx) => {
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
    const response = new CommandResponse();
    /** Whether this request's connection closed before its answer was written. */
    let requestClosed = res.destroyed;
    if (requestClosed) response.abort();
    else {
      res.once("finish", () => { response.finish(); });
      res.once("close", () => {
        requestClosed = true;
        response.abort();
      });
    }
    const result = await deps.dispatch(surface, command, "connection", response);
    // The bridge can also void the answer (its session closed first); the request still gets an
    // answer, and the page learns the call ended from state.
    if (requestClosed || res.destroyed) return;
    try {
      sendJson(res, 200, result);
    } catch (error) {
      // The router can finish a fallback response, which never carried this answer.
      response.abort();
      throw error;
    }
  });
}
