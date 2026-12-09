/** The bridge reports its own signing state and safe mint failures through its real router. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { AgentVoxServer } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { privateHome } from "../support/private-home.js";
import { postSocketJson, requireSocket } from "./helpers.js";

it("bug: generic failed link error hides expired credentials, and signing recovers without restart", async () => {
  const fake = fakeStore();
  let expired = true;
  let expiry: Date | null = null;
  const error = Object.assign(new Error("sensitive upstream detail"), { name: "CredentialsProviderError" });
  const store = { ...fake.store, credentialExpiry: () => expired ? Promise.reject(error) : Promise.resolve(expiry),
    presign: (...args: Parameters<typeof fake.store.presign>) => expired ? Promise.reject(error) : fake.store.presign(...args) };
  const events: { kind: string; data?: unknown }[] = [];
  const home = privateHome();
  const publicDir = mkdtempSync(join(tmpdir(), "vox-link-diagnostics-"));
  writeFileSync(join(publicDir, "remote.html"), "<!doctype html><html><head></head><body></body></html>");
  const server = new AgentVoxServer({ config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake",
    mailbox: { bucket: "fake-bucket", region: "us-test-1" } }, home, publicDir, mailboxStore: store,
    emit: (event) => { events.push(event); } });
  try {
    const port = await server.listen();
    const socket = requireSocket(server.socketPath);
    const publicAnswer = await fetch(`http://127.0.0.1:${String(port)}/api/phone-link-readiness`);
    expect(publicAnswer.status).toBe(403);
    const send = (id: string) => postSocketJson(socket, "/api/surface/commands", { surface: { host: "cli", role: "launcher", id: "test" },
      command: { type: "command", id, name: "remoteLink.mint", args: {} } });
    const diagnostic = async () => (await socketFetch(port, home)("http://127.0.0.1/api/phone-link-readiness")).json();
    expect(await diagnostic()).toEqual({ credentials: "credentials", lastMintFailure: null });
    const failed = await send("first");
    expect(failed.body).toMatchObject({ type: "rejected", reason: "failed", message: "The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again." });
    expect(events.find((event) => event.kind === "surface.rejected")?.data).toMatchObject({ cause: "credentials" });
    expect(await diagnostic()).toEqual({ credentials: "credentials", lastMintFailure: "credentials" });
    expired = false;
    expect(await diagnostic()).toEqual({ credentials: null, lastMintFailure: "credentials" });
    expiry = new Date("2000-01-01T00:00:00Z");
    expect((await send("expired-date")).body).toMatchObject({ type: "rejected", message: "The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again." });
    expiry = null;
    expect((await send("second")).body).toMatchObject({ type: "ack" });
    expect(JSON.stringify(events)).not.toContain("sensitive upstream detail");
  } finally { await server.close(); }
});
