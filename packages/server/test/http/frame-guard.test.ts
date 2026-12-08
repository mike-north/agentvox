/**
 * The companion page serves as a top-level document and forbids framing so another page cannot
 * disguise its phone-link control and replace a pending invitation.
 *
 * @see https://www.w3.org/TR/CSP3/#directive-frame-ancestors
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Router } from "../../src/http/router.js";
import { listen, type RunningServer } from "./helpers.js";

/** The real static routes, served on an ephemeral loopback port. */
let server: RunningServer;

beforeAll(async () => {
  const publicDir = fileURLToPath(new URL("../../public/", import.meta.url));
  server = await listen(new Router().serveStatic(publicDir));
});

afterAll(async () => {
  await server.close();
});

it.each(["/", "/index.html"])("serves %s with a policy that blocks clickjacking of the phone-link control", async (path) => {
  const response = await fetch(`${server.baseUrl}${path}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
});

it("serves the companion stylesheet without a framing policy", async () => {
  const response = await fetch(`${server.baseUrl}/style.css`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Security-Policy")).toBeNull();
});
