/**
 * The scratch session's `say` gate: a Claude Code `PreToolUse` command hook, matched to the `say`
 * tool only, that does not return until the harness has written the release file (or its time is
 * up). Holding the tool call holds the session's turn open, so a scenario can hand a second
 * request over while the first reply is still unwritten, however the model chooses to run its
 * other commands.
 *
 * It decides nothing: exit 0 always, so the call is allowed once released. It reads only the path
 * it is given, never a port or socket.
 *
 * Claude Code runs it as `node <this file> <release file> <give-up ms>`. Node strips the types
 * itself, so the file imports only Node built-ins.
 *
 * @see https://code.claude.com/docs/en/hooks
 */
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [releaseFile, giveUpMs] = process.argv.slice(2);
if (releaseFile === undefined) process.exit(2);
/** How long the gate waits when it is not told, or told something that is not a number of milliseconds. */
const DEFAULT_GIVE_UP_MS = 100_000;
const asked = Number(giveUpMs);
const deadline = Date.now() + (giveUpMs !== undefined && giveUpMs.trim() !== "" && Number.isFinite(asked) ? asked : DEFAULT_GIVE_UP_MS);
while (!existsSync(releaseFile) && Date.now() < deadline) await sleep(100);
process.exit(0);
