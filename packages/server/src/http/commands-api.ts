/**
 * `POST /api/surface/commands`: the surface contract's `command` envelope over one HTTP request,
 * for callers that cannot hold a connection open (the start script, a band's `$.http.fetch`).
 *
 * The body names the sending surface and carries the command: `{ surface, command }`. The
 * command goes to the dispatcher as a `connection` transport, since the answer goes back on this
 * very request, and the answer is the dispatcher's `ack` or `rejected` envelope with `200`: a
 * refused command is a normal answer, not an HTTP error. HTTP errors are only for a request that
 * is not a command at all (`400`) or comes from a cross-site page (`403`).
 *
 * The surface routes share the `/api/surface` prefix: the WebSocket upgrade at `/api/surface` and,
 * later, the polling read under it.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 */
import { commandEnvelopeSchema, surfaceIdentitySchema } from "@agtvox/contracts";
import { z } from "zod";
import type { CommandDispatcher } from "../bridge/commands.js";
import { registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";

/** Where a surface posts one command. */
export const SURFACE_COMMANDS_PATH = "/api/surface/commands";

/** A posted command: who sends it, and the `command` envelope itself. */
const postedCommandSchema = z.strictObject({ surface: surfaceIdentitySchema, command: commandEnvelopeSchema });

export interface CommandRoutesDeps {
  readonly dispatch: CommandDispatcher["dispatch"];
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
      sendJson(res, 400, { error: `expected { surface, command }: ${z.prettifyError(posted.error)}` });
      return;
    }
    const { surface, command } = posted.data;
    sendJson(res, 200, await deps.dispatch(surface, command, "connection"));
  });
}
