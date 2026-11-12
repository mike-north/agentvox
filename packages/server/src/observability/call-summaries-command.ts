/**
 * Reads aggregate call evidence for an inclusive span of UTC dates. The output contains counts and
 * flag codes, ids and times, so it can be shared without copying transcript or event text.
 */
import { eventsDirFromEnv } from "./event-log.js";
import { readCallSpan } from "./call-summary-reader.js";

const [from, through, ...rest] = process.argv.slice(2);
if (from === undefined || through === undefined || rest.length !== 0) {
  process.stderr.write("Usage: call-summaries YYYY-MM-DD YYYY-MM-DD\n");
  process.exitCode = 2;
} else {
  try {
    const result = await readCallSpan(eventsDirFromEnv(process.env), from, through);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch {
    process.stderr.write("Could not read call summaries for the requested dates.\n");
    process.exitCode = 1;
  }
}
