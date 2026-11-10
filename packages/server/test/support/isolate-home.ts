/**
 * Runs before every test file: points `HOME` at a fresh temp directory, so any code that finds the
 * user's home by default (`os.homedir()`, `~/.agentvox`, the private socket under
 * `~/.agentvox/run/`) finds a throwaway one. A test can never bind, probe or remove the real user's
 * socket, where a live bridge may be carrying a call, by forgetting to pass a home.
 *
 * Subprocesses get `HOME` only if a test passes it; tests that start `vox` give it this one (or
 * their own) explicitly, since a child with no `HOME` would fall back to the account's real home.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env["HOME"] = mkdtempSync(join(tmpdir(), "vh-"));
