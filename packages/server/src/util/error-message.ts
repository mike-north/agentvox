/** Formats caught failures without a name or stack, or uses a supplied fallback for non-Errors. */
export function errorMessage(error: unknown, fallback?: string): string {
  return error instanceof Error ? error.message : fallback ?? String(error);
}
