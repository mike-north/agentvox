/**
 * The run's throwaway bridge home: made short and owner-only under `/tmp`, handed to the bridge
 * of a checkout that requires a home (its private socket lives under it) and ignored by one that
 * takes none, removed only when it is one, and checked for afterwards.
 *
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/un.h (sun_path, 104 bytes on macOS)
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startBridge } from "../../e2e/harness/bridge.js";
import { BRIDGE_HOME_PREFIX, bridgeHomeTraces, bridgeSocketPathIn, isBridgeHome, makeBridgeHome, removeBridgeHome, SOCKET_PATH_LIMIT } from "../../e2e/harness/bridge-home.js";
import { freePort } from "../../e2e/harness/system.js";
import { VoiceStandIn } from "../../e2e/harness/voice-stand-in.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const CHECKOUT = resolve(import.meta.dirname, "../../../..");

/** Homes made under the real `/tmp` by a test, removed after it. */
const made: string[] = [];
afterEach(() => {
  for (const home of made.splice(0)) rmSync(home, { recursive: true, force: true });
});

const ts = String.raw;

/**
 * A checkout whose bridge, like one with a private socket, refuses to be built without a `home`
 * and records the one it was given. Only the modules the launcher loads are there.
 */
function checkoutRequiringHome(): string {
  const root = scratchDir("agentvox-e2e-checkout-");
  const src = join(root, "packages/server/src");
  mkdirSync(join(src, "observability"), { recursive: true });
  mkdirSync(join(src, "claude"), { recursive: true });
  writeFileSync(
    join(src, "server.ts"),
    ts`
export class AgentVoxServer {
  readonly home: string;
  readonly #port: number;
  constructor(opts: { home?: unknown; config: { port: number } }) {
    if (typeof opts.home !== "string") throw new TypeError("the private socket needs a home");
    this.home = opts.home;
    this.#port = opts.config.port;
  }
  listen(): Promise<number> { return Promise.resolve(this.#port); }
  close(): Promise<void> { return Promise.resolve(); }
}
`,
  );
  writeFileSync(join(src, "config.ts"), "export const DEFAULT_CONFIG = {};\n");
  writeFileSync(
    join(src, "observability/event-log.ts"),
    ts`
export const newRunId = (): string => "run";
export class EventLog { emit = (): void => undefined; close(): Promise<void> { return Promise.resolve(); } }
`,
  );
  writeFileSync(join(src, "claude/sessions.ts"), "export const resolveSession = (): Promise<never> => Promise.reject(new Error('unused'));\n");
  writeFileSync(
    join(src, "env-file.ts"),
    ts`
export const readUserEnvFile = (): never => { throw new Error("Tier A reads no settings"); };
export const resolveSettings = readUserEnvFile;
export const rereadVoiceSettings = readUserEnvFile;
export const voiceSettingsFrom = readUserEnvFile;
`,
  );
  return root;
}

