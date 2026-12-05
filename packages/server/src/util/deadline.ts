/** Bounds how long a caller waits for a promise while leaving the underlying work owned by its caller. */
export async function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try {
            reject(onTimeout());
          } catch (error) {
            reject(error instanceof Error ? error : new Error("Deadline callback failed", { cause: error }));
          }
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
