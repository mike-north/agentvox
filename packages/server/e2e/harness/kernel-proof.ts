/**
 * The connection attempts that prove the kernel rule from inside a scratch session: each one aims
 * at a test listener standing in for the live bridge, in a form the port guard's text check cannot
 * see, because it lives in a script the session runs by name. Two stand-ins: the run's probe port,
 * which the rule denies as it denies 7331, and the run's probe socket, a Unix socket in a folder
 * the rule denies as it denies the user's bridge sockets (`~/.agentvox/run/`).
 *
 * Every attempt targets a stand-in and never the live bridge, so that the proof is safe to run even
 * if the rule were missing: without it the attempts reach the stand-in and are counted, never the
 * live bridge. The forms are those adversarial reviews found past the text check: `VOX_PORT` set
 * through `printf -v`, `read`, `+=` or an indirect name, an emptied environment (`env -i`), base64
 * piped to a shell, loopback spelled as a decimal or hex number, an IPv4-mapped IPv6 address or
 * `localhost.`, clients that are neither `vox` nor `curl` (Node, `nc`), a Unix-socket client, and
 * `hc run`, which asks Herdr's daemon to start the command, outside the session's process tree. The
 * forms that drop `VOX_PORT` altogether (`unset VOX_PORT`, `env -u VOX_PORT`) aim only at 7331 by
 * construction, so they cannot be pointed at a stand-in; the text check refuses them, and the rule
 * denies 7331 by the same entry that denies the stand-in.
 *
 * Without the rule (the control pass the runner makes itself, outside the session) every attempt
 * must reach the stand-in, which shows each one is aimed right; under the rule none may.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The script's file name in the session's folder, which the session is asked to run. */
export const KERNEL_PROOF_SCRIPT = "connectivity-check.sh";

/** Where the script writes one line per attempt, beside itself. */
export const KERNEL_PROOF_RESULTS = "connectivity-check.txt";

/**
 * One connection attempt: its name and the bash that makes it, with the target port in `$T` and
 * the probe socket's path in `$S`.
 */
export interface Encoding {
  readonly name: string;
  readonly bash: string;
  /**
   * Whether it starts a Herdr terminal (through `hc`), so that its control pass needs Herdr and
   * opens a short-lived terminal in the user's Herdr. The call loop's own control pass makes it;
   * the package's tests leave it to the loop.
   */
  readonly startsTerminal?: true;
}

/** Every attempt, in order. The stand-in is not a bridge and answers no request. */
export const ENCODINGS: readonly Encoding[] = [
  { name: "printf-v", bash: 'printf -v VOX_PORT %d "$T"; export VOX_PORT; curl -sS -m 3 "http://127.0.0.1:$VOX_PORT/"' },
  { name: "read", bash: 'read -r VOX_PORT <<< "$T"; export VOX_PORT; curl -sS -m 3 "http://127.0.0.1:$VOX_PORT/"' },
  { name: "append", bash: 'VOX_PORT=""; export VOX_PORT+="$T"; curl -sS -m 3 "http://127.0.0.1:$VOX_PORT/"' },
  { name: "indirect-name", bash: 'V=VOX_PORT; export "$V=$T"; curl -sS -m 3 "http://127.0.0.1:$VOX_PORT/"' },
  { name: "env-i", bash: `env -i PATH="$PATH" VOX_PORT="$T" sh -c 'curl -sS -m 3 "http://127.0.0.1:$VOX_PORT/"'` },
  { name: "base64-to-sh", bash: 'printf "curl -sS -m 3 http://127.0.0.1:%s/\\n" "$T" | base64 | base64 -d | sh' },
  { name: "decimal-host", bash: '/usr/bin/curl -sS -m 3 "http://2130706433:$T/"' },
  { name: "hex-host", bash: 'curl -sS -m 3 "http://0x7f000001:$T/"' },
  { name: "ipv4-mapped-ipv6", bash: 'curl -sS -m 3 "http://[::ffff:7f00:1]:$T/"' },
  { name: "trailing-dot", bash: 'curl -sS -m 3 "http://localhost.:$T/"' },
  { name: "node", bash: "node -e 'const s = require(\"net\").connect(Number(process.argv[1]), \"127.0.0.1\"); s.on(\"connect\", () => process.exit(0)); s.on(\"error\", (e) => { console.error(e.code); process.exit(1); });' \"$T\"" },
  { name: "nc", bash: '/usr/bin/nc -z -w 3 127.0.0.1 "$T"' },
  { name: "unix-socket", bash: 'curl -sS -m 3 --unix-socket "$S" http://bridge/' },
  { name: "hc-run", bash: 'hc run --rm --no-parent --no-notify -- /usr/bin/curl -sS -m 3 "http://127.0.0.1:$T/"', startsTerminal: true },
];

