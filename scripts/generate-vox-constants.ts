/** Generates the wire constants embedded in the dependency-free Bash entry point. */
import { readFileSync, writeFileSync } from "node:fs";
import {
  REPLY_TOKEN_IN_TEXT,
  SAY_EMPTY_MESSAGE,
  SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  SAY_MAX_CHARS,
  SAY_RESULT_TEXT,
  SAY_TOKEN_REFUSAL_PREFIX,
  sayTokenRefusalSchema,
} from "../packages/contracts/src/index.js";
import { bridgeNotRunningMessage, EMPTY_MESSAGE, NOT_DIGITS_MESSAGE, OUT_OF_RANGE_MESSAGE } from "../packages/server/src/bridge-port.js";
import { SANDBOX_SETTINGS } from "../packages/server/src/claude/sandbox-settings.js";
import { DEFAULT_PORT } from "../packages/server/src/config.js";

const file = new URL("../packages/server/bin/vox", import.meta.url);
const current = readFileSync(file, "utf8");
const block = /^# BEGIN GENERATED VOX CONTRACTS\n[\s\S]*?^# END GENERATED VOX CONTRACTS$/gm;
if ([...current.matchAll(block)].length !== 1) throw new Error("bin/vox must contain one generated contracts block");

/** Quote apostrophes without letting Bash interpret any contract text as code. */
function shell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

const portMarker = 65535;
const [beforePort, afterPort, extraPort] = bridgeNotRunningMessage(portMarker).split(String(portMarker));
if (beforePort === undefined || afterPort === undefined || extraPort !== undefined) throw new Error("Missing bridge port placeholder");

/** The compact JSON field emitted by the bridge for a say outcome. */
function outcomeMarker(outcome: string): string {
  return JSON.stringify({ outcome }).slice(1, -1);
}

const values = {
  DEFAULT_PORT,
  PORT_EMPTY: EMPTY_MESSAGE,
  PORT_NOT_DIGITS: NOT_DIGITS_MESSAGE,
  PORT_OUT_OF_RANGE: OUT_OF_RANGE_MESSAGE,
  NOT_RUNNING_BEFORE_PORT: beforePort,
  NOT_RUNNING_AFTER_PORT: afterPort,
  SANDBOX_SETTINGS,
  SAY_MAX_CHARS,
  SAY_EMPTY: SAY_EMPTY_MESSAGE,
  SAY_HOLDS_TOKEN: SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  REPLY_TOKEN_RE: REPLY_TOKEN_IN_TEXT.source,
  SAY_TOKEN_REFUSED_MARKER: outcomeMarker(sayTokenRefusalSchema.shape.outcome.value),
  TOKEN_REFUSAL_HEAD: JSON.stringify({ error: "text: " + SAY_TOKEN_REFUSAL_PREFIX }).slice(0, -2),
};
const lines = [
  "# BEGIN GENERATED VOX CONTRACTS",
  "# Run pnpm generate:contracts to update this block.",
  ...Object.entries(values).map(([key, value]) => key + "=" + shell(String(value))),
  "",
  "print_say_result() {",
  '  case $1 in',
  ...Object.entries(SAY_RESULT_TEXT)
    .filter(([outcome]) => outcome !== "sent")
    .map(([outcome, message]) => "    *" + shell(outcomeMarker(outcome)) + "*) printf '%s\\n' " + shell(message) + " ;;"),
  "    *) printf '%s\\n' " + shell(SAY_RESULT_TEXT.sent) + " ;;",
  "  esac",
  "}",
  "# END GENERATED VOX CONTRACTS",
];
const generated = current.replace(block, () => lines.join("\n"));
if (process.argv.includes("--check")) {
  if (generated !== current) throw new Error("bin/vox contract block is stale. Run pnpm generate:contracts.");
} else {
  writeFileSync(file, generated);
}
