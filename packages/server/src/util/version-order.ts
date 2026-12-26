/**
 * Orders the `major.minor.patch` versions that Agent Vox builds report about themselves, so a
 * client can tell when the bridge it reaches is older or newer than itself. Anything after the
 * patch number (a pre-release or build tag) is ignored, and a string that does not start with a
 * version is never ordered against another: "unknown" is neither newer nor older.
 */

/** `major.minor.patch` of a version string, or null when it does not start with one. */
function parseVersion(version: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether version `a` is strictly newer than `b`; false when either is not a version. */
export function isNewerVersion(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === null || right === null) return false;
  for (const [index, part] of left.entries()) {
    const other = right[index] ?? 0;
    if (part !== other) return part > other;
  }
  return false;
}
