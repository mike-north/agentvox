/** Formats caught failures for messages that need the error text without its name or stack. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
