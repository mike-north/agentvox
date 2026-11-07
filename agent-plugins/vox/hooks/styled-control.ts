/**
 * Construction compatibility for styled band controls. Older supported engines reject styled
 * Button children synchronously; that one rejection may use the control's childless worded
 * form instead. This module does not catch later tree validation, rendering or action failures,
 * and it never guesses support from an engine version.
 *
 * @see Claude Code 2.1.285 JSX Button constructor: one string child, its label, or none.
 */

/**
 * Builds the styled control when accepted, otherwise its childless form only for the exact
 * unsupported-child construction error addressed to `key`. Both factories must represent the
 * same control and callback. Unexpected errors, including errors from the fallback, propagate;
 * press handlers are returned unchanged and are never executed inside this boundary.
 * @internal
 */
export function styleCompatibleControl<T>(key: string, styled: () => T, childless: () => T): T {
  try {
    return styled();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.name !== "Error" ||
      error.message !==
        `JSX element <Button key="${key}"> takes one string child, its label, or none`
    ) {
      throw error;
    }
  }
  return childless();
}
