/** Generates the wire constants embedded in the dependency-free Bash entry points. */
import { readFileSync, writeFileSync } from "node:fs";
import {
  HEALTH_PATH,
  SAY_PATH,
  REPLY_TOKEN_IN_TEXT,
  REPLY_TOKEN_FIELD_MAX_CHARS,
  SHELL_SESSION_ID_RE,
  SAY_EMPTY_MESSAGE,
  SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  SAY_MAX_CHARS,
  SAY_RESULT_TEXT,
  SAY_TOKEN_REFUSAL_PREFIX,
  sayTokenRefusalSchema,
  sayReplyUnavailableSchema,
} from "../packages/contracts/src/index.js";
import { bridgeNotRunningMessage, EMPTY_MESSAGE, NOT_DIGITS_MESSAGE, OUT_OF_RANGE_MESSAGE } from "../packages/server/src/bridge-port.js";
import { SANDBOX_SAY_ALLOW_RULE, SANDBOX_SETTINGS } from "../packages/server/src/claude/sandbox-settings.js";
import { DEFAULT_PORT } from "../packages/server/src/config.js";

/** Quote apostrophes without letting Bash interpret any contract text as code. */
function shell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Split a shared message where Bash will insert the resolved port. */
function notRunningParts(shellReply: boolean): readonly [string, string] {
  const portMarker = 65535;
  const [before, after, extra] = bridgeNotRunningMessage(portMarker, shellReply).split(String(portMarker));
  if (before === undefined || after === undefined || extra !== undefined) throw new Error("Missing bridge port placeholder");
  return [before, after];
}

/** The compact JSON field emitted by the bridge for a say outcome. */
function outcomeMarker(outcome: string): string {
  return JSON.stringify({ outcome }).slice(1, -1);
}

const portValues = {
  DEFAULT_PORT,
  PORT_EMPTY: EMPTY_MESSAGE,
  PORT_NOT_DIGITS: NOT_DIGITS_MESSAGE,
  PORT_OUT_OF_RANGE: OUT_OF_RANGE_MESSAGE,
};
const [beforePort, afterPort] = notRunningParts(false);
const [shellBeforePort, shellAfterPort] = notRunningParts(true);
const replyValues = {
  SAY_PATH,
  NOT_RUNNING_BEFORE_PORT: beforePort,
  NOT_RUNNING_AFTER_PORT: afterPort,
  SHELL_NOT_RUNNING_BEFORE_PORT: shellBeforePort,
  SHELL_NOT_RUNNING_AFTER_PORT: shellAfterPort,
  SHELL_SESSION_ID_RE: SHELL_SESSION_ID_RE.source,
  REPLY_TOKEN_FIELD_MAX_CHARS,
  SANDBOX_SETTINGS,
  SANDBOX_SAY_ALLOW_RULE,
  SAY_MAX_CHARS,
  SAY_EMPTY: SAY_EMPTY_MESSAGE,
  SAY_HOLDS_TOKEN: SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  REPLY_TOKEN_RE: REPLY_TOKEN_IN_TEXT.source,
  SAY_TOKEN_REFUSED_MARKER: outcomeMarker(sayTokenRefusalSchema.shape.outcome.value),
  SAY_REPLY_UNAVAILABLE_MARKER: outcomeMarker(sayReplyUnavailableSchema.shape.outcome.value),
  TOKEN_REFUSAL_HEAD: JSON.stringify({ error: "text: " + SAY_TOKEN_REFUSAL_PREFIX }).slice(0, -2),
};
/** Write or check one inline block so each Bash entry point stays self-contained. */
function generate(path: string, values: Record<string, string | number>, functions: readonly string[] = []): void {
  const file = new URL(path, import.meta.url);
  const current = readFileSync(file, "utf8");
  const block = /^# BEGIN GENERATED VOX CONTRACTS\n[\s\S]*?^# END GENERATED VOX CONTRACTS$/gm;
  if ([...current.matchAll(block)].length !== 1) throw new Error(`${path} must contain one generated contracts block`);
  const lines = [
    "# BEGIN GENERATED VOX CONTRACTS",
    "# Run pnpm generate:contracts to update this block.",
    ...Object.entries(values).map(([key, value]) => key + "=" + shell(String(value))),
    ...functions,
    "# END GENERATED VOX CONTRACTS",
  ];
  const generated = current.replace(block, () => lines.join("\n"));
  if (process.argv.includes("--check")) {
    if (generated !== current) throw new Error(`${path} contract block is stale. Run pnpm generate:contracts.`);
  } else {
    writeFileSync(file, generated);
  }
}

generate("../agent-plugins/agentvox/scripts/start-bridge.sh", { ...portValues, HEALTH_PATH });
generate("../agent-plugins/agentvox/scripts/bridge-hook.sh", { DEFAULT_PORT });
generate("../packages/server/bin/vox", { ...portValues, ...replyValues }, [
  "",
  "print_say_result() {",
  '  case $1 in',
  ...Object.entries(SAY_RESULT_TEXT)
    .filter(([outcome]) => outcome !== "sent")
    .map(([outcome, message]) => "    *" + shell(outcomeMarker(outcome)) + "*) printf '%s\\n' " + shell(message) + " ;;"),
  "    *) printf '%s\\n' " + shell(SAY_RESULT_TEXT.sent) + " ;;",
  "  esac",
  "}",
]);
