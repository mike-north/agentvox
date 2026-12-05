/** Local routes through which a bound plugin claims and acknowledges conversation context. */
import { CONTEXT_CLAIM_PATH, CONTEXT_RECEIPT_PATH, CONTEXT_FALLBACK_PATH, contextClaimSchema, contextFallbackSchema, contextReceiptSchema, type ContextClaim, type ContextFallback, type ContextReceipt, type ContextRow } from "@agtvox/contracts";
import { parseBody, registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";

/** The bound session asks for a context row. */
export { CONTEXT_CLAIM_PATH } from "@agtvox/contracts";
/** The session reports whether it stored its claimed row unchanged. */
export { CONTEXT_RECEIPT_PATH } from "@agtvox/contracts";
/** A session reports that it used a full request because context was unavailable. */
export { CONTEXT_FALLBACK_PATH } from "@agtvox/contracts";

/** The binding's context queue, independent of the HTTP transport. */
export interface ContextRouteDeps {
  readonly claim: (claim: ContextClaim) => ContextRow | null;
  readonly receipt: (receipt: ContextReceipt) => boolean;
  readonly fallback: (fallback: ContextFallback) => boolean;
}

/** Registers the claim and receipt endpoints under their own concern. */
export function registerContextRoutes(router: Router, deps: ContextRouteDeps): void {
  registerLocalPost(router, CONTEXT_CLAIM_PATH, async (res, ctx) => {
    const parsed = await parseBody(contextClaimSchema, res, ctx);
    if (!parsed.ok) return;
    sendJson(res, 200, { row: deps.claim(parsed.value) });
  }, { socketOnly: true });
  registerLocalPost(router, CONTEXT_RECEIPT_PATH, async (res, ctx) => {
    const parsed = await parseBody(contextReceiptSchema, res, ctx);
    if (!parsed.ok) return;
    if (!deps.receipt(parsed.value)) {
      sendJson(res, 409, { error: "the context receipt is not pending for this session" });
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });
  registerLocalPost(router, CONTEXT_FALLBACK_PATH, async (res, ctx) => {
    const parsed = await parseBody(contextFallbackSchema, res, ctx);
    if (!parsed.ok) return;
    if (!deps.fallback(parsed.value)) {
      sendJson(res, 409, { error: "the session is not bound" });
      return;
    }
    sendJson(res, 200, { ok: true });
  });
}
