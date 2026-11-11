/**
 * Where the subprocess tests find the server's bundled entry points: the run-wide build that
 * `server-build-global.ts` makes from the current sources. A test spawns these with plain
 * `node`, as `vox` runs the published package, rather than the TypeScript sources through tsx,
 * which roughly doubles each child's CPU (see that module for the numbers).
 *
 * Reading a path outside a vitest run of this package's config throws, so a test cannot quietly
 * fall back to some other build.
 */
import { join } from "node:path";
import { SERVER_BUILD_ENV } from "./server-build-global.js";

/** The bundle's root, laid out like an installed package (`dist/`, `public/`, `package.json`). */
function root(): string {
  const value = process.env[SERVER_BUILD_ENV];
  if (value === undefined || value === "") {
    throw new Error(`${SERVER_BUILD_ENV} is not set: run the tests through this package's vitest config, whose global setup bundles the server`);
  }
  return value;
}

/** The bundled bridge CLI (`vox start`, `vox doctor`, `vox stop`, ...): `dist/cli.js`. */
export const CLI_BUNDLE = join(root(), "dist", "cli.js");

/** The bundled stdio MCP server (`vox mcp`): `dist/mcp/voice-tools.js`. */
export const MCP_BUNDLE = join(root(), "dist", "mcp", "voice-tools.js");
