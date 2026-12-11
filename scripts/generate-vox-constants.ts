/** Generates the wire constants embedded in the dependency-free Bash entry points. */
import { readFileSync, writeFileSync } from "node:fs";
import {
  HEALTH_PATH,
  MASKED_REPLY_TOKEN,
  DEFAULT_LISTEN_TIMEOUT,
  REPLY_TOKEN_BODY_CHARS,
  REPLY_TOKEN_FRAGMENT_IN_TEXT,
  SAY_PATH,
  REPLY_TOKEN_IN_TEXT,
  REPLY_TOKEN_PREFIX,
  REPLY_TOKEN_FIELD_MAX_CHARS,
  SHELL_SESSION_ID_RE,
  SAY_EMPTY_MESSAGE,
  SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  SAY_MAX_CHARS,
  SAY_SENTENCE_GUIDANCE,
  SAY_NEEDS_REQUEST_MESSAGE,
  SAY_REFUSAL_HTTP_STATUS,
  SAY_RESULT_TEXT,
  SAY_SENT_OUTCOME,
  SAY_TOKEN_REFUSAL_PREFIX,
  SAY_TOKEN_LIMIT,
  sayTooLongMessage,
} from "../packages/contracts/src/index.js";
import { bridgeNotRunningMessage, EMPTY_MESSAGE, MAX_BRIDGE_PORT, NOT_DIGITS_MESSAGE, OUT_OF_RANGE_MESSAGE, PORT_DIGITS, SAY_REQUEST_TIMEOUT_MESSAGE, SAY_REQUEST_TIMEOUT_SECONDS } from "../packages/server/src/bridge-port.js";
import { SANDBOX_SAY_ALLOW_RULE, SANDBOX_SETTINGS } from "../packages/server/src/claude/sandbox-settings.js";
import { DEFAULT_PORT } from "../packages/server/src/config.js";

/** Quote apostrophes without letting Bash interpret any contract text as code. */
function shell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/**
 * Split a shared message around the one place Bash fills in a number it computes. `marker` is a
 * value the message would never otherwise hold, so finding it exactly once proves where the
 * number goes.
 */
function partsAround(message: string, marker: number, what: string): readonly [string, string] {
  const [before, after, extra] = message.split(String(marker));
  if (before === undefined || after === undefined || extra !== undefined) throw new Error(`Missing ${what} placeholder`);
  return [before, after];
}

/** Split a shared message where Bash will insert the resolved port. */
function notRunningParts(shellReply: boolean): readonly [string, string] {
  const portMarker = 65535;
  return partsAround(bridgeNotRunningMessage(portMarker, shellReply), portMarker, "bridge port");
}

/** The compact JSON field emitted by the bridge for a say outcome. */
function outcomeMarker(outcome: string): string {
  return JSON.stringify({ outcome }).slice(1, -1);
}

const portValues = {
  DEFAULT_PORT,
  MAX_BRIDGE_PORT,
  PORT_DIGITS: PORT_DIGITS.source,
  PORT_EMPTY: EMPTY_MESSAGE,
  PORT_NOT_DIGITS: NOT_DIGITS_MESSAGE,
  PORT_OUT_OF_RANGE: OUT_OF_RANGE_MESSAGE,
};
const [beforePort, afterPort] = notRunningParts(false);
const [shellBeforePort, shellAfterPort] = notRunningParts(true);
// A length no say text reaches, so it cannot be confused with the limit the message also names.
const lengthMarker = 987654321;
const [tooLongBefore, tooLongAfter] = partsAround(sayTooLongMessage(lengthMarker), lengthMarker, "say text length");
// All ECMAScript trim characters are in the BMP. Escape their UTF-8 bytes
// so the generated shell block stays printable and works in the C locale.
const trimSpaceBytes = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code))
  .filter((char) => char.trim() === "")
  .map((char) => [...Buffer.from(char)].map((byte) => "\\x" + byte.toString(16).padStart(2, "0")).join(""))
  .join("|");
const replyValues = {
  SAY_PATH,
  SAY_REQUEST_TIMEOUT_MESSAGE,
  SAY_REQUEST_TIMEOUT_SECONDS,
  NOT_RUNNING_BEFORE_PORT: beforePort,
  NOT_RUNNING_AFTER_PORT: afterPort,
  SHELL_NOT_RUNNING_BEFORE_PORT: shellBeforePort,
  SHELL_NOT_RUNNING_AFTER_PORT: shellAfterPort,
  SHELL_SESSION_ID_RE: SHELL_SESSION_ID_RE.source,
  REPLY_TOKEN_FIELD_MAX_CHARS,
  REPLY_TOKEN_PREFIX,
  SAY_TOKEN_LIMIT,
  SAY_TRIM_SPACE_BYTES: trimSpaceBytes,
  SANDBOX_SETTINGS,
  SANDBOX_SAY_ALLOW_RULE,
  SAY_MAX_CHARS,
  SAY_SENTENCE_GUIDANCE,
  SAY_NEEDS_REQUEST_MESSAGE,
  SAY_EMPTY: SAY_EMPTY_MESSAGE,
  SAY_TOO_LONG_BEFORE_LENGTH: tooLongBefore,
  SAY_TOO_LONG_AFTER_LENGTH: tooLongAfter,
  SAY_HOLDS_TOKEN: SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  REPLY_TOKEN_RE: REPLY_TOKEN_IN_TEXT.source,
  TOKEN_REFUSAL_HEAD: JSON.stringify({ error: "text: " + SAY_TOKEN_REFUSAL_PREFIX }).slice(0, -2),
};
/** Write or check one inline block so a standalone client needs no runtime imports. */
function generateBlock(path: string, comment: "#" | "//", contents: readonly string[]): void {
  const file = new URL(path, import.meta.url);
  const current = readFileSync(file, "utf8");
  const begin = comment + " BEGIN GENERATED VOX CONTRACTS";
  const end = comment + " END GENERATED VOX CONTRACTS";
  const block = new RegExp("^" + begin + "\\n[\\s\\S]*?^" + end + "$", "gm");
  if ([...current.matchAll(block)].length !== 1) throw new Error(`${path} must contain one generated contracts block`);
  const lines = [begin, comment + " Run pnpm generate:contracts to update this block.", ...contents, end];
  const generated = current.replace(block, () => lines.join("\n"));
  if (process.argv.includes("--check")) {
    if (generated !== current) throw new Error(`${path} contract block is stale. Run pnpm generate:contracts.`);
  } else {
    writeFileSync(file, generated);
  }
}

