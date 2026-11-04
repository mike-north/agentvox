/**
 * The question that hangs up another session's call is answered by a press on the band only,
 * never by voice (one-call-action brief, Part 1 item 7): no trigger phrase, voice tool or spoken
 * request may send `call.place`, with or without `replacing`.
 *
 * Two guards hold that, and this suite pins both:
 *  - the allow list lets only the `control` role (the band) send `call.place`; the page (which
 *    carries the voice model's events), the phone and a launcher are refused (the router-level
 *    test is in `test/http/commands-api.test.ts`);
 *  - no code on the voice side names the command at all: the voice model's session and prompt,
 *    the trigger phrases and delegation (`src/core/`), the MCP tools Claude calls, and the `vox`
 *    command Claude runs. Only the bridge's own command handler does.
 *
 * @see ../../../contracts/src/surface-commands.ts (`call.place`)
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SURFACE_ROLES } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { SURFACE_ALLOW_LIST } from "../../src/bridge/allow-list.js";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const BIN = fileURLToPath(new URL("../../bin/vox", import.meta.url));

/** Every TypeScript file under `dir`, recursively. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** The voice side: what the voice model, its triggers and delegation, and Claude's tools run. */
const VOICE_SIDE = [
  ...sources(join(SRC, "openai")),
  ...sources(join(SRC, "core")),
  ...sources(join(SRC, "mcp")),
  ...sources(join(SRC, "claude")),
  BIN,
];

describe("only a press on the band can place a call or answer the hang-up question", () => {
  it("lets only the band's role send call.place", () => {
    for (const role of SURFACE_ROLES) {
      expect(SURFACE_ALLOW_LIST[role].includes("call.place"), role).toBe(role === "control");
    }
  });

  it("names call.place nowhere on the voice side", () => {
    expect(VOICE_SIDE.length).toBeGreaterThan(5);
    for (const file of VOICE_SIDE) {
      const text = readFileSync(file, "utf8");
      expect(text.includes("call.place"), file).toBe(false);
      expect(/\breplacing\b/.test(text) && text.includes("sessionId"), file).toBe(false);
    }
  });
});
