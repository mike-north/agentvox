/** A session sends its private inbox identity only through the user's private bridge socket. */
import { sessionReportSchema, sessionRetirementSchema, type SessionReport, type SessionRetirement } from "@agtvox/contracts";
import { parseBody, registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";

/** Receives one complete session report without echoing its contents. */
export function registerSessionReportRoute(router: Router, accept: (report: SessionReport) => Promise<void>, supported: () => Promise<boolean> = () => Promise.resolve(true)): void {
  registerLocalPost(router, "/api/session-report", async (res, ctx) => {
    if (!(await supported())) { sendJson(res, 501, { error: "Session ownership checking is unavailable here." }); return; }
    const parsed = await parseBody(sessionReportSchema, res, ctx);
    if (!parsed.ok) return;
    try {
      await accept(parsed.value);
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { error: "Can't verify this session's inbox. Check that the session is still running." });
    }
  }, { socketOnly: true });
}

/** Receives an ending conversation's identity only on the private socket. */
export function registerSessionRetirementRoute(router: Router, accept: (retirement: SessionRetirement) => Promise<void>): void {
  registerLocalPost(router, "/api/session-retirement", async (res, ctx) => {
    const parsed = await parseBody(sessionRetirementSchema, res, ctx);
    if (!parsed.ok) return;
    await accept(parsed.value);
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });
}
