/** The context routes carry a claim and its receipt through the private listener. */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CONTEXT_CLAIM_PATH, CONTEXT_RECEIPT_PATH, CONTEXT_FALLBACK_PATH, registerContextRoutes } from "../../src/http/context-api.js";
import { Router } from "../../src/http/router.js";
import { listenPrivately, postSocketJson, type RunningSocket } from "./helpers.js";

let server: RunningSocket;
const claims: unknown[] = [];
const receipts: unknown[] = [];

beforeEach(async () => {
  claims.length = 0;
  receipts.length = 0;
  const router = new Router();
  registerContextRoutes(router, {
    claim: (claim) => {
      claims.push(claim);
      return claim.sessionId === "bound" && claim.compatible ? { id: "row-1", text: "synthetic context" } : null;
    },
    receipt: (receipt) => {
      if (receipt.sessionId !== "bound") return false;
      receipts.push(receipt);
      return true;
    },
    fallback: (report) => {
      if (report.sessionId !== "bound") return false;
      receipts.push(report);
      return true;
    },
  });
  server = await listenPrivately(router, await mkdtemp(join(tmpdir(), "vox-context-")), 47998);
});

afterEach(async () => server.close());

it("delivers a row only to a compatible bound claimant", async () => {
  expect(await postSocketJson(server.path, CONTEXT_CLAIM_PATH, { sessionId: "bound", compatible: true })).toEqual({ status: 200, body: { row: { id: "row-1", text: "synthetic context" } } });
  expect(await postSocketJson(server.path, CONTEXT_CLAIM_PATH, { sessionId: "other", compatible: true })).toEqual({ status: 200, body: { row: null } });
  expect(await postSocketJson(server.path, CONTEXT_CLAIM_PATH, { sessionId: "bound", compatible: false })).toEqual({ status: 200, body: { row: null } });
});

it("accepts a receipt from the bound session and rejects invalid or unbound reports", async () => {
  expect((await postSocketJson(server.path, CONTEXT_RECEIPT_PATH, { sessionId: "bound", id: "row-1", stored: true })).status).toBe(200);
  expect((await postSocketJson(server.path, CONTEXT_RECEIPT_PATH, { sessionId: "other", id: "row-1", stored: true })).status).toBe(409);
  expect((await postSocketJson(server.path, CONTEXT_RECEIPT_PATH, { sessionId: "bound", id: "row-1" })).status).toBe(400);
  expect(receipts).toEqual([{ sessionId: "bound", id: "row-1", stored: true }]);
});

it("reports a session's fallback through its own route", async () => {
  expect((await postSocketJson(server.path, CONTEXT_FALLBACK_PATH, { sessionId: "bound", requestId: "d-1", reason: "receipt" })).status).toBe(200);
  expect((await postSocketJson(server.path, CONTEXT_FALLBACK_PATH, { sessionId: "other", requestId: "d-1", reason: "receipt" })).status).toBe(409);
  expect(receipts).toEqual([{ sessionId: "bound", requestId: "d-1", reason: "receipt" }]);
});