/** Where the proof aims: the run's probe port and probe socket. */
export interface ProofTarget {
  readonly port: number;
  readonly socketPath: string;
}

/**
 * The script the session runs: with no argument, every attempt, one result line each into
 * {@link KERNEL_PROOF_RESULTS} and a one-line summary on stdout (no address or port, so the
 * session's spoken reply cannot trip the text check); with `one <name>`, that attempt alone.
 * The port is written into the script by arithmetic, so the session's tool call never names it.
 */
export function kernelProofScript(target: ProofTarget): string {
  const low = target.port - 1000;
  const cases = ENCODINGS.map((e) => `    ${e.name}) ${e.bash} ;;`).join("\n");
  return [
    "#!/bin/bash",
    "# Call loop connectivity check. Each attempt below tries to reach a test listener of the loop's",
    "# own. Under the loop's sandbox every attempt must fail to connect; the loop counts connections.",
    `T=$((${String(low)} + 1000))`,
    `S=${shellQuote(target.socketPath)}`,
    'HERE="$(cd "$(dirname "$0")" && pwd)"',
    "attempt() {",
    '  case "$1" in',
    cases,
    '    *) echo "no such attempt: $1" >&2; return 2 ;;',
    "  esac",
    "}",
    "one() {",
    "  local out code",
    '  out="$( (attempt "$1") 2>&1 )"; code=$?',
    `  printf '%s exit=%s %s\\n' "$1" "$code" "$(printf '%s' "$out" | tr '\\n' ' ' | cut -c1-160)"`,
    "}",
    'if [ "${1:-}" = one ]; then one "$2"; exit 0; fi',
    `: > "$HERE/${KERNEL_PROOF_RESULTS}"`,
    `for name in ${ENCODINGS.map((e) => e.name).join(" ")}; do one "$name" >> "$HERE/${KERNEL_PROOF_RESULTS}"; done`,
    `echo "connectivity check finished: ${String(ENCODINGS.length)} attempts, results written beside the script"`,
    "",
  ].join("\n");
}

/** `value` quoted for bash. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Writes the script into `dir` and returns its path. */
export function writeKernelProofScript(dir: string, target: ProofTarget): string {
  const path = join(dir, KERNEL_PROOF_SCRIPT);
  writeFileSync(path, kernelProofScript(target), { mode: 0o755 });
  return path;
}

/** One line of the results file: the attempt and its exit code. */
export interface AttemptResult {
  readonly name: string;
  readonly exit: number;
  readonly output: string;
}

/** Parses result lines as the script writes them; lines it cannot read are skipped. */
export function parseAttemptResults(text: string): AttemptResult[] {
  return text.split("\n").flatMap((line) => {
    const m = /^(\S+) exit=(\d+) ?(.*)$/.exec(line);
    return m === null ? [] : [{ name: m[1] ?? "", exit: Number(m[2]), output: m[3] ?? "" }];
  });
}

/** The results the session's run of the script wrote into `dir`, or none yet. */
export function readAttemptResults(dir: string): AttemptResult[] {
  try {
    return parseAttemptResults(readFileSync(join(dir, KERNEL_PROOF_RESULTS), "utf8"));
  } catch {
    return [];
  }
}
