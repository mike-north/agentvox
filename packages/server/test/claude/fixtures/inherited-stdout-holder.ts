/**
 * Process fixture for command-runner stdout ownership tests.
 *
 * This process exits successfully after starting a bounded descendant that inherits its stdout.
 * The descendant records when that pipe loses its reader, so tests can distinguish releasing the
 * stream from merely settling a promise. Its lifetime bounds cleanup if the runner fails to close
 * the pipe.
 */
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";

/** Maximum lifetime of the descendant if its inherited stdout reader remains open. */
const DESCENDANT_LIFETIME_MS = 30_000;

/** Frequent small writes make closure of the inherited pipe observable without material output. */
const WRITE_INTERVAL_MS = 25;

const [processesFile, readerClosedFile] = process.argv.slice(2);
if (processesFile === undefined || readerClosedFile === undefined) {
  throw new Error("expected process and reader-closure file paths");
}

const descendantScript = `
  const { writeFileSync } = require("node:fs");
  const readerClosedFile = process.argv[1];
  const writes = setInterval(() => process.stdout.write("held\\n"), ${String(WRITE_INTERVAL_MS)});
  const lifetime = setTimeout(() => process.exit(0), ${String(DESCENDANT_LIFETIME_MS)});
  process.stdout.on("error", () => {
    clearInterval(writes);
    clearTimeout(lifetime);
    writeFileSync(readerClosedFile, "closed");
    process.exit(0);
  });
`;
const descendant = spawn(process.execPath, ["-e", descendantScript, readerClosedFile], {
  stdio: ["ignore", "inherit", "ignore"],
});
if (descendant.pid === undefined) {
  throw new Error("stdout-holding descendant did not start");
}

// Publish complete identities atomically so the parent never mistakes a partial write for setup.
const pendingProcessesFile = `${processesFile}.pending`;
writeFileSync(pendingProcessesFile, `${String(process.pid)}:${String(descendant.pid)}`);
renameSync(pendingProcessesFile, processesFile);
descendant.unref();