describe("the run's bridge home", () => {
  it("is a fresh, owner-only directory under /tmp with an owner-only .agentvox, short enough for the longest port's socket", () => {
    const home = makeBridgeHome();
    made.push(home);
    expect(home.startsWith("/private/tmp/") || home.startsWith("/tmp/")).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readdirSync(home)).toEqual([".agentvox"]);
    expect(statSync(join(home, ".agentvox")).mode & 0o777).toBe(0o700);
    expect(Buffer.byteLength(bridgeSocketPathIn(home, 65_535)) + 1).toBeLessThanOrEqual(SOCKET_PATH_LIMIT);
    expect(isBridgeHome(home)).toBe(true);
  });

  // Why it is not in the run directory: the bridge refuses a socket path over the limit.
  it("is refused, and nothing left, where the socket's path would not fit", () => {
    const deep = scratchDir("agentvox-e2e-deep-");
    const parent = join(deep, "x".repeat(60));
    mkdirSync(parent);
    expect(() => makeBridgeHome(parent)).toThrow(/too long for a socket path/);
    expect(readdirSync(parent)).toEqual([]);
  });

  it("goes to a bridge that requires a home, and never the user's", async () => {
    const home = makeBridgeHome();
    made.push(home);
    const port = await freePort();
    const bridge = await startBridge({ checkout: checkoutRequiringHome(), port, eventsDir: scratchDir("agentvox-e2e-events-"), home, liveSessionDeps: new VoiceStandIn().deps });
    expect((bridge.server as unknown as { home: string }).home).toBe(home);
    expect(home).not.toBe(homedir());
    await bridge.close();
  });

  it("is ignored by a bridge that takes no home, which still starts", async () => {
    const home = makeBridgeHome();
    made.push(home);
    const port = await freePort();
    const bridge = await startBridge({ checkout: CHECKOUT, port, eventsDir: scratchDir("agentvox-e2e-events-"), home, liveSessionDeps: new VoiceStandIn().deps });
    expect(bridge.port).toBe(port);
    // On a checkout with the private socket the bridge reports a path inside its home; one
    // without reports none.
    if (bridge.socketPath !== null) expect(bridge.socketPath.startsWith(`${home}/`)).toBe(true);
    await bridge.close();
    // A bridge with a private socket would have made its state directory here; either way, the
    // user's own ~/.agentvox gained no socket for the run's port.
    expect(existsSync(bridgeSocketPathIn(homedir(), port))).toBe(false);
  });
});

describe("removing a bridge home", () => {
  it("removes a run's home and everything in it", () => {
    const parent = scratchDir("agentvox-e2e-homes-");
    const home = mkdtempSync(join(parent, BRIDGE_HOME_PREFIX));
    mkdirSync(join(home, ".agentvox", "run"), { recursive: true });
    expect(removeBridgeHome(home, parent)).toBe(true);
    expect(existsSync(home)).toBe(false);
  });

  it("leaves alone a directory without the prefix, one deeper down, and a symlink", () => {
    const parent = scratchDir("agentvox-e2e-homes-");
    const other = join(parent, "someone-elses");
    mkdirSync(other);
    const nested = join(parent, "sub", `${BRIDGE_HOME_PREFIX}x`);
    mkdirSync(nested, { recursive: true });
    const link = join(parent, `${BRIDGE_HOME_PREFIX}link`);
    symlinkSync(other, link);
    expect(removeBridgeHome(other, parent)).toBe(false);
    expect(removeBridgeHome(nested, parent)).toBe(false);
    expect(removeBridgeHome(link, parent)).toBe(false);
    expect([existsSync(other), existsSync(nested), existsSync(link)]).toEqual([true, true, true]);
  });
});

describe("what the run's bridge left behind", () => {
  it("is nothing once its home is removed and the user's home holds no socket for its port", () => {
    const user = scratchDir("agentvox-e2e-user-");
    expect(bridgeHomeTraces({ bridgeHome: join(user, "gone"), userHome: user, port: 47_001 })).toEqual([]);
  });

  it("names a socket the bridge listened on outside its home", () => {
    const user = scratchDir("agentvox-e2e-user-");
    const home = join(user, "home");
    expect(bridgeHomeTraces({ bridgeHome: home, userHome: user, port: null, socketPath: join(home, ".agentvox", "run", "47001.sock") })).toEqual([]);
    expect(bridgeHomeTraces({ bridgeHome: home, userHome: user, port: null, socketPath: `${home}-other/.agentvox/run/47001.sock` })).toEqual([`the bridge listened outside its home: ${home}-other/.agentvox/run/47001.sock`]);
  });

  it("names its home if it is still there, and a socket for its port in the user's own ~/.agentvox", () => {
    const user = scratchDir("agentvox-e2e-user-");
    const home = scratchDir(BRIDGE_HOME_PREFIX);
    mkdirSync(join(user, ".agentvox", "run"), { recursive: true });
    writeFileSync(join(user, ".agentvox", "run", "47001.sock"), "");
    expect(bridgeHomeTraces({ bridgeHome: home, userHome: user, port: 47_001 })).toEqual([
      `left behind: the run's bridge home ${home}`,
      `in the user's own ~/.agentvox: ${join(user, ".agentvox", "run", "47001.sock")}`,
    ]);
  });
});