/** Embed the same contract in Bash without adding a file for the launcher to look up. */
function generate(path: string, values: Record<string, string | number>, functions: readonly string[] = []): void {
  generateBlock(path, "#", [
    ...Object.entries(values).map(([key, value]) => key + "=" + shell(String(value))),
    ...functions,
  ]);
}

generateBlock("../packages/server/e2e/harness/port-guard.ts", "//", [
  "const MASKED_REPLY_TOKEN = " + JSON.stringify(MASKED_REPLY_TOKEN) + ";",
  "const REPLY_TOKEN_FRAGMENT_IN_TEXT = new RegExp(" + JSON.stringify(REPLY_TOKEN_FRAGMENT_IN_TEXT.source) +
    ", " + JSON.stringify(REPLY_TOKEN_FRAGMENT_IN_TEXT.flags) + ");",
]);

generate("../agent-plugins/agentvox/scripts/start-bridge.sh", { ...portValues, HEALTH_PATH });
generate("../agent-plugins/agentvox/scripts/bridge-hook.sh", { DEFAULT_PORT });
generate("../packages/server/bin/vox", { ...portValues, ...replyValues }, [
  "",
  "# Succeeds when $1, the answer's <status>:<body>, is an unspoken outcome the bridge sends as a rejection.",
  "is_say_refusal() {",
  "  case $1 in",
  ...Object.entries(SAY_REFUSAL_HTTP_STATUS).map(
    ([outcome, status]) => "    " + String(status) + ":*" + shell(outcomeMarker(outcome)) + "*) return 0 ;;",
  ),
  "  esac",
  "  return 1",
  "}",
  "",
  "print_say_result() {",
  '  case $1 in',
  ...Object.entries(SAY_RESULT_TEXT)
    .filter(([outcome]) => outcome !== SAY_SENT_OUTCOME)
    .map(([outcome, message]) => "    *" + shell(outcomeMarker(outcome)) + "*) printf '%s\\n' " + shell(message) + " ;;"),
  "    *) printf '%s\\n' " + shell(SAY_RESULT_TEXT[SAY_SENT_OUTCOME]) + " ;;",
  "  esac",
  "}",
]);

/** Update a marked line of installed agent guidance without changing surrounding prose. */
function generateSkillLine(path: string, key: string, line: string): void {
  const file = new URL(path, import.meta.url);
  const current = readFileSync(file, "utf8");
  const marker = "<!-- vox-contract: " + key + " -->";
  const lines = current.split("\n");
  const index = lines.findIndex((currentLine) => currentLine.endsWith(" " + marker));
  if (index < 0) throw new Error(path + " is missing " + marker);
  const generated = line + " " + marker;
  if (process.argv.includes("--check")) {
    if (lines[index] !== generated) throw new Error(path + " contract line is stale. Run pnpm generate:contracts.");
  } else {
    lines[index] = generated;
    writeFileSync(file, lines.join("\n"));
  }
}

const etiquette = "../agent-plugins/agentvox/skills/voice-etiquette/SKILL.md";
generateSkillLine(etiquette, "reply-token-format",
  `   - **The reply token.** Each call has one, \`${REPLY_TOKEN_PREFIX}\` and ${String(REPLY_TOKEN_BODY_CHARS)} more characters, in the last line of`);
generateSkillLine(etiquette, "say-sentences",
  `   decide, at most ${SAY_SENTENCE_GUIDANCE}: what you did or found, or the question you need answered.`);
generateSkillLine(etiquette, "say-max-chars",
  `   needs more to decide, as when you explain a choice. The bridge refuses text over ${String(SAY_MAX_CHARS)} characters. Where the ` + "`say` tool is not");
generateSkillLine(etiquette, "say-examples",
  `anything longer than ${SAY_SENTENCE_GUIDANCE}, or a choice you only point at ("see the terminal for the options") when a few spoken sentences could explain it.`);
generateSkillLine("../agent-plugins/agentvox/skills/voice-shell-session/SKILL.md", "say-limits",
  `   with at most ${SAY_SENTENCE_GUIDANCE} and at most ${String(SAY_MAX_CHARS)} characters. Keep code, paths, lists, and long output in the`);
generateSkillLine("../agent-plugins/agentvox/skills/voice-shell-session/SKILL.md", "listen-timeout",
  `   save as \`listener_pid\` and pass to \`wait "$listener_pid"\`. One-shot listen waits ${String(DEFAULT_LISTEN_TIMEOUT)} seconds by default.`);
