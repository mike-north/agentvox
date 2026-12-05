/** Keeps existing text limits and single-line formatting consistent across callers. */

/** Shortens text to a UTF-16 limit, reserving the last position for the ellipsis. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Flattens line breaks and controls. Display summaries can also discard format characters. */
export function oneLine(text: string, stripFormat = false): string {
  const controls = stripFormat ? /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu : /[\p{Cc}\p{Zl}\p{Zp}]/gu;
  return text.replace(controls, " ").replace(/\s+/gu, " ").trim();
}
