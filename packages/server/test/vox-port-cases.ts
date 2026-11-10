/**
 * The one table of `VOX_PORT` values and what every surface must do with each, written by hand
 * from the rule: only a variable that is unset means the default port 7331 (an empty one is set but names no port, so it is refused); a value made entirely of decimal
 * digits and from 1 to 65535 (leading zeros read as decimal) names that port; anything else is
 * refused with a message that says what is wrong with it, never falling back to 7331.
 *
 * It is imported by the Node rule's test and by the UATs of both shell entry points (`bin/vox` and
 * the plugin's `start-bridge.sh`), so the two implementations cannot drift apart.
 */

/** Why a value is refused. */
export type PortProblem = "empty" | "not-digits" | "out-of-range";

/** The refusal text for each problem, exactly as every surface prints it (shell adds `vox: `). */
export const PORT_REFUSALS: Readonly<Record<PortProblem, string>> = {
  empty: "VOX_PORT is empty. Use a whole number from 1 to 65535, or unset it to use 7331.",
  "not-digits":
    "VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 7331.",
  "out-of-range":
    "VOX_PORT is outside 1 to 65535. Use a whole number from 1 to 65535, or unset it to use 7331.",
};

/** A value that names a port. */
export interface ValidPortCase {
  readonly value: string | undefined;
  readonly port: number;
}

/** A value that is refused. */
export interface InvalidPortCase {
  readonly value: string;
  readonly problem: PortProblem;
}

/** Only unset means the default; the rest name their port. */
export const VALID_PORT_CASES: readonly ValidPortCase[] = [
  { value: undefined, port: 7331 },
  { value: "7331", port: 7331 },
  { value: "1", port: 1 },
  { value: "8080", port: 8080 },
  { value: "65535", port: 65535 },
  { value: "08080", port: 8080 },
  { value: "008080", port: 8080 },
  { value: "000001", port: 1 },
  { value: "0000000080", port: 80 },
];

export const INVALID_PORT_CASES: readonly InvalidPortCase[] = [
  { value: "", problem: "empty" },
  { value: "7331@localhost:9/x", problem: "not-digits" },
  { value: "+8080", problem: "not-digits" },
  { value: " 8080", problem: "not-digits" },
  { value: "8080 ", problem: "not-digits" },
  { value: "8080\n", problem: "not-digits" },
  { value: "\t8080", problem: "not-digits" },
  { value: "8080abc", problem: "not-digits" },
  { value: "abc", problem: "not-digits" },
  { value: "-1", problem: "not-digits" },
  { value: "80.5", problem: "not-digits" },
  { value: "0x1f90", problem: "not-digits" },
  { value: "1e3", problem: "not-digits" },
  { value: "８０８０", problem: "not-digits" },
  { value: "0", problem: "out-of-range" },
  { value: "00", problem: "out-of-range" },
  { value: "0000000000000000000000", problem: "out-of-range" },
  { value: "65536", problem: "out-of-range" },
  { value: "99999", problem: "out-of-range" },
  { value: "100000000000000000000", problem: "out-of-range" },
];
