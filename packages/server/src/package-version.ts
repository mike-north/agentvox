/**
 * The running package's version, sourced from `package.json` so every surface that reports a
 * version (HTTP health, MCP handshake) reflects the real release and cannot drift from it.
 *
 * `package.json` sits one directory above both `src/` and `dist/`, so the same relative path
 * works from source (tsx, vitest) and from the compiled output.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cachedVersion: string | undefined;

/** Version from `package.json`, or `"0.0.0"` if it cannot be read. */
export function readPackageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(dir, "..", "package.json"), "utf8")) as { version?: unknown };
    cachedVersion = typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}
