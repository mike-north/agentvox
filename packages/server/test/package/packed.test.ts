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
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const SERVER_ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The real node binary first on PATH: a version-manager shim may not survive a stripped env. */
const NODE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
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
    let manifest: PackedManifest;
    let dependencies: string[];

    beforeAll(async () => {
      const dirs = await packAndExtract(["full", "lean"]);
      full = dirs["full"] ?? "";
      lean = dirs["lean"] ?? "";
      manifest = JSON.parse(readFileSync(join(full, "package.json"), "utf8")) as PackedManifest;
      dependencies = Object.keys(manifest.dependencies ?? {});
      linkDependencies(full, dependencies);
      linkDependencies(lean, ["zod"]);
    }, PACK_TIMEOUT_MS);

    it("declares the dependencies its packaging mode promises", () => {
      expect(manifest.name).toBe("agentvox");
      DEPENDENCY_EXPECTATIONS[mode](dependencies);
    });

    it("carries no reference to a workspace package in its built output", () => {
      const referencing = filesUnder(join(full, "dist")).filter((file) => readFileSync(file, "utf8").includes("@agtvox/contracts"));
      expect(referencing).toEqual([]);
    });

    it("vox --version, run from the installed package, prints the packed version", async () => {
      const { stdout } = await run(process.execPath, [join(full, "dist", "cli.js"), "--version"], { env: { PATH: NODE_PATH } });
      expect(stdout).toBe(`${manifest.version}\n`);
    });

    it("the installed MCP server lists exactly the say and doctor tools and reports the packed version", async () => {
      const client = new Client({ name: "packed-uat-host", version: "0.0.0" }, { capabilities: {} });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(full, "dist", "mcp", "voice-tools.js")],
          env: { PATH: NODE_PATH, VOX_PORT: "1" },
          stderr: "pipe",
        }),
      );
      try {
        expect(client.getServerVersion()).toEqual({ name: "vox", version: manifest.version });
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(["say", "doctor"]);
      } finally {
        await client.close();
      }
    });

    // cli.ts loads the bridge, the session code and the AWS and OpenAI SDKs only for the command
    // that runs them; bundling must keep those lazy imports as separate chunks.
    it.each([["--help"], ["--version"]])("vox %s answers with only zod installed", async (flag) => {
      const result = await run(process.execPath, [join(lean, "dist", "cli.js"), flag], { env: { PATH: NODE_PATH } });
      expect(result.stdout).not.toBe("");
    });
  });
}

describePackedInstall({ mode: "bundled" });
