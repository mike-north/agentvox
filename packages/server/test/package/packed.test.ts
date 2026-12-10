/**
 * UAT of the published artifact: `agentvox` exactly as `pnpm pack` builds its tarball, installed
 * with nothing but the dependencies that tarball declares.
 *
 * The workspace's internal packages (today `@agtvox/contracts`) are bundled into `agentvox`, so a
 * user's install must work without them. The suite is parameterised by packaging mode: the day the
 * surface-facing packages are published on their own, a `"published"` mode is one more call, with
 * its own expectation about `dependencies`.
 *
 * Needs `pnpm build` first: it packs the built `dist/`.
 *
 * @see https://pnpm.io/cli/pack
 * @see https://docs.npmjs.com/cli/v11/configuring-npm/package-json#dependencies
 * @see https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle#initialization
 */
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { beforeAll, describe, expect, it } from "vitest";
import { own } from "../support/owned-children.js";
import { privateHome } from "../support/private-home.js";

/** A bridge run id, as the correlation contract defines it: `r_` and six hex characters. */
const RUN_ID = expect.stringMatching(/^r_[0-9a-f]{6}$/) as unknown;

import { guardedPath } from "../support/no-real-claude.js";

const run = promisify(execFile);
const SERVER_ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The real node binary first on PATH: a version-manager shim may not survive a stripped env. */
const NODE_PATH = guardedPath(`${dirname(process.execPath)}:/usr/bin:/bin`);
/** A port no bridge listens on: these runs print a version or list tools and make no request, but the client reads `VOX_PORT` and must not fall back to the default. */
const UNUSED_PORT = "1";
/** Generous: packing and extracting the tarball runs real subprocesses. */
const PACK_TIMEOUT_MS = 60_000;

/** How the workspace's internal packages reach users. */
type PackagingMode = "bundled";

interface PackedManifest {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
}

/** What each packaging mode promises about the packed `dependencies`. */
const DEPENDENCY_EXPECTATIONS: Readonly<Record<PackagingMode, (deps: readonly string[]) => void>> = {
  bundled: (deps) => {
    expect(deps.filter((name) => name.startsWith("@agtvox/"))).toEqual([]);
  },
};

/** pnpm as the running `pnpm test` invoked it, else whatever `pnpm` is on PATH. */
function pnpmCommand(): { file: string; prefix: string[] } {
  const execPath = process.env["npm_execpath"];
  if (execPath === undefined || execPath === "") return { file: "pnpm", prefix: [] };
  return /\.[cm]?js$/.test(execPath) ? { file: process.execPath, prefix: [execPath] } : { file: execPath, prefix: [] };
}

/** Packs `packages/server` and extracts the tarball once per name in `installs`; returns each `package/` dir. */
async function packAndExtract(installs: readonly string[]): Promise<Record<string, string>> {
  const tmp = mkdtempSync(join(tmpdir(), "agentvox-packed-"));
  const pnpm = pnpmCommand();
  await run(pnpm.file, [...pnpm.prefix, "pack", "--pack-destination", tmp], { cwd: SERVER_ROOT });
  const tarball = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
  if (tarball === undefined) throw new Error(`pnpm pack wrote no tarball to ${tmp}`);
  const dirs: Record<string, string> = {};
  for (const install of installs) {
    const dir = join(tmp, install);
    mkdirSync(dir);
    await run("tar", ["-xzf", join(tmp, tarball), "-C", dir]);
    dirs[install] = join(dir, "package");
  }
  return dirs;
}

/** Links `names` from this package's own install into `pkgDir/node_modules`, as a user's install would provide them. */
function linkDependencies(pkgDir: string, names: readonly string[]): void {
  for (const name of names) {
    const target = join(pkgDir, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(SERVER_ROOT, "node_modules", name), target, "dir");
  }
}

