/**
 * A-02 (K-143): every wait of a graceful shutdown (answers, agent runs, test runs and their
 * browser, report narratives, providers) fits in `SHUTDOWN_GRACE_MS`; `runServer` force-exits
 * only after `SHUTDOWN_HARD_EXIT_MS`. No imports: `run.ts` loads this before the app.
 */
export const SHUTDOWN_GRACE_MS = 15_000;
export const SHUTDOWN_HARD_EXIT_MS = SHUTDOWN_GRACE_MS + 3000;

/** Waits for all of `work`, whatever comes of it, but no longer than `ms`. */
export async function settledWithin(ms: number, work: readonly Promise<unknown>[]): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.allSettled(work), late]);
  clearTimeout(timer);
}
