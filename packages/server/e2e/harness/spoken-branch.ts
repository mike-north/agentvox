/** Match scratch branch names in the spoken replies used to decide call scenarios. */

/**
 * Accepts a complete branch mention in either literal or spoken form. A spoken
 * slash separates branch components and a pause can stand in for a run of hyphens.
 * Letter case is immaterial in speech, but adjoining words or branch
 * separators in the reply must not turn a different name into a match.
 *
 * @internal
 */
export function namesBranch(reply: string | null, branch: string): boolean {
  if (reply === null || branch === "") {
    return false;
  }
  const branchPattern = branch
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("/", String.raw`(?:/|\s+slash\s+)`)
    .replace(/-+/g, (hyphens) => String.raw`(?:${hyphens}|\s+)`);
  const nameCharacter = String.raw`[\p{L}\p{M}\p{N}_/-]`;
  const mention = new RegExp(
    String.raw`(?<!${nameCharacter}|${nameCharacter}\.|\bslash\s+)${branchPattern}(?!${nameCharacter}|\.${nameCharacter}|\s+slash\b)`,
    "iu",
  );
  return mention.test(reply);
}