/** Every file under `dir`. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

function describePackedInstall({ mode }: { mode: PackagingMode }): void {
  describe(`the packed agentvox tarball (${mode})`, () => {
    let full: string;
    let lean: string;
    let stale: string;
    let manifest: PackedManifest;
    let dependencies: string[];

    beforeAll(async () => {
      const dirs = await packAndExtract(["full", "lean", "stale"]);
      full = dirs["full"] ?? "";
      lean = dirs["lean"] ?? "";
      stale = dirs["stale"] ?? "";
      manifest = JSON.parse(readFileSync(join(full, "package.json"), "utf8")) as PackedManifest;
      dependencies = Object.keys(manifest.dependencies ?? {});
      linkDependencies(full, dependencies);
      linkDependencies(lean, ["zod"]);
      linkDependencies(stale, dependencies);
      // Updating a checkout's manifest must not relabel code built from the previous release.
      writeFileSync(join(stale, "package.json"), JSON.stringify({ ...manifest, version: "0.99.0" }));
    }, PACK_TIMEOUT_MS);

    it("declares the dependencies its packaging mode promises", () => {
      expect(manifest.name).toBe("agentvox");
      DEPENDENCY_EXPECTATIONS[mode](dependencies);
    });

    it("ships none of the call test loop: no e2e/ files and no werift dependency", () => {
      expect(filesUnder(full).filter((path) => path.includes("/e2e/"))).toEqual([]);
      expect(dependencies).not.toContain("werift");
    });

    it("ships no test, spec, snapshot, fixture, e2e or .claude file", () => {
      const strays = filesUnder(full)
        .map((path) => path.slice(full.length + 1))
        // The dependencies the test links in are not part of the tarball.
        .filter((path) => !path.startsWith("node_modules/"))
        .filter((path) => /(?:^|\/)(?:e2e|tests?|__tests__|__snapshots__|__fixtures__|fixtures|\.claude)\//.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$|\.snap$/.test(path));
      expect(strays).toEqual([]);
    });

    it("carries no reference to a workspace package in its built output", () => {
      const referencing = filesUnder(join(full, "dist")).filter((file) => readFileSync(file, "utf8").includes("@agtvox/contracts"));
      expect(referencing).toEqual([]);
    });

    it("vox --version, run from the installed package, prints the packed version", async () => {
      const { stdout } = await run(process.execPath, [join(full, "dist", "cli.js"), "--version"], { env: { PATH: NODE_PATH, VOX_PORT: UNUSED_PORT } });
      expect(stdout).toBe(`${manifest.version}\n`);
    });

  it("the installed MCP server lists the agent tools and reports the packed version", async () => {
      const client = new Client({ name: "packed-uat-host", version: "0.0.0" }, { capabilities: {} });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(full, "dist", "mcp", "voice-tools.js")],
          env: { PATH: NODE_PATH, VOX_PORT: UNUSED_PORT },
          stderr: "pipe",
        }),
      );
      try {
        expect(client.getServerVersion()).toEqual({ name: "vox", version: manifest.version });
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(["say", "listen", "doctor", "ring", "ready"]);
      } finally {
        await client.close();
      }
    });

    it("keeps the compiled CLI version after the source manifest changes", async () => {
      const { stdout } = await run(process.execPath, [join(stale, "dist", "cli.js"), "--version"], {
        env: { PATH: NODE_PATH, VOX_PORT: UNUSED_PORT },
      });
      expect(stdout).toBe(`${manifest.version}\n`);
    });

    it("keeps the compiled MCP handshake version after the source manifest changes", async () => {
      const client = new Client(
        { name: "stale-identity-host", version: "0.0.0" },
        { capabilities: {} },
      );
      try {
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [join(stale, "dist/mcp/voice-tools.js")],
            cwd: stale,
            env: { PATH: NODE_PATH, VOX_PORT: UNUSED_PORT },
            stderr: "pipe",
          }),
        );
        expect(client.getServerVersion()).toEqual({ name: "vox", version: manifest.version });
      } finally {
        await client.close();
      }
    });

    // This exercises a bridge and both installed clients, whose independent processes must all start.
    it("keeps MCP identity immutable and reports a stale build through health and both doctors", async () => {
      // Reserve an OS-chosen port; the packed CLI does not accept port zero. No live bridge is contacted.
      const reservation = createServer();
      reservation.listen(0, "127.0.0.1");
      await once(reservation, "listening");
      const address = reservation.address();
      if (address === null || typeof address === "string") throw new Error("No reserved TCP port");
      const port = address.port;
      await new Promise<void>((resolve) => reservation.close(() => { resolve(); }));
      const env = {
        PATH: NODE_PATH,
        // A short throwaway home: the bridge's private socket lives under it and must fit the path limit.
        HOME: privateHome(),
        VOX_PORT: String(port),
        VOX_EVENTS_DIR: join(stale, "events"),
      };
      const bridge = own(spawn(
        process.execPath,
        [
          join(stale, "dist/cli.js"),
          "start",
          "--port",
          String(port),
          "--no-open",
          "--socket",
          join(stale, "fake.sock"),
        ],
        { cwd: stale, env },
      ));
      const client = new Client(
        { name: "stale-build-host", version: "0.0.0" },
        { capabilities: {} },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          bridge.once("error", reject);
          bridge.once("exit", () => { reject(new Error("Packed bridge exited before listening")); });
          bridge.stdout.on("data", (data: Buffer) => {
            if (data.toString().includes("listening at")) resolve();
          });
        });
        const health = await fetch(`http://127.0.0.1:${String(port)}/api/health`);
        expect(await health.json()).toEqual({
          ok: true,
          version: manifest.version,
          run: RUN_ID,
          sourceVersion: "0.99.0",
        });
        // Both doctors inspect the same unchanged bridge; their process starts are independent.
        const [, cli] = await Promise.all([
          client.connect(
            new StdioClientTransport({
              command: process.execPath,
              args: [join(stale, "dist/mcp/voice-tools.js")],
              cwd: stale,
              env,
              stderr: "pipe",
            }),
          ),
          run(process.execPath, [join(stale, "dist/cli.js"), "doctor"], { cwd: stale, env }),
        ]);
        expect(client.getServerVersion()).toEqual({ name: "vox", version: manifest.version });
        const mcp = await client.callTool({ name: "doctor", arguments: {} });
        expect(mcp.isError).not.toBe(true);
        const text = (mcp.content as { type: string; text: string }[])
          .map((item) => item.text)
          .join("\n");
        expect(cli.stdout).toBe(`${text}\n`);
        expect(text).toContain(
          `Note: the bridge build is ${manifest.version}, but its source package is 0.99.0; rebuild and restart to run the source version`,
        );
        // The process stays alive across updates: identity is compiled, metadata is a fresh read.
        const healthUrl = `http://127.0.0.1:${String(port)}/api/health`;
        writeFileSync(join(stale, "package.json"), JSON.stringify(manifest));
        expect(await (await fetch(healthUrl)).json()).toEqual({
          ok: true,
          version: manifest.version,
          run: RUN_ID,
        });
        writeFileSync(
          join(stale, "package.json"),
          JSON.stringify({ ...manifest, version: "0.98.0" }),
        );
        expect(await (await fetch(healthUrl)).json()).toEqual({
          ok: true,
          version: manifest.version,
          run: RUN_ID,
          sourceVersion: "0.98.0",
        });
        writeFileSync(join(stale, "package.json"), "invalid manifest");
        expect(await (await fetch(healthUrl)).json()).toEqual({
          ok: true,
          version: manifest.version,
          run: RUN_ID,
        });
      } finally {
        writeFileSync(
          join(stale, "package.json"),
          JSON.stringify({ ...manifest, version: "0.99.0" }),
        );
        await client.close();
        const closed = once(bridge, "exit");
        bridge.kill("SIGTERM");
        await closed;
      }
    }, 10_000);

    // cli.ts loads the bridge, the session code and the AWS and OpenAI SDKs only for the command
    // that runs them; bundling must keep those lazy imports as separate chunks.
    it.each([["--help"], ["--version"]])("vox %s answers with only zod installed", async (flag) => {
      const result = await run(process.execPath, [join(lean, "dist", "cli.js"), flag], { env: { PATH: NODE_PATH, VOX_PORT: UNUSED_PORT } });
      expect(result.stdout).not.toBe("");
    });
  });
}

describePackedInstall({ mode: "bundled" });
