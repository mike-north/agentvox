/** A bridge started for another checkout uses that checkout's voice-session implementation. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { loadLiveSessionForCheckout } from "../../e2e/harness/bridge.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

it("loads both live-session functions from the selected checkout", async () => {
  const checkout = scratchDir("checkout-live-session-");
  const dir = join(checkout, "packages/server/src/openai");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "live-session.ts"), `
export function createOpenAiClient(key: string, project: string) { return { marker: "fixture-client", key, project }; }
export function connectSideband(client: { marker: string }, id: string) { return { marker: "fixture-sideband", client, id }; }
`);
  const live = await loadLiveSessionForCheckout(checkout);
  const client = live.createOpenAiClient("fixture-key", "fixture-project");
  expect(client).toMatchObject({ marker: "fixture-client" });
  expect(live.connectSideband(client, "fixture-session")).toMatchObject({ marker: "fixture-sideband", id: "fixture-session" });
});
